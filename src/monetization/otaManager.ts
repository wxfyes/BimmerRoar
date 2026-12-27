/**
 * BimmerRoar 双层软件版本更新管理器（免重装 OTA 热更新 + 原生大版本引导）
 */
import { isNativeAppShell, resolveApiUrl } from './accessManager';

export const APP_WEB_VERSION = '1.9.4';

export interface RemoteVersionInfo {
  webVersion: string;
  minNativeVersion: string;
  latestNativeVersion: string;
  bundleUrl: string;
  bundleUrls?: string[]; // 多通道有序列表（国内高速源优先，原生 mnsl.2233023.xyz 永远保底）
  size: number;
  sha256: string;
  notes: string;
  nativeDownloadUrl: string;
  contactDouyin: string;
}

export interface NativeOtaInfo {
  nativeVersion: string;
  otaVersion: string;
  platform: 'android' | 'ios' | 'web';
}

export type UpdateCheckResult =
  | { kind: 'up_to_date'; currentVersion: string; remote?: RemoteVersionInfo }
  | { kind: 'ota'; currentVersion: string; remote: RemoteVersionInfo }
  | { kind: 'native'; currentVersion: string; remote: RemoteVersionInfo }
  | { kind: 'web_reload'; currentVersion: string; remote: RemoteVersionInfo }
  | { kind: 'error'; message: string };

export interface OtaProgressEvent {
  type: 'progress' | 'error' | 'info';
  stage?: string;
  percent?: number;
  message?: string;
  data?: NativeOtaInfo;
}

declare global {
  interface Window {
    __onOtaEvent?: (ev: OtaProgressEvent) => void;
  }
}

export function compareSemver(a: string, b: string): number {
  const pa = a.replace(/^v/i, '').split('.').map((n) => parseInt(n, 10) || 0);
  const pb = b.replace(/^v/i, '').split('.').map((n) => parseInt(n, 10) || 0);
  const len = Math.max(pa.length, pb.length, 3);
  for (let i = 0; i < len; i++) {
    const da = pa[i] ?? 0;
    const db = pb[i] ?? 0;
    if (da > db) return 1;
    if (da < db) return -1;
  }
  return 0;
}

function getAndroidOtaBridge(): {
  getOtaInfo?: () => string;
  confirmOtaReady?: () => void;
  applyOtaUpdate?: (url: string, version: string, sha256: string) => void;
} | null {
  if (typeof window === 'undefined') return null;
  return (
    (window as unknown as {
      BimmerAndroid?: {
        getOtaInfo?: () => string;
        confirmOtaReady?: () => void;
        applyOtaUpdate?: (url: string, version: string, sha256: string) => void;
      };
    }).BimmerAndroid ?? null
  );
}

function getIosOtaBridge(): { postMessage: (msg: Record<string, unknown>) => void } | null {
  if (typeof window === 'undefined') return null;
  return (
    (window as unknown as {
      webkit?: { messageHandlers?: { bimmerNative?: { postMessage: (msg: Record<string, unknown>) => void } } };
    }).webkit?.messageHandlers?.bimmerNative ?? null
  );
}

export function hasNativeOtaCapability(): boolean {
  return Boolean(getAndroidOtaBridge()?.applyOtaUpdate || getIosOtaBridge());
}

/** 启动成功渲染后通知原生层确认健康，解除防变砖回滚锁并清理旧热更包 */
export function confirmOtaBootReady(): void {
  try {
    getAndroidOtaBridge()?.confirmOtaReady?.();
  } catch {
    // 忽略
  }
  try {
    getIosOtaBridge()?.postMessage({ cmd: 'otaConfirmReady' });
  } catch {
    // 忽略
  }
}

export async function getNativeOtaInfo(): Promise<NativeOtaInfo> {
  const android = getAndroidOtaBridge();
  if (android?.getOtaInfo) {
    try {
      const parsed = JSON.parse(android.getOtaInfo()) as Partial<NativeOtaInfo>;
      return {
        nativeVersion: parsed.nativeVersion || APP_WEB_VERSION,
        otaVersion: parsed.otaVersion || '',
        platform: 'android'
      };
    } catch {
      return { nativeVersion: APP_WEB_VERSION, otaVersion: '', platform: 'android' };
    }
  }

  const ios = getIosOtaBridge();
  if (ios) {
    return await new Promise<NativeOtaInfo>((resolve) => {
      let done = false;
      const prev = window.__onOtaEvent;
      const timer = window.setTimeout(() => {
        if (!done) {
          done = true;
          window.__onOtaEvent = prev;
          resolve({ nativeVersion: APP_WEB_VERSION, otaVersion: '', platform: 'ios' });
        }
      }, 600);
      window.__onOtaEvent = (ev) => {
        if (ev.type === 'info' && ev.data && !done) {
          done = true;
          window.clearTimeout(timer);
          window.__onOtaEvent = prev;
          resolve(ev.data);
          return;
        }
        prev?.(ev);
      };
      try {
        ios.postMessage({ cmd: 'otaInfo' });
      } catch {
        window.clearTimeout(timer);
        done = true;
        window.__onOtaEvent = prev;
        resolve({ nativeVersion: APP_WEB_VERSION, otaVersion: '', platform: 'ios' });
      }
    });
  }

  return { nativeVersion: APP_WEB_VERSION, otaVersion: '', platform: 'web' };
}

export async function checkAppUpdate(): Promise<UpdateCheckResult> {
  try {
    const res = await fetch(resolveApiUrl('/api/version'), { cache: 'no-store' });
    if (!res.ok) {
      return { kind: 'error', message: '暂未连接到版本更新服务器，请稍后重试' };
    }
    const contentType = res.headers.get('content-type') || '';
    if (!contentType.includes('application/json')) {
      return { kind: 'error', message: '当前本地预览环境无云端版本服务' };
    }
    const remote = (await res.json()) as RemoteVersionInfo;
    const nativeInfo = await getNativeOtaInfo();
    const inNative = isNativeAppShell();

    // 1. 优先检查是否需要原生底包更新（例如改动了 Android Java / iOS Swift 底层）
    if (inNative && compareSemver(remote.minNativeVersion, nativeInfo.nativeVersion) > 0) {
      return { kind: 'native', currentVersion: APP_WEB_VERSION, remote };
    }

    // 2. 检查前端/声浪/UI 版本是否可免重装 OTA 热更新
    if (compareSemver(remote.webVersion, APP_WEB_VERSION) > 0) {
      if (hasNativeOtaCapability() && remote.bundleUrl) {
        return { kind: 'ota', currentVersion: APP_WEB_VERSION, remote };
      }
      if (!inNative) {
        return { kind: 'web_reload', currentVersion: APP_WEB_VERSION, remote };
      }
      // 旧版无 OTA 引擎的原生壳，引导去下载新版
      return { kind: 'native', currentVersion: APP_WEB_VERSION, remote };
    }

    // 3. 若有可选的新版原生底包（且用户配置了下载链接）
    if (
      inNative &&
      remote.nativeDownloadUrl &&
      compareSemver(remote.latestNativeVersion, nativeInfo.nativeVersion) > 0
    ) {
      return { kind: 'native', currentVersion: APP_WEB_VERSION, remote };
    }

    return { kind: 'up_to_date', currentVersion: APP_WEB_VERSION, remote };
  } catch {
    return { kind: 'error', message: '检查更新失败，请检查网络连接' };
  }
}

/** 触发原生 OTA 下载解压与无感重启切换（支持多通道自动容错轮询，某通道超时/失败自动切下一备用通道！） */
export function startNativeOtaInstall(
  remote: RemoteVersionInfo,
  onEvent: (ev: OtaProgressEvent) => void
): boolean {
  const candidates = Array.from(
    new Set(
      [...(Array.isArray(remote.bundleUrls) ? remote.bundleUrls : []), remote.bundleUrl]
        .map((u) => (u || '').trim())
        .filter((u) => /^https?:\/\//i.test(u))
    )
  );
  if (candidates.length === 0) return false;

  const android = getAndroidOtaBridge();
  const ios = getIosOtaBridge();
  if (!android?.applyOtaUpdate && !ios) return false;

  let idx = 0;

  const launchChannel = (channelIdx: number) => {
    const url = candidates[channelIdx];
    const total = candidates.length;
    if (channelIdx > 0) {
      onEvent({
        type: 'progress',
        stage: `switching_${channelIdx + 1}_${total}`,
        percent: 6
      });
    }
    if (android?.applyOtaUpdate) {
      android.applyOtaUpdate(url, remote.webVersion, remote.sha256 || '');
    } else if (ios) {
      ios.postMessage({
        cmd: 'otaApply',
        url,
        version: remote.webVersion,
        sha256: remote.sha256 || ''
      });
    }
  };

  window.__onOtaEvent = (ev) => {
    if (ev.type === 'error' && idx + 1 < candidates.length) {
      idx += 1;
      launchChannel(idx);
      return;
    }
    onEvent(ev);
  };

  launchChannel(0);
  return true;
}

export function formatBytesMb(bytes: number): string {
  if (!bytes || bytes <= 0) return '约 2.5 MB';
  return `${(bytes / 1024 / 1024).toFixed(2)} MB`;
}
