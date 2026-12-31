# Family Quota Guard — Cloudflare Worker 同步后端

零外部依赖、基于 **SQLite-backed Durable Objects** 的家庭组周额度同步服务，完全兼容 Cloudflare **Workers Free 免费套餐**（100,000 请求/天，强一致存储，无需手动创建 KV 或 D1）。

## 3 步部署（约 2 分钟）

1. **登录 Cloudflare**（在本目录运行）：
   ```bash
   cd cloudflare-worker
   npx wrangler login
   ```
2. **一键部署**：
   ```bash
   npx wrangler deploy
   ```
   部署完成后终端会打印你的 Worker 地址，例如：
   `https://family-quota-guard-sync.<your-subdomain>.workers.dev`
3. **（可选）设置创建家庭组口令**：
   如果你希望防止陌生人调用 `/api/families/init` 创建家庭组，可以设置 `BOOTSTRAP_SECRET`：
   ```bash
   npx wrangler secret put BOOTSTRAP_SECRET
   ```
4. **（可选）私有 GitHub 仓库热更新代理**：
   如果插件维护仓库保持 Private，可配置只读 Fine-grained PAT（仅授权 `Contents: Read-only`），让所有成员通过本 Worker 代理一键热更新而无需在本地配任何 GitHub 凭证：
   ```bash
   npx wrangler secret put GITHUB_TOKEN
   ```
   随后在 Antigravity 的 **Family Quota Guard** 面板「初始化母号」时填写同一个 Worker URL（及可选的 `bootstrapSecret`）即可完成建组！

## 健康检查

浏览器或终端访问 `https://<你的worker域名>/healthz`，返回 `{"ok":true,"service":"family-quota-guard-sync","version":"1.3.6"}` 即部署成功。

## 关键接口

- `GET /healthz`
- `POST /api/families/init`（母号建组）
- `POST /api/families/:familyId/join`（凭邀请码加入）
- `GET /api/families/:familyId/state`（拉取状态；母号可见全量，成员仅见本人及共享池）
- `POST /api/families/:familyId/authorize`（模型调用前实时鉴权）
- `POST /api/families/:familyId/report`（上报 turn Token 记录与 `agy usage --json` 快照）
- `POST /api/families/:familyId/heartbeat`（心跳）
- `POST /api/families/:familyId/contribute`（成员/母号贡献剩余额度至自由池或定向赠予其他成员）
- 可选环境变量：`MIN_REQUIRED_VERSION`、`FORCE_UPDATE`（强制成员端最低版本号）
- 母号专用：`POST/DELETE /invites`（含批量清理失效令牌）、`DELETE /invites/:code?purge=1`（移除单个失效令牌）、`PATCH/DELETE /members/:memberId`、`PATCH /policy`、`POST /arbitrate`（未归因额度仲裁平摊）、`POST /updates/push`（推送热更新与强制更新策略）、`GET /audit`
