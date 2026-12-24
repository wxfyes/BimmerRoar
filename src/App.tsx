import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  Bluetooth,
  Flame,
  Gauge,
  Maximize2,
  Minimize2,
  Moon,
  Navigation,
  Play,
  Power,
  Settings,
  Volume2,
  X
} from 'lucide-react';
import {
  EngineAudio,
  getNativeAndroidBridge,
  getNativeIosBridge,
  type CarPlayStateEvent
} from './audio/EngineAudio';
import { MClusterGauge } from './components/MClusterGauge';
import { VirtualGearbox } from './physics/VirtualGearbox';
import { CAR_PRESETS } from './presets/cars';
import { BleObdTelemetry } from './telemetry/BleObdTelemetry';
import { DemoTelemetry } from './telemetry/DemoTelemetry';
import { GpsMotionTelemetry } from './telemetry/GpsMotionTelemetry';
import type {
  AudioSettings,
  CarPreset,
  DriveMode,
  GearboxSnapshot,
  TelemetryProvider,
  TelemetrySourceType
} from './types/engine';

const STORAGE_KEY = 'bimmer-roar-state-v3';

const DEFAULT_SETTINGS: AudioSettings = {
  volume: 1.0,
  subBass: 0.2,
  intensity: 0.78,
  tone: 0.15,
  popsEnabled: false,
  speedBoost: true,
  idleMute: false,
  motionFusion: true,
  speedCalib: 0,
  autoStartOnCarPlay: true
};

function loadSavedState(): { carId: string; mode: DriveMode; settings: AudioSettings } {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return { carId: CAR_PRESETS[0].id, mode: 'sport', settings: DEFAULT_SETTINGS };
    const parsed = JSON.parse(raw);
    return {
      carId: typeof parsed.carId === 'string' ? parsed.carId : CAR_PRESETS[0].id,
      mode:
        parsed.mode === 'eco' || parsed.mode === 'comfort' || parsed.mode === 'sport' || parsed.mode === 'track'
          ? parsed.mode
          : 'sport',
      settings: { ...DEFAULT_SETTINGS, ...(parsed.settings || {}) }
    };
  } catch {
    return { carId: CAR_PRESETS[0].id, mode: 'sport', settings: DEFAULT_SETTINGS };
  }
}

const INITIAL_SNAP: GearboxSnapshot = {
  rpm: 800,
  gear: 1,
  speedKmh: 0,
  accelMs2: 0,
  load: 0,
  overrun: false,
  shifting: 'none',
  revLimiter: false,
  popTrigger: 0,
  bovTrigger: 0,
  shiftRange: [2200, 5600]
};

export const App: React.FC = () => {
  const saved = useRef(loadSavedState()).current;

  const [carId, setCarId] = useState<string>(saved.carId);
  const [driveMode, setDriveMode] = useState<DriveMode>(saved.mode);
  const [sourceType, setSourceType] = useState<TelemetrySourceType>('demo');
  const [settings, setSettings] = useState<AudioSettings>(saved.settings);
  const [running, setRunning] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [blackoutMode, setBlackoutMode] = useState(false);
  const [isFullscreen, setIsFullscreen] = useState(false);
  const [statusText, setStatusText] = useState('演示模式就绪（点击点火开关体验）');
  const [errorToast, setErrorToast] = useState<string | null>(null);
  const [popFlash, setPopFlash] = useState(false);
  const [workletActive, setWorkletActive] = useState<boolean | null>(null);
  const [usingSample, setUsingSample] = useState(false);
  const [nativeAudioActive, setNativeAudioActive] = useState(false);
  const [carPlayPort, setCarPlayPort] = useState<string | null>(null);
  const [currentAudioOutput, setCurrentAudioOutput] = useState<string | null>(null);
  const [audioState, setAudioState] = useState<string>('idle');
  const [debugMode, setDebugMode] = useState(false);
  const [debugRecording, setDebugRecording] = useState(false);
  const [debugCount, setDebugCount] = useState(0);
  const [debugLiveLine, setDebugLiveLine] = useState('等待点火采集实车参数…');
  const [throttleDown, setThrottleDown] = useState(false);
  const [brakeDown, setBrakeDown] = useState(false);
  const [cruiseSpeed, setCruiseSpeed] = useState<number | null>(null);
  const [manualThrottle, setManualThrottle] = useState(0);

  // 0-100 加速计时
  const [bestZeroTo100, setBestZeroTo100] = useState<number | null>(null);
  const [liveZeroTo100, setLiveZeroTo100] = useState<number | null>(null);
  const runStartPerfRef = useRef<number | null>(null);
  const armedForRunRef = useRef(true);

  const [snap, setSnap] = useState<GearboxSnapshot>(INITIAL_SNAP);

  const preset: CarPreset = CAR_PRESETS.find((c) => c.id === carId) || CAR_PRESETS[0];

  const audioRef = useRef<EngineAudio | null>(null);
  const gearboxRef = useRef<VirtualGearbox | null>(null);
  const demoRef = useRef<DemoTelemetry>(new DemoTelemetry());
  const gpsRef = useRef<GpsMotionTelemetry>(new GpsMotionTelemetry());
  const obdRef = useRef<BleObdTelemetry>(new BleObdTelemetry());
  const activeProviderRef = useRef<TelemetryProvider>(demoRef.current);

  const settingsRef = useRef(settings);
  const runningRef = useRef(running);
  const driveModeRef = useRef<DriveMode>(driveMode);
  const lastPopCountRef = useRef(0);
  const wakeLockRef = useRef<{ release: () => Promise<void> } | null>(null);
  const startedByCarPlayRef = useRef(false);
  const manualStoppedInCarPlayRef = useRef(false);
  const debugModeRef = useRef(false);
  const debugRecordingRef = useRef(false);
  const debugLogsRef = useRef<string[]>([]);
  const debugRecStartRef = useRef<number>(0);
  const lastDebugSampleRef = useRef<number>(0);

  debugModeRef.current = debugMode;
  debugRecordingRef.current = debugRecording;

  settingsRef.current = settings;
  runningRef.current = running;
  driveModeRef.current = driveMode;

  const showToast = useCallback((msg: string) => {
    setErrorToast(msg);
    window.setTimeout(() => {
      setErrorToast((cur) => (cur === msg ? null : cur));
    }, 3600);
  }, []);

  // 初始化引擎实例
  useEffect(() => {
    const audio = new EngineAudio(preset, settings);
    const gearbox = new VirtualGearbox(preset);
    gearbox.setMode(driveMode);
    audioRef.current = audio;
    gearboxRef.current = gearbox;

    return () => {
      audio.dispose();
      gpsRef.current.stop();
      obdRef.current.stop();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // 持久化配置
  useEffect(() => {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify({ carId, mode: driveMode, settings }));
    } catch {
      // 忽略隐私模式存储错误
    }
  }, [carId, driveMode, settings]);

  // 同步车型、模式、设置到引擎
  const presetNameRef = useRef(preset.name);
  presetNameRef.current = preset.name;
  useEffect(() => {
    audioRef.current?.setPreset(preset);
    gearboxRef.current?.setPreset(preset);
    if (runningRef.current) {
      try {
        getNativeAndroidBridge()?.startService(preset.name);
      } catch {
        // 忽略
      }
    }
  }, [preset]);

  useEffect(() => {
    gearboxRef.current?.setMode(driveMode);
  }, [driveMode]);

  useEffect(() => {
    audioRef.current?.setSettings(settings);
    gpsRef.current.setMotionFusion(settings.motionFusion);
    const bridge = getNativeIosBridge();
    if (bridge) {
      try {
        bridge.postMessage({ cmd: 'setAutoCarPlay', enabled: settings.autoStartOnCarPlay });
      } catch {
        // 忽略
      }
    }
    try {
      getNativeAndroidBridge()?.setAutoStop(settings.autoStartOnCarPlay);
    } catch {
      // 忽略
    }
  }, [settings]);

  // 前台恢复 AudioContext（针对 iOS Safari / 切换 App 后自动保活）
  useEffect(() => {
    const onVis = () => {
      if (document.visibilityState === 'visible') {
        void audioRef.current?.resumeIfNeeded();
      }
    };
    document.addEventListener('visibilitychange', onVis);
    return () => document.removeEventListener('visibilitychange', onVis);
  }, []);

  // 屏幕防休眠 WakeLock
  const acquireWakeLock = useCallback(async () => {
    try {
      const nav = navigator as Navigator & {
        wakeLock?: { request: (type: 'screen') => Promise<{ release: () => Promise<void> }> };
      };
      if (nav.wakeLock) {
        wakeLockRef.current = await nav.wakeLock.request('screen');
      }
    } catch {
      // 忽略不支持或权限受限
    }
  }, []);

  const releaseWakeLock = useCallback(() => {
    void wakeLockRef.current?.release();
    wakeLockRef.current = null;
  }, []);

  // 启动/停止总开关
  const startEngine = useCallback(
    async (targetSource: TelemetrySourceType = sourceType, withIgnition = true) => {
      const audio = audioRef.current;
      const gearbox = gearboxRef.current;
      if (!audio || !gearbox) return;

      // 切换数据源
      if (activeProviderRef.current.type !== targetSource) {
        activeProviderRef.current.stop();
      }

      const provider: TelemetryProvider =
        targetSource === 'gps' ? gpsRef.current : targetSource === 'obd' ? obdRef.current : demoRef.current;

      try {
        await audio.start(withIgnition);
        setWorkletActive(audio.isWorkletActive());
        setNativeAudioActive(audio.isNativeEngineActive());
        setAudioState(audio.getAudioState());
        await provider.start();
        activeProviderRef.current = provider;
        gearbox.reset();
        setRunning(true);
        try {
          getNativeAndroidBridge()?.startService(presetNameRef.current);
        } catch {
          // 忽略
        }
        // 只要开启了黑匣子调试模式，一点火就自动继续环形录参（保留上一趟日志不误清，免手动点开始录制）
        if (debugModeRef.current && !debugRecordingRef.current) {
          if (debugLogsRef.current.length === 0) {
            debugRecStartRef.current = performance.now();
          }
          setDebugRecording(true);
        }
        setStatusText(provider.getStatus());
        void acquireWakeLock();
      } catch (err) {
        const msg = err instanceof Error ? err.message : '启动失败';
        showToast(msg);
        // 若 GPS 或 OBD 启动失败，自动优雅降级避免无声
        if (targetSource === 'obd') {
          activeProviderRef.current = gpsRef.current;
          setSourceType('gps');
          void gpsRef.current.start().catch(() => {});
          setStatusText('未连接 OBD · 已自动切换 GPS 虚拟油门');
          setRunning(true);
        } else if (targetSource !== 'demo') {
          activeProviderRef.current = demoRef.current;
          setSourceType('demo');
          setStatusText('已回退演示模式 · ' + msg);
          setRunning(true);
        }
      }
    },
    [acquireWakeLock, showToast, sourceType]
  );

  const stopEngine = useCallback((isAutoStop = false) => {
    startedByCarPlayRef.current = false;
    if (!isAutoStop) {
      manualStoppedInCarPlayRef.current = true;
    }
    audioRef.current?.stop();
    try {
      getNativeAndroidBridge()?.stopService();
    } catch {
      // 忽略
    }
    activeProviderRef.current.stop();
    demoRef.current.reset();
    gearboxRef.current?.reset();
    setRunning(false);
    setThrottleDown(false);
    setBrakeDown(false);
    setCruiseSpeed(null);
    setManualThrottle(0);
    setLiveZeroTo100(null);
    setSnap({ ...INITIAL_SNAP, rpm: 0, load: 0, accelMs2: 0, speedKmh: 0, driveState: 'idle' });
    runStartPerfRef.current = null;
    armedForRunRef.current = true;
    setStatusText('引擎已熄火');
    releaseWakeLock();
  }, [releaseWakeLock]);

  // 监听 iOS 原生 CarPlay 连接/断开事件，自动切换 GPS 驾驶并点火 / 断开自动熄火
  useEffect(() => {
    const handleCarPlay = (ev: CarPlayStateEvent) => {
      if (ev.currentOutput) {
        setCurrentAudioOutput(ev.currentOutput);
      }
      if (ev.connected) {
        const label = ev.portName || 'CarPlay';
        setCarPlayPort(label);
        if (!ev.isInitial) {
          manualStoppedInCarPlayRef.current = false;
        }
        if (settingsRef.current.autoStartOnCarPlay && !manualStoppedInCarPlayRef.current) {
          if (!runningRef.current) {
            startedByCarPlayRef.current = true;
            setSourceType('gps');
            void startEngine('gps', true);
            showToast(`已连接 ${label}，自动开启 GPS 声浪`);
          } else if (activeProviderRef.current.type === 'demo') {
            setSourceType('gps');
            void startEngine('gps', false);
            showToast(`已连接 ${label}，自动切至 GPS 驾驶`);
          }
        }
      } else {
        setCarPlayPort(null);
        manualStoppedInCarPlayRef.current = false;
        // 无论之前是自动点火还是手动点火，只要开启了“断开自动熄火”且收到 CarPlay/车机断开事件，一律立即熄火！
        if (settingsRef.current.autoStartOnCarPlay && !ev.isInitial && runningRef.current) {
          stopEngine(true);
          showToast('已断开车机音频，引擎自动熄火');
        }
      }
    };

    let readySent = false;
    const pingReady = (force = false) => {
      if (readySent && !force) return;
      const iosBridge = getNativeIosBridge();
      const androidBridge = getNativeAndroidBridge();
      if (iosBridge) {
        try {
          readySent = true;
          iosBridge.postMessage({ cmd: 'ready', autoStop: settingsRef.current.autoStartOnCarPlay });
        } catch {
          readySent = false;
        }
      }
      if (androidBridge) {
        try {
          readySent = true;
          androidBridge.ready(settingsRef.current.autoStartOnCarPlay);
        } catch {
          readySent = false;
        }
      }
    };

    window.__onCarPlayStateChange = handleCarPlay;
    window.__onNativeBridgeReady = () => pingReady(true);
    pingReady(true);
    const t1 = window.setTimeout(() => pingReady(false), 300);
    const t2 = window.setTimeout(() => pingReady(false), 1000);

    return () => {
      window.clearTimeout(t1);
      window.clearTimeout(t2);
      window.__onCarPlayStateChange = undefined;
      window.__onNativeBridgeReady = undefined;
    };
  }, [showToast, startEngine, stopEngine]);

  const handleSourceSwitch = useCallback(
    async (next: TelemetrySourceType) => {
      setSourceType(next);
      if (runningRef.current) {
        await startEngine(next, false);
      } else {
        setStatusText(
          next === 'gps'
            ? 'GPS 驾驶模式（点火后将自动请求定位）'
            : next === 'obd'
              ? '蓝牙 OBD-II 模式（适配宝马 i3 零延迟电门）'
              : '演示模式就绪（点火后按住油门体验）'
        );
      }
    },
    [startEngine]
  );

  // 一键 4.2 秒拉转回火试听
  const handlePreviewCar = useCallback(
    async (car: CarPreset) => {
      setCarId(car.id);
      setSourceType('demo');
      if (!runningRef.current) {
        await startEngine('demo', false);
      } else if (activeProviderRef.current.type !== 'demo') {
        await startEngine('demo', false);
      }
      demoRef.current.triggerAutoPreview();
    },
    [startEngine]
  );

  // 键盘油门/刹车支持（桌面测试极其方便）
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (!runningRef.current || sourceType !== 'demo') return;
      if (e.key === 'ArrowUp' || e.key === 'w' || e.key === 'W') {
        demoRef.current.setThrottle(true);
        setThrottleDown(true);
      } else if (e.key === 'ArrowDown' || e.key === 's' || e.key === 'S') {
        demoRef.current.setBrake(true);
        setBrakeDown(true);
      }
    };
    const onKeyUp = (e: KeyboardEvent) => {
      if (e.key === 'ArrowUp' || e.key === 'w' || e.key === 'W') {
        demoRef.current.setThrottle(false);
        setThrottleDown(false);
      } else if (e.key === 'ArrowDown' || e.key === 's' || e.key === 'S') {
        demoRef.current.setBrake(false);
        setBrakeDown(false);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    window.addEventListener('keyup', onKeyUp);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('keyup', onKeyUp);
    };
  }, [sourceType]);

  // 50Hz 核心引擎主循环 + iOS 锁屏原生后台定时器桥接 (window.__bimmerNativeTick)
  useEffect(() => {
    let lastTick = performance.now();
    let lastUiRender = 0;

    const stepEngine = (dt: number, isNativeBg = false) => {
      if (!runningRef.current || !audioRef.current || !gearboxRef.current) return;
      const now = performance.now();

      const sample = activeProviderRef.current.sample(dt);
      const nextSnap = gearboxRef.current.step(
        sample,
        settingsRef.current,
        dt,
        (strength) => {
          audioRef.current?.triggerPop(strength);
        },
        (strength) => {
          audioRef.current?.triggerShiftThump(strength);
        }
      );

      const { bovFired } = audioRef.current.update(
        nextSnap.rpm,
        nextSnap.load,
        nextSnap.overrun,
        nextSnap.speedKmh,
        dt,
        driveModeRef.current,
        nextSnap.driveState
      );
      if (bovFired) {
        gearboxRef.current.notifyBov();
      }

      // 实车黑匣子 5Hz 录帧（锁屏后台同样持续记录）
      if ((debugModeRef.current || debugRecordingRef.current) && now - lastDebugSampleRef.current >= 200) {
        lastDebugSampleRef.current = now;
        const rawGpsKmh = (sample.rawSpeedMs ?? sample.speedMs) * 3.6;
        const imuH = sample.imuHorizMs2 ?? 0;
        const yaw = sample.yawRate ?? 0;
        const outLvl = audioRef.current.getLastOutputLevel();
        if (debugRecordingRef.current) {
          const relSec = ((now - debugRecStartRef.current) / 1000).toFixed(1);
          const row = `${relSec},${rawGpsKmh.toFixed(1)},${nextSnap.speedKmh.toFixed(1)},${sample.accelMs2.toFixed(2)},${imuH.toFixed(2)},${yaw.toFixed(2)},${Math.round(nextSnap.load * 100)},${Math.round(nextSnap.rpm)},${nextSnap.gear},${nextSnap.driveState ?? ''},${nextSnap.overrun ? 1 : 0},${nextSnap.shifting},${outLvl.toFixed(2)}`;
          debugLogsRef.current.push(row);
          if (debugLogsRef.current.length > 1000) {
            debugLogsRef.current.shift();
          }
        }
        if (!isNativeBg && debugModeRef.current) {
          setDebugLiveLine(
            `GPS ${rawGpsKmh.toFixed(1)}→${nextSnap.speedKmh.toFixed(1)} | ACC ${sample.accelMs2 >= 0 ? '+' : ''}${sample.accelMs2.toFixed(2)} | IMU ${imuH.toFixed(2)} Y${yaw.toFixed(2)} | THR ${Math.round(nextSnap.load * 100)}% | ${Math.round(nextSnap.rpm)}R M${nextSnap.gear} | ${nextSnap.driveState ?? '-'} | LVL ${outLvl.toFixed(2)}`
          );
          if (debugRecordingRef.current) {
            setDebugCount(debugLogsRef.current.length);
          }
        }
      }

      if (nextSnap.speedKmh < 1.5) {
        armedForRunRef.current = true;
        runStartPerfRef.current = null;
        setLiveZeroTo100(null);
      } else if (armedForRunRef.current && runStartPerfRef.current === null && nextSnap.speedKmh >= 2.0 && nextSnap.accelMs2 > 0.8) {
        runStartPerfRef.current = now;
      } else if (runStartPerfRef.current !== null) {
        const elapsed = (now - runStartPerfRef.current) / 1000;
        if (nextSnap.speedKmh >= 100 && !sample.signalLost) {
          setBestZeroTo100((prev) => (prev === null || elapsed < prev ? elapsed : prev));
          setLiveZeroTo100(elapsed);
          armedForRunRef.current = false;
          runStartPerfRef.current = null;
        } else if (sample.signalLost || elapsed > 18 || nextSnap.accelMs2 < -0.5) {
          // 隧道丢信号、超过 18 秒未破百或松油减速，自动取消本次计时避免输出假成绩
          runStartPerfRef.current = null;
          setLiveZeroTo100(null);
        }
      }

      if (!isNativeBg && nextSnap.popTrigger !== lastPopCountRef.current) {
        lastPopCountRef.current = nextSnap.popTrigger;
        setPopFlash(true);
        window.setTimeout(() => setPopFlash(false), 140);
      }

      if (!isNativeBg && now - lastUiRender >= 33) {
        lastUiRender = now;
        setSnap(nextSnap);
        const sampleMsg = audioRef.current.getSampleStatus();
        setStatusText(sampleMsg || activeProviderRef.current.getStatus());
        setAudioState(audioRef.current.getAudioState());
        setUsingSample(audioRef.current.isUsingRealSample());
        if (runStartPerfRef.current !== null) {
          setLiveZeroTo100((now - runStartPerfRef.current) / 1000);
        }
      }
    };

    // 暴露给 iOS / Android 原生后台保活服务定时器，锁屏或切导航时持续同步油门、换挡与声浪
    let lastBgAudioCheck = 0;
    window.__bimmerNativeTick = (dt: number) => {
      const now = performance.now();
      if (now - lastTick < 14) return; // 与前台 setInterval 去重，绝不双倍步进
      const realDt = Math.min(0.12, Math.max(0.01, (now - lastTick) / 1000 || dt || 0.02));
      lastTick = now;
      if (now - lastBgAudioCheck > 900) {
        lastBgAudioCheck = now;
        if (audioRef.current?.getAudioState() === 'suspended') {
          void audioRef.current.resumeIfNeeded();
        }
      }
      stepEngine(realDt, true);
    };

    const timer = window.setInterval(() => {
      const now = performance.now();
      const dt = Math.min(0.08, Math.max(0.005, (now - lastTick) / 1000));
      lastTick = now;
      stepEngine(dt, false);
    }, 20);

    return () => {
      window.clearInterval(timer);
      window.__bimmerNativeTick = undefined;
    };
  }, []);

  const handleToggleDebugRecord = useCallback(() => {
    if (!debugRecordingRef.current) {
      debugLogsRef.current = [];
      debugRecStartRef.current = performance.now();
      setDebugCount(0);
      setDebugRecording(true);
      showToast('黑匣子已开始录制（锁屏后台照常记录，最多 3 分钟）');
    } else {
      setDebugRecording(false);
      setDebugCount(debugLogsRef.current.length);
      showToast(`录制完成，共 ${debugLogsRef.current.length} 帧，点击「复制日志」即可发给 AI`);
    }
  }, [showToast]);

  const handleShareDebugCsv = useCallback(() => {
    const rows = debugLogsRef.current;
    if (rows.length === 0) {
      showToast('暂无录制数据，请先开启黑匣子并点火开一段路');
      return;
    }
    const nowDate = new Date();
    const pad = (n: number) => String(n).padStart(2, '0');
    const stamp = `${pad(nowDate.getMonth() + 1)}${pad(nowDate.getDate())}_${pad(nowDate.getHours())}${pad(nowDate.getMinutes())}`;
    const filename = `BimmerRoar_${preset.id}_${stamp}.csv`;
    const header = `# BimmerRoar v1.6.5 | car=${preset.id} | mode=${driveMode} | vol=${Math.round(settings.volume * 100)}% | frames=${rows.length}\nt,gpsKmh,spdKmh,acc,imuH,yaw,thrPct,rpm,gear,state,overrun,shift,lvl\n`;
    const text = header + rows.join('\n');

    const iosBridge = getNativeIosBridge();
    if (iosBridge) {
      try {
        iosBridge.postMessage({ cmd: 'shareCsv', filename, text });
        showToast('已弹出分享菜单，选「微信 → 文件传输助手」即可发文件！');
        return;
      } catch {
        // 降级
      }
    }
    const androidBridge = getNativeAndroidBridge();
    if (androidBridge?.shareCsv) {
      try {
        if (androidBridge.shareCsv(filename, text)) {
          showToast('已弹出分享菜单，选「微信 → 文件传输助手」即可发文件！');
          return;
        }
      } catch {
        // 降级
      }
    }

    // 桌面浏览器：直接触发 CSV 文件下载
    try {
      const blob = new Blob([text], { type: 'text/csv;charset=utf-8' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = filename;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      URL.revokeObjectURL(url);
      showToast(`已导出 ${filename}`);
    } catch {
      showToast('导出失败，请点击「复制摘要」');
    }
  }, [driveMode, preset.id, settings.volume, showToast]);

  const handleCopyDebugLog = useCallback(async () => {
    const rows = debugLogsRef.current;
    if (rows.length === 0) {
      showToast('暂无录制数据，请先开启黑匣子并点火开一段路');
      return;
    }
    // 微信单条消息限长：复制模式自动抽稀为最近 45 秒 1Hz 精简摘要（约 1500 字永不截断）；全量请点「发微信 CSV」
    const recent = rows.slice(-225);
    const sampled = recent.filter((_, idx) => idx % 5 === 0 || idx === recent.length - 1);
    const header = `# BimmerRoar v1.6.5 (45s摘要) | car=${preset.id} | mode=${driveMode} | vol=${Math.round(settings.volume * 100)}% | rows=${sampled.length}/${rows.length}\nt,gpsKmh,spdKmh,acc,imuH,yaw,thrPct,rpm,gear,state,overrun,shift,lvl\n`;
    const text = header + sampled.join('\n');

    // 1. 优先走 Android / iOS 原生系统剪贴板（100% 绕过 WebView 权限限制，必成功！）
    const androidBridge = getNativeAndroidBridge();
    if (androidBridge?.copyText) {
      try {
        if (androidBridge.copyText(text)) {
          showToast(`已复制 ${rows.length} 帧实车日志，直接去粘贴发送即可！`);
          return;
        }
      } catch {
        // 降级
      }
    }
    const iosBridge = getNativeIosBridge();
    if (iosBridge) {
      try {
        iosBridge.postMessage({ cmd: 'copyText', text });
        showToast(`已复制 ${rows.length} 帧实车日志，直接去粘贴发送即可！`);
        return;
      } catch {
        // 降级
      }
    }

    // 2. Web / 浏览器剪贴板兜底
    try {
      if (navigator.clipboard && navigator.clipboard.writeText) {
        await navigator.clipboard.writeText(text);
        showToast(`已复制 ${rows.length} 帧实车日志，可直接粘贴发送！`);
        return;
      }
    } catch {
      // 降级
    }
    try {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.setAttribute('readonly', '');
      ta.style.position = 'fixed';
      ta.style.top = '0';
      ta.style.left = '0';
      ta.style.width = '1px';
      ta.style.height = '1px';
      document.body.appendChild(ta);
      ta.focus();
      ta.select();
      ta.setSelectionRange(0, text.length);
      const ok = document.execCommand('copy');
      document.body.removeChild(ta);
      showToast(ok ? `已复制 ${rows.length} 帧实车日志，可直接粘贴发送！` : '复制受限，请更新新版客户端');
    } catch {
      showToast('复制失败，请检查系统剪贴板权限');
    }
  }, [driveMode, preset.id, settings.volume, showToast]);

  const toggleFullscreen = useCallback(async () => {
    try {
      if (!document.fullscreenElement) {
        await document.documentElement.requestFullscreen();
        setIsFullscreen(true);
      } else {
        await document.exitFullscreen();
        setIsFullscreen(false);
      }
    } catch {
      showToast('当前设备浏览器不支持全屏切换');
    }
  }, [showToast]);

  return (
    <div className="app-shell">
      {/* 顶部栏 */}
      <header className="top-bar">
        <div className="brand-block">
          <div className="brand-title">
            <span className="brand-m">///</span>
            <strong>BimmerRoar</strong>
          </div>
          <span className="brand-sub">宝马 i3 物理建模声浪</span>
        </div>

        <div className="top-actions">
          <button
            type="button"
            className="icon-btn"
            onClick={() => setBlackoutMode(true)}
            aria-label="暗黑息屏驾驶"
            title="暗黑息屏省电模式"
          >
            <Moon size={18} />
          </button>
          <button
            type="button"
            className="icon-btn"
            onClick={() => setSettingsOpen(true)}
            aria-label="声浪与传感器设置"
          >
            <Settings size={19} />
          </button>
          <button
            type="button"
            className="icon-btn"
            onClick={toggleFullscreen}
            aria-label="全屏"
          >
            {isFullscreen ? <Minimize2 size={19} /> : <Maximize2 size={19} />}
          </button>
        </div>
      </header>

      {/* 状态条 */}
      <div className="status-strip">
        <span className="status-text">
          {carPlayPort ? `[${carPlayPort}] ` : ''}
          {statusText}
        </span>
        {workletActive !== null && (
          <span className={`engine-pill ${usingSample || nativeAudioActive ? 'sample' : workletActive && audioState === 'running' ? 'ok' : 'fallback'}`}>
            {nativeAudioActive
              ? usingSample
                ? '★ 原生实录'
                : '★ 原生引擎'
              : usingSample
                ? '★ 实车原录'
                : workletActive
                  ? '物理内核'
                  : '谐波内核'}{' '}
            · {audioState}
          </span>
        )}
      </div>

      {errorToast && <div className="toast-banner">{errorToast}</div>}

      {/* 实车黑匣子调试监控条（仅开启调试模式后显示） */}
      {debugMode && (
        <div className="debug-bar">
          <div className="debug-metrics">{debugLiveLine}</div>
          <div className="debug-actions">
            <button
              type="button"
              className={`debug-btn ${debugRecording ? 'rec' : ''}`}
              onClick={handleToggleDebugRecord}
            >
              {debugRecording ? '● 停止录制' : '开始录制'}
            </button>
            <button type="button" className="debug-btn" onClick={handleShareDebugCsv}>
              发微信 CSV
            </button>
            <button type="button" className="debug-btn" onClick={() => void handleCopyDebugLog()}>
              复制摘要
            </button>
            <span className="debug-count">
              {debugCount > 0 ? `已录 ${debugCount} 帧 (${(debugCount * 0.2).toFixed(0)}s)` : '5Hz 实时监测'}
            </span>
          </div>
        </div>
      )}

      {/* 主驾驶舱区域 */}
      <main className="cockpit-grid">
        <section className="cockpit-primary">
          <MClusterGauge
            preset={preset}
            snap={snap}
            running={running}
            sourceType={sourceType}
            popFlash={popFlash}
            bestZeroTo100={bestZeroTo100}
            liveZeroTo100={liveZeroTo100}
            zeroTo100Armed={armedForRunRef.current}
          />

          {/* 核心控制栏：数据源 + 驾驶模式 + 点火键 */}
          <div className="control-panel">
            <div className="segmented-row" role="group" aria-label="速度来源">
              <button
                type="button"
                className={`seg-btn ${sourceType === 'demo' ? 'active' : ''}`}
                onClick={() => void handleSourceSwitch('demo')}
              >
                <Gauge size={15} /> 演示试听
              </button>
              <button
                type="button"
                className={`seg-btn ${sourceType === 'gps' ? 'active' : ''}`}
                onClick={() => void handleSourceSwitch('gps')}
              >
                <Navigation size={15} /> GPS 驾驶
              </button>
              <button
                type="button"
                className={`seg-btn ${sourceType === 'obd' ? 'active' : ''}`}
                onClick={() => void handleSourceSwitch('obd')}
              >
                <Bluetooth size={15} /> 蓝牙 OBD
              </button>
            </div>

            <div className="ignition-row">
              <div className="mode-pills" role="group" aria-label="驾驶模式">
                {(
                  [
                    ['eco', '节能'],
                    ['comfort', '舒适'],
                    ['sport', '运动'],
                    ['track', '赛道']
                  ] as const
                ).map(([m, label]) => (
                  <button
                    key={m}
                    type="button"
                    className={`mode-btn ${driveMode === m ? `active mode-${m}` : ''}`}
                    onClick={() => setDriveMode(m)}
                  >
                    {label}
                  </button>
                ))}
              </div>

              <button
                type="button"
                className={`ignition-btn ${running ? 'running' : ''}`}
                onClick={() => (running ? stopEngine() : void startEngine(sourceType, true))}
              >
                <Power size={20} />
                <span>{running ? '熄火 STOP' : '点火 START'}</span>
              </button>
            </div>

            {/* 演示模式专属试车台：踏板 + 定速巡航 + 无级油门滑块 */}
            {sourceType === 'demo' && (
              <>
                <div className="pedal-row">
                  <button
                    type="button"
                    className={`pedal-btn brake ${brakeDown ? 'pressed' : ''}`}
                    onPointerDown={(e) => {
                      e.currentTarget.setPointerCapture(e.pointerId);
                      if (!running) void startEngine('demo', false);
                      demoRef.current.setBrake(true);
                      setCruiseSpeed(null);
                      setManualThrottle(0);
                      setBrakeDown(true);
                    }}
                    onPointerUp={() => {
                      demoRef.current.setBrake(false);
                      setBrakeDown(false);
                    }}
                    onPointerCancel={() => {
                      demoRef.current.setBrake(false);
                      setBrakeDown(false);
                    }}
                  >
                    <strong>刹车</strong>
                    <small>BRAKE · S</small>
                  </button>

                  <button
                    type="button"
                    className="pedal-btn auto-rev"
                    onClick={() => {
                      setCruiseSpeed(null);
                      setManualThrottle(0);
                      void handlePreviewCar(preset);
                    }}
                  >
                    <Flame size={18} />
                    <strong>自动拉转</strong>
                    <small>换挡+回火</small>
                  </button>

                  <button
                    type="button"
                    className={`pedal-btn throttle ${throttleDown ? 'pressed' : ''}`}
                    onPointerDown={(e) => {
                      e.currentTarget.setPointerCapture(e.pointerId);
                      if (!running) void startEngine('demo', false);
                      demoRef.current.setThrottle(true);
                      setThrottleDown(true);
                    }}
                    onPointerUp={() => {
                      demoRef.current.setThrottle(false);
                      setThrottleDown(false);
                    }}
                    onPointerCancel={() => {
                      demoRef.current.setThrottle(false);
                      setThrottleDown(false);
                    }}
                  >
                    <strong>油门</strong>
                    <small>GAS · W</small>
                  </button>
                </div>

                <div className="bench-panel">
                  <div className="cruise-row">
                    <span className="bench-label">定速巡航</span>
                    {[40, 80, 120].map((kmh) => (
                      <button
                        key={kmh}
                        type="button"
                        className={`cruise-chip ${cruiseSpeed === kmh ? 'active' : ''}`}
                        onClick={() => {
                          if (!running) void startEngine('demo', false);
                          const next = cruiseSpeed === kmh ? null : kmh;
                          setCruiseSpeed(next);
                          setManualThrottle(0);
                          demoRef.current.setCruise(next);
                        }}
                      >
                        {kmh} km/h
                      </button>
                    ))}
                    {cruiseSpeed !== null && (
                      <button
                        type="button"
                        className="cruise-chip cancel"
                        onClick={() => {
                          setCruiseSpeed(null);
                          demoRef.current.setCruise(null);
                        }}
                      >
                        解除
                      </button>
                    )}
                  </div>

                  <label className="bench-slider">
                    <span>无级油门 ({Math.round(manualThrottle * 100)}%)</span>
                    <input
                      type="range"
                      min={0}
                      max={1}
                      step={0.02}
                      value={manualThrottle}
                      onChange={(e) => {
                        const v = Number(e.target.value);
                        if (v > 0 && !running) void startEngine('demo', false);
                        setCruiseSpeed(null);
                        setManualThrottle(v);
                        demoRef.current.setManualThrottle(v);
                      }}
                    />
                  </label>
                </div>
              </>
            )}
          </div>
        </section>

        {/* 车型声浪库 */}
        <section className="garage-section">
          <div className="section-head">
            <h2>旗舰声浪库</h2>
            <span>1 款原厂实录 + {CAR_PRESETS.length - 1} 款物理引擎</span>
          </div>
          <div className="car-grid">
            {CAR_PRESETS.map((car) => {
              const selected = car.id === carId;
              return (
                <div
                  key={car.id}
                  className={`car-card ${selected ? 'selected' : ''} ${car.isRecorded ? 'is-recorded' : ''}`}
                  style={{ '--car-accent': car.accent } as React.CSSProperties}
                  onClick={() => setCarId(car.id)}
                  role="button"
                  tabIndex={0}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' || e.key === ' ') setCarId(car.id);
                  }}
                >
                  <div className="car-card-top">
                    <span className={`car-badge ${car.isRecorded ? 'gold' : ''}`}>
                      {car.isRecorded ? `★ ${car.badge}` : car.badge}
                    </span>
                    <button
                      type="button"
                      className="preview-chip"
                      onClick={(e) => {
                        e.stopPropagation();
                        void handlePreviewCar(car);
                      }}
                    >
                      <Play size={11} /> 试听
                    </button>
                  </div>
                  <div className="car-name">{car.name}</div>
                  <div className="car-sub">{car.subtitle}</div>
                </div>
              );
            })}
          </div>
        </section>
      </main>

      {/* 调音与传感器设置弹窗 */}
      {settingsOpen && (
        <div className="modal-backdrop" onClick={() => setSettingsOpen(false)}>
          <div className="modal-sheet" onClick={(e) => e.stopPropagation()}>
            <div className="modal-header">
              <div className="modal-title">
                <Volume2 size={18} />
                <h3>声浪调校 & 宝马 i3 适配设置</h3>
              </div>
              <button type="button" className="icon-btn" onClick={() => setSettingsOpen(false)}>
                <X size={18} />
              </button>
            </div>

            <div className="modal-body">
              <label className="slider-field">
                <div className="field-row">
                  <span>主音量（开汽水音乐时可拉至 140%~200%）</span>
                  <strong>{Math.round(settings.volume * 100)}%</strong>
                </div>
                <input
                  type="range"
                  min={0}
                  max={2}
                  step={0.05}
                  value={settings.volume}
                  onChange={(e) => setSettings((s) => ({ ...s, volume: Number(e.target.value) }))}
                />
              </label>

              <label className="slider-field">
                <div className="field-row">
                  <span>低音炮重低音（宝马座椅低频浑厚度）</span>
                  <strong>{Math.round(settings.subBass * 100)}%</strong>
                </div>
                <input
                  type="range"
                  min={0}
                  max={1}
                  step={0.05}
                  value={settings.subBass}
                  onChange={(e) => setSettings((s) => ({ ...s, subBass: Number(e.target.value) }))}
                />
              </label>

              <label className="slider-field">
                <div className="field-row">
                  <span>声浪激烈程度（油门敏锐度 & 回火密度）</span>
                  <strong>{Math.round(settings.intensity * 100)}%</strong>
                </div>
                <input
                  type="range"
                  min={0}
                  max={1}
                  step={0.05}
                  value={settings.intensity}
                  onChange={(e) => setSettings((s) => ({ ...s, intensity: Number(e.target.value) }))}
                />
              </label>

              <label className="slider-field">
                <div className="field-row">
                  <span>音色风格（低沉浑厚 ↔ 高亢明亮）</span>
                  <strong>{settings.tone > 0 ? `+${settings.tone.toFixed(1)}` : settings.tone.toFixed(1)}</strong>
                </div>
                <input
                  type="range"
                  min={-1}
                  max={1}
                  step={0.1}
                  value={settings.tone}
                  onChange={(e) => setSettings((s) => ({ ...s, tone: Number(e.target.value) }))}
                />
              </label>

              <label className="slider-field">
                <div className="field-row">
                  <span>GPS 车速微调校准</span>
                  <strong>{Math.round(settings.speedCalib * 100)}%</strong>
                </div>
                <input
                  type="range"
                  min={-0.1}
                  max={0.1}
                  step={0.01}
                  value={settings.speedCalib}
                  onChange={(e) => setSettings((s) => ({ ...s, speedCalib: Number(e.target.value) }))}
                />
              </label>

              <div className="toggle-list">
                <label className="toggle-item">
                  <div>
                    <strong>收油回火放炮（Pops & Bangs）</strong>
                    <small>高转升挡与急收油时触发排气管爆裂回火</small>
                  </div>
                  <input
                    type="checkbox"
                    checked={settings.popsEnabled}
                    onChange={(e) => setSettings((s) => ({ ...s, popsEnabled: e.target.checked }))}
                  />
                </label>

                <label className="toggle-item">
                  <div>
                    <strong>随车速自动加音量</strong>
                    <small>30 km/h 以上随车速最高补偿 +5 dB 对抗胎噪</small>
                  </div>
                  <input
                    type="checkbox"
                    checked={settings.speedBoost}
                    onChange={(e) => setSettings((s) => ({ ...s, speedBoost: e.target.checked }))}
                  />
                </label>

                <label className="toggle-item">
                  <div>
                    <strong>手机加速度计惯导融合（推荐）</strong>
                    <small>结合手机 60Hz 加速度传感器缩短 GPS 起步延迟</small>
                  </div>
                  <input
                    type="checkbox"
                    checked={settings.motionFusion}
                    onChange={(e) => setSettings((s) => ({ ...s, motionFusion: e.target.checked }))}
                  />
                </label>

                <label className="toggle-item">
                  <div>
                    <strong>连上 CarPlay / 车载蓝牙自动点火（断开自动熄火）</strong>
                    <small>
                      {currentAudioOutput
                        ? `当前音频输出：${currentAudioOutput}`
                        : '检测到 CarPlay 或车载蓝牙音频连接时自动切 GPS 并开启声浪'}
                    </small>
                  </div>
                  <input
                    type="checkbox"
                    checked={settings.autoStartOnCarPlay}
                    onChange={(e) => setSettings((s) => ({ ...s, autoStartOnCarPlay: e.target.checked }))}
                  />
                </label>

                <label className="toggle-item">
                  <div>
                    <strong>等红灯怠速静音</strong>
                    <small>驻车静止 2 秒后渐隐静音，轻点起步秒恢复</small>
                  </div>
                  <input
                    type="checkbox"
                    checked={settings.idleMute}
                    onChange={(e) => setSettings((s) => ({ ...s, idleMute: e.target.checked }))}
                  />
                </label>

                <label className="toggle-item">
                  <div>
                    <strong>实车黑匣子调试模式（自动录参标定）</strong>
                    <small>开启后点火即自动循环记录最近 3 分钟数据，下车直接点「复制日志」</small>
                  </div>
                  <input
                    type="checkbox"
                    checked={debugMode}
                    onChange={(e) => {
                      const on = e.target.checked;
                      setDebugMode(on);
                      if (on && runningRef.current && !debugRecordingRef.current) {
                        debugLogsRef.current = [];
                        debugRecStartRef.current = performance.now();
                        setDebugCount(0);
                        setDebugRecording(true);
                      } else if (!on) {
                        setDebugRecording(false);
                      }
                    }}
                  />
                </label>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* OLED 纯黑极暗省电驾驶遮罩（防夜间刺眼且永不中断后台同步） */}
      {blackoutMode && (
        <div className="blackout-overlay" onClick={() => setBlackoutMode(false)}>
          <div className="blackout-hud">
            <div className="blackout-speed">{Math.round(snap.speedKmh)}</div>
            <div className="blackout-meta">
              {preset.kind === 'ev-jet' ? 'EV' : `M${snap.gear}`} · {Math.round(snap.rpm)} RPM
            </div>
            <div className="blackout-tip">暗黑省电驾驶中 · 轻触屏幕任意位置退出</div>
          </div>
        </div>
      )}
    </div>
  );
};
