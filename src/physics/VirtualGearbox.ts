import type { AudioSettings, CarPreset, DriveMode, DriveState, GearboxSnapshot, TelemetrySample } from '../types/engine';

const WHEEL_CIRCUMFERENCE_M = 2.14; // 宝马 i3 轮胎周长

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
  private liftOffArmed = false;
  private throttleHoldVal = 0;
  private throttleHoldTimer = 0;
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
    this.liftOffArmed = false;
    this.throttleHoldVal = 0;
    this.throttleHoldTimer = 0;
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

    // 1. 计算目标虚拟油门、短时峰值保持（Throttle Hold）与收油/刹车判别
    let targetLoad = 0.04;
    let overrun = false;

    if (telemetry.throttleOverride !== undefined) {
      targetLoad = clamp(telemetry.throttleOverride, 0, 1);
      overrun = targetLoad < 0.06 && speedMs > 1.8 && this.rpm > p.idleRpm * 1.22;
    } else if (signalLost) {
      targetLoad = 0.05;
      overrun = speedMs > 3.0;
    } else if (speedMs < 0.7 && accel < 0.45) {
      targetLoad = 0.03;
    } else if (accel > -0.18) {
      // 转弯中轻微收敛虚拟油门灵敏度，避免把侧向摆动误当急加速
      const cornerMul = isCornering ? 0.72 : 1.0;
      targetLoad = clamp((0.15 + 0.25 * accel * (0.58 + 0.85 * settings.intensity)) * cornerMul, 0.07, 1);
    } else if (speedMs > 1.8) {
      targetLoad = 0;
      overrun = true;
    }

    // 虚拟油门短时峰值保持（缩至 0.22s，一旦减速立刻打断，防止急加速接急减速拖尾打架）
    if (overrun || accel < -0.15 || signalLost) {
      this.throttleHoldTimer = 0;
      this.throttleHoldVal = 0;
    } else if (targetLoad >= 0.65 && accel > 0.6) {
      this.throttleHoldVal = Math.max(this.throttleHoldVal, targetLoad);
      this.throttleHoldTimer = 0.22;
    } else if (this.throttleHoldTimer > 0) {
      this.throttleHoldTimer = Math.max(0, this.throttleHoldTimer - dt);
      const held = this.throttleHoldVal * (0.75 + 0.25 * (this.throttleHoldTimer / 0.22));
      targetLoad = Math.max(targetLoad, held);
    }

    const loadTau = targetLoad > this.load ? 0.045 : overrun ? 0.095 : 0.11;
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
      // 1) 舒适/节能模式松油滑行（非重刹）>0.42s 时自动顺滑进高巡航档卸转，还原真宝马 8AT 泄气滑行
      const wantCoastUpshift =
        !isSmoothEv &&
        overrun &&
        (this.mode === 'comfort' || this.mode === 'eco') &&
        this.coastTimer > 0.42 &&
        accel > -2.2 &&
        this.gear < maxGear &&
        this.wheelRpmToEngineRpm(speedMs, this.gear + 1) >= p.idleRpm * 1.48;

      // 2) 全速域智能定速巡航升档（覆盖 40/60/80/90/110/120 km/h）：
      //    只要稳住车速 > 1.2s（非赛道），像真宝马 ZF 8AT 一样逐级无顿挫升入高巡航档，把转速自然压回 ~1700-2200 转绝不卡高转直叫
      const cruiseTargetRpm =
        this.mode === 'eco'
          ? p.idleRpm * 1.95
          : this.mode === 'comfort'
            ? p.idleRpm * 2.15
            : p.idleRpm * 2.35;
      const nextUpRpm =
        this.gear < maxGear ? this.wheelRpmToEngineRpm(speedMs, this.gear + 1) : 0;
      const wantSteadyCruiseUpshift =
        !isSmoothEv &&
        this.mode !== 'track' &&
        this.steadyCruiseTimer > 1.2 &&
        this.gear < maxGear &&
        rawGearRpm > cruiseTargetRpm &&
        nextUpRpm >= p.idleRpm * 1.45;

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
        // 贴合真车的减速/刹车降档门槛：明显重刹时更积极连续降档
        const brakeBias = isHeavyBrake ? 0.08 : overrun && accel < -1.4 ? 0.04 : 0;
        const isFreeCoastComfort =
          (this.mode === 'comfort' || this.mode === 'eco') && overrun && accel > -1.8;
        const coastDownLimit =
          this.mode === 'track'
            ? p.redlineRpm * (0.56 + brakeBias)
            : this.mode === 'sport'
              ? p.redlineRpm * (0.46 + brakeBias)
              : isFreeCoastComfort
                ? p.idleRpm * 1.55
                : this.mode === 'eco'
                  ? p.redlineRpm * 0.26
                  : p.redlineRpm * (0.35 + brakeBias * 0.6);
        // 仅在真正处于高档低转定速巡航（>=4档且转速低于 2.4 倍怠速）突然地板油超车时，才触发一次 Kickdown 降档；
        // 严格遵守 holdDownTimer 防抖锁，绝不在正常提速刚升档后反复降档补油乱轰！
        const wantKickdown =
          !isSmoothEv &&
          !overrun &&
          this.mode !== 'eco' &&
          this.gear >= 3 &&
          accel > 2.2 &&
          this.load > 0.72 &&
          rawGearRpm < p.idleRpm * 2.4 &&
          nextLowRpm < p.redlineRpm * 0.82;
        const shouldDownshift =
          (overrun && rawGearRpm < coastDownLimit) || (!overrun && rawGearRpm < downRpm) || wantKickdown;
        const canDownshift = this.holdDownTimer <= 0 || rawGearRpm < p.idleRpm * 1.45;
        if (canDownshift && shouldDownshift && nextLowRpm < p.redlineRpm * 0.92) {
          this.gear--;
          this.shifting = isSmoothEv ? 'none' : 'down';
          // 干脆利落的降档自动补油（补油幅度更自然衔接反拖声，不再突兀炸响）
          this.blipTimer = isSmoothEv || this.mode === 'eco' ? 0 : 0.13;
          this.holdUpTimer = 1.15;
          this.shiftCooldown = isHeavyBrake ? 0.42 : 0.52;
          if (!isSmoothEv && p.sound.pops > 0.4 && (this.mode === 'sport' || this.mode === 'track')) {
            this.pendingPops.push({
              delay: 0.16,
              strength: this.mode === 'track' ? 0.82 : 0.68
            });
          }
        }
      }
    }

    // 4. 动态转速模型：基础车速齿比转速 + 全档位弹性油门转速修正（同车速下大油门与轻巡航层次分明）
    let targetRpm = Math.max(p.idleRpm, this.wheelRpmToEngineRpm(speedMs, this.gear));
    if (!isSmoothEv && !overrun && this.load > 0.18) {
      if (this.gear === 0 && speedMs < 5.5) {
        // 起步阶段液力变矩器/离合弹性拉转，起步瞬间立刻有劲
        targetRpm = Math.max(targetRpm, p.idleRpm + this.load * 1350);
      } else {
        // 中低速深油门叠加弹性转速上浮，高速巡航自然收敛为 0
        const speedAtten = clamp(1 - speedKmh / 145, 0.1, 1);
        const throttleSlip = Math.max(0, this.load - 0.25) * 440 * speedAtten;
        targetRpm = Math.min(p.redlineRpm * 0.97, targetRpm + throttleSlip);
      }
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
