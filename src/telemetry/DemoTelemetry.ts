import type { TelemetryProvider, TelemetrySample } from '../types/engine';

const GRAVITY = 9.81;

export interface PedalConfig {
  brakeMaxG: number; // 0 ~ 2.0 G
  throttleMaxG: number; // 0 ~ 2.0 G
  customThrottle: boolean; // 用户是否手动改过油门最大加速度
}

export const DEFAULT_PEDAL_CONFIG: PedalConfig = {
  brakeMaxG: 1.0,
  throttleMaxG: 0.85,
  customThrottle: false
};

/**
 * 驻车演示 / 试听物理引擎（支持真实 G 值可调模拟踏板 + 定速巡航 + 自动拉转）：
 * - 刹车力度：0 ~ 2.0 G（默认 1.00 G）
 * - 油门最大加速度：0 ~ 2.0 G（默认跑车 0.85 G / 拖拉机 0.30 G，手动调节后对全车型即时生效）
 */
export class DemoTelemetry implements TelemetryProvider {
  public readonly type = 'demo' as const;

  private speedMs = 0;
  private accelMs2 = 0;
  private throttle = 0; // 键盘/踏板瞬时油门 0~1
  private manualThrottle = 0; // 保持型油门 0~1
  private cruiseTargetKmh: number | null = null;
  private brake = 0; // 0~1 刹车开度
  private previewTimer = 0;
  private tractorMode = false;
  private pedalConfig: PedalConfig = { ...DEFAULT_PEDAL_CONFIG };

  public setPedalConfig(cfg: PedalConfig): void {
    this.pedalConfig = {
      brakeMaxG: Math.max(0, Math.min(2, cfg.brakeMaxG)),
      throttleMaxG: Math.max(0, Math.min(2, cfg.throttleMaxG)),
      customThrottle: Boolean(cfg.customThrottle)
    };
  }

  public setTractorMode(enabled: boolean): void {
    this.tractorMode = enabled;
    if (enabled && this.speedMs > 28) {
      this.speedMs = 24;
    }
  }

  public async start(): Promise<void> {
    // 演示模式无需权限
  }

  public stop(): void {
    this.throttle = 0;
    this.manualThrottle = 0;
    this.cruiseTargetKmh = null;
    this.brake = 0;
    this.previewTimer = 0;
  }

  public reset(): void {
    this.speedMs = 0;
    this.accelMs2 = 0;
    this.throttle = 0;
    this.manualThrottle = 0;
    this.cruiseTargetKmh = null;
    this.brake = 0;
    this.previewTimer = 0;
  }

  public setThrottle(active: boolean): void {
    this.previewTimer = 0;
    this.throttle = active ? 1 : 0;
  }

  public setThrottleValue(val: number): void {
    this.previewTimer = 0;
    if (val > 0.01) this.cruiseTargetKmh = null;
    this.throttle = Math.max(0, Math.min(1, val));
  }

  public setManualThrottle(val: number): void {
    this.previewTimer = 0;
    this.cruiseTargetKmh = null;
    this.manualThrottle = Math.max(0, Math.min(1, val));
  }

  public setCruise(kmh: number | null): void {
    this.previewTimer = 0;
    this.manualThrottle = 0;
    this.cruiseTargetKmh = kmh;
    if (kmh !== null && this.speedMs * 3.6 < kmh * 0.85) {
      this.speedMs = (kmh * 0.98) / 3.6;
    }
  }

  public getCruise(): number | null {
    return this.cruiseTargetKmh;
  }

  public setBrake(active: boolean): void {
    this.previewTimer = 0;
    if (active) {
      this.cruiseTargetKmh = null;
      this.manualThrottle = 0;
    }
    this.brake = active ? 1 : 0;
  }

  public setBrakeValue(val: number): void {
    this.previewTimer = 0;
    const clamped = Math.max(0, Math.min(1, val));
    if (clamped > 0.01) {
      this.cruiseTargetKmh = null;
      this.manualThrottle = 0;
    }
    this.brake = clamped;
  }

  /** 启动 4.5 秒自动全油门拉转+换挡+收油回火/动能回收试听 */
  public triggerAutoPreview(): void {
    this.cruiseTargetKmh = null;
    this.manualThrottle = 0;
    this.speedMs = 3;
    this.previewTimer = 4.5;
  }

  public isPreviewing(): boolean {
    return this.previewTimer > 0;
  }

  public sample(dt: number): TelemetrySample {
    let t = Math.max(this.throttle, this.manualThrottle);
    let b = this.brake;

    // 刹车优先规则：踩下刹车时自动切断油门输入
    if (b > 0.02) {
      t = 0;
    }

    const activeMaxG = this.pedalConfig.customThrottle
      ? this.pedalConfig.throttleMaxG
      : this.tractorMode
        ? 0.3
        : this.pedalConfig.throttleMaxG;
    const maxLaunchAccel = activeMaxG * GRAVITY;
    const maxBrakeAccel = this.pedalConfig.brakeMaxG * GRAVITY;

    if (this.previewTimer > 0) {
      this.previewTimer = Math.max(0, this.previewTimer - dt);
      const elapsed = 4.5 - this.previewTimer;
      t = elapsed < 2.8 ? 0.96 : 0;
      b = elapsed > 3.9 ? 0.5 : 0;
    } else if (this.cruiseTargetKmh !== null && t < 0.05 && b < 0.05) {
      const targetMs = this.cruiseTargetKmh / 3.6;
      const err = targetMs - this.speedMs;
      if (err > 0.1) {
        t = Math.min(0.45, 0.08 + err * 0.14);
      } else if (err < -0.5) {
        b = Math.min(0.25, -err * 0.08);
      } else {
        const holdDrag = 0.52 + 0.00022 * this.speedMs * this.speedMs;
        const maxDrive = Math.max(0.5, Math.max(2.5, maxLaunchAccel) * Math.max(0.24, 1 - this.speedMs / 125));
        t = Math.min(0.22, holdDrag / maxDrive);
      }
    }

    let drag: number;
    let drive: number;
    if (this.tractorMode) {
      drag = 0.42 + 0.0012 * this.speedMs * this.speedMs;
      drive = maxLaunchAccel * t * Math.max(0.18, 1 - this.speedMs / 31);
    } else {
      drag = 0.52 + 0.00022 * this.speedMs * this.speedMs;
      drive = maxLaunchAccel * t * Math.max(0.24, 1 - this.speedMs / 125);
    }
    const braking = maxBrakeAccel * b;

    const a = drive - braking - (this.speedMs > 0.1 ? drag : 0);
    const maxSpeedMs = this.tractorMode ? 100 / 3.6 : 360 / 3.6;
    this.speedMs = Math.max(0, Math.min(maxSpeedMs, this.speedMs + a * dt));
    this.accelMs2 = this.speedMs <= 0.05 && a < 0 ? 0 : a;

    const isCruising =
      this.cruiseTargetKmh !== null && this.throttle === 0 && this.brake === 0 && Math.abs(this.accelMs2) < 0.35;

    return {
      speedMs: this.speedMs,
      accelMs2: this.accelMs2,
      throttleOverride: isCruising ? 0.13 : t > 0 ? Math.max(0.12, t) : this.speedMs > 1 ? 0 : 0.02,
      stale: false,
      source: 'demo'
    };
  }

  public getStatus(): string {
    if (this.previewTimer > 0) return '自动全油门拉转试听中';
    if (this.cruiseTargetKmh !== null) return `定速巡航 ${this.cruiseTargetKmh} km/h（可随时踩踏板超车/制动）`;
    return '模拟踏板就绪（按住或上下滑动踏板无级控油门/刹车）';
  }
}
