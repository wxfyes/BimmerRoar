// 一键批量生成 BimmerRoar 尊享 VIP 卡密（密码学真随机，直接导入 Cloudflare D1 即刻生效）
// 用法：node server/gen-cards.mjs <week|month|quarter|halfyear|year|lifetime> <数量> [渠道]
// 批量五档同生：node server/gen-cards.mjs all 10 douyin

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const TIERS = {
  week: { days: 7, prefix: 'BRW', label: '周卡（7天 · ¥6）' },
  month: { days: 30, prefix: 'BRM', label: '月卡（30天 · ¥15）' },
  quarter: { days: 90, prefix: 'BRQ', label: '季卡（90天 · ¥39）' },
  halfyear: { days: 180, prefix: 'BRH', label: '半年卡（180天 · ¥68）' },
  year: { days: 365, prefix: 'BRY', label: '年卡（365天 · ¥98）' },
  lifetime: { days: 36500, prefix: 'BRV', label: '内部永久尊享卡' }
};

const CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

function randPart(n) {
  const bytes = crypto.randomBytes(n);
  let s = '';
  for (let i = 0; i < n; i++) {
    s += CHARS[bytes[i] % CHARS.length];
  }
  return s;
}

function genBatch(typeKey, count, channel, now) {
  const spec = TIERS[typeKey];
  if (!spec) {
    throw new Error(`Unsupported tier: ${typeKey}`);
  }
  const codes = new Set();
  while (codes.size < count) {
    codes.add(`${spec.prefix}-${randPart(4)}-${randPart(4)}`);
  }
  const list = [...codes];
  const sqlLines = [
    `-- ${spec.label} x ${count} (channel=${channel})`,
    ...list.map(
      (code) =>
        `INSERT INTO redeem_cards (code, vip_type, days, channel, created_at) VALUES ('${code}', '${typeKey}', ${spec.days}, '${channel}', ${now});`
    )
  ];
  return { spec, list, sqlLines };
}

const [, , argType = 'all', countStr = '10', channel = 'douyin', outBase = ''] = process.argv;
const count = Math.max(1, Math.min(1000, Number(countStr) || 10));
const now = Date.now();
const targetTiers = argType === 'all' ? ['week', 'month', 'quarter', 'halfyear', 'year'] : [argType];

const allSql = [`-- BimmerRoar VIP 卡密入库 SQL（生成时间：${new Date(now).toISOString()}）`];
const allTxt = [
  `BimmerRoar 尊享 VIP 卡密发卡台账（生成时间：${new Date(now).toLocaleString('zh-CN')}）`,
  '⚠️ 请妥善保管本文件，切勿公开上传；发出一张可在后面打 [已售] 标记。',
  ''
];

for (const tier of targetTiers) {
  const { spec, list, sqlLines } = genBatch(tier, count, channel, now);
  allSql.push('', ...sqlLines);
  allTxt.push(`=== ${spec.label}（共 ${count} 张）===`);
  list.forEach((c, i) => {
    allTxt.push(`${String(i + 1).padStart(2, '0')}. ${c}   [未售]`);
  });
  allTxt.push('');
}

if (outBase) {
  const sqlPath = path.resolve(`${outBase}.sql`);
  const txtPath = path.resolve(`${outBase}.txt`);
  fs.writeFileSync(sqlPath, allSql.join('\n') + '\n', 'utf8');
  fs.writeFileSync(txtPath, allTxt.join('\n') + '\n', 'utf8');
  console.log(`Generated:\n- SQL: ${sqlPath}\n- TXT: ${txtPath}`);
} else {
  console.log(allSql.join('\n'));
}
