import type { AudioSettings, CarPreset, DriveMode, GearboxSnapshot, TelemetrySample } from '../types/engine';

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
  private cutTimer = 0;
  private blipTimer = 0;
  private shifting: 'none' | 'up' | 'down' = 'none';

  private limiterPhase = 0;
  private driveArmedTimer = 0;
  private coastTimer = 0;
  private liftOffArmed = false;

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
    this.cutTimer = 0;
    this.blipTimer = 0;
    this.shifting = 'none';
    this.pendingPops = [];
    this.driveArmedTimer = 0;
    this.coastTimer = 0;
    this.liftOffArmed = false;
  }

  public notifyBov(): void {
    this.bovCounter++;
  }

  private wheelRpmToEngineRpm(speedMs: number, gearIdx: number): number {
    const wheelRpm = (speedMs / WHEEL_CIRCUMFERENCE_M) * 60;
    const ratio = this.preset.gearRatios[gearIdx] ?? 1;
    return wheelRpm * ratio * this.preset.finalDrive;
  }

  private computeShiftThresholds(): [number, number] {
    const red = this.preset.redlineRpm;
    if (this.mode === 'eco') {
      const upRatio = 0.34 + 0.34 * (this.upEffort * this.upEffort);
      const downRatio = 0.18 + 0.12 * this.downEffort;
      return [red * downRatio, red * upRatio];
    }
    if (this.mode === 'comfort') {
      const upRatio = 0.45 + 0.44 * (this.upEffort * this.upEffort);
      const downRatio = 0.22 + 0.2 * this.downEffort;
      return [red * downRatio, red * upRatio];
    }
    if (this.mode === 'track') {
      const upRatio = 0.8 + 0.16 * this.upEffort;
      const downRatio = 0.45 + 0.15 * this.downEffort;
      return [red * downRatio, red * upRatio];
    }
    const upRatio = 0.52 + 0.43 * Math.pow(this.push, 0.6);
    const downRatio = 0.26 + 0.34 * this.downEffort;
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
    onPop: (strength: number) => void
  ): GearboxSnapshot {
    const p = this.preset;
    const speedMs = Math.max(0, telemetry.speedMs * (1 + settings.speedCalib));
    const accel = telemetry.accelMs2;
    const speedKmh = speedMs * 3.6;

    // 1. 计算目标负载与收油状态
    let targetLoad = 0.04;
    let overrun = false;

    if (telemetry.throttleOverride !== undefined) {
      targetLoad = clamp(telemetry.throttleOverride, 0, 1);
      overrun = targetLoad < 0.06 && speedMs > 2.0 && this.rpm > p.idleRpm * 1.25;
    } else if (speedMs < 0.4 && Math.abs(accel) < 0.25) {
      targetLoad = 0.04;
    } else if (accel > -0.25) {
      targetLoad = clamp(0.18 + 0.32 * accel * (0.58 + 0.9 * settings.intensity), 0.08, 1);
    } else if (speedMs > 2.0) {
      targetLoad = 0;
      overrun = true;
    }

    const loadTau = targetLoad > this.load ? 0.045 : 0.13;
    this.load += (targetLoad - this.load) * (1 - Math.exp(-dt / loadTau));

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
        shiftRange: [p.idleRpm, p.redlineRpm]
      };
    }

    // 2. 燃油车驾驶意图平滑追踪
    const rawPush = clamp((this.load - 0.12) / 0.88, 0, 1);
    const pushTau = rawPush > this.push ? 0.3 : 1.5;
    this.push += (rawPush - this.push) * (1 - Math.exp(-dt / pushTau));
    this.upEffort = this.push;

    const downTau = rawPush > this.downEffort ? 1.2 : 0.2;
    this.downEffort += (rawPush - this.downEffort) * (1 - Math.exp(-dt / downTau));

    // 3. 换挡逻辑与冷却计时
    this.shiftCooldown = Math.max(0, this.shiftCooldown - dt);
    this.holdUpTimer = Math.max(0, this.holdUpTimer - dt);
    this.cutTimer = Math.max(0, this.cutTimer - dt);
    this.blipTimer = Math.max(0, this.blipTimer - dt);
    if (this.cutTimer <= 0 && this.blipTimer <= 0) {
      this.shifting = 'none';
    }

    const [downRpm, upRpm] = this.computeShiftThresholds();
    const rawGearRpm = this.wheelRpmToEngineRpm(speedMs, this.gear);

    const maxGear = p.gearRatios.length - 1;
    const isSmoothEv = p.id === 'bmw-i3-iconic';
    if (this.shiftCooldown <= 0 && speedMs > 1.5) {
      const canUpshift = this.gear < maxGear && (this.holdUpTimer <= 0 || rawGearRpm > p.redlineRpm * 0.95);
      if (canUpshift && rawGearRpm >= upRpm && !overrun) {
        this.gear++;
        this.shifting = isSmoothEv ? 'none' : 'up';
        // 纯电 i3 原厂声浪不做燃油断油切断，彻底消除 40-60km/h 切音杂音
        this.cutTimer = isSmoothEv ? 0 : p.shiftTime;
        this.shiftCooldown = Math.max(0.65, p.shiftTime * 4);
        if (!isSmoothEv && this.mode !== 'eco' && this.load > 0.45 && p.sound.pops > 0.25) {
          const popMul = this.mode === 'comfort' ? 0.5 : this.mode === 'track' ? 1.05 : 0.85;
          this.schedulePopBurst(1, (0.72 + this.load * 0.25) * popMul);
        }
      } else if (this.gear > 0) {
        const nextLowRpm = this.wheelRpmToEngineRpm(speedMs, this.gear - 1);
        const coastDownLimit =
          this.mode === 'track'
            ? p.redlineRpm * 0.45
            : this.mode === 'sport'
              ? p.redlineRpm * 0.38
              : this.mode === 'eco'
                ? p.redlineRpm * 0.22
                : p.redlineRpm * 0.28;
        const shouldDownshift =
          (overrun && rawGearRpm < coastDownLimit) || (!overrun && rawGearRpm < downRpm);
        if (shouldDownshift && nextLowRpm < p.redlineRpm * 0.92) {
          this.gear--;
          this.shifting = isSmoothEv ? 'none' : 'down';
          this.blipTimer = isSmoothEv || this.mode === 'eco' ? 0 : 0.14;
          this.holdUpTimer = 2.0;
          this.shiftCooldown = 0.65;
          // 降档放炮错峰延后到补油之后再响（避开补油瞬态峰值叠加破音）
          if (!isSmoothEv && p.sound.pops > 0.4 && (this.mode === 'sport' || this.mode === 'track')) {
            this.pendingPops.push({
              delay: 0.16,
              strength: this.mode === 'track' ? 0.82 : 0.68
            });
          }
        }
      }
    } else if (speedMs < 1.0 && this.gear > 0) {
      this.gear = 0;
    }

    // 4. 转速计算 + 离合滑磨 + 补油 + 断油 + 红线限转
    let targetRpm = Math.max(p.idleRpm, this.wheelRpmToEngineRpm(speedMs, this.gear));
    if (this.gear === 0 && speedMs < 4.5 && this.load > 0.15) {
      targetRpm = Math.max(targetRpm, p.idleRpm + this.load * 1350);
    }

    let effectiveLoad = this.load;
    let effectiveOverrun = overrun;

    if (this.cutTimer > 0) {
      effectiveLoad *= 0.12;
    }
    if (this.blipTimer > 0) {
      effectiveLoad = Math.max(effectiveLoad, 0.58);
      targetRpm *= 1.12;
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

    const rpmTau = isSmoothEv ? 0.14 : this.shifting === 'down' ? 0.085 : this.shifting === 'up' ? 0.065 : 0.055;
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
      shiftRange: [Math.round(downRpm), Math.round(upRpm)]
    };
  }
}
