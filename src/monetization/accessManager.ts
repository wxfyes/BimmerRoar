/**
 * BimmerRoar 商业化权限、裂变邀请、卡密核销与原生广告桥接中枢
 * 原则：KISS、零阻塞离线可用、防刷封顶、防系统时间回拨、云端热控一键开关。
 */

export interface RemoteMonetizationConfig {
  monetizationEnabled: boolean; // 云端热控开关（iOS 提审期间可一键设 false）
  freeCarIds: string[]; // 永久免费招牌车
  trialHours: number; // 新客免费全车体验时长（默认 48h）
  adPassHours: number; // 原生 App 看 1 条激励视频解锁全车时长（默认 24h）
  adDoublePassHours: number; // 原生 App 连看 2 条解锁时长（默认 72h）
  maxAdPassHours: number; // 激励广告累计最长封顶时长（默认 72h，防无限叠加）
  maxDailyAdRewards: number; // 每日最多通过广告领取次数（默认 2 次）
  featureAdDays: number; // 进阶特效单条广告解锁天数（默认 7 天）
  inviteBonusDays: number; // 邀请 1 位好友双方各得天数（默认 3 天）
  contactDouyin: string; // 获取卡密 / 车友合作抖音号
  appDownloadUrl?: string; // 预留原生 iOS / Android 下载页链接（空则显示「即将开放下载」）
  announcement?: string; // 可选顶部公告文案
}

export interface AccessState {
  deviceId: string;
  myInviteCode: string;
  invitedByCode: string | null;
  inviteCount: number;
  firstSeenAt: number;
  lastSeenAt: number;
  trialUntil: number; // 新客 48h 体验截止时间戳 (ms)
  adPassUntil: number; // 激励广告 / 邀请裂变全车通行证截止 (ms)
  popsPassUntil: number; // 回火放炮解锁截止 (ms)
  obdPassUntil: number; // 蓝牙 OBD 解锁截止 (ms)
  vipType: 'none' | 'week' | 'month' | 'quarter' | 'halfyear' | 'year' | 'lifetime';
  vipUntil: number; // 0 表示未开通；lifetime 为 Number.MAX_SAFE_INTEGER
  totalAdsWatched: number;
  adDailyDate?: string; // YYYY-MM-DD
  adDailyCount?: number; // 当日已领广告次数
  redeemedCards: string[];
  clockTampered?: boolean;
}

export interface AccessSummary {
  hasFullAccess: boolean;
  isVip: boolean;
  source: 'vip' | 'ad_pass' | 'trial' | 'free';
  label: string;
  remainMs: number;
}

const STORAGE_KEY = 'bimmer-roar-access-v1';

/** 线上正式域名（用于 iOS / Android 原生 App 直连 Cloudflare D1 与生成车友分享链接） */
export const PUBLIC_SITE_ORIGIN = 'https://mnsl.2233023.xyz';

export const DEFAULT_MONETIZATION_CONFIG: RemoteMonetizationConfig = {
  monetizationEnabled: true,
  freeCarIds: ['bmw-m4', 'bmw-i3-iconic', 'golf-gti'],
  trialHours: 48,
  adPassHours: 24,
  adDoublePassHours: 72,
  maxAdPassHours: 72,
  maxDailyAdRewards: 2,
  featureAdDays: 7,
  inviteBonusDays: 3,
  contactDouyin: '364457908',
  appDownloadUrl: '',
  announcement: ''
};

// 仅在 localhost / 127.0.0.1 本地调试时生效的离线内测卡密，正式线上域名仅认 Cloudflare D1 数据库真卡密
const LOCAL_DEV_CARDS: Record<string, { type: 'week' | 'month' | 'lifetime'; days: number; label: string }> = {
  'ROAR-VIP-2026': { type: 'lifetime', days: 36500, label: '永久免广告 VIP' },
  'ROAR-30D-2026': { type: 'month', days: 30, label: '30 天免广告月卡' },
  'ROAR-07D-2026': { type: 'week', days: 7, label: '7 天免广告周卡' }
};

export function isNativeAppShell(): boolean {
  if (typeof window === 'undefined') return false;
  const w = window as unknown as {
    BimmerAndroid?: unknown;
    webkit?: { messageHandlers?: { bimmerAudio?: unknown; bimmerNative?: unknown } };
    Capacitor?: { isNativePlatform?: () => boolean };
  };
  const proto = window.location.protocol;
  const host = window.location.hostname;
  return Boolean(
    w.BimmerAndroid ||
      w.webkit?.messageHandlers?.bimmerAudio ||
      w.webkit?.messageHandlers?.bimmerNative ||
      w.Capacitor?.isNativePlatform?.() ||
      proto === 'capacitor:' ||
      proto === 'file:' ||
      (proto === 'https:' && host === 'localhost')
  );
}

export function isLocalDevEnvironment(): boolean {
  if (typeof window === 'undefined') return false;
  if (isNativeAppShell()) return false;
  const h = window.location.hostname;
  return window.location.protocol === 'http:' && (h === 'localhost' || h === '127.0.0.1' || h === '[::1]');
}

/** 统一拼装后端 API 地址：网页走同源相对路径，iOS / Android 原生 App 自动直连线上正式域名 */
export function resolveApiUrl(path: string): string {
  if (isNativeAppShell()) {
    return `${PUBLIC_SITE_ORIGIN}${path}`;
  }
  return path;
}

/** 获取用于生成车友分享链接的公网域名：App 内自动使用正式域名，网页端自动提取当前网址 */
export function getShareOrigin(): string {
  if (typeof window === 'undefined') return PUBLIC_SITE_ORIGIN;
  if (isNativeAppShell()) return PUBLIC_SITE_ORIGIN;
  if (/^https?:\/\//i.test(window.location.origin)) return window.location.origin;
  return PUBLIC_SITE_ORIGIN;
}

/** 统一检测是否存在原生激励视频广告 SDK（只有接入真实 AdMob / 穿山甲 SDK 的 App 才返回 true） */
export function hasNativeRewardedAdSdk(): boolean {
  if (typeof window === 'undefined') return false;
  const w = window as unknown as {
    BimmerAndroid?: { showRewardedAd?: (placement: string) => void };
    BimmerAdBridge?: { showRewardedAd?: (placement: string) => Promise<boolean> };
  };
  return Boolean(w.BimmerAdBridge?.showRewardedAd || w.BimmerAndroid?.showRewardedAd);
}

/** 调用原生激励视频 SDK；未接入真实 SDK 时返回 unavailable，绝不在网页端放行假广告白嫖 */
export async function requestNativeRewardedAd(placement: string): Promise<'rewarded' | 'cancelled' | 'unavailable'> {
  if (typeof window === 'undefined') return 'unavailable';
  const w = window as unknown as {
    BimmerAdBridge?: { showRewardedAd?: (p: string) => Promise<boolean> };
  };
  if (w.BimmerAdBridge?.showRewardedAd) {
    try {
      const ok = await w.BimmerAdBridge.showRewardedAd(placement);
      return ok ? 'rewarded' : 'cancelled';
    } catch {
      return 'cancelled';
    }
  }
  return 'unavailable';
}

function getTodayKey(now = Date.now()): string {
  const d = new Date(now);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

function randomBase32(len: number): string {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let out = '';
  for (let i = 0; i < len; i++) {
    out += chars[Math.floor(Math.random() * chars.length)];
  }
  return out;
}

/** 轻量校验签名，防止随手改 localStorage 明文白嫖 */
function computeChecksum(s: AccessState): string {
  const raw = `${s.deviceId}|${s.firstSeenAt}|${s.trialUntil}|${s.adPassUntil}|${s.vipType}|${s.vipUntil}|${s.inviteCount}|${s.adDailyDate ?? ''}|${s.adDailyCount ?? 0}|BR2026`;
  let h = 2166136261;
  for (let i = 0; i < raw.length; i++) {
    h ^= raw.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0).toString(36);
}

function createInitialState(cfg: RemoteMonetizationConfig): AccessState {
  const now = Date.now();
  return {
    deviceId: `dev_${randomBase32(10)}`,
    myInviteCode: `BR${randomBase32(4)}`,
    invitedByCode: null,
    inviteCount: 0,
    firstSeenAt: now,
    lastSeenAt: now,
    trialUntil: now + cfg.trialHours * 3600 * 1000,
    adPassUntil: 0,
    popsPassUntil: 0,
    obdPassUntil: 0,
    vipType: 'none',
    vipUntil: 0,
    totalAdsWatched: 0,
    adDailyDate: getTodayKey(now),
    adDailyCount: 0,
    redeemedCards: []
  };
}

export function loadAccessState(cfg: RemoteMonetizationConfig = DEFAULT_MONETIZATION_CONFIG): AccessState {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) {
      const init = createInitialState(cfg);
      saveAccessState(init);
      return init;
    }
    const parsed = JSON.parse(raw) as { data?: AccessState; sig?: string };
    if (!parsed?.data || typeof parsed.data.deviceId !== 'string') {
      const init = createInitialState(cfg);
      saveAccessState(init);
      return init;
    }
    const st = parsed.data;
    if (parsed.sig !== computeChecksum(st)) {
      const now = Date.now();
      const reset: AccessState = {
        ...createInitialState(cfg),
        deviceId: st.deviceId,
        myInviteCode: st.myInviteCode || `BR${randomBase32(4)}`,
        trialUntil: now - 1000,
        clockTampered: true
      };
      saveAccessState(reset);
      return reset;
    }
    const now = Date.now();
    if (now + 5 * 60 * 1000 < st.lastSeenAt) {
      st.clockTampered = true;
    } else {
      st.lastSeenAt = Math.max(st.lastSeenAt, now);
      st.clockTampered = false;
      saveAccessState(st);
    }
    return st;
  } catch {
    return createInitialState(cfg);
  }
}

export function saveAccessState(state: AccessState): void {
  try {
    localStorage.setItem(
      STORAGE_KEY,
      JSON.stringify({
        data: state,
        sig: computeChecksum(state)
      })
    );
  } catch {
    // 忽略隐私模式写入失败
  }
}

export function formatRemainDuration(ms: number): string {
  if (ms <= 0) return '已到期';
  const totalMin = Math.ceil(ms / 60000);
  if (totalMin < 60) return `${totalMin} 分钟`;
  const totalHours = Math.floor(totalMin / 60);
  if (totalHours < 48) return `${totalHours} 小时`;
  const days = Math.floor(totalHours / 24);
  const remH = totalHours % 24;
  return remH > 0 ? `${days} 天 ${remH} 小时` : `${days} 天`;
}

export function getAccessSummary(
  state: AccessState,
  cfg: RemoteMonetizationConfig,
  now = Date.now()
): AccessSummary {
  if (!cfg.monetizationEnabled) {
    return { hasFullAccess: true, isVip: true, source: 'vip', label: '全车畅享', remainMs: Number.MAX_SAFE_INTEGER };
  }
  if (state.vipType === 'lifetime') {
    return { hasFullAccess: true, isVip: true, source: 'vip', label: '永久免广告 VIP', remainMs: Number.MAX_SAFE_INTEGER };
  }
  if (state.vipType !== 'none' && state.vipUntil > now && !state.clockTampered) {
    const rem = state.vipUntil - now;
    return { hasFullAccess: true, isVip: true, source: 'vip', label: `尊享 VIP · 剩 ${formatRemainDuration(rem)}`, remainMs: rem };
  }
  if (state.adPassUntil > now && !state.clockTampered) {
    const rem = state.adPassUntil - now;
    return { hasFullAccess: true, isVip: false, source: 'ad_pass', label: `全车通行证 · 剩 ${formatRemainDuration(rem)}`, remainMs: rem };
  }
  if (state.trialUntil > now && !state.clockTampered) {
    const rem = state.trialUntil - now;
    return { hasFullAccess: true, isVip: false, source: 'trial', label: `新客体验 · 剩 ${formatRemainDuration(rem)}`, remainMs: rem };
  }
  const freeLabel = hasNativeRewardedAdSdk() ? '看广告解锁全车' : '免费领 / 解锁全车';
  return { hasFullAccess: false, isVip: false, source: 'free', label: freeLabel, remainMs: 0 };
}

export function isCarUnlocked(
  carId: string,
  state: AccessState,
  cfg: RemoteMonetizationConfig,
  now = Date.now()
): boolean {
  if (!cfg.monetizationEnabled) return true;
  if (cfg.freeCarIds.includes(carId)) return true;
  return getAccessSummary(state, cfg, now).hasFullAccess;
}

export function isFeatureUnlocked(
  feature: 'pops' | 'obd',
  state: AccessState,
  cfg: RemoteMonetizationConfig,
  now = Date.now()
): boolean {
  if (!cfg.monetizationEnabled) return true;
  if (getAccessSummary(state, cfg, now).hasFullAccess) return true;
  if (state.clockTampered) return false;
  return feature === 'pops' ? state.popsPassUntil > now : state.obdPassUntil > now;
}

/** 校验当前是否允许通过原生激励视频继续叠加通行证（防无限狂点白嫖） */
export function canClaimAdReward(
  state: AccessState,
  rewardType: 'pass_24h' | 'pass_72h' | 'pops_7d' | 'obd_7d',
  cfg: RemoteMonetizationConfig,
  now = Date.now()
): { ok: boolean; reason?: string } {
  const today = getTodayKey(now);
  const dailyCount = state.adDailyDate === today ? (state.adDailyCount ?? 0) : 0;
  if (dailyCount >= cfg.maxDailyAdRewards) {
    return { ok: false, reason: `今日已通过激励视频领取 ${cfg.maxDailyAdRewards} 次，明天可继续免费领哦` };
  }
  if (rewardType === 'pass_24h' || rewardType === 'pass_72h') {
    const remainHours = Math.max(0, (state.adPassUntil - now) / 3600000);
    if (remainHours >= Math.max(24, cfg.maxAdPassHours - cfg.adPassHours)) {
      return {
        ok: false,
        reason: `当前通行证剩余时长已充足（封顶 ${cfg.maxAdPassHours} 小时），快到期时再来续领即可`
      };
    }
  }
  return { ok: true };
}

/** 发放原生激励视频奖励（带每日次数与最大时长硬封顶，杜绝无限叠加） */
export function grantAdReward(
  state: AccessState,
  rewardType: 'pass_24h' | 'pass_72h' | 'pops_7d' | 'obd_7d',
  cfg: RemoteMonetizationConfig
): { ok: boolean; message: string; state: AccessState } {
  const now = Date.now();
  const check = canClaimAdReward(state, rewardType, cfg, now);
  if (!check.ok) {
    return { ok: false, message: check.reason || '当前暂不可领取', state };
  }

  const today = getTodayKey(now);
  const prevCount = state.adDailyDate === today ? (state.adDailyCount ?? 0) : 0;
  const maxUntil = now + cfg.maxAdPassHours * 3600 * 1000;

  const next: AccessState = {
    ...state,
    lastSeenAt: Math.max(state.lastSeenAt, now),
    clockTampered: false,
    totalAdsWatched: state.totalAdsWatched + 1,
    adDailyDate: today,
    adDailyCount: prevCount + 1
  };

  let message = '奖励已到账！';
  if (rewardType === 'pass_24h') {
    const base = Math.max(now, state.adPassUntil);
    next.adPassUntil = Math.min(maxUntil, base + cfg.adPassHours * 3600 * 1000);
    message = `奖励已到账！全车库已解锁 ${cfg.adPassHours} 小时（最高封顶 ${cfg.maxAdPassHours} 小时）`;
  } else if (rewardType === 'pass_72h') {
    const base = Math.max(now, state.adPassUntil);
    next.adPassUntil = Math.min(maxUntil, base + cfg.adDoublePassHours * 3600 * 1000);
    message = `奖励已到账！全车库已解锁 ${cfg.adDoublePassHours} 小时`;
  } else if (rewardType === 'pops_7d') {
    const base = Math.max(now, state.popsPassUntil);
    next.popsPassUntil = Math.min(now + 14 * 86400 * 1000, base + cfg.featureAdDays * 86400 * 1000);
    message = `回火放炮已解锁 ${cfg.featureAdDays} 天！`;
  } else if (rewardType === 'obd_7d') {
    const base = Math.max(now, state.obdPassUntil);
    next.obdPassUntil = Math.min(now + 14 * 86400 * 1000, base + cfg.featureAdDays * 86400 * 1000);
    message = `蓝牙 OBD 特权已解锁 ${cfg.featureAdDays} 天！`;
  }

  saveAccessState(next);
  return { ok: true, message, state: next };
}

/** 兑换免广告 VIP 卡密（正式线上只认 Cloudflare D1 真卡密；仅 localhost 调试允许测试码） */
export async function redeemCardCode(
  codeRaw: string,
  state: AccessState
): Promise<{ ok: boolean; message: string; state: AccessState }> {
  const code = codeRaw.trim().toUpperCase();
  if (code.length < 6) {
    return { ok: false, message: '请输入正确的激活卡密（至少 6 位）', state };
  }

  // 1. 优先请求云端权威核销 (/api/unlock/redeem)
  try {
    const res = await fetch(resolveApiUrl('/api/unlock/redeem'), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ deviceId: state.deviceId, code })
    });
    const contentType = res.headers.get('content-type') || '';
    if (contentType.includes('application/json')) {
      const json = (await res.json()) as {
        ok?: boolean;
        message?: string;
        vipType?: AccessState['vipType'];
        vipUntil?: number;
      };
      if (res.ok && json.ok && json.vipType) {
        const next: AccessState = {
          ...state,
          vipType: json.vipType,
          vipUntil: json.vipType === 'lifetime' ? Number.MAX_SAFE_INTEGER : (json.vipUntil ?? Date.now() + 30 * 86400000),
          redeemedCards: [...new Set([...state.redeemedCards, code])],
          clockTampered: false
        };
        saveAccessState(next);
        return { ok: true, message: json.message || '激活成功，已开启尊享 VIP 特权！', state: next };
      }
      if (json.message) {
        return { ok: false, message: json.message, state };
      }
    }
  } catch {
    // 离线或尚未部署云端服务
  }

  // 2. 仅本地开发环境（localhost / 127.0.0.1）允许测试卡密体验；线上环境绝不放行写死测试码
  if (isLocalDevEnvironment()) {
    const localSpec = LOCAL_DEV_CARDS[code];
    if (localSpec) {
      if (state.redeemedCards.includes(code) && localSpec.type !== 'lifetime') {
        return { ok: false, message: '该本地测试卡密已在当前设备兑换过', state };
      }
      const now = Date.now();
      const next: AccessState = {
        ...state,
        vipType: localSpec.type,
        vipUntil: localSpec.type === 'lifetime' ? Number.MAX_SAFE_INTEGER : Math.max(now, state.vipUntil) + localSpec.days * 86400000,
        redeemedCards: [...new Set([...state.redeemedCards, code])],
        clockTampered: false
      };
      saveAccessState(next);
      return { ok: true, message: `激活成功！已解锁【${localSpec.label}】`, state: next };
    }
  }

  return { ok: false, message: '卡密无效或暂未连接核销服务，请私信抖音核实卡密', state };
}

/** 填写好友 6 位邀请码：双方各获赠 3 天全车通行证（线上严格走 D1 4重防刷校验） */
export async function applyInviteCode(
  codeRaw: string,
  state: AccessState,
  cfg: RemoteMonetizationConfig
): Promise<{ ok: boolean; message: string; state: AccessState }> {
  const code = codeRaw.trim().toUpperCase();
  if (!/^BR[A-Z0-9]{4}$/.test(code)) {
    return { ok: false, message: '邀请码格式为 BR 开头的 6 位字母数字（如 BR8K2P）', state };
  }
  if (code === state.myInviteCode) {
    return { ok: false, message: '不能填写自己的邀请码，请发给车友填写哦', state };
  }
  if (state.invitedByCode) {
    return { ok: false, message: `你已绑定过邀请码 ${state.invitedByCode}`, state };
  }

  // 1. 优先走 Cloudflare D1 权威校验（必须存在真实邀请人 + 非自邀 + 防同 IP 刷量）
  try {
    const res = await fetch(resolveApiUrl('/api/unlock/invite'), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        deviceId: state.deviceId,
        myInviteCode: state.myInviteCode,
        inviteCode: code
      })
    });
    const contentType = res.headers.get('content-type') || '';
    if (contentType.includes('application/json')) {
      const json = (await res.json()) as { ok?: boolean; message?: string; adPassUntil?: number };
      if (!res.ok || json.ok === false) {
        return { ok: false, message: json.message || '邀请码验证失败，请核对后重试', state };
      }
      const now = Date.now();
      const bonusMs = cfg.inviteBonusDays * 86400 * 1000;
      const next: AccessState = {
        ...state,
        invitedByCode: code,
        adPassUntil: Math.max(json.adPassUntil ?? 0, Math.max(now, state.adPassUntil, state.trialUntil) + bonusMs),
        clockTampered: false
      };
      saveAccessState(next);
      return { ok: true, message: json.message || `绑定成功！双方各获赠 ${cfg.inviteBonusDays} 天全车通行证`, state: next };
    }
  } catch {
    // 云端未部署或离线
  }

  // 2. 仅 localhost 本地调试允许离线体验；线上未连上云端核验服务绝不放行假码白嫖
  if (isLocalDevEnvironment()) {
    const now = Date.now();
    const bonusMs = cfg.inviteBonusDays * 86400 * 1000;
    const next: AccessState = {
      ...state,
      invitedByCode: code,
      adPassUntil: Math.max(now, state.adPassUntil, state.trialUntil) + bonusMs,
      clockTampered: false
    };
    saveAccessState(next);
    return { ok: true, message: `绑定成功！已获赠 ${cfg.inviteBonusDays} 天全车库通行证（本地调试态）`, state: next };
  }

  return { ok: false, message: '云端邀请校验服务暂未连接，请稍后重试', state };
}

/** 同步设备到 Cloudflare D1：自动建档登记我的邀请码，并拉回好友助力新到账的 +3 天奖励 */
export async function syncDeviceWithCloud(
  state: AccessState
): Promise<{ synced: boolean; state: AccessState; newInvites: number }> {
  try {
    const res = await fetch(resolveApiUrl('/api/unlock/sync'), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        deviceId: state.deviceId,
        inviteCode: state.myInviteCode
      })
    });
    if (!res.ok) return { synced: false, state, newInvites: 0 };
    const contentType = res.headers.get('content-type') || '';
    if (!contentType.includes('application/json')) return { synced: false, state, newInvites: 0 };

    const remote = (await res.json()) as {
      ok?: boolean;
      inviteCode?: string;
      invitedBy?: string | null;
      inviteCount?: number;
      adPassUntil?: number;
      vipType?: AccessState['vipType'];
      vipUntil?: number;
    };
    if (!remote.ok) return { synced: false, state, newInvites: 0 };

    const remoteInviteCount = Math.max(state.inviteCount || 0, remote.inviteCount || 0);
    const newInvites = Math.max(0, remoteInviteCount - (state.inviteCount || 0));
    const vipRank: Record<AccessState['vipType'], number> = {
      none: 0,
      week: 1,
      month: 2,
      quarter: 3,
      halfyear: 4,
      year: 5,
      lifetime: 6
    };
    const remoteVipType = remote.vipType && vipRank[remote.vipType] !== undefined ? remote.vipType : 'none';
    const nextVipType = vipRank[remoteVipType] > vipRank[state.vipType] ? remoteVipType : state.vipType;
    const nextVipUntil =
      nextVipType === 'lifetime' ? Number.MAX_SAFE_INTEGER : Math.max(state.vipUntil || 0, remote.vipUntil || 0);

    const next: AccessState = {
      ...state,
      myInviteCode: remote.inviteCode || state.myInviteCode,
      invitedByCode: remote.invitedBy ?? state.invitedByCode,
      inviteCount: remoteInviteCount,
      adPassUntil: Math.max(state.adPassUntil || 0, remote.adPassUntil || 0),
      vipType: nextVipType,
      vipUntil: nextVipUntil
    };
    saveAccessState(next);
    return { synced: true, state: next, newInvites };
  } catch {
    return { synced: false, state, newInvites: 0 };
  }
}

/** 拉取云端热控配置（失败时静默回退默认配置，0 阻塞） */
export async function fetchRemoteConfig(): Promise<RemoteMonetizationConfig> {
  try {
    const res = await fetch(resolveApiUrl('/api/config'), { cache: 'no-store' });
    if (!res.ok) return DEFAULT_MONETIZATION_CONFIG;
    const contentType = res.headers.get('content-type') || '';
    if (!contentType.includes('application/json')) return DEFAULT_MONETIZATION_CONFIG;
    const remote = (await res.json()) as Partial<RemoteMonetizationConfig>;
    return {
      ...DEFAULT_MONETIZATION_CONFIG,
      ...remote,
      freeCarIds: Array.isArray(remote.freeCarIds) && remote.freeCarIds.length > 0 ? remote.freeCarIds : DEFAULT_MONETIZATION_CONFIG.freeCarIds
    };
  } catch {
    return DEFAULT_MONETIZATION_CONFIG;
  }
}
