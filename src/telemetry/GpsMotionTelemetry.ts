import type { TelemetryProvider, TelemetrySample } from '../types/engine';

interface NativeLocationPayload {
  lat: number;
  lon: number;
  speed: number; // m/s, 负值表示无效
  accuracy: number;
  timestamp: number; // ms
}

interface NativeMotionPayload {
  horiz: number; // m/s², 经硬件重力垂直投影剥离颠簸后的水平线性加速度模长
  yaw: number; // rad/s, 绕重力垂直轴的真实转弯角速度
  hx?: number; // m/s², 3D 去重力水平加速度向量 X（供全自动车头方向校准）
  hy?: number; // m/s², 3D 去重力水平加速度向量 Y
  hz?: number; // m/s², 3D 去重力水平加速度向量 Z
}

declare global {
  interface Window {
    __onNativeLocation?: (payload: NativeLocationPayload) => void;
    __onNativeMotion?: (payload: NativeMotionPayload) => void;
    __onAndroidLocationPermResult?: (granted: boolean, gpsEnabled: boolean) => void;
    __bimmerNativeTick?: (dt: number) => void;
  }
}

function detectInAppBrowserName(): string | null {
  if (typeof navigator === 'undefined') return null;
  const ua = navigator.userAgent || '';
  if (/MicroMessenger/i.test(ua)) return '微信';
  if (/Aweme|BytedanceWebview|Douyin|Toutiao/i.test(ua)) return '抖音';
  if (/QQ\//i.test(ua)) return 'QQ';
  if (/xhslink|XiaoHongShu/i.test(ua)) return '小红书';
  return null;
}

function getAndroidLocBridge(): {
  requestLocationPermission?: () => void;
  hasLocationPermission?: () => boolean;
} | null {
  if (typeof window === 'undefined') return null;
  return (
    (window as unknown as {
      BimmerAndroid?: {
        requestLocationPermission?: () => void;
        hasLocationPermission?: () => boolean;
      };
    }).BimmerAndroid ?? null
  );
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
  // 3D 去重力水平加速度向量 + 全自动在线学习的手机支架“车头正方向”单位向量
  private hx = 0;
  private hy = 0;
  private hz = 0;
  private hasVec3 = false;
  private fwdX = 0;
  private fwdY = 0;
  private fwdZ = 0;
  private fwdConfidence = 0; // >= 1.5 表示经过连续同向验证锁定车头方向，可安全输出 50ms 纵向 G 值
  private signedLongG = 0; // 正=踩电门加速，负=踩刹车减速（绝不把刹车误当油门！）
  private highYawTimer = 0;
  private stillLaunchTimer = 0; // 静止态持续加速确认计时，彻底杜绝口袋动腿/拿手机误轰！
  private brakeStopLockTimer = 0; // 刚刹停后的悬挂点头防回弹冷却锁（1.3s），彻底杜绝刹停原地空轰！
  private longAccelConfirmTimer = 0; // 行进中正向惯导持续确认计时（防单帧路面颠簸误触）
  private longDecelConfirmTimer = 0; // 行进中负向惯导持续确认计时
  private prevYawRate = 0; // 用于识别方向盘正在回正（出弯更快释放油门）
  private gpsRisingStreak = 0; // 连续 GPS 车速上涨帧数（保护上坡稳踩不被惯导抬头误杀成 coast）
  private reverseActive = false; // R 档倒车状态锁定（GPS 增速但 3D 惯导反向指向车尾）
  private reverseBrakeLockTimer = 0; // 倒车刹停后防回弹锁（避免倒车刹车正脉冲被误当正向弹射）

  private lastFixTimePerf = 0;
  private lastFixWallTime = 0;
  private lastFixGpsTime = 0;
  private lastLat: number | null = null;
  private lastLon: number | null = null;
  private lastAccuracy: number | undefined;
  private moving = false;
  private gpsHz = 0;
  // 自适应采样间隔、抖动与 GPS 上报链路延迟补偿（吸收车机级高精度 GPS 调校）
  private intervalSec = 1.0;
  private jitterSec = 0;
  private compensationSec = 0;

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
    this.lastFixWallTime = 0;
    this.lastFixGpsTime = 0;
    this.lastLat = null;
    this.lastLon = null;
    this.intervalSec = 1.0;
    this.jitterSec = 0;
    this.compensationSec = 0;
    this.usingNativeGps = false;
    this.usingNativeMotion = false;
    this.imuAccelBoost = 0;
    this.yawRate = 0;
    this.hx = 0;
    this.hy = 0;
    this.hz = 0;
    this.hasVec3 = false;
    this.fwdConfidence = 0;
    this.signedLongG = 0;
    this.highYawTimer = 0;
    this.stillLaunchTimer = 0;
    this.brakeStopLockTimer = 0;
    this.longAccelConfirmTimer = 0;
    this.longDecelConfirmTimer = 0;
    this.prevYawRate = 0;
    this.gpsRisingStreak = 0;
    this.reverseActive = false;
    this.reverseBrakeLockTimer = 0;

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

    // 挂载 iOS / Android 原生 50Hz 重力投影去颠簸 3D 向量 + 陀螺仪转向桥接（锁屏照样生效！）
    window.__onNativeMotion = (payload: NativeMotionPayload) => {
      this.usingNativeMotion = true;
      if (!this.motionEnabled) {
        this.imuAccelBoost = 0;
        this.signedLongG = 0;
        return;
      }
      const rawHoriz = Math.max(0, Number(payload.horiz) || 0);
      const rawYaw = Math.max(0, Number(payload.yaw) || 0);
      this.prevYawRate = this.yawRate;
      this.yawRate = this.yawRate * 0.62 + rawYaw * 0.38;

      // 仅在剧烈手拿甩动 (yaw > 1.35 rad/s 持续 0.3s) 时才清零方向；
      // 正常车子转弯 (0.4~1.0 rad/s) 不会改变支架/杯架手机相对车身的朝向，绝不误清已学好的车头方向！
      if (this.yawRate > 1.35) {
        this.highYawTimer += 0.05;
        if (this.highYawTimer > 0.3) {
          this.fwdConfidence = 0;
          this.signedLongG = 0;
        }
      } else {
        this.highYawTimer = Math.max(0, this.highYawTimer - 0.05);
      }

      // 扣除 0.32 m/s² 路面微抖死区；若正在明显转弯，压低侧向离心力干扰
      const cornerSuppress = this.yawRate > 0.25 ? Math.max(0.12, 1 - (this.yawRate - 0.25) * 1.4) : 1.0;
      const clean = rawHoriz > 0.32 ? Math.min(7.2, (rawHoriz - 0.32) * cornerSuppress) : 0;
      const alpha = clean > this.imuAccelBoost ? 0.45 : 0.18;
      this.imuAccelBoost = this.imuAccelBoost * (1 - alpha) + clean * alpha;

      // 若原生推送了 3D 去重力水平向量，在锁定车头方向后高灵敏投影带正负号的纵向 G 值（逼近 OBD 响应）
      if (
        typeof payload.hx === 'number' &&
        typeof payload.hy === 'number' &&
        typeof payload.hz === 'number' &&
        Number.isFinite(payload.hx) &&
        Number.isFinite(payload.hy) &&
        Number.isFinite(payload.hz)
      ) {
        this.hx = payload.hx;
        this.hy = payload.hy;
        this.hz = payload.hz;
        this.hasVec3 = true;

        const straightening = this.yawRate < this.prevYawRate + 0.015;
        const allowYawLimit = this.lastSpeed < 5.0 && straightening ? 0.36 : 0.32;
        if (this.fwdConfidence >= 1.5 && this.yawRate < allowYawLimit) {
          const dot = this.hx * this.fwdX + this.hy * this.fwdY + this.hz * this.fwdZ;
          const dead = 0.18;
          const signedClean = Math.abs(dot) > dead ? Math.sign(dot) * Math.min(7.5, Math.abs(dot) - dead) : 0;
          const signFlipped = signedClean * this.signedLongG < -0.05;
          const sAlpha = signFlipped ? 0.72 : Math.abs(signedClean) > Math.abs(this.signedLongG) ? 0.62 : 0.26;
          this.signedLongG = this.signedLongG * (1 - sAlpha) + signedClean * sAlpha;
        } else {
          this.signedLongG *= 0.65;
        }
      }
    };

    if (this.motionEnabled) {
      const granted = await this.requestMotionPermissionIfNeeded();
      if (granted && !this.motionBound) {
        window.addEventListener('devicemotion', this.handleMotion);
        this.motionBound = true;
      }
    }

    // 1. Android 原生 APK：直接走原生系统定位授权 + 纯卫星 GPS_PROVIDER 接管，彻底杜绝 WebView 误报「定位权限被拒绝」
    const androidBridge = getAndroidLocBridge();
    if (androidBridge?.requestLocationPermission) {
      window.__onAndroidLocationPermResult = (granted: boolean, gpsEnabled: boolean) => {
        if (granted) {
          this.usingNativeGps = true;
          this.status = gpsEnabled
            ? '原生卫星 GPS 搜星中…（请移步室外或窗边获取信号）'
            : '请先在手机下拉菜单打开「位置信息 (GPS)」总开关';
        } else {
          this.usingNativeGps = false;
          this.status = '定位权限未授予：请在系统「应用管理 → 权限 → 位置信息」中设为允许';
        }
      };
      this.status = '正在请求安卓卫星定位权限…';
      try {
        androidBridge.requestLocationPermission();
      } catch {
        // 降级
      }
      return;
    }

    // 2. 网页版 / iOS：自动识别抖音/微信等内置浏览器限制并给出明确解决指引
    const inAppName = detectInAppBrowserName();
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
            this.status = inAppName
              ? `${inAppName}内置浏览器屏蔽了网页定位！请点右上角「···」选「在浏览器中打开」即可 GPS 驾驶`
              : '定位权限被拒绝：请点浏览器菜单「≡ → 网站权限」允许位置，或换 Chrome / 夸克 / Safari / 原生版打开';
          } else if (err.code === err.POSITION_UNAVAILABLE) {
            this.status = 'GPS 信号弱（请开出地库/移步室外）';
          } else {
            this.status = '正在持续搜星，请移步室外或稍候…';
          }
        },
        {
          enableHighAccuracy: true,
          maximumAge: 0,
          timeout: 15000
        }
      );
    } else if (!this.usingNativeGps) {
      this.status = inAppName
        ? `${inAppName}内置浏览器不支持定位，请点右上角选「在系统浏览器中打开」`
        : '当前浏览器不支持定位，请换 Safari / Chrome 打开';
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
    window.__onAndroidLocationPermResult = undefined;
    this.usingNativeGps = false;
    this.usingNativeMotion = false;
    this.imuAccelBoost = 0;
    this.yawRate = 0;
    this.hx = 0;
    this.hy = 0;
    this.hz = 0;
    this.hasVec3 = false;
    this.fwdConfidence = 0;
    this.signedLongG = 0;
    this.highYawTimer = 0;
    this.stillLaunchTimer = 0;
    this.brakeStopLockTimer = 0;
    this.longAccelConfirmTimer = 0;
    this.longDecelConfirmTimer = 0;
    this.prevYawRate = 0;
    this.gpsRisingStreak = 0;
    this.reverseActive = false;
    this.reverseBrakeLockTimer = 0;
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
    const nowWall = Date.now();

    if (this.lastLat === latitude && this.lastLon === longitude && speed === this.lastSpeed && this.lastFixTimePerf > 0) {
      return;
    }

    let dt = this.lastFixTimePerf > 0 ? (nowPerf - this.lastFixTimePerf) / 1000 : 0;
    const rawPerfDt = dt;
    if (this.lastFixGpsTime > 0 && timestamp > this.lastFixGpsTime) {
      const gpsDt = (timestamp - this.lastFixGpsTime) / 1000;
      if (dt > 0 && gpsDt > 0 && gpsDt / dt < 4 && dt / gpsDt < 4) {
        dt = gpsDt;
      }
    }

    let usedPositionSpeed = false;
    let measuredSpeed: number | null = speed;
    if (measuredSpeed === null && this.lastLat !== null && this.lastLon !== null && dt >= 0.3) {
      const dist = haversineMeters(this.lastLat, this.lastLon, latitude, longitude);
      const driftFloor = Math.min(5.0, Math.max(0.5, 0.25 * Math.min(accuracy || 20, 30)));
      measuredSpeed = dist < driftFloor ? 0 : dist / dt;
      usedPositionSpeed = true;
    }
    if (measuredSpeed === null) measuredSpeed = 0;

    // 极差定位精度（如高架下/地库口 >45m 漂移）防野点保护
    if (accuracy > 45 && this.lastFixTimePerf > 0 && Math.abs(measuredSpeed - this.lastSpeed) > 6) {
      measuredSpeed = this.lastSpeed * 0.8 + measuredSpeed * 0.2;
    }

    // 物理加速度变化率限幅（宝马 i3 最大加速 ~7.8 m/s²，最大急刹 ~-10.5 m/s²），彻底过滤 GPS 单帧野点跳变
    if (dt >= 0.12 && dt < 4.0 && this.lastFixTimePerf > 0) {
      // 惯导交叉防掉点护栏：若 GPS 单帧突然暴跌 > 11 km/h（算成 >3.2 m/s² 急刹），但手机惯导 < 1.6 m/s² 根本没急刹，
      // 直接判定为高架/树荫 GPS 单帧丢点毛刺，彻底杜绝半路假急刹砸穿车速再 5800 转弹射！
      const dropDelta = this.lastSpeed - measuredSpeed;
      if (this.usingNativeMotion && dropDelta > 2.6 && dropDelta / Math.max(0.25, dt) > 3.2 && this.imuAccelBoost < 1.6) {
        measuredSpeed = this.lastSpeed;
      }

      const maxJumpUp = Math.max(2.8, 7.8 * dt + 1.5);
      const maxJumpDown = Math.max(3.5, 10.5 * dt + 2.0);
      if (measuredSpeed > this.lastSpeed + maxJumpUp) {
        measuredSpeed = this.lastSpeed + maxJumpUp;
      } else if (measuredSpeed < this.lastSpeed - maxJumpDown) {
        measuredSpeed = Math.max(0, this.lastSpeed - maxJumpDown);
      }
    }

    // 过滤静止/弱信号恢复后单帧 GPS 漂移假跳（如原地突然飘 23.7 km/h 0.9s 又归零，导致空轰 1 秒）
    if (!this.moving && measuredSpeed > 5.2 && (this.yawRate > 0.42 || (this.usingNativeMotion && this.imuAccelBoost < 0.75))) {
      measuredSpeed = 0;
    }

    if (this.moving) {
      if (measuredSpeed < 0.35) {
        // 从明显刹车减速刹停到 0：启动 1.3s 悬挂点头回弹屏蔽锁，彻底根治等红灯刚停稳原地空轰 2 秒！
        if (this.accel < -0.75 || this.lastSpeed > 0.8) {
          this.brakeStopLockTimer = 1.3;
        }
        if (this.reverseActive) {
          this.reverseBrakeLockTimer = 1.3;
          this.reverseActive = false;
        }
        measuredSpeed = 0;
        this.moving = false;
        this.gpsRisingStreak = 0;
      }
    } else if (measuredSpeed < 0.45) {
      // 降低静止起步门槛至 0.45 m/s (1.6 km/h)，告别等到 6 码才识别起步！
      measuredSpeed = 0;
    } else {
      this.moving = true;
      this.brakeStopLockTimer = 0;
    }
    measuredSpeed = Math.min(90, measuredSpeed);

    if (dt >= 0.22 && this.lastFixTimePerf > 0) {
      // 统计 GPS 连续上涨帧数：用于防止爬坡缓加速/稳油门时被车身抬头惯导误杀成松油滑行
      if (measuredSpeed > this.lastSpeed + 0.05) {
        this.gpsRisingStreak = Math.min(8, this.gpsRisingStreak + 1);
      } else if (measuredSpeed < this.lastSpeed - 0.12) {
        this.gpsRisingStreak = 0;
      }

      // 静止启动首帧时间分母封顶 1.05s，彻底避免等红灯 5~10 秒把起步加速度稀释成 +0.12！
      const accelDt = this.lastSpeed < 0.5 && measuredSpeed > 0.45 ? Math.min(dt, 1.05) : dt;
      const rawAccel = Math.max(-9.5, Math.min(8.0, (measuredSpeed - this.lastSpeed) / accelDt));

      // R 档倒车智能识别（GPS 永远报正速率，但锁向后 3D 惯导在倒车起步时为明显负值）：
      // 1) 从静止/极低速 (<16 km/h) 提速，GPS 增速但惯导沿车头反向拉扯 (< -0.35 m/s²) -> 锁定倒车态
      // 2) 车速明确 > 20 km/h 或 GPS 加速且惯导同向正向 (> +0.35 m/s²) -> 解除倒车态
      if (this.fwdConfidence >= 1.5 && this.hasVec3) {
        if (!this.reverseActive && this.lastSpeed < 4.5 && measuredSpeed >= 0.4 && measuredSpeed < 5.0) {
          if (rawAccel > 0.15 && this.signedLongG < -0.35 && this.yawRate < 0.45) {
            this.reverseActive = true;
          }
        } else if (this.reverseActive) {
          if (measuredSpeed >= 5.5 || (rawAccel >= 0.55 && this.signedLongG >= 0.35 && this.reverseBrakeLockTimer <= 0)) {
            this.reverseActive = false;
          }
        }
      } else if (measuredSpeed >= 5.5) {
        this.reverseActive = false;
      }

      // 核心零延迟修复（反号瞬间清零！）：
      // 从滑行减速突然踩电门（rawAccel > 0.12 且旧 accel < 0）或从加速突然踩刹车时，
      // 立刻抛弃上一秒反方向残影，绝不再白白浪费 1 秒（涨 3~6 码）抵消旧负数！
      const reversedSign =
        (rawAccel > 0.12 && this.accel < -0.05) || (rawAccel < -0.2 && this.accel > 0.05);
      const wNew = reversedSign ? 1.0 : rawAccel < -0.5 ? 0.82 : 0.78;
      this.accel = this.accel * (1 - wNew) + rawAccel * wNew;
      this.gpsHz = this.gpsHz === 0 ? 1 / dt : this.gpsHz * 0.7 + (1 / dt) * 0.3;

      // 全自动免支架/放口袋 3D 车头方向自适应学习 + 冲突秒清反纠（倒车期间暂停学习，防止倒车把已学好的车头方向洗反！）
      const isStrongStraightAccel = !this.reverseActive && rawAccel >= 0.65 && measuredSpeed > 1.8 && this.yawRate < 0.14;
      const isStrongStraightBrake = !this.reverseActive && rawAccel <= -0.75 && measuredSpeed > 1.8 && this.yawRate < 0.14;
      if (this.hasVec3 && (isStrongStraightAccel || isStrongStraightBrake)) {
        const vLen = Math.sqrt(this.hx * this.hx + this.hy * this.hy + this.hz * this.hz);
        if (vLen >= 0.45) {
          const sign = isStrongStraightAccel ? 1 : -1;
          const nx = (sign * this.hx) / vLen;
          const ny = (sign * this.hy) / vLen;
          const nz = (sign * this.hz) / vLen;
          if (this.fwdConfidence < 0.5) {
            this.fwdX = nx;
            this.fwdY = ny;
            this.fwdZ = nz;
            this.fwdConfidence = 1.0; // 首帧建初值，需再经 1 次同向验证达到 >=1.5 才介入行进覆写
          } else {
            const align = this.fwdX * nx + this.fwdY * ny + this.fwdZ * nz;
            if (align < 0.45) {
              // 方向冲突（手机放口袋换姿势/倒放）：瞬间推翻旧方向并重置置信度，彻底杜绝刹车变地板油！
              this.fwdX = nx;
              this.fwdY = ny;
              this.fwdZ = nz;
              this.fwdConfidence = 1.0;
              this.signedLongG = 0;
            } else {
              const blend = 0.25;
              const bx = this.fwdX * (1 - blend) + nx * blend;
              const by = this.fwdY * (1 - blend) + ny * blend;
              const bz = this.fwdZ * (1 - blend) + nz * blend;
              const bLen = Math.sqrt(bx * bx + by * by + bz * bz);
              if (bLen > 0.2) {
                this.fwdX = bx / bLen;
                this.fwdY = by / bLen;
                this.fwdZ = bz / bLen;
                this.fwdConfidence = Math.min(3.0, this.fwdConfidence + 0.6);
              }
            }
          }
        }
      }
    }

    // 更新自适应采样节拍、抖动与 GPS 上报链路固有延迟补偿（校验墙钟稳定性后最多前瞻 0.75s）
    if (rawPerfDt > 0.04 && rawPerfDt < 4.0) {
      const cadAlpha = Math.max(rawPerfDt < this.intervalSec ? 0.55 : 0, 1 - Math.exp(-rawPerfDt / 1.2));
      this.jitterSec += (Math.abs(rawPerfDt - this.intervalSec) - this.jitterSec) * cadAlpha;
      this.intervalSec += (rawPerfDt - this.intervalSec) * cadAlpha;

      const wallDt = this.lastFixWallTime > 0 ? (nowWall - this.lastFixWallTime) / 1000 : rawPerfDt;
      const clockSteady = Math.abs(wallDt - rawPerfDt) <= 0.15;
      const reportLag = timestamp > 0 && clockSteady ? (nowWall - timestamp) / 1000 : 0;
      const validLag = reportLag >= 0 && reportLag <= 0.75 ? reportLag : 0;
      const midpointLag = usedPositionSpeed ? Math.min(0.45, dt * 0.5) : 0;
      this.compensationSec = Math.min(0.75, validLag + midpointLag);
    } else if (this.lastFixTimePerf === 0) {
      this.compensationSec = 0;
    }

    this.lastSpeed = measuredSpeed;
    this.rawGpsSpeed = measuredSpeed;
    this.lastFixTimePerf = nowPerf;
    this.lastFixWallTime = nowWall;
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

    if (this.brakeStopLockTimer > 0) {
      this.brakeStopLockTimer = Math.max(0, this.brakeStopLockTimer - dt);
    }
    if (this.reverseBrakeLockTimer > 0) {
      this.reverseBrakeLockTimer = Math.max(0, this.reverseBrakeLockTimer - dt);
    }

    const straightening = this.yawRate <= this.prevYawRate + 0.015;
    // 低速出弯回正方向时放宽转向屏蔽，彻底消除 1 档出弯踩油憋 1 秒才突然爆发的问题
    const isCornering =
      this.lastSpeed > 2.5 && (this.lastSpeed < 5.0 && straightening ? this.yawRate > 0.36 : this.yawRate > 0.28);
    const hasMotion = this.motionEnabled && this.usingNativeMotion;

    // 50ms 极致低延迟惯导融合（逼近 OBD 150~250ms 响应 + 刹停防点头回弹 + 倒车保护 + 爬坡防误判滑行）：
    let imuLaunchActive = false;
    if (!signalLost && hasMotion && !isCornering) {
      if (this.reverseActive) {
        // 倒车期间屏蔽正向惯导（倒车踩刹车会产生正向 +G，绝不能误判成正向地板油弹射！）
        this.stillLaunchTimer = 0;
        this.longAccelConfirmTimer = 0;
        this.longDecelConfirmTimer = 0;
        effectiveAccel = Math.max(-0.25, Math.min(0.12, effectiveAccel));
      } else if (this.lastSpeed < 0.45) {
        // 静止态检测到明确向车尾倒车起步（锁向稳定 + 明显负向 G）：预置倒车锁，彻底告别倒车拉高转
        if (this.fwdConfidence >= 1.5 && this.signedLongG < -0.42 && this.yawRate < 0.25 && this.brakeStopLockTimer <= 0) {
          this.reverseActive = true;
          this.stillLaunchTimer = 0;
        } else {
          const steadyStill = this.yawRate < 0.1;
          // 刚刹停或刚倒车刹停 1.3s 冷却期内须强起步 (>1.05 m/s²) 才破锁，彻底屏蔽刹车停稳瞬间车身点头回弹
          const stopLock = this.brakeStopLockTimer > 0 || this.reverseBrakeLockTimer > 0;
          const minLockedStart = stopLock ? 1.05 : 0.36;
          const minUnlockedStart = stopLock ? 1.15 : 0.56;
          const stillPush =
            this.fwdConfidence >= 1.5
              ? this.signedLongG > minLockedStart
                ? this.signedLongG * 1.02
                : 0
              : this.imuAccelBoost > minUnlockedStart && effectiveAccel >= -0.15
                ? this.imuAccelBoost * 0.8
                : 0;
          if (steadyStill && stillPush > 0) {
            this.stillLaunchTimer = Math.min(1.0, this.stillLaunchTimer + dt);
            if (this.stillLaunchTimer >= 0.12) {
              effectiveAccel = Math.max(effectiveAccel, stillPush);
              imuLaunchActive = true;
              this.brakeStopLockTimer = 0;
              this.reverseBrakeLockTimer = 0;
            }
          } else {
            this.stillLaunchTimer = 0;
          }
        }
        this.longAccelConfirmTimer = 0;
        this.longDecelConfirmTimer = 0;
      } else {
        this.stillLaunchTimer = 0;
        const yawCap = this.lastSpeed < 5.0 && straightening ? 0.35 : 0.3;
        if (this.fwdConfidence >= 1.5 && this.yawRate < yawCap) {
          if (this.lastSpeed < 2.2 && this.yawRate < 0.22 && this.signedLongG > 0.26 && this.accel > -0.5) {
            effectiveAccel = Math.max(effectiveAccel, this.signedLongG * 1.0);
            imuLaunchActive = this.signedLongG > 0.3;
            this.longAccelConfirmTimer = 0;
            this.longDecelConfirmTimer = 0;
          } else if (this.lastSpeed >= 2.2) {
            // 若惯导刚已确认主导当前加/减速，新 GPS 帧到达瞬间不再强行把惯导踢下线 80ms，彻底杜绝滞后老 GPS 把刚切入的滑行/加速打回原地抽搐！
            const imuAlreadyHolding =
              this.longAccelConfirmTimer >= 0.08 || this.longDecelConfirmTimer >= 0.08;
            if (elapsed >= 0.08 || imuAlreadyHolding) {
              const wantAccel =
                this.accel > -0.65
                  ? this.signedLongG > 0.3
                  : this.fwdConfidence >= 2.0 && this.signedLongG > 0.68;
              // 爬坡稳加速保护：当 GPS 车速实际正在连续上涨或明显为正（>= +0.05 m/s²）时，
              // 仅在真正大力收油/踩刹车 (signedLongG < -1.15) 时才允许惯导覆写减速，
              // 彻底修复爬坡车身抬头/轻微负向惯导把稳踩油门（如 61→64 码）活生生误杀成 coast 滑行！
              const gpsClimbing = this.gpsRisingStreak >= 2 || this.accel >= 0.05;
              const wantDecel = gpsClimbing
                ? this.signedLongG < -1.15 && this.fwdConfidence >= 2.0
                : (this.signedLongG < -0.45 && this.accel < 0.05) ||
                  (this.signedLongG < -0.82 && this.fwdConfidence >= 2.0);
              const decelConfirmNeed = gpsClimbing ? 0.12 : 0.08;

              if (wantAccel) {
                this.longAccelConfirmTimer = Math.min(0.5, this.longAccelConfirmTimer + dt);
                this.longDecelConfirmTimer = 0;
                if (this.longAccelConfirmTimer >= 0.08) {
                  effectiveAccel = Math.max(effectiveAccel, this.signedLongG * 0.94);
                }
              } else if (wantDecel) {
                this.longDecelConfirmTimer = Math.min(0.5, this.longDecelConfirmTimer + dt);
                this.longAccelConfirmTimer = 0;
                if (this.longDecelConfirmTimer >= decelConfirmNeed) {
                  effectiveAccel = Math.min(effectiveAccel, this.signedLongG * 0.9);
                }
              } else {
                this.longAccelConfirmTimer = 0;
                this.longDecelConfirmTimer = 0;
              }
            }
          }
        } else if (
          this.lastSpeed < 2.2 &&
          this.yawRate < 0.16 &&
          this.imuAccelBoost > 0.48 &&
          effectiveAccel >= -0.15
        ) {
          effectiveAccel = Math.max(effectiveAccel, this.imuAccelBoost * 0.8);
          imuLaunchActive = true;
        } else {
          this.longAccelConfirmTimer = 0;
          this.longDecelConfirmTimer = 0;
        }
      }
    } else {
      this.stillLaunchTimer = 0;
      this.longAccelConfirmTimer = 0;
      this.longDecelConfirmTimer = 0;
    }

    // 自适应外推视界 + 上报链路延迟主动补偿 + 尾部 20% 抛物线软刹车（彻底消除截断台阶）
    const horizonSec = signalLost
      ? 0
      : Math.max(0.45, Math.min(1.65, this.intervalSec * 1.25 + this.jitterSec * 0.5 + this.compensationSec));
    const effElapsed = signalLost ? 0 : Math.min(elapsed + (this.lastSpeed > 0.5 ? this.compensationSec : 0), horizonSec);
    let predDeltaSec = effElapsed;
    if (horizonSec > 0.05) {
      const fadeStart = horizonSec * 0.8;
      const fadeLen = horizonSec - fadeStart;
      if (effElapsed > fadeStart && fadeLen > 0.01) {
        const over = effElapsed - fadeStart;
        predDeltaSec = effElapsed - (over * over) / (2 * fadeLen);
      }
    }

    // 减速外推预测回摆抑制（防止低速过冲下探到 0）
    let predDeltaV = effectiveAccel * 0.92 * predDeltaSec;
    if (predDeltaV < 0 && !signalLost) {
      const maxDrop = Math.max(0.25, this.lastSpeed * 0.85);
      predDeltaV = Math.max(-maxDrop, predDeltaV);
    }
    const predSpeed =
      this.lastSpeed < 0.35 && !imuLaunchActive
        ? 0
        : Math.max(0, this.lastSpeed + predDeltaV);

    // 高频车机 GPS (>=3.5Hz) 自动缩短平滑时间常数；一阶平滑叠加斜坡追随补偿，去抖同时消除加速拖尾！
    const isHighHzGps = this.gpsHz >= 3.5;
    const speedTau = signalLost
      ? 0.24
      : isHighHzGps
        ? 0.065
        : predSpeed > this.smoothSpeed
          ? 0.095
          : 0.11;
    const expDecay = Math.exp(-dt / speedTau);
    const rampComp =
      !signalLost && Math.abs(effectiveAccel) > 0.35 && this.lastSpeed > 0.4
        ? effectiveAccel * (dt - speedTau * (1 - expDecay)) * 0.65
        : 0;
    this.smoothSpeed = Math.max(0, this.smoothSpeed + (predSpeed - this.smoothSpeed) * (1 - expDecay) + rampComp);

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
      isReverse: this.reverseActive,
      signalLost,
      fwdConfidence: this.fwdConfidence,
      lastFixAgeMs: this.lastFixTimePerf > 0 ? Math.round(elapsed * 1000) : undefined,
      usingNativeGps: this.usingNativeGps,
      usingNativeMotion: this.usingNativeMotion
    };
  }

  public getStatus(): string {
    return this.status;
  }
}
