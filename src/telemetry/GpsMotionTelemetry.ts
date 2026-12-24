import type { TelemetryProvider, TelemetrySample } from '../types/engine';

interface NativeLocationPayload {
  lat: number;
  lon: number;
  speed: number; // m/s, 负值表示无效
  accuracy: number;
  timestamp: number; // ms
}

interface NativeMotionPayload {
  horiz: number; // m/s², 经硬件重力垂直投影剥离颠簸后的水平线性加速度
  yaw: number; // rad/s, 绕重力垂直轴的真实转弯角速度
}

declare global {
  interface Window {
    __onNativeLocation?: (payload: NativeLocationPayload) => void;
    __onNativeMotion?: (payload: NativeMotionPayload) => void;
    __bimmerNativeTick?: (dt: number) => void;
  }
}

function haversineMeters(lat1: number, lon1: number, lat2: number, lon2: number): number {
  const R = 6371000;
  const toRad = (deg: number) => (deg * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLon = toRad(lon2 - lon1);
  const a =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) * Math.sin(dLon / 2);
  return 2 * R * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

/**
 * GPS 50Hz 外推平滑 + 异常跳点物理限幅 + 隧道风阻平滑衰减
 * + iOS 原生 CoreMotion 锁屏不断流惯导融合 + 陀螺仪转弯抑制
 */
export class GpsMotionTelemetry implements TelemetryProvider {
  public readonly type = 'gps' as const;

  private watchId: number | null = null;
  private motionEnabled = true;
  private motionBound = false;
  private usingNativeGps = false;
  private usingNativeMotion = false;

  private lastSpeed = 0;
  private rawGpsSpeed = 0;
  private smoothSpeed = 0;
  private accel = 0;
  private imuAccelBoost = 0;
  private yawRate = 0;

  private lastFixTimePerf = 0;
  private lastFixGpsTime = 0;
  private lastLat: number | null = null;
  private lastLon: number | null = null;
  private lastAccuracy: number | undefined;
  private moving = false;
  private gpsHz = 0;

  private status = '等待启动定位';

  public setMotionFusion(enabled: boolean): void {
    this.motionEnabled = enabled;
    if (!enabled) {
      this.imuAccelBoost = 0;
    }
  }

  private readonly handleMotion = (event: DeviceMotionEvent): void => {
    // 若 iOS 原生 CoreMotion 正在推流（支持锁屏不断流 + 硬件重力剥离），优先用原生
    if (!this.motionEnabled || this.usingNativeMotion) return;
    const acc = event.acceleration;
    if (!acc) return;
    const ax = acc.x ?? 0;
    const ay = acc.y ?? 0;
    const horizMag = Math.sqrt(ax * ax + ay * ay);
    const clean = horizMag > 0.3 ? Math.min(6.8, horizMag - 0.3) : 0;
    const alpha = clean > this.imuAccelBoost ? 0.4 : 0.16;
    this.imuAccelBoost = this.imuAccelBoost * (1 - alpha) + clean * alpha;

    const rot = event.rotationRate;
    if (rot) {
      const zRad = Math.abs(((rot.alpha ?? 0) * Math.PI) / 180);
      this.yawRate = this.yawRate * 0.7 + zRad * 0.3;
    }
  };

  public async requestMotionPermissionIfNeeded(): Promise<boolean> {
    if (typeof window === 'undefined' || !('DeviceMotionEvent' in window)) return false;
    const DME = DeviceMotionEvent as unknown as { requestPermission?: () => Promise<'granted' | 'denied'> };
    if (typeof DME.requestPermission === 'function') {
      try {
        const res = await DME.requestPermission();
        return res === 'granted';
      } catch {
        return false;
      }
    }
    return true;
  }

  public async start(): Promise<void> {
    this.status = '正在获取 GPS 信号…';
    this.lastFixTimePerf = 0;
    this.lastFixGpsTime = 0;
    this.lastLat = null;
    this.lastLon = null;
    this.usingNativeGps = false;
    this.usingNativeMotion = false;
    this.imuAccelBoost = 0;
    this.yawRate = 0;

    // 挂载 iOS 原生 CoreLocation 后台回调桥接（支持锁屏不中断）
    window.__onNativeLocation = (payload: NativeLocationPayload) => {
      this.usingNativeGps = true;
      this.ingestFix(
        payload.lat,
        payload.lon,
        payload.speed >= 0 ? payload.speed : null,
        payload.accuracy,
        payload.timestamp
      );
    };

    // 挂载 iOS 原生 CoreMotion 50Hz 重力投影去颠簸 + 陀螺仪转向桥接（锁屏照样生效！）
    window.__onNativeMotion = (payload: NativeMotionPayload) => {
      this.usingNativeMotion = true;
      if (!this.motionEnabled) {
        this.imuAccelBoost = 0;
        return;
      }
      const rawHoriz = Math.max(0, Number(payload.horiz) || 0);
      const rawYaw = Math.max(0, Number(payload.yaw) || 0);
      this.yawRate = this.yawRate * 0.65 + rawYaw * 0.35;

      // 扣除 0.32 m/s² 路面微抖死区；若正在明显转弯，压低侧向离心力干扰
      const cornerSuppress = this.yawRate > 0.25 ? Math.max(0.12, 1 - (this.yawRate - 0.25) * 1.4) : 1.0;
      const clean = rawHoriz > 0.32 ? Math.min(7.2, (rawHoriz - 0.32) * cornerSuppress) : 0;
      const alpha = clean > this.imuAccelBoost ? 0.42 : 0.18;
      this.imuAccelBoost = this.imuAccelBoost * (1 - alpha) + clean * alpha;
    };

    if (this.motionEnabled) {
      const granted = await this.requestMotionPermissionIfNeeded();
      if (granted && !this.motionBound) {
        window.addEventListener('devicemotion', this.handleMotion);
        this.motionBound = true;
      }
    }

    if ('geolocation' in navigator) {
      this.watchId = navigator.geolocation.watchPosition(
        (pos) => {
          if (this.usingNativeGps) return;
          const { latitude, longitude, speed, accuracy } = pos.coords;
          const validSpeed = typeof speed === 'number' && Number.isFinite(speed) && speed >= 0 ? speed : null;
          this.ingestFix(latitude, longitude, validSpeed, accuracy, pos.timestamp);
        },
        (err) => {
          if (this.usingNativeGps) return;
          if (err.code === err.PERMISSION_DENIED) {
            this.status = '定位权限被拒绝（请在系统设置中允许位置权限）';
          } else if (err.code === err.POSITION_UNAVAILABLE) {
            this.status = 'GPS 信号弱（请开出地库/隧道）';
          } else {
            this.status = '定位超时，正在重试…';
          }
        },
        {
          enableHighAccuracy: true,
          maximumAge: 0,
          timeout: 15000
        }
      );
    } else if (!this.usingNativeGps) {
      this.status = '当前浏览器不支持定位';
      throw new Error(this.status);
    }
  }

  public stop(): void {
    if (this.watchId !== null) {
      navigator.geolocation.clearWatch(this.watchId);
      this.watchId = null;
    }
    if (this.motionBound) {
      window.removeEventListener('devicemotion', this.handleMotion);
      this.motionBound = false;
    }
    window.__onNativeLocation = undefined;
    window.__onNativeMotion = undefined;
    this.usingNativeGps = false;
    this.usingNativeMotion = false;
    this.imuAccelBoost = 0;
    this.yawRate = 0;
    this.status = 'GPS 已停止';
  }

  private ingestFix(
    latitude: number,
    longitude: number,
    speed: number | null,
    accuracy: number,
    timestamp: number
  ): void {
    const nowPerf = performance.now();

    if (this.lastLat === latitude && this.lastLon === longitude && speed === this.lastSpeed && this.lastFixTimePerf > 0) {
      return;
    }

    let dt = this.lastFixTimePerf > 0 ? (nowPerf - this.lastFixTimePerf) / 1000 : 0;
    if (this.lastFixGpsTime > 0 && timestamp > this.lastFixGpsTime) {
      const gpsDt = (timestamp - this.lastFixGpsTime) / 1000;
      if (dt > 0 && gpsDt > 0 && gpsDt / dt < 4 && dt / gpsDt < 4) {
        dt = gpsDt;
      }
    }

    let measuredSpeed: number | null = speed;
    if (measuredSpeed === null && this.lastLat !== null && this.lastLon !== null && dt >= 0.3) {
      const dist = haversineMeters(this.lastLat, this.lastLon, latitude, longitude);
      const driftFloor = 0.5 * Math.min(accuracy || 20, 30);
      measuredSpeed = dist < driftFloor ? 0 : dist / dt;
    }
    if (measuredSpeed === null) measuredSpeed = 0;

    // 极差定位精度（如高架下/地库口 >45m 漂移）防野点保护
    if (accuracy > 45 && this.lastFixTimePerf > 0 && Math.abs(measuredSpeed - this.lastSpeed) > 6) {
      measuredSpeed = this.lastSpeed * 0.8 + measuredSpeed * 0.2;
    }

    // 物理加速度变化率限幅（宝马 i3 最大加速 ~7.8 m/s²，最大急刹 ~-10.5 m/s²），彻底过滤 GPS 单帧野点跳变
    if (dt >= 0.12 && dt < 4.0 && this.lastFixTimePerf > 0) {
      const maxJumpUp = Math.max(2.8, 7.8 * dt + 1.5);
      const maxJumpDown = Math.max(3.5, 10.5 * dt + 2.0);
      if (measuredSpeed > this.lastSpeed + maxJumpUp) {
        measuredSpeed = this.lastSpeed + maxJumpUp;
      } else if (measuredSpeed < this.lastSpeed - maxJumpDown) {
        measuredSpeed = Math.max(0, this.lastSpeed - maxJumpDown);
      }
    }

    if (this.moving) {
      if (measuredSpeed < 0.48) {
        measuredSpeed = 0;
        this.moving = false;
      }
    } else if (measuredSpeed < 0.8) {
      measuredSpeed = 0;
    } else {
      this.moving = true;
    }
    measuredSpeed = Math.min(90, measuredSpeed);

    if (dt >= 0.22 && this.lastFixTimePerf > 0) {
      const rawAccel = Math.max(-9.5, Math.min(8.0, (measuredSpeed - this.lastSpeed) / dt));
      const wNew = rawAccel < -0.5 ? 0.78 : 0.65;
      this.accel = this.accel * (1 - wNew) + rawAccel * wNew;
      this.gpsHz = this.gpsHz === 0 ? 1 / dt : this.gpsHz * 0.7 + (1 / dt) * 0.3;
    }

    this.lastSpeed = measuredSpeed;
    this.rawGpsSpeed = measuredSpeed;
    this.lastFixTimePerf = nowPerf;
    this.lastFixGpsTime = timestamp;
    this.lastLat = latitude;
    this.lastLon = longitude;
    this.lastAccuracy = accuracy;

    const tag = this.usingNativeGps ? '原生后台 GPS' : 'GPS 已锁定';
    const imuTag = this.motionEnabled
      ? this.usingNativeMotion
        ? ' · 原生陀螺仪惯导'
        : this.motionBound
          ? ' · 惯导'
          : ''
      : '';
    this.status = `${tag} · ±${Math.round(accuracy)}m${imuTag}`;
  }

  public sample(dt: number): TelemetrySample {
    const nowPerf = performance.now();
    const elapsed = this.lastFixTimePerf > 0 ? (nowPerf - this.lastFixTimePerf) / 1000 : 999;

    let stale = false;
    let signalLost = false;
    let effectiveAccel = this.accel;

    if (elapsed > 3.5 && this.lastFixTimePerf > 0) {
      // 隧道 / 地下车库 GPS 信号丢失：平滑按风阻自然滑行衰减，绝不卡死在 60 码干嚎 45 秒！
      stale = true;
      signalLost = true;
      effectiveAccel = -0.35;
      this.lastSpeed *= Math.exp(-dt / 8.5);
      if (this.lastSpeed < 0.6) {
        this.lastSpeed = 0;
        this.moving = false;
      }
      this.accel *= Math.exp(-dt / 1.2);
      if (elapsed > 6.0) {
        this.status = '隧道/地库弱信号 · 平滑滑行保持';
      }
    }

    const isCornering = this.yawRate > 0.28 && this.lastSpeed > 2.5;
    const hasMotion = this.motionEnabled && (this.usingNativeMotion || this.motionBound);

    // 关键防乱铁律：无符号水平加速度 (imuAccelBoost) 绝不能在中高速盲目叠成正加速（否则急加速接急刹车会把刹车 G 值误判成地板油！）
    // 1. 仅在低速起步阶段 (< 18 km/h / 5.0 m/s) 且非减速态，用惯导辅助 50ms 瞬时起步响应；
    // 2. 中高速 (>= 18 km/h) 仅在 GPS 已明确处于温和加速且非转弯时，做极克制辅助（上限 +1.2 m/s²），严禁制造反向飙升！
    if (!signalLost && hasMotion && this.imuAccelBoost > 0.22 && !isCornering) {
      if (this.lastSpeed < 5.0) {
        // 起步阶段（0~18 km/h）：静止需 > 1.35 m/s² 真起步才触发，动起来后丝滑补足 GPS 起步延迟
        if (effectiveAccel >= -0.15 && (this.lastSpeed >= 0.45 || this.imuAccelBoost > 1.35)) {
          effectiveAccel = Math.min(6.5, Math.max(effectiveAccel, 0) + this.imuAccelBoost * 0.55);
        }
      } else if (effectiveAccel > 0.35) {
        // 中高速且 GPS 已确认正在加速：轻度顺势增强，绝不在刹车瞬间把负 G 当成正加速！
        effectiveAccel = Math.min(7.0, effectiveAccel + Math.min(1.2, this.imuAccelBoost * 0.22));
      } else if (effectiveAccel < -0.6) {
        // 中高速且 GPS 已确认正在减速：顺势辅助刹车灵敏度
        effectiveAccel = Math.max(-9.0, effectiveAccel - Math.min(1.5, this.imuAccelBoost * 0.25));
      }
    }

    // 稳健预测窗口 0.20s（急加急减速不超调、不反向打架）
    const predWindow = Math.min(elapsed, signalLost ? 0 : 0.2);
    const predSpeed =
      this.lastSpeed < 0.45 && this.imuAccelBoost <= 1.35
        ? 0
        : Math.max(0, this.lastSpeed + effectiveAccel * predWindow);

    const speedTau = signalLost ? 0.22 : predSpeed > this.smoothSpeed ? 0.085 : 0.075;
    this.smoothSpeed += (predSpeed - this.smoothSpeed) * (1 - Math.exp(-dt / speedTau));

    return {
      speedMs: this.smoothSpeed,
      rawSpeedMs: this.rawGpsSpeed,
      accelMs2: effectiveAccel,
      imuHorizMs2: this.imuAccelBoost,
      accuracyMeters: this.lastAccuracy,
      stale,
      source: 'gps',
      gpsHz: this.gpsHz,
      yawRate: this.yawRate,
      isCornering,
      signalLost
    };
  }

  public getStatus(): string {
    return this.status;
  }
}
