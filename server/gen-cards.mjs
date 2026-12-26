// 一键批量生成 BimmerRoar 免广告卡密 SQL（直接导入 Cloudflare D1 即可在闲鱼/小红书自动发货！）
// 用法：node server/gen-cards.mjs lifetime 50 douyin > cards.sql

const [, , vipType = 'lifetime', countStr = '30', channel = 'direct'] = process.argv;
const count = Math.max(1, Math.min(1000, Number(countStr) || 30));
const days = vipType === 'lifetime' ? 36500 : vipType === 'month' ? 30 : 7;
const prefix = vipType === 'lifetime' ? 'BRV' : vipType === 'month' ? 'BRM' : 'BRW';
const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

function randPart(n) {
  let s = '';
  for (let i = 0; i < n; i++) s += chars[Math.floor(Math.random() * chars.length)];
  return s;
}

const now = Date.now();
console.log(`-- Generated ${count} ${vipType} cards for channel=${channel}`);
for (let i = 0; i < count; i++) {
  const code = `${prefix}-${randPart(4)}-${randPart(4)}`;
  console.log(
    `INSERT INTO redeem_cards (code, vip_type, days, channel, created_at) VALUES ('${code}', '${vipType}', ${days}, '${channel}', ${now});`
  );
}
