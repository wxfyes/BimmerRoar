-- BimmerRoar Cloudflare D1 商业化数据库结构（KISS 零冗余，含邀请防刷日志）
-- 部署：npx wrangler d1 execute bimmerroar-db --remote --file=./server/schema.sql

CREATE TABLE IF NOT EXISTS devices (
  device_id TEXT PRIMARY KEY,
  invite_code TEXT UNIQUE NOT NULL,
  invited_by TEXT,
  invite_count INTEGER DEFAULT 0,
  first_seen_at INTEGER NOT NULL,
  trial_until INTEGER NOT NULL,
  ad_pass_until INTEGER DEFAULT 0,
  vip_type TEXT DEFAULT 'none',
  vip_until INTEGER DEFAULT 0,
  total_ads INTEGER DEFAULT 0,
  last_ip TEXT,
  channel TEXT DEFAULT 'direct',
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS invite_logs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  inviter_code TEXT NOT NULL,
  inviter_device_id TEXT NOT NULL,
  invitee_device_id TEXT NOT NULL,
  invitee_ip TEXT,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS redeem_cards (
  code TEXT PRIMARY KEY,
  vip_type TEXT NOT NULL, -- 'week' | 'month' | 'lifetime'
  days INTEGER NOT NULL,
  used_by TEXT,
  used_at INTEGER,
  channel TEXT DEFAULT 'direct',
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS ad_rewards_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  device_id TEXT NOT NULL,
  reward_type TEXT NOT NULL,
  ad_network TEXT DEFAULT 'admob',
  transaction_id TEXT UNIQUE,
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_devices_invite ON devices(invite_code);
CREATE INDEX IF NOT EXISTS idx_invite_logs_ip ON invite_logs(invitee_ip, created_at);
CREATE INDEX IF NOT EXISTS idx_cards_used ON redeem_cards(used_by);
