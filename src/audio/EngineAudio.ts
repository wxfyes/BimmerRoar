import type { AudioSettings, CarPreset } from '../types/engine';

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
  const k = 1.2 + drive * 6.5;
  for (let i = 0; i < n; i++) {
    const x = (i * 2) / (n - 1) - 1;
    curve[i] = Math.tanh(x * k) / Math.tanh(k);
  }
  return curve;
}

function makeMasterCurve(): Float32Array<ArrayBuffer> {
  const n = 4096;
  const curve = new Float32Array(new ArrayBuffer(n * 4));
  for (let i = 0; i < n; i++) {
    const x = (i * 2) / (n - 1) - 1;
    curve[i] = Math.tanh(x * 1.45);
  }
  return curve;
}

function createNoiseBuffer(ctx: AudioContext, seconds = 2): AudioBuffer {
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

  // 高温排气驻波模态频率 (240/L, 480/L, 720/L)
  const f1 = 240 / pipeLength;
  const f2 = 480 / pipeLength;
  const f3 = 720 / pipeLength;

  let lp = 0;
  const alpha = 0.14 + brightness * 0.52;
  let energy = 0;

  for (let i = 0; i < len; i++) {
    const t = i / ctx.sampleRate;
    const env = Math.exp(-t / (decay * 0.28));
    const white = rand() * 2 - 1;
    lp = lp + alpha * (white - lp);
    const modal =
      0.5 * Math.sin(2 * Math.PI * f1 * t) +
      0.32 * Math.sin(2 * Math.PI * f2 * t) +
      0.18 * Math.sin(2 * Math.PI * f3 * t);
    const s = (lp * 0.72 + modal * 0.28) * env;
    data[i] = s;
    energy += s * s;
  }

  // RMS 归一化，避免不同车型卷积音量漂移
  const rms = Math.sqrt(energy / len) || 1;
  const norm = 0.26 / rms;
  for (let i = 0; i < len; i++) {
    data[i] *= norm;
  }
  return buf;
}

function createPopBuffers(ctx: AudioContext, preset: CarPreset): AudioBuffer[] {
  const sr = ctx.sampleRate;
  const buffers: AudioBuffer[] = [];
  const pipeL = preset.sound.exhaustIR.pipeLength;
  const delaySamples = Math.max(12, Math.round(((2 * pipeL) / 480) * sr));
  const brightness = preset.sound.exhaustIR.brightness;

  for (let v = 0; v < 10; v++) {
    const rand = mulberry32(preset.sound.seed * 31 + v * 997);
    const dur = 0.16 + rand() * 0.12;
    const len = Math.floor(sr * dur);
    const buf = ctx.createBuffer(1, len, sr);
    const out = buf.getChannelData(0);
    const comb = new Float32Array(delaySamples);
    let idx = 0;
    let lp = 0;

    const crackWidth = 0.0012 + rand() * 0.0018;
    const bodyDecay = 0.025 + rand() * 0.03;
    const lowFreq = 85 + rand() * 55;

    for (let i = 0; i < len; i++) {
      const t = i / sr;
      // 爆裂冲击脉冲 + 低频排气轰击
      const impulse = Math.exp(-t / crackWidth) * (rand() * 2 - 1) * 2.1;
      const tailNoise = Math.exp(-t / bodyDecay) * (rand() * 2 - 1) * 0.85;
      const thump = Math.exp(-t / 0.032) * Math.sin(2 * Math.PI * lowFreq * t) * 0.9;
      const raw = impulse + tailNoise + thump;

      const delayed = comb[idx];
      lp = delayed * (0.45 + brightness * 0.35) + lp * (0.55 - brightness * 0.35);
      comb[idx] = raw + lp * 0.56;
      idx = (idx + 1) % delaySamples;

      out[i] = Math.tanh((raw * 0.55 + lp * 0.72) * 1.9) * 0.88;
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
      amp = 1 / Math.pow(order, rolloff);
    } else if ((k * 2) % cylinders === 0) {
      const order = (k * 2) / cylinders;
      amp = (halfOrder * 0.65) / Math.pow(order, rolloff + 0.15);
    } else {
      amp = (irregularity * 0.24) / Math.pow(k / cylinders + 0.5, rolloff + 0.4);
    }
    const phase = rand() * Math.PI * 2;
    real[k] = amp * Math.cos(phase);
    imag[k] = amp * Math.sin(phase);
  }

  return ctx.createPeriodicWave(real, imag, { disableNormalization: false });
}

/** 生成极短静音 WAV Data URL，用于唤醒 iOS / 无线 CarPlay 的媒体音频输出路由 */
function createSilentWavUrl(): string {
  const sampleRate = 8000;
  const numSamples = 4000; // 0.5 秒静音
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

export class EngineAudio {
  private ctx: AudioContext | null = null;
  private keepAliveAudio: HTMLAudioElement | null = null;
  private running = false;
  private workletReady = false;
  private workletNode: AudioWorkletNode | null = null;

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
  private dryGain: GainNode | null = null;
  private wetGain: GainNode | null = null;
  private convolver: ConvolverNode | null = null;
  private highpass: BiquadFilterNode | null = null;
  private engineLevel: GainNode | null = null;

  private intakeFilter: BiquadFilterNode | null = null;
  private intakeGain: GainNode | null = null;
  private turboOsc: OscillatorNode | null = null;
  private turboGain: GainNode | null = null;
  private scOsc: OscillatorNode | null = null;
  private scFilter: BiquadFilterNode | null = null;
  private scGain: GainNode | null = null;

  private mainComp: DynamicsCompressorNode | null = null;
  private speedBoostGain: GainNode | null = null;
  private popBus: GainNode | null = null;
  private limiterComp: DynamicsCompressorNode | null = null;
  private masterGain: GainNode | null = null;

  private noiseBuffer: AudioBuffer | null = null;
  private popBuffers: AudioBuffer[] = [];
  private preset: CarPreset;
  private settings: AudioSettings;

  // 动态状态
  private boost = 0;
  private lastLoad = 0;
  private loadHistory: { t: number; load: number }[] = [];
  private attackTimer = 0;
  private attackCooldown = 0;
  private idleStillTimer = 0;
  private lopePhase = 0;
  private starterFlareTimer = 0;

  constructor(initialPreset: CarPreset, initialSettings: AudioSettings) {
    this.preset = initialPreset;
    this.settings = initialSettings;
  }

  public isRunning(): boolean {
    return this.running;
  }

  public isWorkletActive(): boolean {
    return this.workletReady;
  }

  public getAudioState(): string {
    return this.ctx ? this.ctx.state : 'idle';
  }

  private configureAudioSession(): void {
    // 使用 playback 模式：无视 iPhone 侧边静音键，并正确路由到无线 CarPlay / 蓝牙车载音响
    const nav = navigator as Navigator & { audioSession?: { type: string } };
    try {
      if (nav.audioSession) {
        nav.audioSession.type = 'playback';
      }
    } catch {
      // 忽略不支持的浏览器
    }
  }

  private startCarPlayKeepAlive(): void {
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
      void this.keepAliveAudio.play().catch(() => {
        // 忽略自动播放策略拦截
      });
    } catch {
      // 忽略
    }
  }

  private stopCarPlayKeepAlive(): void {
    try {
      this.keepAliveAudio?.pause();
    } catch {
      // 忽略
    }
  }

  public async start(playIgnition = true): Promise<void> {
    this.configureAudioSession();
    // 1. 在任何 await 之前（用户点击同步栈内）唤醒 iOS / CarPlay 媒体路由
    this.startCarPlayKeepAlive();

    let needBuild = false;
    if (!this.ctx) {
      const AudioCtx = window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
      this.ctx = new AudioCtx({ latencyHint: 'interactive' });
      needBuild = true;
    }

    // 2. 必须在任何 await 之前同步调用 resume() + 播放 1-sample 静音帧，防止 iOS WKWebView 丢失用户手势导致永久 suspended
    try {
      const unlockBuf = this.ctx.createBuffer(1, 1, this.ctx.sampleRate);
      const unlockSrc = this.ctx.createBufferSource();
      unlockSrc.buffer = unlockBuf;
      unlockSrc.connect(this.ctx.destination);
      unlockSrc.start(0);
    } catch {
      // 忽略
    }
    const resumePromise = this.ctx.state === 'suspended' ? this.ctx.resume().catch(() => undefined) : Promise.resolve();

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

    const now = this.ctx.currentTime;
    this.masterGain?.gain.cancelScheduledValues(now);
    this.masterGain?.gain.setTargetAtTime(this.settings.volume, now, 0.06);

    if (playIgnition) {
      this.playStarter();
    }
  }

  public async resumeIfNeeded(): Promise<void> {
    if (this.ctx && this.running) {
      this.configureAudioSession();
      this.startCarPlayKeepAlive();
      if (this.ctx.state === 'suspended') {
        try {
          await this.ctx.resume();
        } catch {
          // 忽略后台自动恢复失败
        }
      }
    }
  }

  public stop(): void {
    this.running = false;
    this.stopCarPlayKeepAlive();
    if (!this.ctx || !this.masterGain) return;
    const now = this.ctx.currentTime;
    this.masterGain.gain.cancelScheduledValues(now);
    this.masterGain.gain.setTargetAtTime(0.0001, now, 0.08);
  }

  public setPreset(preset: CarPreset): void {
    this.preset = preset;
    if (this.ctx) {
      this.applyPresetNodes();
    }
  }

  public setSettings(settings: AudioSettings): void {
    this.settings = settings;
  }

  private async buildGraph(ctx: AudioContext): Promise<void> {
    this.noiseBuffer = createNoiseBuffer(ctx, 2.5);

    // 尝试加载独立音频线程 AudioWorklet
    if (ctx.audioWorklet) {
      try {
        await ctx.audioWorklet.addModule('/worklets/engine-processor.js');
        this.workletNode = new AudioWorkletNode(ctx, 'engine-processor', {
          numberOfInputs: 0,
          numberOfOutputs: 1,
          outputChannelCount: [1],
          processorOptions: {
            cylinders: this.preset.cylinders,
            ...this.preset.sound.pulse
          }
        });
        this.workletReady = true;
      } catch {
        this.workletReady = false;
      }
    }

    // 谐波双振荡器（Worklet 可用时做 0.16 厚度垫底，不支持 Worklet 时自动 1.0 全权降级）
    this.oscA = ctx.createOscillator();
    this.oscB = ctx.createOscillator();
    const bankBGain = ctx.createGain();
    bankBGain.gain.value = 0.55;
    this.oscMix = ctx.createGain();
    this.oscMix.gain.value = this.workletReady ? 0.16 : 0.95;

    this.oscA.connect(this.oscMix);
    this.oscB.connect(bankBGain);
    bankBGain.connect(this.oscMix);

    this.preGain = ctx.createGain();
    this.preGain.gain.value = 1.0;

    if (this.workletNode) {
      this.workletNode.connect(this.preGain);
    }
    this.oscMix.connect(this.preGain);

    // 软失真饱和
    this.driveShaper = ctx.createWaveShaper();
    this.driveShaper.oversample = '2x';
    this.preGain.connect(this.driveShaper);

    // 双路给油/收油低通滤波
    this.onExhaust = ctx.createBiquadFilter();
    this.onExhaust.type = 'lowpass';
    this.offExhaust = ctx.createBiquadFilter();
    this.offExhaust.type = 'lowpass';

    this.onGain = ctx.createGain();
    this.offGain = ctx.createGain();
    this.onGain.gain.value = 0.7;
    this.offGain.gain.value = 0.3;

    // 收油半阶次咕噜声
    this.burbleOsc = ctx.createOscillator();
    this.burbleOsc.type = 'sine';
    this.burbleGain = ctx.createGain();
    this.burbleGain.gain.value = 0;
    this.burbleOsc.connect(this.burbleGain);
    this.burbleGain.connect(this.offExhaust);

    this.driveShaper.connect(this.onExhaust);
    this.driveShaper.connect(this.offExhaust);
    this.onExhaust.connect(this.onGain);
    this.offExhaust.connect(this.offGain);

    // 点火基频增强 + 排气腔体共鸣
    this.firingEQ = ctx.createBiquadFilter();
    this.firingEQ.type = 'peaking';
    this.firingEQ.Q.value = 1.8;
    this.firingEQ.gain.value = 2.6;

    this.bodyEQ = ctx.createBiquadFilter();
    this.bodyEQ.type = 'peaking';
    this.bodyEQ.Q.value = 1.3;

    this.onGain.connect(this.firingEQ);
    this.offGain.connect(this.firingEQ);
    this.firingEQ.connect(this.bodyEQ);

    // 排气管干湿卷积混响
    this.dryGain = ctx.createGain();
    this.wetGain = ctx.createGain();
    this.convolver = ctx.createConvolver();
    this.highpass = ctx.createBiquadFilter();
    this.highpass.type = 'highpass';
    this.highpass.frequency.value = 28; // 保护车载低音炮免受次声直流冲击

    this.bodyEQ.connect(this.dryGain);
    this.bodyEQ.connect(this.convolver);
    this.convolver.connect(this.wetGain);
    this.dryGain.connect(this.highpass);
    this.wetGain.connect(this.highpass);

    this.engineLevel = ctx.createGain();
    this.engineLevel.gain.value = 0.5;
    this.highpass.connect(this.engineLevel);

    // 进气风噪支路
    const intakeSrc = ctx.createBufferSource();
    intakeSrc.buffer = this.noiseBuffer;
    intakeSrc.loop = true;
    this.intakeFilter = ctx.createBiquadFilter();
    this.intakeFilter.type = 'bandpass';
    this.intakeFilter.Q.value = 1.4;
    this.intakeGain = ctx.createGain();
    this.intakeGain.gain.value = 0;
    intakeSrc.connect(this.intakeFilter);
    this.intakeFilter.connect(this.intakeGain);

    // 涡轮增压啸叫支路
    this.turboOsc = ctx.createOscillator();
    this.turboOsc.type = 'sine';
    this.turboGain = ctx.createGain();
    this.turboGain.gain.value = 0;
    this.turboOsc.connect(this.turboGain);

    // 机械增压啸叫支路
    this.scOsc = ctx.createOscillator();
    this.scOsc.type = 'sawtooth';
    this.scFilter = ctx.createBiquadFilter();
    this.scFilter.type = 'bandpass';
    this.scFilter.Q.value = 3.0;
    this.scGain = ctx.createGain();
    this.scGain.gain.value = 0;
    this.scOsc.connect(this.scFilter);
    this.scFilter.connect(this.scGain);

    // 一级主压缩器（稳住引擎本体动态）
    this.mainComp = ctx.createDynamicsCompressor();
    this.mainComp.threshold.value = -16;
    this.mainComp.knee.value = 10;
    this.mainComp.ratio.value = 4;
    this.mainComp.attack.value = 0.008;
    this.mainComp.release.value = 0.14;

    this.engineLevel.connect(this.mainComp);
    this.intakeGain.connect(this.mainComp);
    this.turboGain.connect(this.mainComp);
    this.scGain.connect(this.mainComp);

    // 随车速音量增益
    this.speedBoostGain = ctx.createGain();
    this.speedBoostGain.gain.value = 1.0;
    this.mainComp.connect(this.speedBoostGain);

    // 末级硬限幅器（回火旁路一级压缩，直接进此限幅器，既炸裂又不把引擎压暗）
    this.limiterComp = ctx.createDynamicsCompressor();
    this.limiterComp.threshold.value = -3;
    this.limiterComp.knee.value = 2;
    this.limiterComp.ratio.value = 20;
    this.limiterComp.attack.value = 0.001;
    this.limiterComp.release.value = 0.08;

    this.speedBoostGain.connect(this.limiterComp);

    this.popBus = ctx.createGain();
    this.popBus.gain.value = 1.05;
    this.popBus.connect(this.limiterComp);

    // 末级 tanh 软削波防破音
    const preMaster = ctx.createGain();
    preMaster.gain.value = 0.56;
    const masterShaper = ctx.createWaveShaper();
    masterShaper.curve = makeMasterCurve();
    this.masterGain = ctx.createGain();
    this.masterGain.gain.value = 0.0001;

    this.limiterComp.connect(preMaster);
    preMaster.connect(masterShaper);
    masterShaper.connect(this.masterGain);
    this.masterGain.connect(ctx.destination);

    // 启动常驻源
    this.oscA.start();
    this.oscB.start();
    this.burbleOsc.start();
    intakeSrc.start();
    this.turboOsc.start();
    this.scOsc.start();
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

    if (this.convolver && this.dryGain && this.wetGain) {
      this.convolver.buffer = createExhaustIR(
        this.ctx,
        s.exhaustIR.decay,
        s.exhaustIR.brightness,
        s.exhaustIR.pipeLength,
        s.seed
      );
      this.dryGain.gain.value = 1 - s.exhaustIR.wet * 0.45;
      this.wetGain.gain.value = s.exhaustIR.wet;
    }

    this.popBuffers = createPopBuffers(this.ctx, p);
  }

  /** 程序化起动马达音效（压缩冲程脉动 + 齿轮电刷声 + 点火冲高） */
  public playStarter(): void {
    if (!this.ctx || !this.popBus) return;
    const sr = this.ctx.sampleRate;
    const dur = 0.56;
    const len = Math.floor(sr * dur);
    const buf = this.ctx.createBuffer(1, len, sr);
    const data = buf.getChannelData(0);
    const cyl = this.preset.cylinders;

    let angle = 0;
    let gearPhase = 0;
    for (let i = 0; i < len; i++) {
      const t = i / sr;
      // 模拟各缸压缩阻力导致的起动转速周期性卡顿
      const compression = Math.pow(Math.cos((angle * cyl * Math.PI) / 360), 4);
      const crankRpm = 225 - 42 * compression;
      angle += (crankRpm / 60) * 360 * (1 / sr);
      gearPhase += (2 * Math.PI * (crankRpm * 3.8)) / sr;

      const env = Math.min(1, t / 0.04) * Math.min(1, (dur - t) / 0.09);
      const gear = Math.sin(gearPhase) * 0.25 + Math.sin(gearPhase * 2) * 0.14;
      const thump = Math.sin((angle * cyl * Math.PI) / 180) * 0.45 * (0.4 + 0.6 * compression);
      const brush = (Math.random() * 2 - 1) * 0.14;
      data[i] = Math.tanh((gear + thump + brush) * 1.4) * env * 0.55;
    }

    const src = this.ctx.createBufferSource();
    src.buffer = buf;
    const lp = this.ctx.createBiquadFilter();
    lp.type = 'lowpass';
    lp.frequency.value = 1650;
    src.connect(lp);
    lp.connect(this.popBus);
    src.start();

    this.starterFlareTimer = 0.72;
  }

  /** 触发单次排气管回火放炮 */
  public triggerPop(strength = 1.0): void {
    if (!this.ctx || !this.popBus || !this.running || !this.settings.popsEnabled) return;
    if (this.popBuffers.length === 0) return;

    const buf = this.popBuffers[Math.floor(Math.random() * this.popBuffers.length)];
    const src = this.ctx.createBufferSource();
    src.buffer = buf;
    src.playbackRate.value = 0.88 + Math.random() * 0.28 + this.settings.tone * 0.12;

    const g = this.ctx.createGain();
    const intensityScale = 0.55 + this.settings.intensity * 0.75;
    g.gain.value = Math.min(1.5, this.preset.sound.pops * strength * intensityScale);

    src.connect(g);
    g.connect(this.popBus);
    src.start();
  }

  /** 触发涡轮泄压阀（BOV）扫频嘶声 */
  public triggerBlowOff(boostLevel: number): void {
    if (!this.ctx || !this.mainComp || !this.noiseBuffer || !this.running) return;
    const strength = this.preset.sound.blowOff * boostLevel;
    if (strength < 0.08) return;

    const now = this.ctx.currentTime;
    const src = this.ctx.createBufferSource();
    src.buffer = this.noiseBuffer;

    const bp = this.ctx.createBiquadFilter();
    bp.type = 'bandpass';
    bp.Q.value = 4.2;
    bp.frequency.setValueAtTime(4200, now);
    bp.frequency.exponentialRampToValueAtTime(1350, now + 0.36);

    const g = this.ctx.createGain();
    g.gain.setValueAtTime(0.001, now);
    g.gain.linearRampToValueAtTime(Math.min(0.45, strength * 0.42), now + 0.03);
    g.gain.exponentialRampToValueAtTime(0.001, now + 0.42);

    src.connect(bp);
    bp.connect(g);
    g.connect(this.mainComp);
    src.start(now);
    src.stop(now + 0.44);
  }

  /** 50Hz 主循环实时更新所有音频节点参数 */
  public update(rpmInput: number, loadInput: number, overrun: boolean, speedKmh: number, dt: number): { bovFired: boolean } {
    if (!this.ctx || !this.running) return { bovFired: false };

    const now = this.ctx.currentTime;
    const p = this.preset;
    const s = p.sound;
    const cfg = this.settings;

    // 点火冲高包络（启动瞬间自动拉高转速再回落）
    let rpm = rpmInput;
    let load = loadInput;
    if (this.starterFlareTimer > 0) {
      this.starterFlareTimer = Math.max(0, this.starterFlareTimer - dt);
      const flare = Math.sin((this.starterFlareTimer / 0.72) * Math.PI);
      rpm = Math.max(rpm, p.idleRpm * (1 + 1.55 * flare));
      load = Math.max(load, 0.38 * flare);
    }

    // 低转速怠速抖动（Lope，美式 V8/大凸轮轴灵魂）
    this.lopePhase += dt * 1.65 * Math.PI * 2;
    const idleFactor = Math.max(0, 1 - (rpm - p.idleRpm) / 900);
    if (idleFactor > 0 && s.lope > 0) {
      rpm += Math.sin(this.lopePhase) * s.lope * 42 * idleFactor;
    }

    const rpmNorm = Math.max(0, Math.min(1, (rpm - p.idleRpm) / Math.max(1000, p.redlineRpm - p.idleRpm)));

    // 急加速瞬态检测（0.2s 内负载突增 > 0.2，爆发感 +30%）
    this.loadHistory.push({ t: now, load });
    while (this.loadHistory.length > 0 && now - this.loadHistory[0].t > 0.22) {
      this.loadHistory.shift();
    }
    this.attackCooldown = Math.max(0, this.attackCooldown - dt);
    this.attackTimer = Math.max(0, this.attackTimer - dt);
    const oldLoad = this.loadHistory[0]?.load ?? load;
    if (load >= 0.5 && load - oldLoad > 0.2 && this.attackCooldown <= 0) {
      this.attackTimer = 0.38;
      this.attackCooldown = 1.0;
    }
    const attackBoost = this.attackTimer > 0 ? (this.attackTimer / 0.38) * 0.3 : 0;

    // 涡轮增压状态机（起压 0.55s，泄压 0.18s）+ 急收油触发 BOV
    const targetBoost = s.turbo > 0 ? Math.max(0, Math.min(1, load * rpmNorm * 1.35)) : 0;
    const boostTau = targetBoost > this.boost ? 0.55 : 0.18;
    this.boost += (targetBoost - this.boost) * (1 - Math.exp(-dt / boostTau));

    let bovFired = false;
    if (this.lastLoad - load > 0.25 && this.boost > 0.34 && s.blowOff > 0) {
      this.triggerBlowOff(this.boost);
      this.boost *= 0.3;
      bovFired = true;
    }
    this.lastLoad = load;

    // 1. 更新 AudioWorklet 参数
    if (this.workletNode) {
      const pRpm = this.workletNode.parameters.get('rpm');
      const pLoad = this.workletNode.parameters.get('load');
      const pOver = this.workletNode.parameters.get('overrun');
      pRpm?.setTargetAtTime(rpm, now, 0.015);
      pLoad?.setTargetAtTime(Math.min(1, load + attackBoost * 0.5), now, 0.02);
      pOver?.setTargetAtTime(overrun ? 1 : 0, now, 0.02);
    }

    // 2. 更新谐波振荡器（基础曲轴半频 f = rpm / 120）
    const baseFreq = Math.max(4, rpm / 120);
    this.oscA?.frequency.setTargetAtTime(baseFreq, now, 0.015);
    this.oscB?.frequency.setTargetAtTime(baseFreq * 1.004, now, 0.015);

    // 3. 给油/收油低通截止频率 + 音色偏移 (Deep ↔ Bright)
    const toneScale = Math.pow(2, cfg.tone * 0.55);
    const [cutMin, cutMax] = s.cutoff;
    const onCutoff = Math.min(
      14000,
      (cutMin + (cutMax - cutMin) * Math.pow(rpmNorm, 0.85) * (0.45 + 0.65 * load)) *
        toneScale *
        (1 + attackBoost)
    );
    this.onExhaust?.frequency.setTargetAtTime(onCutoff, now, 0.02);
    this.onExhaust?.Q.setTargetAtTime(s.resonance, now, 0.04);
    this.offExhaust?.frequency.setTargetAtTime(Math.max(180, onCutoff * 0.52), now, 0.03);

    const mix = overrun ? 0.15 : Math.max(0.22, Math.min(1, 0.32 + load * 0.68));
    this.onGain?.gain.setTargetAtTime(Math.sin((Math.PI / 2) * mix), now, 0.03);
    this.offGain?.gain.setTargetAtTime(Math.cos((Math.PI / 2) * mix), now, 0.03);

    // 收油半阶次咕噜声
    const firingFreq = (rpm / 120) * p.cylinders;
    this.burbleOsc?.frequency.setTargetAtTime(Math.max(25, firingFreq * 0.5), now, 0.02);
    this.burbleGain?.gain.setTargetAtTime(overrun ? 0.24 * (0.5 + cfg.intensity * 0.6) : 0.001, now, 0.04);

    // 跟踪点火基频 EQ
    this.firingEQ?.frequency.setTargetAtTime(Math.max(35, Math.min(1800, firingFreq)), now, 0.02);

    // 4. 引擎主动态音量
    const levelVal =
      s.gain *
      (0.32 + 0.42 * rpmNorm + 0.38 * load) *
      (0.75 + 0.35 * cfg.intensity) *
      (1 + attackBoost * 0.55);
    this.engineLevel?.gain.setTargetAtTime(levelVal, now, 0.025);

    // 5. 进气 / 涡轮 / 机增支路
    this.intakeFilter?.frequency.setTargetAtTime(Math.min(7500, Math.max(250, firingFreq * 5)), now, 0.03);
    this.intakeGain?.gain.setTargetAtTime(s.intake * load * (0.2 + 0.8 * rpmNorm) * 0.22, now, 0.03);

    this.turboOsc?.frequency.setTargetAtTime(1800 + this.boost * 6400, now, 0.04);
    this.turboGain?.gain.setTargetAtTime(s.turbo * this.boost * 0.055, now, 0.04);

    if (s.supercharger > 0) {
      const scFreq = Math.min(6800, Math.max(240, (rpm / 60) * 3.4 * 12));
      this.scOsc?.frequency.setTargetAtTime(scFreq, now, 0.02);
      this.scFilter?.frequency.setTargetAtTime(scFreq, now, 0.02);
      this.scGain?.gain.setTargetAtTime(s.supercharger * (0.25 + 0.75 * load) * rpmNorm * 0.14, now, 0.03);
    } else {
      this.scGain?.gain.setTargetAtTime(0, now, 0.03);
    }

    // 6. 随车速加大音量对抗胎噪路噪 (30~120 km/h 最高 +5dB)
    let speedDb = 0;
    if (cfg.speedBoost && speedKmh > 30) {
      speedDb = Math.min(5, ((speedKmh - 30) / 90) * 5);
    }
    this.speedBoostGain?.gain.setTargetAtTime(Math.pow(10, speedDb / 20), now, 0.12);

    // 7. 停车怠速静音（静止超 2 秒渐隐，起步秒恢复）
    if (cfg.idleMute && speedKmh < 1.2 && load < 0.12 && this.starterFlareTimer <= 0) {
      this.idleStillTimer += dt;
    } else {
      this.idleStillTimer = 0;
    }
    const muteFactor = cfg.idleMute && this.idleStillTimer > 2.0 ? 0.0001 : 1.0;
    this.masterGain?.gain.setTargetAtTime(cfg.volume * muteFactor, now, muteFactor < 0.1 ? 0.45 : 0.04);

    return { bovFired };
  }

  public dispose(): void {
    this.stop();
    if (this.ctx) {
      void this.ctx.close();
      this.ctx = null;
    }
  }
}
