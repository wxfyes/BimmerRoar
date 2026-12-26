import React, { useEffect, useState } from 'react';
import {
  Check,
  Copy,
  Crown,
  Download,
  Gift,
  Lock,
  MessageCircle,
  Play,
  RefreshCw,
  Smartphone,
  Sparkles,
  Tv,
  X
} from 'lucide-react';
import type { CarPreset } from '../types/engine';
import {
  canClaimAdReward,
  formatRemainDuration,
  getAccessSummary,
  hasNativeRewardedAdSdk,
  isLocalDevEnvironment,
  isNativeAppShell,
  requestNativeRewardedAd,
  type AccessState,
  type RemoteMonetizationConfig
} from '../monetization/accessManager';

interface Props {
  open: boolean;
  targetCar: CarPreset | null;
  reason?: string | null;
  accessState: AccessState;
  config: RemoteMonetizationConfig;
  onClose: () => void;
  onRewardEarned: (rewardType: 'pass_24h' | 'pass_72h' | 'pops_7d' | 'obd_7d') => { ok: boolean; message: string };
  onRedeemCard: (code: string) => Promise<{ ok: boolean; message: string }>;
  onApplyInvite: (code: string) => Promise<{ ok: boolean; message: string }>;
  onSyncCloud?: () => Promise<{ ok: boolean; message: string }>;
  onPreviewCar?: (car: CarPreset) => void;
}

async function copyToClipboard(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // 降级
  }
  try {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.setAttribute('readonly', '');
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand('copy');
    document.body.removeChild(ta);
    return ok;
  } catch {
    return false;
  }
}

export const UnlockModal: React.FC<Props> = ({
  open,
  targetCar,
  reason,
  accessState,
  config,
  onClose,
  onRewardEarned,
  onRedeemCard,
  onApplyInvite,
  onSyncCloud,
  onPreviewCar
}) => {
  const [cardInput, setCardInput] = useState('');
  const [inviteInput, setInviteInput] = useState('');
  const [feedback, setFeedback] = useState<{ ok: boolean; text: string } | null>(null);
  const [copiedCode, setCopiedCode] = useState(false);
  const [copiedDouyin, setCopiedDouyin] = useState(false);
  const [adLoading, setAdLoading] = useState(false);
  const [syncing, setSyncing] = useState(false);

  useEffect(() => {
    if (!open) {
      setFeedback(null);
      setAdLoading(false);
    }
  }, [open]);

  if (!open) return null;

  const summary = getAccessSummary(accessState, config);
  const hasNativeAd = hasNativeRewardedAdSdk();
  const inNativeApp = isNativeAppShell();
  const isLocalDev = isLocalDevEnvironment();
  const douyinId = config.contactDouyin || '364457908';
  const appUrl = (config.appDownloadUrl || '').trim();

  // 原生 App 接入真实激励视频 SDK 后的触发入口（网页端不展示、不放行假广告）
  const startRewardedAd = async (rewardType: 'pass_24h' | 'pass_72h' | 'pops_7d') => {
    if (adLoading) return;
    const preCheck = canClaimAdReward(accessState, rewardType, config);
    if (!preCheck.ok) {
      setFeedback({ ok: false, text: preCheck.reason || '当前暂不可重复领取' });
      return;
    }
    setFeedback(null);
    setAdLoading(true);
    try {
      const nativeResult = await requestNativeRewardedAd(rewardType);
      if (nativeResult === 'rewarded') {
        const res = onRewardEarned(rewardType);
        setFeedback({ ok: res.ok, text: res.message });
      } else if (nativeResult === 'cancelled') {
        setFeedback({ ok: false, text: '未完整观看激励视频，未能发放解锁奖励' });
      } else {
        setFeedback({ ok: false, text: '激励视频组件暂未就绪，请先使用分享裂变或 VIP 卡密解锁' });
      }
    } finally {
      setAdLoading(false);
    }
  };

  const handleCopyInvite = async () => {
    const origin =
      typeof window !== 'undefined' && /^https?:\/\//i.test(window.location.origin)
        ? window.location.origin
        : '';
    const shareUrl = origin ? `${origin}/?inv=${accessState.myInviteCode}` : '';
    const shareText = shareUrl
      ? `我在用 BimmerRoar 真车声浪驾驶舱，27 台超跑+8套流光仪表太爽了！点链接直接打开：${shareUrl} （或手动填邀请码【${accessState.myInviteCode}】），咱俩各领 ${config.inviteBonusDays} 天全车解锁！`
      : `我在用 BimmerRoar 真车声浪驾驶舱，27 台超跑+8套流光仪表太爽了！打开填入我的专属邀请码【${accessState.myInviteCode}】，咱俩各领 ${config.inviteBonusDays} 天全车解锁！`;
    await copyToClipboard(shareText);
    setCopiedCode(true);
    setFeedback({
      ok: true,
      text: shareUrl
        ? `已复制专属分享链接与口令（${shareUrl}），发给车友点开即自动领 ${config.inviteBonusDays} 天！`
        : `已复制邀请口令（${accessState.myInviteCode}），发给车友填入即可各得 ${config.inviteBonusDays} 天！`
    });
    window.setTimeout(() => setCopiedCode(false), 2400);
  };

  const handleCopyDouyin = async () => {
    await copyToClipboard(douyinId);
    setCopiedDouyin(true);
    setFeedback({ ok: true, text: `已复制抖音号 ${douyinId}，打开抖音搜索并私信即可获取卡密` });
    window.setTimeout(() => setCopiedDouyin(false), 2400);
  };

  const handleRedeem = async () => {
    if (!cardInput.trim()) return;
    const res = await onRedeemCard(cardInput);
    setFeedback({ ok: res.ok, text: res.message });
    if (res.ok) setCardInput('');
  };

  const handleInviteSubmit = async () => {
    if (!inviteInput.trim()) return;
    const res = await onApplyInvite(inviteInput);
    setFeedback({ ok: res.ok, text: res.message });
    if (res.ok) setInviteInput('');
  };

  const handleAppDownloadClick = () => {
    if (appUrl) {
      window.open(appUrl, '_blank', 'noopener,noreferrer');
      return;
    }
    setFeedback({
      ok: true,
      text: `iOS / Android 原生 App 正在完善广告解锁体验，敬请期待！可先抖音私信 ${douyinId} 获取首发通知`
    });
  };

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="modal-sheet unlock-modal" onClick={(e) => e.stopPropagation()}>
        <div className="modal-header">
          <div className="modal-title">
            <Crown size={18} color="#f59e0b" />
            <h3>{targetCar ? `解锁 ${targetCar.name}` : '全车库通行证 & 尊享 VIP'}</h3>
          </div>
          <button type="button" className="icon-btn" onClick={onClose} aria-label="关闭">
            <X size={18} />
          </button>
        </div>

        <div className="modal-body">
          {/* 当前权益横幅 */}
          <div className={`unlock-status-banner ${summary.hasFullAccess ? 'active' : ''}`}>
            <div>
              <div className="unlock-status-title">
                {summary.isVip ? (
                  <Crown size={15} color="#f59e0b" />
                ) : summary.hasFullAccess ? (
                  <Sparkles size={15} color="#38bdf8" />
                ) : (
                  <Lock size={15} color="#94a3b8" />
                )}
                <span>{summary.label}</span>
              </div>
              <div className="unlock-status-sub">
                {reason ||
                  (summary.hasFullAccess
                    ? '当前已畅享全部 27 台车、8 套流光 OLED 仪表及全部驾驶特效'
                    : '免费开放 BMW M4 / BMW i3 / 高尔夫 GTI，全车库支持 15 秒免费试听')}
              </div>
            </div>
            {targetCar && onPreviewCar && !summary.hasFullAccess && (
              <button
                type="button"
                className="unlock-preview-btn"
                onClick={() => {
                  onClose();
                  onPreviewCar(targetCar);
                }}
              >
                <Play size={12} /> 试听 15s
              </button>
            )}
          </div>

          {feedback && (
            <div className={`unlock-feedback ${feedback.ok ? 'ok' : 'err'}`}>{feedback.text}</div>
          )}

          {/* 原生 App 接入真实激励视频 SDK 后自动显示的「看广告免费解锁」专区（网页端绝不显示假广告） */}
          {hasNativeAd && !summary.isVip && (
            <div className="unlock-section">
              <div className="unlock-section-title">
                <Tv size={15} /> 原生 App 激励广告解锁（0 元畅玩 · 每日限领 {config.maxDailyAdRewards} 次）
              </div>
              <button
                type="button"
                className="unlock-ad-primary"
                disabled={adLoading}
                onClick={() => void startRewardedAd('pass_24h')}
              >
                <div className="unlock-ad-main">
                  <strong>看 1 条激励视频 · 解锁全车库 {config.adPassHours} 小时</strong>
                  <small>最高可累计封顶 {config.maxAdPassHours} 小时 · 畅玩全部 27 台车 + 8 套仪表</small>
                </div>
                <span className="unlock-ad-cta">{adLoading ? '加载中…' : '立即解锁'}</span>
              </button>

              <div className="unlock-ad-grid">
                <button
                  type="button"
                  className="unlock-ad-secondary"
                  disabled={adLoading}
                  onClick={() => void startRewardedAd('pass_72h')}
                >
                  <strong>周末连嗨 {config.adDoublePassHours} 小时</strong>
                  <small>观看双倍激励视频一次性管 3 天</small>
                </button>
                <button
                  type="button"
                  className="unlock-ad-secondary"
                  disabled={adLoading}
                  onClick={() => void startRewardedAd('pops_7d')}
                >
                  <strong>回火放炮 7 天特权</strong>
                  <small>
                    {accessState.popsPassUntil > Date.now()
                      ? `剩 ${formatRemainDuration(accessState.popsPassUntil - Date.now())}`
                      : '看 1 条解锁真车 M4 GTS 放炮'}
                  </small>
                </button>
              </div>
            </div>
          )}

          {/* 方式 1：车友分享裂变免费解锁 */}
          <div className="unlock-section">
            <div className="unlock-section-title">
              <Gift size={15} /> 分享裂变免费解锁（双方各送 {config.inviteBonusDays} 天全车通行证）
            </div>
            <div className="invite-my-box">
              <div>
                <small>我的专属车友邀请码（分享给朋友）</small>
                <strong>{accessState.myInviteCode}</strong>
              </div>
              <button type="button" className="unlock-chip-btn" onClick={() => void handleCopyInvite()}>
                {copiedCode ? <Check size={13} /> : <Copy size={13} />}
                {copiedCode ? '已复制链接' : '复制邀请车友'}
              </button>
            </div>
            <div className="invite-stats-row">
              <span>
                已成功邀请 <strong>{accessState.inviteCount || 0}</strong> 位车友 · 累计获赠{' '}
                <strong>{(accessState.inviteCount || 0) * config.inviteBonusDays}</strong> 天（好友点开链接自动到账）
              </span>
              {onSyncCloud && (
                <button
                  type="button"
                  className="invite-sync-btn"
                  disabled={syncing}
                  onClick={async () => {
                    setSyncing(true);
                    const res = await onSyncCloud();
                    setSyncing(false);
                    setFeedback({ ok: res.ok, text: res.message });
                  }}
                >
                  <RefreshCw size={12} /> {syncing ? '同步中' : '刷新到账'}
                </button>
              )}
            </div>
            {!accessState.invitedByCode ? (
              <div className="unlock-input-row">
                <input
                  type="text"
                  maxLength={8}
                  placeholder="输入车友 6 位邀请码（如 BR8K2P）"
                  value={inviteInput}
                  onChange={(e) => setInviteInput(e.target.value.toUpperCase())}
                />
                <button type="button" className="unlock-submit-btn" onClick={() => void handleInviteSubmit()}>
                  领 {config.inviteBonusDays} 天
                </button>
              </div>
            ) : (
              <div className="unlock-vip-note">
                已绑定好友邀请码 <strong>{accessState.invitedByCode}</strong>，继续把你的邀请码发给车友还能一起飙声浪！
              </div>
            )}
          </div>

          {/* 方式 2：VIP 免广告卡密激活 + 抖音私信联系 */}
          <div className="unlock-section">
            <div className="unlock-section-title">
              <Crown size={15} /> 尊享 VIP 卡密激活（全端通用 · 永久免广告）
            </div>
            <div className="unlock-input-row">
              <input
                type="text"
                maxLength={24}
                placeholder={isLocalDev ? '输入激活卡密（本地测试：ROAR-VIP-2026）' : '输入 8~16 位尊享激活卡密'}
                value={cardInput}
                onChange={(e) => setCardInput(e.target.value.toUpperCase())}
              />
              <button type="button" className="unlock-submit-btn gold" onClick={() => void handleRedeem()}>
                立即激活
              </button>
            </div>

            <div className="douyin-contact-card">
              <div className="douyin-contact-info">
                <div className="douyin-contact-title">
                  <MessageCircle size={14} color="#fbbf24" />
                  <span>获取卡密 / 车友合作 · 抖音私信联系</span>
                </div>
                <div className="douyin-contact-id">
                  抖音号：<strong>{douyinId}</strong>
                  <small>周卡 ¥6 · 月卡 ¥15 · 季卡 ¥39 · 半年 ¥68 · 年卡 ¥98</small>
                </div>
              </div>
              <button type="button" className="unlock-chip-btn gold" onClick={() => void handleCopyDouyin()}>
                {copiedDouyin ? <Check size={13} /> : <Copy size={13} />}
                {copiedDouyin ? '已复制' : '复制抖音号'}
              </button>
            </div>
          </div>

          {/* 预留区：原生 iOS / Android App 下载入口（仅网页版展示，后台配置链接后一键放开） */}
          {!inNativeApp && (
            <div className="app-download-card">
              <div className="app-download-head">
                <div className="app-download-icon">
                  <Smartphone size={18} color="#38bdf8" />
                </div>
                <div className="app-download-copy">
                  <strong>BimmerRoar 原生 App（iOS / Android）</strong>
                  <small>支持锁屏息屏照常轰鸣 · 切高德导航不断音 · CarPlay 自动点火 · 后续支持看广告免费解锁</small>
                </div>
              </div>
              <button
                type="button"
                className={`app-download-btn ${appUrl ? 'ready' : 'soon'}`}
                onClick={handleAppDownloadClick}
              >
                <Download size={14} />
                <span>{appUrl ? '立即下载 iOS / Android 客户端' : 'App 即将开放下载（敬请期待）'}</span>
              </button>
            </div>
          )}

          <div className="unlock-vip-note" style={{ textAlign: 'center', opacity: 0.72 }}>
            合规提示：本软件仅用于车厢内音响娱乐体验，行车时请严格遵守交通法规，切勿分心或超速驾驶。
          </div>
        </div>
      </div>
    </div>
  );
};
