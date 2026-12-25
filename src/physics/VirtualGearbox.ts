import type { AudioSettings, CarPreset, DriveMode, DriveState, GearboxSnapshot, TelemetrySample } from '../types/engine';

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

  private limiterPhase = 0;
  private driveArmedTimer = 0;
  private coastTimer = 0;
  private steadyCruiseTimer = 0;
  private wasOverrunState = false;
  private liftOffArmed = false;
  private driveState: DriveState = 'idle';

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
    this.pendingPops = [];
    this.driveArmedTimer = 0;
    this.coastTimer = 0;
    this.steadyCruiseTimer = 0;
    this.wasOverrunState = false;
    this.liftOffArmed = false;
    this.driveState = 'idle';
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
    const wheelRpm = (speedMs / WHEEL_CIRCUMFERENCE_M) * 60;
    const ratio = p.gearRatios[gearIdx] ?? 1;
    const firstGear = p.gearRatios[0] ?? 3.5;
    const targetFirstKmh = p.id === 'bmw-i3-iconic' ? 42 : 34;
    const wheelRpmAtTarget = (targetFirstKmh / 3.6 / WHEEL_CIRCUMFERENCE_M) * 60;
    const cityFirstFinal = Math.max(p.finalDrive, p.redlineRpm / Math.max(1, wheelRpmAtTarget * firstGear));
    const maxGear = Math.max(1, p.gearRatios.length - 1);
    const t = clamp(gearIdx / maxGear, 0, 1);
    const blendedFinal = cityFirstFinal * Math.pow(p.finalDrive / cityFirstFinal, Math.pow(t, 0.85));
    return wheelRpm * ratio * blendedFinal;
  }

  private computeShiftThresholds(): [number, number] {
    const red = this.preset.redlineRpm;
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
    const signalLost = Boolean(telemetry.signalLost);

    // 1. 回归 v1.4.2 纯净线性虚拟油门与收油/刹车判别（移除易造成油门发飘的峰值保持）
    let targetLoad = 0.03;
    let overrun = false;

    if (telemetry.throttleOverride !== undefined) {
      targetLoad = clamp(telemetry.throttleOverride, 0, 1);
      overrun = targetLoad < 0.06 && speedMs > 1.8 && this.rpm > p.idleRpm * 1.22;
    } else if (signalLost) {
      targetLoad = 0.04;
      overrun = speedMs > 2.5;
    } else if (speedMs < 0.35 && accel < 0.2) {
      // 停车等红灯抗 GPS 微小漂移，锁定极低怠速负载；一旦刚轻踩起步 (accel >= 0.20) 立刻脱离怠速响应！
      targetLoad = 0.03;
    } else if (accel <= -0.32 || (this.wasOverrunState && accel < -0.15)) {
      // 迟滞防抖：进入滑行门槛 -0.32（抗巡航 GPS 微抖）；一旦处于滑行，直到 accel >= -0.15 才退出；
      // 滑行下限设为 0.60 m/s (2.16 km/h) 与怠速 (<2.2 km/h) 无缝衔接，彻底消除刹停前 0.2s 闪回 cruise 亮一下！
      targetLoad = 0;
      overrun = speedMs > 0.6;
    } else {
      const cornerMul = isCornering ? 0.8 : 1.0;
      // 按宝马 i3 (5.6s 破百高扭矩电车) 重新标定轻/中/重电门比例：
      // 轻油门 (1~3.5 码/秒, 0.3~1.0 m/s²) -> 18%~36%；
      // 中油门 (4~7.5 码/秒, 1.1~2.1 m/s²) -> 40%~68%；
      // 重油门/地板油 (8.5~18 码/秒, 2.3~3.6+ m/s²) -> 74%~100%
      targetLoad = clamp(
        (0.12 + 0.21 * Math.pow(Math.max(0, accel), 1.06) * (0.62 + 0.76 * settings.intensity)) * cornerMul,
        0.07,
        1
      );
    }
    this.wasOverrunState = overrun;

    const loadTau = targetLoad > this.load ? 0.045 : overrun ? 0.085 : 0.1;
    this.load += (targetLoad - this.load) * (1 - Math.exp(-dt / loadTau));

    // 全速域稳态定速计时（覆盖市区 40 km/h 到高速 120 km/h，只要右脚稳住不再加速就开始计时）
    const isSteadyCruiseNow =
      speedKmh >= 18 && !overrun && !signalLost && Math.abs(accel) < 0.38 && this.load < 0.28;
    if (isSteadyCruiseNow) {
      this.steadyCruiseTimer = Math.min(10, this.steadyCruiseTimer + dt);
    } else {
      this.steadyCruiseTimer = 0;
    }

    // 显式驾驶状态机分类
    const isHeavyBrake = overrun && accel < -2.1 && speedKmh > 10;
    if (signalLost) {
      this.driveState = 'signal_lost';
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
        driveState: this.driveState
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

    const [downRpm, upRpm] = this.computeShiftThresholds();
    const rawGearRpm = this.wheelRpmToEngineRpm(speedMs, this.gear);

    const maxGear = p.gearRatios.length - 1;
    const isSmoothEv = p.id === 'bmw-i3-iconic';
    if (speedMs < 2.2 && this.gear > 0) {
      // 极低速滑停（<8 km/h）直接干脆归回 1 档，不拖高档
      this.gear = 0;
    } else if (this.shiftCooldown <= 0 && speedMs > 1.5) {
      // 1) 舒适/节能模式松油滑行（非重刹）>0.42s 时自动顺滑进高巡航档卸转（受真实车速档位护栏约束）
      const nextGearIdx = this.gear + 1;
      const minCruiseKmhForNext = CRUISE_MIN_SPEED_KMH[nextGearIdx] ?? 125;
      const nextUpRpm =
        this.gear < maxGear ? this.wheelRpmToEngineRpm(speedMs, nextGearIdx) : 0;

      const wantCoastUpshift =
        !isSmoothEv &&
        overrun &&
        (this.mode === 'comfort' || this.mode === 'eco') &&
        this.coastTimer > 0.42 &&
        accel > -2.2 &&
        this.gear < maxGear &&
        speedKmh >= minCruiseKmhForNext &&
        nextUpRpm >= p.idleRpm * 1.65;

      // 2) 全速域智能定速巡航升档（受真实宝马 ZF 8AT 车速档位护栏约束：20 码最多 2 档、35 码最多 3 档、45 码最多 4 档、110+ 进 8 档）：
      //    稳速 > 1.3s 自动无顿挫升入合理巡航档，同时主动排气阀门全速域柔和关阀安静不直叫
      const cruiseTargetRpm =
        this.mode === 'eco'
          ? p.idleRpm * 2.1
          : this.mode === 'comfort'
            ? p.idleRpm * 2.25
            : p.idleRpm * 2.45;
      const wantSteadyCruiseUpshift =
        !isSmoothEv &&
        this.mode !== 'track' &&
        this.steadyCruiseTimer > 1.3 &&
        this.gear < maxGear &&
        speedKmh >= minCruiseKmhForNext &&
        rawGearRpm > cruiseTargetRpm &&
        nextUpRpm >= p.idleRpm * 1.9;

      const canUpshift = this.gear < maxGear && (this.holdUpTimer <= 0 || rawGearRpm > p.redlineRpm * 0.93);
      if (wantCoastUpshift || wantSteadyCruiseUpshift) {
        this.gear++;
        this.shifting = 'up';
        this.cutTimer = 0; // 滑行/定速进高档无断油顿挫，丝滑卸转
        this.shiftCooldown = wantSteadyCruiseUpshift ? 0.65 : 0.5;
        this.holdDownTimer = 0.85;
      } else if (canUpshift && rawGearRpm >= upRpm && !overrun) {
        this.gear++;
        this.shifting = isSmoothEv ? 'none' : 'up';
        this.cutTimer = isSmoothEv ? 0 : Math.max(0.07, p.shiftTime);
        this.shiftCooldown = 0.55;
        this.holdDownTimer = 0.85; // 升档后锁定 0.85s 禁止立即降档，彻底杜绝急加急减乱跳档

        // 按声音性格分档触发真实升档机械冲击声（Shift Thump，非炸街放炮）：
        // - 涡轮性能 / 美式肌肉 / GTI 运动/赛道深油门升档触发紧致“咚-噗！”
        // - 自吸高转超跑高转升档轻脆冲击；原厂纯净车极度克制；纯电 i3 绝对 0 冲击
        if (!isSmoothEv && onShiftThump && this.load > 0.52 && (this.mode === 'sport' || this.mode === 'track')) {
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

        if (!isSmoothEv && this.mode !== 'eco' && this.load > 0.45 && p.sound.pops > 0.25) {
          const popMul = this.mode === 'comfort' ? 0.5 : this.mode === 'track' ? 1.05 : 0.85;
          this.schedulePopBurst(1, (0.72 + this.load * 0.25) * popMul);
        }
      } else if (this.gear > 0) {
        const nextLowRpm = this.wheelRpmToEngineRpm(speedMs, this.gear - 1);
        // 严禁在 > 15 km/h 滑行时从 2 档强行砸进 1 档飙 6000+ 转（实车日志 110.8s 实锤 Bug 修复！）
        const blockFirstGearDrop = this.gear === 1 && speedKmh > 15 && rawGearRpm > p.idleRpm * 1.5;

        // 理性化滑行/刹车降档门槛：轻滑行不乱砸低档，只有真正踩刹车（accel <= -1.5）才积极连降
        const isBrakeDown = overrun && accel <= -1.5;
        const coastDownLimit =
          this.mode === 'track'
            ? p.redlineRpm * (isBrakeDown ? 0.48 : 0.36)
            : this.mode === 'sport'
              ? p.redlineRpm * (isBrakeDown ? 0.36 : 0.28)
              : isBrakeDown
                ? p.redlineRpm * 0.3
                : p.idleRpm * 1.55;

        // 核心公理（彻底根治日志 73s~81s 的 6↔7 档每秒轰 52% 油门死循环！）：
        // 只要处于稳态巡航（非加速、非刹车），降档门槛锁定为防拖档线 1.48×怠速，绝不用运动模式高降档线把巡航高档一巴掌拍下来！
        const isCruisingLowLoad = !overrun && Math.abs(accel) < 0.45 && this.load < 0.32;
        const activeDownRpm = isCruisingLowLoad ? p.idleRpm * 1.48 : downRpm;
        const maxNextLowRpm = isBrakeDown ? p.redlineRpm * 0.76 : p.redlineRpm * 0.65;

        const shouldDownshift =
          !blockFirstGearDrop &&
          ((overrun && rawGearRpm < coastDownLimit) || (!overrun && rawGearRpm < activeDownRpm));
        const canDownshift = this.holdDownTimer <= 0 || rawGearRpm < p.idleRpm * 1.38;
        if (canDownshift && shouldDownshift && nextLowRpm < maxNextLowRpm) {
          this.gear--;
          this.shifting = isSmoothEv ? 'none' : 'down';
          // 只有在真减速刹车或明显踩油门需要降档时才给柔和补油；定速防拖档降档严禁轰 52% 油门！
          const allowBlip =
            !isSmoothEv &&
            this.mode !== 'eco' &&
            !isCruisingLowLoad &&
            ((overrun && accel <= -1.0) || (!overrun && this.load > 0.36));
          this.blipTimer = allowBlip ? 0.11 : 0;
          this.holdUpTimer = 1.25;
          this.shiftCooldown = isHeavyBrake ? 0.45 : 0.58;
          if (allowBlip && p.sound.pops > 0.4 && (this.mode === 'sport' || this.mode === 'track')) {
            this.pendingPops.push({
              delay: 0.16,
              strength: this.mode === 'track' ? 0.78 : 0.62
            });
          }
        }
      }
    }

    // 4. 线性精准齿比 + 真实液力变矩器起步滑差模型：
    //    0 km/h 轻踩电门即刻拉起转速，且 0→18 km/h 随车速一路单调顺滑往上爬，彻底消除 1260 转卡平台 1.3 秒！
    const wheelRpm = this.wheelRpmToEngineRpm(speedMs, this.gear);
    let targetRpm = Math.max(p.idleRpm, wheelRpm);
    if (!isSmoothEv && !overrun && this.gear === 0 && speedMs < 5.0 && this.load > 0.08) {
      const slipFade = Math.pow(Math.max(0, 1 - speedMs / 5.0), 1.35);
      const launchRpm = p.idleRpm + wheelRpm * 0.72 + this.load * 1150 * slipFade;
      targetRpm = Math.max(targetRpm, launchRpm);
    }

    let effectiveLoad = this.load;
    let effectiveOverrun = overrun;

    if (this.cutTimer > 0) {
      effectiveLoad *= 0.08;
    }
    if (this.blipTimer > 0) {
      // 降档补油自然上挑转速（幅度适中 0.52 负载 + 560rpm），与沉稳反拖声顺滑衔接不突兀
      effectiveLoad = Math.max(effectiveLoad, 0.52);
      targetRpm = Math.min(p.redlineRpm * 0.93, Math.max(targetRpm * 1.11, targetRpm + 560));
      effectiveOverrun = false;
    }

    let revLimiter = false;
    if (targetRpm > p.redlineRpm * 1.015) {
      revLimiter = true;
      this.limiterPhase += dt;
      const onCut = Math.floor(this.limiterPhase / 0.07) % 2 === 0;
      targetRpm = onCut ? p.redlineRpm - 340 : p.redlineRpm;
      if (onCut) effectiveLoad *= 0.15;
    } else {
      this.limiterPhase = 0;
    }

    // 升档干脆落转 (0.030s)，降档干脆上冲补油 (0.025s)，滑行卸转柔顺 (0.085s)，平时丝滑跟脚 (0.048s)
    const rpmTau = isSmoothEv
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
      driveState: this.driveState
    };
  }
}
