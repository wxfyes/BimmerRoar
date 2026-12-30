// 零依赖 OTA 热更新包生成器：把 dist/ 打包成高压缩 BRP1 归档（RFC 1951 raw deflate）
// Android (Inflater(true)) 与 iOS (NSData.decompressed(using: .zlib)) 均原生零依赖秒解！

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';

if (process.env.SKIP_OTA_BUNDLE === '1') {
  console.log('[build-ota] SKIP_OTA_BUNDLE=1, skipped packing dist/ota inside native app.');
  process.exit(0);
}

const rootDir = process.cwd();
const distDir = path.join(rootDir, 'dist');
const otaDir = path.join(distDir, 'ota');
const pkg = JSON.parse(fs.readFileSync(path.join(rootDir, 'package.json'), 'utf8'));

if (!fs.existsSync(distDir)) {
  console.error('[build-ota] dist/ does not exist, run vite build first.');
  process.exit(1);
}

function collectFiles(dir, base = '') {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const rel = base ? `${base}/${entry.name}` : entry.name;
    // 跳过 ota 自身以及大体积源码 map（如有）
    if (rel === 'ota' || rel.startsWith('ota/') || entry.name.endsWith('.map')) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...collectFiles(full, rel));
    } else if (entry.isFile()) {
      out.push({ rel, full });
    }
  }
  return out;
}

const files = collectFiles(distDir).sort((a, b) => a.rel.localeCompare(b.rel));
const chunks = [];

// 头部：4 字节魔数 'BRP1' + 4 字节大端文件总数
const header = Buffer.alloc(8);
header.write('BRP1', 0, 4, 'ascii');
header.writeUInt32BE(files.length, 4);
chunks.push(header);

for (const f of files) {
  const relBuf = Buffer.from(f.rel, 'utf8');
  const dataBuf = fs.readFileSync(f.full);
  const meta = Buffer.alloc(6 + relBuf.length);
  meta.writeUInt16BE(relBuf.length, 0);
  relBuf.copy(meta, 2);
  meta.writeUInt32BE(dataBuf.length, 2 + relBuf.length);
  chunks.push(meta, dataBuf);
}

const rawArchive = Buffer.concat(chunks);
const compressed = zlib.deflateRawSync(rawArchive, { level: 9 });
const sha256 = crypto.createHash('sha256').update(compressed).digest('hex');

fs.mkdirSync(otaDir, { recursive: true });
fs.writeFileSync(path.join(otaDir, 'bundle.brp'), compressed);

const manifest = {
  version: String(pkg.version || '1.9.8'),
  minNativeVersion: '1.9.5',
  bundlePath: '/ota/bundle.brp',
  size: compressed.length,
  fileCount: files.length,
  sha256,
  notes: '补齐真车采样2-18码低速柔音并平滑1档末段音量、修复爬坡稳踩油门被惯导抬头误判成滑行、新增R档倒车智能识别柔音防假弹射（保留原汁原味松油滑行质感）',
  builtAt: new Date().toISOString()
};

fs.writeFileSync(path.join(otaDir, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n', 'utf8');

console.log(
  `[build-ota] v${manifest.version} packed ${files.length} files -> dist/ota/bundle.brp (${(compressed.length / 1024 / 1024).toFixed(2)} MB, sha256=${sha256.slice(0, 12)}...)`
);
