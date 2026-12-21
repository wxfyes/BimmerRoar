/**
 * BimmerRoar AudioWorklet — 物理气缸脉冲燃烧 + 高温排气管阻尼梳状滤波合成器
 * 运行在独立音频渲染线程，零 GC 抖动，确保 iOS / Android 低延迟实时响应。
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

    this.theta = 0; // 当前曲轴转角 [0, 720)
    this.rngState = 0x12345678;

    // 16 槽位并发气缸脉冲池（无动态分配）
    this.vActive = new Uint8Array(VOICE_POOL_SIZE);
    this.vAge = new Float32Array(VOICE_POOL_SIZE);
    this.vTau = new Float32Array(VOICE_POOL_SIZE);
    this.vAmp = new Float32Array(VOICE_POOL_SIZE);
    this.vNoise = new Float32Array(VOICE_POOL_SIZE);
    this.vSlot = 0;

    // 并联阻尼梳状滤波器（模拟多段排气管驻波共鸣）
    this.pipes = [];

    // 机械高频微噪包络与去直流状态
    this.mechEnv = 0;
    this.mechLp = 0;
    this.dcX1 = 0;
    this.dcY1 = 0;

    this.applyConfig(cfg);

    this.port.onmessage = (e) => {
      if (e.data && e.data.type === 'config') {
        this.applyConfig(e.data.config);
      }
    };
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
    this.roughness = cfg.roughness ?? 0.25;
    this.width = cfg.width ?? 1.0;
    this.maxTau = cfg.maxTau ?? 0.014;
    this.noiseLevel = cfg.noise ?? 0.35;
    this.crackle = cfg.crackle ?? 0.6;
    this.direct = cfg.direct ?? 0.52;
    this.mech = cfg.mech ?? 0.08;

    // 预计算各缸点火角度 [0, 720)
    this.angles = new Float32Array(this.cyl);
    for (let i = 0; i < this.cyl; i++) {
      let a = (720 * i) / this.cyl + (this.offsets[i] || 0);
      a = ((a % 720) + 720) % 720;
      this.angles[i] = a;
    }

    // 重建排气管梳状滤波器
    const pipeDefs = Array.isArray(cfg.pipes) && cfg.pipes.length ? cfg.pipes : [[1.65, 0.52], [0.75, 0.34]];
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
    const baseTau = Math.max(0.0006, Math.min(this.maxTau, (this.width * 120) / (Math.max(rpm, 300) * cyl)));
    const pipes = this.pipes;
    const pipeCount = pipes.length;
    const direct = this.direct;

    for (let n = 0; n < out.length; n++) {
      const prevTheta = this.theta;
      let nextTheta = prevTheta + dTheta;
      const wrapped = nextTheta >= 720;
      if (wrapped) nextTheta -= 720;

      // 检测是否跨过某缸点火角
      for (let c = 0; c < cyl; c++) {
        const fireAngle = angles[c];
        const crossed = wrapped
          ? fireAngle >= prevTheta || fireAngle < nextTheta
          : fireAngle >= prevTheta && fireAngle < nextTheta;

        if (crossed) {
          const jitter = 1 + (this.nextRand() - 0.5) * this.roughness * 0.25;
          const cylGain = (gains[c % gains.length] || 1) * jitter;

          if (overrun > 0.5) {
            // 收油滑行：部分丢火 + 随机排气管内微爆脉冲
            if (this.nextRand() > 0.3) {
              this.triggerPulse(cylGain * 0.24, baseTau * 1.15, this.noiseLevel * 0.6);
            }
            if (this.nextRand() < 0.06 * this.crackle) {
              const burstAmp = 1.35 + this.nextRand() * 1.05;
              this.triggerPulse(burstAmp, baseTau * 0.45, 1.15);
            }
          } else {
            const amp = cylGain * (0.45 + 0.75 * load);
            this.triggerPulse(amp, baseTau * (1.08 - 0.22 * load), this.noiseLevel * (0.65 + 0.65 * load));
          }

          if (this.mech > 0) {
            this.mechEnv = Math.min(1, this.mechEnv + 0.35 * this.mech);
          }
        }
      }
      this.theta = nextTheta;

      // 累加活跃气缸脉冲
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
        const e1 = x * Math.exp(1 - x);
        const x3 = x * 0.3333333;
        const e2 = 0.32 * x3 * Math.exp(1 - x3);
        const white = this.nextRand() * 2 - 1;
        const nTerm = 0.45 * white * Math.exp(-x * 0.5) * this.vNoise[i];
        s += this.vAmp[i] * (e1 - e2 + nTerm);
        this.vAge[i] = age + dt;
      }

      // 机械背景运转声
      if (this.mechEnv > 0.0001) {
        const w = this.nextRand() * 2 - 1;
        this.mechLp = this.mechLp * 0.72 + w * 0.28;
        s += this.mechLp * this.mechEnv * 0.18;
        this.mechEnv *= 0.9965;
      }

      // 排气管并联阻尼梳状滤波
      let combSum = 0;
      for (let p = 0; p < pipeCount; p++) {
        const pipe = pipes[p];
        const delayed = pipe.buf[pipe.idx];
        // 一阶低通阻尼 (系数 0.38) 模拟高温废气管道吸收高频
        pipe.lp = delayed * 0.62 + pipe.lp * 0.38;
        pipe.buf[pipe.idx] = s + pipe.lp * pipe.fb;
        pipe.idx = (pipe.idx + 1) % pipe.len;
        combSum += pipe.lp;
      }
      const mixed = direct * s + (pipeCount > 0 ? (combSum / pipeCount) * (1.05 - direct * 0.45) : 0);

      // 一阶 DC Blocker
      const y = mixed - this.dcX1 + 0.995 * this.dcY1;
      this.dcX1 = mixed;
      this.dcY1 = y;

      out[n] = y * 0.52;
    }

    return true;
  }
}

registerProcessor('engine-processor', EngineProcessor);
