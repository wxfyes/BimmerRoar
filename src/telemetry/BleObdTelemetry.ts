import type { TelemetryProvider, TelemetrySample } from '../types/engine';

/**
 * 蓝牙 BLE OBD-II (ELM327) 零延迟遥测适配器（面向宝马 i3 App 阶段）
 * 预留标准 OBD-II PID 解析（01 0D 实时车速、01 11 / 01 49 踏板深度）。
 * - 在支持 Web Bluetooth 的 Android Chrome 上可实验性连接 BLE OBD 模块；
 * - 在 iOS Safari 上会提示打包 Capacitor 原生 App 后通过 @capacitor-community/bluetooth-le 零延迟直连。
 */
export class BleObdTelemetry implements TelemetryProvider {
  public readonly type = 'obd' as const;

  private speedMs = 0;
  private lastSpeedMs = 0;
  private accelMs2 = 0;
  private throttle: number | undefined;
  private connected = false;
  private status = '未连接蓝牙 OBD-II 模块';

  public static isWebBluetoothSupported(): boolean {
    return typeof navigator !== 'undefined' && 'bluetooth' in navigator;
  }

  public async start(): Promise<void> {
    if (!BleObdTelemetry.isWebBluetoothSupported()) {
      this.status = 'iOS 浏览器暂不支持 Web Bluetooth，打包原生 App 后可零延迟直连宝马 OBD-II';
      throw new Error(this.status);
    }

    // 常见 BLE OBD-II 串口透传服务 UUID（如 Veepeak / Vgate iCar Pro / 通用 FFF0）
    const bt = (navigator as unknown as {
      bluetooth: {
        requestDevice: (opts: { acceptAllDevices?: boolean; optionalServices?: string[] }) => Promise<{ name?: string; gatt?: { connect: () => Promise<unknown> } }>;
      };
    }).bluetooth;

    this.status = '正在搜索附近蓝牙 OBD-II 设备…';
    const device = await bt.requestDevice({
      acceptAllDevices: true,
      optionalServices: ['0000fff0-0000-1000-8000-00805f9b34fb', '0000ffe0-0000-1000-8000-00805f9b34fb']
    });

    if (device.gatt) {
      await device.gatt.connect();
      this.connected = true;
      this.status = `已连接 ${device.name || 'OBD-II 设备'}（等待协议握手）`;
    }
  }

  /** 解析标准 ELM327 十六进制帧（供原生 BLE 插件或串口回调注入） */
  public ingestElm327Frame(rawAscii: string, dt = 0.05): void {
    const clean = rawAscii.replace(/\s+/g, '').toUpperCase();
    // 41 0D XX -> 车速 km/h
    const speedMatch = clean.match(/410D([0-9A-F]{2})/);
    if (speedMatch) {
      const kmh = parseInt(speedMatch[1], 16);
      const nextMs = kmh / 3.6;
      this.accelMs2 = (nextMs - this.lastSpeedMs) / Math.max(0.02, dt);
      this.lastSpeedMs = nextMs;
      this.speedMs = nextMs;
    }
    // 41 11 XX 或 41 49 XX -> 电门/节气门位置 (0~255 -> 0~1)
    const pedalMatch = clean.match(/41(?:11|49)([0-9A-F]{2})/);
    if (pedalMatch) {
      this.throttle = parseInt(pedalMatch[1], 16) / 255;
    }
  }

  public stop(): void {
    this.connected = false;
    this.status = 'OBD-II 已断开';
  }

  public sample(_dt: number): TelemetrySample {
    return {
      speedMs: this.speedMs,
      accelMs2: this.accelMs2,
      throttleOverride: this.throttle,
      stale: !this.connected,
      source: 'obd'
    };
  }

  public getStatus(): string {
    return this.status;
  }
}
