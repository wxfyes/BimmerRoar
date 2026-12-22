import type { TelemetryProvider, TelemetrySample } from '../types/engine';

interface NativeLocationPayload {
  lat: number;
  lon: number;
  speed: number; // m/s, 负值表示无效
  accuracy: number;
  timestamp: number; // ms
}

declare global {
  interface Window {
    __onNativeLocation?: (payload: NativeLocationPayload) => void;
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
 * GPS 50Hz 外推平滑 + 手机加速度传感器融合 + iOS 原生后台 CoreLocation 桥接
 * 在 iPhone 锁屏/后台状态下由原生 CoreLocation 持续推送车速，彻底消除锁屏卡死单一声音问题。
 */
export class GpsMotionTelemetry implements TelemetryProvider {
  public readonly type = 'gps' as const;

  private watchId: number | null = null;
  private motionEnabled = true;
  private motionBound = false;
  private usingNativeGps = false;

  private lastSpeed = 0;
  private smoothSpeed = 0;
  private accel = 0;
  private imuAccelBoost = 0;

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
    if (!this.motionEnabled) return;
    const acc = event.acceleration;
    if (!acc) return;
    const ax = acc.x ?? 0;
    const ay = acc.y ?? 0;
    const horizMag = Math.sqrt(ax * ax + ay * ay);
    // 降低死区到 0.30 m/s² 并提高响应速度，踩电门瞬间 50ms 内提前拉升声浪
    const clean = horizMag > 0.3 ? Math.min(6.8, horizMag - 0.3) : 0;
    const alpha = clean > this.imuAccelBoost ? 0.42 : 0.16;
    this.imuAccelBoost = this.imuAccelBoost * (1 - alpha) + clean * alpha;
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
          // 如果 iOS 原生 CoreLocation 正在推流，忽略重复的浏览器定位回调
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
    this.usingNativeGps = false;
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

    if (dt >= 0.25 && this.lastFixTimePerf > 0) {
      const rawAccel = Math.max(-9, Math.min(9, (measuredSpeed - this.lastSpeed) / dt));
      // 刹车减速时提高最新观测权重，让松电门/刹车降档与真车几乎同步
      const wNew = rawAccel < -0.5 ? 0.78 : 0.65;
      this.accel = this.accel * (1 - wNew) + rawAccel * wNew;
      this.gpsHz = this.gpsHz === 0 ? 1 / dt : this.gpsHz * 0.7 + (1 / dt) * 0.3;
    }

    this.lastSpeed = measuredSpeed;
    this.lastFixTimePerf = nowPerf;
    this.lastFixGpsTime = timestamp;
    this.lastLat = latitude;
    this.lastLon = longitude;
    this.lastAccuracy = accuracy;

    const tag = this.usingNativeGps ? '原生后台 GPS' : 'GPS 已锁定';
    this.status = `${tag} · ±${Math.round(accuracy)}m${this.motionBound && this.motionEnabled ? ' · 惯导' : ''}`;
  }

  public sample(dt: number): TelemetrySample {
    const nowPerf = performance.now();
    const elapsed = this.lastFixTimePerf > 0 ? (nowPerf - this.lastFixTimePerf) / 1000 : 999;

    let stale = false;
    let effectiveAccel = this.accel;

    if (elapsed > 45) {
      this.lastSpeed = 0;
      effectiveAccel = 0;
      stale = true;
    } else if (elapsed > 4) {
      effectiveAccel = 0;
      stale = true;
    }

    // 手机 60Hz 加速度计双向瞬态补偿：
    // 关键保护：车速静止为 0 码（lastSpeed < 0.45 m/s）时，屏蔽手抖/支架轻微震动，
    // 只有明显真起步加速度 (>1.4 m/s²) 或车已动起来后才启用惯导补偿，杜绝 0 码原地误发声！
    if (this.motionEnabled && this.motionBound && this.imuAccelBoost > 0.18) {
      const isVehicleMoving = this.lastSpeed >= 0.45;
      if (effectiveAccel >= -0.25 && (isVehicleMoving || this.imuAccelBoost > 1.45)) {
        effectiveAccel = Math.min(8.0, Math.max(effectiveAccel, 0) + this.imuAccelBoost * 0.72);
      } else if (this.lastSpeed > 2.5 && this.imuAccelBoost > 0.35) {
        effectiveAccel = Math.max(-8.5, effectiveAccel - this.imuAccelBoost * 0.55);
      }
    }

    const predSpeed =
      this.lastSpeed < 0.45 && this.imuAccelBoost <= 1.45
        ? 0
        : Math.max(0, this.lastSpeed + effectiveAccel * Math.min(elapsed, 0.95));
    // 减速平滑时间收紧到 0.065s，彻底消除减速降档拖沓迟滞
    const speedTau = predSpeed > this.smoothSpeed ? 0.075 : 0.065;
    this.smoothSpeed += (predSpeed - this.smoothSpeed) * (1 - Math.exp(-dt / speedTau));

    return {
      speedMs: this.smoothSpeed,
      accelMs2: effectiveAccel,
      accuracyMeters: this.lastAccuracy,
      stale,
      source: 'gps',
      gpsHz: this.gpsHz
    };
  }

  public getStatus(): string {
    return this.status;
  }
}
