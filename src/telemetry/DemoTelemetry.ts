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
  private brake = 0;
  private previewTimer = 0;

  public async start(): Promise<void> {
    // 演示模式无需权限
  }

  public stop(): void {
    this.throttle = 0;
    this.brake = 0;
    this.previewTimer = 0;
  }

  public reset(): void {
    this.speedMs = 0;
    this.accelMs2 = 0;
    this.throttle = 0;
    this.brake = 0;
    this.previewTimer = 0;
  }

  public setThrottle(active: boolean): void {
    this.previewTimer = 0;
    this.throttle = active ? 1 : 0;
  }

  public setBrake(active: boolean): void {
    this.previewTimer = 0;
    this.brake = active ? 1 : 0;
  }

  /** 启动 4.5 秒自动全油门拉转+换挡+收油回火/动能回收试听 */
  public triggerAutoPreview(): void {
    this.speedMs = 3;
    this.previewTimer = 4.5;
  }

  public isPreviewing(): boolean {
    return this.previewTimer > 0;
  }

  public sample(dt: number): TelemetrySample {
    let t = this.throttle;
    let b = this.brake;

    if (this.previewTimer > 0) {
      this.previewTimer = Math.max(0, this.previewTimer - dt);
      const elapsed = 4.5 - this.previewTimer;
      // 前 2.8 秒全油门强劲拉升（轻松冲过 100 km/h），后 1.7 秒松电门体验回火或动能回收余韵
      t = elapsed < 2.8 ? 0.96 : 0;
      b = elapsed > 3.9 ? 0.5 : 0;
    }

    const drag = 0.22 + 0.00028 * this.speedMs * this.speedMs;
    const drive = 7.4 * t * Math.max(0, 1 - this.speedMs / 82);
    const braking = 9.6 * b;

    const a = drive - braking - (this.speedMs > 0.1 ? drag : 0);
    this.speedMs = Math.max(0, this.speedMs + a * dt);
    this.accelMs2 = this.speedMs <= 0.05 && a < 0 ? 0 : a;

    return {
      speedMs: this.speedMs,
      accelMs2: this.accelMs2,
      throttleOverride: t > 0 ? Math.max(0.2, t) : this.speedMs > 1 ? 0 : 0.02,
      stale: false,
      source: 'demo'
    };
  }

  public getStatus(): string {
    return this.previewTimer > 0 ? '自动全油门拉转试听中' : '演示模式就绪（0-100 ≈ 5.0s）';
  }
}
