import type { AudioSettings, CarPreset, DriveMode, DriveState, SoundClass } from '../types/engine';
import { SampleEngine } from './SampleEngine';

/** 极简标准 2 阶 Biquad 滤波器，用于离线兜底合成起动马达 */
interface OfflineBiquad {
  b0: number;
  b1: number;
  b2: number;
  a1: number;
  a2: number;
  z1: number;
  z2: number;
}

interface StarterPackMeta {
  catchSec: number;
  peakRpm: number;
  flareSec: number;
}

const STARTER_PACK_META: Record<string, StarterPackMeta> = {
  bmw_i6: { catchSec: 0.72, peakRpm: 2100, flareSec: 3.3 },
  v8_german: { catchSec: 0.62, peakRpm: 2280, flareSec: 3.6 },
  v8_muscle: { catchSec: 0.88, peakRpm: 2200, flareSec: 3.7 },
  v12_exotic: { catchSec: 0.82, peakRpm: 3000, flareSec: 3.8 },
  v8_flatplane: { catchSec: 0.65, peakRpm: 2800, flareSec: 3.7 },
  boxer_f6: { catchSec: 0.68, peakRpm: 2500, flareSec: 3.5 },
  i4_i5_perf: { catchSec: 0.56, peakRpm: 2050, flareSec: 3.0 }
};

function resolveStarterPackId(preset: CarPreset): string | null {
  if (preset.kind !== 'combustion' || preset.id === 'tractor-195' || preset.id === 'bmw-i3-iconic') {
    return null;
  }
  if (preset.id === 'dodge-hellcat') return 'v8_muscle';
  if (
    preset.id === 'amg-gt' ||
    preset.id === 'bmw-m5' ||
    preset.id === 'bmw-m3-e92' ||
    preset.id === 'bmw-x5m' ||
    preset.id === 'porsche-panamera-gts'
  ) {
    return 'v8_german';
  }
  if (preset.cylinders >= 10) return 'v12_exotic';
  if (preset.id === 'ferrari-458' || preset.id === 'mclaren-765lt' || preset.id === 'lambo-temerario') {
    return 'v8_flatplane';
  }
  if (preset.id === 'porsche-gt3rs' || preset.id === 'porsche-turbos') return 'boxer_f6';
  if (
    preset.cylinders === 4 ||
    preset.cylinders === 5 ||
    preset.id === 'nissan-gtr' ||
    preset.id === 'audi-s4-v6'
  ) {
    return 'i4_i5_perf';
  }
  return 'bmw_i6';
}

function decodePcm16WavFast(ctx: AudioContext, arr: ArrayBuffer): AudioBuffer | null {
  if (arr.byteLength < 44) return null;
  const view = new DataView(arr);
  const tag = (off: number) =>
    String.fromCharCode(view.getUint8(off), view.getUint8(off + 1), view.getUint8(off + 2), view.getUint8(off + 3));
  if (tag(0) !== 'RIFF' || tag(8) !== 'WAVE') return null;

  let off = 12;
  let audioFormat = 0;
  let numChannels = 0;
  let sampleRate = 0;
  let bitsPerSample = 0;
  let dataOffset = -1;
  let dataLength = 0;
  while (off + 8 <= arr.byteLength) {
    const id = tag(off);
    const size = view.getUint32(off + 4, true);
    if (id === 'fmt ' && off + 8 + 16 <= arr.byteLength) {
      audioFormat = view.getUint16(off + 8, true);
      numChannels = view.getUint16(off + 10, true);
      sampleRate = view.getUint32(off + 12, true);
      bitsPerSample = view.getUint16(off + 22, true);
    } else if (id === 'data') {
      dataOffset = off + 8;
      dataLength = Math.min(size, arr.byteLength - dataOffset);
      break;
    }
    off += 8 + size + (size & 1);
  }
  if (audioFormat !== 1 || bitsPerSample !== 16 || numChannels < 1 || numChannels > 2 || sampleRate < 8000 || dataOffset < 0) {
    return null;
  }
  const frameCount = Math.floor(dataLength / (numChannels * 2));
  if (frameCount <= 0) return null;
  const audioBuf = ctx.createBuffer(numChannels, frameCount, sampleRate);
  const chs: Float32Array[] = [];
  for (let ch = 0; ch < numChannels; ch++) chs.push(audioBuf.getChannelData(ch));
  let p = dataOffset;
  for (let i = 0; i < frameCount; i++) {
    for (let ch = 0; ch < numChannels; ch++) {
      chs[ch][i] = view.getInt16(p, true) / 32768;
      p += 2;
    }
  }
  return audioBuf;
}

function makeOfflineBP(sr: number, freq: number, q: number): OfflineBiquad {
  const w0 = (2 * Math.PI * Math.min(freq, sr * 0.42)) / sr;
  const alpha = Math.sin(w0) / (2 * q);
  const a0 = 1 + alpha;
  return { b0: alpha / a0, b1: 0, b2: -alpha / a0, a1: (-2 * Math.cos(w0)) / a0, a2: (1 - alpha) / a0, z1: 0, z2: 0 };
}

function makeOfflineLP(sr: number, freq: number, q = 0.707): OfflineBiquad {
  const w0 = (2 * Math.PI * Math.min(freq, sr * 0.42)) / sr;
  const cosw = Math.cos(w0);
  const alpha = Math.sin(w0) / (2 * q);
  const a0 = 1 + alpha;
  return { b0: ((1 - cosw) * 0.5) / a0, b1: (1 - cosw) / a0, b2: ((1 - cosw) * 0.5) / a0, a1: (-2 * cosw) / a0, a2: (1 - alpha) / a0, z1: 0, z2: 0 };
}

function makeOfflineHP(sr: number, freq: number, q = 0.707): OfflineBiquad {
  const w0 = (2 * Math.PI * Math.min(freq, sr * 0.42)) / sr;
  const cosw = Math.cos(w0);
  const alpha = Math.sin(w0) / (2 * q);
  const a0 = 1 + alpha;
  return { b0: ((1 + cosw) * 0.5) / a0, b1: -(1 + cosw) / a0, b2: ((1 + cosw) * 0.5) / a0, a1: (-2 * cosw) / a0, a2: (1 - alpha) / a0, z1: 0, z2: 0 };
}

function stepOfflineBq(f: OfflineBiquad, x: number): number {
  const y = f.b0 * x + f.z1;
  f.z1 = f.b1 * x - f.a1 * y + f.z2;
  f.z2 = f.b2 * x - f.a2 * y;
  return y;
}

interface SoundClassCurve {
  baseVol: number;
  rpmWeight: number;
  rpmExp: number;
  loadWeight: number;
  cruiseAtten: number;
  coastAtten: number;
  highFreqScale: number;
  subBassScale: number;
  volScale: number;
}

const SOUND_CLASS_PROFILES: Record<SoundClass, SoundClassCurve> = {
  'ev-oem': {
    baseVol: 0.36,
    rpmWeight: 0.36,
    rpmExp: 1.0,
    loadWeight: 0.48,
    cruiseAtten: 0.88,
    coastAtten: 0.32,
    highFreqScale: 0.95,
    subBassScale: 0.95,
    volScale: 1.04
  },
  'oem-clean': {
    // 德系原厂纯净（M340i / RS3 / S4 / E53 / Panamera GTS / 高尔夫 R）：定速彻底关阀极安静、收油饱满清晰
    baseVol: 0.34,
    rpmWeight: 0.35,
    rpmExp: 1.08,
    loadWeight: 0.44,
    cruiseAtten: 0.92,
    coastAtten: 0.06,
    highFreqScale: 0.92,
    subBassScale: 0.88,
    volScale: 1.02
  },
  'turbo-perf': {
    // 涡轮性能（M4 / M5 / X5 M / M2 / AMG GT / 765LT / 911 Turbo S / GT-R）：定速 -20dB 极轻关阀、收油醇厚有力
    baseVol: 0.42,
    rpmWeight: 0.38,
    rpmExp: 1.04,
    loadWeight: 0.42,
    cruiseAtten: 0.91,
    coastAtten: 0.05,
    highFreqScale: 1.08,
    subBassScale: 1.05,
    volScale: 1.12
  },
  'na-highrev': {
    // 自吸高转超跑（M3 E92 / M5 E60 / SVJ / GT3 RS / STO / 458）：定速彻底关阀、收油高转反拖余音清晰饱满
    baseVol: 0.34,
    rpmWeight: 0.54,
    rpmExp: 1.38,
    loadWeight: 0.34,
    cruiseAtten: 0.91,
    coastAtten: 0.06,
    highFreqScale: 1.24,
    subBassScale: 0.76,
    volScale: 1.12
  },
  'muscle-sc': {
    // 美式机械增压肌肉（地狱猫 Hellcat）：6.2L V8 浑厚主角、巡航深度关阀、收油浑厚低鸣
    baseVol: 0.46,
    rpmWeight: 0.35,
    rpmExp: 1.0,
    loadWeight: 0.42,
    cruiseAtten: 0.89,
    coastAtten: 0.04,
    highFreqScale: 1.0,
    subBassScale: 1.15,
    volScale: 1.16
  },
  'fx-special': {
    // 特殊音效/放炮/拖拉机（GTI 放炮 / 宽体机起飞 / 195 柴油拖拉机）
    baseVol: 0.38,
    rpmWeight: 0.38,
    rpmExp: 1.12,
    loadWeight: 0.46,
    cruiseAtten: 0.93,
    coastAtten: 0.08,
    highFreqScale: 1.1,
    subBassScale: 1.0,
    volScale: 1.12
  }
};

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function makeDriveCurve(drive: number): Float32Array<ArrayBuffer> {
  const n = 2048;
  const curve = new Float32Array(new ArrayBuffer(n * 4));
  const k = 1.4 + drive * 6.8;
  for (let i = 0; i < n; i++) {
    const x = (i * 2) / (n - 1) - 1;
    // 轻微偶次谐波不对称饱和，更像真实金属排气筒声波
    const shifted = x + 0.06 * x * x;
    curve[i] = Math.tanh(shifted * k) / Math.tanh(k);
  }
  return curve;
}

function createNoiseBuffer(ctx: AudioContext, seconds = 2.5): AudioBuffer {
  const len = Math.floor(ctx.sampleRate * seconds);
  const buf = ctx.createBuffer(1, len, ctx.sampleRate);
  const data = buf.getChannelData(0);
  for (let i = 0; i < len; i++) {
    data[i] = Math.random() * 2 - 1;
  }
  return buf;
}

function createExhaustIR(
  ctx: AudioContext,
  decay: number,
  brightness: number,
  pipeLength: number,
  seed: number
): AudioBuffer {
  const len = Math.max(256, Math.floor(ctx.sampleRate * decay));
  const buf = ctx.createBuffer(1, len, ctx.sampleRate);
  const data = buf.getChannelData(0);
  const rand = mulberry32(seed ^ 0x9e3779b9);

  const f1 = 240 / pipeLength;
  const f2 = 480 / pipeLength;
  const f3 = 720 / pipeLength;

  let lp = 0;
  const alpha = 0.12 + brightness * 0.48;
  let energy = 0;

  for (let i = 0; i < len; i++) {
    const t = i / ctx.sampleRate;
    const env = Math.exp(-t / (decay * 0.3));
    const white = rand() * 2 - 1;
    lp = lp + alpha * (white - lp);
    const modal =
      0.52 * Math.sin(2 * Math.PI * f1 * t) +
      0.3 * Math.sin(2 * Math.PI * f2 * t) +
      0.18 * Math.sin(2 * Math.PI * f3 * t);
    const s = (lp * 0.68 + modal * 0.32) * env;
    data[i] = s;
    energy += s * s;
  }

  const rms = Math.sqrt(energy / len) || 1;
  const norm = 0.28 / rms;
  for (let i = 0; i < len; i++) {
    data[i] *= norm;
  }
  return buf;
}

/**
 * 物理去电子味回火放炮合成：
 * 彻底移除类似电子鼓的 70Hz 正弦“咚”声，改用非周期排气超压爆震瞬态 + 金属长管多次不规则反射 + 空气激波带通。
 */
function createPopBuffers(ctx: AudioContext, preset: CarPreset): AudioBuffer[] {
  const sr = ctx.sampleRate;
  const buffers: AudioBuffer[] = [];
  const pipeL = Math.max(1.8, preset.sound.exhaustIR.pipeLength);
  const d1 = Math.max(24, Math.round(((2 * pipeL) / 480) * sr));
  const d2 = Math.max(18, Math.round(((1.15 * pipeL) / 480) * sr));

  for (let v = 0; v < 12; v++) {
    const rand = mulberry32(preset.sound.seed * 41 + v * 1013);
    const dur = 0.14 + rand() * 0.11;
    const len = Math.floor(sr * dur);
    const buf = ctx.createBuffer(1, len, sr);
    const out = buf.getChannelData(0);

    const comb1 = new Float32Array(d1);
    const comb2 = new Float32Array(d2);
    let i1 = 0;
    let i2 = 0;
    let lp1 = 0;
    let lp2 = 0;
    let hpX = 0;
    let hpY = 0;
    let outLp = 0;

    // 每次放炮模拟 1~2 次紧密贴合的未燃混合气微爆（带随机时间差，打破机械规整电子感）
    const secondHitAt = rand() < 0.45 ? 0.014 + rand() * 0.022 : 99;
    const snapWidth = 0.0014 + rand() * 0.0018;
    const blastDecay = 0.016 + rand() * 0.018;

    for (let i = 0; i < len; i++) {
      const t = i / sr;
      const n1 = rand() * 2 - 1;
      const n2 = rand() * 2 - 1;

      // 主空气激波（非对称负压回弹 + 宽频爆裂噪声，绝不使用纯正弦波）
      const env1 = Math.exp(-t / snapWidth);
      const envTail = Math.exp(-t / blastDecay);
      let raw = (n1 * 2.4 * env1 + n2 * 1.15 * envTail) * (1 - 0.35 * Math.exp(-t / 0.004));

      if (t >= secondHitAt) {
        const dt2 = t - secondHitAt;
        raw += (rand() * 2 - 1) * 1.6 * Math.exp(-dt2 / (snapWidth * 1.2));
      }

      // 高通 45Hz 去直流沉闷糊音
      const hp = raw - hpX + 0.988 * hpY;
      hpX = raw;
      hpY = hp;

      // 双段不锈钢排气管腔体阻尼反射（营造真实干脆的金属管壁“啪-轰”质感）
      const del1 = comb1[i1];
      lp1 = del1 * 0.42 + lp1 * 0.58;
      comb1[i1] = hp + lp1 * 0.56;
      i1 = (i1 + 1) % d1;

      const del2 = comb2[i2];
      lp2 = del2 * 0.52 + lp2 * 0.48;
      comb2[i2] = hp * 0.7 + lp2 * 0.44;
      i2 = (i2 + 1) % d2;

      const mixed = hp * 0.48 + lp1 * 0.64 + lp2 * 0.42;
      // 柔和低通裁掉 >2.4kHz 的塑料静电滋啦感，保留真实厚实爆裂感
      outLp += 0.34 * (mixed - outLp);
      out[i] = Math.tanh(outLp * 2.35) * 0.9;
    }
    buffers.push(buf);
  }
  return buffers;
}

function buildPeriodicWave(ctx: AudioContext, preset: CarPreset): PeriodicWave {
  const harmonics = 160;
  const real = new Float32Array(harmonics + 1);
  const imag = new Float32Array(harmonics + 1);
  const { cylinders } = preset;
  const { rolloff, halfOrder, irregularity, seed } = preset.sound;
  const rand = mulberry32(seed);

  for (let k = 1; k <= harmonics; k++) {
    let amp = 0;
    if (k % cylinders === 0) {
      const order = k / cylinders;
      // 强化第 1、2 阶低频基音能量，使低转速更浑厚
      const lowBoost = order <= 2 ? 1.55 : 1.0;
      amp = lowBoost / Math.pow(order, rolloff);
    } else if ((k * 2) % cylinders === 0) {
      const order = (k * 2) / cylinders;
      amp = (halfOrder * 0.85) / Math.pow(order, rolloff + 0.12);
    } else {
      amp = (irregularity * 0.22) / Math.pow(k / cylinders + 0.5, rolloff + 0.45);
    }
    const phase = rand() * Math.PI * 2;
    real[k] = amp * Math.cos(phase);
    imag[k] = amp * Math.sin(phase);
  }

  return ctx.createPeriodicWave(real, imag, { disableNormalization: false });
}

/** 生成紧致座舱声场润色 IR（极短 0.24s，彻底告别山洞空洞感，保留高级紧致立体感） */
function createCinemaHallIR(ctx: AudioContext, decay = 0.24): AudioBuffer {
  const sr = ctx.sampleRate;
  const len = Math.floor(sr * decay);
  const buf = ctx.createBuffer(2, len, sr);
  for (let ch = 0; ch < 2; ch++) {
    const data = buf.getChannelData(ch);
    const rand = mulberry32(ch === 0 ? 0x20261111 : 0x20269999);
    let lp = 0;
    for (let i = 0; i < len; i++) {
      const t = i / sr;
      const env = Math.exp(-t / (decay * 0.28));
      const w = rand() * 2 - 1;
      lp += 0.22 * (w - lp);
      data[i] = lp * env * 0.42;
    }
  }
  return buf;
}

/** 生成粉红低频喷气气流噪声（比白噪声温暖厚重 10 倍，接近机舱内真实喷气轰鸣） */
function createPinkNoiseBuffer(ctx: AudioContext, seconds = 3.0): AudioBuffer {
  const len = Math.floor(ctx.sampleRate * seconds);
  const buf = ctx.createBuffer(1, len, ctx.sampleRate);
  const data = buf.getChannelData(0);
  let b0 = 0, b1 = 0, b2 = 0, b3 = 0, b4 = 0, b5 = 0, b6 = 0;
  for (let i = 0; i < len; i++) {
    const white = Math.random() * 2 - 1;
    b0 = 0.99886 * b0 + white * 0.0555179;
    b1 = 0.99332 * b1 + white * 0.0750759;
    b2 = 0.96900 * b2 + white * 0.1538520;
    b3 = 0.86650 * b3 + white * 0.3104856;
    b4 = 0.55000 * b4 + white * 0.5329522;
    b5 = -0.7616 * b5 - white * 0.0168980;
    data[i] = (b0 + b1 + b2 + b3 + b4 + b5 + b6 + white * 0.5362) * 0.11;
    b6 = white * 0.115926;
  }
  return buf;
}

/** 生成极短静音 WAV Data URL，用于唤醒 iOS / 无线 CarPlay 的媒体音频输出路由 */
function createSilentWavUrl(): string {
  const sampleRate = 8000;
  const numSamples = 4000;
  const buffer = new ArrayBuffer(44 + numSamples * 2);
  const view = new DataView(buffer);
  const writeStr = (offset: number, s: string) => {
    for (let i = 0; i < s.length; i++) view.setUint8(offset + i, s.charCodeAt(i));
  };
  writeStr(0, 'RIFF');
  view.setUint32(4, 36 + numSamples * 2, true);
  writeStr(8, 'WAVE');
  writeStr(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  writeStr(36, 'data');
  view.setUint32(40, numSamples * 2, true);
  const bytes = new Uint8Array(buffer);
  let bin = '';
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return `data:audio/wav;base64,${btoa(bin)}`;
}

export interface CarPlayStateEvent {
  connected: boolean;
  portName: string;
  portType?: string;
  currentOutput?: string;
  isInitial: boolean;
}

interface NativeIosMessageHandler {
  postMessage: (msg: Record<string, unknown>) => void;
}

export interface NativeAndroidBridge {
  startService: (carName: string) => void;
  stopService: () => void;
  setAutoStop: (enabled: boolean) => void;
  ready: (autoStop: boolean) => void;
  copyText?: (text: string) => boolean;
  shareCsv?: (filename: string, text: string) => boolean;
}

declare global {
  interface Window {
    __bimmerAudioResume?: () => void;
    __bimmerNativeBridge?: boolean;
    __onNativeBridgeReady?: () => void;
    __onNativeSampleStatus?: (info: { packId: string; ready: boolean }) => void;
    __onCarPlayStateChange?: (event: CarPlayStateEvent) => void;
    BimmerAndroid?: NativeAndroidBridge;
    webkit?: {
      messageHandlers?: {
        bimmerNative?: NativeIosMessageHandler;
      };
    };
    Capacitor?: { isNativePlatform?: () => boolean; getPlatform?: () => string };
  }
}

export function getNativeIosBridge(): NativeIosMessageHandler | null {
  if (typeof window === 'undefined') return null;
  return window.webkit?.messageHandlers?.bimmerNative ?? null;
}

export function getNativeAndroidBridge(): NativeAndroidBridge | null {
  if (typeof window === 'undefined') return null;
  return window.BimmerAndroid ?? null;
}

function isNativeIosApp(): boolean {
  if (typeof window === 'undefined') return false;
  if (getNativeIosBridge()) return true;
  if (window.location.protocol === 'capacitor:') return true;
  const cap = window.Capacitor;
  if (cap?.isNativePlatform?.() && cap?.getPlatform?.() === 'ios') return true;
  return false;
}

export class EngineAudio {
  private ctx: AudioContext | null = null;
  private keepAliveAudio: HTMLAudioElement | null = null;
  private running = false;
  private usingNativeIos = false;
  private nativeSampleReadyPackId: string | null = null;
  private autoResumeAttempts = 0;
  private autoResumeTimer: number | null = null;
  private workletReady = false;
  private workletNode: AudioWorkletNode | null = null;

  // 燃油机核心链路
  private oscA: OscillatorNode | null = null;
  private oscB: OscillatorNode | null = null;
  private oscMix: GainNode | null = null;
  private preGain: GainNode | null = null;
  private driveShaper: WaveShaperNode | null = null;

  private onExhaust: BiquadFilterNode | null = null;
  private offExhaust: BiquadFilterNode | null = null;
  private burbleOsc: OscillatorNode | null = null;
  private burbleGain: GainNode | null = null;
  private onGain: GainNode | null = null;
  private offGain: GainNode | null = null;

  private firingEQ: BiquadFilterNode | null = null;
  private bodyEQ: BiquadFilterNode | null = null;
  private throatEQ: BiquadFilterNode | null = null;
  private midScoopEQ: BiquadFilterNode | null = null; // 汽车大消音鼓中频挖坑（去雅马哈摩托鼻音）
  private harshCutLP: BiquadFilterNode | null = null;
  private sampleEngine: SampleEngine | null = null;
  private sampleStatusMsg: string | null = null;
  private dryGain: GainNode | null = null;
  private wetGain: GainNode | null = null;
  private convolver: ConvolverNode | null = null;
  private highpass: BiquadFilterNode | null = null;
  private engineLevel: GainNode | null = null;

  // 车载低音炮次谐波通道 (42~115Hz 宝马座椅下低音炮黄金带)
  private subOsc1: OscillatorNode | null = null;
  private subOsc2: OscillatorNode | null = null;
  private subLP: BiquadFilterNode | null = null;
  private subGain: GainNode | null = null;

  // 进气/涡轮/机增
  private intakeFilter: BiquadFilterNode | null = null;
  private intakeGain: GainNode | null = null;
  private turboOsc: OscillatorNode | null = null;
  private turboGain: GainNode | null = null;
  private scOsc: OscillatorNode | null = null;
  private scOsc2: OscillatorNode | null = null;
  private scOsc3: OscillatorNode | null = null;
  private scAirFilter: BiquadFilterNode | null = null;
  private scFilter: BiquadFilterNode | null = null;
  private scGain: GainNode | null = null;

  // 纯电电影级 IMAX 科幻起飞 / 汉斯·季默 IconicSounds 专属合成通道
  private jetChordOscs: OscillatorNode[] = [];
  private jetChordFilter1: BiquadFilterNode | null = null;
  private jetChordFilter2: BiquadFilterNode | null = null;
  private jetChordGain: GainNode | null = null;
  private jetNoiseFilter: BiquadFilterNode | null = null;
  private jetNoiseGain: GainNode | null = null;
  private jetAirFilter: BiquadFilterNode | null = null;
  private jetAirGain: GainNode | null = null;
  private jetSubOscA: OscillatorNode | null = null;
  private jetSubOscB: OscillatorNode | null = null;
  private jetSubGain: GainNode | null = null;
  private jetHallConvolver: ConvolverNode | null = null;
  private jetWetGain: GainNode | null = null;
  private jetMasterBus: GainNode | null = null;
  private combConvolverConnected = false;
  private jetConvolverConnected = false;
  private jetBreathPhase = 0;
  private jetFormantEQ: BiquadFilterNode | null = null;

  // 混音总控与防破音限幅
  private mainComp: DynamicsCompressorNode | null = null;
  private duckGain: GainNode | null = null; // 放炮瞬态闪避（Backfire Ducking），爆裂瞬间主声让位 45%
  private speedBoostGain: GainNode | null = null;
  private popBus: GainNode | null = null;
  private limiterComp: DynamicsCompressorNode | null = null;
  private masterGain: GainNode | null = null;
  // 320Hz 以上座舱立体声微宽化（低频保持 100% 单声道绝不抵消低音炮）
  private stereoMidGain: GainNode | null = null;
  private stereoSideL: GainNode | null = null;
  private stereoSideR: GainNode | null = null;

  private noiseBuffer: AudioBuffer | null = null;
  private pinkNoiseBuffer: AudioBuffer | null = null;
  private popBuffers: AudioBuffer[] = [];
  private realPopBuffers: AudioBuffer[] = []; // 真车宝马 M4 GTS Fi 排气实录放炮采样池
  private realPopsLoaded = false;
  private tractorStarterBuffer: AudioBuffer | null = null; // 真单缸柴油拖拉机打火启动实录 WAV
  private starterBuffers = new Map<string, AudioBuffer>(); // 7 大车系极净棚录真车点火启动音（422KB 全覆盖）
  private starterLoading = new Map<string, Promise<AudioBuffer | null>>();
  private starterPeakRpm = 2200;
  private preset: CarPreset;
  private settings: AudioSettings;

  // 动态状态
  private boost = 0;
  private lastLoad = 0;
  private loadHistory: { t: number; load: number }[] = [];
  private attackTimer = 0;
  private attackCooldown = 0;
  private idleStillTimer = 0;
  private idleCalm = 1; // 0 = 行驶/踩油门全开, 1 = 原地静止怠速收阀（纯电绝对静音，油车极轻几乎听不到）
  private coastCalm = 0; // 0 = 给油/降档补油全开, 1 = 松油滑行瞬时收轻（消除 100→50 码飞机降落长鸣）
  private wasOverrun = false;
  private liftOffTimer = 0; // 松油瞬间节气门关闭泄压瞬态计时
  private flutterP1 = 0;
  private flutterP2 = 0;
  private flutterP3 = 0;
  private flutterSlow = 0;
  private cruiseTimer = 0; // 全速域定速巡航持续计时（覆盖 40~120+ km/h 智能关闭主动排气阀门）
  private cruiseCalm = 0; // 0 = 激进开阀, 1 = 平稳巡航关阀退隐
  private cruiseBreathPhase = 0; // 定速巡航极轻微道路风阻微呼吸（消除死板单频感）
  private lopePhase = 0;
  private starterFlareTimer = 0;
  private starterCrankTimer = 0; // 起动马达盘车期间短暂压低主引擎，等 0.42s 后轰然冷启动爆发！
  private starterDuration = 0.45;
  private lastOutputLevel = 0;

  constructor(initialPreset: CarPreset, initialSettings: AudioSettings) {
    this.preset = initialPreset;
    this.settings = initialSettings;
    if (typeof window !== 'undefined') {
      window.__onNativeSampleStatus = (info) => {
        if (info.ready && info.packId) {
          this.nativeSampleReadyPackId = info.packId;
          this.sampleStatusMsg = null;
        } else if (!info.packId) {
          this.nativeSampleReadyPackId = null;
        }
      };
    }
  }

  public isRunning(): boolean {
    return this.running;
  }

  public isWorkletActive(): boolean {
    return this.usingNativeIos || this.workletReady;
  }

  public isNativeEngineActive(): boolean {
    return this.usingNativeIos;
  }

  public isUsingRealSample(): boolean {
    if (this.usingNativeIos) {
      return Boolean(this.preset.samplePackId && this.nativeSampleReadyPackId === this.preset.samplePackId);
    }
    return Boolean(this.sampleEngine && this.sampleEngine.isReadyFor(this.preset.samplePackId));
  }

  public getSampleStatus(): string | null {
    return this.sampleStatusMsg;
  }

  public getAudioState(): string {
    if (this.usingNativeIos) {
      return this.running ? '原生常驻' : 'idle';
    }
    return this.ctx ? this.ctx.state : 'idle';
  }

  public getLastOutputLevel(): number {
    return this.lastOutputLevel;
  }

  private postNative(payload: Record<string, unknown>): boolean {
    const bridge = getNativeIosBridge();
    if (!bridge) return false;
    try {
      bridge.postMessage(payload);
      return true;
    } catch {
      return false;
    }
  }

  private syncNativePreset(): void {
    const p = this.preset;
    const pulse = p.sound.pulse;
    const pipe1 = pulse.pipes[0] ?? [2.2, 0.52];
    const pipe2 = pulse.pipes[1] ?? [1.25, 0.36];
    this.postNative({
      cmd: 'setPreset',
      packId: p.samplePackId ?? '',
      comb: {
        cylinders: p.cylinders,
        gains: pulse.gains,
        offsets: pulse.offsets,
        banks: pulse.banks ?? [],
        roughness: pulse.roughness,
        width: pulse.width ?? 1.15,
        maxTau: pulse.maxTau ?? 0.019,
        noise: pulse.noise ?? 0.22,
        crackle: pulse.crackle ?? 0.5,
        direct: pulse.direct ?? 0.44,
        mech: pulse.mech ?? 0.05,
        dieselKnock: pulse.dieselKnock ?? 0,
        pipeLen1: pipe1[0],
        pipeFb1: pipe1[1],
        pipeLen2: pipe2[0],
        pipeFb2: pipe2[1],
        bodyFreq: p.sound.body.freq,
        bodyGain: p.sound.body.gain,
        throatFreq: p.sound.throat?.freq ?? 225,
        throatGain: p.sound.throat?.gain ?? 3.6,
        halfOrder: p.sound.halfOrder,
        rolloff: p.sound.rolloff
      }
    });
  }

  private configureAudioSession(): void {
    // 原生 iOS App 由 AppDelegate.swift 严格控制 AVAudioSession(.playback + .mixWithOthers)，
    // 严禁在 WKWebView 里把 navigator.audioSession.type 改成 'playback'，否则会覆盖混音并顶停汽水音乐！
    if (isNativeIosApp()) return;
    const nav = navigator as Navigator & { audioSession?: { type: string } };
    try {
      if (nav.audioSession) {
        nav.audioSession.type = 'playback';
      }
    } catch {
      // 忽略不支持的浏览器
    }
  }

  private isMobileAudioHost(): boolean {
    if (typeof navigator === 'undefined') return false;
    return /Android|iPhone|iPad|iPod|Mobile/i.test(navigator.userAgent || '');
  }

  private isAndroidBrowser(): boolean {
    if (typeof navigator === 'undefined') return false;
    return /Android/i.test(navigator.userAgent || '');
  }

  private startCarPlayKeepAlive(): void {
    // 原生 iOS App 严禁播放 HTML <audio>；安卓 Chrome 同时播静音 <audio> + WebAudio 会引发蓝牙混音抢焦点咔顿
    if (isNativeIosApp() || this.isAndroidBrowser()) return;
    try {
      if (!this.keepAliveAudio) {
        const el = document.createElement('audio');
        el.src = createSilentWavUrl();
        el.loop = true;
        el.volume = 0.01;
        el.setAttribute('playsinline', 'true');
        el.setAttribute('webkit-playsinline', 'true');
        this.keepAliveAudio = el;
      }
      void this.keepAliveAudio.play().catch(() => {});
    } catch {
      // 忽略
    }
  }

  private bindAudioRecovery(ctx: AudioContext): void {
    // 供 iOS AppDelegate.swift 在汽水音乐起歌/切歌或 CarPlay 切换后调用，无感恢复声浪混音
    window.__bimmerAudioResume = () => {
      this.autoResumeAttempts = 0;
      void this.resumeIfNeeded();
    };

    ctx.onstatechange = () => {
      if (!this.running || !this.ctx) return;
      const st = this.ctx.state as string;
      if (st === 'running') {
        this.autoResumeAttempts = 0;
        const now = this.ctx.currentTime;
        this.masterGain?.gain.setTargetAtTime(this.settings.volume, now, 0.06);
        return;
      }
      if ((st === 'interrupted' || st === 'suspended') && this.autoResumeAttempts < 3) {
        this.autoResumeAttempts++;
        if (this.autoResumeTimer !== null) {
          window.clearTimeout(this.autoResumeTimer);
        }
        this.autoResumeTimer = window.setTimeout(() => {
          this.autoResumeTimer = null;
          if (this.running && this.ctx && (this.ctx.state as string) !== 'running') {
            void this.ctx.resume().catch(() => {});
          }
        }, 700);
      }
    };
  }

  private stopCarPlayKeepAlive(): void {
    try {
      this.keepAliveAudio?.pause();
    } catch {
      // 忽略
    }
  }

  public async start(playIgnition = true): Promise<void> {
    // 原生 iOS IPA 优先启用 Swift AVAudioEngine：完全脱离 WKWebView 锁屏限制，且与汽水音乐/高德导航 100% 稳定混音
    if (getNativeIosBridge()) {
      this.usingNativeIos = true;
      this.running = true;
      this.idleStillTimer = 0;
      this.syncNativePreset();
      this.postNative({
        cmd: 'start',
        packId: this.preset.samplePackId ?? ''
      });
      if (playIgnition) {
        if (this.preset.kind === 'ev-jet' || this.preset.id === 'bmw-i3-iconic') {
          this.playEvBootChime();
        } else {
          this.playStarter();
        }
      }
      return;
    }

    this.configureAudioSession();
    this.startCarPlayKeepAlive();

    let needBuild = false;
    if (!this.ctx) {
      const AudioCtx =
        window.AudioContext ||
        (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
      // 移动端采用 playback 大缓冲（60~80ms 抗安卓 Chrome 与蓝牙 A2DP 线程抖动，彻底根治一卡一卡欠载断音！）
      const hint: AudioContextLatencyCategory = this.isMobileAudioHost() ? 'playback' : 'balanced';
      this.ctx = new AudioCtx({ latencyHint: hint });
      this.bindAudioRecovery(this.ctx);
      needBuild = true;
    }

    // 在任何 await 之前同步解锁 iOS WKWebView AudioContext
    try {
      const unlockBuf = this.ctx.createBuffer(1, 1, this.ctx.sampleRate);
      const unlockSrc = this.ctx.createBufferSource();
      unlockSrc.buffer = unlockBuf;
      unlockSrc.connect(this.ctx.destination);
      unlockSrc.start(0);
    } catch {
      // 忽略
    }
    const resumePromise =
      this.ctx.state === 'suspended' ? this.ctx.resume().catch(() => undefined) : Promise.resolve();

    if (needBuild) {
      await this.buildGraph(this.ctx);
    }
    await resumePromise;

    if (this.ctx.state === 'suspended') {
      await this.ctx.resume().catch(() => undefined);
    }

    this.running = true;
    this.idleStillTimer = 0;
    this.applyPresetNodes();

    // 若当前车型使用真机实录采样包或极净真车点火启动音，等待加载就绪后再点火（单文件仅 ~55KB，<20ms 秒载！）
    const preloadTasks: Promise<unknown>[] = [];
    if (this.preset.samplePackId && this.sampleEngine) {
      preloadTasks.push(this.sampleEngine.loadPack(this.preset.samplePackId));
    }
    if (this.preset.id === 'tractor-195' && this.ctx && !this.tractorStarterBuffer) {
      preloadTasks.push(this.loadTractorStarterSample(this.ctx));
    }
    const starterPackId = resolveStarterPackId(this.preset);
    if (starterPackId && this.ctx && !this.starterBuffers.has(starterPackId)) {
      preloadTasks.push(this.loadStarterPackSample(this.ctx, starterPackId));
    }
    if (preloadTasks.length > 0) {
      await Promise.race([
        Promise.all(preloadTasks).catch(() => undefined),
        new Promise((r) => window.setTimeout(r, 1200))
      ]);
    }

    const now = this.ctx.currentTime;
    this.masterGain?.gain.cancelScheduledValues(now);
    this.masterGain?.gain.setTargetAtTime(this.settings.volume, now, 0.06);

    if (playIgnition) {
      if (this.preset.kind === 'ev-jet' || this.preset.id === 'bmw-i3-iconic') {
        this.playEvBootChime();
      } else {
        this.playStarter();
      }
    }
  }

  public async resumeIfNeeded(): Promise<void> {
    if (this.usingNativeIos) {
      if (this.running) {
        this.postNative({ cmd: 'start', packId: this.preset.samplePackId ?? '' });
      }
      return;
    }
    if (this.ctx && this.running) {
      this.configureAudioSession();
      this.startCarPlayKeepAlive();
      const st = this.ctx.state as string;
      if (st === 'suspended' || st === 'interrupted') {
        try {
          await this.ctx.resume();
          const now = this.ctx.currentTime;
          this.masterGain?.gain.setTargetAtTime(this.settings.volume, now, 0.06);
        } catch {
          // 忽略
        }
      }
    }
  }

  public stop(): void {
    this.running = false;
    if (this.usingNativeIos) {
      this.postNative({ cmd: 'stop' });
      return;
    }
    this.stopCarPlayKeepAlive();
    if (!this.ctx || !this.masterGain) return;
    const now = this.ctx.currentTime;
    this.masterGain.gain.cancelScheduledValues(now);
    this.masterGain.gain.setTargetAtTime(0.0001, now, 0.08);
  }

  public setPreset(preset: CarPreset): void {
    this.preset = preset;
    if (this.usingNativeIos || getNativeIosBridge()) {
      this.syncNativePreset();
    }
    if (this.ctx) {
      this.applyPresetNodes();
    }
  }

  public setSettings(settings: AudioSettings): void {
    this.settings = settings;
    this.workletNode?.port.postMessage({ type: 'pops', enabled: settings.popsEnabled });
    this.applyStereoWidth();
  }

  private applyStereoWidth(): void {
    if (!this.ctx || !this.stereoMidGain || !this.stereoSideL || !this.stereoSideR) return;
    const now = this.ctx.currentTime;
    const w = this.settings.stereoWidth === false ? 0 : 0.18;
    this.stereoMidGain.gain.setTargetAtTime(1 / (1 + w), now, 0.04);
    this.stereoSideL.gain.setTargetAtTime(w / (1 + w), now, 0.04);
    this.stereoSideR.gain.setTargetAtTime(-w / (1 + w), now, 0.04);
  }

  private async buildGraph(ctx: AudioContext): Promise<void> {
    this.noiseBuffer = createNoiseBuffer(ctx, 2.5);
    this.pinkNoiseBuffer = createPinkNoiseBuffer(ctx, 3.0);

    const mobileLite = this.isMobileAudioHost();
    if (ctx.audioWorklet) {
      try {
        const workletUrl = isNativeIosApp() ? '/worklets/engine-processor.js' : '/worklets/engine-processor.js?v=15';
        await ctx.audioWorklet.addModule(workletUrl);
        this.workletNode = new AudioWorkletNode(ctx, 'engine-processor', {
          numberOfInputs: 0,
          numberOfOutputs: 1,
          outputChannelCount: [1],
          processorOptions: {
            cylinders: this.preset.cylinders,
            mobileLite,
            ...this.preset.sound.pulse
          }
        });
        this.workletReady = true;
      } catch {
        this.workletReady = false;
      }
    }

    // --- 燃油引擎链路 ---
    this.oscA = ctx.createOscillator();
    this.oscB = ctx.createOscillator();
    const bankBGain = ctx.createGain();
    bankBGain.gain.value = 0.6;
    this.oscMix = ctx.createGain();
    this.oscMix.gain.value = this.workletReady ? 0.24 : 0.98;

    this.oscA.connect(this.oscMix);
    this.oscB.connect(bankBGain);
    bankBGain.connect(this.oscMix);

    this.preGain = ctx.createGain();
    this.preGain.gain.value = 1.05;
    if (this.workletNode) {
      this.workletNode.connect(this.preGain);
    }
    this.oscMix.connect(this.preGain);

    this.driveShaper = ctx.createWaveShaper();
    this.driveShaper.oversample = mobileLite ? 'none' : '2x';
    this.preGain.connect(this.driveShaper);

    this.onExhaust = ctx.createBiquadFilter();
    this.onExhaust.type = 'lowpass';
    this.offExhaust = ctx.createBiquadFilter();
    this.offExhaust.type = 'lowpass';

    this.onGain = ctx.createGain();
    this.offGain = ctx.createGain();
    this.onGain.gain.value = 0.7;
    this.offGain.gain.value = 0.3;

    this.burbleOsc = ctx.createOscillator();
    this.burbleOsc.type = 'triangle';
    this.burbleGain = ctx.createGain();
    this.burbleGain.gain.value = 0;
    this.burbleOsc.connect(this.burbleGain);
    this.burbleGain.connect(this.offExhaust);

    this.driveShaper.connect(this.onExhaust);
    this.driveShaper.connect(this.offExhaust);
    this.onExhaust.connect(this.onGain);
    this.offExhaust.connect(this.offGain);

    // 点火基频增强 + 排气腔体低频 + 排气喉音共鸣 + 刺耳高频柔化
    this.firingEQ = ctx.createBiquadFilter();
    this.firingEQ.type = 'peaking';
    this.firingEQ.Q.value = 1.5;
    this.firingEQ.gain.value = 3.2;

    this.bodyEQ = ctx.createBiquadFilter();
    this.bodyEQ.type = 'peaking';
    this.bodyEQ.Q.value = 1.1;

    this.throatEQ = ctx.createBiquadFilter();
    this.throatEQ.type = 'peaking';
    this.throatEQ.Q.value = 1.4;
    this.throatEQ.frequency.value = 210;
    this.throatEQ.gain.value = 4.2;

    // 轻度中频修饰（保留清晰发动机机械声，避免挖过头导致发空发闷）
    this.midScoopEQ = ctx.createBiquadFilter();
    this.midScoopEQ.type = 'peaking';
    this.midScoopEQ.frequency.value = 860;
    this.midScoopEQ.Q.value = 0.85;
    this.midScoopEQ.gain.value = -2.8;

    this.harshCutLP = ctx.createBiquadFilter();
    this.harshCutLP.type = 'lowpass';
    this.harshCutLP.frequency.value = 5200;
    this.harshCutLP.Q.value = 0.7;

    this.onGain.connect(this.firingEQ);
    this.offGain.connect(this.firingEQ);
    this.firingEQ.connect(this.bodyEQ);
    this.bodyEQ.connect(this.throatEQ);
    this.throatEQ.connect(this.midScoopEQ);
    this.midScoopEQ.connect(this.harshCutLP);

    // 排气管干湿卷积混响
    this.dryGain = ctx.createGain();
    this.wetGain = ctx.createGain();
    this.convolver = ctx.createConvolver();
    // 68Hz 高通切掉密闭车厢容易嗡嗡共振的次低频
    this.highpass = ctx.createBiquadFilter();
    this.highpass.type = 'highpass';
    this.highpass.frequency.value = 68;

    this.harshCutLP.connect(this.dryGain);
    this.convolver.connect(this.wetGain);
    this.dryGain.connect(this.highpass);
    this.wetGain.connect(this.highpass);
    this.combConvolverConnected = false;

    this.engineLevel = ctx.createGain();
    this.engineLevel.gain.value = 0.55;
    this.highpass.connect(this.engineLevel);

    // --- 独立车载低音炮次谐波通道 (42~115Hz) ---
    this.subOsc1 = ctx.createOscillator();
    this.subOsc1.type = 'sine';
    this.subOsc2 = ctx.createOscillator();
    this.subOsc2.type = 'triangle';
    const sub2Gain = ctx.createGain();
    sub2Gain.gain.value = 0.45;
    this.subLP = ctx.createBiquadFilter();
    this.subLP.type = 'lowpass';
    this.subLP.frequency.value = 128;
    this.subLP.Q.value = 1.2;
    this.subGain = ctx.createGain();
    this.subGain.gain.value = 0;

    this.subOsc1.connect(this.subLP);
    this.subOsc2.connect(sub2Gain);
    sub2Gain.connect(this.subLP);
    this.subLP.connect(this.subGain);

    // 进气 / 涡轮 / 机增
    const intakeSrc = ctx.createBufferSource();
    intakeSrc.buffer = this.noiseBuffer;
    intakeSrc.loop = true;
    this.intakeFilter = ctx.createBiquadFilter();
    this.intakeFilter.type = 'bandpass';
    this.intakeFilter.Q.value = 1.3;
    this.intakeGain = ctx.createGain();
    this.intakeGain.gain.value = 0;
    intakeSrc.connect(this.intakeFilter);
    this.intakeFilter.connect(this.intakeGain);

    this.turboOsc = ctx.createOscillator();
    this.turboOsc.type = 'sine';
    this.turboGain = ctx.createGain();
    this.turboGain.gain.value = 0;
    this.turboOsc.connect(this.turboGain);

    // 地狱猫 2.4L IHI 双螺杆纯净“猫叫”专属合成链路（真实 22.5 阶金属管哨 + 45 阶二次泛音，独立绕过 V8 低频压限！）：
    // 告别浑浊锯齿与宽带白噪，用高集中度 PeriodicWave([0, 1, 0, 0.08, 0.025]) + 2× 纯正弦泛音，直钻耳膜一听就起鸡皮疙瘩！
    this.scOsc = ctx.createOscillator();
    const scReal = new Float32Array(5);
    const scImag = new Float32Array([0, 1, 0, 0.08, 0.025]);
    this.scOsc.setPeriodicWave(ctx.createPeriodicWave(scReal, scImag));

    this.scOsc2 = ctx.createOscillator();
    this.scOsc2.type = 'sine';
    const sc2Gain = ctx.createGain();
    sc2Gain.gain.value = 0.22;

    this.scOsc3 = ctx.createOscillator();
    this.scOsc3.type = 'sine';
    const sc3Gain = ctx.createGain();
    sc3Gain.gain.value = 0.08;

    const scAirSrc = ctx.createBufferSource();
    scAirSrc.buffer = this.noiseBuffer;
    scAirSrc.loop = true;
    this.scAirFilter = ctx.createBiquadFilter();
    this.scAirFilter.type = 'bandpass';
    this.scAirFilter.Q.value = 5.0;
    const scAirGain = ctx.createGain();
    scAirGain.gain.value = 0.06;

    this.scFilter = ctx.createBiquadFilter();
    this.scFilter.type = 'peaking';
    this.scFilter.frequency.value = 1800;
    this.scFilter.Q.value = 1.4;
    this.scFilter.gain.value = 3.5;

    this.scGain = ctx.createGain();
    this.scGain.gain.value = 0;

    this.scOsc.connect(this.scFilter);
    this.scOsc2.connect(sc2Gain);
    sc2Gain.connect(this.scFilter);
    this.scOsc3.connect(sc3Gain);
    sc3Gain.connect(this.scFilter);
    scAirSrc.connect(this.scAirFilter);
    this.scAirFilter.connect(scAirGain);
    scAirGain.connect(this.scFilter);
    this.scFilter.connect(this.scGain);

    // --- 纯电 IMAX 电影院级低沉起飞 / BMW IconicSounds 专属合成通道 ---
    this.jetMasterBus = ctx.createGain();
    this.jetMasterBus.gain.value = 0;

    // 双级 24dB/oct 极温润低通滤波器（彻底消灭锯齿电子尖刺，变成好莱坞低音铜管与大提琴质感）
    this.jetChordFilter1 = ctx.createBiquadFilter();
    this.jetChordFilter1.type = 'lowpass';
    this.jetChordFilter1.frequency.value = 420;
    this.jetChordFilter1.Q.value = 0.85;

    this.jetChordFilter2 = ctx.createBiquadFilter();
    this.jetChordFilter2.type = 'lowpass';
    this.jetChordFilter2.frequency.value = 680;
    this.jetChordFilter2.Q.value = 0.7;

    this.jetChordGain = ctx.createGain();
    this.jetChordGain.gain.value = 0;

    // 6 声部宽阔失谐模拟铜管/管弦合声（成对左右微失谐，彻底告别干瘪单薄电子琴感）
    const padTypes: OscillatorType[] = ['sawtooth', 'sawtooth', 'triangle', 'triangle', 'sine', 'triangle'];
    const padWeights = [0.28, 0.28, 0.24, 0.22, 0.26, 0.16];
    this.jetChordOscs = padTypes.map((type, idx) => {
      const osc = ctx.createOscillator();
      osc.type = type;
      const g = ctx.createGain();
      g.gain.value = padWeights[idx];
      osc.connect(g);
      g.connect(this.jetChordFilter1!);
      return osc;
    });
    this.jetChordFilter1.connect(this.jetChordFilter2);
    this.jetChordFilter2.connect(this.jetChordGain);

    // 宽体机舱低沉喷气轰鸣（粉红噪声经柔和低通，像隔着客机舷窗听到的浑厚引擎推进）
    const jetNoiseSrc = ctx.createBufferSource();
    jetNoiseSrc.buffer = this.pinkNoiseBuffer;
    jetNoiseSrc.loop = true;
    this.jetNoiseFilter = ctx.createBiquadFilter();
    this.jetNoiseFilter.type = 'lowpass';
    this.jetNoiseFilter.Q.value = 1.1;
    this.jetNoiseFilter.frequency.value = 260;
    this.jetNoiseGain = ctx.createGain();
    this.jetNoiseGain.gain.value = 0;
    jetNoiseSrc.connect(this.jetNoiseFilter);
    this.jetNoiseFilter.connect(this.jetNoiseGain);

    // 柔化涡扇空气滑流声（宽带通粉红噪声代替刺耳正弦警报，听感丝滑高级）
    const jetAirSrc = ctx.createBufferSource();
    jetAirSrc.buffer = this.pinkNoiseBuffer;
    jetAirSrc.loop = true;
    this.jetAirFilter = ctx.createBiquadFilter();
    this.jetAirFilter.type = 'bandpass';
    this.jetAirFilter.Q.value = 2.6;
    this.jetAirFilter.frequency.value = 520;
    this.jetAirGain = ctx.createGain();
    this.jetAirGain.gain.value = 0;
    jetAirSrc.connect(this.jetAirFilter);
    this.jetAirFilter.connect(this.jetAirGain);

    // IMAX 影院级双低音炮铺底（±0.55Hz 轻微拍频产生真实低频呼吸震颤，专喂宝马座椅下低音炮）
    this.jetSubOscA = ctx.createOscillator();
    this.jetSubOscA.type = 'sine';
    this.jetSubOscB = ctx.createOscillator();
    this.jetSubOscB.type = 'triangle';
    const jetSubBLp = ctx.createBiquadFilter();
    jetSubBLp.type = 'lowpass';
    jetSubBLp.frequency.value = 115;
    const jetSubBGain = ctx.createGain();
    jetSubBGain.gain.value = 0.42;
    this.jetSubGain = ctx.createGain();
    this.jetSubGain.gain.value = 0;
    this.jetSubOscA.connect(this.jetSubGain);
    this.jetSubOscB.connect(jetSubBLp);
    jetSubBLp.connect(jetSubBGain);
    jetSubBGain.connect(this.jetSubGain);

    // 紧致座舱微润色（彻底告别山洞空洞感：高比例干声 + 极克制短尾音 + 动态共振峰贴身质感）
    this.jetFormantEQ = ctx.createBiquadFilter();
    this.jetFormantEQ.type = 'peaking';
    this.jetFormantEQ.frequency.value = 340;
    this.jetFormantEQ.Q.value = 1.6;
    this.jetFormantEQ.gain.value = 5.5;

    this.jetHallConvolver = ctx.createConvolver();
    this.jetHallConvolver.buffer = createCinemaHallIR(ctx, 0.24);
    const jetDry = ctx.createGain();
    jetDry.gain.value = 0.94;
    this.jetWetGain = ctx.createGain();
    this.jetWetGain.gain.value = 0.14;

    this.jetChordGain.connect(this.jetFormantEQ);
    this.jetFormantEQ.connect(jetDry);
    this.jetAirGain.connect(jetDry);
    jetDry.connect(this.jetMasterBus);
    this.jetHallConvolver.connect(this.jetWetGain);
    this.jetWetGain.connect(this.jetMasterBus);
    this.jetConvolverConnected = false;
    this.jetNoiseGain.connect(this.jetMasterBus);
    this.jetSubGain.connect(this.jetMasterBus);

    // --- 总线压缩、放炮瞬态闪避（Backfire Ducking）、软限幅与 320Hz+ 座舱立体声宽化 ---
    this.mainComp = ctx.createDynamicsCompressor();
    this.mainComp.threshold.value = -12;
    this.mainComp.knee.value = 10;
    this.mainComp.ratio.value = 3.2;
    this.mainComp.attack.value = 0.01;
    this.mainComp.release.value = 0.14;

    this.engineLevel.connect(this.mainComp);
    this.subGain.connect(this.mainComp);
    this.intakeGain.connect(this.mainComp);
    this.turboGain.connect(this.mainComp);
    this.jetMasterBus.connect(this.mainComp);

    // 挂载多转速层真车实录采样引擎（输出直接进入主压缩总线，享受随车速增益、防破音与低音炮协同）
    this.sampleEngine = new SampleEngine(ctx, this.mainComp, (msg) => {
      this.sampleStatusMsg = msg;
    });

    // 异步加载 8 段真车宝马 M4 GTS Fi 排气实录放炮采样 + 真单缸拖拉机实录打火启动声
    void this.loadRealPopSamples(ctx);
    void this.loadTractorStarterSample(ctx);

    this.duckGain = ctx.createGain();
    this.duckGain.gain.value = 1.0;

    this.speedBoostGain = ctx.createGain();
    this.speedBoostGain.gain.value = 1.0;
    this.mainComp.connect(this.duckGain);
    this.duckGain.connect(this.speedBoostGain);
    // 地狱猫机械增压猫叫直接汇入 speedBoostGain，彻底绕过被 V8 低频压扁的 mainComp，保证猫叫永远清晰突出！
    this.scGain.connect(this.speedBoostGain);

    this.limiterComp = ctx.createDynamicsCompressor();
    this.limiterComp.threshold.value = -4.5;
    this.limiterComp.knee.value = 6;
    this.limiterComp.ratio.value = 16;
    this.limiterComp.attack.value = 0.002;
    this.limiterComp.release.value = 0.11;

    this.speedBoostGain.connect(this.limiterComp);

    // 回火总线经柔和低通滤波（去除刺耳高频毛刺），配合主声闪避让真车放炮更加清脆炸裂
    const popSmoothLP = ctx.createBiquadFilter();
    popSmoothLP.type = 'lowpass';
    popSmoothLP.frequency.value = 3800;
    popSmoothLP.Q.value = 0.7;
    this.popBus = ctx.createGain();
    this.popBus.gain.value = 0.68;
    this.popBus.connect(popSmoothLP);
    popSmoothLP.connect(this.limiterComp);

    // 充足响度 + 0.90 透明软削波保护，让音量齐平音乐 App 且绝不破音
    const preMaster = ctx.createGain();
    preMaster.gain.value = 1.12;
    const softGuard = ctx.createWaveShaper();
    const guardCurve = new Float32Array(new ArrayBuffer(4097 * 4));
    for (let i = 0; i < 4097; i++) {
      const x = i / 2048 - 1;
      const a = Math.abs(x);
      guardCurve[i] = a <= 0.9 ? x : Math.sign(x) * (0.9 + 0.08 * Math.tanh((a - 0.9) / 0.08));
    }
    softGuard.curve = guardCurve;

    this.masterGain = ctx.createGain();
    this.masterGain.gain.value = 0.0001;

    this.limiterComp.connect(preMaster);
    preMaster.connect(softGuard);
    softGuard.connect(this.masterGain);

    // 320Hz 以上轻量立体声声场宽化（低频保持 100% 单声道不抵消低音炮，中高频形成环绕立体感）
    if (typeof ctx.createChannelMerger === 'function' && typeof ctx.createDelay === 'function') {
      const stereoHP = ctx.createBiquadFilter();
      stereoHP.type = 'highpass';
      stereoHP.frequency.value = 320;
      stereoHP.Q.value = 0.5;

      const stereoAP = ctx.createBiquadFilter();
      stereoAP.type = 'allpass';
      stereoAP.frequency.value = 1200;
      stereoAP.Q.value = 0.65;

      const stereoDelay = ctx.createDelay(0.05);
      stereoDelay.delayTime.value = 0.007;

      const merger = ctx.createChannelMerger(2);
      this.stereoMidGain = ctx.createGain();
      this.stereoSideL = ctx.createGain();
      this.stereoSideR = ctx.createGain();

      this.masterGain.connect(this.stereoMidGain);
      this.stereoMidGain.connect(merger, 0, 0);
      this.stereoMidGain.connect(merger, 0, 1);

      this.masterGain.connect(stereoHP);
      stereoHP.connect(stereoAP);
      stereoAP.connect(stereoDelay);
      stereoDelay.connect(this.stereoSideL);
      stereoDelay.connect(this.stereoSideR);
      this.stereoSideL.connect(merger, 0, 0);
      this.stereoSideR.connect(merger, 0, 1);
      merger.connect(ctx.destination);
      this.applyStereoWidth();
    } else {
      this.masterGain.connect(ctx.destination);
    }

    // 启动常驻源
    this.oscA.start();
    this.oscB.start();
    this.burbleOsc.start();
    this.subOsc1.start();
    this.subOsc2.start();
    intakeSrc.start();
    this.turboOsc.start();
    this.scOsc.start();
    this.scOsc2.start();
    this.scOsc3.start();
    scAirSrc.start();
    this.jetChordOscs.forEach((o) => o.start());
    jetNoiseSrc.start();
    jetAirSrc.start();
    this.jetSubOscA.start();
    this.jetSubOscB.start();
  }

  private applyPresetNodes(): void {
    if (!this.ctx) return;
    const p = this.preset;
    const s = p.sound;

    if (this.workletNode) {
      this.workletNode.port.postMessage({
        type: 'config',
        config: {
          cylinders: p.cylinders,
          ...s.pulse
        }
      });
      this.workletNode.port.postMessage({ type: 'pops', enabled: this.settings.popsEnabled });
    }

    const wave = buildPeriodicWave(this.ctx, p);
    this.oscA?.setPeriodicWave(wave);
    this.oscB?.setPeriodicWave(wave);

    if (this.driveShaper) {
      this.driveShaper.curve = makeDriveCurve(s.drive);
    }

    if (this.bodyEQ) {
      this.bodyEQ.frequency.value = s.body.freq;
      this.bodyEQ.gain.value = s.body.gain;
    }

    if (this.throatEQ) {
      this.throatEQ.frequency.value = s.throat?.freq ?? 220;
      this.throatEQ.gain.value = s.throat?.gain ?? 4.2;
    }

    if (this.highpass) {
      this.highpass.frequency.value = (s.pulse.dieselKnock ?? 0) > 0.1 ? 38 : 68;
    }
    if (this.midScoopEQ) {
      this.midScoopEQ.gain.value = (s.pulse.dieselKnock ?? 0) > 0.1 ? 1.5 : -2.8;
    }

    // 按当前车型动态挂接/断开高耗能卷积混响节点（移动端关闭重型实时长卷积，彻底省出音频线程算力防安卓 Chrome 卡顿！）
    const mobileLite = this.isMobileAudioHost();
    const needJetConvolver = !mobileLite && p.kind === 'ev-jet';
    const needCombConvolver = !mobileLite && p.kind === 'combustion' && !p.samplePackId && (s.pulse.dieselKnock ?? 0) <= 0.1;

    if (this.harshCutLP && this.convolver) {
      if (needCombConvolver && !this.combConvolverConnected) {
        this.harshCutLP.connect(this.convolver);
        this.combConvolverConnected = true;
      } else if (!needCombConvolver && this.combConvolverConnected) {
        try {
          this.harshCutLP.disconnect(this.convolver);
        } catch {
          // 忽略
        }
        this.combConvolverConnected = false;
      }
    }

    if (this.jetFormantEQ && this.jetHallConvolver) {
      if (needJetConvolver && !this.jetConvolverConnected) {
        this.jetFormantEQ.connect(this.jetHallConvolver);
        this.jetConvolverConnected = true;
      } else if (!needJetConvolver && this.jetConvolverConnected) {
        try {
          this.jetFormantEQ.disconnect(this.jetHallConvolver);
        } catch {
          // 忽略
        }
        this.jetConvolverConnected = false;
      }
    }

    if (this.convolver && this.dryGain && this.wetGain) {
      if (needCombConvolver) {
        this.convolver.buffer = createExhaustIR(
          this.ctx,
          s.exhaustIR.decay,
          s.exhaustIR.brightness,
          s.exhaustIR.pipeLength,
          s.seed
        );
      }
      this.dryGain.gain.value = needCombConvolver ? 1 - s.exhaustIR.wet * 0.42 : 0.96;
      this.wetGain.gain.value = needCombConvolver ? s.exhaustIR.wet : 0.0001;
    }

    this.popBuffers = createPopBuffers(this.ctx, p);

    // 若该车型带有真车实录采样包，立即异步加载并无缝接管引擎声音；否则关闭采样通道
    if (this.sampleEngine) {
      if (p.samplePackId) {
        void this.sampleEngine.loadPack(p.samplePackId);
      } else {
        this.sampleEngine.stopActive();
        this.sampleStatusMsg = null;
      }
    }

    // 切车时静默预载该车系专属极净点火启动音 (~55KB)
    const stId = resolveStarterPackId(p);
    if (stId && this.ctx && !this.starterBuffers.has(stId)) {
      void this.loadStarterPackSample(this.ctx, stId);
    }
  }

  private async loadStarterPackSample(ctx: AudioContext, packId: string): Promise<AudioBuffer | null> {
    const cached = this.starterBuffers.get(packId);
    if (cached) return cached;
    const inflight = this.starterLoading.get(packId);
    if (inflight) return inflight;

    const task = (async () => {
      try {
        const res = await fetch(`/samples/starters/${packId}.wav`);
        if (!res.ok && res.status !== 0) return null;
        const arr = await res.arrayBuffer();
        const buf = decodePcm16WavFast(ctx, arr) ?? (await ctx.decodeAudioData(arr.slice(0)));
        this.starterBuffers.set(packId, buf);
        return buf;
      } catch {
        return null;
      } finally {
        this.starterLoading.delete(packId);
      }
    })();

    this.starterLoading.set(packId, task);
    return task;
  }

  /** BMW IconicSounds 专属开机科幻渐强和弦（模拟按宝马蓝色启动键的声音） */
  public playEvBootChime(): void {
    if (this.usingNativeIos) {
      this.postNative({ cmd: 'evChime' });
      return;
    }
    if (!this.ctx || !this.popBus) return;
    const now = this.ctx.currentTime;
    const notes = [146.83, 220.0, 293.66, 369.99]; // D 大九科幻启动和弦
    notes.forEach((freq, i) => {
      const osc = this.ctx!.createOscillator();
      osc.type = i % 2 === 0 ? 'sine' : 'triangle';
      osc.frequency.setValueAtTime(freq * 0.92, now);
      osc.frequency.exponentialRampToValueAtTime(freq, now + 0.55);

      const g = this.ctx!.createGain();
      g.gain.setValueAtTime(0.0001, now);
      g.gain.linearRampToValueAtTime(0.16, now + 0.25 + i * 0.06);
      g.gain.exponentialRampToValueAtTime(0.0001, now + 1.35);

      osc.connect(g);
      g.connect(this.popBus!);
      osc.start(now);
      osc.stop(now + 1.4);
    });
  }

  /** 按 7 大发动机布局定制极净清脆机械起动马达 + 两段式冷启动咆哮（彻底告别电子哇哇音与吵杂街头录音！） */
  public playStarter(): void {
    const p = this.preset;
    const isTractor = p.id === 'tractor-195';

    const isMuscleV8 = p.id === 'dodge-hellcat';
    const isCrossV8 =
      p.cylinders === 8 &&
      (p.id === 'amg-gt' || p.id === 'bmw-m5' || p.id === 'bmw-x5m' || p.id === 'bmw-m3-e92' || p.id === 'porsche-panamera-gts');
    const isExoticV10V12 = p.cylinders >= 10;
    const isFlatPlaneV8 =
      p.cylinders === 8 && (p.id === 'ferrari-458' || p.id === 'mclaren-765lt' || p.id === 'lambo-temerario');
    const isPorscheF6 = p.id === 'porsche-gt3rs' || p.id === 'porsche-turbos';
    const isFourFiveCyl = p.cylinders === 4 || p.cylinders === 5;

    const starterPackId = resolveStarterPackId(p);
    const starterMeta = starterPackId ? STARTER_PACK_META[starterPackId] : null;

    if (starterPackId && starterMeta) {
      this.starterCrankTimer = starterMeta.catchSec;
      this.starterDuration = starterMeta.flareSec;
      this.starterFlareTimer = starterMeta.flareSec;
      this.starterPeakRpm = starterMeta.peakRpm;

      if (this.usingNativeIos) {
        this.postNative({
          cmd: 'starter',
          cylinders: p.cylinders,
          isTractor: false,
          starterPackId,
          gearHz: 410,
          crankHz: 7.2,
          crankSec: starterMeta.catchSec
        });
        return;
      }

      const stBuf = this.starterBuffers.get(starterPackId);
      if (stBuf && this.ctx && this.limiterComp) {
        // 直连 limiterComp（绕过 3.8kHz 低通），完整保留棚录真车点火马达的清脆机械高频齿感！
        const src = this.ctx.createBufferSource();
        src.buffer = stBuf;
        const g = this.ctx.createGain();
        g.gain.value = 0.84;
        src.connect(g);
        g.connect(this.limiterComp);
        src.start();
        return;
      }
    }

    // 兜底机械启动规格（含 195 拖拉机真机打火采样）
    const starterSpec = isTractor
      ? { crankSec: 0.95, tailSec: 0.16, gearHz: 210, crankHz: 3.6, peakRpm: 1450, flareSec: 1.5 }
      : isMuscleV8
        ? { crankSec: 0.58, tailSec: 0.12, gearHz: 275, crankHz: 5.2, peakRpm: 2150, flareSec: 2.3 }
        : isCrossV8
          ? { crankSec: 0.54, tailSec: 0.12, gearHz: 330, crankHz: 6.0, peakRpm: 2220, flareSec: 2.25 }
          : isExoticV10V12
            ? { crankSec: 0.40, tailSec: 0.11, gearHz: 560, crankHz: 9.2, peakRpm: 2950, flareSec: 2.4 }
            : isFlatPlaneV8
              ? { crankSec: 0.42, tailSec: 0.11, gearHz: 510, crankHz: 8.5, peakRpm: 2750, flareSec: 2.35 }
              : isPorscheF6
                ? { crankSec: 0.44, tailSec: 0.12, gearHz: 470, crankHz: 7.8, peakRpm: 2450, flareSec: 2.2 }
                : isFourFiveCyl
                  ? { crankSec: 0.46, tailSec: 0.12, gearHz: 435, crankHz: 7.0, peakRpm: 2000, flareSec: 1.9 }
                  : { crankSec: 0.48, tailSec: 0.12, gearHz: 410, crankHz: 7.2, peakRpm: 2080, flareSec: 2.15 };

    this.starterCrankTimer = starterSpec.crankSec;
    this.starterDuration = starterSpec.flareSec;
    this.starterFlareTimer = starterSpec.flareSec;
    this.starterPeakRpm = starterSpec.peakRpm;

    if (this.usingNativeIos) {
      this.postNative({
        cmd: 'starter',
        cylinders: p.cylinders,
        isTractor,
        gearHz: starterSpec.gearHz,
        crankHz: starterSpec.crankHz,
        crankSec: starterSpec.crankSec
      });
      return;
    }
    if (!this.ctx || !this.popBus) return;

    // 195 拖拉机优先播放 100% 真机实录打火启动声（starter.wav），盘车 1.45s 后无缝衔接真机怠速采样！
    if (isTractor && this.tractorStarterBuffer) {
      this.starterCrankTimer = 1.45;
      this.starterFlareTimer = 0.55;
      this.starterDuration = 0.55;
      const src = this.ctx.createBufferSource();
      src.buffer = this.tractorStarterBuffer;
      const g = this.ctx.createGain();
      g.gain.value = 1.05;
      src.connect(g);
      g.connect(this.popBus);
      src.start();
      return;
    }

    const sr = this.ctx.sampleRate;
    const totalDur = starterSpec.crankSec + starterSpec.tailSec;
    const len = Math.floor(sr * totalDur);
    const buf = this.ctx.createBuffer(1, len, sr);
    const data = buf.getChannelData(0);

    // 宽 Q 值真实金属外壳与齿圈共振（零哇哇电子鸟叫，清脆干净高级机械味！）
    const toothBp = makeOfflineBP(sr, starterSpec.gearHz * 2.1, 1.1);
    const bodyBp = makeOfflineBP(sr, starterSpec.gearHz * 0.92, 1.0);
    const brushBp = makeOfflineBP(sr, 2850, 0.9);
    const compLp = makeOfflineLP(sr, 260, 0.85);
    const clickHp = makeOfflineHP(sr, 900, 0.7);
    const outHp = makeOfflineHP(sr, 65, 0.7);

    let gearPh = 0;
    let beatPh = 0;
    let lastBeat = -1;
    let beatEnv = 0;
    let beatRand = 1.0;
    const aBeatDecay = Math.exp(-1 / (sr * 0.036));
    let rng = (p.sound.seed * 2654435761) >>> 0 || 195;
    const nextRand = () => {
      rng = (Math.imul(rng, 1664525) + 1013904223) >>> 0;
      return rng / 4294967296;
    };

    for (let i = 0; i < len; i++) {
      const t = i / sr;
      const inTail = t >= starterSpec.crankSec;
      const tailT = Math.max(0, t - starterSpec.crankSec);

      const compLobe = 0.5 + 0.5 * Math.cos(beatPh);
      const compSharp = Math.pow(compLobe, 2.4);
      const speedMul = inTail
        ? 1 + 0.35 * Math.min(1, tailT / 0.05)
        : (0.82 + 0.18 * Math.min(1, t / 0.04)) * (1 - 0.095 * compSharp);

      beatPh += (2 * Math.PI * starterSpec.crankHz * speedMul) / sr;
      gearPh += (2 * Math.PI * starterSpec.gearHz * speedMul) / sr;

      const bIdx = Math.floor(beatPh / (2 * Math.PI));
      if (!inTail && bIdx !== lastBeat) {
        lastBeat = bIdx;
        beatEnv = 0.84 + 0.16 * nextRand();
        beatRand = 0.9 + 0.1 * nextRand();
      }
      beatEnv *= aBeatDecay;

      const w = nextRand() * 2 - 1;
      const w2 = nextRand() * 2 - 1;

      // 1. 电磁吸合小齿轮清脆“咔哒”咬合声 (0~12ms)
      const sol = stepOfflineBq(clickHp, (w * 0.9 + w2 * 0.5) * Math.exp(-t / 0.0045)) * 0.75;

      // 2. 飞轮大齿圈 & 行星减速齿轮清脆机械咬合（软锯齿丰富齿频 + 噪声调幅，绝无电子哇哇感）
      const saw = ((gearPh % (2 * Math.PI)) / Math.PI) - 1;
      const toothExc = (saw * 0.48 + w * 0.52) * (0.32 + 0.68 * beatEnv) * beatRand;
      const gearSig = stepOfflineBq(toothBp, toothExc) * 0.95 + stepOfflineBq(bodyBp, toothExc) * 0.65;

      // 3. 直流马达碳刷 + 高速齿尖清脆摩擦质感
      const brushSig = stepOfflineBq(brushBp, w2 * (0.28 + 0.72 * beatEnv) * beatRand) * 0.42;

      // 4. 气缸压缩稳健闷拍
      const compSig = stepOfflineBq(compLp, (w * 0.75 + Math.sin(beatPh) * 0.45) * beatEnv) * 0.95;

      const env = Math.min(1, t / 0.004) * (inTail ? Math.exp(-tailT / 0.038) : 1);
      const raw = stepOfflineBq(outHp, (gearSig + brushSig + compSig) * env + sol);
      data[i] = Math.tanh(raw * 1.45) * 0.78;
    }

    const src = this.ctx.createBufferSource();
    src.buffer = buf;
    const g = this.ctx.createGain();
    g.gain.value = 0.68;
    src.connect(g);
    g.connect(this.popBus);
    src.start();
  }

  private async loadRealPopSamples(ctx: AudioContext): Promise<void> {
    if (this.realPopsLoaded) return;
    try {
      const res = await fetch('/samples/pops/manifest.json');
      if (!res.ok && res.status !== 0) return;
      const manifest = (await res.json()) as { files?: string[] };
      if (!Array.isArray(manifest.files) || manifest.files.length === 0) return;
      const decoded = await Promise.all(
        manifest.files.map(async (f) => {
          const r = await fetch(`/samples/pops/${f}`);
          if (!r.ok && r.status !== 0) throw new Error(`HTTP ${r.status}`);
          const arr = await r.arrayBuffer();
          return ctx.decodeAudioData(arr);
        })
      );
      this.realPopBuffers = decoded;
      this.realPopsLoaded = true;
    } catch {
      // 加载失败时静默使用物理回火兜底
    }
  }

  private async loadTractorStarterSample(ctx: AudioContext): Promise<void> {
    if (this.tractorStarterBuffer) return;
    try {
      const r = await fetch('/samples/tractor_195/starter.wav');
      if (!r.ok && r.status !== 0) return;
      const arr = await r.arrayBuffer();
      this.tractorStarterBuffer = await ctx.decodeAudioData(arr);
    } catch {
      // 静默回退物理起动马达
    }
  }

  /** 触发单次排气管回火放炮（优先使用 100% 真车宝马 M4 GTS 实录采样！） */
  public triggerPop(strength = 1.0): void {
    if (!this.running || !this.settings.popsEnabled) return;
    if (this.preset.kind === 'ev-jet') return;

    const intensityScale = 0.42 + this.settings.intensity * 0.42;
    const targetGain = Math.min(0.78, this.preset.sound.pops * strength * intensityScale);

    if (this.usingNativeIos) {
      const rate = 0.92 + Math.random() * 0.16 + this.settings.tone * 0.08;
      this.postNative({ cmd: 'pop', strength: targetGain, rate });
      return;
    }

    if (!this.ctx || !this.popBus) return;

    const pool = this.realPopBuffers.length > 0 ? this.realPopBuffers : this.popBuffers;
    if (pool.length === 0) return;

    const buf = pool[Math.floor(Math.random() * pool.length)];
    const src = this.ctx.createBufferSource();
    src.buffer = buf;
    // 真实回火采样做极克制的音高微变化（±8%），既每声不重样又不失真变电子味
    const rateRange = this.realPopBuffers.length > 0 ? 0.16 : 0.26;
    const rateBase = this.realPopBuffers.length > 0 ? 0.92 : 0.84;
    src.playbackRate.value = rateBase + Math.random() * rateRange + this.settings.tone * 0.08;

    const now = this.ctx.currentTime;
    const g = this.ctx.createGain();
    // 8ms 极柔起音包络，防止与引擎低频同相叠加瞬时打穿扬声器破音
    g.gain.setValueAtTime(0.001, now);
    g.gain.linearRampToValueAtTime(targetGain, now + 0.008);

    // 放炮瞬态闪避（Backfire Ducking）：3ms 快速将主声浪下压 45%，18ms 后 30ms 丝滑回弹，让真车放炮层次感拉满！
    if (this.duckGain) {
      const dg = this.duckGain.gain;
      dg.cancelScheduledValues(now);
      dg.setTargetAtTime(0.54, now, 0.003);
      dg.setTargetAtTime(1.0, now + 0.018, 0.03);
    }

    src.connect(g);
    g.connect(this.popBus);
    src.start(now);
  }

  /** 触发涡轮泄压阀（BOV） */
  public triggerBlowOff(boostLevel: number): void {
    if (!this.running) return;
    if (this.preset.kind === 'ev-jet') return;
    const strength = this.preset.sound.blowOff * boostLevel;
    if (strength < 0.08) return;

    if (this.usingNativeIos) {
      this.postNative({ cmd: 'bov', strength: Math.min(0.45, strength * 0.42) });
      return;
    }

    if (!this.ctx || !this.mainComp || !this.noiseBuffer) return;

    const now = this.ctx.currentTime;
    const src = this.ctx.createBufferSource();
    src.buffer = this.noiseBuffer;

    // 真实短促干脆的 0.16s 涡轮泄压“呲-嚓”气阀声（彻底告别 0.42s 滑频飞机降落音！）
    const bp = this.ctx.createBiquadFilter();
    bp.type = 'bandpass';
    bp.Q.value = 3.2;
    bp.frequency.setValueAtTime(2650, now);
    bp.frequency.linearRampToValueAtTime(2200, now + 0.15);

    const g = this.ctx.createGain();
    const peak = Math.min(0.36, strength * 0.34);
    g.gain.setValueAtTime(0.001, now);
    g.gain.linearRampToValueAtTime(peak, now + 0.012);
    g.gain.linearRampToValueAtTime(peak * 0.35, now + 0.048);
    g.gain.linearRampToValueAtTime(peak * 0.72, now + 0.078);
    g.gain.exponentialRampToValueAtTime(0.001, now + 0.16);

    src.connect(bp);
    bp.connect(g);
    g.connect(this.mainComp);
    src.start(now);
    src.stop(now + 0.17);
  }

  /** ZF 8AT / M DCT / DSG 高负载升档紧致低沉换挡冲击声（195 拖拉机自动切为金属挂挡“咔哒”齿轮声） */
  public triggerShiftThump(strength = 0.48): void {
    if (!this.running || this.preset.soundClass === 'ev-oem') return;
    if (this.usingNativeIos) {
      this.postNative({ cmd: 'shiftThump', strength: Math.max(0.08, Math.min(0.75, strength)) });
      return;
    }
    if (!this.ctx || !this.popBus) return;
    const now = this.ctx.currentTime;

    if ((this.preset.sound.pulse.dieselKnock ?? 0) > 0.1) {
      // 195 手扶拖拉机挂挡机械铁齿轮“咔-哒”啮合撞击声
      const sr = this.ctx.sampleRate;
      const dur = 0.16;
      const len = Math.floor(sr * dur);
      const buf = this.ctx.createBuffer(1, len, sr);
      const data = buf.getChannelData(0);
      let prev = 0;
      const modes: [number, number, number][] = [
        [360, 0.28, 0.013],
        [1130, 0.25, 0.03],
        [1970, 0.18, 0.022],
        [3160, 0.1, 0.015]
      ];
      for (let i = 0; i < len; i++) {
        const t = i / sr;
        const w = Math.random() * 2 - 1;
        const diff = (w - prev) * 0.5;
        prev = w;
        let sample =
          (1 - Math.exp(-t / 0.0005)) *
          Math.exp(-t / 0.006) *
          (0.18 * diff + 0.18 * Math.sin(2 * Math.PI * 680 * t));
        const t2 = t - 0.028;
        if (t2 >= 0) {
          const env2 = 1 - Math.exp(-t2 / 0.0007);
          sample += env2 * diff * 0.22 * Math.exp(-t2 / 0.006);
          for (const [f, a, d] of modes) {
            sample += a * env2 * Math.exp(-t2 / d) * Math.sin(2 * Math.PI * f * t2);
          }
        }
        data[i] = sample * Math.min(1, (dur - t) / 0.012);
      }
      const src = this.ctx.createBufferSource();
      src.buffer = buf;
      const g = this.ctx.createGain();
      g.gain.value = Math.min(0.65, Math.max(0.28, strength * 0.85));
      src.connect(g);
      g.connect(this.popBus);
      src.start(now);
      return;
    }

    const osc = this.ctx.createOscillator();
    osc.type = 'sine';
    osc.frequency.setValueAtTime(138, now);
    osc.frequency.exponentialRampToValueAtTime(56, now + 0.065);

    const g = this.ctx.createGain();
    g.gain.setValueAtTime(0.001, now);
    g.gain.linearRampToValueAtTime(Math.min(0.58, strength * 0.68), now + 0.005);
    g.gain.exponentialRampToValueAtTime(0.001, now + 0.085);

    osc.connect(g);
    g.connect(this.popBus);
    osc.start(now);
    osc.stop(now + 0.09);
  }

  /** 实时更新所有音频节点参数（叠加 6 档车型声音性格 + 4 驾驶模式 + 驾驶状态机修正） */
  public update(
    rpmInput: number,
    loadInput: number,
    overrun: boolean,
    speedKmh: number,
    dt: number,
    driveMode: DriveMode = 'sport',
    driveState: DriveState = 'cruise'
  ): { bovFired: boolean; displayRpm?: number } {
    if ((!this.ctx && !this.usingNativeIos) || !this.running) return { bovFired: false };

    const now = this.ctx ? this.ctx.currentTime : performance.now() / 1000;
    const p = this.preset;
    const s = p.sound;
    const cfg = this.settings;
    const cls = SOUND_CLASS_PROFILES[p.soundClass] ?? SOUND_CLASS_PROFILES['turbo-perf'];
    const isBraking = driveState === 'brake';
    const isReverse = driveState === 'reverse';
    // 起步 1 档全段平滑控幅（0~36 km/h 线性平滑释放，彻底消除 28 km/h 退出 launch 时突然从 0.77 跳到 0.89 的突兀爆响！）
    const launchBlend = Math.max(0, Math.min(1, (speedKmh - 20) / 18));
    const launchBoost = isReverse ? 0.58 : 0.88 + 0.12 * launchBlend;
    const brakeAtten = isBraking ? 0.94 : 1.0;

    // 智能油门深浅主动排气阀：
    // 1. 彻底修复松油滑行 (overrun) 强制 1.0 全开导致“松油比加油还响”的音量倒挂！
    // 2. 拉开轻踩与大油门的阀门跨度（0.64 -> 1.20）：缓踩低沉克制、码表快攀深踩时轰然全开咆哮！
    const isColdStartFlare = this.starterCrankTimer <= 0 && this.starterFlareTimer > 0;
    const coldStartFade = isColdStartFlare
      ? Math.max(0, Math.min(1, this.starterFlareTimer / Math.max(0.2, this.starterDuration)))
      : 0;
    const throttleEffort = Math.max(0, Math.min(1, (loadInput - 0.12) / 0.88));
    const valveCurve = Math.pow(throttleEffort, 1.25);
    const activeValveVol =
      p.id === 'bmw-i3-iconic'
        ? 1.0
        : overrun
          ? driveMode === 'track'
            ? 0.82
            : 0.72
          : isColdStartFlare
            ? Math.max(0.64 + 0.56 * valveCurve, 0.88 + 0.32 * Math.pow(coldStartFade, 0.6))
            : driveMode === 'track'
              ? 0.82 + 0.42 * valveCurve
              : 0.64 + 0.56 * valveCurve;
    const activeValveCut =
      p.id === 'bmw-i3-iconic'
        ? 1.0
        : overrun
          ? 0.86
          : isColdStartFlare
            ? Math.max(0.76 + 0.38 * valveCurve, 0.94 + 0.28 * Math.pow(coldStartFade, 0.6))
            : driveMode === 'track'
              ? 0.88 + 0.28 * valveCurve
              : 0.76 + 0.38 * valveCurve;

    // 低速慢行温柔包络（彻底填平 2~16 km/h 音量真空带，盯在 10 码以内慢挪/起步/慢滑不再轰隆吵耳；深踩大脚弹射 load>0.55 平滑放开！）
    const lowSpeedNorm = Math.max(0, Math.min(1, (speedKmh - 2.0) / 14.0));
    const lowSpeedPushRelease =
      overrun || isReverse ? 0 : Math.max(0, Math.min(1, (loadInput - 0.4) / 0.45));
    const lowSpeedBaseTame = isReverse
      ? 0.55
      : overrun
        ? 0.62 + 0.38 * lowSpeedNorm
        : 0.62 + 0.38 * lowSpeedNorm;
    const lowSpeedTame =
      isColdStartFlare || speedKmh >= 16 || p.id === 'bmw-i3-iconic'
        ? 1.0
        : lowSpeedBaseTame + (1 - lowSpeedBaseTame) * lowSpeedPushRelease;

    // 四个驾驶模式的真实听感标定（真·主动排气彻底关阀：定速稳住音量直降 -20dB 接近怠速极轻背景声，踩油 0.05s 秒开阀爆发）
    const modeSpec =
      driveMode === 'eco'
        ? { vol: 0.56, cut: 0.54, sub: 0.55, cruiseCalmMax: 1.0, jetEnergy: 0.52, jetAir: 0.4 }
        : driveMode === 'comfort'
          ? { vol: 0.8, cut: 0.78, sub: 0.82, cruiseCalmMax: 0.99, jetEnergy: 0.8, jetAir: 0.72 }
          : driveMode === 'track'
            ? { vol: 1.24, cut: 1.38, sub: 1.28, cruiseCalmMax: 0.65, jetEnergy: 1.28, jetAir: 1.35 }
            : { vol: 1.05, cut: 1.12, sub: 1.08, cruiseCalmMax: 0.96, jetEnergy: 1.05, jetAir: 1.05 };

    // 真实座舱静止怠速状态：
    // - 纯电车型 (bmw-i3-iconic / ev-jet)：严格遵循真电车物理铁律——只要车速 < 2.5 km/h（车轮未真正转动），强制 100% 绝对静音！
    // 燃油车型：冷启动咆哮期间阀门全开（idleCalm=0），回落后用 0.85s 优雅柔收到厚实真车怠速，绝不突然断崖变小！
    const isPureEv = p.kind === 'ev-jet' || p.id === 'bmw-i3-iconic';
    const isAtIdle = isPureEv
      ? speedKmh < 2.5
      : speedKmh < 2.2 && loadInput < 0.16 && this.starterFlareTimer <= 0 && this.starterCrankTimer <= 0;
    const targetIdleCalm = isAtIdle ? 1 : 0;
    const idleTau = isPureEv ? (targetIdleCalm > this.idleCalm ? 0.14 : 0.05) : targetIdleCalm > this.idleCalm ? 0.85 : 0.025;
    this.idleCalm += (targetIdleCalm - this.idleCalm) * (1 - Math.exp(-dt / idleTau));

    // 松油滑行瞬时收音包络：一松脚 0.16s 内干脆收轻；降档补油或再踩油门 0.025s 瞬间爆发
    const targetCoastCalm = overrun ? 1 : 0;
    const coastTau = targetCoastCalm > this.coastCalm ? 0.16 : 0.025;
    this.coastCalm += (targetCoastCalm - this.coastCalm) * (1 - Math.exp(-dt / coastTau));

    // 用户自定义「加油音量 / 收油滑行音量」丝滑插值系数（原地怠速自然回归 1.0 不受误压）
    const accelVolCfg = Math.max(0.2, Math.min(1.6, cfg.accelVolume ?? 1.0));
    const coastVolCfg = Math.max(0.0, Math.min(1.6, cfg.coastVolume ?? 1.0));
    const drivePhaseVol = accelVolCfg * (1 - this.coastCalm) + coastVolCfg * this.coastCalm;
    const throttleCoastGain = drivePhaseVol * (1 - this.idleCalm) + 1.0 * this.idleCalm;

    // 松油瞬间节气门关闭泄压 + 有机非周期排气管反拖“咕噜”呼吸脉动（彻底打破拉平采样死板直线感）
    if (overrun && !this.wasOverrun && this.lastLoad > 0.22) {
      this.liftOffTimer = 0.34;
    } else if (!overrun) {
      this.liftOffTimer = 0;
    } else {
      this.liftOffTimer = Math.max(0, this.liftOffTimer - dt);
    }
    this.wasOverrun = overrun;

    const rpmRatioForFlutter = Math.max(0.5, Math.min(1.6, rpmInput / 3200));
    this.flutterP1 += dt * (6.1 * rpmRatioForFlutter) * Math.PI * 2;
    this.flutterP2 += dt * (10.7 * rpmRatioForFlutter) * Math.PI * 2;
    this.flutterP3 += dt * (16.9 * rpmRatioForFlutter) * Math.PI * 2;
    this.flutterSlow += dt * 1.85 * Math.PI * 2;

    const organicWave =
      0.46 * Math.sin(this.flutterP1) +
      0.34 * Math.sin(this.flutterP2 + 1.1) +
      0.2 * Math.sin(this.flutterP3 + 2.3);
    const slowEnvelope = 0.45 + 0.55 * (0.5 + 0.5 * Math.sin(this.flutterSlow));
    // 随转速衰减的柔和反拖呼吸（幅度适中，保留自然排气余韵，彻底消除“一喘一喘”忽大忽小）
    const overrunRpmFactor = Math.max(0, Math.min(1, (rpmInput - p.idleRpm * 1.35) / 2600));
    const flutterDepth =
      p.kind === 'ev-jet' || p.id === 'bmw-i3-iconic'
        ? 0
        : driveMode === 'track'
          ? 0.16
          : driveMode === 'sport'
            ? 0.12
            : driveMode === 'comfort'
              ? 0.07
              : 0.04;
    const flutterSignal = this.coastCalm * overrunRpmFactor * slowEnvelope * organicWave * flutterDepth;
    // 松油最初 0.34s 的节气门关闭“呼—沉”泄压感（先微抬呼气再深沉跌落）
    const liftOffWave = this.liftOffTimer > 0 ? Math.sin((this.liftOffTimer / 0.34) * Math.PI) : 0;

    // 全速域智能定速巡航检测（扩展至 6 km/h 起，堵车盯在 9 码匀速跟车也能自然收音！）
    const cruiseExitThreshold = this.cruiseCalm > 0.25 ? 0.26 : 0.19;
    const isSteadyCruise = speedKmh >= 6 && !overrun && loadInput < cruiseExitThreshold;
    if (isSteadyCruise) {
      this.cruiseTimer += dt;
    } else {
      this.cruiseTimer = 0;
    }
    const targetCalm = this.cruiseTimer > 0.85 ? modeSpec.cruiseCalmMax : 0;
    const calmTau =
      targetCalm > this.cruiseCalm
        ? 1.05
        : overrun
          ? 0.45
          : loadInput > 0.45
            ? 0.09
            : 0.22;
    this.cruiseCalm += (targetCalm - this.cruiseCalm) * (1 - Math.exp(-dt / calmTau));

    // 定速关阀状态下的极轻微自然风阻呼吸（±16 转、±4% 电平柔波，彻底消除固定车速电子单频死板感）
    this.cruiseBreathPhase += dt * 0.42 * Math.PI * 2;
    const cruiseBreathWave =
      0.6 * Math.sin(this.cruiseBreathPhase) + 0.4 * Math.sin(this.cruiseBreathPhase * 1.69 + 1.3);

    // 随车速音量补偿（踩油门满额对抗胎噪；收油滑行保留 45% 让高速降档反拖声浑厚有存在感；定速巡航收回 0dB 保持安静）
    let speedDb = 0;
    if (cfg.speedBoost && speedKmh > 30) {
      speedDb =
        Math.min(6.0, ((speedKmh - 30) / 90) * 6.0) *
        (1 - this.coastCalm * 0.55) *
        (1 - this.cruiseCalm * 0.95);
    }
    const speedBoostLinear = Math.pow(10, speedDb / 20);
    this.speedBoostGain?.gain.setTargetAtTime(speedBoostLinear, now, 0.1);

    if (cfg.idleMute && speedKmh < 2.2 && loadInput < 0.16 && this.starterFlareTimer <= 0) {
      this.idleStillTimer += dt;
    } else {
      this.idleStillTimer = 0;
    }
    const muteFactor = cfg.idleMute && this.idleStillTimer > 2.0 ? 0.0001 : 1.0;
    const masterVol = cfg.volume * muteFactor;
    this.masterGain?.gain.setTargetAtTime(masterVol, now, muteFactor < 0.1 ? 0.45 : 0.04);

    // =========================================================================
    // 模式 A：紧致原厂感 BMW IconicSounds / 宽体机起飞 (kind === 'ev-jet')
    // =========================================================================
    if (p.kind === 'ev-jet' && s.evJet) {
      this.engineLevel?.gain.setTargetAtTime(0.0001, now, 0.04);
      this.subGain?.gain.setTargetAtTime(0.0001, now, 0.04);
      this.intakeGain?.gain.setTargetAtTime(0.0001, now, 0.04);
      this.turboGain?.gain.setTargetAtTime(0.0001, now, 0.04);
      this.scGain?.gain.setTargetAtTime(0.0001, now, 0.04);
      if (this.workletNode) {
        this.workletNode.parameters.get('rpm')?.setTargetAtTime(0, now, 0.03);
      }

      const jet = s.evJet;
      const speedNorm = Math.max(0, Math.min(1, speedKmh / 160));
      const rpmNorm = Math.max(
        0,
        Math.min(1, (rpmInput - p.idleRpm) / Math.max(1000, p.redlineRpm - p.idleRpm))
      );

      // 纯电静止彻底 0 声音（车轮未转绝不发声），车速超过 2.5 km/h 才丝滑淡入
      const activeMotion =
        speedKmh < 2.5 || this.idleCalm > 0.96
          ? 0
          : (1 - this.idleCalm) * Math.max(0, Math.min(1, (speedKmh - 2.5) / 8 + Math.max(0, loadInput - 0.1) * 0.6));
      const thrust = Math.max(speedNorm * 0.72, rpmNorm * 0.85);
      const toneScale = Math.pow(2, cfg.tone * 0.35);

      // 宽体机起飞属于特效档：匀速巡航大幅退隐，深踩油门急加速时才涌出强劲推背感
      const evCruiseAtten = (1 - this.cruiseCalm * 0.78) * (1 - this.coastCalm * 0.84) * brakeAtten * throttleCoastGain;

      this.jetBreathPhase += dt * 0.55 * Math.PI * 2;
      const breath = 1 + Math.sin(this.jetBreathPhase) * 0.008;

      // 驾驶模式影响电驱基音张力与谐波亮度（节能低柔、舒适温暖、运动紧致推背、赛道暴躁高能）
      const pitchShift = driveMode === 'eco' ? 0.86 : driveMode === 'comfort' ? 0.96 : driveMode === 'track' ? 1.12 : 1.03;
      const fund = (jet.baseFreq + (jet.maxFreq - jet.baseFreq) * Math.pow(thrust, 0.85)) * toneScale * pitchShift;
      const ratios = jet.chordRatios;
      const regenShift = overrun ? 0.943 : 1.0 + loadInput * 0.022;

      const voiceSpecs = [
        { r: ratios[0] ?? 1, detune: 0.996 },
        { r: ratios[0] ?? 1, detune: 1.004 },
        { r: ratios[1] ?? 1.498, detune: 0.997 },
        { r: ratios[1] ?? 1.498, detune: 1.003 },
        { r: ratios[2] ?? 2.0, detune: 1.0 },
        { r: ratios[3] ?? 2.996, detune: 1.002 }
      ];
      this.jetChordOscs.forEach((osc, i) => {
        const spec = voiceSpecs[i] || voiceSpecs[0];
        const f = Math.min(1850, fund * spec.r * spec.detune * regenShift * breath);
        osc.frequency.setTargetAtTime(f, now, 0.055);
      });

      const formantFreq =
        (220 + 680 * thrust + 380 * loadInput) * toneScale * modeSpec.cut * (1 - this.cruiseCalm * 0.35);
      this.jetFormantEQ?.frequency.setTargetAtTime(Math.max(150, Math.min(1650, formantFreq)), now, 0.06);

      const padCutoff = Math.min(
        2200,
        (220 + 680 * thrust + 580 * loadInput) *
          toneScale *
          modeSpec.cut *
          (overrun ? 0.55 : 1 - this.cruiseCalm * 0.42)
      );
      this.jetChordFilter1?.frequency.setTargetAtTime(Math.max(130, padCutoff), now, 0.055);
      this.jetChordFilter2?.frequency.setTargetAtTime(Math.max(180, padCutoff * 1.4), now, 0.06);

      const chordLevel =
        activeMotion *
        evCruiseAtten *
        modeSpec.jetEnergy *
        jet.chordMix *
        (0.16 + 0.34 * thrust + 0.52 * loadInput + (overrun ? jet.regenGlow * 0.24 * speedNorm : 0)) *
        (0.75 + 0.35 * cfg.intensity);
      this.jetChordGain?.gain.setTargetAtTime(chordLevel, now, 0.06);

      const jetNoiseCut =
        (150 + 440 * thrust + 320 * loadInput) * toneScale * modeSpec.cut * (1 - this.cruiseCalm * 0.38);
      this.jetNoiseFilter?.frequency.setTargetAtTime(Math.max(110, Math.min(1150, jetNoiseCut)), now, 0.06);
      const jetNoiseLvl =
        activeMotion *
        evCruiseAtten *
        modeSpec.jetAir *
        jet.jetNoiseMix *
        (0.1 + 0.52 * loadInput * (0.35 + 0.65 * thrust) + 0.18 * thrust);
      this.jetNoiseGain?.gain.setTargetAtTime(jetNoiseLvl, now, 0.06);

      const airFreq = (320 + 950 * Math.pow(thrust, 0.85) + 320 * loadInput) * toneScale * modeSpec.cut;
      this.jetAirFilter?.frequency.setTargetAtTime(Math.max(180, Math.min(2100, airFreq)), now, 0.06);
      const airLvl =
        activeMotion *
        evCruiseAtten *
        modeSpec.jetAir *
        jet.turbineWhineMix *
        (0.05 + 0.38 * thrust * (0.4 + 0.72 * loadInput)) *
        (0.7 + 0.35 * cfg.intensity);
      this.jetAirGain?.gain.setTargetAtTime(airLvl, now, 0.06);

      let subF = fund * 0.85;
      while (subF > 96) subF *= 0.5;
      while (subF < 50) subF *= 1.5;
      this.jetSubOscA?.frequency.setTargetAtTime(subF, now, 0.05);
      this.jetSubOscB?.frequency.setTargetAtTime(subF + 0.4, now, 0.05);
      const subLvl =
        activeMotion *
        evCruiseAtten *
        modeSpec.sub *
        (s.subBassWeight ?? 1.1) *
        cfg.subBass *
        (0.12 + 0.48 * loadInput + 0.2 * thrust);
      this.jetSubGain?.gain.setTargetAtTime(subLvl, now, 0.055);

      this.jetMasterBus?.gain.setTargetAtTime(s.gain, now, 0.055);
      if (this.usingNativeIos) {
        this.postNative({
          cmd: 'update',
          m: 3,
          run: true,
          mv: masterVol,
          sb: speedBoostLinear,
          jf: fund * regenShift * breath,
          jcg: chordLevel,
          jng: jetNoiseLvl,
          jag: airLvl,
          jsf: subF,
          jsg: subLvl,
          jc: Math.max(130, padCutoff),
          jm: s.gain,
          jr0: ratios[0] ?? 1.0,
          jr1: ratios[1] ?? 1.25,
          jr2: ratios[2] ?? 1.5,
          jr3: ratios[3] ?? 2.0
        });
      }
      return { bovFired: false };
    }

    // =========================================================================
    // 模式 B：真车多转速层实录采样引擎优先接管 (samplePackId 已就绪时)
    // =========================================================================
    const usingSample = this.usingNativeIos
      ? Boolean(p.samplePackId && this.nativeSampleReadyPackId === p.samplePackId)
      : Boolean(this.sampleEngine && this.sampleEngine.isReadyFor(p.samplePackId));
    if (usingSample && (this.sampleEngine || this.usingNativeIos)) {
      // 关闭合成引擎底噪，仅保留真车采样 + 轻柔低音炮补底 + 真实涡轮/泄压阀/回火
      this.jetMasterBus?.gain.setTargetAtTime(0.0001, now, 0.03);
      this.engineLevel?.gain.setTargetAtTime(0.0001, now, 0.03);
      this.intakeGain?.gain.setTargetAtTime(0.0001, now, 0.03);
      this.scGain?.gain.setTargetAtTime(0.0001, now, 0.03);
      if (this.workletNode) {
        this.workletNode.parameters.get('rpm')?.setTargetAtTime(0, now, 0.03);
      }

      const isI3Ev = p.id === 'bmw-i3-iconic';
      const isTractor = p.id === 'tractor-195';

      let rpm = rpmInput;
      let load = loadInput;
      let crankGate = 1.0;
      if (this.starterCrankTimer > 0) {
        this.starterCrankTimer = Math.max(0, this.starterCrankTimer - dt);
        crankGate = 0.04;
        rpm = isTractor ? 160 : 240;
        load = 0;
      } else if (this.starterFlareTimer > 0) {
        this.starterFlareTimer = Math.max(0, this.starterFlareTimer - dt);
        const progress = Math.max(0, Math.min(1, 1 - this.starterFlareTimer / Math.max(0.2, this.starterDuration)));
        const flare = progress < 0.2 ? progress / 0.2 : Math.pow(Math.max(0, 1 - (progress - 0.2) / 0.8), 1.45);
        rpm = Math.max(rpm, p.idleRpm * (1 + (isTractor ? 0.85 : 1.75) * flare));
        load = Math.max(load, 0.48 * flare);
      }

      const rpmNorm = Math.max(
        0,
        Math.min(1, (rpm - p.idleRpm) / Math.max(1000, p.redlineRpm - p.idleRpm))
      );

      // 涡轮泄压状态机照样生效（给 765LT / 911 Turbo S 增加泄压阀细节）
      if (!Number.isFinite(this.boost)) this.boost = 0;
      const targetBoost = s.turbo > 0 ? Math.max(0, Math.min(1, load * rpmNorm * 1.35)) : 0;
      const boostTau = targetBoost > this.boost ? 0.52 : 0.18;
      this.boost += (targetBoost - this.boost) * (1 - Math.exp(-dt / boostTau));
      let bovFired = false;
      if (this.lastLoad - load > 0.25 && this.boost > 0.32 && s.blowOff > 0) {
        this.triggerBlowOff(this.boost);
        this.boost *= 0.3;
        bovFired = true;
      }
      this.lastLoad = load;

      const toneScale = Math.pow(2, cfg.tone * 0.48);
      // 融合 6 档车型性格曲线：原厂车巡航更克制，自吸超跑高转非线性高频爆发
      const rpmCurve = Math.pow(rpmNorm, cls.rpmExp);
      const highRevBright = p.soundClass === 'na-highrev' ? 0.88 + 0.42 * rpmCurve : 1.0;
      const valveCutoffScale = isTractor
        ? 1.0
        : modeSpec.cut * cls.highFreqScale * highRevBright * activeValveCut * (1 - this.cruiseCalm * (cls.cruiseAtten * 0.72));
      const valveLevelScale = isTractor
        ? Math.max(0.82, modeSpec.vol * cls.volScale * (1 - this.cruiseCalm * 0.25))
        : modeSpec.vol *
          cls.volScale *
          launchBoost *
          lowSpeedTame *
          brakeAtten *
          activeValveVol *
          (1 - this.cruiseCalm * cls.cruiseAtten);

      // 真实座舱静止收阀（195 拖拉机怠速保持清脆响亮“突突突”，绝不压静音！）
      const idleLevelMul = isTractor ? 1 - this.idleCalm * 0.14 : 1 - this.idleCalm * 0.82;
      const idleCutMul = isTractor ? 1 - this.idleCalm * 0.08 : 1 - this.idleCalm * 0.72;
      const coastBaseLevel = isTractor ? 0.86 : 1 - this.coastCalm * cls.coastAtten;
      const coastLevelMul = isTractor
        ? coastBaseLevel
        : Math.max(0.38, coastBaseLevel * (1 + flutterSignal) * (1 - liftOffWave * 0.08));
      const coastCutMul = isTractor
        ? (overrun ? 0.78 : 1.0)
        : Math.max(0.52, (1 - this.coastCalm * (isBraking ? 0.38 : 0.32)) * (1 + flutterSignal * 0.6 - liftOffWave * 0.1));

      const baseSampleCutoff = isTractor
        ? Math.min(8200, Math.max(3200, (4200 + 3600 * (0.35 + 0.65 * load)) * toneScale))
        : Math.min(
            8800,
            Math.max(
              2000,
              (2400 + 5600 * (0.38 + 0.62 * load) * (0.38 + 0.62 * rpmCurve)) * toneScale * valveCutoffScale
            )
          );
      const sampleCutoff = Math.max(460, baseSampleCutoff * idleCutMul * coastCutMul);

      // 纯电 BMW i3 原厂声浪：车速 < 2.5 km/h 绝对 0 声音（真电车物理铁律），车轮真正转动后从 2.5→12 km/h 丝滑淡入
      const i3Silent = isI3Ev && (speedKmh < 2.5 || this.idleCalm > 0.95);
      const i3MotionEnv = isI3Ev
        ? i3Silent
          ? 0
          : (1 - this.idleCalm) * Math.min(1, Math.max(0, (speedKmh - 2.5) / 9.5))
        : 1;
      const packLoudnessMakeup = isI3Ev ? 1.0 : isTractor ? 1.18 : 1.68;
      const dynEnvelope = isTractor
        ? 0.64 + 0.24 * rpmNorm + 0.28 * load
        : cls.baseVol + cls.rpmWeight * rpmCurve + cls.loadWeight * load;
      const sampleLevel = i3Silent
        ? 0
        : s.gain *
          crankGate *
          0.7 *
          packLoudnessMakeup *
          valveLevelScale *
          coastLevelMul *
          throttleCoastGain *
          (isI3Ev ? i3MotionEnv * dynEnvelope : idleLevelMul * dynEnvelope) *
          (0.75 + 0.28 * cfg.intensity);
      this.lastOutputLevel = sampleLevel;
      const overrunBodyPulse = isI3Ev || isTractor ? 0 : Math.max(0, flutterSignal) * 5.2;
      const lowShelfDb = (cfg.subBass - 0.25) * 4.0 * Math.min(1.0, modeSpec.sub * cls.subBassScale) + overrunBodyPulse;

      // 195 拖拉机怠速离心调速器 2.8s 自然游车轻喘（590~655 RPM 活灵活现，消除死板单频感）
      let sampleRpm = isI3Ev || isTractor ? rpm : rpm * (1 + flutterSignal * 0.025);
      if (isTractor && rpm < 760) {
        this.lopePhase += (dt / 2.8) * Math.PI * 2;
        const idleBlend = Math.max(0, Math.min(1, (760 - rpm) / 120));
        sampleRpm = rpm - 35 * idleBlend * (0.5 + 0.5 * Math.sin(this.lopePhase));
      }
      if (this.usingNativeIos) {
        this.postNative({
          cmd: 'update',
          m: 1,
          run: true,
          mv: masterVol,
          sb: speedBoostLinear,
          sr: sampleRpm,
          sl: load,
          so: overrun,
          sv: sampleLevel,
          sc: sampleCutoff,
          sls: Math.max(-3.0, Math.min(3.5, lowShelfDb)),
          shp: isI3Ev ? 38 : isTractor ? 45 : 78,
          spr: overrun ? -2.8 : 1.8
        });
      } else {
        this.sampleEngine?.update(sampleRpm, load, overrun, sampleLevel, sampleCutoff, lowShelfDb);
      }

      // 彻底关闭真车采样模式的人工正弦次低音波，杜绝宝马座椅低音炮产生“飞机嗡嗡”车厢共振！
      this.subGain?.gain.setTargetAtTime(0.0001, now, 0.03);
      this.turboOsc?.frequency.setTargetAtTime(1080 + this.boost * 2250, now, 0.04);
      this.turboGain?.gain.setTargetAtTime(
        overrun || load < 0.25 ? 0.0001 : s.turbo * this.boost * 0.022,
        now,
        0.04
      );

      return { bovFired, displayRpm: sampleRpm };
    }

    // =========================================================================
    // 模式 C：燃油物理逐缸建模引擎 (无外部采样或采样加载过渡中)
    // =========================================================================
    this.sampleEngine?.update(rpmInput, loadInput, overrun, 0, 2000, 0);
    this.jetMasterBus?.gain.setTargetAtTime(0.0001, now, 0.04);

    // 严禁纯电 BMW i3 原厂声浪在采样加载过渡或失败时退化去播 6 缸燃油物理嗡嗡声！
    if (p.id === 'bmw-i3-iconic') {
      if (this.usingNativeIos) {
        this.postNative({ cmd: 'update', m: 0, run: true, mv: 0, sb: 1.0 });
      }
      this.engineLevel?.gain.setTargetAtTime(0.0001, now, 0.02);
      this.subGain?.gain.setTargetAtTime(0.0001, now, 0.02);
      this.intakeGain?.gain.setTargetAtTime(0.0001, now, 0.02);
      this.turboGain?.gain.setTargetAtTime(0.0001, now, 0.02);
      this.scGain?.gain.setTargetAtTime(0.0001, now, 0.02);
      if (this.workletNode) {
        this.workletNode.parameters.get('rpm')?.setTargetAtTime(0, now, 0.02);
      }
      return { bovFired: false };
    }

    let rpm = rpmInput;
    let load = loadInput;
    let crankingMuted = false;
    let coldBark = 0;

    if (this.starterCrankTimer > 0) {
      this.starterCrankTimer = Math.max(0, this.starterCrankTimer - dt);
      crankingMuted = true;
      // 盘车阶段转速指针在 220~260 RPM 轻颤，最后 50ms 第一缸初燃无缝衔接！
      rpm = p.id === 'tractor-195' ? 140 : 235;
      load = 0;
    } else if (this.starterFlareTimer > 0) {
      this.starterFlareTimer = Math.max(0, this.starterFlareTimer - dt);
      const ft = Math.max(0, this.starterDuration - this.starterFlareTimer);
      // 真车地库冷启动高怠速舒展回落曲线（3.0~3.8s）：0.14s 干脆冲顶 -> 0.26s 饱满高点短驻 -> 双段优雅缓降至平稳怠速！
      let flare = 0;
      if (ft < 0.14) {
        flare = 1 - Math.pow(Math.max(0, 1 - ft / 0.14), 2.5);
      } else if (ft < 0.4) {
        flare = 1 - ((ft - 0.14) / 0.26) * 0.12;
      } else {
        const d = ft - 0.4;
        flare = 0.88 * (0.42 * Math.exp(-d / 0.68) + 0.58 * Math.exp(-d / 1.85));
      }
      const targetPeak = Math.max(p.idleRpm + 950, this.starterPeakRpm);
      rpm = Math.max(rpm, p.idleRpm + (targetPeak - p.idleRpm) * flare);
      load = Math.max(load, (p.id === 'tractor-195' ? 0.65 : 0.84) * Math.pow(Math.max(0, flare), 1.05));
      // 着火瞬间 0.45s 极清脆金属排气管初燃激波（驱动 Worklet 与 iOS 金属共振峰！）
      coldBark = Math.exp(-ft / 0.45) * (1 - Math.exp(-ft / 0.01));
    }

    // 彻底移除旧版 1.65Hz 固定节拍正弦晃动！只留极轻的非整数倍微颤供仪表指针活体呼吸
    this.lopePhase += dt * Math.PI * 2;
    const idleFactor = Math.max(0, 1 - (rpm - p.idleRpm) / 700);
    if (idleFactor > 0 && !crankingMuted) {
      const organicMicro =
        Math.sin(this.lopePhase * 0.43) * 0.45 +
        Math.sin(this.lopePhase * 0.97 + 1.3) * 0.35 +
        Math.sin(this.lopePhase * 1.51 + 2.7) * 0.2;
      rpm += organicMicro * 9 * idleFactor;
    }
    if (this.cruiseCalm > 0.05) {
      rpm += cruiseBreathWave * 14 * this.cruiseCalm;
    }

    const rpmNorm = Math.max(
      0,
      Math.min(1, (rpm - p.idleRpm) / Math.max(1000, p.redlineRpm - p.idleRpm))
    );

    this.loadHistory.push({ t: now, load });
    while (this.loadHistory.length > 0 && now - this.loadHistory[0].t > 0.22) {
      this.loadHistory.shift();
    }
    this.attackCooldown = Math.max(0, this.attackCooldown - dt);
    this.attackTimer = Math.max(0, this.attackTimer - dt);
    const oldLoad = this.loadHistory[0]?.load ?? load;
    if (load >= 0.45 && load - oldLoad > 0.18 && this.attackCooldown <= 0) {
      this.attackTimer = 0.42;
      this.attackCooldown = 0.95;
    }
    const attackBoost = this.attackTimer > 0 ? (this.attackTimer / 0.42) * 0.34 : 0;

    // 涡轮状态机 + BOV
    if (!Number.isFinite(this.boost)) this.boost = 0;
    const targetBoost = s.turbo > 0 ? Math.max(0, Math.min(1, load * rpmNorm * 1.35)) : 0;
    const boostTau = targetBoost > this.boost ? 0.52 : 0.18;
    this.boost += (targetBoost - this.boost) * (1 - Math.exp(-dt / boostTau));

    let bovFired = false;
    if (this.lastLoad - load > 0.25 && this.boost > 0.32 && s.blowOff > 0) {
      this.triggerBlowOff(this.boost);
      this.boost *= 0.3;
      bovFired = true;
    }
    this.lastLoad = load;

    // 1. AudioWorklet 逐缸脉冲 + 冷启清脆金属波前
    if (this.workletNode) {
      this.workletNode.parameters.get('rpm')?.setTargetAtTime(rpm, now, 0.015);
      this.workletNode.parameters.get('load')?.setTargetAtTime(Math.min(1, load + attackBoost * 0.5), now, 0.02);
      this.workletNode.parameters.get('overrun')?.setTargetAtTime(overrun ? 1 : 0, now, 0.02);
      this.workletNode.parameters.get('coldBark')?.setTargetAtTime(coldBark, now, 0.015);
    }

    // 2. 谐波振荡器：怠速、收油与定速巡航彻底压低电子振荡器，100% 保留当前发动机真实逐缸声浪（彻底消灭定速刺耳电子音与收油飞机音！）
    const isDieselTractor = (s.pulse.dieselKnock ?? 0) > 0.1;
    const baseFreq = Math.max(4, rpm / 120);
    this.oscA?.frequency.setTargetAtTime(baseFreq, now, 0.015);
    this.oscB?.frequency.setTargetAtTime(baseFreq * 1.004, now, 0.015);
    const lowRpmOscDamp = Math.max(0.02, Math.min(1, (rpm - p.idleRpm - 320) / 1400));
    const cruiseOscDamp = 1 - this.cruiseCalm * 0.96;
    const baseOscMix = isDieselTractor ? 0.0001 : this.workletReady ? 0.2 * lowRpmOscDamp * cruiseOscDamp : 0.98;
    const coastOscMix = isDieselTractor
      ? 0.0001
      : this.workletReady
        ? baseOscMix * (1 - this.coastCalm * 0.995)
        : baseOscMix * (1 - this.coastCalm * 0.78);
    this.oscMix?.gain.setTargetAtTime(Math.max(0.0001, coastOscMix), now, 0.02);
    // 收油压低湿声避免飞机长鸣；定速保留适度温暖车厢感
    this.wetGain?.gain.setTargetAtTime(isDieselTractor ? 0.04 : s.exhaustIR.wet * (1 - this.coastCalm * 0.72) * (1 - this.cruiseCalm * 0.35), now, 0.03);

    // 3. 给油/收油低通截止 + 按 7 大发动机布局差异化怠速特征窗口（彻底告别所有车怠速被一刀切到 300Hz 听着都一样！）
    const rpmCurve = Math.pow(rpmNorm, cls.rpmExp);
    const highRevBright = p.soundClass === 'na-highrev' ? 0.85 + 0.45 * rpmCurve : 1.0;
    const isExoticHighIdle = p.cylinders >= 10 || p.id === 'ferrari-458' || p.id === 'mclaren-765lt' || p.id === 'lambo-temerario';
    const isBoxerIdle = p.id === 'porsche-gt3rs' || p.id === 'porsche-turbos';
    const isCrossV8Idle = p.id === 'amg-gt' || p.id === 'dodge-hellcat' || p.id === 'bmw-m5' || p.id === 'bmw-x5m';
    const isFiveCylIdle = p.cylinders === 5;
    // 每种发动机怠速下限截止频率各自独立：V10/V12 与平面曲轴超跑保持 1400~1900Hz 清脆赛车金属味；水平对置保 1250Hz 砂砾机械感；十字 V8 保 680Hz 煮水低吼！
    const idleCutoffFloor = isExoticHighIdle
      ? 1520
      : isBoxerIdle
        ? 1240
        : isFiveCylIdle
          ? 960
          : isCrossV8Idle
            ? 640
            : p.cylinders === 6
              ? 820
              : 580;
    // 彻底修复旧版三重衰减把怠速压成蚊子哼的 Bug：原地怠速保留 92% 清晰饱满存在感，每台车怠速清清楚楚各具特色又不吵耳！
    const idleLevelMul = isDieselTractor ? 1 - this.idleCalm * 0.14 : 1 - this.idleCalm * 0.08;
    const idleCutMul = isDieselTractor ? 1 - this.idleCalm * 0.08 : isExoticHighIdle || isBoxerIdle ? 1 - this.idleCalm * 0.06 : 1 - this.idleCalm * 0.12;
    // 真车松油后自然柔和回落约 -4 ~ -6 dB（同转速下永远低于加油音量，绝不再出现松油反而变响的倒挂！）
    const coastLevelMul = Math.max(
      0.52,
      (1 - this.coastCalm * (0.38 - 0.1 * rpmNorm)) * (1 + flutterSignal * 0.25) * (1 - liftOffWave * 0.04)
    );
    const coastCutMul = Math.max(
      0.78,
      (1 - this.coastCalm * (isBraking ? 0.18 : 0.12)) * (1 + flutterSignal * 0.2)
    );
    const coastMakeup = 1.0;
    // 定速巡航柔化隔音玻璃质感（绝不把声音抽成 7% 干瘪刺耳电子蜂鸣！柔和降约 -10dB，温暖保留原车真实低沉声浪）
    const cruiseVolAtten = Math.min(0.68, cls.cruiseAtten * 0.74);
    const cruiseCutAtten = Math.min(0.62, cls.cruiseAtten * 0.68);
    const cruiseBreathAmp = 1 + cruiseBreathWave * 0.03 * this.cruiseCalm;
    const valveCutoffScale = isDieselTractor
      ? Math.max(0.82, modeSpec.cut * idleCutMul)
      : modeSpec.cut * cls.highFreqScale * highRevBright * activeValveCut * (1 - this.cruiseCalm * cruiseCutAtten) * idleCutMul * coastCutMul;
    const valveLevelScale = isDieselTractor
      ? Math.max(0.72, modeSpec.vol * cls.volScale * idleLevelMul * (1 - this.cruiseCalm * 0.35))
      : modeSpec.vol *
        cls.volScale *
        launchBoost *
        lowSpeedTame *
        brakeAtten *
        activeValveVol *
        coastMakeup *
        (1 - this.cruiseCalm * cruiseVolAtten) *
        cruiseBreathAmp *
        idleLevelMul *
        coastLevelMul;
    const toneScale = Math.pow(2, cfg.tone * 0.55);
    const [cutMin, cutMax] = s.cutoff;
    const rawOnCutoff =
      (cutMin + (cutMax - cutMin) * Math.pow(rpmNorm, cls.rpmExp * 0.9) * (0.4 + 0.68 * load)) *
        toneScale *
        valveCutoffScale *
        (1 + attackBoost) +
      coldBark * (isExoticHighIdle ? 3200 : isBoxerIdle ? 2600 : 2100);
    // 亲耳验收 v2 关键点：收油保留 950~3400Hz 真实排气机械谐波（绝不砍死到 320Hz 变成电子正弦滑音！）
    const cruiseFloor = isExoticHighIdle ? 480 : 340;
    const overrunTargetCut = isExoticHighIdle
      ? 1250 + 2150 * rpmNorm
      : isCrossV8Idle
        ? 850 + 1500 * rpmNorm
        : 950 + 1700 * rpmNorm;
    const effectiveFloor = overrun
      ? overrunTargetCut
      : idleCutoffFloor * (1 - this.cruiseCalm) + cruiseFloor * this.cruiseCalm;
    const onCutoff = isDieselTractor
      ? Math.min(5800, Math.max(1850, (cutMin + (cutMax - cutMin) * (0.25 + 0.75 * load)) * toneScale * (overrun ? 0.72 : 1)))
      : Math.min(11500, Math.max(effectiveFloor * toneScale, rawOnCutoff));
    this.onExhaust?.frequency.setTargetAtTime(onCutoff, now, 0.025);
    // 定速巡航压平滤波器 Q 值至 0.68 彻底消灭共振峰刺耳电子啸叫；收油保持 0.85 真实金属排气管韵味
    const targetQ = isDieselTractor ? 0.75 : overrun ? 0.85 : Math.max(0.68, s.resonance * (1 - this.cruiseCalm * 0.52));
    this.onExhaust?.Q.setTargetAtTime(targetQ, now, 0.035);
    this.offExhaust?.frequency.setTargetAtTime(Math.max(isDieselTractor ? 1100 : 420, onCutoff * 0.84), now, 0.03);
    this.harshCutLP?.frequency.setTargetAtTime(isDieselTractor ? 5200 : Math.max(overrun ? 2600 : 680, 5400 * toneScale * valveCutoffScale), now, 0.05);

    const mix = isDieselTractor ? 0.96 : overrun ? 0.58 : Math.max(0.28, Math.min(1, 0.36 + load * 0.64));
    this.onGain?.gain.setTargetAtTime(Math.sin((Math.PI / 2) * mix), now, 0.03);
    this.offGain?.gain.setTargetAtTime(Math.cos((Math.PI / 2) * mix), now, 0.03);

    const firingFreq = (rpm / 120) * p.cylinders;
    this.burbleGain?.gain.setTargetAtTime(0.0001, now, 0.03);

    this.firingEQ?.frequency.setTargetAtTime(Math.max(48, Math.min(1600, firingFreq)), now, 0.02);
    // 定速巡航保留柔和基频温暖感（+1.2 dB 而非 -2 dB 抽干变刺耳！），收油平直不发闷
    const firingEqDb = isDieselTractor ? 0 : overrun ? -0.4 : 3.2 - this.cruiseCalm * 2.0;
    this.firingEQ?.gain.setTargetAtTime(firingEqDb, now, 0.04);

    // 4. 车载低音炮次谐波通道（定速保留 28% 温暖托底避免单薄刺耳；收油仍压低防飞机闷声！）
    let subFreq = firingFreq;
    while (subFreq > 108) subFreq *= 0.5;
    while (subFreq < 52) subFreq *= 2;
    this.subOsc1?.frequency.setTargetAtTime(subFreq, now, 0.02);
    this.subOsc2?.frequency.setTargetAtTime(subFreq * 0.5 < 42 ? subFreq * 1.5 : subFreq * 0.5, now, 0.02);
    const subWeight = isDieselTractor
      ? 0
      : (s.subBassWeight ?? 1.0) *
        cls.subBassScale *
        cfg.subBass *
        modeSpec.sub *
        (1 - this.cruiseCalm * 0.72) *
        (1 - this.idleCalm * 0.78) *
        (1 - this.coastCalm * 0.86);
    const subAmount = Math.min(
      0.46, // 地狱猫等肌肉车低频防过载护栏，避免车机座椅低音炮轰头失真；收油大幅压低纯正弦次低音彻底消灭飞机降落嗡嗡音！
      subWeight * 0.35 * throttleCoastGain * (0.14 + 0.36 * load + 0.14 * (1 - rpmNorm * 0.4) + attackBoost * 0.3) * (overrun ? 0.14 : 1.0)
    );
    this.subGain?.gain.setTargetAtTime(subAmount, now, 0.028);

    // 5. 引擎主动态音量（盘车期间短暂让位，着火瞬间清脆释放，回落怠速后优雅厚实且绝不吵耳，并叠加用户自定义加油/收油音量！）
    const crankGate = crankingMuted ? 0.06 : 1.0;
    const levelVal =
      s.gain *
      crankGate *
      valveLevelScale *
      throttleCoastGain *
      (cls.baseVol + cls.rpmWeight * rpmCurve + cls.loadWeight * load) *
      (0.75 + 0.35 * cfg.intensity) *
      (1 + attackBoost * 0.55 + coldBark * 0.24);
    this.lastOutputLevel = levelVal;
    this.engineLevel?.gain.setTargetAtTime(levelVal, now, 0.025);

    // 真实 2.4L IHI 双螺杆机械增压（地狱猫灵魂 22.5 阶猫叫）：
    // 独立绕过 V8 低频压限，踩下 >6% 油门即刻清亮尖锐钻出引擎盖（375Hz → 2450Hz 主峰 + 2× 泛音）！
    const scBaseFreq = s.supercharger > 0 ? Math.min(2850, Math.max(120, (rpm / 60) * 22.5)) : 400;
    const scBypassClose = overrun ? 0 : Math.max(0, Math.min(1, (load - 0.06) / 0.94));
    const scRpmEnv = Math.max(0, Math.min(1, rpm / Math.max(1000, p.redlineRpm)));
    const scGainVal =
      s.supercharger > 0
        ? s.supercharger * Math.pow(scBypassClose, 1.1) * (0.28 + 0.72 * scRpmEnv) * 0.28
        : 0;

    // 真实涡轮增压起压频段 1.08k~3.33kHz（收油与定速立即彻底静音，杜绝任何高音哨叫/风噪声！）
    const turboFreq = 1080 + this.boost * 2250;
    const turboGainVal =
      overrun || load < 0.25 || this.cruiseCalm > 0.3 ? 0.0001 : s.turbo * this.boost * 0.022 * (1 - this.coastCalm) * (1 - this.cruiseCalm);
    const intakeGainVal = overrun || load < 0.16 ? 0.0001 : s.intake * load * (0.2 + 0.8 * rpmNorm) * 0.18 * (1 - this.coastCalm) * (1 - this.cruiseCalm);

    if (this.usingNativeIos) {
      this.postNative({
        cmd: 'update',
        m: 2,
        run: true,
        mv: masterVol,
        sb: speedBoostLinear,
        cr: rpm,
        cl: Math.min(1, load + attackBoost * 0.5),
        co: overrun,
        cv: levelVal,
        cc: onCutoff,
        csf: subFreq,
        csg: subAmount,
        ctf: turboFreq,
        ctg: turboGainVal,
        cscf: scBaseFreq,
        cscg: scGainVal,
        cig: intakeGainVal,
        cp: cfg.popsEnabled,
        cb: coldBark,
        ccr: this.cruiseCalm
      });
      return { bovFired, displayRpm: rpm };
    }

    // 6. 进气 / 涡轮 / 机增（收油时立刻静音，地狱猫走真实 2× 猫叫主峰 + 带通共振）
    this.intakeFilter?.frequency.setTargetAtTime(Math.min(6200, Math.max(240, firingFreq * 4.5)), now, 0.03);
    this.intakeGain?.gain.setTargetAtTime(intakeGainVal, now, 0.03);

    this.turboOsc?.frequency.setTargetAtTime(turboFreq, now, 0.04);
    this.turboGain?.gain.setTargetAtTime(turboGainVal, now, 0.03);

    if (s.supercharger > 0) {
      this.scOsc?.frequency.setTargetAtTime(scBaseFreq, now, 0.022);
      this.scOsc2?.frequency.setTargetAtTime(Math.min(7200, scBaseFreq * 2.0), now, 0.022);
      this.scOsc3?.frequency.setTargetAtTime(scBaseFreq * 1.003, now, 0.022);
      this.scAirFilter?.frequency.setTargetAtTime(Math.min(6200, scBaseFreq * 1.6), now, 0.025);
      this.scFilter?.frequency.setTargetAtTime(Math.min(3600, Math.max(600, scBaseFreq)), now, 0.025);
      this.scGain?.gain.setTargetAtTime(scGainVal, now, overrun ? 0.06 : 0.04);
    } else {
      this.scGain?.gain.setTargetAtTime(0, now, 0.03);
    }

    return { bovFired, displayRpm: rpm };
  }

  public dispose(): void {
    this.stop();
    if (this.autoResumeTimer !== null) {
      window.clearTimeout(this.autoResumeTimer);
      this.autoResumeTimer = null;
    }
    window.__bimmerAudioResume = undefined;
    window.__onNativeSampleStatus = undefined;
    this.sampleEngine?.dispose();
    if (this.ctx) {
      void this.ctx.close();
      this.ctx = null;
    }
  }
}
