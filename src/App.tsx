import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  Activity,
  Bluetooth,
  Crown,
  Download,
  Flame,
  Gauge,
  Maximize2,
  Minimize2,
  Navigation,
  Power,
  RefreshCw,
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
import { CarCarousel } from './components/CarCarousel';
import { MClusterGauge } from './components/MClusterGauge';
import { SimPedals } from './components/SimPedals';
import { TouchSlider } from './components/TouchSlider';
import { UnlockModal } from './components/UnlockModal';
import {
  applyInviteCode,
  DEFAULT_MONETIZATION_CONFIG,
  fetchRemoteConfig,
  getAccessSummary,
  grantAdReward,
  hasNativeRewardedAdSdk,
  isCarUnlocked,
  isFeatureUnlocked,
  isLocalDevEnvironment,
  isNativeAppShell,
  loadAccessState,
  redeemCardCode,
  resolveApiUrl,
  saveAccessState,
  syncDeviceWithCloud,
  type AccessState,
  type RemoteMonetizationConfig
} from './monetization/accessManager';
import {
  APP_WEB_VERSION,
  checkAppUpdate,
  confirmOtaBootReady,
  formatBytesMb,
  startNativeOtaInstall,
  type UpdateCheckResult
} from './monetization/otaManager';
import { VirtualGearbox } from './physics/VirtualGearbox';
import { nominalPeakAccelFromZeroTo100, type ThrottleLearnProfile } from './physics/ThrottleLearner';
import { CAR_PRESETS } from './presets/cars';
import { BleObdTelemetry } from './telemetry/BleObdTelemetry';
import { DEFAULT_PEDAL_CONFIG, DemoTelemetry, type PedalConfig } from './telemetry/DemoTelemetry';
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
const PEDAL_STORAGE_KEY = 'bimmer-roar-pedal-v1';

function loadSavedPedalConfig(): PedalConfig {
  try {
    const raw = localStorage.getItem(PEDAL_STORAGE_KEY);
    if (!raw) return { ...DEFAULT_PEDAL_CONFIG };
    const parsed = JSON.parse(raw);
    return {
      brakeMaxG: typeof parsed.brakeMaxG === 'number' ? Math.max(0, Math.min(2, parsed.brakeMaxG)) : DEFAULT_PEDAL_CONFIG.brakeMaxG,
      throttleMaxG:
        typeof parsed.throttleMaxG === 'number' ? Math.max(0, Math.min(2, parsed.throttleMaxG)) : DEFAULT_PEDAL_CONFIG.throttleMaxG,
      customThrottle: Boolean(parsed.customThrottle)
    };
  } catch {
    return { ...DEFAULT_PEDAL_CONFIG };
  }
}

const DEFAULT_SETTINGS: AudioSettings = {
  volume: 1.05,
  accelVolume: 1.0,
  coastVolume: 1.0,
  subBass: 0.25,
  intensity: 0.82,
  tone: 0.15,
  popsEnabled: false,
  speedBoost: true,
  idleMute: false,
  motionFusion: true,
  speedCalib: 0,
  autoStartOnCarPlay: true,
  stereoWidth: true,
  carZeroTo100Sec: 5.6,
  adaptiveThrottleLearn: true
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
  const [diagOpen, setDiagOpen] = useState(false);
  const [pedalSettingsOpen, setPedalSettingsOpen] = useState(false);
  const [pedalConfig, setPedalConfig] = useState<PedalConfig>(() => loadSavedPedalConfig());
  const [isFullscreen, setIsFullscreen] = useState(false);
  const [checkingUpdate, setCheckingUpdate] = useState(false);
  const [updateModal, setUpdateModal] = useState<Exclude<UpdateCheckResult, { kind: 'up_to_date' } | { kind: 'error' }> | null>(null);
  const [otaProgress, setOtaProgress] = useState<{ stage: string; percent: number } | null>(null);
  const [otaError, setOtaError] = useState<string | null>(null);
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
  const [learnProfile, setLearnProfile] = useState<ThrottleLearnProfile>({
    learnedPeakMs2: null,
    learnedCruiseMs2: null,
    sampleCount: 0,
    bestZeroTo100Sec: null,
    updatedAt: 0
  });
  const [diagSnap, setDiagSnap] = useState<{
    gpsKmh: number;
    spdKmh: number;
    gpsHz: number;
    accuracyM: number | null;
    lastFixAgeMs: number | null;
    usingNativeGps: boolean;
    usingNativeMotion: boolean;
    imuH: number;
    yaw: number;
    fwdConf: number;
    accelMs2: number;
    maxAccelRef: number;
    thrPct: number;
    rpm: number;
    gear: number;
    driveState: string;
    overrun: boolean;
    outLvl: number;
  }>({
    gpsKmh: 0,
    spdKmh: 0,
    gpsHz: 0,
    accuracyM: null,
    lastFixAgeMs: null,
    usingNativeGps: false,
    usingNativeMotion: false,
    imuH: 0,
    yaw: 0,
    fwdConf: 0,
    accelMs2: 0,
    maxAccelRef: 5.85,
    thrPct: 0,
    rpm: 0,
    gear: 1,
    driveState: 'idle',
    overrun: false,
    outLvl: 0
  });
  const [pedalThrottle, setPedalThrottle] = useState(0);
  const [pedalBrake, setPedalBrake] = useState(0);
  const [cruiseSpeed, setCruiseSpeed] = useState<number | null>(null);

  // 0-100 加速计时
  const [bestZeroTo100, setBestZeroTo100] = useState<number | null>(null);
  const [liveZeroTo100, setLiveZeroTo100] = useState<number | null>(null);
  const runStartPerfRef = useRef<number | null>(null);
  const armedForRunRef = useRef(true);

  const [snap, setSnap] = useState<GearboxSnapshot>(INITIAL_SNAP);

  // 商业化权限状态（激励视频广告解锁为主 + 新客 48h 体验 + 卡密免广告 + 邀请裂变）
  const [monetizationCfg, setMonetizationCfg] = useState<RemoteMonetizationConfig>(DEFAULT_MONETIZATION_CONFIG);
  const [accessState, setAccessState] = useState<AccessState>(() => loadAccessState(DEFAULT_MONETIZATION_CONFIG));
  const [unlockModalOpen, setUnlockModalOpen] = useState(false);
  const [unlockTargetCar, setUnlockTargetCar] = useState<CarPreset | null>(null);
  const [unlockReason, setUnlockReason] = useState<string | null>(null);
  const previewTimerRef = useRef<number | null>(null);
  const lastUnlockedCarRef = useRef<string>(carId);

  const accessSummary = getAccessSummary(accessState, monetizationCfg);

  // 静默拉取云端热控配置 + 同步本机建档与好友助力到账奖励 + OTA 启动健康确认与静默版本检查
  useEffect(() => {
    confirmOtaBootReady();
    void fetchRemoteConfig().then((remote) => {
      setMonetizationCfg(remote);
    });
    void syncDeviceWithCloud(accessState).then((res) => {
      if (!res.synced) return;
      setAccessState(res.state);
      if (res.newInvites > 0) {
        setErrorToast(`🎉 已有 ${res.newInvites} 位车友通过你的邀请加入，已自动加赠 ${res.newInvites * monetizationCfg.inviteBonusDays} 天！`);
      }
    });
    const otaTimer = window.setTimeout(() => {
      void checkAppUpdate().then((res) => {
        if (res.kind === 'ota' || res.kind === 'native') {
          setUpdateModal(res);
        }
      });
    }, 2500);
    return () => window.clearTimeout(otaTimer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // 每次打开通行证弹窗时自动静默刷新一次云端邀请到账状态
  useEffect(() => {
    if (!unlockModalOpen) return;
    void syncDeviceWithCloud(accessState).then((res) => {
      if (!res.synced) return;
      setAccessState(res.state);
      if (res.newInvites > 0) {
        setErrorToast(`🎉 新到账 ${res.newInvites} 位车友邀请奖励（+${res.newInvites * monetizationCfg.inviteBonusDays} 天）！`);
      }
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [unlockModalOpen]);

  // 自动识别分享链接中的 ?inv=BRXXXX 邀请码，好友点开链接即可一键自动领取 3 天，无需手动抄码
  useEffect(() => {
    if (typeof window === 'undefined') return;
    const params = new URLSearchParams(window.location.search);
    const inv = (params.get('inv') || '').trim().toUpperCase();
    if (!/^BR[A-Z0-9]{4}$/.test(inv)) return;
    // 先清理 URL 参数保持地址栏整洁
    params.delete('inv');
    const cleanQuery = params.toString();
    const cleanUrl = `${window.location.pathname}${cleanQuery ? `?${cleanQuery}` : ''}${window.location.hash}`;
    window.history.replaceState(null, '', cleanUrl);

    if (accessState.invitedByCode || inv === accessState.myInviteCode) return;
    void applyInviteCode(inv, accessState, monetizationCfg).then((res) => {
      if (res.ok) {
        setAccessState(res.state);
        setErrorToast(`通过好友邀请（${inv}）进入，已自动获赠 ${monetizationCfg.inviteBonusDays} 天全车解锁！`);
      }
    });
    // 仅首次挂载解析 URL 参数
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // 每分钟刷新一次倒计时显示，确保通行证到期状态实时准确
  const [, setAccessTick] = useState(0);
  useEffect(() => {
    const t = window.setInterval(() => setAccessTick((v) => v + 1), 60000);
    return () => window.clearInterval(t);
  }, []);

  // 清理 15s 试听定时器
  useEffect(() => {
    return () => {
      if (previewTimerRef.current !== null) {
        window.clearTimeout(previewTimerRef.current);
      }
    };
  }, []);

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
  const diagOpenRef = useRef(false);
  const debugRecordingRef = useRef(false);
  const debugLogsRef = useRef<string[]>([]);
  const debugRecStartRef = useRef<number>(0);
  const lastDebugSampleRef = useRef<number>(0);
  const lastDiagRef = useRef(diagSnap);

  debugModeRef.current = debugMode;
  diagOpenRef.current = diagOpen;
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
    setLearnProfile(gearbox.getThrottleLearnProfile());

    return () => {
      audio.dispose();
      gpsRef.current.stop();
      obdRef.current.stop();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // 持久化配置（250ms 防抖，防止拖动滑块时在 iOS 上频繁同步写盘引起卡顿）
  useEffect(() => {
    const timer = window.setTimeout(() => {
      try {
        localStorage.setItem(STORAGE_KEY, JSON.stringify({ carId, mode: driveMode, settings }));
      } catch {
        // 忽略隐私模式存储错误
      }
    }, 250);
    return () => window.clearTimeout(timer);
  }, [carId, driveMode, settings]);

  // 同步并持久化模拟踏板 G 值力度设置（立即生效 + 250ms 防抖写盘）
  useEffect(() => {
    demoRef.current.setPedalConfig(pedalConfig);
    const timer = window.setTimeout(() => {
      try {
        localStorage.setItem(PEDAL_STORAGE_KEY, JSON.stringify(pedalConfig));
      } catch {
        // 忽略隐私模式存储错误
      }
    }, 250);
    return () => window.clearTimeout(timer);
  }, [pedalConfig]);

  // 同步车型、模式、设置到引擎
  const presetNameRef = useRef(preset.name);
  presetNameRef.current = preset.name;
  useEffect(() => {
    audioRef.current?.setPreset(preset);
    gearboxRef.current?.setPreset(preset);
    demoRef.current.setTractorMode(preset.id === 'tractor-195');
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

  // 弹窗打开时锁定底层页面滚动，避免 iOS WKWebView 背后滚动造成 fixed 弹窗命中偏移
  useEffect(() => {
    const anyModal = settingsOpen || diagOpen || pedalSettingsOpen || unlockModalOpen || Boolean(updateModal);
    if (!anyModal) return;
    const prev = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    return () => {
      document.body.style.overflow = prev;
    };
  }, [settingsOpen, diagOpen, pedalSettingsOpen, unlockModalOpen, updateModal]);

  // 页面空闲后静默预下载核心音频采样包（放炮 / 195拖拉机 / BMW i3，总计仅 ~1.2MB），实现切车/点火 0ms 秒播！
  useEffect(() => {
    if (getNativeIosBridge()) return;
    const warmUp = () => {
      const urls = [
        '/worklets/engine-processor.js?v=15',
        '/samples/pops/manifest.json',
        '/samples/tractor_195/manifest.json?v=5',
        '/samples/tractor_195/starter.wav',
        '/samples/tractor_195/on_976.wav',
        '/samples/tractor_195/off_976.wav',
        '/samples/i3_iconic/manifest.json?v=5'
      ];
      urls.forEach((u) => {
        void fetch(u, { priority: 'low' } as RequestInit).catch(() => {});
      });
      void fetch('/samples/pops/manifest.json')
        .then((r) => (r.ok ? r.json() : null))
        .then((m: { files?: string[] } | null) => {
          m?.files?.forEach((f) => void fetch(`/samples/pops/${f}`).catch(() => {}));
        })
        .catch(() => {});
      void fetch('/samples/i3_iconic/manifest.json?v=5')
        .then((r) => (r.ok ? r.json() : null))
        .then((m: { loops?: { file: string }[] } | null) => {
          m?.loops?.forEach((l) => void fetch(`/samples/i3_iconic/${l.file}?v=5`).catch(() => {}));
        })
        .catch(() => {});
      void fetch('/samples/starters/manifest.json')
        .then((r) => (r.ok ? r.json() : null))
        .then((m: { packs?: Record<string, { file: string }> } | null) => {
          if (!m?.packs) return;
          Object.values(m.packs).forEach((pk) => {
            void fetch(`/samples/starters/${pk.file}`, { priority: 'low' } as RequestInit).catch(() => {});
          });
        })
        .catch(() => {});
    };
    const timer = window.setTimeout(() => {
      const ric = (window as unknown as { requestIdleCallback?: (cb: () => void) => void }).requestIdleCallback;
      if (ric) ric(warmUp);
      else warmUp();
    }, 1200);
    return () => window.clearTimeout(timer);
  }, []);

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
    setPedalThrottle(0);
    setPedalBrake(0);
    setCruiseSpeed(null);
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
    window.__onNativeBridgeReady = () => {
      confirmOtaBootReady();
      pingReady(true);
    };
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

  // 选车权限校验：已解锁直接切车；未解锁弹出激励广告解锁通行证弹窗
  const handleSelectCar = useCallback(
    (nextId: string) => {
      if (previewTimerRef.current !== null) {
        window.clearTimeout(previewTimerRef.current);
        previewTimerRef.current = null;
      }
      if (isCarUnlocked(nextId, accessState, monetizationCfg)) {
        lastUnlockedCarRef.current = nextId;
        setCarId(nextId);
        return;
      }
      const target = CAR_PRESETS.find((c) => c.id === nextId) || null;
      setUnlockTargetCar(target);
      setUnlockReason(
        target
          ? hasNativeRewardedAdSdk()
            ? `「${target.name}」为尊享车型，看 1 条激励视频即可解锁全部 27 台车 ${monetizationCfg.adPassHours} 小时`
            : `「${target.name}」为尊享车型，邀请车友立领 ${monetizationCfg.inviteBonusDays} 天全车解锁，或使用 VIP 卡密激活`
          : null
      );
      setUnlockModalOpen(true);
    },
    [accessState, monetizationCfg]
  );

  // 一键试听（已解锁车无限试听；未解锁车免费试听 15 秒，结束后优雅弹出解锁通行证！）
  const handlePreviewCar = useCallback(
    async (car: CarPreset) => {
      if (previewTimerRef.current !== null) {
        window.clearTimeout(previewTimerRef.current);
        previewTimerRef.current = null;
      }
      const unlocked = isCarUnlocked(car.id, accessState, monetizationCfg);
      if (unlocked) {
        lastUnlockedCarRef.current = car.id;
      } else {
        showToast(
          hasNativeRewardedAdSdk()
            ? `正在免费试听「${car.name}」15 秒，听爽后看 1 条广告解锁全车库 24h`
            : `正在免费试听「${car.name}」15 秒，听爽后邀请车友或激活卡密解锁全车库`
        );
      }

      setCarId(car.id);
      setSourceType('demo');
      if (!runningRef.current) {
        await startEngine('demo', true);
      } else if (activeProviderRef.current.type !== 'demo') {
        await startEngine('demo', true);
      } else {
        audioRef.current?.playStarter();
      }
      window.setTimeout(() => {
        demoRef.current.triggerAutoPreview();
      }, 1200);

      if (!unlocked) {
        previewTimerRef.current = window.setTimeout(() => {
          previewTimerRef.current = null;
          const fallbackId = isCarUnlocked(lastUnlockedCarRef.current, accessState, monetizationCfg)
            ? lastUnlockedCarRef.current
            : monetizationCfg.freeCarIds[0] || CAR_PRESETS[0].id;
          setCarId(fallbackId);
          setUnlockTargetCar(car);
          setUnlockReason(
            hasNativeRewardedAdSdk()
              ? `「${car.name}」15 秒试听已结束，看 1 条激励视频即可畅玩全部 27 台车 ${monetizationCfg.adPassHours} 小时！`
              : `「${car.name}」15 秒试听已结束，分享给车友双方各领 ${monetizationCfg.inviteBonusDays} 天，或输入 VIP 卡密畅玩全车库！`
          );
          setUnlockModalOpen(true);
        }, 15000);
      }
    },
    [accessState, monetizationCfg, showToast, startEngine]
  );

  const handleRewardEarned = useCallback(
    (rewardType: 'pass_24h' | 'pass_72h' | 'pops_7d' | 'obd_7d') => {
      const res = grantAdReward(accessState, rewardType, monetizationCfg);
      if (!res.ok) {
        showToast(res.message);
        return { ok: false, message: res.message };
      }
      setAccessState(res.state);
      // 同步上报云端记录（静默不阻塞）
      void fetch(resolveApiUrl('/api/unlock/ad-reward'), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ deviceId: res.state.deviceId, rewardType })
      }).catch(() => {});
      if ((rewardType === 'pass_24h' || rewardType === 'pass_72h') && unlockTargetCar) {
        lastUnlockedCarRef.current = unlockTargetCar.id;
        setCarId(unlockTargetCar.id);
        showToast(`已解锁全车库！已为你切换至 ${unlockTargetCar.name}`);
      } else if (rewardType === 'pops_7d') {
        setSettings((s) => ({ ...s, popsEnabled: true }));
        showToast('回火放炮已开启，解锁 7 天！');
      } else {
        showToast(res.message);
      }
      return { ok: true, message: res.message };
    },
    [accessState, monetizationCfg, showToast, unlockTargetCar]
  );

  const handleRedeemCard = useCallback(
    async (code: string) => {
      const res = await redeemCardCode(code, accessState);
      if (res.ok) {
        setAccessState(res.state);
        if (unlockTargetCar) {
          lastUnlockedCarRef.current = unlockTargetCar.id;
          setCarId(unlockTargetCar.id);
        }
        showToast(res.message);
      }
      return { ok: res.ok, message: res.message };
    },
    [accessState, showToast, unlockTargetCar]
  );

  const handleApplyInvite = useCallback(
    async (code: string) => {
      const res = await applyInviteCode(code, accessState, monetizationCfg);
      if (res.ok) {
        setAccessState(res.state);
        if (unlockTargetCar) {
          lastUnlockedCarRef.current = unlockTargetCar.id;
          setCarId(unlockTargetCar.id);
        }
        showToast(res.message);
      }
      return { ok: res.ok, message: res.message };
    },
    [accessState, monetizationCfg, showToast, unlockTargetCar]
  );

  const handleSyncCloud = useCallback(async () => {
    const res = await syncDeviceWithCloud(accessState);
    if (res.synced) {
      setAccessState(res.state);
      if (res.newInvites > 0) {
        return {
          ok: true,
          message: `🎉 刚刚新到账 ${res.newInvites} 位车友邀请，已为你自动加赠 ${res.newInvites * monetizationCfg.inviteBonusDays} 天！`
        };
      }
      return {
        ok: true,
        message: `云端状态已同步（已成功邀请 ${res.state.inviteCount} 位车友）`
      };
    }
    return { ok: false, message: '当前为离线模式或尚未连接云端服务' };
  }, [accessState, monetizationCfg.inviteBonusDays]);

  const handlePedalThrottle = useCallback(
    (val: number) => {
      if (val > 0.01 && !runningRef.current) void startEngine('demo', false);
      if (val > 0.01) setCruiseSpeed(null);
      setPedalThrottle(val);
      demoRef.current.setThrottleValue(val);
    },
    [startEngine]
  );

  const handlePedalBrake = useCallback(
    (val: number) => {
      if (val > 0.01 && !runningRef.current) void startEngine('demo', false);
      if (val > 0.01) setCruiseSpeed(null);
      setPedalBrake(val);
      demoRef.current.setBrakeValue(val);
    },
    [startEngine]
  );

  const handleOpenPedalSettings = useCallback(() => {
    setPedalSettingsOpen(true);
  }, []);

  const handlePreviewCarSync = useCallback(
    (car: CarPreset) => {
      void handlePreviewCar(car);
    },
    [handlePreviewCar]
  );

  // 键盘油门/刹车与左右切车支持（桌面与车机浏览器操作极度顺手）
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement) return;
      if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
        e.preventDefault();
        const idx = CAR_PRESETS.findIndex((c) => c.id === carId);
        const base = idx >= 0 ? idx : 0;
        const delta = e.key === 'ArrowRight' ? 1 : -1;
        const nextCar = CAR_PRESETS[(base + delta + CAR_PRESETS.length) % CAR_PRESETS.length];
        handleSelectCar(nextCar.id);
        return;
      }
      if (!runningRef.current || sourceType !== 'demo') return;
      if (e.key === 'ArrowUp' || e.key === 'w' || e.key === 'W') {
        e.preventDefault();
        demoRef.current.setThrottleValue(1);
        setPedalThrottle(1);
      } else if (e.key === 'ArrowDown' || e.key === 's' || e.key === 'S') {
        e.preventDefault();
        demoRef.current.setBrakeValue(1);
        setPedalBrake(1);
      }
    };
    const onKeyUp = (e: KeyboardEvent) => {
      if (e.key === 'ArrowUp' || e.key === 'w' || e.key === 'W') {
        demoRef.current.setThrottleValue(0);
        setPedalThrottle(0);
      } else if (e.key === 'ArrowDown' || e.key === 's' || e.key === 'S') {
        demoRef.current.setBrakeValue(0);
        setPedalBrake(0);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    window.addEventListener('keyup', onKeyUp);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('keyup', onKeyUp);
    };
  }, [carId, handleSelectCar, sourceType]);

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

      try {
        const { bovFired, displayRpm } = audioRef.current.update(
          nextSnap.rpm,
          nextSnap.load,
          nextSnap.overrun,
          nextSnap.speedKmh,
          dt,
          driveModeRef.current,
          nextSnap.driveState
        );
        if (displayRpm !== undefined && Number.isFinite(displayRpm)) {
          nextSnap.rpm = displayRpm;
        }
        if (bovFired) {
          gearboxRef.current.notifyBov();
        }
      } catch {
        // 绝不因单帧音频异常阻断仪表盘实时渲染
      }

      // 实车黑匣子 + 实时诊断 5Hz 录帧（锁屏后台同样持续记录，黑匣子直连诊断指标一眼看全！）
      if (
        (debugModeRef.current || debugRecordingRef.current || diagOpenRef.current) &&
        now - lastDebugSampleRef.current >= 200
      ) {
        lastDebugSampleRef.current = now;
        const rawGpsKmh = (sample.rawSpeedMs ?? sample.speedMs) * 3.6;
        const imuH = sample.imuHorizMs2 ?? 0;
        const yaw = sample.yawRate ?? 0;
        const outLvl = audioRef.current.getLastOutputLevel();
        const gpsHz = sample.gpsHz ?? 0;
        const accM = sample.accuracyMeters !== undefined && Number.isFinite(sample.accuracyMeters) ? Math.round(sample.accuracyMeters) : -1;
        const fwdConf = sample.fwdConfidence ?? 0;
        const maxAccelRef = nextSnap.maxAccelRef ?? 5.85;
        const latestDiag = {
          gpsKmh: rawGpsKmh,
          spdKmh: nextSnap.speedKmh,
          gpsHz,
          accuracyM: accM >= 0 ? accM : null,
          lastFixAgeMs: sample.lastFixAgeMs ?? null,
          usingNativeGps: Boolean(sample.usingNativeGps),
          usingNativeMotion: Boolean(sample.usingNativeMotion),
          imuH,
          yaw,
          fwdConf,
          accelMs2: sample.accelMs2,
          maxAccelRef,
          thrPct: Math.round(nextSnap.load * 100),
          rpm: Math.round(nextSnap.rpm),
          gear: nextSnap.gear,
          driveState: nextSnap.driveState ?? 'idle',
          overrun: nextSnap.overrun,
          outLvl
        };
        lastDiagRef.current = latestDiag;

        if (debugRecordingRef.current) {
          const relSec = ((now - debugRecStartRef.current) / 1000).toFixed(1);
          const row = `${relSec},${rawGpsKmh.toFixed(1)},${nextSnap.speedKmh.toFixed(1)},${sample.accelMs2.toFixed(2)},${imuH.toFixed(2)},${yaw.toFixed(2)},${latestDiag.thrPct},${latestDiag.rpm},${nextSnap.gear},${latestDiag.driveState},${nextSnap.overrun ? 1 : 0},${nextSnap.shifting},${outLvl.toFixed(2)},${gpsHz.toFixed(2)},${accM},${fwdConf.toFixed(1)},${maxAccelRef.toFixed(2)}`;
          debugLogsRef.current.push(row);
          if (debugLogsRef.current.length > 1000) {
            debugLogsRef.current.shift();
          }
        }
        if (!isNativeBg) {
          if (diagOpenRef.current) {
            setDiagSnap(latestDiag);
            if (gearboxRef.current) {
              setLearnProfile(gearboxRef.current.getThrottleLearnProfile());
            }
          }
          if (debugModeRef.current) {
            setDebugLiveLine(
              `GPS ${rawGpsKmh.toFixed(1)}→${nextSnap.speedKmh.toFixed(1)} (${gpsHz.toFixed(1)}Hz ±${accM >= 0 ? accM : '-'}m) | ACC ${sample.accelMs2 >= 0 ? '+' : ''}${sample.accelMs2.toFixed(2)}/${maxAccelRef.toFixed(1)} | IMU ${imuH.toFixed(2)} L${fwdConf.toFixed(1)} | THR ${latestDiag.thrPct}% | ${latestDiag.rpm}R M${nextSnap.gear} | ${latestDiag.driveState} | LVL ${outLvl.toFixed(2)}`
            );
          }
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
          gearboxRef.current?.recordZeroTo100(elapsed);
          if (gearboxRef.current) {
            setLearnProfile(gearboxRef.current.getThrottleLearnProfile());
          }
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
    const lp = gearboxRef.current?.getThrottleLearnProfile();
    const d = lastDiagRef.current;
    const engineTag = nativeAudioActive ? 'native' : workletActive ? 'worklet' : 'harmonic';
    const header = `# BimmerRoar v${APP_WEB_VERSION} | car=${preset.id} | mode=${driveMode} | vol=${Math.round(settings.volume * 100)}% | src=${sourceType} | car0100=${(settings.carZeroTo100Sec ?? 5.6).toFixed(1)}s | learnPeak=${lp?.learnedPeakMs2 ? lp.learnedPeakMs2.toFixed(2) : '-'} (n=${lp?.sampleCount ?? 0}) | audio=${engineTag}:${audioState} | out=${currentAudioOutput || 'default'} | gps=${d.usingNativeGps ? 'native' : 'web'}:${d.gpsHz.toFixed(2)}Hz ±${d.accuracyM ?? '-'}m | imu=${d.usingNativeMotion ? 'native' : 'web'} lock=${d.fwdConf.toFixed(1)} | frames=${rows.length}\nt,gpsKmh,spdKmh,acc,imuH,yaw,thrPct,rpm,gear,state,overrun,shift,lvl,gpsHz,accM,lock,maxA\n`;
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
    const lp = gearboxRef.current?.getThrottleLearnProfile();
    const d = lastDiagRef.current;
    const engineTag = nativeAudioActive ? 'native' : workletActive ? 'worklet' : 'harmonic';
    const header = `# BimmerRoar v${APP_WEB_VERSION} (诊断+45s摘要) | car=${preset.id} | mode=${driveMode} | vol=${Math.round(settings.volume * 100)}% | car0100=${(settings.carZeroTo100Sec ?? 5.6).toFixed(1)}s | learn=${lp?.learnedPeakMs2 ? lp.learnedPeakMs2.toFixed(2) : '-'}(n=${lp?.sampleCount ?? 0}) | audio=${engineTag}:${audioState} | gps=${d.usingNativeGps ? 'native' : 'web'}:${d.gpsHz.toFixed(2)}Hz ±${d.accuracyM ?? '-'}m | imu=${d.usingNativeMotion ? 'native' : 'web'} lock=${d.fwdConf.toFixed(1)} | rows=${sampled.length}/${rows.length}\nt,gpsKmh,spdKmh,acc,imuH,yaw,thrPct,rpm,gear,state,overrun,shift,lvl,gpsHz,accM,lock,maxA\n`;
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

  const handleManualCheckUpdate = useCallback(async () => {
    if (checkingUpdate) return;
    setCheckingUpdate(true);
    setOtaError(null);
    const res = await checkAppUpdate();
    setCheckingUpdate(false);
    if (res.kind === 'up_to_date') {
      showToast(`当前已是最新版本（v${APP_WEB_VERSION}）`);
      return;
    }
    if (res.kind === 'error') {
      showToast(res.message);
      return;
    }
    setSettingsOpen(false);
    setUpdateModal(res);
  }, [checkingUpdate, showToast]);

  const handleConfirmUpdateAction = useCallback(() => {
    if (!updateModal) return;
    if (updateModal.kind === 'web_reload') {
      window.location.reload();
      return;
    }
    if (updateModal.kind === 'native') {
      if (updateModal.remote.nativeDownloadUrl) {
        window.open(updateModal.remote.nativeDownloadUrl, '_blank', 'noopener,noreferrer');
      } else {
        showToast(`请私信抖音 ${updateModal.remote.contactDouyin || '364457908'} 获取最新原生安装包`);
      }
      return;
    }
    // 免重装原生 OTA 热更新
    setOtaError(null);
    setOtaProgress({ stage: 'downloading', percent: 8 });
    const started = startNativeOtaInstall(updateModal.remote, (ev) => {
      if (ev.type === 'progress') {
        setOtaProgress({ stage: ev.stage || 'downloading', percent: ev.percent ?? 10 });
      } else if (ev.type === 'error') {
        setOtaProgress(null);
        setOtaError(ev.message || '更新失败，请稍后重试');
      }
    });
    if (!started) {
      setOtaProgress(null);
      setOtaError('当前客户端不支持内置热更，请下载最新安装包');
    }
  }, [showToast, updateModal]);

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
          <span className="brand-sub">物理建模声浪驾驶舱 · 8套真车专属仪表 · Web & App 双端直驱</span>
        </div>

        <div className="top-actions">
          <button
            type="button"
            className={`pass-pill ${accessSummary.isVip ? 'vip' : accessSummary.hasFullAccess ? 'active' : 'locked'}`}
            onClick={() => {
              setUnlockTargetCar(null);
              setUnlockReason(null);
              setUnlockModalOpen(true);
            }}
          >
            <Crown size={14} />
            <span>{accessSummary.label}</span>
          </button>
          <button
            type="button"
            className="icon-btn"
            onClick={() => {
              if (gearboxRef.current) {
                setLearnProfile(gearboxRef.current.getThrottleLearnProfile());
              }
              setDiagOpen(true);
            }}
            aria-label="GPS与声浪实时诊断"
            title="GPS 与声浪实时诊断"
          >
            <Activity size={19} />
          </button>
          <button
            type="button"
            className="icon-btn"
            onClick={() => {
              if (gearboxRef.current) {
                setLearnProfile(gearboxRef.current.getThrottleLearnProfile());
              }
              setSettingsOpen(true);
            }}
            aria-label="声浪与传感器设置"
          >
            <Settings size={19} />
          </button>
          {!isNativeAppShell() && (
            <button
              type="button"
              className="icon-btn"
              onClick={toggleFullscreen}
              aria-label="全屏"
            >
              {isFullscreen ? <Minimize2 size={19} /> : <Maximize2 size={19} />}
            </button>
          )}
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
              <div className="demo-console-bar">
                <div className="demo-quick-col">
                  <button
                    type="button"
                    className="auto-rev-compact"
                    onClick={() => {
                      setCruiseSpeed(null);
                      setPedalThrottle(0);
                      setPedalBrake(0);
                      void handlePreviewCar(preset);
                    }}
                  >
                    <Flame size={15} />
                    <span>自动拉转试听</span>
                    <small>换挡+回火</small>
                  </button>

                  <div className="cruise-row">
                    <span className="bench-label">定速</span>
                    {[40, 80, 120].map((kmh) => (
                      <button
                        key={kmh}
                        type="button"
                        className={`cruise-chip ${cruiseSpeed === kmh ? 'active' : ''}`}
                        onClick={() => {
                          if (!running) void startEngine('demo', false);
                          const next = cruiseSpeed === kmh ? null : kmh;
                          setCruiseSpeed(next);
                          demoRef.current.setCruise(next);
                        }}
                      >
                        {kmh}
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
                  <div className="pedal-hint-text">按住或上下滑动踏板无级控制 · 键盘 W / S</div>
                </div>

                <SimPedals
                  throttle={pedalThrottle}
                  brake={pedalBrake}
                  onThrottleChange={handlePedalThrottle}
                  onBrakeChange={handlePedalBrake}
                  onOpenSettings={handleOpenPedalSettings}
                />
              </div>
            )}
          </div>
        </section>

        {/* 横向图片卡片滑动声浪车库（React.memo 隔离，30fps 仪表刷新零重绘！） */}
        <CarCarousel
          cars={CAR_PRESETS}
          selectedId={carId}
          hasFullAccess={accessSummary.hasFullAccess}
          freeCarIds={monetizationCfg.freeCarIds}
          onSelect={handleSelectCar}
          onPreview={handlePreviewCarSync}
        />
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
              <div className="slider-field">
                <div className="field-row">
                  <span>主音量（开汽水音乐时可拉至 140%~200%）</span>
                  <strong>{Math.round(settings.volume * 100)}%</strong>
                </div>
                <TouchSlider
                  ariaLabel="主音量"
                  min={0}
                  max={2}
                  step={0.05}
                  value={settings.volume}
                  onChange={(v) => setSettings((s) => ({ ...s, volume: v }))}
                />
              </div>

              <div className="slider-field">
                <div className="field-row">
                  <span>加油声浪音量（踩油门加速响度）</span>
                  <strong>{Math.round((settings.accelVolume ?? 1) * 100)}%</strong>
                </div>
                <TouchSlider
                  ariaLabel="加油声浪音量"
                  min={0.2}
                  max={1.6}
                  step={0.05}
                  value={settings.accelVolume ?? 1}
                  onChange={(v) => setSettings((s) => ({ ...s, accelVolume: v }))}
                />
              </div>

              <div className="slider-field">
                <div className="field-row">
                  <span>收油滑行音量（松油减速反拖响度，0% 为滑行静音）</span>
                  <strong>{Math.round((settings.coastVolume ?? 1) * 100)}%</strong>
                </div>
                <TouchSlider
                  ariaLabel="收油滑行音量"
                  min={0}
                  max={1.6}
                  step={0.05}
                  value={settings.coastVolume ?? 1}
                  onChange={(v) => setSettings((s) => ({ ...s, coastVolume: v }))}
                />
              </div>

              <div className="slider-field">
                <div className="field-row">
                  <span>低音炮重低音（宝马座椅低频浑厚度）</span>
                  <strong>{Math.round(settings.subBass * 100)}%</strong>
                </div>
                <TouchSlider
                  ariaLabel="低音炮重低音"
                  min={0}
                  max={1}
                  step={0.05}
                  value={settings.subBass}
                  onChange={(v) => setSettings((s) => ({ ...s, subBass: v }))}
                />
              </div>

              <div className="slider-field">
                <div className="field-row">
                  <span>声浪激烈程度（油门敏锐度 & 回火密度）</span>
                  <strong>{Math.round(settings.intensity * 100)}%</strong>
                </div>
                <TouchSlider
                  ariaLabel="声浪激烈程度"
                  min={0}
                  max={1}
                  step={0.05}
                  value={settings.intensity}
                  onChange={(v) => setSettings((s) => ({ ...s, intensity: v }))}
                />
              </div>

              <div className="slider-field">
                <div className="field-row">
                  <span>音色风格（低沉浑厚 ↔ 高亢明亮）</span>
                  <strong>{settings.tone > 0 ? `+${settings.tone.toFixed(1)}` : settings.tone.toFixed(1)}</strong>
                </div>
                <TouchSlider
                  ariaLabel="音色风格"
                  min={-1}
                  max={1}
                  step={0.1}
                  value={settings.tone}
                  onChange={(v) => setSettings((s) => ({ ...s, tone: v }))}
                />
              </div>

              <div className="slider-field">
                <div className="field-row">
                  <span>GPS 车速微调校准</span>
                  <strong>{Math.round(settings.speedCalib * 100)}%</strong>
                </div>
                <TouchSlider
                  ariaLabel="GPS 车速微调校准"
                  min={-0.1}
                  max={0.1}
                  step={0.01}
                  value={settings.speedCalib}
                  onChange={(v) => setSettings((s) => ({ ...s, speedCalib: v }))}
                />
              </div>

              <div className="calib-card">
                <div className="field-row">
                  <span>本车 0-100 km/h 动力标定（感知油门深浅控音量）</span>
                  <strong>{(settings.carZeroTo100Sec ?? 5.6).toFixed(1)} 秒</strong>
                </div>
                <div className="calib-preset-row">
                  {[
                    { label: '家用 10s', val: 10.0 },
                    { label: '舒适 7.5s', val: 7.5 },
                    { label: '宝马i3 5.6s', val: 5.6 },
                    { label: '性能 4.2s', val: 4.2 },
                    { label: '狂暴 3.0s', val: 3.0 }
                  ].map((item) => (
                    <button
                      key={item.val}
                      type="button"
                      className={`calib-chip ${Math.abs((settings.carZeroTo100Sec ?? 5.6) - item.val) < 0.15 ? 'active' : ''}`}
                      onClick={() => setSettings((s) => ({ ...s, carZeroTo100Sec: item.val }))}
                    >
                      {item.label}
                    </button>
                  ))}
                </div>
                <TouchSlider
                  ariaLabel="本车零百加速秒数"
                  min={2.5}
                  max={14}
                  step={0.1}
                  value={settings.carZeroTo100Sec ?? 5.6}
                  onChange={(v) => setSettings((s) => ({ ...s, carZeroTo100Sec: Number(v.toFixed(1)) }))}
                />
                <div className="calib-meta-row">
                  <small>
                    理论起步满油基准 {nominalPeakAccelFromZeroTo100(settings.carZeroTo100Sec ?? 5.6).toFixed(1)} m/s²
                    {learnProfile.sampleCount > 0 && learnProfile.learnedPeakMs2
                      ? ` · 已静默学习 ${learnProfile.sampleCount} 段加速（实测峰值 ${learnProfile.learnedPeakMs2.toFixed(1)} m/s²${learnProfile.bestZeroTo100Sec ? ` · 最快破百 ${learnProfile.bestZeroTo100Sec}s` : ''}）`
                      : ' · 缓踩轻柔克制、码表快攀自动咆哮'}
                  </small>
                  {learnProfile.sampleCount > 0 && (
                    <button
                      type="button"
                      className="invite-sync-btn"
                      onClick={() => {
                        const cleared = gearboxRef.current?.resetThrottleLearn();
                        if (cleared) setLearnProfile(cleared);
                        showToast('已重置行车动力自学习数据');
                      }}
                    >
                      重置学习
                    </button>
                  )}
                </div>
              </div>

              <div className="toggle-list">
                <label className="toggle-item">
                  <div>
                    <strong>收油回火放炮（Pops & Bangs）</strong>
                    <small>高转升挡与急收油时触发排气管爆裂回火</small>
                  </div>
                  <input
                    type="checkbox"
                    checked={settings.popsEnabled}
                    onChange={(e) => {
                      const nextOn = e.target.checked;
                      if (nextOn && !isFeatureUnlocked('pops', accessState, monetizationCfg)) {
                        setSettingsOpen(false);
                        setUnlockTargetCar(null);
                        setUnlockReason(
                          hasNativeRewardedAdSdk()
                            ? '「收油回火放炮（Pops & Bangs）」可看 1 条激励视频免费解锁 7 天！'
                            : '「收油回火放炮（Pops & Bangs）」为尊享特效，分享邀请车友立领 3 天或激活卡密即可畅享！'
                        );
                        setUnlockModalOpen(true);
                        return;
                      }
                      setSettings((s) => ({ ...s, popsEnabled: nextOn }));
                    }}
                  />
                </label>

                <label className="toggle-item">
                  <div>
                    <strong>座舱立体声声场宽化（推荐）</strong>
                    <small>320Hz 以上微延迟立体扩散，低频保单声道不抵消低音炮</small>
                  </div>
                  <input
                    type="checkbox"
                    checked={settings.stereoWidth !== false}
                    onChange={(e) => setSettings((s) => ({ ...s, stereoWidth: e.target.checked }))}
                  />
                </label>

                <label className="toggle-item">
                  <div>
                    <strong>随车速自动加音量</strong>
                    <small>30 km/h 以上随车速最高补偿 +6 dB 对抗胎噪，收油保留反拖质感</small>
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

                {isLocalDevEnvironment() && (
                  <label className="toggle-item">
                    <div>
                      <strong>模拟新客试用已到期（仅本地开发可见）</strong>
                      <small>开启后可立即测试锁车角标、15 秒试听、邀请裂变与卡密激活完整流程</small>
                    </div>
                    <input
                      type="checkbox"
                      checked={!accessSummary.hasFullAccess}
                      onChange={(e) => {
                        const expire = e.target.checked;
                        const now = Date.now();
                        const next: AccessState = expire
                          ? { ...accessState, trialUntil: now - 1000, adPassUntil: 0, vipType: 'none', vipUntil: 0 }
                          : { ...accessState, trialUntil: now + monetizationCfg.trialHours * 3600000 };
                        saveAccessState(next);
                        setAccessState(next);
                        if (expire && !monetizationCfg.freeCarIds.includes(carId)) {
                          setCarId(monetizationCfg.freeCarIds[0] || CAR_PRESETS[0].id);
                        }
                        showToast(expire ? '已切换为「试用已到期」免费态，可体验裂变与卡密解锁流程' : '已恢复 48 小时全车体验');
                      }}
                    />
                  </label>
                )}

                <label className="toggle-item">
                  <div>
                    <strong>行车静默自学习油门深浅（推荐）</strong>
                    <small>日常驾驶自动根据本车真实加速幅度微调轻踩与大油门音量曲线</small>
                  </div>
                  <input
                    type="checkbox"
                    checked={settings.adaptiveThrottleLearn !== false}
                    onChange={(e) => setSettings((s) => ({ ...s, adaptiveThrottleLearn: e.target.checked }))}
                  />
                </label>

                <label className="toggle-item">
                  <div>
                    <strong>实车黑匣子调试模式（自动录参标定）</strong>
                    <small>开启后点火即自动循环记录最近 3 分钟数据（已含 GPS 刷新率/误差/锁向诊断列）</small>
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

                <div className="ota-update-card">
                  <div>
                    <strong>GPS 与声浪实时诊断（直连黑匣子）</strong>
                    <small>1 秒排查 GPS 刷新率、误差、惯导锁向与声音通道并导出 CSV</small>
                  </div>
                  <button
                    type="button"
                    className="unlock-chip-btn"
                    onClick={() => {
                      setSettingsOpen(false);
                      setDiagOpen(true);
                    }}
                  >
                    <Activity size={13} />
                    打开诊断
                  </button>
                </div>

                <div className="ota-update-card">
                  <div>
                    <strong>软件版本更新通道（当前 v{APP_WEB_VERSION}）</strong>
                    <small>支持免卸载免重装一键热更新声浪、车型与界面</small>
                  </div>
                  <button
                    type="button"
                    className="unlock-chip-btn"
                    disabled={checkingUpdate}
                    onClick={() => void handleManualCheckUpdate()}
                  >
                    <RefreshCw size={13} />
                    {checkingUpdate ? '检查中…' : '检查更新'}
                  </button>
                </div>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* GPS 与声浪实时诊断弹窗（已全面接入黑匣子：诊断数据与逐帧日志一键导出） */}
      {diagOpen && (
        <div className="modal-backdrop" onClick={() => setDiagOpen(false)}>
          <div className="modal-sheet unlock-modal" onClick={(e) => e.stopPropagation()}>
            <div className="modal-header">
              <div className="modal-title">
                <Activity size={18} color="#38bdf8" />
                <h3>GPS 与声浪实时诊断 · 黑匣子</h3>
              </div>
              <button type="button" className="icon-btn" onClick={() => setDiagOpen(false)} aria-label="关闭">
                <X size={18} />
              </button>
            </div>

            <div className="modal-body">
              {(() => {
                const gpsOk = running && sourceType === 'gps' && diagSnap.lastFixAgeMs !== null && diagSnap.lastFixAgeMs < 3500;
                const gpsSlow = gpsOk && diagSnap.gpsHz > 0 && diagSnap.gpsHz < 0.7;
                const gpsFuzzy = gpsOk && diagSnap.accuracyM !== null && diagSnap.accuracyM > 30;
                const audioOk = running && (nativeAudioActive || audioState === 'running');
                const verdict = !running
                  ? { cls: 'warn', title: '尚未点火运行', sub: '请先切到「GPS 驾驶」并点击点火，开动一小段即可查看完整定位与惯导数据。' }
                  : sourceType !== 'gps'
                    ? { cls: 'warn', title: `当前处于 ${sourceType === 'demo' ? '演示试听' : 'OBD'} 模式`, sub: '如需排查实车 GPS 延迟，请切至「GPS 驾驶」模式上路检测。' }
                    : !gpsOk
                      ? { cls: 'err', title: '未收到有效 GPS 车速信号', sub: '请检查手机系统定位权限是否开启「精确位置」，并移步室外避开地库或厚金属隔热膜。' }
                      : gpsFuzzy || gpsSlow
                        ? { cls: 'warn', title: 'GPS 信号偏弱或刷新偏慢', sub: `当前 ${diagSnap.gpsHz.toFixed(2)} Hz / 误差 ±${diagSnap.accuracyM ?? '-'}m，可能引起起步滞后；请确认已开启精确位置且手机靠近前挡。` }
                        : { cls: 'ok', title: 'GPS + 声浪链路状态优秀', sub: `${diagSnap.usingNativeGps ? '原生卫星 GPS' : '网页 GPS'} ${diagSnap.gpsHz.toFixed(2)} Hz · 惯导${diagSnap.fwdConf >= 1.5 ? '已锁定车头方向（~200ms 响应）' : '行驶直线加速 2 秒即可锁定方向'}` };

                return (
                  <>
                    <div className={`diag-banner ${verdict.cls}`}>
                      <strong>{verdict.title}</strong>
                      <small>{verdict.sub}</small>
                    </div>

                    <div className="diag-grid">
                      <div className="diag-cell">
                        <span>车速获取（原GPS → 融合）</span>
                        <strong>{diagSnap.gpsKmh.toFixed(1)} → {diagSnap.spdKmh.toFixed(1)} km/h</strong>
                        <small>{diagSnap.usingNativeGps ? '原生卫星通道' : sourceType === 'gps' ? '浏览器定位' : '非 GPS 模式'}</small>
                      </div>
                      <div className="diag-cell">
                        <span>GPS 刷新速度 / 距上帧</span>
                        <strong>{diagSnap.gpsHz > 0 ? `${diagSnap.gpsHz.toFixed(2)} Hz` : '统计中'}</strong>
                        <small>{diagSnap.lastFixAgeMs !== null ? `上次更新 ${(diagSnap.lastFixAgeMs / 1000).toFixed(1)}s 前` : '等待首次定位'}</small>
                      </div>
                      <div className="diag-cell">
                        <span>定位误差精度</span>
                        <strong>{diagSnap.accuracyM !== null ? `±${diagSnap.accuracyM} m` : '待确认'}</strong>
                        <small>{diagSnap.accuracyM !== null ? (diagSnap.accuracyM <= 15 ? '卫星锁定极佳' : diagSnap.accuracyM <= 35 ? '信号一般' : '偏弱/疑似模糊定位') : '等待定位'}</small>
                      </div>
                      <div className="diag-cell">
                        <span>50Hz 惯导 & 车头锁向</span>
                        <strong>{diagSnap.usingNativeMotion ? (diagSnap.fwdConf >= 1.5 ? `已锁定 (${diagSnap.fwdConf.toFixed(1)})` : `学习中 (${diagSnap.fwdConf.toFixed(1)})`) : '未接入原生惯导'}</strong>
                        <small>IMU {diagSnap.imuH.toFixed(2)} m/s² · 转向 {diagSnap.yaw.toFixed(2)}</small>
                      </div>
                      <div className="diag-cell">
                        <span>相对油门深浅 / 满油基准</span>
                        <strong>{diagSnap.thrPct}% · {diagSnap.maxAccelRef.toFixed(1)} m/s²</strong>
                        <small>本车 {(settings.carZeroTo100Sec ?? 5.6).toFixed(1)}s 破百 · 已学 {learnProfile.sampleCount} 段</small>
                      </div>
                      <div className="diag-cell">
                        <span>声音播放与实时电平</span>
                        <strong>{audioOk ? `正常 (${diagSnap.outLvl.toFixed(2)})` : audioState}</strong>
                        <small>{nativeAudioActive ? '原生 AVAudio' : workletActive ? '物理 Worklet' : '谐波内核'} · {currentAudioOutput || '默认输出'}</small>
                      </div>
                    </div>

                    <div className="diag-blackbox-box">
                      <div className="diag-blackbox-head">
                        <div>
                          <strong>黑匣子联动记录（含 GPS Hz / 精度 / 锁向 / 满油基准）</strong>
                          <small>
                            {debugRecording
                              ? `正在后台 5Hz 录制 · 已录 ${debugCount} 帧 (${(debugCount * 0.2).toFixed(0)}s)`
                              : debugCount > 0
                                ? `已缓存 ${debugCount} 帧实车诊断日志，可直接发微信分析`
                                : '点击下方开始录制后开 1 分钟，停车一键发 CSV 即可精准调校'}
                          </small>
                        </div>
                      </div>
                      <div className="diag-actions-row">
                        <button
                          type="button"
                          className={`debug-btn ${debugRecording ? 'rec' : ''}`}
                          onClick={() => {
                            if (!debugMode) setDebugMode(true);
                            handleToggleDebugRecord();
                          }}
                        >
                          {debugRecording ? '● 停止录制' : '开始黑匣子录参'}
                        </button>
                        <button type="button" className="debug-btn" onClick={handleShareDebugCsv}>
                          发微信 CSV
                        </button>
                        <button type="button" className="debug-btn" onClick={() => void handleCopyDebugLog()}>
                          复制诊断摘要
                        </button>
                      </div>
                    </div>
                  </>
                );
              })()}
            </div>
          </div>
        </div>
      )}

      {/* 模拟踏板力度设置弹窗（可独立调刹车 G 值 & 油门最大加速度 G 值） */}
      {pedalSettingsOpen && (
        <div className="modal-backdrop" onClick={() => setPedalSettingsOpen(false)}>
          <div className="modal-sheet pedal-modal" onClick={(e) => e.stopPropagation()}>
            <div className="modal-header">
              <div className="modal-title">
                <h3 className="pedal-modal-title">模拟踏板设置</h3>
              </div>
              <button type="button" className="icon-btn" onClick={() => setPedalSettingsOpen(false)}>
                <X size={18} />
              </button>
            </div>

            <div className="modal-body">
              <div className="slider-field pedal-slider-gold">
                <div className="field-row">
                  <span className="pedal-field-name">刹车力度</span>
                  <strong className="pedal-g-readout">{pedalConfig.brakeMaxG.toFixed(2)} G</strong>
                </div>
                <TouchSlider
                  ariaLabel="刹车力度"
                  min={0}
                  max={2}
                  step={0.01}
                  value={pedalConfig.brakeMaxG}
                  onChange={(v) => setPedalConfig((c) => ({ ...c, brakeMaxG: v }))}
                />
                <div className="pedal-scale-row">
                  <span>0 G</span>
                  <span>1 G</span>
                  <span>2 G</span>
                </div>
                <p className="pedal-field-desc">满行程的模拟制动力；0 G 不施加踏板制动。</p>
              </div>

              <div className="slider-field pedal-slider-gold">
                <div className="field-row">
                  <span className="pedal-field-name">油门最大加速度</span>
                  <strong className="pedal-g-readout">
                    {(pedalConfig.customThrottle ? pedalConfig.throttleMaxG : preset.id === 'tractor-195' ? 0.3 : pedalConfig.throttleMaxG).toFixed(2)}{' '}
                    G
                  </strong>
                </div>
                <TouchSlider
                  ariaLabel="油门最大加速度"
                  min={0}
                  max={2}
                  step={0.01}
                  value={pedalConfig.customThrottle ? pedalConfig.throttleMaxG : preset.id === 'tractor-195' ? 0.3 : pedalConfig.throttleMaxG}
                  onChange={(v) => setPedalConfig((c) => ({ ...c, throttleMaxG: v, customThrottle: true }))}
                />
                <div className="pedal-scale-row">
                  <span>0 G</span>
                  <span>1 G</span>
                  <span>2 G</span>
                </div>
                <p className="pedal-field-desc">满油门的最大推进加速度，随车速自然衰减；0 G 不提供推进力。</p>
              </div>

              <div className="pedal-modal-footer">
                <p className="pedal-field-note">
                  拖动立即生效，调整后对所有车型通用。保留滑行阻力及刹车优先规则；不改变真实 GPS 数据。
                </p>
                <div className="pedal-footer-row">
                  <span className="pedal-saved-tip">设置自动保存在本机浏览器 / App。</span>
                  <button
                    type="button"
                    className="pedal-reset-btn"
                    onClick={() => setPedalConfig({ ...DEFAULT_PEDAL_CONFIG })}
                  >
                    恢复默认
                  </button>
                </div>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* 激励广告解锁通行证 / 车友邀请 / VIP 卡密兑换弹窗 */}
      <UnlockModal
        open={unlockModalOpen}
        targetCar={unlockTargetCar}
        reason={unlockReason}
        accessState={accessState}
        config={monetizationCfg}
        onClose={() => setUnlockModalOpen(false)}
        onRewardEarned={handleRewardEarned}
        onRedeemCard={handleRedeemCard}
        onApplyInvite={handleApplyInvite}
        onSyncCloud={handleSyncCloud}
        onPreviewCar={handlePreviewCarSync}
      />

      {/* 免重装 OTA 热更新 / 原生大版本更新弹窗 */}
      {updateModal && (
        <div
          className="modal-backdrop"
          onClick={() => {
            if (!otaProgress) setUpdateModal(null);
          }}
        >
          <div className="modal-sheet unlock-modal" onClick={(e) => e.stopPropagation()}>
            <div className="modal-header">
              <div className="modal-title">
                <Download size={18} color="#38bdf8" />
                <h3>
                  {updateModal.kind === 'native'
                    ? `发现大版本 v${updateModal.remote.latestNativeVersion}`
                    : `发现新版本 v${updateModal.remote.webVersion}`}
                </h3>
              </div>
              {!otaProgress && (
                <button type="button" className="icon-btn" onClick={() => setUpdateModal(null)} aria-label="关闭">
                  <X size={18} />
                </button>
              )}
            </div>

            <div className="modal-body">
              <div className="unlock-status-banner active">
                <div>
                  <div className="unlock-status-title">
                    <span>
                      当前 v{updateModal.currentVersion} → 最新 v
                      {updateModal.kind === 'native'
                        ? updateModal.remote.latestNativeVersion
                        : updateModal.remote.webVersion}
                    </span>
                  </div>
                  <div className="unlock-status-sub">
                    {updateModal.kind === 'ota'
                      ? `免卸载免重装 · 仅 ${formatBytesMb(updateModal.remote.size)} · 完成后自动无感切换`
                      : updateModal.kind === 'web_reload'
                        ? '刷新页面即可立即应用最新版声浪与界面'
                        : '本次包含底层内核升级，请下载覆盖安装最新客户端'}
                  </div>
                </div>
              </div>

              <p className="ota-modal-notes">{updateModal.remote.notes || '声浪调校与驾驶舱体验优化'}</p>

              {otaError && <div className="unlock-feedback err">{otaError}</div>}

              {otaProgress ? (
                <div className="ota-progress-box">
                  <div className="ota-progress-label">
                    <span>
                      {otaProgress.stage === 'extracting'
                        ? '正在校验并解压热更包…'
                        : otaProgress.stage === 'applying' || otaProgress.stage === 'done'
                          ? '安装完成，正在无感重启驾驶舱…'
                          : otaProgress.stage.startsWith('switching_')
                            ? `当前线路较慢，已自动切换备用通道 (${otaProgress.stage.replace('switching_', '').replace('_', '/')})…`
                            : '正在下载更新包（若直连较慢请耐心稍候）…'}
                    </span>
                    <strong>{otaProgress.percent}%</strong>
                  </div>
                  <div className="ad-sim-progress">
                    <div className="ad-sim-progress-fill" style={{ width: `${otaProgress.percent}%` }} />
                  </div>
                </div>
              ) : (
                <button
                  type="button"
                  className="app-download-btn ready"
                  onClick={handleConfirmUpdateAction}
                >
                  <Download size={15} />
                  <span>
                    {updateModal.kind === 'ota'
                      ? `立即一键热更新（${formatBytesMb(updateModal.remote.size)}）`
                      : updateModal.kind === 'web_reload'
                        ? '立即刷新应用新版'
                        : '前往下载最新客户端'}
                  </span>
                </button>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
