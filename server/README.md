# BimmerRoar 商业化云端服务（Cloudflare Workers + D1）

本目录提供 0 固定成本（Cloudflare 免费额度足够支撑数万日活）的商业化后端接口，包含：
- `GET /api/config`：下发商业开关、免费车型、试用时长与激励奖励时长（支持提审期一键关锁）
- `POST /api/unlock/redeem`：8 位免广告 VIP 卡密核销与设备绑定
- `POST /api/unlock/invite`：6 位车友邀请码裂变（双方各得 3 天全车通行证）
- `POST /api/unlock/ad-reward`：激励广告观看流水记录

> 前端内置优雅离线降级：在尚未部署本服务或弱网/断网时，前端自动平滑运行本地通行证与默认配置，绝不白屏或报错。

## 一键部署步骤

### 1. 创建 D1 数据库并建表
```powershell
npx wrangler d1 create bimmerroar-db
# 复制输出的 database_id 到 wrangler.jsonc 的 d1_databases 配置中
npx wrangler d1 execute bimmerroar-db --remote --file=server/schema.sql
```

### 2. 批量生成发卡卡密（发小红书/咸鱼/发卡网）
```powershell
# 生成 50 张永久 VIP 卡密，并导出可导入 D1 的 SQL 文件
node server/gen-cards.mjs lifetime 50 > server/cards_lifetime.sql
npx wrangler d1 execute bimmerroar-db --remote --file=server/cards_lifetime.sql

# 生成 50 张 30 天月卡（支持 lifetime / year / month / week）
node server/gen-cards.mjs month 50 > server/cards_month.sql
npx wrangler d1 execute bimmerroar-db --remote --file=server/cards_month.sql
```

### 3. 在 `wrangler.jsonc` 绑定 Worker 与 D1
```jsonc
{
  "name": "bimmerroar",
  "main": "server/worker.ts",
  "assets": {
    "directory": "./dist",
    "binding": "ASSETS"
  },
  "d1_databases": [
    {
      "binding": "DB",
      "database_name": "bimmerroar-db",
      "database_id": "<替换成步骤1生成的database_id>"
    }
  ],
  "vars": {
    "MONETIZATION_ENABLED": "true"
  }
}
```

### 4. iOS App Store 提审一键免锁开关
提审前只需将 Cloudflare 环境变量 `MONETIZATION_ENABLED` 设为 `"false"`，App 冷启动拉取 `/api/config` 后自动切换为全车免费无锁展示；审核通过后改回 `"true"` 立即生效，无需重新发版。
