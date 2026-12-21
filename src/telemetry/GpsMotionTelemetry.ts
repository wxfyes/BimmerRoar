import type { TelemetryProvider, TelemetrySample } from '../types/engine';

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
 * GPS 50Hz 外推平滑 + 可选手机加速度传感器（60Hz DeviceMotion）融合提供器
 * 解决车机/手机 1Hz GPS 阶梯延迟问题，同时兼容 iOS Safari / Android Chrome / Capacitor。
 */
export class GpsMotionTelemetry implements TelemetryProvider {
  public readonly type = 'gps' as const;

  private watchId: number | null = null;
  private motionEnabled = true;
  private motionBound = false;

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
    // 取水平平面合加速度（手机平放杯架/无线充电板时 x/y 对应前后左右加速度）
    const ax = acc.x ?? 0;
    const ay = acc.y ?? 0;
    const horizMag = Math.sqrt(ax * ax + ay * ay);
    // 过滤微小路面震动死区 (< 0.45 m/s²)，保留有效急加速瞬态
    const clean = horizMag > 0.45 ? Math.min(5.5, horizMag - 0.45) : 0;
    this.imuAccelBoost = this.imuAccelBoost * 0.82 + clean * 0.18;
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
    if (!('geolocation' in navigator)) {
      this.status = '当前浏览器不支持定位';
      throw new Error(this.status);
    }

    this.status = '正在获取 GPS 信号…';
    this.lastFixTimePerf = 0;
    this.lastFixGpsTime = 0;
    this.lastLat = null;
    this.lastLon = null;

    if (this.motionEnabled) {
      const granted = await this.requestMotionPermissionIfNeeded();
      if (granted && !this.motionBound) {
        window.addEventListener('devicemotion', this.handleMotion);
        this.motionBound = true;
      }
    }

    this.watchId = navigator.geolocation.watchPosition(
      (pos) => this.onPosition(pos),
      (err) => {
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
    this.status = 'GPS 已停止';
  }

  private onPosition(pos: GeolocationPosition): void {
    const nowPerf = performance.now();
    const { latitude, longitude, speed, accuracy } = pos.coords;

    // 忽略完全重复的经纬度点
    if (this.lastLat === latitude && this.lastLon === longitude && speed === this.lastSpeed && this.lastFixTimePerf > 0) {
      return;
    }

    // 时间戳修复：部分车机/安卓手机 GPS timestamp 停滞或跳变，偏离本地时钟超 4 倍时以 performance.now() 为准
    let dt = this.lastFixTimePerf > 0 ? (nowPerf - this.lastFixTimePerf) / 1000 : 0;
    if (this.lastFixGpsTime > 0 && pos.timestamp > this.lastFixGpsTime) {
      const gpsDt = (pos.timestamp - this.lastFixGpsTime) / 1000;
      if (dt > 0 && gpsDt > 0 && gpsDt / dt < 4 && dt / gpsDt < 4) {
        dt = gpsDt;
      }
    }

    let measuredSpeed: number | null =
      typeof speed === 'number' && Number.isFinite(speed) && speed >= 0 ? speed : null;

    // Haversine 球面距离速度兜底
    if (measuredSpeed === null && this.lastLat !== null && this.lastLon !== null && dt >= 0.3) {
      const dist = haversineMeters(this.lastLat, this.lastLon, latitude, longitude);
      const driftFloor = 0.5 * Math.min(accuracy || 20, 30);
      measuredSpeed = dist < driftFloor ? 0 : dist / dt;
    }

    if (measuredSpeed === null) measuredSpeed = 0;

    // 零速迟滞死区（防停车飘移）+ 最高限幅 90 m/s (324 km/h)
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

    // 计算差分加速度 + EMA 平滑
    if (dt >= 0.35 && this.lastFixTimePerf > 0) {
      const rawAccel = Math.max(-9, Math.min(9, (measuredSpeed - this.lastSpeed) / dt));
      this.accel = this.accel * 0.4 + rawAccel * 0.6;
      this.gpsHz = this.gpsHz === 0 ? 1 / dt : this.gpsHz * 0.7 + (1 / dt) * 0.3;
    }

    this.lastSpeed = measuredSpeed;
    this.lastFixTimePerf = nowPerf;
    this.lastFixGpsTime = pos.timestamp;
    this.lastLat = latitude;
    this.lastLon = longitude;
    this.lastAccuracy = accuracy;

    this.status = `GPS 已锁定 · 精度 ±${Math.round(accuracy)}m${this.motionBound && this.motionEnabled ? ' · 惯导融合' : ''}`;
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

    // 手机加速度计瞬态加速补偿：仅在行驶且非减速阶段帮助提前响应深踩电门
    if (this.motionEnabled && this.motionBound && effectiveAccel >= -0.2 && this.lastSpeed > 0.5) {
      effectiveAccel = Math.min(7.5, effectiveAccel + this.imuAccelBoost * 0.45);
    }

    // 1.2s 上限前向线性外推 + 一阶低通滤波平滑
    const predSpeed = Math.max(0, this.lastSpeed + effectiveAccel * Math.min(elapsed, 1.2));
    this.smoothSpeed += (predSpeed - this.smoothSpeed) * (1 - Math.exp(-dt / 0.2));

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
