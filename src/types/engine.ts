export type DriveMode = 'eco' | 'comfort' | 'sport' | 'track';

export type TelemetrySourceType = 'demo' | 'gps' | 'obd';

export type EngineKind = 'combustion' | 'ev-jet';

export type CarGroup = 'bmw' | 'euro' | 'supercar' | 'special';

export type GaugeTheme =
  | 'bmw-i3'
  | 'bmw-m'
  | 'porsche'
  | 'supercar'
  | 'gtr-nismo'
  | 'hellcat-amg'
  | 'jet-hud'
  | 'tractor-195';

/**
 * 6 档车型声音性格分类（不同性格采用独立的音量曲线、巡航收阀、高转高频展开与换挡冲击策略）
 */
export type SoundClass =
  | 'ev-oem' // 宝马 i3 原厂纯电
  | 'oem-clean' // 德系原厂纯净民用性能车（克制、巡航安静、0放炮）
  | 'turbo-perf' // 涡轮性能车（中低转厚重、换挡冲击明显、泄压突出）
  | 'na-highrev' // 自吸高转超跑（低转收敛、4500+转非线性爆发、高频机械感强）
  | 'muscle-sc' // 机械增压肌肉车（地狱猫：重低频+双螺杆猫叫+防过载）
  | 'fx-special'; // 特殊音效/放炮（GTI放炮、宽体机起飞、195拖拉机）

export type DriveState =
  | 'idle'
  | 'reverse'
  | 'launch'
  | 'accelerate'
  | 'cruise'
  | 'coast'
  | 'brake'
  | 'corner'
  | 'signal_lost';

export interface PulseConfig {
  gains: number[];
  offsets: number[];
  /** 左右气缸排分配（0=左排，1=右排），模拟 V8/V10/H6 真实双排交错排气 */
  banks?: number[];
  roughness: number;
  width?: number;
  maxTau?: number;
  noise?: number;
  crackle?: number;
  pipes: [number, number][]; // [排气管长度(m), 反馈系数]
  direct?: number;
  mech?: number;
  /** 单缸柴油敲缸清脆爆震系数（0~1，专供 195 柴油拖拉机） */
  dieselKnock?: number;
}

export interface EvJetProfile {
  baseFreq: number; // 起步基频 (Hz)
  maxFreq: number; // 高速最高基频 (Hz)
  chordRatios: number[]; // 4 声部和弦倍频比，如 [1, 1.5, 2.0, 2.5]
  chordMix: number; // 汉斯季默电子和弦/交响音墙占比
  jetNoiseMix: number; // 喷气尾流低频轰鸣与加力气流占比
  turbineWhineMix: number; // 涡扇高频啸叫占比
  regenGlow: number; // 松电门动能回收余韵强度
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
  throat?: { freq: number; gain: number }; // 排气喉音共鸣峰 (180~340Hz)
  subBassWeight?: number; // 车载低音炮次谐波权重 (45~110Hz)
  exhaustIR: { decay: number; wet: number; brightness: number; pipeLength: number };
  intake: number;
  turbo: number;
  blowOff: number;
  supercharger: number;
  pops: number;
  lope: number;
  gain: number;
  pulse: PulseConfig;
  evJet?: EvJetProfile;
}

export interface CarPreset {
  id: string;
  name: string;
  subtitle: string;
  badge: string;
  accent: string;
  group: CarGroup;
  gaugeTheme: GaugeTheme;
  image: string;
  kind: EngineKind;
  soundClass: SoundClass;
  /** 对应 /samples/<samplePackId>/manifest.json 的真车多转速层实录采样包 */
  samplePackId?: string;
  isRecorded?: boolean;
  cylinders: number;
  idleRpm: number;
  redlineRpm: number;
  gearRatios: number[];
  finalDrive: number;
  shiftTime: number;
  sound: SoundProfile;
}

export interface AudioSettings {
  volume: number; // 0 ~ 2
  accelVolume?: number; // 0.2 ~ 1.6 加油声浪独立音量（默认 1.0）
  coastVolume?: number; // 0 ~ 1.6 收油滑行独立音量（默认 1.0，可调至 0% 静音滑行）
  subBass: number; // 0 ~ 1 车载低音炮重低音增强
  intensity: number; // 0 ~ 1
  tone: number; // -1 (低沉) ~ +1 (明亮)
  popsEnabled: boolean;
  speedBoost: boolean; // 随车速提高音量对抗路噪
  idleMute: boolean; // 停车怠速静音
  motionFusion: boolean; // GPS + 手机加速度计融合提速
  speedCalib: number; // -0.1 ~ +0.1
  autoStartOnCarPlay: boolean; // 连上 CarPlay 自动点火驾驶，断开自动熄火
  stereoWidth?: boolean; // 320Hz 以上座舱立体声微宽化（低频保持单声道）
  carZeroTo100Sec?: number; // 本车真实 0-100 km/h 加速秒数（2.5~14.0s，默认 5.6s 适配宝马 i3）
  adaptiveThrottleLearn?: boolean; // 开启日常行车静默自学习油门深浅映射
}

export interface TelemetrySample {
  speedMs: number;
  rawSpeedMs?: number; // 原始未平滑 GPS 车速（供调试模式监控）
  accelMs2: number;
  imuHorizMs2?: number; // 惯导水平加速度（供调试模式监控）
  /** OBD 或演示模式下直接提供 0~1 电门踏板开度，undefined 时由加速度推算 */
  throttleOverride?: number;
  accuracyMeters?: number;
  stale: boolean;
  source: TelemetrySourceType;
  gpsHz?: number;
  yawRate?: number; // rad/s，原生陀螺仪水平转向角速度
  isCornering?: boolean; // 是否处于明显转弯状态
  isReverse?: boolean; // 是否识别为 R 档倒车状态（禁止倒车瞎拉转速/刹车假弹射）
  signalLost?: boolean; // 隧道/地库 GPS 信号丢失
  fwdConfidence?: number; // 原生 3D 惯导车头方向锁向置信度 (0~3)
  lastFixAgeMs?: number; // 距上一帧 GPS 到达耗时 (ms)
  usingNativeGps?: boolean;
  usingNativeMotion?: boolean;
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
  popTrigger: number;
  bovTrigger: number;
  shiftRange: [number, number];
  driveState?: DriveState;
  maxAccelRef?: number; // 当前车速下本车满油门参考加速度 (m/s²)
}

export interface TelemetryProvider {
  readonly type: TelemetrySourceType;
  start(): Promise<void>;
  stop(): void;
  sample(dt: number): TelemetrySample;
  getStatus(): string;
}
