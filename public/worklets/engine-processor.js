/**
 * BimmerRoar AudioWorklet v2 — 物理气缸脉冲燃烧 + 重低音排气喉管共鸣合成器
 * 针对车载音响（尤其是宝马 i3 座椅下方低音炮）强化低中转速脉宽与胸腔共鸣厚重感。
 */

const EXHAUST_SPEED_OF_SOUND = 480; // 高温排气声速 (m/s)
const VOICE_POOL_SIZE = 16;

class EngineProcessor extends AudioWorkletProcessor {
  static get parameterDescriptors() {
    return [
      { name: 'rpm', defaultValue: 800, minValue: 0, maxValue: 20000, automationRate: 'k-rate' },
      { name: 'load', defaultValue: 0.1, minValue: 0, maxValue: 1, automationRate: 'k-rate' },
      { name: 'overrun', defaultValue: 0, minValue: 0, maxValue: 1, automationRate: 'k-rate' }
    ];
  }

  constructor(options) {
    super();
    const cfg = (options && options.processorOptions) || {};

    this.theta = 0;
    this.rngState = 0x12345678;

    this.vActive = new Uint8Array(VOICE_POOL_SIZE);
    this.vAge = new Float32Array(VOICE_POOL_SIZE);
    this.vTau = new Float32Array(VOICE_POOL_SIZE);
    this.vAmp = new Float32Array(VOICE_POOL_SIZE);
    this.vNoise = new Float32Array(VOICE_POOL_SIZE);
    this.vSlot = 0;

    this.pipes = [];
    this.mechEnv = 0;
    this.mechLp = 0;
    this.warmLp = 0; // 排气筒温润低通整形状态
    this.dcX1 = 0;
    this.dcY1 = 0;

    this.applyConfig(cfg);

    this.port.onmessage = (e) => {
      if (e.data && e.data.type === 'config') {
        this.applyConfig(e.data.config);
      } else if (e.data && e.data.type === 'pops') {
        this.popsEnabled = Boolean(e.data.enabled);
      }
    };
    this.popsEnabled = false;
  }

  nextRand() {
    let x = this.rngState | 0;
    x ^= x << 13;
    x ^= x >>> 17;
    x ^= x << 5;
    this.rngState = x;
    return (x >>> 0) / 4294967296;
  }

  applyConfig(cfg) {
    this.cyl = Math.max(1, cfg.cylinders || 6);
    this.gains = Array.isArray(cfg.gains) && cfg.gains.length ? cfg.gains : new Array(this.cyl).fill(1);
    this.offsets = Array.isArray(cfg.offsets) && cfg.offsets.length ? cfg.offsets : new Array(this.cyl).fill(0);
    this.roughness = cfg.roughness ?? 0.28;
    this.width = cfg.width ?? 1.15;
    this.maxTau = cfg.maxTau ?? 0.019;
    this.noiseLevel = cfg.noise ?? 0.28;
    this.crackle = cfg.crackle ?? 0.7;
    this.direct = cfg.direct ?? 0.44;
    this.mech = cfg.mech ?? 0.06;

    this.angles = new Float32Array(this.cyl);
    for (let i = 0; i < this.cyl; i++) {
      let a = (720 * i) / this.cyl + (this.offsets[i] || 0);
      a = ((a % 720) + 720) % 720;
      this.angles[i] = a;
    }

    const pipeDefs = Array.isArray(cfg.pipes) && cfg.pipes.length ? cfg.pipes : [[1.85, 0.58], [0.82, 0.4]];
    this.pipes = pipeDefs.map(([lenMeters, fb]) => {
      const delay = Math.max(8, Math.min(4096, Math.round((2 * lenMeters / EXHAUST_SPEED_OF_SOUND) * sampleRate)));
      return {
        buf: new Float32Array(delay),
        idx: 0,
        len: delay,
        fb: Math.max(0, Math.min(0.88, fb)),
        lp: 0
      };
    });
  }

  triggerPulse(amp, tau, noiseAmt) {
    const s = this.vSlot;
    this.vSlot = (s + 1) % VOICE_POOL_SIZE;
    this.vActive[s] = 1;
    this.vAge[s] = 0;
    this.vTau[s] = tau;
    this.vAmp[s] = amp;
    this.vNoise[s] = noiseAmt;
  }

  process(_inputs, outputs, parameters) {
    const out = outputs[0]?.[0];
    if (!out) return true;

    const rpm = parameters.rpm[0];
    const load = parameters.load[0];
    const overrun = parameters.overrun[0];

    if (rpm < 40) {
      out.fill(0);
      return true;
    }

    const dt = 1 / sampleRate;
    const dTheta = (rpm / 60) * 360 * dt;
    const cyl = this.cyl;
    const angles = this.angles;
    const gains = this.gains;
    // 加厚低中转速气缸爆发脉宽，大幅提升真实肉感与胸腔低频
    const baseTau = Math.max(0.00085, Math.min(this.maxTau, (this.width * 138) / (Math.max(rpm, 280) * cyl)));
    const pipes = this.pipes;
    const pipeCount = pipes.length;
    const direct = this.direct;
    // 随油门和转速自适应温润低通系数，去除刺耳高频沙沙声
    const warmAlpha = Math.min(0.65, 0.16 + load * 0.24 + Math.min(1, rpm / 7000) * 0.22);

    for (let n = 0; n < out.length; n++) {
      const prevTheta = this.theta;
      let nextTheta = prevTheta + dTheta;
      const wrapped = nextTheta >= 720;
      if (wrapped) nextTheta -= 720;

      for (let c = 0; c < cyl; c++) {
        const fireAngle = angles[c];
        const crossed = wrapped
          ? fireAngle >= prevTheta || fireAngle < nextTheta
          : fireAngle >= prevTheta && fireAngle < nextTheta;

        if (crossed) {
          const jitter = 1 + (this.nextRand() - 0.5) * this.roughness * 0.26;
          const cylGain = (gains[c % gains.length] || 1) * jitter;

          if (overrun > 0.5) {
            // 真油车断油反拖：用明显非均匀强弱节拍打破高缸数连续纯音，还原真实浑厚的“咕噜-突-突”机械反拖颗粒，彻底告别飞机降落音！
            const r = this.nextRand();
            const isAccent = (c % 2 === 0 && r > 0.35) || r > 0.72;
            const pulseWeight = isAccent ? 0.72 + r * 0.34 : 0.22 + r * 0.18;
            this.triggerPulse(cylGain * pulseWeight, baseTau * (isAccent ? 0.88 : 0.62), isAccent ? 0.08 : 0.02);
            if (this.popsEnabled && this.nextRand() < 0.075 * this.crackle) {
              const burstAmp = 1.55 + this.nextRand() * 1.15;
              this.triggerPulse(burstAmp, baseTau * 0.52, 1.05);
            }
          } else {
            const amp = cylGain * (0.52 + 0.78 * load);
            this.triggerPulse(amp, baseTau * (1.14 - 0.2 * load), this.noiseLevel * (0.55 + 0.65 * load));
          }

          if (this.mech > 0) {
            this.mechEnv = Math.min(1, this.mechEnv + 0.28 * this.mech);
          }
        }
      }
      this.theta = nextTheta;

      let s = 0;
      for (let i = 0; i < VOICE_POOL_SIZE; i++) {
        if (!this.vActive[i]) continue;
        const age = this.vAge[i];
        const tau = this.vTau[i];
        const x = age / tau;
        if (x > 14) {
          this.vActive[i] = 0;
          continue;
        }
        // 更厚重的排气压力波形：强主波峰 + 深负压回抽波谷
        const e1 = x * Math.exp(1 - x);
        const x3 = x * 0.36;
        const e2 = 0.42 * x3 * Math.exp(1 - x3);
        const white = this.nextRand() * 2 - 1;
        const nTerm = 0.34 * white * Math.exp(-x * 0.65) * this.vNoise[i];
        s += this.vAmp[i] * (e1 - e2 + nTerm);
        this.vAge[i] = age + dt;
      }

      if (this.mechEnv > 0.0001) {
        const w = this.nextRand() * 2 - 1;
        this.mechLp = this.mechLp * 0.8 + w * 0.2;
        s += this.mechLp * this.mechEnv * 0.14;
        this.mechEnv *= 0.996;
      }

      let combSum = 0;
      // 收油时大幅降低排气管梳状反馈 (0.34) 并提高直达干脉冲，彻底消灭高反馈管腔共振造成的“喷气飞机长鸣”
      const fbScale = overrun > 0.5 ? 0.34 : 1.0;
      for (let p = 0; p < pipeCount; p++) {
        const pipe = pipes[p];
        const delayed = pipe.buf[pipe.idx];
        // 更强低通阻尼 (0.48) 模拟真实厚壁不锈钢排气消音鼓
        pipe.lp = delayed * 0.52 + pipe.lp * 0.48;
        pipe.buf[pipe.idx] = s + pipe.lp * pipe.fb * fbScale;
        pipe.idx = (pipe.idx + 1) % pipe.len;
        combSum += pipe.lp;
      }
      const effDirect = overrun > 0.5 ? Math.min(0.84, direct + 0.32) : direct;
      const mixed = effDirect * s + (pipeCount > 0 ? (combSum / pipeCount) * (1.18 - effDirect * 0.42) : 0);

      // 收油时保持稍高的脉冲清晰度，避免被低通糊成一条嗡嗡直线
      const curWarmAlpha = overrun > 0.5 ? Math.min(0.48, warmAlpha + 0.14) : warmAlpha;
      this.warmLp += curWarmAlpha * (mixed - this.warmLp);
      const shaped = Math.tanh(this.warmLp * 1.15);

      // 一阶 DC Blocker
      const y = shaped - this.dcX1 + 0.995 * this.dcY1;
      this.dcX1 = shaped;
      this.dcY1 = y;

      out[n] = y * 0.58;
    }

    return true;
  }
}

registerProcessor('engine-processor', EngineProcessor);
