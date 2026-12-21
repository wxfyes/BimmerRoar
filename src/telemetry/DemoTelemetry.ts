import type { TelemetryProvider, TelemetrySample } from '../types/engine';

/**
 * 驻车演示 / 试听物理引擎：
 * 支持手动按住油门/刹车、键盘 W/S 或 ↑/↓，以及一键 4.2 秒自动拉转回火试听脚本。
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

  /** 启动 4.2 秒自动拉转+换挡+收油回火试听 */
  public triggerAutoPreview(): void {
    this.speedMs = 4;
    this.previewTimer = 4.2;
  }

  public isPreviewing(): boolean {
    return this.previewTimer > 0;
  }

  public sample(dt: number): TelemetrySample {
    let t = this.throttle;
    let b = this.brake;

    if (this.previewTimer > 0) {
      this.previewTimer = Math.max(0, this.previewTimer - dt);
      const elapsed = 4.2 - this.previewTimer;
      // 前 2.6 秒全油门加速拉两挡，后 1.6 秒松油门触发回火和泄压
      t = elapsed < 2.55 ? 0.92 : 0;
      b = elapsed > 3.6 ? 0.45 : 0;
    }

    const drag = 0.35 + 0.0009 * this.speedMs * this.speedMs;
    const drive = 5.4 * t * Math.max(0, 1 - this.speedMs / 78);
    const braking = 8.5 * b;

    const a = drive - braking - (this.speedMs > 0.1 ? drag : 0);
    this.speedMs = Math.max(0, this.speedMs + a * dt);
    this.accelMs2 = this.speedMs <= 0.05 && a < 0 ? 0 : a;

    return {
      speedMs: this.speedMs,
      accelMs2: this.accelMs2,
      throttleOverride: t > 0 ? Math.max(0.18, t) : this.speedMs > 1 ? 0 : 0.04,
      stale: false,
      source: 'demo'
    };
  }

  public getStatus(): string {
    return this.previewTimer > 0 ? '自动试听拉转中' : '演示模式就绪（按住油门体验）';
  }
}
