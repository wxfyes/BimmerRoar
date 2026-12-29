/**
 * 本车动力标定与日常行车静默自学习模块：
 * 根据真车 0-100 km/h 加速能力与车速功率衰减规律，精确反推 0%~100% 相对油门深浅，
 * 让“轻踩低沉克制、大脚码表快攀咆哮”适配从 12s 代步车到 3s 性能电车的全部车型。
 */

const LEARN_STORAGE_KEY = 'bimmer-roar-throttle-learn-v1';

export interface ThrottleLearnProfile {
  /** 日常行车中持续观测到的归一化低速峰值加速度 (m/s²)，null 表示尚未学习 */
  learnedPeakMs2: number | null;
  /** 日常轻中油门中位数参考加速度 (m/s²) */
  learnedCruiseMs2: number | null;
  /** 已采集的有效加速样本段数 */
  sampleCount: number;
  /** 实测最快 0-100 km/h 成绩 (秒) */
  bestZeroTo100Sec: number | null;
  updatedAt: number;
}

const DEFAULT_LEARN_PROFILE: ThrottleLearnProfile = {
  learnedPeakMs2: null,
  learnedCruiseMs2: null,
  sampleCount: 0,
  bestZeroTo100Sec: null,
  updatedAt: 0
};

function clamp(v: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, v));
}

/**
 * 恒功率 + 空气阻力随车速衰减系数：
 * 0~25 km/h 保持 1.00 满扭矩；60 km/h 约 0.69；90 km/h 约 0.52；120 km/h 约 0.41
 */
export function speedAccelDecayFactor(speedKmh: number): number {
  const over = Math.max(0, speedKmh - 25);
  return 1 / (1 + Math.pow(over / 72, 1.35));
}

/** 由本车 0-100 km/h 秒数推算理论低速峰值加速度 (m/s²) */
export function nominalPeakAccelFromZeroTo100(zeroTo100Sec: number): number {
  const t = clamp(Number.isFinite(zeroTo100Sec) ? zeroTo100Sec : 5.6, 2.5, 14.0);
  // 0->100 km/h 平均加速度 = 27.78 / t；低速起步峰值约为均值的 1.18 倍
  return clamp((27.78 / t) * 1.18, 2.2, 11.5);
}

export class ThrottleLearner {
  private profile: ThrottleLearnProfile;
  private sustainTimer = 0;
  private sustainMaxNorm = 0;
  private sustainSumNorm = 0;
  private sustainFrames = 0;
  private dirty = false;
  private lastSavePerf = 0;

  constructor() {
    this.profile = this.load();
  }

  private load(): ThrottleLearnProfile {
    if (typeof window === 'undefined') return { ...DEFAULT_LEARN_PROFILE };
    try {
      const raw = localStorage.getItem(LEARN_STORAGE_KEY);
      if (!raw) return { ...DEFAULT_LEARN_PROFILE };
      const parsed = JSON.parse(raw) as Partial<ThrottleLearnProfile>;
      return {
        learnedPeakMs2:
          typeof parsed.learnedPeakMs2 === 'number' && Number.isFinite(parsed.learnedPeakMs2)
            ? clamp(parsed.learnedPeakMs2, 2.0, 11.5)
            : null,
        learnedCruiseMs2:
          typeof parsed.learnedCruiseMs2 === 'number' && Number.isFinite(parsed.learnedCruiseMs2)
            ? clamp(parsed.learnedCruiseMs2, 0.5, 5.0)
            : null,
        sampleCount: typeof parsed.sampleCount === 'number' ? Math.max(0, Math.round(parsed.sampleCount)) : 0,
        bestZeroTo100Sec:
          typeof parsed.bestZeroTo100Sec === 'number' && parsed.bestZeroTo100Sec >= 2.0 && parsed.bestZeroTo100Sec <= 25
            ? parsed.bestZeroTo100Sec
            : null,
        updatedAt: typeof parsed.updatedAt === 'number' ? parsed.updatedAt : 0
      };
    } catch {
      return { ...DEFAULT_LEARN_PROFILE };
    }
  }

  private saveIfNeeded(force = false): void {
    if (!this.dirty && !force) return;
    const now = typeof performance !== 'undefined' ? performance.now() : Date.now();
    if (!force && now - this.lastSavePerf < 4000) return;
    this.lastSavePerf = now;
    this.dirty = false;
    try {
      localStorage.setItem(LEARN_STORAGE_KEY, JSON.stringify(this.profile));
    } catch {
      // 忽略存储异常
    }
  }

  public getProfile(): ThrottleLearnProfile {
    return { ...this.profile };
  }

  public reset(): ThrottleLearnProfile {
    this.profile = { ...DEFAULT_LEARN_PROFILE };
    this.sustainTimer = 0;
    this.sustainMaxNorm = 0;
    this.sustainSumNorm = 0;
    this.sustainFrames = 0;
    this.dirty = true;
    this.saveIfNeeded(true);
    return this.getProfile();
  }

  /** 若用户跑出一次有效 0-100 km/h 实测成绩，自动记录为最快破百参考 */
  public recordZeroTo100(sec: number): void {
    if (!Number.isFinite(sec) || sec < 2.2 || sec > 22) return;
    if (this.profile.bestZeroTo100Sec === null || sec < this.profile.bestZeroTo100Sec) {
      this.profile.bestZeroTo100Sec = Number(sec.toFixed(2));
      this.profile.updatedAt = Date.now();
      this.dirty = true;
      this.saveIfNeeded(true);
    }
  }

  /**
   * 计算当前车速下本车的满油门参考加速度 (m/s²)：
   * 标称零百提供物理底盘，日常自学习在 [0.80×, 1.30×] 合理护栏内温和微调，永不学歪！
   */
  public getEffectiveMaxAccel(speedKmh: number, zeroTo100Sec: number, adaptiveEnabled: boolean): number {
    const nominalPeak = nominalPeakAccelFromZeroTo100(zeroTo100Sec);
    let basePeak = nominalPeak;

    if (adaptiveEnabled && this.profile.learnedPeakMs2 !== null && this.profile.sampleCount >= 3) {
      // 随着有效加速样本增多，自学习权重从 15% 平滑增至最多 45%，始终受标称物理护栏约束
      const trust = clamp((this.profile.sampleCount - 2) / 18, 0.15, 0.45);
      const guardedLearned = clamp(this.profile.learnedPeakMs2, nominalPeak * 0.8, nominalPeak * 1.3);
      basePeak = nominalPeak * (1 - trust) + guardedLearned * trust;
    }

    return Math.max(1.2, basePeak * speedAccelDecayFactor(speedKmh));
  }

  /**
   * 后台静默观测真实直线加速段（50Hz 调用，零开销）：
   * 连续 >= 0.6s 稳定加速且过滤 GPS 毛刺后，平滑更新本车实测峰值与轻中油门习惯。
   */
  public observe(
    speedKmh: number,
    accelMs2: number,
    dt: number,
    zeroTo100Sec: number,
    adaptiveEnabled: boolean,
    isCornering: boolean,
    signalLost: boolean
  ): void {
    if (!adaptiveEnabled || isCornering || signalLost || speedKmh < 6 || speedKmh > 125 || accelMs2 < 0.65) {
      if (this.sustainTimer >= 0.6 && this.sustainFrames >= 10) {
        const nominalPeak = nominalPeakAccelFromZeroTo100(zeroTo100Sec);
        const segPeak = this.sustainMaxNorm;
        const segAvg = this.sustainSumNorm / this.sustainFrames;

        // 仅采信物理合理区间（剔除 GPS 野点）
        if (segPeak >= 1.4 && segPeak <= nominalPeak * 1.55) {
          if (this.profile.learnedPeakMs2 === null) {
            this.profile.learnedPeakMs2 = Math.max(nominalPeak * 0.9, segPeak);
          } else if (segPeak > this.profile.learnedPeakMs2) {
            // 出现更激进的大脚加速：较快上修上限（30%）
            this.profile.learnedPeakMs2 = this.profile.learnedPeakMs2 * 0.7 + segPeak * 0.3;
          } else if (segPeak > this.profile.learnedPeakMs2 * 0.68) {
            // 常规中高脚加速：极缓跟踪（4%）避免日常温和驾驶把上限拉塌
            this.profile.learnedPeakMs2 = this.profile.learnedPeakMs2 * 0.96 + segPeak * 0.04;
          }

          if (this.profile.learnedCruiseMs2 === null) {
            this.profile.learnedCruiseMs2 = segAvg;
          } else {
            this.profile.learnedCruiseMs2 = this.profile.learnedCruiseMs2 * 0.88 + segAvg * 0.12;
          }

          this.profile.sampleCount += 1;
          this.profile.updatedAt = Date.now();
          this.dirty = true;
          this.saveIfNeeded(false);
        }
      }
      this.sustainTimer = 0;
      this.sustainMaxNorm = 0;
      this.sustainSumNorm = 0;
      this.sustainFrames = 0;
      return;
    }

    const norm = accelMs2 / Math.max(0.35, speedAccelDecayFactor(speedKmh));
    this.sustainTimer += dt;
    this.sustainMaxNorm = Math.max(this.sustainMaxNorm, norm);
    this.sustainSumNorm += norm;
    this.sustainFrames += 1;
  }
}
