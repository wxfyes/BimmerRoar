import type { AudioSettings, CarPreset, DriveMode, DriveState, GearboxSnapshot, TelemetrySample } from '../types/engine';
import { ThrottleLearner, type ThrottleLearnProfile } from './ThrottleLearner';

const WHEEL_CIRCUMFERENCE_M = 2.14; // 宝马 i3 轮胎周长
// 真宝马 ZF 8AT 巡航/滑行升入各档位最低允许车速（km/h）：杜绝 19 码升 3 档、26 码升 4 档、34 码升 5 档
const CRUISE_MIN_SPEED_KMH = [0, 16, 28, 42, 56, 72, 90, 110];

function clamp(v: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, v));
}

export class VirtualGearbox {
  private preset: CarPreset;
  private mode: DriveMode = 'sport';

  private gear = 0;
  private rpm: number;
  private load = 0.06;
  private push = 0;
  private upEffort = 0;
  private downEffort = 0;

  private shiftCooldown = 0;
  private holdUpTimer = 0;
  private holdDownTimer = 0;
  private cutTimer = 0;
  private blipTimer = 0;
  private shifting: 'none' | 'up' | 'down' = 'none';
  // 换挡确认防抖计时器 + 反向换挡车速迟滞带 + 短收油保挡（吸收高精度变速箱控制律）
  private proposalDir: -1 | 0 | 1 = 0;
  private proposalTimer = 0;
  private lastShiftDir: -1 | 0 | 1 = 0;
  private lastShiftSpeedMs = 0;
  private releaseHoldTimer = 0;
  private heldUpRpm = 0;

  private limiterPhase = 0;
  private driveArmedTimer = 0;
  private coastTimer = 0;
  private steadyCruiseTimer = 0;
  private wasOverrunState = false;
  private overrunHoldTimer = 0; // COAST <-> DRIVE 最小驻留防抖（280ms），彻底根治 0.2s 连跳抽搐！
  private liftOffArmed = false;
  private driveState: DriveState = 'idle';
  private readonly throttleLearner = new ThrottleLearner();

  private pendingPops: { delay: number; strength: number }[] = [];
  private popCounter = 0;
  private bovCounter = 0;

  constructor(preset: CarPreset) {
    this.preset = preset;
    this.rpm = preset.idleRpm;
  }

  public setPreset(preset: CarPreset): void {
    this.preset = preset;
    this.gear = clamp(this.gear, 0, Math.max(0, preset.gearRatios.length - 1));
    this.rpm = Math.max(preset.idleRpm, Math.min(preset.redlineRpm, this.rpm));
  }

  public setMode(mode: DriveMode): void {
    this.mode = mode;
  }

  public reset(): void {
    this.gear = 0;
    this.rpm = this.preset.idleRpm;
    this.load = 0.05;
    this.push = 0;
    this.upEffort = 0;
    this.downEffort = 0;
    this.shiftCooldown = 0;
    this.holdUpTimer = 0;
    this.holdDownTimer = 0;
    this.cutTimer = 0;
    this.blipTimer = 0;
    this.shifting = 'none';
    this.proposalDir = 0;
    this.proposalTimer = 0;
    this.lastShiftDir = 0;
    this.lastShiftSpeedMs = 0;
    this.releaseHoldTimer = 0;
    this.heldUpRpm = 0;
    this.pendingPops = [];
    this.driveArmedTimer = 0;
    this.coastTimer = 0;
    this.steadyCruiseTimer = 0;
    this.wasOverrunState = false;
    this.overrunHoldTimer = 0;
    this.liftOffArmed = false;
    this.driveState = 'idle';
  }

  public getThrottleLearnProfile(): ThrottleLearnProfile {
    return this.throttleLearner.getProfile();
  }

  public resetThrottleLearn(): ThrottleLearnProfile {
    return this.throttleLearner.reset();
  }

  public recordZeroTo100(sec: number): void {
    this.throttleLearner.recordZeroTo100(sec);
  }

  public notifyBov(): void {
    this.bovCounter++;
  }

  /**
   * 渐进式城市+高速双适配齿比：
   * - 1~3 档采用城市密齿（1 档红线 34 km/h），保证市区 0-60 码干脆连换档；
   * - 4~8 档平滑展开回原厂高速宽齿，确保 100 km/h 巡航/滑行时高档转速自然落回真车 2300~2800 转，
   *   彻底消除高速松油门仍卡在 5000+ 转高音尖嚎的问题。
   */
  private wheelRpmToEngineRpm(speedMs: number, gearIdx: number): number {
    const p = this.preset;
    // 195 手扶拖拉机专属 3 档公路适配齿比（64 / 80 / 100 km/h 对应 1950 RPM 红线，杜绝 2 秒换完 3 档卡死红线！）
    if (p.id === 'tractor-195') {
      const topKmh = [64, 80, 100][clamp(gearIdx, 0, 2)] ?? 100;
      const speedKmh = speedMs * 3.6;
      return (speedKmh / topKmh) * p.redlineRpm;
    }
    const wheelRpm = (speedMs / WHEEL_CIRCUMFERENCE_M) * 60;
    const ratio = p.gearRatios[gearIdx] ?? 1;
    const firstGear = p.gearRatios[0] ?? 3.5;
    const targetFirstKmh = p.id === 'bmw-i3-iconic' ? 42 : 40;
    const wheelRpmAtTarget = (targetFirstKmh / 3.6 / WHEEL_CIRCUMFERENCE_M) * 60;
    const cityFirstFinal = Math.max(p.finalDrive, p.redlineRpm / Math.max(1, wheelRpmAtTarget * firstGear));
    const maxGear = Math.max(1, p.gearRatios.length - 1);
    const t = clamp(gearIdx / maxGear, 0, 1);
    const blendedFinal = cityFirstFinal * Math.pow(p.finalDrive / cityFirstFinal, Math.pow(t, 0.85));
    return wheelRpm * ratio * blendedFinal;
  }

  private computeShiftThresholds(): [number, number] {
    const red = this.preset.redlineRpm;
    if (this.preset.id === 'tractor-195') {
      // 195 柴油拖拉机专属清晰换挡窗口：给油到 1680~1890 转干脆升档，回落到 1020~1180 转降档
      const upRatio = 0.86 + 0.11 * this.upEffort;
      const downRatio = 0.52 + 0.08 * this.downEffort;
      return [red * downRatio, red * upRatio];
    }
    if (this.mode === 'eco') {
      const upRatio = 0.34 + 0.24 * this.upEffort;
      const downRatio = 0.2 + 0.08 * this.downEffort;
      return [red * downRatio, red * upRatio];
    }
    if (this.mode === 'comfort') {
      // 舒适模式：正常城市起步 20-24 / 35-40 / 50-58 km/h 顺畅升档
      const upRatio = 0.44 + 0.34 * this.upEffort;
      const downRatio = 0.26 + 0.14 * this.downEffort;
      return [red * downRatio, red * upRatio];
    }
    if (this.mode === 'track') {
      const upRatio = 0.76 + 0.18 * this.upEffort;
      const downRatio = 0.46 + 0.14 * this.downEffort;
      return [red * downRatio, red * upRatio];
    }
    // 运动模式：正常提速 27-33 / 44-53 / 62-75 km/h 凌厉升档
    const upRatio = 0.56 + 0.32 * Math.pow(this.push, 0.7);
    const downRatio = 0.34 + 0.18 * this.downEffort;
    return [red * downRatio, red * upRatio];
  }

  private schedulePopBurst(count: number, baseStrength: number): void {
    let offset = 0.02;
    for (let i = 0; i < count; i++) {
      const str = baseStrength * (0.72 + Math.random() * 0.42) * Math.pow(0.86, i);
      this.pendingPops.push({ delay: offset, strength: str });
      offset += 0.055 + Math.random() * 0.135;
    }
  }

  public step(
    telemetry: TelemetrySample,
    settings: AudioSettings,
    dt: number,
    onPop: (strength: number) => void,
    onShiftThump?: (strength: number) => void
  ): GearboxSnapshot {
    const p = this.preset;
    const speedMs = Math.max(0, telemetry.speedMs * (1 + settings.speedCalib));
    const accel = telemetry.accelMs2;
    const speedKmh = speedMs * 3.6;
    const isCornering = Boolean(telemetry.isCornering);
    const isReverse = Boolean(telemetry.isReverse);
    const signalLost = Boolean(telemetry.signalLost);

    // 1. 基于本车零百性能标定 + 静默自学习的“相对油门深浅”映射（低踩克制低沉、码表快攀咆哮爆发）
    const zeroTo100Sec = settings.carZeroTo100Sec ?? 5.6;
    const adaptiveLearn = settings.adaptiveThrottleLearn !== false;
    const maxAccelRef = this.throttleLearner.getEffectiveMaxAccel(speedKmh, zeroTo100Sec, adaptiveLearn);
    if (telemetry.throttleOverride === undefined && telemetry.source === 'gps' && !isReverse) {
      this.throttleLearner.observe(speedKmh, accel, dt, zeroTo100Sec, adaptiveLearn, isCornering, signalLost);
    }

    if (this.overrunHoldTimer > 0) {
      this.overrunHoldTimer = Math.max(0, this.overrunHoldTimer - dt);
    }

    let targetLoad = 0.03;
    let overrun = false;

    if (telemetry.throttleOverride !== undefined) {
      targetLoad = clamp(telemetry.throttleOverride, 0, 1);
      overrun = targetLoad < 0.06 && speedMs > 1.8 && this.rpm > p.idleRpm * 1.22;
    } else if (signalLost) {
      targetLoad = 0.04;
      overrun = speedMs > 2.5;
    } else if (isReverse) {
      // R 档倒车柔音保护：保持极克制的低转负荷，杜绝倒车瞎拉高转与倒车刹车误轰！
      targetLoad = clamp(0.05 + (speedKmh / 18) * 0.1, 0.05, 0.15);
      overrun = false;
    } else if (speedMs < 0.35 && accel < 0.2) {
      // 停车等红灯抗 GPS 微小漂移，锁定极低怠速负载；一旦刚轻踩起步 (accel >= 0.20) 立刻脱离怠速响应！
      targetLoad = 0.03;
      overrun = false;
    } else {
      const wantOverrun = (accel <= -0.34 || (this.wasOverrunState && accel < -0.16)) && speedMs > 0.6;
      const strongOverride =
        (wantOverrun && accel <= -1.15) || (!wantOverrun && accel >= 0.85);
      if (wantOverrun !== this.wasOverrunState) {
        if (this.overrunHoldTimer <= 0 || strongOverride) {
          overrun = wantOverrun;
          this.overrunHoldTimer = 0.28;
        } else {
          overrun = this.wasOverrunState;
        }
      } else {
        overrun = wantOverrun;
      }

      if (overrun) {
        targetLoad = 0;
      } else {
        const cornerMul = isCornering ? 0.82 : 1.0;
        // 相对油门深浅：将当前加速度除以本车在当前车速下的满油门能力 maxAccelRef
        // 宝马 i3 (5.6s) 起步 maxRef≈5.85：缓踩 1.0 -> ~20%，半脚 2.6 -> ~48%，地板油 4.8+ -> 90~100%；
        // 80 码高速超车 maxRef≈3.3：深踩 2.4 -> ~78% 同样瞬间咆哮！
        const effortRatio = clamp(Math.max(0, accel) / maxAccelRef, 0, 1.15);
        const shapedEffort = Math.pow(effortRatio, 0.94) * (0.72 + 0.42 * settings.intensity);
        targetLoad = clamp((0.06 + 0.94 * shapedEffort) * cornerMul, 0.06, 1);
      }
    }
    this.wasOverrunState = overrun;

    const loadTau = targetLoad > this.load ? 0.045 : overrun ? 0.085 : 0.1;
    this.load += (targetLoad - this.load) * (1 - Math.exp(-dt / loadTau));

    // 全速域稳态定速计时（覆盖 6 km/h 堵车蠕行到高速 120 km/h，只要右脚稳住不再加速就开始计时）
    const isSteadyCruiseNow =
      speedKmh >= 6 && !overrun && !signalLost && Math.abs(accel) < 0.35 && this.load < 0.26;
    if (isSteadyCruiseNow) {
      this.steadyCruiseTimer = Math.min(10, this.steadyCruiseTimer + dt);
    } else {
      this.steadyCruiseTimer = 0;
    }

    // 显式驾驶状态机分类
    const isHeavyBrake = overrun && accel < -2.1 && speedKmh > 10;
    if (signalLost) {
      this.driveState = 'signal_lost';
    } else if (isReverse) {
      this.driveState = 'reverse';
      this.gear = 0;
    } else if (speedKmh < 2.2 && this.load < 0.16) {
      this.driveState = 'idle';
    } else if (isHeavyBrake) {
      this.driveState = 'brake';
    } else if (overrun) {
      this.driveState = 'coast';
    } else if (isCornering) {
      this.driveState = 'corner';
    } else if (speedKmh < 28 && this.load > 0.32) {
      this.driveState = 'launch';
    } else if (this.load > 0.34 || accel > 0.75) {
      this.driveState = 'accelerate';
    } else {
      this.driveState = 'cruise';
    }

    // 纯电科幻起飞 / 汉斯·季默模式（无换挡直驱电机万转连续拉升）
    if (p.kind === 'ev-jet') {
      const modeMult =
        this.mode === 'eco' ? 0.62 : this.mode === 'comfort' ? 0.85 : this.mode === 'sport' ? 1.05 : 1.25;
      const speedNorm = clamp(speedKmh / 155, 0, 1);
      const targetRpm = clamp(
        p.idleRpm + (p.redlineRpm - p.idleRpm) * clamp(speedNorm * 0.85 + this.load * 0.25 * modeMult, 0, 1),
        p.idleRpm,
        p.redlineRpm
      );
      this.rpm += (targetRpm - this.rpm) * (1 - Math.exp(-dt / 0.09));

      return {
        rpm: this.rpm,
        gear: 1,
        speedKmh,
        accelMs2: accel,
        load: this.load,
        overrun,
        shifting: 'none',
        revLimiter: false,
        popTrigger: this.popCounter,
        bovTrigger: this.bovCounter,
        shiftRange: [p.idleRpm, p.redlineRpm],
        driveState: this.driveState,
        maxAccelRef
      };
    }

    // 2. 燃油车驾驶意图平滑追踪
    const rawPush = clamp((this.load - 0.12) / 0.88, 0, 1);
    const pushTau = rawPush > this.push ? 0.3 : 1.5;
    this.push += (rawPush - this.push) * (1 - Math.exp(-dt / pushTau));
    this.upEffort = this.push;

    const downTau = rawPush > this.downEffort ? 1.2 : 0.2;
    this.downEffort += (rawPush - this.downEffort) * (1 - Math.exp(-dt / downTau));

    // 3. 换挡逻辑与防抖冷却计时（双向防乱跳：升档后 0.85s 内禁止立刻降档，降档后 1.15s 内禁止立刻升档）
    this.shiftCooldown = Math.max(0, this.shiftCooldown - dt);
    this.holdUpTimer = Math.max(0, this.holdUpTimer - dt);
    this.holdDownTimer = Math.max(0, this.holdDownTimer - dt);
    this.cutTimer = Math.max(0, this.cutTimer - dt);
    this.blipTimer = Math.max(0, this.blipTimer - dt);
    if (this.cutTimer <= 0 && this.blipTimer <= 0) {
      this.shifting = 'none';
    }

    const [downRpm, baseUpRpm] = this.computeShiftThresholds();
    // 短收油保挡（Release Hold）：运动/赛道持续加速后松脚，短时保持高升档线再缓落，攻弯前不乱升档！
    if (speedMs >= 2.2 && !overrun && this.load > 0.34 && accel > 0.45 && (this.mode === 'sport' || this.mode === 'track')) {
      this.heldUpRpm = Math.max(this.heldUpRpm, baseUpRpm);
      this.releaseHoldTimer = this.mode === 'track' ? 1.25 : 0.85;
    } else if (this.releaseHoldTimer > 0) {
      this.releaseHoldTimer = Math.max(0, this.releaseHoldTimer - dt);
    } else {
      this.heldUpRpm += (baseUpRpm - this.heldUpRpm) * (1 - Math.exp(-dt / 0.75));
    }
    const upRpm = Math.max(baseUpRpm, this.heldUpRpm);
    const rawGearRpm = this.wheelRpmToEngineRpm(speedMs, this.gear);

    const maxGear = p.gearRatios.length - 1;
    const isSmoothEv = p.id === 'bmw-i3-iconic';
    const isTractor = p.id === 'tractor-195';

    // 双向反向换挡车速迟滞带：刚升完档须车速回落 > max(1.2m/s, 6%车速) 或明确深踩/强刹才允许反降，根治拉锯跳档！
    const allowsReverseShift = (dir: -1 | 1): boolean => {
      if (this.lastShiftDir === 0 || dir * this.lastShiftDir >= 0 || this.steadyCruiseTimer >= 1.0) return true;
      const band = Math.max(1.2, this.lastShiftSpeedMs * 0.06);
      if (dir > 0) return speedMs > this.lastShiftSpeedMs + band || rawGearRpm >= p.redlineRpm * 0.94;
      return speedMs < this.lastShiftSpeedMs - band || this.load > 0.55 || accel <= -1.2;
    };

    const confirmShift = (dir: -1 | 1, immediate: boolean): boolean => {
      if (this.proposalDir !== dir) {
        this.proposalDir = dir;
        this.proposalTimer = 0;
      }
      this.proposalTimer += dt;
      const needSec = immediate ? 0 : this.mode === 'track' ? 0.055 : this.mode === 'sport' ? 0.075 : 0.11;
      if (this.proposalTimer >= needSec) {
        this.proposalDir = 0;
        this.proposalTimer = 0;
        return true;
      }
      return false;
    };

    if (speedMs < 2.2 && this.gear > 0) {
      // 极低速滑停（<8 km/h）直接干脆归回 1 档，不拖高档
      this.gear = 0;
      this.proposalDir = 0;
      this.proposalTimer = 0;
    } else if (this.shiftCooldown <= 0 && speedMs > 1.5) {
      // 1) 舒适/节能模式松油滑行（非重刹）>0.42s 时自动顺滑进高巡航档卸转（受真实车速档位护栏约束）
      const nextGearIdx = this.gear + 1;
      const minCruiseKmhForNext = isTractor ? [0, 14, 26][nextGearIdx] ?? 40 : CRUISE_MIN_SPEED_KMH[nextGearIdx] ?? 125;
      const nextUpRpm =
        this.gear < maxGear ? this.wheelRpmToEngineRpm(speedMs, nextGearIdx) : 0;

      const wantCoastUpshift =
        !isSmoothEv &&
        !isTractor &&
        overrun &&
        (this.mode === 'comfort' || this.mode === 'eco') &&
        this.coastTimer > 0.42 &&
        this.releaseHoldTimer <= 0 &&
        accel > -2.2 &&
        this.gear < maxGear &&
        speedKmh >= minCruiseKmhForNext &&
        nextUpRpm >= p.idleRpm * 1.65;

      // 2) 全速域智能定速巡航升档（受真实宝马 ZF 8AT 车速档位护栏约束）：
      const cruiseTargetRpm =
        this.mode === 'eco'
          ? p.idleRpm * 2.1
          : this.mode === 'comfort'
            ? p.idleRpm * 2.25
            : p.idleRpm * 2.45;
      const wantSteadyCruiseUpshift =
        !isSmoothEv &&
        !isTractor &&
        this.mode !== 'track' &&
        this.steadyCruiseTimer > 1.3 &&
        this.gear < maxGear &&
        speedKmh >= minCruiseKmhForNext &&
        rawGearRpm > cruiseTargetRpm &&
        nextUpRpm >= p.idleRpm * 1.9;

      const canUpshift = this.gear < maxGear && (this.holdUpTimer <= 0 || rawGearRpm > p.redlineRpm * 0.93);
      if ((wantCoastUpshift || wantSteadyCruiseUpshift) && allowsReverseShift(1)) {
        if (confirmShift(1, false)) {
          this.gear++;
          this.lastShiftDir = 1;
          this.lastShiftSpeedMs = speedMs;
          this.shifting = 'up';
          this.cutTimer = 0; // 滑行/定速进高档无断油顿挫，丝滑卸转
          this.shiftCooldown = wantSteadyCruiseUpshift ? 0.65 : 0.5;
          this.holdDownTimer = 0.85;
        }
      } else if (canUpshift && rawGearRpm >= upRpm && !overrun && allowsReverseShift(1)) {
        if (confirmShift(1, rawGearRpm >= p.redlineRpm * 0.95)) {
          this.gear++;
          this.lastShiftDir = 1;
          this.lastShiftSpeedMs = speedMs;
          this.shifting = isSmoothEv ? 'none' : 'up';
          this.cutTimer = isSmoothEv ? 0 : Math.max(0.07, p.shiftTime);
          this.shiftCooldown = 0.55;
          this.holdDownTimer = 0.85;

          // 按声音性格分档触发真实升档机械冲击声（195 拖拉机每次升档触发铁齿轮咔哒声！）
          if (isTractor && onShiftThump) {
            onShiftThump(0.62);
          } else if (!isSmoothEv && onShiftThump && this.load > 0.52 && (this.mode === 'sport' || this.mode === 'track')) {
            const modeMul = this.mode === 'track' ? 1.15 : 0.92;
            const classThump =
              p.soundClass === 'turbo-perf' || p.soundClass === 'muscle-sc'
                ? 0.56
                : p.soundClass === 'fx-special'
                  ? 0.62
                  : p.soundClass === 'na-highrev'
                    ? 0.4
                    : this.mode === 'track'
                      ? 0.2
                      : 0;
            if (classThump > 0) {
              onShiftThump(clamp(classThump * (0.65 + 0.35 * this.load) * modeMul, 0.12, 0.72));
            }
          }

          if (!isSmoothEv && !isTractor && this.mode !== 'eco' && this.load > 0.45 && p.sound.pops > 0.25) {
            const popMul = this.mode === 'comfort' ? 0.5 : this.mode === 'track' ? 1.05 : 0.85;
            this.schedulePopBurst(1, (0.72 + this.load * 0.25) * popMul);
          }
        }
      } else if (this.gear > 0) {
        const nextLowRpm = this.wheelRpmToEngineRpm(speedMs, this.gear - 1);
        // 滑行减速 2→1 档保护提高到 10.5 km/h 以下才退入 1 档，彻底消除 14 码提前降 1 档顶高转干嚎！
        const blockFirstGearDrop = !isTractor && this.gear === 1 && speedKmh > 10.5 && rawGearRpm > p.idleRpm * 1.4;

        const isBrakeDown = overrun && accel <= -1.5;
        const coastDownLimit =
          this.mode === 'track'
            ? p.redlineRpm * (isBrakeDown ? 0.48 : 0.36)
            : this.mode === 'sport'
              ? p.redlineRpm * (isBrakeDown ? 0.36 : 0.28)
              : isBrakeDown
                ? p.redlineRpm * 0.3
                : p.idleRpm * 1.55;

        const isCruisingLowLoad = !overrun && Math.abs(accel) < 0.45 && this.load < 0.32;
        const activeDownRpm = isCruisingLowLoad ? p.idleRpm * 1.48 : downRpm;
        const maxNextLowRpm = isBrakeDown ? p.redlineRpm * 0.76 : p.redlineRpm * 0.65;

        const shouldDownshift =
          !blockFirstGearDrop &&
          ((overrun && rawGearRpm < coastDownLimit) || (!overrun && rawGearRpm < activeDownRpm));
        const canDownshift = this.holdDownTimer <= 0 || rawGearRpm < p.idleRpm * 1.38;
        if (canDownshift && shouldDownshift && nextLowRpm < maxNextLowRpm && allowsReverseShift(-1)) {
          if (confirmShift(-1, isHeavyBrake || rawGearRpm < p.idleRpm * 1.25)) {
            this.gear--;
            this.lastShiftDir = -1;
            this.lastShiftSpeedMs = speedMs;
            this.shifting = isSmoothEv ? 'none' : 'down';
            const allowBlip =
              !isSmoothEv &&
              !isTractor &&
              this.gear >= 1 && // 仅降入 2 档及以上才做高转补油，2→1 降入 1 档保持柔顺，告别路口减速炸一声！
              this.mode !== 'eco' &&
              !isCruisingLowLoad &&
              ((overrun && accel <= -1.0) || (!overrun && this.load > 0.36));
            this.blipTimer = allowBlip ? 0.11 : 0;
            this.holdUpTimer = 1.25;
            this.shiftCooldown = isHeavyBrake ? 0.45 : 0.58;
            if (isTractor && onShiftThump) {
              onShiftThump(0.5);
            }
            if (allowBlip && p.sound.pops > 0.4 && (this.mode === 'sport' || this.mode === 'track')) {
              this.pendingPops.push({
                delay: 0.16,
                strength: this.mode === 'track' ? 0.78 : 0.62
              });
            }
          }
        } else {
          this.proposalDir = 0;
          this.proposalTimer = 0;
        }
      } else {
        this.proposalDir = 0;
        this.proposalTimer = 0;
      }
    } else {
      this.proposalDir = 0;
      this.proposalTimer = 0;
    }

    // 4. 线性精准齿比 + 真实液力变矩器起步滑差模型：
    //    195 拖拉机为干式离合器硬连接，禁用超跑 +1150 转液力滑差，改用柔和线性联动 + 离心调速器平稳限速！
    const wheelRpm = this.wheelRpmToEngineRpm(speedMs, this.gear);
    let targetRpm = Math.max(p.idleRpm, wheelRpm);
    if (isReverse) {
      // R 档挪车低转沉稳联动（怠速 ~ +480rpm），绝不瞎吼
      targetRpm = p.idleRpm + Math.min(480, speedKmh * 28 + this.load * 320);
    } else if (isTractor) {
      if (!overrun && this.gear === 0 && speedMs < 4.5 && this.load > 0.08) {
        const slipFade = Math.pow(Math.max(0, 1 - speedMs / 4.5), 1.2);
        targetRpm = Math.max(targetRpm, p.idleRpm + wheelRpm * 0.55 + this.load * 220 * slipFade);
      }
    } else if (!isSmoothEv && !overrun && this.gear === 0 && speedMs < 5.5 && this.load > 0.08) {
      const slipFade = Math.pow(Math.max(0, 1 - speedMs / 5.5), 1.5);
      const launchRpm = p.idleRpm + wheelRpm * 0.8 + this.load * 720 * slipFade;
      targetRpm = Math.max(targetRpm, launchRpm);
    }

    let effectiveLoad = this.load;
    let effectiveOverrun = overrun;

    if (this.cutTimer > 0) {
      effectiveLoad *= isTractor ? 0.2 : 0.08;
    }
    if (this.blipTimer > 0) {
      // 降档补油自然上挑转速（幅度适中 0.52 负载 + 560rpm），与沉稳反拖声顺滑衔接不突兀
      effectiveLoad = Math.max(effectiveLoad, 0.52);
      targetRpm = Math.min(p.redlineRpm * 0.93, Math.max(targetRpm * 1.11, targetRpm + 560));
      effectiveOverrun = false;
    }

    let revLimiter = false;
    if (isTractor) {
      // 柴油机靠机械离心调速器平稳限速在 1950 RPM，绝不触发汽油跑车机关枪断油抖动！
      targetRpm = Math.min(p.redlineRpm, targetRpm);
      this.limiterPhase = 0;
    } else if (targetRpm > p.redlineRpm * 1.015) {
      revLimiter = true;
      this.limiterPhase += dt;
      const onCut = Math.floor(this.limiterPhase / 0.07) % 2 === 0;
      targetRpm = onCut ? p.redlineRpm - 340 : p.redlineRpm;
      if (onCut) effectiveLoad *= 0.15;
    } else {
      this.limiterPhase = 0;
    }

    // 拖拉机铸铁大飞轮惯量大，转速升降更沉稳有力（0.16s）；跑车升档干脆落转
    const rpmTau = isTractor
      ? this.cutTimer > 0
        ? 0.09
        : 0.16
      : isSmoothEv
        ? 0.13
        : this.blipTimer > 0
          ? 0.025
          : this.cutTimer > 0
            ? 0.03
            : effectiveOverrun && this.shifting === 'up'
              ? 0.085
              : 0.048;
    this.rpm += (targetRpm - this.rpm) * (1 - Math.exp(-dt / rpmTau));

    // 5. 急收油回火上膛与连发触发
    if (!effectiveOverrun && this.load > 0.32 && this.rpm > p.idleRpm * 1.6) {
      this.driveArmedTimer += dt;
      if (this.driveArmedTimer > 1.0) {
        this.liftOffArmed = true;
      }
      this.coastTimer = 0;
    } else if (effectiveOverrun && this.rpm > p.idleRpm * 1.45) {
      this.coastTimer += dt;
      if (this.mode !== 'eco' && this.liftOffArmed && (accel <= -0.6 || this.coastTimer > 0.24)) {
        this.liftOffArmed = false;
        this.driveArmedTimer = 0;
        const modePopFactor = this.mode === 'comfort' ? 0.38 : this.mode === 'track' ? 1.45 : 1.0;
        const burstCount = Math.max(
          1,
          Math.round((2 + settings.intensity * 3.5) * p.sound.pops * modePopFactor)
        );
        this.schedulePopBurst(burstCount, (0.78 + settings.intensity * 0.35) * Math.min(1.25, modePopFactor + 0.15));
      }
    } else {
      this.driveArmedTimer = Math.max(0, this.driveArmedTimer - dt * 0.5);
    }

    // 6. 消费回火排程队列
    for (let i = this.pendingPops.length - 1; i >= 0; i--) {
      this.pendingPops[i].delay -= dt;
      if (this.pendingPops[i].delay <= 0) {
        const pop = this.pendingPops[i];
        this.pendingPops.splice(i, 1);
        this.popCounter++;
        onPop(pop.strength);
      }
    }

    return {
      rpm: this.rpm,
      gear: this.gear + 1,
      speedKmh,
      accelMs2: accel,
      load: effectiveLoad,
      overrun: effectiveOverrun,
      shifting: this.shifting,
      revLimiter,
      popTrigger: this.popCounter,
      bovTrigger: this.bovCounter,
      shiftRange: [Math.round(downRpm), Math.round(upRpm)],
      driveState: this.driveState,
      maxAccelRef
    };
  }
}
