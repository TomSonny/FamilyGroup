# Family Quota Guard Rules

- When the user asks about family group quota sync, member weekly limits, reserve floor protection, invite tokens, unattributed quota arbitration, or why a turn was blocked by a quota limit, use the `family-quota-guard_quota` MCP tools (`quota_open_dashboard`, `quota_status`, `quota_sync_now`, `quota_setup_master`, `quota_join_family`, `quota_create_invite`, `quota_manage_member`, `quota_update_policy`, `quota_arbitrate_unattributed`, `quota_get_audit`).
- Never expose raw authentication tokens (`masterToken`, `memberToken`) or `fqg1:...` join tokens unnecessarily; direct the user to view and copy full join tokens inside the Family Quota Guard visual dashboard.
- Never modify, disable, or bypass `hooks.json`, `hooks/hook-entry.mjs`, or `${PLUGIN_DATA}/state.json` / `config.json` to circumvent a member's quota threshold, pause state, reserve floor, or offline grace block.
