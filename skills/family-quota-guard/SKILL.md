---
name: family-quota-guard
description: 管理 Google 家庭组周额度同步、母号阈值限额、额度分配、邀请令牌与离线宽限策略。当用户需要打开 Family Quota Guard 面板、部署 Cloudflare Worker 同步后端、初始化母号、加入家庭组、查看成员用量或排查额度拦截时激活。
---

# Family Quota Guard 使用与运维指南

本插件通过 **Cloudflare Worker（SQLite Durable Objects，免费套餐可用）** 实时同步 Google 家庭组周额度，并通过 Antigravity 生命周期 Hooks（`PreInvocation` / `PreToolUse` / `PostInvocation` / `Stop`）在成员达到阈值、需要强制更新或离线超时时自动阻断继续消耗（v1.3.3 起已取消预留底线，100% 真实额度全额分配）。

## 1. 常用 MCP 工具

所有工具位于 `family-quota-guard_quota` 服务下：

- `quota_open_dashboard`：在侧边栏打开可视化管理面板（母号后台 / 成员视图 / 初始化向导）。
- `quota_status`：查看当前同步状态、本人（母号可见全部成员）用量、阈值与拦截状态。
- `quota_sync_now`：立即执行 `agy usage --json` 采集并同步到 Cloudflare Worker。
- `quota_setup_master`：母号在 Worker 上创建家庭组。
- `quota_join_family`：成员凭 `fqg1:...` 加入令牌加入家庭组。
- `quota_create_invite`：母号生成邀请码（完整的 `fqg1:...` 令牌在面板「邀请与成员包」页查看和复制）。
- `quota_remove_invalid_invites`：母号移除单个或批量清理全部失效邀请令牌（已吊销/已用尽/已过期）。
- `quota_manage_member`：母号调整成员 Gemini / Claude(3P) 周额度阈值（`0` = 禁止使用，`null` = 不限）、暂停/恢复或移除成员（成员用量已改为云端自动异步校准，官方/自然/重置卡重置时自动全员重置；打开 AGY 成员上线后会主动同步一次云端状态）。
- `quota_update_policy`：母号切换 `shared_pool` / `individual` 模式、修改离线宽限策略以及 `resetReleasePolicy`（重置前消息提醒与共享自由额度池规则）和 `updatePolicy`（强制更新版本）。
- `quota_arbitrate_unattributed`：母号手动仲裁未归因额度，将指定额度桶的未归因消耗平摊给家庭组成员（支持部分平摊、排除母号、指定成员列表与审计备注）。
- `quota_undo_rollover`：母号撤销同周期误触发的非自然重置（bonus_reset），合并成员归档并按真实余量校准。
- `quota_contribute_quota`：成员或母号在共享池模式下将当前剩余周额度贡献至「共享自由额度池」或定向赠予给指定家庭成员（仅本周期有效，精确到 `0.01%`）。
- `quota_push_update`：母号推送目标版本并开启「强制更新后使用」（低版本成员含 v1.3.1 旧版将被拦截直至完成一键热更新）。
- `quota_get_audit`：母号查看异常告警（无归因消耗）、审计事件与历史周周期归档。
- `quota_check_update`：从 GitHub 仓库（`TomSonny/FamilyGroup` `main`）检查新版本。
- `quota_hot_update`：从 GitHub 拉取并热更新插件（不覆盖 `node_modules` 与成员凭证，完成后自动重载 MCP）。

## 2. 3 步部署 Cloudflare Worker

```powershell
cd "$env:USERPROFILE\.gemini\config\plugins\family-quota-guard\cloudflare-worker"
npx wrangler login
npx wrangler deploy
```

如需防止未授权建组，可设置 `BOOTSTRAP_SECRET`：

```powershell
npx wrangler secret put BOOTSTRAP_SECRET
```

## 3. 计费口径说明

- **`shared_pool`（默认，适配 Google One 家庭共享池）**：
  - 分别追踪 `gemini`（`gemini-weekly`）与 `thirdParty`（`3p-weekly`）双桶（独立周期重置，互不干扰）。
  - 每次 `agy usage --json` 采集后自动计算池子下降量：单人活跃时 100% 归因；多人并发时按加权 Token 成本（未命中输入×1 + 缓存×0.1 + 输出×4，再乘模型档位权重）按比例分摊，并校准 EMA 单价用于两次快照间的乐观预估。
  - 若共享池下降 ≥ 0.5% 且无任何成员上报活跃，记入「无归因消耗」并触发告警；母号可在面板或调用 `quota_arbitrate_unattributed` 手动将其平摊给指定或全部家庭组成员。
- **`individual`**：按各成员自身 `1 - remaining_fraction` 统计。

## 4. 故障排查

- 拦截日志位于 `${PLUGIN_DATA}/logs/hooks.log`。
- 若 `PreInvocation` 提示离线宽限超时：请检查网络能否访问 Worker `/healthz`，恢复后在面板点击「立即同步」。
- 若 `agy usage --json` 未采集到数据：确认本机已安装并登录 `agy` CLI（Windows 默认路径 `%LOCALAPPDATA%\agy\bin\agy.exe`）。
- 切勿手动修改 `${PLUGIN_DATA}/config.json` 或 `state.json` 来绕过阈值限制。
