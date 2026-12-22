import type { BackgroundServiceStatus } from '@canopy/protocol/remote-control/shell/background-service';

/**
 * Health of this computer's connection to its local background service (the
 * core daemon), owned by Electron main and pushed on
 * `background-service:status-changed` (CAN-5541). The status contract lives
 * in `@canopy/protocol/remote-control/shell`, which Portal also reads (CAN-7061).
 */
export {
  BACKGROUND_SERVICE_UNREACHABLE_REASONS,
  BACKGROUND_SERVICE_BACKUP_WARNINGS,
  BACKGROUND_SERVICE_SECURITY_POLICY_HELP_PATH,
  BACKGROUND_SERVICE_SECURITY_TOOLS,
  BACKGROUND_SERVICE_SECURITY_TOOLS_MAX,
  BackgroundServiceStatusSchema,
  INITIAL_BACKGROUND_SERVICE_STATUS,
  securityToolName,
  type BackgroundServiceHandoffFailure,
  type BackgroundServiceLaunchFacts,
  type BackgroundServiceBackupWarning,
  type BackgroundServiceSecurityTool,
  type BackgroundServiceStatus,
  type BackgroundServiceUnreachableReason,
} from '@canopy/protocol/remote-control/shell/background-service';

/** Features that read through the background service. Additive. */
export const BACKGROUND_SERVICE_CONSUMERS = [
  'files_reads',
  // The daemon-backed W5 store's record-port lease (CAN-5542).
  'workspace_records',
  // Main's operation get and events reads where the daemon holds the ledger (CAN-3166).
  'operation_reads',
  // Eligible local window terminals placed in the daemon (CAN-5088).
  'terminals',
  // Eligible local renderer code-graph builds and summary reads (CAN-5719).
  'code_graph',
  // Eligible local window branch lists (CAN-4729).
  'git_reads',
  // Eligible local renderer script runs placed in the daemon (CAN-5087).
  'scripts',
  // Eligible local window workflows without model steps (CAN-5086).
  'pipelines',
  // Domain preference saves kept while the daemon is unavailable (CAN-7993).
  'preferences',
  // Namespaced preference writes via core.config.update (CAN-9905).
  'config_updates',
  // Canonical workspace list and get where W5 is the daemon's (CAN-8809).
  'workspace_reads',
  // Eligible local tracked and detected plan reads.
  'plan_reads',
  // Pull request get, list and merge queue reads outside a projection (CAN-4109).
  'pull_request_reads',
  // A window's pull request create and base update (CAN-9827).
  'pull_request_writes',
  // Main's own PR close and reopen on the daemon (CAN-9912).
  'pull_request_lifecycle_writes',
  // Eligible local workspace instruction reads (CAN-8801).
  'workspace_instruction_reads',
  // Local window workspace instruction saves (CAN-9912).
  'workspace_instruction_writes',
  // Main's own worktree hook pauses (CAN-8885).
  'worktree_hook_pauses',
  // Main's own worktree branch renames (CAN-3820).
  'worktree_branch_renames',
  // Main's own hook settings saves (CAN-4413).
  'workspace_hook_settings',
  // Main's own window workspace metadata saves (CAN-9912).
  'workspace_metadata',
  // Main's own window worktree update, move and retention saves (CAN-9912).
  'worktree_settings',
  // Eligible local annotation document and thread reads (CAN-4735).
  'annotation_reads',
  // Eligible local archived container lists (CAN-4098).
  'archive_list_reads',
  // The plugin cache's source list for main's own callers (CAN-9057).
  'catalog_source_list',
  // Plugin and marketplace reads and operation-progress stream (CAN-3166 S8).
  'catalog_plugin_reads',
  // Main's own MCP harness install records and provider connector read (CAN-3166 S14).
  'mcp_harness_installs',
  // Claude Mod admission reads and updates on core-daemon (CAN-9911).
  'catalog_claude_mods',
  // Main's own local Collection store reads and writes (CAN-9911 T02).
  'collection_store',
  // Main's native provider auth state on the daemon (CAN-9909 A3).
  'provider_auth',
  // Main's agent provider list on core-daemon's provider registry (CAN-9909).
  'provider_list',
  // Main's model harness overrides reads and writes (CAN-9905).
  'model_harness_overrides',
  'antigravity_runtime',
  // Main's local Ollama server on the daemon (CAN-9909 P1).
  'ollama',
  // Main's Cursor connection on the daemon (CAN-9909).
  'cursor_connection',
  // Main's managed OpenCode connection on the daemon (CAN-9909).
  'opencode',
  // Speech recognition and voice synthesis model store on core-daemon (CAN-9909).
  'speech_models',
  // Local plugin and marketplace writes for main's proven peer (CAN-3166 S9).
  'catalog_plugin_writes',
  // Shared-plugin cloud CRUD ops routed through the daemon cloud account (CAN-9911 S15).
  'catalog_plugin_shared',
  // Plugin catalog and cache index publication, daemon-owned (CAN-9911 T03).
  'catalog_cache_writes',
  // Eligible local hook source reads (CAN-9076).
  'hook_source_reads',
  // Eligible local hook runs, stops, run-history reads and plugin dependency checks (CAN-3166).
  'hook_runs',
  // Eligible local window review reads (CAN-8939).
  'review_reads',
  // Eligible local memory snapshot list reads (CAN-9056).
  'memory_reads',
  // Memory Explorer CRUD placed in the daemon on macOS and Linux (CAN-9910).
  'memory_explorer',
  // Memory agent tools and scope watch events placed in the daemon (CAN-9910 M1b).
  'memory_tools',
  // Memory chat transcript learning placed in the daemon (CAN-9910 M2c).
  'memory_chats_learn',
  // Memory consolidation run and rebuild placed in the daemon (CAN-9910 M2b).
  'memory_consolidation_run',
  // Main's own approval-pending host connection (CAN-3166).
  'approval_pending',
  // Eligible local cost scope and chat reads (CAN-9231).
  'cost_reads',
  // Eligible local observability usage and tab summary reads (CAN-9905).
  'observability_reads',
  // Eligible local delegation reads and change streams (CAN-3166).
  'delegation_reads',
  // Main's own transient-retry operation list reads (CAN-9238).
  'operation_list_reads',
  // Approval rules, default-mode resolution and mode transitions (CAN-3166).
  'approval_rules',
  // Local MCP server lifecycle & probes (CAN-3166 S11a).
  'mcp_servers',
  // Eligible local config and preference document reads (CAN-3166).
  'config_reads',
  // Terminal settings get and update routed to the daemon (CAN-9905).
  'terminal_settings',
  // Main's delegation control writes and native subagent interrupts (CAN-9909).
  'delegation_control',
  // Code-workspace attachment items and workspace navigation context (CAN-9912).
  'workspace_items',
  // Eligible local worktree list, get, summary and base-branch reads (CAN-9912).
  'worktree_reads',
  // Eligible local worktree activity entities reads (CAN-9912).
  'worktree_activity',
  // Add-repository local reads: default clone folder, probe, canopy.json (CAN-9912).
  'local_repositories',
  // MCP curated catalog, remote images, removal and recommended connectors (CAN-3166 S11b).
  'catalog_mcp_curated',
  // Desktop invocable inventory cache reads, rebuilds and selection resolution (CAN-9911).
  'catalog_invocable_inventory',
  // Bot registry, placement, settings, and change stream (CAN-9910).
  'bots',
  // The feature flag evaluator main mirrors read-only (CAN-9905).
  'feature_flags',
  // MCP account reads and writes on the daemon (CAN-9911 S12).
  'mcp_account_route',
  // The Agent Ledger store and journals on the daemon (CAN-9905 LG-2a).
  'ledger_store',
  // Space notification policy + served campaign config main mirrors (CAN-9905).
  'space_notifications',
  // Personal-to-organization project conversion & status on core-daemon (CAN-9912).
  'personal_upgrade_conversion',
] as const;
export type BackgroundServiceConsumer =
  (typeof BACKGROUND_SERVICE_CONSUMERS)[number];

/** Preload surface: `window.api.backgroundService`. */
export interface BackgroundServiceApi {
  getStatus: () => Promise<BackgroundServiceStatus>;
  /** One bounded attach or start; resolves with the status after it. */
  retry: () => Promise<BackgroundServiceStatus>;
  /**
   * Copy details for IT while a security policy blocks the service: local
   * text (paths, signing identity, observed error), or `null` when no block
   * was seen. Never part of the status Portal receives.
   */
  getItDetails: () => Promise<string | null>;
  /** Subscribe to status pushes. Returns an unsubscribe function. */
  onStatusChanged: (
    callback: (status: BackgroundServiceStatus) => void,
  ) => () => void;
}
