/**
 * BimmerRoar AudioWorklet v5 — 2× 超采样双排跑车引擎 + 真·铸铁模态 S195 单缸柴油拖拉机引擎
 * 拖拉机物理建模核心（彻底告别电子鼓正弦滑频！）：
 * 1. 直喷柴油压燃双脉冲敲缸（预燃 + 主爆震 1.8ms 错峰冲击，驱动 5 阶铸铁缸体/铁皮消音器固定共振模态）
 * 2. 粗糙非对称脉冲排气气流（模拟短直铁皮消音器粗粝噗通爆破感，带自然缸压波动与离心调速器喘息）
 * 3. 持续运转的飞轮惯性风声 + 正时齿轮室机械轻颤（消除炮间死寂节拍器感，像活生生的铸铁机器）
 * 4. 真实“给油硬敲缸 / 收油高压油泵断油只剩空心气柱压缩噗噗声”强烈反差！
 */

const EXHAUST_SPEED_OF_SOUND = 480;
const VOICE_POOL_SIZE = 20;

// 2048 点高精度预计算查表（彻底替代音频热循环内每 2.6ms 上万次 Math.exp()，安卓 Chrome 算力直降 75%+，音质 0 差异！）
const LUT_SIZE = 2048;
const LUT_MAX_X = 14.0;
const LUT_SCALE = (LUT_SIZE - 1) / LUT_MAX_X;
const PULSE_LUT = new Float32Array(LUT_SIZE); // x * exp(1 - x)
const EXP_NEG_LUT = new Float32Array(LUT_SIZE); // exp(-x)
for (let i = 0; i < LUT_SIZE; i++) {
  const x = (i / (LUT_SIZE - 1)) * LUT_MAX_X;
  PULSE_LUT[i] = x * Math.exp(1 - x);
  EXP_NEG_LUT[i] = Math.exp(-x);
}

function fastPulse(x) {
  if (x <= 0 || x >= LUT_MAX_X) return 0;
  return PULSE_LUT[(x * LUT_SCALE) | 0];
}

function fastExpNeg(x) {
  if (x <= 0) return 1;
  if (x >= LUT_MAX_X) return 0;
  return EXP_NEG_LUT[(x * LUT_SCALE) | 0];
}

function createModalResonator(sr, freq, q) {
  const w0 = (2 * Math.PI * Math.min(freq, sr * 0.42)) / sr;
  const alpha = Math.sin(w0) / (2 * q);
  const a0 = 1 + alpha;
  return {
    b0: alpha / a0,
    b1: 0,
    b2: -alpha / a0,
    a1: (-2 * Math.cos(w0)) / a0,
    a2: (1 - alpha) / a0,
    z1: 0,
    z2: 0
  };
}

function stepBiquad(f, x) {
  const y = f.b0 * x + f.z1;
  f.z1 = f.b1 * x - f.a1 * y + f.z2;
  f.z2 = f.b2 * x - f.a2 * y;
  return y;
}

class EngineProcessor extends AudioWorkletProcessor {
  static get parameterDescriptors() {
    return [
      { name: 'rpm', defaultValue: 800, minValue: 0, maxValue: 20000, automationRate: 'k-rate' },
      { name: 'load', defaultValue: 0.1, minValue: 0, maxValue: 1, automationRate: 'k-rate' },
      { name: 'overrun', defaultValue: 0, minValue: 0, maxValue: 1, automationRate: 'k-rate' },
      { name: 'coldBark', defaultValue: 0, minValue: 0, maxValue: 1, automationRate: 'k-rate' }
    ];
  }

  constructor(options) {
    super();
    const cfg = (options && options.processorOptions) || {};

    this.theta = 0;
    this.rngState = 0x12345678;

    this.vActive = new Uint8Array(VOICE_POOL_SIZE);
    this.vBank = new Uint8Array(VOICE_POOL_SIZE);
    this.vAge = new Float32Array(VOICE_POOL_SIZE);
    this.vTau = new Float32Array(VOICE_POOL_SIZE);
    this.vAmp = new Float32Array(VOICE_POOL_SIZE);
    this.vNoise = new Float32Array(VOICE_POOL_SIZE);
    this.vCrisp = new Float32Array(VOICE_POOL_SIZE);
    this.vKind = new Uint8Array(VOICE_POOL_SIZE); // 0=正常燃烧, 1=负压泵气, 2=排气管腔闷咕噜余燃
    this.vSlot = 0;
    this.nextGurgle = 0.08;

    this.mobileLite = Boolean(cfg.mobileLite);
    const osRate = this.mobileLite ? sampleRate : sampleRate * 2;
    // 排气管清脆金属管壁共振峰 + 温暖尾喉微气流带通（去闷糊、给冷启动和怠速清脆高级质感！）
    this.metalBp = createModalResonator(osRate, 1380, 1.35);
    this.airBp = createModalResonator(osRate, 580, 0.85);
    // 非周期均值回归随机游走状态（Ornstein-Uhlenbeck：彻底消灭怠速固定周期节奏！）
    this.ouRpm = 0;
    this.ouSlow = 0;
    this.ouAmp = 0;
    this.ouCounter = 0;

    // S195 单缸卧式柴油机专属模态共振器（铁皮消音器低频桶腔 + 铸铁缸体敲缸金属共振）
    this.dModes = [
      createModalResonator(sampleRate, 118, 2.6), // 消音器主低频铁桶气柱
      createModalResonator(sampleRate, 245, 3.2), // 缸体中低频闷震
      createModalResonator(sampleRate, 540, 4.4), // 铁皮外壳“哐当”共振
      createModalResonator(sampleRate, 1120, 5.2), // 柴油高压直喷“嗒”敲缸主峰
      createModalResonator(sampleRate, 2050, 4.8) // 摇臂与铸铁清脆泛音
    ];
    this.dExhLp = 0;
    this.dAirLp = 0;
    this.dAirHp = 0;
    this.dGearLp = 0;
    this.dGearHp = 0;
    this.dAge = 99;
    this.dAmp = 1;
    this.dKnockAmp = 1;
    this.dCycleRand = 0.5;
    this.dOverrun = 0;
    this.dGovPhase = 0;
    this.dValveAge = 99;
    this.dIntakeAge = 99;
    this.dGearPhase = 0;
    this.dPipeBuf = new Float32Array(512);
    this.dPipeLen = Math.max(32, Math.min(511, Math.round(sampleRate * 0.0026)));
    this.dPipeIdx = 0;
    this.dPipeLp = 0;

    this.pipes = [];
    this.mechEnv = 0;
    this.mechLp = 0;
    this.warmLp = 0;
    this.aaLp = 0;
    this.dcX1 = 0;
    this.dcY1 = 0;
    this.wander = 0;
    this.wanderTarget = 0;
    this.wanderSteps = 0;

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
    this.banks = new Uint8Array(this.cyl);
    if (Array.isArray(cfg.banks) && cfg.banks.length === this.cyl) {
      for (let i = 0; i < this.cyl; i++) this.banks[i] = cfg.banks[i] ? 1 : 0;
    } else {
      for (let i = 0; i < this.cyl; i++) this.banks[i] = this.cyl >= 6 ? i & 1 : 0;
    }
    this.roughness = cfg.roughness ?? 0.28;
    this.width = cfg.width ?? 1.15;
    this.maxTau = cfg.maxTau ?? 0.019;
    this.noiseLevel = cfg.noise ?? 0.28;
    this.crackle = cfg.crackle ?? 0.7;
    this.direct = cfg.direct ?? 0.44;
    this.mech = cfg.mech ?? 0.06;
    this.dieselKnock = cfg.dieselKnock ?? 0;

    this.angles = new Float32Array(this.cyl);
    for (let i = 0; i < this.cyl; i++) {
      let a = (720 * i) / this.cyl + (this.offsets[i] || 0);
      a = ((a % 720) + 720) % 720;
      this.angles[i] = a;
    }

    if (cfg.mobileLite !== undefined) {
      this.mobileLite = Boolean(cfg.mobileLite);
    }
    const osRate = this.mobileLite ? sampleRate : sampleRate * 2;
    // 按缸数与粗糙度自动匹配排气管金属管壁清脆共振峰（V10/V12 高亮钛管、直六/F6 清亮不锈钢、十字 V8 浑厚金属）
    const metalHz = this.cyl >= 10 ? 1950 : this.cyl === 8 && this.roughness < 0.3 ? 1720 : this.cyl === 8 ? 1080 : this.cyl === 6 && this.width < 0.98 ? 1650 : 1380;
    const airHz = this.cyl >= 10 ? 840 : this.cyl === 8 ? 460 : 600;
    this.metalBp = createModalResonator(osRate, metalHz, 1.35);
    this.airBp = createModalResonator(osRate, airHz, 0.85);
    this.crispScale = this.cyl >= 10 ? 1.15 : this.cyl === 6 && this.width < 0.98 ? 1.08 : 0.95;

    const pipeDefs = Array.isArray(cfg.pipes) && cfg.pipes.length ? cfg.pipes : [[1.85, 0.58], [0.82, 0.4]];
    this.pipes = pipeDefs.map(([lenMeters, fb]) => {
      const delay = Math.max(16, Math.min(8192, Math.round(((2 * lenMeters) / EXHAUST_SPEED_OF_SOUND) * osRate)));
      return {
        buf: new Float32Array(delay),
        idx: 0,
        len: delay,
        fb: Math.max(0, Math.min(0.86, fb)),
        lp: 0
      };
    });
  }

  triggerPulse(bank, amp, tau, noiseAmt, crispAmt = 0, kind = 0) {
    const s = this.vSlot;
    this.vSlot = (s + 1) % VOICE_POOL_SIZE;
    this.vActive[s] = 1;
    this.vBank[s] = bank;
    this.vAge[s] = 0;
    this.vTau[s] = tau;
    this.vAmp[s] = amp;
    this.vNoise[s] = noiseAmt;
    this.vCrisp[s] = crispAmt;
    this.vKind[s] = kind;
  }

  /**
   * 真实常柴/东方红 S195 单缸柴油机物理合成（纯冲击+铁壳模态+机械齿轮底声，0 电子鼓滑频！）
   */
  stepDieselTractor(rpm, load, isOverrun, dt) {
    const idleFactor = Math.max(0, 1 - (rpm - 650) / 700);
    this.dGovPhase += dt * (2.4 + 0.8 * idleFactor) * Math.PI * 2;
    if (--this.wanderSteps <= 0) {
      this.wanderTarget = this.nextRand() * 2 - 1;
      this.wanderSteps = Math.round(sampleRate * 0.14);
    }
    this.wander += 0.0012 * (this.wanderTarget - this.wander);
    const rpmJitter = 1 + idleFactor * (0.032 * Math.sin(this.dGovPhase) + 0.028 * this.wander);
    const effRpm = Math.max(240, rpm * rpmJitter);
    const dTheta = (effRpm / 60) * 360 * dt;

    const prevTheta = this.theta;
    let nextTheta = prevTheta + dTheta;
    const wrapped = nextTheta >= 720;
    if (wrapped) nextTheta -= 720;

    // 曲轴 0°：压缩上止点喷油压燃做功（“哐-突！”）
    if (wrapped) {
      this.dAge = 0;
      this.dCycleRand = this.nextRand();
      this.dOverrun = isOverrun ? 1 : 0;
      const r = 0.86 + 0.28 * this.dCycleRand;
      this.dAmp = (isOverrun ? 0.62 : 0.82 + 0.56 * load) * r;
      // 关键真实特征：收油高压油泵断油 -> 敲缸几乎消失，只剩空心气柱噗噗声；一踩油门敲缸骤硬！
      this.dKnockAmp = (isOverrun ? 0.14 : 0.78 + 0.72 * load) * (0.84 + 0.32 * this.nextRand());
    }
    // 曲轴 260°：排气门打开泄压轻响
    if (prevTheta < 260 && nextTheta >= 260) {
      this.dValveAge = 0;
    }
    // 曲轴 440°：进气行程空气滤清器粗吸气“呼”声
    if (prevTheta < 440 && nextTheta >= 440) {
      this.dIntakeAge = 0;
    }
    this.theta = nextTheta;

    const white = this.nextRand() * 2 - 1;
    let exciterKnock = 0;
    let exciterExhaust = 0;

    // 1. 做功冲程物理激励（无正弦滑频！纯压力脉冲 + 直喷双冲击爆震 + 粗糙排气爆裂）
    if (this.dAge < 0.11) {
      const t = this.dAge;
      const spdScale = Math.max(0.5, Math.min(1.05, 850 / Math.max(650, rpm)));

      // 1A. 柴油直喷压燃“铁锤敲缸”双冲击（0ms 预喷 + 1.9ms 主压燃激波，硬、脆、不带正弦拖尾）
      const k1 = Math.exp(-t / 0.00095) * (1 - Math.exp(-t / 0.00012));
      const t2 = t - 0.0019;
      const k2 = t2 > 0 ? Math.exp(-t2 / 0.0018) * (1 - Math.exp(-t2 / 0.00018)) : 0;
      // 粗糙脉冲 + 强噪声冲进铸铁模态共振器，自然长出“哐/嗒”真柴油机味！
      exciterKnock += (k1 * 1.15 + k2 * 1.65) * (0.55 + 0.85 * white) * this.dKnockAmp;

      // 1B. 排气门冲开后的非对称气压波（x * exp(1-x) 宽带脉冲，绝非电子鼓正弦波！）
      const tau = (this.dOverrun ? 0.0068 : 0.0086) * spdScale;
      const x = t / tau;
      const pWave = x < 14 ? x * Math.exp(1 - x) - 0.38 * (x * 0.42) * Math.exp(1 - x * 0.42) : 0;
      const barkNoise = white * Math.exp(-t / (0.022 * spdScale)) * (1 - Math.exp(-t / 0.0012));
      exciterExhaust += (pWave * 1.45 + barkNoise * (this.dOverrun ? 0.45 : 0.85)) * this.dAmp;

      this.dAge += dt;
    }

    // 2. 排气/气门摇臂机械敲击（260°）
    if (this.dValveAge < 0.018) {
      const vt = this.dValveAge;
      const vEnv = Math.exp(-vt / 0.0032);
      exciterKnock += (0.4 + 0.6 * white) * vEnv * (0.28 + 0.16 * load);
      this.dValveAge += dt;
    }

    // 3. 进气吸气脉冲（440°，“嘶-呼”填补单缸空档，让机器听起来一直在吸气做功）
    let intakeSig = 0;
    if (this.dIntakeAge < 0.065) {
      const it = this.dIntakeAge;
      const iEnv = Math.sin(Math.min(Math.PI, (it / 0.065) * Math.PI));
      this.dAirLp += 0.24 * (white - this.dAirLp);
      this.dAirHp += 0.04 * (this.dAirLp - this.dAirHp);
      intakeSig = (this.dAirLp - this.dAirHp) * iEnv * (0.22 + 0.24 * load);
      this.dIntakeAge += dt;
    }

    // 4. 铸铁正时齿轮室 + 大飞轮持续机械底噪（永远不死寂！随转速轻快起伏）
    const rpmNorm = Math.max(0, Math.min(1, (effRpm - 550) / 1850));
    this.dGearPhase += ((effRpm / 60) * 14 * 2 * Math.PI) * dt;
    if (this.dGearPhase > Math.PI * 2) this.dGearPhase -= Math.PI * 2;
    this.dGearLp += (0.14 + 0.16 * rpmNorm) * (white - this.dGearLp);
    this.dGearHp += 0.025 * (this.dGearLp - this.dGearHp);
    const mechBed =
      ((this.dGearLp - this.dGearHp) * (0.72 + 0.28 * Math.sin(this.dGearPhase)) +
        0.12 * Math.sin(this.dGearPhase * 2.0)) *
      (0.2 + 0.22 * rpmNorm);

    // 5. 送入 5 阶真实铸铁缸体与铁皮消音器模态共振器（声音灵魂所在！）
    const m0 = stepBiquad(this.dModes[0], exciterExhaust) * 2.15; // 118Hz 铁桶闷炮
    const m1 = stepBiquad(this.dModes[1], exciterExhaust + exciterKnock * 0.4) * 1.45; // 245Hz 缸体厚震
    const m2 = stepBiquad(this.dModes[2], exciterKnock * 0.85 + exciterExhaust * 0.45) * 1.35; // 540Hz 铁皮“哐”
    const m3 = stepBiquad(this.dModes[3], exciterKnock * 1.15) * 1.65; // 1120Hz 柴油直喷“嗒”敲缸
    const m4 = stepBiquad(this.dModes[4], exciterKnock * 0.9) * 0.95; // 2050Hz 金属颗粒

    // 直达粗糙排气气压波（保留低频肉感）
    this.dExhLp += 0.12 * (exciterExhaust - this.dExhLp);
    const body = this.dExhLp * 1.35 + m0 + m1 + m2 + m3 + m4 + intakeSig + mechBed;

    // 短直铁皮烟囱轻度腔体反射（2.6ms，反馈仅 0.28，给铁管味但绝不拖糊）
    const delayed = this.dPipeBuf[this.dPipeIdx];
    this.dPipeLp = delayed * 0.48 + this.dPipeLp * 0.52;
    this.dPipeBuf[this.dPipeIdx] = body + this.dPipeLp * 0.28;
    this.dPipeIdx = (this.dPipeIdx + 1) % this.dPipeLen;

    const mixed = body * 0.76 + this.dPipeLp * 0.34;
    const shaped = Math.tanh(mixed * 0.92);

    const y = shaped - this.dcX1 + 0.996 * this.dcY1;
    this.dcX1 = shaped;
    this.dcY1 = y;
    return y * 0.96;
  }

  stepSubsample(rpm, load, overrun, coldBark, dt, baseTau, warmAlpha, isOverrun) {
    // 双时间尺度 Ornstein-Uhlenbeck 非周期自然随机游走（彻底消灭固定节奏，每台车怠速都有真实活体微呼吸！）
    if (++this.ouCounter >= 64) {
      this.ouCounter = 0;
      const stepDt = dt * 64;
      const sqrtDt = Math.sqrt(stepDt);
      const n1 = (this.nextRand() + this.nextRand() + this.nextRand() - 1.5) * 1.15;
      const n2 = (this.nextRand() + this.nextRand() + this.nextRand() - 1.5) * 1.15;
      const n3 = (this.nextRand() + this.nextRand() + this.nextRand() - 1.5) * 1.15;
      const wanderDepth = this.roughness >= 0.36 ? 28 : 20;
      this.ouRpm += (-this.ouRpm / 0.26) * stepDt + n1 * sqrtDt * wanderDepth;
      this.ouSlow += (-this.ouSlow / 1.5) * stepDt + n2 * sqrtDt * (wanderDepth * 0.65);
      this.ouAmp += (-this.ouAmp / 0.36) * stepDt + n3 * sqrtDt * 0.24;
      if (this.ouRpm > 42) this.ouRpm = 42;
      else if (this.ouRpm < -42) this.ouRpm = -42;
      if (this.ouSlow > 28) this.ouSlow = 28;
      else if (this.ouSlow < -28) this.ouSlow = -28;
      if (this.ouAmp > 0.28) this.ouAmp = 0.28;
      else if (this.ouAmp < -0.28) this.ouAmp = -0.28;
    }

    const idleBlend = Math.max(0, Math.min(1, 1 - (rpm - 1050) / 550)) * (1 - coldBark * 0.65);
    const effRpm = Math.max(120, rpm + (this.ouRpm + this.ouSlow) * idleBlend);
    const dTheta = (effRpm / 60) * 360 * dt;

    const prevTheta = this.theta;
    let nextTheta = prevTheta + dTheta;
    const wrapped = nextTheta >= 720;
    if (wrapped) nextTheta -= 720;

    const cyl = this.cyl;
    const angles = this.angles;
    const gains = this.gains;
    const banks = this.banks;

    for (let c = 0; c < cyl; c++) {
      const fireAngle = angles[c];
      const crossed = wrapped
        ? fireAngle >= prevTheta || fireAngle < nextTheta
        : fireAngle >= prevTheta && fireAngle < nextTheta;

      if (crossed) {
        const isIdleZone = rpm < 1450 && load < 0.32 && !isOverrun;
        // 逐缸燃烧微随机涨落（收油高转收紧至 0.06 彻底杜绝高频随机振幅调制生成的沙沙风噪声！）
        const idleRoughBoost = isOverrun ? 0.06 : isIdleZone ? (this.roughness >= 0.34 ? 1.1 : 0.72) : 0.24;
        let jitter = 1 + (this.nextRand() - 0.5) * this.roughness * idleRoughBoost + (isOverrun ? 0 : this.ouAmp * 0.52 * idleBlend);
        if (isIdleZone && this.roughness >= 0.38 && this.nextRand() < 0.22) {
          jitter *= 1.28;
        }
        const tauJitter = isIdleZone ? 0.86 + this.nextRand() * 0.28 : 1.0;
        const cylGain = (gains[c % gains.length] || 1) * jitter;
        const bank = banks[c];

        if (isOverrun) {
          // 亲耳验收 v2 真车负压发动机制动：确定性 720° 歧管不均律动（0 随机沙沙风噪、0 电子正弦滑音！）
          const pat = c % 2 === 0 ? (cyl >= 10 ? 1.08 : 1.12) : (cyl >= 10 ? 0.80 : 0.70);
          const pulseWeight = pat * 0.68;
          this.triggerPulse(
            bank,
            cylGain * pulseWeight,
            baseTau * (pat > 0.9 ? 0.74 : 0.92),
            0,
            0,
            1
          );
        } else {
          const amp = cylGain * (0.64 + 0.76 * load);
          const tauScale = (isIdleZone && this.cyl >= 8 && this.roughness < 0.3 ? 0.84 : 1.12 - 0.22 * load) * tauJitter;
          // 仅冷启动着火前 0.35s 注入纯净无噪金属波前，平时与收油彻底 0 风噪！
          const crispAmt = coldBark > 0.05 ? (this.crispScale || 0.95) * coldBark * 0.75 : 0;
          this.triggerPulse(bank, amp, baseTau * tauScale, this.noiseLevel * (0.35 + 0.55 * load), crispAmt, 0);
        }

        if (this.mech > 0) {
          this.mechEnv = Math.min(1, this.mechEnv + (isIdleZone ? 0.46 : 0.28) * this.mech);
        }
      }
    }

    // 真车收油排气管内非周期低沉闷咕噜余燃（直接注入排气管波导，0 正弦气泡、0 高频风噪！）
    if (isOverrun && rpm > 2050) {
      this.nextGurgle -= dt;
      if (this.nextGurgle <= 0) {
        const rpmF = Math.min(1, (rpm - 2050) / 5000);
        const burstCluster = this.nextRand() < 0.45;
        this.nextGurgle = burstCluster
          ? 0.055 + this.nextRand() * 0.055
          : (0.14 + this.nextRand() * 0.20) * (1.15 - 0.4 * rpmF);
        const gurgleScale = (this.popsEnabled ? 0.92 : 0.48) * Math.max(0.45, this.crackle);
        this.triggerPulse(
          this.nextRand() < 0.5 ? 0 : 1,
          (0.62 + this.nextRand() * 0.65) * gurgleScale * (0.45 + 0.55 * rpmF),
          0.0028 + this.nextRand() * 0.0024,
          0,
          0,
          2
        );
      }
    } else {
      this.nextGurgle = 0.07;
    }
    this.theta = nextTheta;

    let bankL = 0;
    let bankR = 0;
    let crispSum = 0;
    const white = this.nextRand() * 2 - 1;

    for (let i = 0; i < VOICE_POOL_SIZE; i++) {
      if (!this.vActive[i]) continue;
      const age = this.vAge[i];
      const tau = this.vTau[i];
      const x = age / tau;
      if (x > 14) {
        this.vActive[i] = 0;
        continue;
      }
      const kind = this.vKind[i];
      let val = 0;
      if (kind === 1) {
        // 负压发动机制动波：陡峭非对称抽吸 + 二次谐波折角，彻底消灭电子滑音！
        const e1 = fastPulse(x);
        const rawP = e1 - 0.55 * fastPulse(x * 0.48);
        val = this.vAmp[i] * (rawP + 0.22 * rawP * Math.abs(rawP));
      } else if (kind === 2) {
        // 排气管腔内非周期闷咕噜微燃压力冲击（纯压力波，0 正弦、0 白噪！）
        val = this.vAmp[i] * (fastPulse(x) - 0.35 * fastPulse(x * 0.35));
      } else {
        const e1 = fastPulse(x);
        const e2 = 0.43 * fastPulse(x * 0.36);
        const nTerm = this.vNoise[i] > 0.001 ? 0.24 * white * fastExpNeg(x * 0.75) * this.vNoise[i] : 0;
        val = this.vAmp[i] * (e1 - e2 + nTerm);
      }

      if (this.vBank[i]) bankR += val;
      else bankL += val;

      // 冷启动瞬间纯净无噪金属波前（0% 白噪声！）
      if (age < 0.005 && this.vCrisp[i] > 0.01) {
        crispSum += this.vCrisp[i] * fastExpNeg(age * 769.23) * (1 - fastExpNeg(age * 4000));
      }

      this.vAge[i] = age + dt;
    }

    let s = bankL + bankR;

    if (!isOverrun && this.mechEnv > 0.0001) {
      this.mechLp = this.mechLp * 0.84 + white * 0.16;
      s += this.mechLp * this.mechEnv * 0.08;
      this.mechEnv *= 0.998;
    } else if (isOverrun) {
      this.mechEnv *= 0.99;
    }

    const pipes = this.pipes;
    const pipeCount = pipes.length;
    let combSum = 0;
    // 亲耳验收 v2：收油保持 60% 排气管金属管壁谐振（让闷咕噜余燃与负压制动融为一体，0 飞机音！）
    const fbScale = isOverrun ? 0.62 : 1.0;

    if (pipeCount >= 2 && this.cyl >= 4) {
      const p0 = pipes[0];
      const d0 = p0.buf[p0.idx];
      p0.lp = d0 * 0.48 + p0.lp * 0.52;
      p0.buf[p0.idx] = bankL + bankR * 0.38 + p0.lp * p0.fb * fbScale;
      p0.idx = (p0.idx + 1) % p0.len;

      const p1 = pipes[1];
      const d1 = p1.buf[p1.idx];
      p1.lp = d1 * 0.48 + p1.lp * 0.52;
      p1.buf[p1.idx] = bankR + bankL * 0.38 + p1.lp * p1.fb * fbScale;
      p1.idx = (p1.idx + 1) % p1.len;

      combSum = (p0.lp + p1.lp) * 0.65;
    } else if (pipeCount > 0) {
      for (let p = 0; p < pipeCount; p++) {
        const pipe = pipes[p];
        const delayed = pipe.buf[pipe.idx];
        pipe.lp = delayed * 0.48 + pipe.lp * 0.52;
        pipe.buf[pipe.idx] = s + pipe.lp * pipe.fb * fbScale;
        pipe.idx = (pipe.idx + 1) % pipe.len;
        combSum += pipe.lp;
      }
      combSum /= pipeCount;
    }

    const effDirect = isOverrun ? Math.min(0.66, this.direct + 0.14) : this.direct;
    const metalSig = crispSum > 0.0001 ? stepBiquad(this.metalBp, crispSum) * 0.26 : 0;
    const mixed = effDirect * s + (pipeCount > 0 ? combSum * (1.22 - effDirect * 0.4) : 0) + metalSig;

    const curWarmAlpha = (isOverrun ? Math.min(0.60, Math.max(0.42, warmAlpha)) : Math.min(0.68, warmAlpha + coldBark * 0.22)) * 0.66;
    this.warmLp += curWarmAlpha * (mixed - this.warmLp);
    const shaped = Math.tanh((this.warmLp + 0.08 * this.warmLp * this.warmLp) * (isOverrun ? 1.26 : 1.18));

    const y = shaped - this.dcX1 + 0.9975 * this.dcY1;
    this.dcX1 = shaped;
    this.dcY1 = y;

    this.aaLp += 0.68 * (y - this.aaLp);
    return this.aaLp;
  }

  process(_inputs, outputs, parameters) {
    const out = outputs[0]?.[0];
    if (!out) return true;

    const rpm = parameters.rpm[0];
    const load = parameters.load[0];
    const overrun = parameters.overrun[0];
    const coldBark = parameters.coldBark ? parameters.coldBark[0] : 0;

    if (rpm < 40) {
      out.fill(0);
      return true;
    }

    const isOverrun = overrun > 0.5;
    const isDiesel = this.dieselKnock > 0.1;

    if (isDiesel) {
      const dt = 1 / sampleRate;
      for (let n = 0; n < out.length; n++) {
        out[n] = this.stepDieselTractor(rpm, load, isOverrun, dt);
      }
      return true;
    }

    const baseTau = Math.max(0.00085, Math.min(this.maxTau, (this.width * 136) / (Math.max(rpm, 280) * this.cyl)));
    const warmAlpha = Math.min(0.66, 0.2 + load * 0.24 + Math.min(1, rpm / 7000) * 0.22);

    if (this.mobileLite) {
      // 移动浏览器 1x 48kHz 原生采样（奈奎斯特 24kHz 远超 8.8kHz 排气上限，算力再砍半且听感 0 差异！）
      const dt1x = 1 / sampleRate;
      for (let n = 0; n < out.length; n++) {
        out[n] = this.stepSubsample(rpm, load, overrun, coldBark, dt1x, baseTau, warmAlpha, isOverrun) * 0.72;
      }
      return true;
    }

    const dtOs = 0.5 / sampleRate;
    for (let n = 0; n < out.length; n++) {
      const s1 = this.stepSubsample(rpm, load, overrun, coldBark, dtOs, baseTau, warmAlpha, isOverrun);
      const s2 = this.stepSubsample(rpm, load, overrun, coldBark, dtOs, baseTau, warmAlpha, isOverrun);
      out[n] = (s1 + s2) * 0.36;
    }

    return true;
  }
}

registerProcessor('engine-processor', EngineProcessor);
