export type DriveMode = 'comfort' | 'sport' | 'track';

export type TelemetrySourceType = 'demo' | 'gps' | 'obd';

export interface PulseConfig {
  gains: number[];
  offsets: number[];
  roughness: number;
  width?: number;
  maxTau?: number;
  noise?: number;
  crackle?: number;
  pipes: [number, number][]; // [排气管长度(m), 反馈系数]
  direct?: number;
  mech?: number;
}

export interface SoundProfile {
  rolloff: number;
  halfOrder: number;
  irregularity: number;
  seed: number;
  drive: number;
  cutoff: [number, number];
  resonance: number;
  body: { freq: number; gain: number };
  exhaustIR: { decay: number; wet: number; brightness: number; pipeLength: number };
  intake: number;
  turbo: number;
  blowOff: number;
  supercharger: number;
  pops: number;
  lope: number;
  gain: number;
  pulse: PulseConfig;
}

export interface CarPreset {
  id: string;
  name: string;
  subtitle: string;
  badge: string;
  accent: string;
  cylinders: number;
  idleRpm: number;
  redlineRpm: number;
  gearRatios: number[];
  finalDrive: number;
  shiftTime: number;
  sound: SoundProfile;
}

export interface AudioSettings {
  volume: number; // 0 ~ 1
  intensity: number; // 0 ~ 1
  tone: number; // -1 (低沉) ~ +1 (明亮)
  popsEnabled: boolean;
  speedBoost: boolean; // 随车速提高音量对抗路噪
  idleMute: boolean; // 停车怠速静音
  motionFusion: boolean; // GPS + 手机加速度计融合提速
  speedCalib: number; // -0.1 ~ +0.1
}

export interface TelemetrySample {
  speedMs: number;
  accelMs2: number;
  /** OBD 模式下可直接提供 0~1 真实电门踏板开度，为 undefined 时由加速度推算 */
  throttleOverride?: number;
  accuracyMeters?: number;
  stale: boolean;
  source: TelemetrySourceType;
  gpsHz?: number;
}

export interface GearboxSnapshot {
  rpm: number;
  gear: number;
  speedKmh: number;
  accelMs2: number;
  load: number;
  overrun: boolean;
  shifting: 'none' | 'up' | 'down';
  revLimiter: boolean;
  popTrigger: number; // 递增计数用于驱动 UI 闪光
  bovTrigger: number;
  shiftRange: [number, number]; // 当前模式 [降挡RPM, 升挡RPM]
}

export interface TelemetryProvider {
  readonly type: TelemetrySourceType;
  start(): Promise<void>;
  stop(): void;
  sample(dt: number): TelemetrySample;
  getStatus(): string;
}
