import fs from 'node:fs';
import path from 'node:path';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { PLUGIN_ROOT, PLUGIN_VERSION, resolveDataDir } from './config.mjs';
import { QuotaManager } from './manager.mjs';

const APP_URI = 'ui://family-quota/dashboard.html';
const DATA_DIR = resolveDataDir();
const manager = new QuotaManager(DATA_DIR);

function getDashboardHtmlPath() {
  return process.env.FAMILY_QUOTA_APP_HTML || path.join(PLUGIN_ROOT, 'dist', 'dashboard.html');
}

function okModel(payload) {
  return {
    content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }],
    structuredContent: payload,
  };
}

function okApp(status, summaryText = 'OK') {
  return {
    content: [{ type: 'text', text: summaryText }],
    structuredContent: status,
  };
}

function errResult(err) {
  const msg = err instanceof Error ? err.message : String(err);
  return {
    isError: true,
    content: [{ type: 'text', text: `Error: ${msg}` }],
  };
}

export function createQuotaMcpServer() {
  const server = new McpServer({
    name: 'family-quota-guard',
    version: PLUGIN_VERSION,
  });

  server.registerResource(
    'family-quota-dashboard',
    APP_URI,
    {
      title: 'Family Quota Guard Panel',
      description: 'Interactive dashboard for Google Family Group weekly quota sync, per-member caps, reserve floor, and invite token management.',
      mimeType: 'text/html;profile=mcp-app',
      _meta: {
        ui: {
          prefersBorder: false,
        },
      },
    },
    async () => {
      const htmlPath = getDashboardHtmlPath();
      const html = fs.readFileSync(htmlPath, 'utf8');
      return {
        contents: [
          {
            uri: APP_URI,
            mimeType: 'text/html;profile=mcp-app',
            text: html,
          },
        ],
      };
    }
  );

  // Entrypoint tool: opens interactive dashboard in side pane or sidebar
  server.registerTool(
    'quota_open_dashboard',
    {
      title: 'Family Quota Guard',
      description: '打开 Family Quota Guard 可视化控制面板（支持母号初始化、成员加入、共享池监控、成员阈值管理、邀请令牌生成与全局策略设置）。',
      inputSchema: {},
      _meta: {
        ui: {
          resourceUri: APP_URI,
        },
        'com.google.antigravity/ui': {
          entrypoints: [
            { type: 'aux_pane', title: 'Family Quota Guard' },
            { type: 'global', title: 'Family Quota Guard' },
          ],
        },
      },
    },
    async () => {
      try {
        const status = manager.getLocalStatus();
        return okModel(manager.getSafeSummaryForModel(status));
      } catch (err) {
        return errResult(err);
      }
    }
  );

  server.registerTool(
    'quota_status',
    {
      title: 'Get Family Quota Status',
      description: '查看当前家庭组周额度同步状态、本人（或母号视角下全部成员）用量、阈值、分配汇总与离线宽限状态（无预留底线，100% 真实额度全额分配）。',
      inputSchema: {},
    },
    async () => {
      try {
        const status = manager.getLocalStatus();
        return okModel(manager.getSafeSummaryForModel(status));
      } catch (err) {
        return errResult(err);
      }
    }
  );

  server.registerTool(
    'quota_sync_now',
    {
      title: 'Sync Family Quota Now',
      description: '立即采集本机 agy usage --json 快照，冲刷离线队列并同步到 Cloudflare Worker 家庭组后端。',
      inputSchema: {
        collectUsage: z.boolean().optional().default(true).describe('是否同时执行 agy usage --json 采集最新官方余量'),
      },
    },
    async ({ collectUsage }) => {
      try {
        const status = await manager.syncNow({ collectUsage: collectUsage !== false });
        return okModel(manager.getSafeSummaryForModel(status));
      } catch (err) {
        return errResult(err);
      }
    }
  );

  server.registerTool(
    'quota_setup_master',
    {
      title: 'Initialize Family Master',
      description: '母号在 Cloudflare Worker 上创建家庭组并保存配置（不向模型返回原始密钥）。',
      inputSchema: {
        workerUrl: z.string().describe('Cloudflare Worker HTTPS 地址'),
        familyName: z.string().optional().default('我的家庭组'),
        displayName: z.string().optional().default('母号管理员'),
        mode: z.enum(['shared_pool', 'individual']).optional().default('shared_pool'),
        geminiReserveFloorPct: z.number().min(0).max(100).optional().default(0).describe('已废弃（v1.3.3 起取消预留底线，恒为 0%）'),
        thirdPartyReserveFloorPct: z.number().min(0).max(100).optional().default(0).describe('已废弃（v1.3.3 起取消预留底线，恒为 0%）'),
        offlineMode: z.enum(['grace_strict', 'strict', 'cache_only']).optional().default('grace_strict'),
        graceMinutes: z.number().min(0).max(1440).optional().default(10),
        bootstrapSecret: z.string().optional(),
      },
    },
    async (args) => {
      try {
        const status = await manager.setupMaster(args);
        return okModel(manager.getSafeSummaryForModel(status));
      } catch (err) {
        return errResult(err);
      }
    }
  );

  server.registerTool(
    'quota_join_family',
    {
      title: 'Join Family Group',
      description: '成员使用母号生成的 fqg1:... 加入令牌（或 workerUrl + familyId + inviteCode）加入家庭组。',
      inputSchema: {
        joinToken: z.string().optional().describe('fqg1: 开头的加入令牌'),
        workerUrl: z.string().optional(),
        familyId: z.string().optional(),
        inviteCode: z.string().optional(),
        displayName: z.string().optional().default('家庭成员'),
      },
    },
    async (args) => {
      try {
        const status = await manager.joinFamily(args);
        return okModel(manager.getSafeSummaryForModel(status));
      } catch (err) {
        return errResult(err);
      }
    }
  );

  server.registerTool(
    'quota_create_invite',
    {
      title: 'Create Member Invite',
      description: '母号生成成员邀请码与一键加入令牌（含预设周额度阈值）。',
      inputSchema: {
        label: z.string().optional().default(''),
        geminiWeeklyLimitPct: z.number().min(0).max(100).nullable().optional().default(30),
        thirdPartyWeeklyLimitPct: z.number().min(0).max(100).nullable().optional().default(20),
        expiresHours: z.number().min(1).max(2160).optional().default(168),
        maxUses: z.number().int().min(1).max(50).optional().default(1),
      },
    },
    async (args) => {
      try {
        const { invite, status } = await manager.createInvite(args);
        return okModel({
          invite: {
            code: invite.code,
            label: invite.label,
            geminiWeeklyLimitPct: invite.geminiWeeklyLimitPct,
            thirdPartyWeeklyLimitPct: invite.thirdPartyWeeklyLimitPct,
            expiresAt: invite.expiresAt,
            maxUses: invite.maxUses,
            note: '完整的 fqg1:... 加入令牌请在 Family Quota Guard 面板「邀请与成员包」页查看和复制。',
          },
          summary: manager.getSafeSummaryForModel(status),
        });
      } catch (err) {
        return errResult(err);
      }
    }
  );

  server.registerTool(
    'quota_remove_invalid_invites',
    {
      title: 'Remove Invalid Member Invite Tokens',
      description: '母号移除成员失效邀请令牌（已吊销、已用尽或已过期的邀请码）：传入 code 移除单个失效令牌，留空则一键清理全部失效令牌。',
      inputSchema: {
        code: z.string().optional().describe('可选：要移除的单个失效邀请码；留空则批量移除全部失效令牌'),
      },
    },
    async ({ code }) => {
      try {
        if (code && code.trim()) {
          const { removed, status } = await manager.removeInvite(code.trim());
          return okModel({
            removed,
            summary: manager.getSafeSummaryForModel(status),
          });
        }
        const { removedCount, removedCodes, status } = await manager.clearInactiveInvites();
        return okModel({
          removedCount,
          removedCodes,
          summary: manager.getSafeSummaryForModel(status),
        });
      } catch (err) {
        return errResult(err);
      }
    }
  );

  server.registerTool(
    'quota_manage_member',
    {
      title: 'Manage Family Member',
      description: '母号调整成员周额度阈值、暂停/恢复或移除成员（成员用量由云端按实际查询余量自动异步校准，官方/自然/重置卡重置时自动全员重置）。',
      inputSchema: {
        memberId: z.string(),
        displayName: z.string().optional(),
        geminiWeeklyLimitPct: z.number().min(0).max(100).nullable().optional(),
        thirdPartyWeeklyLimitPct: z.number().min(0).max(100).nullable().optional(),
        paused: z.boolean().optional(),
        remove: z.boolean().optional(),
      },
    },
    async ({ memberId, ...patch }) => {
      try {
        const status = await manager.updateMember(memberId, patch);
        return okModel(manager.getSafeSummaryForModel(status));
      } catch (err) {
        return errResult(err);
      }
    }
  );

  server.registerTool(
    'quota_update_policy',
    {
      title: 'Update Family Policy',
      description: '母号修改全局策略：切换共享池/独立额度模式、设置离线宽限策略与时间、重置释放与强制更新策略（v1.3.3 起已取消预留底线，100% 真实额度全额分配）。',
      inputSchema: {
        familyName: z.string().optional(),
        mode: z.enum(['shared_pool', 'individual']).optional(),
        reserveFloorPct: z.object({
          gemini: z.number().min(0).max(100).optional(),
          thirdParty: z.number().min(0).max(100).optional(),
        }).optional(),
        offlinePolicy: z.object({
          mode: z.enum(['grace_strict', 'strict', 'cache_only']).optional(),
          graceMinutes: z.number().min(0).max(1440).optional(),
        }).optional(),
        resetReleasePolicy: z.object({
          noticeHoursBeforeReset: z.number().min(0).max(48).optional(),
          freePoolEnabled: z.boolean().optional(),
          freePoolHoursBeforeReset: z.number().min(0).max(48).optional(),
          freePoolIncludeReserveFloor: z.boolean().optional(),
          freePoolAllowZeroCapMembers: z.boolean().optional(),
        }).optional(),
        updatePolicy: z.object({
          minRequiredVersion: z.string().nullable().optional(),
          forceUpdate: z.boolean().optional(),
          updateMessage: z.string().max(200).optional(),
        }).optional(),
        allowMasterSelfBlock: z.boolean().optional(),
      },
    },
    async (args) => {
      try {
        const status = await manager.updatePolicy(args);
        return okModel(manager.getSafeSummaryForModel(status));
      } catch (err) {
        return errResult(err);
      }
    }
  );

  server.registerTool(
    'quota_arbitrate_unattributed',
    {
      title: 'Arbitrate Unattributed Quota',
      description: '母号手动仲裁未归因额度：将指定额度桶（gemini 或 thirdParty）的未归因消耗平摊给家庭组成员（默认全额平摊给所有成员，支持指定额度、排除母号或选择特定成员）。',
      inputSchema: {
        bucket: z.enum(['gemini', 'thirdParty']).describe('要仲裁的额度桶：gemini 或 thirdParty'),
        amountPct: z.number().gt(0).max(100).optional().describe('要平摊的百分比（留空则全额平摊该桶全部未归因额度）'),
        memberIds: z.array(z.string()).min(1).optional().describe('指定参与平摊的成员 ID 列表（留空则按 includeMaster 自动选取）'),
        includeMaster: z.boolean().optional().default(true).describe('未指定 memberIds 时是否包含母号共同平摊'),
        note: z.string().max(120).optional().describe('可选仲裁备注'),
      },
    },
    async (args) => {
      try {
        const { arbitration, status } = await manager.arbitrateUnattributed(args);
        return okModel({
          arbitration,
          summary: manager.getSafeSummaryForModel(status),
        });
      } catch (err) {
        return errResult(err);
      }
    }
  );

  server.registerTool(
    'quota_undo_rollover',
    {
      title: 'Undo Erroneous Bonus Rollover',
      description: '母号撤销指定额度桶最近一次同周期非自然重置（bonus_reset），合并归档成员消耗并重新对齐真实周额度（默认等比例校准误差至 0%）。',
      inputSchema: {
        bucket: z.enum(['gemini', 'thirdParty']).describe('要撤销误重置的额度桶：gemini 或 thirdParty'),
        rescaleToActual: z.boolean().optional().default(true).describe('是否按池子真实已用占比等比例去虚增校准'),
      },
    },
    async (args) => {
      try {
        const { undo, status } = await manager.undoLastRollover(args);
        return okModel({
          undo,
          summary: manager.getSafeSummaryForModel(status),
        });
      } catch (err) {
        return errResult(err);
      }
    }
  );

  server.registerTool(
    'quota_contribute_quota',
    {
      title: 'Contribute or Gift Remaining Quota',
      description: '成员（或母号）在共享池模式下将当前剩余周额度贡献至「共享自由额度池」或定向赠予给指定家庭成员（仅本周期有效，精确到 0.01%）。',
      inputSchema: {
        bucket: z.enum(['gemini', 'thirdParty']).describe('要贡献/赠予的额度桶：gemini 或 thirdParty'),
        targetType: z.enum(['free_pool', 'member']).describe('去向：free_pool（共享自由池）或 member（定向赠予个人）'),
        amountPct: z.number().gt(0).max(100).describe('要转出的百分比（如 5 或 8.25）'),
        targetMemberId: z.string().optional().describe('当 targetType=member 时必填，接收赠予的成员 ID'),
        note: z.string().max(120).optional().describe('可选备注'),
      },
    },
    async (args) => {
      try {
        const { contribution, status } = await manager.contributeQuota(args);
        return okModel({
          contribution,
          summary: manager.getSafeSummaryForModel(status),
        });
      } catch (err) {
        return errResult(err);
      }
    }
  );

  server.registerTool(
    'quota_push_update',
    {
      title: 'Push Mandatory Hot Update',
      description: '母号推送热更新版本并可开启强制更新后使用：低于 minRequiredVersion 的子成员会被拦截（UPDATE_REQUIRED）直至热更新完成。',
      inputSchema: {
        minRequiredVersion: z.string().optional().describe('要求的最低插件版本号（如 1.3.3）；留空且开启 forceUpdate 时将自动取远端最新版'),
        forceUpdate: z.boolean().optional().default(true).describe('是否开启强制更新后使用'),
        updateMessage: z.string().max(200).optional().describe('向成员展示的更新说明'),
        useLatestRemote: z.boolean().optional().default(false).describe('是否自动读取 GitHub 仓库最新版本号作为目标版本'),
      },
    },
    async (args) => {
      try {
        const { updatePolicy, status } = await manager.pushUpdate(args);
        return okModel({
          updatePolicy,
          summary: manager.getSafeSummaryForModel(status),
        });
      } catch (err) {
        return errResult(err);
      }
    }
  );

  server.registerTool(
    'quota_get_audit',
    {
      title: 'Get Family Audit Log',
      description: '母号查看近期审计事件、无归因消耗异常告警及历史周周期归档。',
      inputSchema: {},
    },
    async () => {
      try {
        const audit = await manager.getAudit();
        return okModel(audit);
      } catch (err) {
        return errResult(err);
      }
    }
  );

  server.registerTool(
    'quota_check_update',
    {
      title: 'Check Plugin Update',
      description: '从 GitHub 仓库（TomSonny/FamilyGroup main 分支）检查 Family Quota Guard 插件是否有新版本。',
      inputSchema: {},
    },
    async () => {
      try {
        const status = await manager.checkUpdate();
        return okModel({
          pluginVersion: status.pluginVersion,
          updateMeta: status.updateMeta,
        });
      } catch (err) {
        return errResult(err);
      }
    }
  );

  server.registerTool(
    'quota_hot_update',
    {
      title: 'Hot Update Plugin',
      description: '从 GitHub 仓库（TomSonny/FamilyGroup main 分支）拉取并热更新插件（不覆盖 node_modules 与成员凭证，完成后自动重载 MCP）。',
      inputSchema: {
        force: z.boolean().optional().default(false).describe('强制重新拉取更新（即使版本号相同或有未提交改动）'),
      },
    },
    async ({ force }) => {
      try {
        const { result } = await manager.applyUpdate({ force: Boolean(force) });
        return okModel(result);
      } catch (err) {
        return errResult(err);
      }
    }
  );

  // App-only tools (invisible to model, callable directly by the MCP App dashboard)
  const APP_ONLY = { ui: { visibility: ['app'] } };

  server.registerTool(
    'quota_app_get_state',
    {
      title: 'App Get State',
      description: 'App-only: return full family dashboard state including invite join tokens.',
      inputSchema: {},
      _meta: APP_ONLY,
    },
    async () => {
      try {
        return okApp(manager.getLocalStatus(), 'State loaded');
      } catch (err) {
        return errResult(err);
      }
    }
  );

  server.registerTool(
    'quota_app_pull_cloud',
    {
      title: 'App Pull Cloud State',
      description: 'App-only: pull latest family state from Cloudflare Worker and trigger async background quota calibration.',
      inputSchema: {},
      _meta: APP_ONLY,
    },
    async () => {
      try {
        const status = await manager.pullCloudState({ triggerAsyncCalibration: true });
        return okApp(status, 'Cloud state pulled');
      } catch (err) {
        return errResult(err);
      }
    }
  );

  server.registerTool(
    'quota_app_sync_now',
    {
      title: 'App Sync Now',
      description: 'App-only: sync usage and state with Cloudflare Worker.',
      inputSchema: {
        collectUsage: z.boolean().optional().default(true),
      },
      _meta: APP_ONLY,
    },
    async ({ collectUsage }) => {
      try {
        const status = await manager.syncNow({ collectUsage: collectUsage !== false });
        return okApp(status, 'Synced');
      } catch (err) {
        return errResult(err);
      }
    }
  );

  server.registerTool(
    'quota_app_setup_master',
    {
      title: 'App Setup Master',
      description: 'App-only: initialize family group on Cloudflare Worker as Master.',
      inputSchema: {
        workerUrl: z.string(),
        familyName: z.string().optional(),
        displayName: z.string().optional(),
        mode: z.enum(['shared_pool', 'individual']).optional(),
        geminiReserveFloorPct: z.number().min(0).max(100).optional(),
        thirdPartyReserveFloorPct: z.number().min(0).max(100).optional(),
        offlineMode: z.enum(['grace_strict', 'strict', 'cache_only']).optional(),
        graceMinutes: z.number().min(0).max(1440).optional(),
        bootstrapSecret: z.string().optional(),
      },
      _meta: APP_ONLY,
    },
    async (args) => {
      try {
        const status = await manager.setupMaster(args);
        return okApp(status, 'Master initialized');
      } catch (err) {
        return errResult(err);
      }
    }
  );

  server.registerTool(
    'quota_app_join_family',
    {
      title: 'App Join Family',
      description: 'App-only: join family group using invite token or manual fields.',
      inputSchema: {
        joinToken: z.string().optional(),
        workerUrl: z.string().optional(),
        familyId: z.string().optional(),
        inviteCode: z.string().optional(),
        displayName: z.string().optional(),
      },
      _meta: APP_ONLY,
    },
    async (args) => {
      try {
        const status = await manager.joinFamily(args);
        return okApp(status, 'Joined family');
      } catch (err) {
        return errResult(err);
      }
    }
  );

  server.registerTool(
    'quota_app_create_invite',
    {
      title: 'App Create Invite',
      description: 'App-only: create an invite and return full join token.',
      inputSchema: {
        label: z.string().optional(),
        geminiWeeklyLimitPct: z.number().min(0).max(100).nullable().optional(),
        thirdPartyWeeklyLimitPct: z.number().min(0).max(100).nullable().optional(),
        expiresHours: z.number().min(1).max(2160).optional(),
        maxUses: z.number().int().min(1).max(50).optional(),
      },
      _meta: APP_ONLY,
    },
    async (args) => {
      try {
        const { invite, status } = await manager.createInvite(args);
        return okApp({ ...status, lastCreatedInvite: invite }, 'Invite created');
      } catch (err) {
        return errResult(err);
      }
    }
  );

  server.registerTool(
    'quota_app_revoke_invite',
    {
      title: 'App Revoke Invite',
      description: 'App-only: revoke an invite code.',
      inputSchema: { code: z.string() },
      _meta: APP_ONLY,
    },
    async ({ code }) => {
      try {
        const status = await manager.revokeInvite(code);
        return okApp(status, 'Invite revoked');
      } catch (err) {
        return errResult(err);
      }
    }
  );

  server.registerTool(
    'quota_app_remove_invite',
    {
      title: 'App Remove Invalid Invite',
      description: 'App-only: remove a single inactive invite token.',
      inputSchema: { code: z.string() },
      _meta: APP_ONLY,
    },
    async ({ code }) => {
      try {
        const { removed, status } = await manager.removeInvite(code);
        return okApp({ ...status, lastInviteRemoved: removed }, 'Invite removed');
      } catch (err) {
        return errResult(err);
      }
    }
  );

  server.registerTool(
    'quota_app_clear_inactive_invites',
    {
      title: 'App Clear Inactive Invites',
      description: 'App-only: batch remove all inactive (revoked/exhausted/expired) invite tokens.',
      inputSchema: {},
      _meta: APP_ONLY,
    },
    async () => {
      try {
        const { removedCount, removedCodes, status } = await manager.clearInactiveInvites();
        return okApp({ ...status, lastInviteCleanup: { removedCount, removedCodes } }, 'Inactive invites cleared');
      } catch (err) {
        return errResult(err);
      }
    }
  );

  server.registerTool(
    'quota_app_update_member',
    {
      title: 'App Update Member',
      description: 'App-only: update member limits, pause state, or remove member.',
      inputSchema: {
        memberId: z.string(),
        displayName: z.string().optional(),
        geminiWeeklyLimitPct: z.number().min(0).max(100).nullable().optional(),
        thirdPartyWeeklyLimitPct: z.number().min(0).max(100).nullable().optional(),
        paused: z.boolean().optional(),
        remove: z.boolean().optional(),
      },
      _meta: APP_ONLY,
    },
    async ({ memberId, ...patch }) => {
      try {
        const status = await manager.updateMember(memberId, patch);
        return okApp(status, 'Member updated');
      } catch (err) {
        return errResult(err);
      }
    }
  );

  server.registerTool(
    'quota_app_update_policy',
    {
      title: 'App Update Policy',
      description: 'App-only: update global family policy.',
      inputSchema: {
        familyName: z.string().optional(),
        mode: z.enum(['shared_pool', 'individual']).optional(),
        reserveFloorPct: z.object({
          gemini: z.number().min(0).max(100).optional(),
          thirdParty: z.number().min(0).max(100).optional(),
        }).optional(),
        offlinePolicy: z.object({
          mode: z.enum(['grace_strict', 'strict', 'cache_only']).optional(),
          graceMinutes: z.number().min(0).max(1440).optional(),
        }).optional(),
        resetReleasePolicy: z.object({
          noticeHoursBeforeReset: z.number().min(0).max(48).optional(),
          freePoolEnabled: z.boolean().optional(),
          freePoolHoursBeforeReset: z.number().min(0).max(48).optional(),
          freePoolIncludeReserveFloor: z.boolean().optional(),
          freePoolAllowZeroCapMembers: z.boolean().optional(),
        }).optional(),
        updatePolicy: z.object({
          minRequiredVersion: z.string().nullable().optional(),
          forceUpdate: z.boolean().optional(),
          updateMessage: z.string().max(200).optional(),
        }).optional(),
        allowMasterSelfBlock: z.boolean().optional(),
      },
      _meta: APP_ONLY,
    },
    async (args) => {
      try {
        const status = await manager.updatePolicy(args);
        return okApp(status, 'Policy updated');
      } catch (err) {
        return errResult(err);
      }
    }
  );

  server.registerTool(
    'quota_app_arbitrate',
    {
      title: 'App Arbitrate Unattributed Quota',
      description: 'App-only: manually arbitrate and evenly split unattributed quota across selected members.',
      inputSchema: {
        bucket: z.enum(['gemini', 'thirdParty']),
        amountPct: z.number().gt(0).max(100).nullable().optional(),
        memberIds: z.array(z.string()).min(1).optional(),
        includeMaster: z.boolean().optional(),
        note: z.string().max(120).optional(),
      },
      _meta: APP_ONLY,
    },
    async (args) => {
      try {
        const { arbitration, status } = await manager.arbitrateUnattributed(args);
        return okApp({ ...status, lastArbitration: arbitration }, 'Quota arbitrated');
      } catch (err) {
        return errResult(err);
      }
    }
  );

  server.registerTool(
    'quota_app_undo_rollover',
    {
      title: 'App Undo Erroneous Bonus Rollover',
      description: 'App-only: undo the most recent same-cycle erroneous bonus_reset and rescale to actual usage.',
      inputSchema: {
        bucket: z.enum(['gemini', 'thirdParty']),
        rescaleToActual: z.boolean().optional().default(true),
      },
      _meta: APP_ONLY,
    },
    async (args) => {
      try {
        const { undo, status } = await manager.undoLastRollover(args);
        return okApp({ ...status, lastRolloverUndo: undo }, 'Rollover undone');
      } catch (err) {
        return errResult(err);
      }
    }
  );

  server.registerTool(
    'quota_app_contribute_quota',
    {
      title: 'App Contribute or Gift Quota',
      description: 'App-only: contribute remaining quota to free pool or gift to a chosen member.',
      inputSchema: {
        bucket: z.enum(['gemini', 'thirdParty']),
        targetType: z.enum(['free_pool', 'member']),
        amountPct: z.number().gt(0).max(100),
        targetMemberId: z.string().optional(),
        note: z.string().max(120).optional(),
      },
      _meta: APP_ONLY,
    },
    async (args) => {
      try {
        const { contribution, status } = await manager.contributeQuota(args);
        return okApp({ ...status, lastContribution: contribution }, 'Quota contributed');
      } catch (err) {
        return errResult(err);
      }
    }
  );

  server.registerTool(
    'quota_app_push_update',
    {
      title: 'App Push Mandatory Hot Update',
      description: 'App-only: master pushes a mandatory or optional hot-update target version.',
      inputSchema: {
        minRequiredVersion: z.string().optional(),
        forceUpdate: z.boolean().optional(),
        updateMessage: z.string().max(200).optional(),
        useLatestRemote: z.boolean().optional(),
      },
      _meta: APP_ONLY,
    },
    async (args) => {
      try {
        const { updatePolicy, status } = await manager.pushUpdate(args);
        return okApp({ ...status, lastUpdatePush: updatePolicy }, 'Update pushed');
      } catch (err) {
        return errResult(err);
      }
    }
  );

  server.registerTool(
    'quota_app_check_update',
    {
      title: 'App Check Update',
      description: 'App-only: check GitHub for plugin updates and return full state.',
      inputSchema: {},
      _meta: APP_ONLY,
    },
    async () => {
      try {
        const status = await manager.checkUpdate();
        return okApp(status, status.updateMeta?.hasUpdate ? `New version v${status.updateMeta.remoteVersion}` : 'Already latest');
      } catch (err) {
        return errResult(err);
      }
    }
  );

  server.registerTool(
    'quota_app_apply_update',
    {
      title: 'App Apply Hot Update',
      description: 'App-only: apply GitHub hot-update and return updated full state.',
      inputSchema: {
        force: z.boolean().optional().default(false),
      },
      _meta: APP_ONLY,
    },
    async ({ force }) => {
      try {
        const { result, status } = await manager.applyUpdate({ force: Boolean(force) });
        return okApp({ ...status, lastUpdateResult: result }, result.message || 'Updated');
      } catch (err) {
        return errResult(err);
      }
    }
  );

  server.registerTool(
    'quota_app_disconnect',
    {
      title: 'App Disconnect',
      description: 'App-only: clear local family configuration and disconnect.',
      inputSchema: {},
      _meta: APP_ONLY,
    },
    async () => {
      try {
        const status = await manager.disconnect();
        return okApp(status, 'Disconnected');
      } catch (err) {
        return errResult(err);
      }
    }
  );

  return server;
}

async function main() {
  const server = createQuotaMcpServer();
  const transport = new StdioServerTransport();
  await server.connect(transport);
  manager.startBackgroundPoller(60_000);

  const cleanup = () => {
    manager.stopBackgroundPoller();
    process.exit(0);
  };
  process.on('SIGINT', cleanup);
  process.on('SIGTERM', cleanup);
  process.stdin.on('close', () => {
    manager.stopBackgroundPoller();
  });
}

main().catch((err) => {
  process.stderr.write(`Family Quota Guard MCP fatal: ${err?.stack || err}\n`);
  process.exit(1);
});
