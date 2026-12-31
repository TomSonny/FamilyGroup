# Family Quota Guard

用于 **Google Antigravity** 的家庭组周额度同步与管控插件：通过 **Cloudflare Worker 免费套餐** 24 小时在线同步家庭组成员的周额度用量，支持母号查看全员进度、设置每名成员的周额度阈值、取消预留底线并将 100% 真实额度全额分配给母号与成员，并在到达阈值或离线超时时自动阻断继续消耗。

## 核心能力

- **24 小时云端同步（Cloudflare Workers Free 套餐）**：基于 SQLite-backed Durable Objects，零外部依赖，单条 `npx wrangler deploy` 命令即可部署（每天免费 100,000 请求）。
- **双桶共享周额度池 + 独立额度切换**：
  - 默认 `shared_pool` 模式：分别统计 **Gemini** 与 **Claude / GPT（3P）** 周额度桶，结合 `agy usage --json` 官方余量快照与 `transcript.jsonl` 加权 Token 归因（单人活跃 100% 归因，多人并发按成本比例分摊）。
  - 支持母号一键切换为 `individual`（按成员各自 `1 - remaining_fraction` 统计）。
- **硬拦截与 100% 真实额度全额分配（v1.3.3）**：
  - 已取消预留底线，真实可用周额度 100% 全额分配给母号与家庭成员；成员用量达到个人上限（支持设为 `0%` 彻底禁用某个模型桶）或被母号暂停时，`PreInvocation` / `PreToolUse` Hook 自动拦截并给出明确原因与重置时间。
- **离线宽限 + 严格拦截（默认 10 分钟）**：
  - 宽限期内继续按本地缓存阈值 + 离线增量估算拦截；超时仍无法连接同步服务则严格阻断。网络恢复后自动冲刷 `outbox.jsonl` 并幂等去重。
- **周额度重置前 4 小时提醒与共享自由额度池**：
  - 当 Gemini 或 Claude / GPT（3P）周额度距离周期重置不足 `4` 小时（可在策略中调整 `0~48` 小时），插件会通过对话 Hook（去重提示，母号与成员均可见）及控制台横幅发出提醒。
  - 默认开启「共享自由额度池」：进入重置前窗口的额度桶会将剩余 100% 真实额度自动分配至自由额度池，所有未暂停/未吊销成员均可突破个人周阈值继续使用直至周期重置；可在全局策略中单独开关是否允许上限 `0%` 成员参与。
- **剩余额度贡献与定向赠予（v1.3.2）**：
  - 在共享池模式下，成员（及母号）可将当前剩余周额度按可调节滑块或精确百分比（`0.01%` 精度）随时贡献至「共享自由额度池」（本周期全员超额可用，无预留底线，可用尽 100% 真实余量），或定向赠予给指定家庭成员（"赠予给谁"），下周期自动重置还原。
- **热更新推送与强制更新（v1.3.2）**：
  - 母号可在面板「全局策略与审计」或通过 `quota_push_update` 推送目标版本并开启「强制更新后使用」。低于 `minRequiredVersion` 的子成员（含 v1.3.1 旧版兼容拦截垫片）将被拦截直至完成一键热更新后自动解锁。
- **异常检测与手动仲裁**：
  - 共享池下降 ≥ 0.5% 且无活跃上报时记录「无归因消耗」告警。
  - 母号可在控制台或通过 MCP 工具将未归因消耗手动仲裁平摊给全部或指定家庭组成员（精确到 `0.01%`，同步计入阈值判定与审计日志，并自动标记已处理的异常告警）。
  - 成员超过 15 分钟未上报心跳时在母号面板提示。
- **云端自动异步校准与全员重置（v1.3.4）**：
  - 已移除手动「重置用量」功能，改由云端以实际查询到的官方剩余额度为标准自动异步校准差额。
  - 在 **官方重置 / 自然周期重置 / 重置卡手动重置**（含 `reset_time` 偏移 ≥10 分钟、`reset_time` 省略归满、余量回升 ≥2%、状态失步自愈）时均会自动触发家庭组全员该桶额度重置。
  - 用户打开 Antigravity（MCP 启动、`SessionStart` Hook 与打开面板）成员上线后，会主动同步一次云端最新额度状态并异步触发本机真实额度校准；母号与成员手动点击「立即同步」皆可同步最新状态。
- **失效邀请令牌清理（v1.3.4）**：
  - 母号可在「邀请与成员包」页单独移除或一键清理全部已吊销/已用尽/已过期的邀请令牌（或调用 `quota_remove_invalid_invites`）；成员端若令牌失效也可一键移除并重新加入。
- **代理自适应同步、自由池离线放行与稳定性修复（v1.3.5）**：
  - 新增零依赖 `httpTransport`：自动识别环境代理与 Windows/macOS 系统代理（自动绕过回环地址与 `NO_PROXY`/`ProxyOverride`），代理不可达时自动回退直连，支持跨域重定向剥离鉴权头。
  - 放宽 Hook 与同步超时并支持网络不可达/`5xx` 自动重试与后台自愈同步，修复 `state.json` 并发覆盖竞态。
  - 自由池开放期优先于离线宽限超时拦截，修复成员贡献自由池历史超额 `pendingOverflow` 误判、重置空窗期回弹拦截以及本机时钟偏差（`serverClockOffsetMs`），并优化成员机无 `agy` CLI 时的同步提示与状态徽标。
- **100% 锚定 ≤1% 误差守恒、防抖低水位与误重置撤销（v1.3.6）**：
  - 共享池引入单调低水位保护（上游临时回弹不再抬高水线、不再侵蚀未归因或重复记账）与跨成员乱序快照防护（采集启动时固定 `capturedAt`）。
  - 收紧同周期 `bonus_reset` 判定并新增 2 帧回升确认机制（`pendingUpward` + `needsVerificationSync`），`cycleStartRemainingFraction` 固定锚定 `100%`，任何重置均即时校准至真实已用占比（误差严格 ≤ 1%，并支持超额虚增自动等比例缩回）。
  - 后台轮询缩短为 `60s` 并支持重置前/确认期快速追采；拦截态或过期未刷新时 `PreInvocation` 绕过缓存 TTL 强制即时同步；新增母号 `quota_undo_rollover` 接口与历史归档「撤销误重置并校准」按钮。
- **原生 MCP App 可视化控制台**：
  - 支持从侧边栏（`+`）或全局左侧导航直接打开 **Family Quota Guard**。
  - 全量额度池采用主题自适应 SVG **圆环仪表盘**展示（母号视图直接展示「已分配总额」并对比 100% 满额分配情况），母号视图额外展示**母号账号 5 小时双额度**（Gemini & Claude/GPT 3P），并常驻展示**共享自由额度池**可视化状态（开放中显示剩余/已分配/已消耗圆环，待开放显示预计释放额度与开放倒计时）。

## 快速开始

### 1. 部署 Cloudflare Worker（只需母号操作一次）

```powershell
cd "$env:USERPROFILE\.gemini\config\plugins\family-quota-guard\cloudflare-worker"
npx wrangler login
npx wrangler deploy
```

（可选）保护初始化接口：
```powershell
npx wrangler secret put BOOTSTRAP_SECRET
```

### 2. 母号初始化

在 Antigravity 打开 **Family Quota Guard** 面板 → **「我是母号（创建家庭组）」** → 填入 Worker URL、家庭组名称与离线宽限时间 → 点击「创建家庭组并初始化母号」。

### 3. 成员加入

1. 母号在面板 **「邀请与成员包」** 页生成邀请令牌（`fqg1:...`）。
2. 成员在自己的 Antigravity 安装本插件后，打开 **Family Quota Guard** 面板 → **「我是成员（加入家庭组）」** → 粘贴令牌即可自动加入并激活同步与拦截。

## 插件热更新（GitHub 维护仓库）

本项目在 [TomSonny/FamilyGroup](https://github.com/TomSonny/FamilyGroup)（`main` 分支）维护。

- **自动检测**：插件每 6 小时自动检查一次 GitHub `main` 分支上的 `plugin.json` 版本号。
- **面板一键热更新**：打开 **Family Quota Guard** 面板 → 点击 **「检查更新」**，发现新版本后点击 **「一键热更新」**（或直接对话调用 `quota_check_update` / `quota_hot_update`）。
- **安全无损**：
  - 通过普通 zip 包安装的成员端**无需安装 `git`**、**无需重新 `npm install`**，也**不会覆盖** `node_modules` 或成员本地凭证（`plugin_data`）；
  - 通过 `git clone` 维护的开发端会自动执行 `git pull --ff-only origin main`（若存在未提交修改默认中止保护）；
  - 完成后 Hooks 与新版面板立即生效，MCP 服务会在 1 秒内自动触发重载。

## 开发与校验

```powershell
cd "$env:USERPROFILE\.gemini\config\plugins\family-quota-guard"
npm run build:ui
npm run verify
npm run pack:member
```

## 架构说明与边界

- 额度硬拦截由本机 Antigravity 客户端的 `hooks.json` 执行；如果某成员在本机卸载/禁用插件或绕过客户端直接使用网页端消耗同一家庭组额度，共享池会检测到「无归因消耗」并向母号告警。
- `agy usage --json` 在 Windows 上约需 10 秒，因此**绝不会**在 Hook 主路径同步调用，仅在后台 `refresh-worker.mjs`、MCP 定时轮询或用户点击「立即同步」时执行。
