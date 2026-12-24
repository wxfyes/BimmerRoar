import type { TelemetryProvider, TelemetrySample } from '../types/engine';

/**
 * 驻车演示 / 试听物理引擎（按宝马 i3 eDrive35L / 高性能车真实爆发力标定）：
 * - 0-100 km/h ≈ 5.0s
 * - 0-140 km/h ≈ 9.2s
 * - 140-240 km/h 依然保持充沛加速力
 */
export class DemoTelemetry implements TelemetryProvider {
  public readonly type = 'demo' as const;

  private speedMs = 0;
  private accelMs2 = 0;
  private throttle = 0;
  private manualThrottle = 0; // 0~1 无级油门滑块
  private cruiseTargetKmh: number | null = null; // 定速巡航目标车速
  private brake = 0;
  private previewTimer = 0;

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
      // 点定速按钮时直接切入接近目标车速，方便马上试听定速关阀静谧质感与踩油秒开阀反差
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

    if (this.previewTimer > 0) {
      this.previewTimer = Math.max(0, this.previewTimer - dt);
      const elapsed = 4.5 - this.previewTimer;
      t = elapsed < 2.8 ? 0.96 : 0;
      b = elapsed > 3.9 ? 0.5 : 0;
    } else if (this.cruiseTargetKmh !== null && t < 0.05 && b < 0.05) {
      // 定速巡航 PID 柔和稳速，模拟真实高速/环路定速巡航（低负载、近零加速度）
      const targetMs = this.cruiseTargetKmh / 3.6;
      const err = targetMs - this.speedMs;
      if (err > 0.1) {
        t = Math.min(0.45, 0.08 + err * 0.14);
      } else if (err < -0.5) {
        b = Math.min(0.25, -err * 0.08);
      } else {
        // 维持匀速所需的微小巡航油门 (约 10%~16%)
        const holdDrag = 0.52 + 0.00022 * this.speedMs * this.speedMs;
        const maxDrive = Math.max(0.5, 8.4 * Math.max(0.24, 1 - this.speedMs / 125));
        t = Math.min(0.22, holdDrag / maxDrive);
      }
    }

    // 贴近真实 M Power / 超跑演示台极速（0-100 约 4.0s，160+ 依然充沛，极速 320+ km/h 轻松拉满 M1~M8）
    const drag = 0.52 + 0.00022 * this.speedMs * this.speedMs;
    const drive = 8.4 * t * Math.max(0.24, 1 - this.speedMs / 125);
    const braking = 9.6 * b;

    const a = drive - braking - (this.speedMs > 0.1 ? drag : 0);
    this.speedMs = Math.max(0, this.speedMs + a * dt);
    this.accelMs2 = this.speedMs <= 0.05 && a < 0 ? 0 : a;

    const isCruising = this.cruiseTargetKmh !== null && this.throttle === 0 && this.brake === 0 && Math.abs(this.accelMs2) < 0.35;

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
    if (this.cruiseTargetKmh !== null) return `定速巡航 ${this.cruiseTargetKmh} km/h（可随时按住油门模拟超车）`;
    return '电脑/手机试车台就绪（支持定速巡航与无级油门）';
  }
}
