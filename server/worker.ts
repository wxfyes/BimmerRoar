/**
 * BimmerRoar Cloudflare Workers 商业化极简服务端
 * 负责：云端热控配置 / 设备建档与奖励同步 / 真实邀请裂变与防自刷 / 卡密核销 / 激励视频记录 / 静态资源托管
 */

interface D1StatementLike {
  bind: (...values: unknown[]) => D1StatementLike;
  first: <T = Record<string, unknown>>() => Promise<T | null>;
  run: () => Promise<unknown>;
}

interface D1DatabaseLike {
  prepare: (sql: string) => D1StatementLike;
  batch: (statements: D1StatementLike[]) => Promise<unknown[]>;
}

export interface Env {
  DB?: D1DatabaseLike;
  ASSETS?: { fetch: (request: Request) => Promise<Response> };
  MONETIZATION_ENABLED?: string; // 'true' | 'false'（iOS 提审期间可一键关掉商业锁！）
  FREE_CARS?: string; // 逗号分隔，如 'bmw-m4,bmw-i3-iconic,golf-gti'
  CONTACT_DOUYIN?: string; // 获取卡密与车友合作抖音号，默认 364457908
  APP_DOWNLOAD_URL?: string; // 预留原生 App 下载页链接（蓝奏云/123云盘）
  OTA_BUNDLE_URL?: string; // 单条国内高速 OTA 镜像直链（兼容保留）
  OTA_BUNDLE_URLS?: string; // 多条备用高速 OTA 镜像直链（英文逗号分隔，按优先级依次尝试，末尾永远保留原生兜底）
  LATEST_NATIVE_VERSION?: string; // 原生底包最新版本号（改动 Java/Swift 时在后台更新）
  MIN_NATIVE_VERSION?: string; // 要求最低原生底包版本号
  UPDATE_NOTES?: string; // 可选云端热控更新说明
  ANNOUNCEMENT?: string;
}

function jsonRes(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type'
    }
  });
}

function getClientIp(request: Request): string {
  const cfIp = request.headers.get('CF-Connecting-IP');
  if (cfIp) return cfIp.trim();
  const xff = request.headers.get('X-Forwarded-For');
  if (xff) return xff.split(',')[0].trim();
  return '';
}

function randomCode(): string {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let out = 'BR';
  for (let i = 0; i < 4; i++) {
    out += chars[Math.floor(Math.random() * chars.length)];
  }
  return out;
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    const path = url.pathname;

    // 非 /api/ 请求全部交给 Cloudflare Workers Static Assets 托管前端页面与音频
    if (!path.startsWith('/api/')) {
      if (env.ASSETS) {
        return env.ASSETS.fetch(request);
      }
      return new Response('Not Found', { status: 404 });
    }

    if (request.method === 'OPTIONS') {
      return jsonRes({ ok: true });
    }

    // 1. 云端热控配置（无需发版即可随时调免费车型、试用时长、App下载链接与提审开关）
    if (path === '/api/config' && request.method === 'GET') {
      const enabled = env.MONETIZATION_ENABLED !== 'false';
      const freeCarIds = (env.FREE_CARS || 'bmw-m4,bmw-i3-iconic,golf-gti')
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
      return jsonRes({
        monetizationEnabled: enabled,
        freeCarIds,
        trialHours: 48,
        adPassHours: 24,
        adDoublePassHours: 72,
        maxAdPassHours: 72,
        maxDailyAdRewards: 2,
        featureAdDays: 7,
        inviteBonusDays: 3,
        contactDouyin: env.CONTACT_DOUYIN || '364457908',
        appDownloadUrl: env.APP_DOWNLOAD_URL || '',
        announcement: env.ANNOUNCEMENT || ''
      });
    }

    // 1.5 软件版本与 OTA 热更新清单（免重装热更新 + 原生大版本引导）
    if (path === '/api/version' && request.method === 'GET') {
      let manifest: Record<string, unknown> = {
        version: '1.9.7',
        minNativeVersion: '1.9.5',
        bundlePath: '/ota/bundle.brp',
        size: 0,
        sha256: '',
        notes: '最新声浪与体验优化'
      };
      if (env.ASSETS) {
        try {
          const mRes = await env.ASSETS.fetch(new Request(new URL('/ota/manifest.json', request.url)));
          if (mRes.ok) {
            manifest = (await mRes.json()) as Record<string, unknown>;
          }
        } catch {
          // 忽略，使用兜底
        }
      }
      const origin = url.origin;
      const webVer = String(manifest.version || '1.9.7');
      const bundlePath = String(manifest.bundlePath || '/ota/bundle.brp');
      const nativeFallbackUrl = bundlePath.startsWith('http') ? bundlePath : `${origin}${bundlePath}`;

      const appendVer = (raw: string) =>
        `${raw}${raw.includes('?') ? '&' : '?'}v=${encodeURIComponent(webVer)}`;

      // 组装有序多通道更新源：优先使用环境变量配置的多个国内镜像，末尾永远保底保留原生 mnsl.2233023.xyz 通道！
      const mirrorList: string[] = [];
      const rawMulti = [env.OTA_BUNDLE_URLS || '', env.OTA_BUNDLE_URL || '']
        .join(',')
        .split(',')
        .map((s) => s.trim())
        .filter((s) => /^https?:\/\//i.test(s));
      for (const u of rawMulti) {
        const withVer = appendVer(u);
        if (!mirrorList.includes(withVer)) mirrorList.push(withVer);
      }
      if (!mirrorList.includes(nativeFallbackUrl)) {
        mirrorList.push(nativeFallbackUrl);
      }

      return jsonRes({
        webVersion: webVer,
        minNativeVersion: env.MIN_NATIVE_VERSION || String(manifest.minNativeVersion || '1.9.5'),
        latestNativeVersion: env.LATEST_NATIVE_VERSION || String(manifest.minNativeVersion || '1.9.5'),
        bundleUrl: mirrorList[0],
        bundleUrls: mirrorList,
        size: Number(manifest.size || 0),
        sha256: String(manifest.sha256 || ''),
        notes: env.UPDATE_NOTES || String(manifest.notes || '最新声浪与体验优化'),
        nativeDownloadUrl: env.APP_DOWNLOAD_URL || '',
        contactDouyin: env.CONTACT_DOUYIN || '364457908'
      });
    }

    // 以下数据库接口均要求已在 Cloudflare Worker 绑定 D1 数据库（变量名 DB）
    if (!env.DB) {
      return jsonRes({ ok: false, message: '云端数据库尚未绑定，请在 Cloudflare Worker 绑定 D1 (DB)' }, 503);
    }

    // 2. 设备建档与云端权益同步（保证分享人的邀请码已上云，并实时拉回好友邀请刚到账的 +3 天！）
    if (path === '/api/unlock/sync' && request.method === 'POST') {
      try {
        const body = (await request.json()) as { deviceId?: string; inviteCode?: string };
        const deviceId = String(body.deviceId || '').trim();
        const preferredCode = String(body.inviteCode || '').trim().toUpperCase();
        if (!deviceId || deviceId.length < 6) {
          return jsonRes({ ok: false, message: '设备参数无效' }, 400);
        }

        const now = Date.now();
        const ip = getClientIp(request);

        let row = await env.DB.prepare(
          'SELECT device_id, invite_code, invited_by, invite_count, trial_until, ad_pass_until, vip_type, vip_until FROM devices WHERE device_id = ?'
        )
          .bind(deviceId)
          .first<{
            device_id: string;
            invite_code: string;
            invited_by: string | null;
            invite_count: number;
            trial_until: number;
            ad_pass_until: number;
            vip_type: string;
            vip_until: number;
          }>();

        if (!row) {
          let codeToUse = /^BR[A-Z0-9]{4}$/.test(preferredCode) ? preferredCode : randomCode();
          // 防止邀请码撞车
          const existingCode = await env.DB.prepare('SELECT device_id FROM devices WHERE invite_code = ?')
            .bind(codeToUse)
            .first();
          if (existingCode) {
            codeToUse = randomCode();
          }

          await env.DB.prepare(
            `INSERT INTO devices (device_id, invite_code, invited_by, invite_count, first_seen_at, trial_until, ad_pass_until, vip_type, vip_until, last_ip, updated_at)
             VALUES (?, ?, NULL, 0, ?, ?, 0, 'none', 0, ?, ?)`
          )
            .bind(deviceId, codeToUse, now, now + 48 * 3600000, ip, now)
            .run();

          row = {
            device_id: deviceId,
            invite_code: codeToUse,
            invited_by: null,
            invite_count: 0,
            trial_until: now + 48 * 3600000,
            ad_pass_until: 0,
            vip_type: 'none',
            vip_until: 0
          };
        } else if (ip) {
          await env.DB.prepare('UPDATE devices SET last_ip = ?, updated_at = ? WHERE device_id = ?')
            .bind(ip, now, deviceId)
            .run();
        }

        return jsonRes({
          ok: true,
          inviteCode: row.invite_code,
          invitedBy: row.invited_by,
          inviteCount: row.invite_count || 0,
          trialUntil: row.trial_until || 0,
          adPassUntil: row.ad_pass_until || 0,
          vipType: row.vip_type || 'none',
          vipUntil: row.vip_until || 0,
          serverTime: now
        });
      } catch {
        return jsonRes({ ok: false, message: '同步失败，请稍后重试' }, 500);
      }
    }

    // 3. 卡密核销（防并发重复使用）
    if (path === '/api/unlock/redeem' && request.method === 'POST') {
      try {
        const body = (await request.json()) as { deviceId?: string; code?: string };
        const deviceId = String(body.deviceId || '').trim();
        const code = String(body.code || '').trim().toUpperCase();
        if (!deviceId || code.length < 6) {
          return jsonRes({ ok: false, message: '参数无效' }, 400);
        }

        const card = await env.DB.prepare('SELECT code, vip_type, days, used_by FROM redeem_cards WHERE code = ?')
          .bind(code)
          .first<{ code: string; vip_type: string; days: number; used_by: string | null }>();

        if (!card) {
          return jsonRes({ ok: false, message: '卡密不存在，请检查输入或私信抖音 364457908 获取' });
        }
        if (card.used_by && card.used_by !== deviceId) {
          return jsonRes({ ok: false, message: '该卡密已被其他设备兑换' });
        }

        const now = Date.now();
        const ip = getClientIp(request);

        // 支持老 VIP 续期叠加天数（例如先买周卡再买年卡，自动在原到期时间上叠加，绝不覆盖亏天数！）
        const existingDev = await env.DB.prepare('SELECT vip_type, vip_until FROM devices WHERE device_id = ?')
          .bind(deviceId)
          .first<{ vip_type: string | null; vip_until: number | null }>();
        const prevUntil = existingDev?.vip_until ?? 0;
        const baseTime = prevUntil > now && existingDev?.vip_type !== 'lifetime' ? prevUntil : now;
        const isAlreadyLifetime = existingDev?.vip_type === 'lifetime';
        const nextVipType = isAlreadyLifetime || card.vip_type === 'lifetime' ? 'lifetime' : card.vip_type;
        const vipUntil = nextVipType === 'lifetime' ? 9007199254740991 : baseTime + card.days * 86400 * 1000;

        await env.DB.batch([
          env.DB.prepare('UPDATE redeem_cards SET used_by = ?, used_at = ? WHERE code = ? AND (used_by IS NULL OR used_by = ?)')
            .bind(deviceId, now, code, deviceId),
          env.DB.prepare(
            `INSERT INTO devices (device_id, invite_code, first_seen_at, trial_until, vip_type, vip_until, last_ip, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?)
             ON CONFLICT(device_id) DO UPDATE SET vip_type = excluded.vip_type, vip_until = excluded.vip_until, last_ip = excluded.last_ip, updated_at = excluded.updated_at`
          ).bind(deviceId, randomCode(), now, now + 48 * 3600000, nextVipType, vipUntil, ip, now)
        ]);

        return jsonRes({
          ok: true,
          vipType: nextVipType,
          vipUntil,
          message: nextVipType === 'lifetime' ? '激活成功！永久尊享 VIP 已生效' : `激活成功！已到账 ${card.days} 天尊享 VIP 特权`
        });
      } catch {
        return jsonRes({ ok: false, message: '服务暂忙，请稍后重试' }, 500);
      }
    }

    // 4. 邀请码绑定（4重防刷校验：必须真实存在 + 禁自邀 + 每人限1次 + 防同IP无痕自刷）
    if (path === '/api/unlock/invite' && request.method === 'POST') {
      try {
        const body = (await request.json()) as { deviceId?: string; myInviteCode?: string; inviteCode?: string };
        const deviceId = String(body.deviceId || '').trim();
        const myCode = String(body.myInviteCode || '').trim().toUpperCase();
        const inviteCode = String(body.inviteCode || '').trim().toUpperCase();
        if (!deviceId || !/^BR[A-Z0-9]{4}$/.test(inviteCode)) {
          return jsonRes({ ok: false, message: '邀请码格式不正确（应为 BR 开头的 6 位字母数字）' }, 400);
        }

        const now = Date.now();
        const ip = getClientIp(request);
        const bonusMs = 3 * 86400 * 1000;
        const maxInviterUntil = now + 30 * 86400 * 1000; // 邀请人累计最多封顶 30 天

        // 校验 1：邀请码必须在数据库里真实存在
        const inviter = await env.DB.prepare(
          'SELECT device_id, invite_code, ad_pass_until, last_ip FROM devices WHERE invite_code = ?'
        )
          .bind(inviteCode)
          .first<{ device_id: string; invite_code: string; ad_pass_until: number; last_ip: string | null }>();

        if (!inviter) {
          return jsonRes({ ok: false, message: '邀请码不存在，请核对好友的 6 位邀请码' });
        }

        // 校验 2：严禁填写自己的邀请码
        if (inviter.device_id === deviceId) {
          return jsonRes({ ok: false, message: '不能填写自己的邀请码，请分享给车友填写哦' });
        }

        // 校验 3：检查当前设备是否已绑定过邀请码
        const me = await env.DB.prepare('SELECT invited_by, invite_code, trial_until, ad_pass_until FROM devices WHERE device_id = ?')
          .bind(deviceId)
          .first<{ invited_by: string | null; invite_code: string; trial_until: number; ad_pass_until: number }>();

        if (me?.invited_by) {
          return jsonRes({ ok: false, message: `你已绑定过邀请码 ${me.invited_by}` });
        }

        // 校验 4：防同一网络/无痕窗口自刷（同 IP 与邀请人一致，或同 IP 24 小时内已领过邀请）
        if (ip) {
          if (inviter.last_ip && inviter.last_ip === ip) {
            return jsonRes({ ok: false, message: '检测到与邀请人处于同一网络，请邀请真实车友使用哦' });
          }
          const recentSameIp = await env.DB.prepare(
            'SELECT id FROM invite_logs WHERE invitee_ip = ? AND created_at > ? LIMIT 1'
          )
            .bind(ip, now - 24 * 3600000)
            .first();
          if (recentSameIp) {
            return jsonRes({ ok: false, message: '当前网络今日已领取过车友邀请奖励，请勿重复刷取' });
          }
        }

        const nextInviterUntil = Math.min(maxInviterUntil, Math.max(inviter.ad_pass_until || 0, now) + bonusMs);
        const myBaseUntil = Math.max(me?.ad_pass_until || 0, me?.trial_until || now + 48 * 3600000, now);
        const nextMyUntil = myBaseUntil + bonusMs;
        const myCodeSafe = me?.invite_code || (/^BR[A-Z0-9]{4}$/.test(myCode) ? myCode : randomCode());

        await env.DB.batch([
          env.DB.prepare(
            `UPDATE devices SET ad_pass_until = ?, invite_count = COALESCE(invite_count, 0) + 1, updated_at = ? WHERE device_id = ?`
          ).bind(nextInviterUntil, now, inviter.device_id),
          env.DB.prepare(
            `INSERT INTO devices (device_id, invite_code, invited_by, invite_count, first_seen_at, trial_until, ad_pass_until, last_ip, updated_at)
             VALUES (?, ?, ?, 0, ?, ?, ?, ?, ?)
             ON CONFLICT(device_id) DO UPDATE SET invited_by = excluded.invited_by, ad_pass_until = excluded.ad_pass_until, last_ip = excluded.last_ip, updated_at = excluded.updated_at`
          ).bind(deviceId, myCodeSafe, inviteCode, now, now + 48 * 3600000, nextMyUntil, ip, now),
          env.DB.prepare(
            `INSERT INTO invite_logs (inviter_code, inviter_device_id, invitee_device_id, invitee_ip, created_at)
             VALUES (?, ?, ?, ?, ?)`
          ).bind(inviteCode, inviter.device_id, deviceId, ip || null, now)
        ]);

        return jsonRes({
          ok: true,
          adPassUntil: nextMyUntil,
          message: '绑定成功！你与邀请车友各获赠 3 天全车通行证！'
        });
      } catch {
        return jsonRes({ ok: false, message: '服务暂忙，请稍后重试' }, 500);
      }
    }

    // 5. 原生 App 激励视频完播服务端记录（后续可直接承接 AdMob / 穿山甲 SSV 回调）
    if (path === '/api/unlock/ad-reward' && request.method === 'POST') {
      try {
        const body = (await request.json()) as {
          deviceId?: string;
          rewardType?: string;
          transactionId?: string;
          adNetwork?: string;
        };
        const deviceId = String(body.deviceId || '').trim();
        const rewardType = String(body.rewardType || 'pass_24h');
        const txId = body.transactionId || `${deviceId}_${Date.now()}`;
        const now = Date.now();
        const addMs = rewardType === 'pass_72h' ? 72 * 3600000 : 24 * 3600000;
        const maxUntil = now + 72 * 3600000;

        await env.DB.batch([
          env.DB.prepare('INSERT OR IGNORE INTO ad_rewards_log (device_id, reward_type, ad_network, transaction_id, created_at) VALUES (?, ?, ?, ?, ?)')
            .bind(deviceId, rewardType, body.adNetwork || 'admob', txId, now),
          env.DB.prepare(
            `INSERT INTO devices (device_id, invite_code, first_seen_at, trial_until, ad_pass_until, total_ads, updated_at)
             VALUES (?, ?, ?, ?, ?, 1, ?)
             ON CONFLICT(device_id) DO UPDATE SET ad_pass_until = MIN(?, MAX(devices.ad_pass_until, ?) + ?), total_ads = devices.total_ads + 1, updated_at = ?`
          ).bind(deviceId, randomCode(), now, now + 48 * 3600000, Math.min(maxUntil, now + addMs), now, maxUntil, now, addMs, now)
        ]);

        return jsonRes({ ok: true, serverTime: now, addHours: addMs / 3600000 });
      } catch {
        return jsonRes({ ok: false, message: '记录失败' }, 500);
      }
    }

    return jsonRes({ ok: false, message: 'Not Found' }, 404);
  }
};
