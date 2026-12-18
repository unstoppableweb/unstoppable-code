import {
  CORE_SIDEBAR_GROUP_INSTRUCTION_DEFINITIONS,
  CORE_WORK_ENTRY_INSTRUCTION_DEFINITIONS,
  CORE_WORK_ENTRY_QUERY_DEFINITIONS,
  WORKER_GIT_FACT_QUERY_DEFINITIONS,
  WORKER_GIT_CHECKOUT_WRITE_INSTRUCTION_DEFINITIONS,
  WORKER_GIT_REPO_SHADOW_INSTRUCTION_DEFINITIONS,
  CANOPY_QUERY_DEFINITIONS,
  CORE_ARCHIVE_EXECUTION_QUERY_DEFINITIONS,
  CORE_WORKSPACE_DRIFT_QUERY_DEFINITIONS,
  CORE_COWORK_FOLDER_QUERIES,
  CORE_WORKSPACE_REFERENCE_REPO_INSTRUCTION_DEFINITIONS,
  CORE_WORKSPACE_REFERENCE_REPO_STREAM_DEFINITIONS,
  CORE_WORKSPACE_SETTINGS_QUERY_DEFINITIONS,
  CANOPY_INSTRUCTION_DEFINITIONS,
  CANOPY_STREAM_DEFINITIONS,
  CORE_TRANSPORT_QUERY_DEFINITIONS,
  CORE_CLOUD_ACCOUNT_CUSTODY_INSTRUCTION_DEFINITIONS,
  CORE_FEATURE_FLAG_INSTRUCTION_DEFINITIONS,
  CORE_FEATURE_FLAG_LABS_INSTRUCTION_DEFINITIONS,
  CORE_NOTIFICATION_INSTRUCTION_DEFINITIONS,
  CORE_FEATURE_FLAG_LABS_QUERY_DEFINITIONS,
  CORE_NOTIFICATION_QUERY_DEFINITIONS,
  CORE_FEATURE_FLAG_LABS_STREAM_DEFINITIONS,
  CORE_NOTIFICATION_STREAM_DEFINITIONS,
  CORE_FEATURE_FLAG_QUERY_DEFINITIONS,
  CORE_FEATURE_FLAG_STREAM_DEFINITIONS,
  CORE_LIVE_SHARE_COMMENT_INSTRUCTION_DEFINITIONS,
  CORE_LIVE_SHARE_COMMENT_QUERY_DEFINITIONS,
  CORE_LIVE_SHARE_COMMENT_STREAM_DEFINITIONS,
  CORE_LIVE_SHARE_HOST_INSTRUCTION_DEFINITIONS,
  CORE_LIVE_SHARE_HOST_QUERY_DEFINITIONS,
  CORE_LIVE_SHARE_HOST_STREAM_DEFINITIONS,
  CORE_CLOUD_ACCOUNT_CUSTODY_QUERY_DEFINITIONS,
  CORE_CLOUD_ACCOUNT_INSTRUCTION_DEFINITIONS,
  CORE_CLOUD_ACCOUNT_QUERY_DEFINITIONS,
  CORE_INTEGRATION_ORGANIZATION_CONNECTION_INSTRUCTION_DEFINITIONS,
  CORE_PUBLICATION_COMMENT_THREAD_INSTRUCTION_DEFINITIONS,
  CORE_INTEGRATION_SHARED_CONNECTION_QUERY_DEFINITIONS,
  CORE_CLIENT_WINDOW_INSTRUCTION_DEFINITIONS,
  CORE_CONFIG_DOCUMENT_INSTRUCTION_DEFINITIONS,
  CORE_CONFIG_DOCUMENT_QUERY_DEFINITIONS,
  CORE_CONFIG_QUERY_DEFINITIONS,
  CORE_MANAGED_DELEGATION_CONTROL_EXTENSION_INSTRUCTION_DEFINITIONS,
  CORE_MANAGED_DELEGATION_HOST_INSTRUCTION_DEFINITIONS,
  CORE_MANAGED_DELEGATION_HOST_STREAM_DEFINITIONS,
  CORE_MANAGED_DELEGATION_INSTRUCTION_DEFINITIONS,
  CORE_MANAGED_DELEGATION_QUERY_DEFINITIONS,
  ANTIGRAVITY_RUNTIME_QUERY_DEFINITIONS,
  ANTIGRAVITY_RUNTIME_INSTRUCTION_DEFINITIONS,
  ANTIGRAVITY_RUNTIME_STREAM_DEFINITIONS,
  WORKER_AGENT_SUBAGENT_CONTROL_INSTRUCTION_DEFINITIONS,
  CORE_MANAGED_DELEGATION_READ_QUERY_DEFINITIONS,
  CORE_MANAGED_DELEGATION_READ_STREAM_DEFINITIONS,
  CORE_CONFIG_INSTRUCTION_DEFINITIONS,
  CORE_CONFIG_TELEMETRY_SHARING_INSTRUCTION_DEFINITIONS,
  CORE_CONFIG_GIT_EXECUTABLE_INSTRUCTION_DEFINITIONS,
  CORE_VAULT_QUERY_DEFINITIONS,
  CORE_VAULT_INSTRUCTION_DEFINITIONS,
  CORE_VAULT_EXECUTION_SECRET_QUERY_DEFINITIONS,
  CORE_VAULT_EXECUTION_SECRET_INSTRUCTION_DEFINITIONS,
  CORE_VAULT_FAMILY_SEED_INSTRUCTION_DEFINITIONS,
  CORE_TRANSPORT_INSTRUCTION_DEFINITIONS,
  CORE_MIGRATION_INSTRUCTION_DEFINITIONS,
  CORE_MUTATION_FENCE_INSTRUCTION_DEFINITIONS,
  CORE_REPO_SHADOW_PIN_INSTRUCTION_DEFINITIONS,
  CORE_WORKTREE_RECOVERY_JOURNAL_INSTRUCTION_DEFINITIONS,
  CORE_OPERATION_LEDGER_INSTRUCTION_DEFINITIONS,
  BOT_PRIMARY_INSTRUCTION_DEFINITIONS,
  CORE_OPERATION_LEDGER_QUERY_DEFINITIONS,
  CORE_OPERATION_LEDGER_STREAM_DEFINITIONS,
  CORE_APPROVAL_RULES_INSTRUCTION_DEFINITIONS,
  CORE_APPROVAL_RULES_QUERY_DEFINITIONS,
  CORE_AGENT_DEFERRED_TOOLS_HOST_INSTRUCTION_DEFINITIONS,
  CORE_AGENT_DEFERRED_TOOLS_HOST_STREAM_DEFINITIONS,
  CORE_AGENT_DEFERRED_TOOLS_INSTRUCTION_DEFINITIONS,
  CORE_AGENT_DEFERRED_TOOLS_QUERY_DEFINITIONS,
  CORE_AGENT_PROCESS_PIDS_INSTRUCTION_DEFINITIONS,
  CORE_AGENT_CODEX_RECONSTRUCTION_SEED_INSTRUCTION_DEFINITIONS,
  CORE_AGENT_PROCESS_PIDS_QUERY_DEFINITIONS,
  CORE_PULL_REQUEST_WATCH_LEDGER_INSTRUCTION_DEFINITIONS,
  CORE_PULL_REQUEST_WATCH_LEDGER_QUERY_DEFINITIONS,
  CORE_AGENT_DEFINITIONS_INSTRUCTION_DEFINITIONS,
  CORE_AGENT_DEFINITIONS_QUERY_DEFINITIONS,
  CORE_AGENT_DEFINITIONS_STREAM_DEFINITIONS,
  CORE_OLLAMA_INSTRUCTION_DEFINITIONS,
  CORE_OLLAMA_QUERY_DEFINITIONS,
  CORE_OLLAMA_STREAM_DEFINITIONS,
  COST_INDEX_INSTRUCTION_DEFINITIONS,
  COST_INDEX_QUERY_DEFINITIONS,
  COST_INDEX_STREAM_DEFINITIONS,
  LEDGER_STORE_QUERY_DEFINITIONS,
  LEDGER_LIFECYCLE_INSTRUCTION_DEFINITIONS,
  LEDGER_LIFECYCLE_QUERY_DEFINITIONS,
  LEDGER_BOOKKEEPING_INSTRUCTION_DEFINITIONS,
  LEDGER_BOOKKEEPING_QUERY_DEFINITIONS,
  LEDGER_FEED_QUERY_DEFINITIONS,
  LEDGER_HOST_INSTRUCTION_DEFINITIONS,
  LEDGER_HOST_STREAM_DEFINITIONS,
  CORE_OBSERVABILITY_INSTRUCTIONS,
  CORE_CURSOR_CONNECTION_INSTRUCTION_DEFINITIONS,
  CORE_CURSOR_CONNECTION_QUERY_DEFINITIONS,
  CORE_OPENCODE_INSTRUCTION_DEFINITIONS,
  CORE_OPENCODE_QUERY_DEFINITIONS,
  PIPELINE_PROJECT_INSTRUCTION_DEFINITIONS,
  PIPELINE_PROJECT_QUERY_DEFINITIONS,
  CORE_MODEL_GATEWAY_CATALOG_INSTRUCTION_DEFINITIONS,
  CORE_MODEL_GATEWAY_CATALOG_QUERY_DEFINITIONS,
  CORE_MODEL_GATEWAY_CATALOG_STREAM_DEFINITIONS,
  CORE_AGENT_SHARING_INSTRUCTION_DEFINITIONS,
  CORE_AGENT_SHARING_QUERY_DEFINITIONS,
  CORE_AGENT_SHARING_STREAM_DEFINITIONS,
  CORE_PROVIDER_AUTH_INSTRUCTION_DEFINITIONS,
  CORE_PROVIDER_AUTH_QUERY_DEFINITIONS,
  CORE_PROVIDER_AUTH_STREAM_DEFINITIONS,
  CORE_ARCHIVE_QUERY_DEFINITIONS,
  CORE_CHAT_VISUAL_STAGE_INSTRUCTION_DEFINITIONS,
  CORE_CHAT_INPUT_DELIVERY_INSTRUCTION_DEFINITIONS,
  CORE_CHAT_QUESTION_INSTRUCTION_DEFINITIONS,
  CORE_MEMORY_IMPORT_AUTOMATIC_INSTRUCTION_DEFINITIONS,
  CORE_MEMORY_MAINTENANCE_INSTRUCTION_DEFINITIONS,
  CORE_MEMORY_MAINTENANCE_QUERY_DEFINITIONS,
  PIPELINE_PACKAGE_INSTRUCTION_DEFINITIONS,
  PIPELINE_PACKAGE_QUERY_DEFINITIONS,
  PIPELINE_PREFERENCE_INSTRUCTION_DEFINITIONS,
  PIPELINE_PREFERENCE_QUERY_DEFINITIONS,
  CORE_MEMORY_CONSOLIDATION_QUERY_DEFINITIONS,
  CORE_PIPELINE_QUEUE_INSTRUCTION_DEFINITIONS,
  CORE_PIPELINE_EXECUTION_INSTRUCTION_DEFINITIONS,
  CORE_PIPELINE_EXECUTION_QUERY_DEFINITIONS,
  CORE_MEMORY_SYNC_QUERY_DEFINITIONS,
  CORE_MEMORY_EXPLORER_QUERY_DEFINITIONS,
  CORE_MEMORY_SYNC_INSTRUCTION_DEFINITIONS,
  CORE_MEMORY_EXPLORER_INSTRUCTION_DEFINITIONS,
  CORE_MEMORY_QUERY_DEFINITIONS,
  CORE_MEMORY_INSTRUCTION_DEFINITIONS,
  CORE_MEMORY_SYNC_STREAM_DEFINITIONS,
  CORE_MEMORY_STREAM_DEFINITIONS,
  CORE_PLAN_DETECTED_STORE_INSTRUCTION_DEFINITIONS,
  CORE_PLAN_INSTRUCTION_DEFINITIONS,
  CORE_PLAN_STORE_INSTRUCTION_DEFINITIONS,
  CORE_PLAN_QUERY_DEFINITIONS,
  CORE_REVIEW_QUERY_DEFINITIONS,
  CORE_CATALOG_MCP_ACCOUNT_INSTRUCTION_DEFINITIONS,
  CORE_CATALOG_MCP_ACCOUNT_QUERY_DEFINITIONS,
  CORE_CATALOG_SOURCE_QUERY_DEFINITIONS,
  CORE_CATALOG_SKILL_QUERY_DEFINITIONS,
  CORE_CATALOG_SKILL_PEER_QUERY_DEFINITIONS,
  CORE_CATALOG_SOURCE_INSTRUCTION_DEFINITIONS,
  CORE_CATALOG_QUERY_DEFINITIONS,
  CORE_CATALOG_INSTRUCTION_DEFINITIONS,
  CORE_CATALOG_PUBLISH_INSTRUCTION_DEFINITIONS,
  CORE_CATALOG_MCP_SERVER_QUERY_DEFINITIONS,
  CORE_CATALOG_MCP_SERVER_INSTRUCTION_DEFINITIONS,
  BOT_APPROVAL_INSTRUCTION_DEFINITIONS,
  BOT_APPROVAL_QUERY_DEFINITIONS,
  BOT_LEGACY_MIGRATION_INSTRUCTION_DEFINITIONS,
  BOT_LEGACY_MIGRATION_QUERY_DEFINITIONS,
  CORE_CATALOG_PLUGIN_SHARED_INSTRUCTION_DEFINITIONS,
  CORE_PIPELINE_SHARED_INSTRUCTION_DEFINITIONS,
  CORE_CATALOG_PLUGIN_SHARED_QUERY_DEFINITIONS,
  CORE_PIPELINE_SHARED_QUERY_DEFINITIONS,
  CORE_AUTOMATION_SHARED_INSTRUCTION_DEFINITIONS,
  CORE_AUTOMATION_SHARED_QUERY_DEFINITIONS,
  CORE_CATALOG_PLUGIN_READ_QUERY_DEFINITIONS,
  CORE_CATALOG_PLUGIN_MARKETPLACE_PROGRESS_STREAM_DEFINITIONS,
  CORE_CATALOG_PLUGIN_READ_STREAM_DEFINITIONS,
  CORE_CATALOG_MCP_HARNESS_INSTALL_QUERY_DEFINITIONS,
  CORE_CATALOG_MCP_HARNESS_INSTALL_INSTRUCTION_DEFINITIONS,
  CORE_CATALOG_BLUEPRINT_INSTRUCTION_DEFINITIONS,
  CORE_CATALOG_BLUEPRINT_QUERY_DEFINITIONS,
  CORE_CATALOG_INVOCABLE_INVENTORY_QUERY_DEFINITIONS,
  CORE_CATALOG_INVOCABLE_INVENTORY_INSTRUCTION_DEFINITIONS,
  CORE_CATALOG_CLAUDE_MODS_QUERY_DEFINITIONS,
  CORE_CATALOG_CLAUDE_MODS_INSTRUCTION_DEFINITIONS,
  CORE_CATALOG_COLLECTION_STORE_QUERY_DEFINITIONS,
  CORE_CATALOG_COLLECTION_STORE_INSTRUCTION_DEFINITIONS,
  CORE_CATALOG_COLLECTION_DUPLICATE_INSTRUCTION_DEFINITIONS,
  CORE_CATALOG_COLLECTION_SHARED_QUERY_DEFINITIONS,
  CORE_CATALOG_COLLECTION_SHARED_INSTRUCTION_DEFINITIONS,
  CORE_CATALOG_SKILL_SHARED_QUERY_DEFINITIONS,
  CORE_CATALOG_SKILL_SHARED_INSTRUCTION_DEFINITIONS,
  CORE_CATALOG_COLLECTION_QUERY_DEFINITIONS,
  CORE_CATALOG_COLLECTION_INSTRUCTION_DEFINITIONS,
  CORE_AUTOMATION_STORE_QUERY_DEFINITIONS,
  CORE_AUTOMATION_RUN_QUERY_DEFINITIONS,
  CORE_AUTOMATION_STORE_INSTRUCTION_DEFINITIONS,
  CORE_MODEL_HARNESS_ASSIGNMENTS_INSTRUCTION_DEFINITIONS,
  CORE_MODEL_HARNESS_ASSIGNMENTS_QUERY_DEFINITIONS,
  CORE_MODEL_HARNESS_ASSIGNMENTS_STREAM_DEFINITIONS,
  CORE_CATALOG_MCP_CURATED_INSTRUCTION_DEFINITIONS,
  CORE_CATALOG_MCP_CURATED_QUERY_DEFINITIONS,
  CORE_CATALOG_MCP_CURATED_STREAM_DEFINITIONS,
  CORE_CATALOG_MCP_REMOVAL_QUERY_DEFINITIONS,
  CORE_CATALOG_MCP_REMOVAL_INSTRUCTION_DEFINITIONS,
  CORE_CATALOG_MCP_REMOVAL_DAEMON_INSTRUCTION_DEFINITIONS,
  CORE_CATALOG_CAPABILITY_SETUP_INSTRUCTION_DEFINITIONS,
  CORE_CATALOG_CAPABILITY_SETUP_QUERY_DEFINITIONS,
  CORE_CATALOG_RECOMMENDED_CONNECTORS_INSTRUCTION_DEFINITIONS,
  CORE_CATALOG_RECOMMENDED_CONNECTORS_QUERY_DEFINITIONS,
  CORE_CATALOG_PLUGIN_WRITE_INSTRUCTION_DEFINITIONS,
  CORE_MUTATION_FENCE_STREAM_DEFINITIONS,
  CORE_W5_RECOVERY_INSTRUCTIONS,
  CORE_TRANSPORT_STREAM_DEFINITIONS,
  CORE_GUARDED_SETTINGS_INSTRUCTION_DEFINITIONS,
  CORE_HOOK_CONFIG_INSTRUCTION_DEFINITIONS,
  CORE_HOOK_CONFIG_QUERY_DEFINITIONS,
  CORE_SOURCE_COMPOSITION_INSTRUCTION_DEFINITIONS,
  CORE_WORKTREE_SETUP_INSTRUCTIONS,
  CORE_HOOK_QUEUE_INSTRUCTION_DEFINITIONS,
  CORE_HOOK_QUEUE_QUERY_DEFINITIONS,
  CORE_HOOK_QUEUE_STREAM_DEFINITIONS,
  CORE_HOOK_RUN_INSTRUCTION_DEFINITIONS,
  CORE_HOOK_RUN_QUERY_DEFINITIONS,
  CORE_HOOK_RUN_STREAM_DEFINITIONS,
  CORE_APPROVAL_PENDING_INSTRUCTION_DEFINITIONS,
  CORE_APPROVAL_PENDING_QUERY_DEFINITIONS,
  CORE_CHAT_SCOPE_INSTRUCTION_DEFINITIONS,
  CORE_SEARCH_INSTRUCTION_DEFINITIONS,
  CORE_APPROVAL_PENDING_STREAM_DEFINITIONS,
  CORE_WORKSPACE_COMMAND_INSTRUCTION_DEFINITIONS,
  CORE_WORKSPACE_CONTEXT_INSTRUCTION_DEFINITIONS,
  CORE_ORG_PROJECT_CATALOG_INSTRUCTION_DEFINITIONS,
  CORE_ORG_PROJECT_LINKS_INSTRUCTION_DEFINITIONS,
  CORE_WORKSPACE_CONTEXT_QUERY_DEFINITIONS,
  CORE_ORG_PROJECT_CATALOG_QUERY_DEFINITIONS,
  CORE_ORG_PROJECT_LINKS_QUERY_DEFINITIONS,
  CORE_SHARE_RESOLVE_QUERY_DEFINITIONS,
  CORE_WORKSPACE_EXTERNAL_PROVIDER_PRESENCE_QUERY_DEFINITIONS,
  CORE_INTEGRATION_GITHUB_REPOSITORIES_QUERY_DEFINITIONS,
  CORE_WORKSPACE_CONTEXT_STREAM_DEFINITIONS,
  CORE_ORG_PROJECT_CATALOG_STREAM_DEFINITIONS,
  CORE_WORKSPACE_METADATA_INSTRUCTION_DEFINITIONS,
  CORE_WORKSPACE_RECORDS_INSTRUCTION_DEFINITIONS,
  CORE_WORKSPACE_RECORDS_QUERY_DEFINITIONS,
  CORE_WORKSPACE_LOCAL_REPOSITORY_QUERY_DEFINITIONS,
  CORE_WORKTREE_ACTIVITY_QUERY_DEFINITIONS,
  CORE_WORKTREE_READ_QUERY_DEFINITIONS,
  CORE_WORKTREE_RESIDUE_QUERY_DEFINITIONS,
  CORE_PANEL_LAYOUT_INSTRUCTION_DEFINITIONS,
  CORE_PANEL_LAYOUT_QUERY_DEFINITIONS,
  WORKER_CODE_GRAPH_STREAM_DEFINITIONS,
  WORKER_SCRIPT_STREAM_DEFINITIONS,
  WORKER_MARKETPLACE_SCAN_QUERY_DEFINITIONS,
  WORKER_CATALOG_CACHE_INSTRUCTION_DEFINITIONS,
  WORKER_TERMINAL_INSTRUCTION_DEFINITIONS,
  WORKER_TERMINAL_QUERY_DEFINITIONS,
  WORKER_TERMINAL_RECORD_INSTRUCTION_DEFINITIONS,
  WORKER_TERMINAL_RECORD_QUERY_DEFINITIONS,
  WORKER_TERMINAL_SESSION_INSTRUCTION_DEFINITIONS,
  WORKER_TERMINAL_EVENTS_STREAM_DEFINITIONS,
  WORKER_TERMINAL_STREAM_DEFINITIONS,
  type CanopyInstructionDefinitionMap,
  type CanopyOperationPlacement,
  type CanopyQueryDefinitionMap,
  type CanopyStreamDefinitionMap,
  type CoreRuntimeManifestOperation,
  WORKER_AGENT_HELPER_REQUEST_INSTRUCTION_DEFINITIONS,
  WORKER_AGENT_HOST_REQUEST_INSTRUCTION_DEFINITIONS,
  WORKER_AGENT_HOST_REQUEST_STREAM_DEFINITIONS,
  WORKER_AGENT_SESSION_EVENT_STREAM_DEFINITIONS,
  WORKER_AGENT_RUN_INSTRUCTION_DEFINITIONS,
  WORKER_AGENT_TURN_CONTROL_INSTRUCTION_DEFINITIONS,
  WORKER_AGENT_RUN_STREAM_DEFINITIONS,
} from '@canopy/protocol/canopy-core';
import { LEDGER_E2E_INSTRUCTION_DEFINITIONS } from '@canopy/protocol/canopy-core/core/ledger/e2e-operations';
import type { CanopyRuntimeProfile } from '../runtime/types';
import {
  RUNTIME_PROFILE_ACCESS_MODES,
  RUNTIME_PROFILE_AUTHORITY_ONLY,
  RUNTIME_PROFILE_DOMAINS,
} from './runtime-profile-policy.generated';

declare const __CANOPY_E2E__: boolean | undefined;

export const RUNTIME_PRINCIPALS = [
  'interface',
  'owning-core',
  'delegating-primary',
  'migration-launcher',
] as const;
export type RuntimePrincipal = (typeof RUNTIME_PRINCIPALS)[number];
export type RuntimeOperationKind = 'query' | 'instruction' | 'stream';

const CATALOG = {
  query: {
    ...ANTIGRAVITY_RUNTIME_QUERY_DEFINITIONS,
    ...WORKER_GIT_FACT_QUERY_DEFINITIONS,
    ...CANOPY_QUERY_DEFINITIONS,
    ...CORE_TRANSPORT_QUERY_DEFINITIONS,
    // Admission only: the daemon explicitly installs these, never Electron.
    ...CORE_VAULT_QUERY_DEFINITIONS,
    // CAN-10238 CF-0r: the inert execution read; daemon-only, like the vault.
    ...CORE_VAULT_EXECUTION_SECRET_QUERY_DEFINITIONS,
    // CAN-6997: only a daemon holding the Cloud account installs these.
    ...CORE_CLOUD_ACCOUNT_CUSTODY_QUERY_DEFINITIONS,
    // CAN-9905: credential-free reads of the build's Cloud, same daemon.
    ...CORE_CLOUD_ACCOUNT_QUERY_DEFINITIONS,
    // CAN-9911: the org shared connections reads, relayed (not session.issue).
    ...CORE_INTEGRATION_SHARED_CONNECTION_QUERY_DEFINITIONS,
    // The daemon's feature flag evaluator (CAN-9905).
    ...CORE_FEATURE_FLAG_QUERY_DEFINITIONS,
    ...CORE_FEATURE_FLAG_LABS_QUERY_DEFINITIONS,
    ...CORE_NOTIFICATION_QUERY_DEFINITIONS,
    // Admission only: the live-share host the daemon composes (CAN-10120).
    ...CORE_LIVE_SHARE_HOST_QUERY_DEFINITIONS,
    // Admission only: live share viewers' comments (CAN-10119).
    ...CORE_LIVE_SHARE_COMMENT_QUERY_DEFINITIONS,
    ...CORE_WORKSPACE_RECORDS_QUERY_DEFINITIONS,
    ...CORE_WORKTREE_ACTIVITY_QUERY_DEFINITIONS,
    // CAN-9912: add-repository local reads, served by the core daemon.
    ...CORE_WORKSPACE_LOCAL_REPOSITORY_QUERY_DEFINITIONS,
    ...CORE_WORKTREE_READ_QUERY_DEFINITIONS,
    // The Work Entry registry rows the daemon's W5 host reads (CAN-9912 L6 W5).
    ...CORE_WORK_ENTRY_QUERY_DEFINITIONS,
    ...CORE_WORKTREE_RESIDUE_QUERY_DEFINITIONS,
    // Admission only: the daemon's default panel layouts and layout modes (CAN-9905).
    ...CORE_PANEL_LAYOUT_QUERY_DEFINITIONS,
    ...WORKER_TERMINAL_QUERY_DEFINITIONS,
    // Admission only: the ledger owner's internal reads (CAN-6986 L3).
    ...CORE_OPERATION_LEDGER_QUERY_DEFINITIONS,
    // The worktree terminal record the daemon's terminal module composes (CAN-7051).
    ...WORKER_TERMINAL_RECORD_QUERY_DEFINITIONS,
    // Admission only: the daemon's preference document (CAN-8106); never Electron.
    ...CORE_CONFIG_DOCUMENT_QUERY_DEFINITIONS,
    // Admission only: the daemon's read-only config namespace query (CAN-9905).
    'core.config.get': CORE_CONFIG_QUERY_DEFINITIONS['core.config.get'],
    // Admission only: the daemon's detected-plan list.
    'core.plan.detected.list':
      CORE_PLAN_QUERY_DEFINITIONS['core.plan.detected.list'],
    // Admission only: the daemon's tracked plan reads.
    'core.plan.list': CORE_PLAN_QUERY_DEFINITIONS['core.plan.list'],
    'core.plan.get': CORE_PLAN_QUERY_DEFINITIONS['core.plan.get'],
    // Admission only: the daemon's archived container list (CAN-4098) and
    // archived chat read (CAN-9908).
    'core.archive.container.list':
      CORE_ARCHIVE_QUERY_DEFINITIONS['core.archive.container.list'],
    'core.archive.chat.get':
      CORE_ARCHIVE_QUERY_DEFINITIONS['core.archive.chat.get'],
    // Admission only: an archived container's execution reads (CAN-9910 s20v2).
    ...CORE_ARCHIVE_EXECUTION_QUERY_DEFINITIONS,
    // Admission only: a worktree's drift counts (CAN-9910).
    ...CORE_WORKSPACE_DRIFT_QUERY_DEFINITIONS,
    // Admission only: the daemon's Cowork folder check (CAN-9912 L6).
    ...CORE_COWORK_FOLDER_QUERIES,
    // Admission only: the settings read on core-daemon (CAN-9912).
    ...CORE_WORKSPACE_SETTINGS_QUERY_DEFINITIONS,
    // Admission only: the daemon's read-only catalog source list (CAN-9057).
    ...WORKER_MARKETPLACE_SCAN_QUERY_DEFINITIONS,
    'core.catalog.source.list':
      CORE_CATALOG_SOURCE_QUERY_DEFINITIONS['core.catalog.source.list'],
    ...CORE_CATALOG_SKILL_QUERY_DEFINITIONS,
    // Admission only: the daemon's peer-only skill reads (CAN-9911).
    ...CORE_CATALOG_SKILL_PEER_QUERY_DEFINITIONS,
    // Admission only: the daemon's catalog snapshot and selection reads (CAN-9911 T05).
    'core.catalog.snapshot.get':
      CORE_CATALOG_QUERY_DEFINITIONS['core.catalog.snapshot.get'],
    'core.catalog.selection.get':
      CORE_CATALOG_QUERY_DEFINITIONS['core.catalog.selection.get'],
    // Admission only: the daemon's MCP server lifecycle reads (CAN-3166 S11a).
    ...CORE_CATALOG_MCP_SERVER_QUERY_DEFINITIONS,
    // Admission only: the daemon's MCP account read queries (CAN-3166 S12).
    ...CORE_CATALOG_MCP_ACCOUNT_QUERY_DEFINITIONS,
    // Admission only: the daemon's shared-plugin cloud CRUD reads (CAN-9911).
    ...CORE_CATALOG_PLUGIN_SHARED_QUERY_DEFINITIONS,
    ...CORE_PIPELINE_SHARED_QUERY_DEFINITIONS,
    ...CORE_AUTOMATION_SHARED_QUERY_DEFINITIONS,
    // Admission only: the daemon's Bot legacy task migration reads (CAN-9910 B3a).
    ...BOT_LEGACY_MIGRATION_QUERY_DEFINITIONS,
    // Admission only: the daemon's Bot-mode approvals read (CAN-10157).
    ...BOT_APPROVAL_QUERY_DEFINITIONS,
    // Admission only: the daemon's plugin and marketplace reads (CAN-3166 S8).
    ...CORE_CATALOG_PLUGIN_READ_QUERY_DEFINITIONS,
    // Admission only: the daemon's MCP harness install records and provider
    // connector read (CAN-3166 S14).
    ...CORE_CATALOG_MCP_HARNESS_INSTALL_QUERY_DEFINITIONS,
    // Admission only: the daemon's desktop invocable inventory reads (CAN-9911).
    ...CORE_CATALOG_INVOCABLE_INVENTORY_QUERY_DEFINITIONS,
    // Admission only: the daemon's Claude Mod admission read (CAN-9911).
    ...CORE_CATALOG_CLAUDE_MODS_QUERY_DEFINITIONS,
    // Admission only: the daemon's local Collection store reads (CAN-9911 T02).
    ...CORE_CATALOG_COLLECTION_STORE_QUERY_DEFINITIONS,
    // Admission only: the daemon's hosted Collection share reads (CAN-9911 T04).
    ...CORE_CATALOG_COLLECTION_SHARED_QUERY_DEFINITIONS,
    // Admission only: the daemon's hosted shared-skill reads (CAN-9911 S2).
    ...CORE_CATALOG_SKILL_SHARED_QUERY_DEFINITIONS,
    // Admission only: the daemon's Collection entry management read (CAN-9911 S-E1).
    ...CORE_CATALOG_COLLECTION_QUERY_DEFINITIONS,
    ...CORE_AUTOMATION_STORE_QUERY_DEFINITIONS,
    ...CORE_AUTOMATION_RUN_QUERY_DEFINITIONS,
    // Admission only: the daemon's memory snapshot list (CAN-9056).
    'core.memory.snapshot.list':
      CORE_MEMORY_MAINTENANCE_QUERY_DEFINITIONS['core.memory.snapshot.list'],
    // Admission only: the daemon's pipeline execution reads (CAN-3166 S4).
    ...CORE_PIPELINE_EXECUTION_QUERY_DEFINITIONS,
    // Admission only: the daemon's project workflow share links (CAN-9910 S1).
    ...PIPELINE_PROJECT_QUERY_DEFINITIONS,
    // Admission only: the daemon's memory Explorer CRUD reads on macOS and
    // Linux (CAN-9910 M1a); the daemon installs these, never Electron.
    ...CORE_MEMORY_SYNC_QUERY_DEFINITIONS,
    ...CORE_MEMORY_EXPLORER_QUERY_DEFINITIONS,
    // Admission only: the daemon's memory consolidation status read on macOS
    // and Linux (CAN-9910 M2a); the daemon installs this, never Electron.
    ...CORE_MEMORY_CONSOLIDATION_QUERY_DEFINITIONS,
    // Admission only: the daemon's memory agent tool reads and scope list on
    // macOS, Linux, and Windows (CAN-9910 M1b); the daemon installs these.
    'core.memory.chats.search':
      CORE_MEMORY_QUERY_DEFINITIONS['core.memory.chats.search'],
    'core.memory.chats.excerpt':
      CORE_MEMORY_QUERY_DEFINITIONS['core.memory.chats.excerpt'],
    'core.memory.search': CORE_MEMORY_QUERY_DEFINITIONS['core.memory.search'],
    'core.memory.entry.get':
      CORE_MEMORY_QUERY_DEFINITIONS['core.memory.entry.get'],
    'core.memory.scopes.list':
      CORE_MEMORY_QUERY_DEFINITIONS['core.memory.scopes.list'],
    // Admission only: the daemon's local Agent definitions (CAN-3166).
    ...CORE_AGENT_DEFINITIONS_QUERY_DEFINITIONS,
    // Admission only: the daemon's local Ollama server (CAN-9909 P1).
    ...CORE_OLLAMA_QUERY_DEFINITIONS,
    // Admission only: the daemon's saved model harness overrides (CAN-4706).
    ...CORE_MODEL_HARNESS_ASSIGNMENTS_QUERY_DEFINITIONS,
    // Admission only: the daemon's cost index, its only writer (CAN-9905).
    ...COST_INDEX_QUERY_DEFINITIONS,
    // Admission only: the daemon's Agent Ledger store, its only writer (CAN-9905 LG-2a).
    ...LEDGER_STORE_QUERY_DEFINITIONS,
    // Admission only: the daemon's Ledger lifecycle (CAN-9905 LG-3b1).
    ...LEDGER_LIFECYCLE_QUERY_DEFINITIONS,
    // Admission only: main's Ledger bookkeeping and the Feed (LG-3b2, LG-4).
    ...LEDGER_BOOKKEEPING_QUERY_DEFINITIONS,
    ...LEDGER_FEED_QUERY_DEFINITIONS,
    // Admission only: the daemon's Cursor connection (CAN-9909).
    ...CORE_CURSOR_CONNECTION_QUERY_DEFINITIONS,
    // Admission only: the daemon's managed OpenCode connection (CAN-9909).
    ...CORE_OPENCODE_QUERY_DEFINITIONS,
    // Admission only: the daemon's AI Gateway model catalog (CAN-9909).
    ...CORE_MODEL_GATEWAY_CATALOG_QUERY_DEFINITIONS,
    // Admission only: the daemon's Agent sharing queries (CAN-9909).
    ...CORE_AGENT_SHARING_QUERY_DEFINITIONS,
    // Admission only: the daemon's native provider auth state (CAN-9909 A3).
    ...CORE_PROVIDER_AUTH_QUERY_DEFINITIONS,
    // Admission only: the daemon's delegation reads (CAN-3166, CAN-9911).
    ...CORE_MANAGED_DELEGATION_READ_QUERY_DEFINITIONS,
    ...CORE_MANAGED_DELEGATION_QUERY_DEFINITIONS,
    // Admission only: the daemon's code review read (CAN-8939).
    'core.review.get': CORE_REVIEW_QUERY_DEFINITIONS['core.review.get'],
    // Admission only: the daemon's manual memory import list (CAN-9123).
    'core.memory.import.sources.list':
      CORE_MEMORY_MAINTENANCE_QUERY_DEFINITIONS[
        'core.memory.import.sources.list'
      ],
    // Admission only: the daemon's pipeline package reads (CAN-9910 S6).
    ...PIPELINE_PACKAGE_QUERY_DEFINITIONS,
    // Admission only: the daemon's pipeline model alias read (CAN-9910 P1a).
    ...PIPELINE_PREFERENCE_QUERY_DEFINITIONS,
    // Admission only: the daemon's approval rules and default-mode resolution (CAN-3166).
    ...CORE_APPROVAL_RULES_QUERY_DEFINITIONS,
    // Admission only: the daemon's curated Cowork blueprint catalog (CAN-9199 S38).
    ...CORE_CATALOG_BLUEPRINT_QUERY_DEFINITIONS,
    // Admission only: the daemon's hook-config reads (CAN-9909).
    ...CORE_HOOK_CONFIG_QUERY_DEFINITIONS,
    // Curated catalog and both removal reads (forced removal: instructions).
    ...CORE_CATALOG_MCP_CURATED_QUERY_DEFINITIONS,
    ...CORE_CATALOG_MCP_REMOVAL_QUERY_DEFINITIONS,
    'core.catalog.recommendedConnectors.list':
      CORE_CATALOG_RECOMMENDED_CONNECTORS_QUERY_DEFINITIONS[
        'core.catalog.recommendedConnectors.list'
      ],
    // CAN-9911: the organization capability setup reads, relayed.
    ...CORE_CATALOG_CAPABILITY_SETUP_QUERY_DEFINITIONS,
    'core.catalog.recommendedConnectors.candidates':
      CORE_CATALOG_RECOMMENDED_CONNECTORS_QUERY_DEFINITIONS[
        'core.catalog.recommendedConnectors.candidates'
      ],
    'core.catalog.recommendedConnectors.organization.list':
      CORE_CATALOG_RECOMMENDED_CONNECTORS_QUERY_DEFINITIONS[
        'core.catalog.recommendedConnectors.organization.list'
      ],
    // Admission only: the daemon's workspace context authority (CAN-9912).
    ...CORE_WORKSPACE_CONTEXT_QUERY_DEFINITIONS,
    ...CORE_ORG_PROJECT_CATALOG_QUERY_DEFINITIONS,
    // Admission only: the daemon's org project links (CAN-10302).
    ...CORE_ORG_PROJECT_LINKS_QUERY_DEFINITIONS,
    // Admission only: the deep-link landing's share read (CAN-9913 L7).
    ...CORE_SHARE_RESOLVE_QUERY_DEFINITIONS,
    // Admission only: the daemon's provider presence probe (CAN-9912).
    ...CORE_WORKSPACE_EXTERNAL_PROVIDER_PRESENCE_QUERY_DEFINITIONS,
    // Admission only: the daemon's GitHub repository listing (CAN-9912 L6).
    ...CORE_INTEGRATION_GITHUB_REPOSITORIES_QUERY_DEFINITIONS,
    // Admission only: the daemon's hook run reads (CAN-3166).
    ...CORE_HOOK_RUN_QUERY_DEFINITIONS,
    // Admission only: the daemon's hook queue, owner mode (CAN-9909 H2 A).
    ...CORE_HOOK_QUEUE_QUERY_DEFINITIONS,
    // Admission only: the daemon's pending approval broker (CAN-9909).
    ...CORE_APPROVAL_PENDING_QUERY_DEFINITIONS,
    // Admission only: the daemon's deferred tools search (CAN-9909).
    ...CORE_AGENT_DEFERRED_TOOLS_QUERY_DEFINITIONS,
    // Admission only: the daemon's Electron main PID records (CAN-9909).
    ...CORE_AGENT_PROCESS_PIDS_QUERY_DEFINITIONS,
    // Admission only: the daemon's PR watcher refresh ledger (CAN-9912).
    ...CORE_PULL_REQUEST_WATCH_LEDGER_QUERY_DEFINITIONS,
  },
  instruction: {
    ...CANOPY_INSTRUCTION_DEFINITIONS,
    // The daemon's feature flag evaluator controls (CAN-9905).
    ...CORE_FEATURE_FLAG_INSTRUCTION_DEFINITIONS,
    ...CORE_FEATURE_FLAG_LABS_INSTRUCTION_DEFINITIONS,
    ...CORE_NOTIFICATION_INSTRUCTION_DEFINITIONS,
    // Admission only: the live-share host's grant list writes (CAN-10120).
    ...CORE_LIVE_SHARE_HOST_INSTRUCTION_DEFINITIONS,
    // Admission only: live share viewers' comment writes (CAN-10119).
    ...CORE_LIVE_SHARE_COMMENT_INSTRUCTION_DEFINITIONS,
    ...CORE_CHAT_VISUAL_STAGE_INSTRUCTION_DEFINITIONS,
    // The daemon chat host's live-turn instructions (CAN-9199 B2-A).
    ...CORE_CHAT_QUESTION_INSTRUCTION_DEFINITIONS,
    ...CORE_CHAT_INPUT_DELIVERY_INSTRUCTION_DEFINITIONS,
    ...WORKER_GIT_CHECKOUT_WRITE_INSTRUCTION_DEFINITIONS,
    ...WORKER_GIT_REPO_SHADOW_INSTRUCTION_DEFINITIONS,
    ...CORE_WORKSPACE_REFERENCE_REPO_INSTRUCTION_DEFINITIONS,
    ...CORE_TRANSPORT_INSTRUCTION_DEFINITIONS,
    ...CORE_MIGRATION_INSTRUCTION_DEFINITIONS,
    ...CORE_W5_RECOVERY_INSTRUCTIONS,
    ...CORE_VAULT_INSTRUCTION_DEFINITIONS,
    ...CORE_VAULT_EXECUTION_SECRET_INSTRUCTION_DEFINITIONS,
    // CAN-10293: the peer-only family seed; daemon-only, like the vault.
    ...CORE_VAULT_FAMILY_SEED_INSTRUCTION_DEFINITIONS,
    // CAN-6997: the daemon's account authority; never composed by Electron.
    ...CORE_CLOUD_ACCOUNT_INSTRUCTION_DEFINITIONS,
    ...CORE_CLOUD_ACCOUNT_CUSTODY_INSTRUCTION_DEFINITIONS,
    // CAN-9911: the org shared connections admin writes, relayed.
    ...CORE_INTEGRATION_ORGANIZATION_CONNECTION_INSTRUCTION_DEFINITIONS,
    // CAN-10301: the shared-run comment writes, sent with the daemon's account.
    ...CORE_PUBLICATION_COMMENT_THREAD_INSTRUCTION_DEFINITIONS,
    ...CORE_WORKSPACE_RECORDS_INSTRUCTION_DEFINITIONS,
    // Admission only: the desktop owner's split-lock fences (CAN-4730 E2-G);
    // the daemon installs this, never Electron, and no interface profile.
    ...CORE_MUTATION_FENCE_INSTRUCTION_DEFINITIONS,
    // Admission only: the daemon's project discovery and share-link writes
    // (CAN-9910 S1), for its proven desktop peer; never Electron.
    ...PIPELINE_PROJECT_INSTRUCTION_DEFINITIONS,
    ...CORE_REPO_SHADOW_PIN_INSTRUCTION_DEFINITIONS,
    // Admission only: the destructive journal writer (CAN-9912 D3-3a), for
    // the proven desktop owner; never Electron.
    ...CORE_WORKTREE_RECOVERY_JOURNAL_INSTRUCTION_DEFINITIONS,
    // Admission only: the ledger owner's internal writes (CAN-6986 L3); the
    // daemon installs these, never Electron, and no interface profile.
    ...CORE_OPERATION_LEDGER_INSTRUCTION_DEFINITIONS,
    // Admission only: the Bot Primary write (CAN-9910); the daemon installs
    // it for its proven desktop owner, never Electron, and no interface profile.
    ...BOT_PRIMARY_INSTRUCTION_DEFINITIONS,
    // Window admission (CAN-8039); the daemon installs these, never Electron.
    ...CORE_CLIENT_WINDOW_INSTRUCTION_DEFINITIONS,
    // The W5 metadata commands the qualification daemon composes (W7a-3);
    // their own registries, not re-listed.
    'core.workspace.update':
      CORE_WORKSPACE_COMMAND_INSTRUCTION_DEFINITIONS['core.workspace.update'],
    ...CORE_WORKSPACE_METADATA_INSTRUCTION_DEFINITIONS,
    // The worktree hook pause the daemon's W5 host composes (CAN-8885).
    'core.worktree.hooks.setPaused':
      CORE_GUARDED_SETTINGS_INSTRUCTION_DEFINITIONS[
        'core.worktree.hooks.setPaused'
      ],
    // The worktree branch rename the daemon's W5 host composes (CAN-3820).
    'core.worktree.branch.rename':
      CORE_SOURCE_COMPOSITION_INSTRUCTION_DEFINITIONS[
        'core.worktree.branch.rename'
      ],
    // Admission only: the daemon's detected-plan writes (CAN-9910).
    'core.plan.detected.scan':
      CORE_PLAN_INSTRUCTION_DEFINITIONS['core.plan.detected.scan'],
    'core.plan.detected.update':
      CORE_PLAN_INSTRUCTION_DEFINITIONS['core.plan.detected.update'],
    // Admission only: the daemon's tracked-plans writes (CAN-9910).
    'core.plan.create': CORE_PLAN_INSTRUCTION_DEFINITIONS['core.plan.create'],
    'core.plan.update': CORE_PLAN_INSTRUCTION_DEFINITIONS['core.plan.update'],
    'core.plan.delete': CORE_PLAN_INSTRUCTION_DEFINITIONS['core.plan.delete'],
    ...CORE_PLAN_STORE_INSTRUCTION_DEFINITIONS,
    // Admission only: the daemon's detected-plans clear (CAN-4494).
    ...CORE_PLAN_DETECTED_STORE_INSTRUCTION_DEFINITIONS,
    // The worktree setup cancel the daemon's scripts compose (CAN-4737).
    ...CORE_WORKTREE_SETUP_INSTRUCTIONS,
    // The hook settings save the daemon's W5 host composes (CAN-4413).
    'core.workspace.hooks.update':
      CORE_GUARDED_SETTINGS_INSTRUCTION_DEFINITIONS[
        'core.workspace.hooks.update'
      ],
    // Admission only: the daemon's hook-config writes and pauses (CAN-9909).
    ...CORE_HOOK_CONFIG_INSTRUCTION_DEFINITIONS,
    // The conversion to single-repo the daemon's W5 host composes (CAN-9912).
    'core.workspace.type.convert':
      CORE_SOURCE_COMPOSITION_INSTRUCTION_DEFINITIONS[
        'core.workspace.type.convert'
      ],
    // The worktree update and move and the retention save the daemon's W5
    // host composes (CAN-9912).
    'core.worktree.update':
      CORE_WORKSPACE_COMMAND_INSTRUCTION_DEFINITIONS['core.worktree.update'],
    'core.worktree.reorder':
      CORE_GUARDED_SETTINGS_INSTRUCTION_DEFINITIONS['core.worktree.reorder'],
    'core.worktree.pipelineResults.markSeen':
      CORE_GUARDED_SETTINGS_INSTRUCTION_DEFINITIONS[
        'core.worktree.pipelineResults.markSeen'
      ],
    'core.workspace.plugins.update':
      CORE_GUARDED_SETTINGS_INSTRUCTION_DEFINITIONS[
        'core.workspace.plugins.update'
      ],
    'core.workspace.retention.update':
      CORE_GUARDED_SETTINGS_INSTRUCTION_DEFINITIONS[
        'core.workspace.retention.update'
      ],
    'core.workspace.cowork.update':
      CORE_GUARDED_SETTINGS_INSTRUCTION_DEFINITIONS[
        'core.workspace.cowork.update'
      ],
    // A code project's sidebar group writes the daemon's W5 host composes
    // (CAN-9912 B-1).
    ...CORE_SIDEBAR_GROUP_INSTRUCTION_DEFINITIONS,
    // The Work Entry reorder the same host composes (CAN-9912 L6 W5).
    'core.workEntry.reorder':
      CORE_WORK_ENTRY_INSTRUCTION_DEFINITIONS['core.workEntry.reorder'],
    'core.workEntry.update':
      CORE_WORK_ENTRY_INSTRUCTION_DEFINITIONS['core.workEntry.update'],
    // The terminal operations the daemon's terminal module composes
    // (CAN-5088); the web core serves the first set too (CAN-4160).
    ...WORKER_TERMINAL_INSTRUCTION_DEFINITIONS,
    ...WORKER_TERMINAL_SESSION_INSTRUCTION_DEFINITIONS,
    ...WORKER_TERMINAL_RECORD_INSTRUCTION_DEFINITIONS,
    // Admission only: the daemon's preference document (CAN-8106); never Electron.
    ...CORE_CONFIG_DOCUMENT_INSTRUCTION_DEFINITIONS,
    // Admission only: the daemon's pipeline execution light writes (CAN-3166 S4).
    ...CORE_PIPELINE_QUEUE_INSTRUCTION_DEFINITIONS,
    ...CORE_PIPELINE_EXECUTION_INSTRUCTION_DEFINITIONS,
    // Admission only: the daemon's MCP harness install record commits (CAN-3166 S14).
    ...CORE_CATALOG_MCP_HARNESS_INSTALL_INSTRUCTION_DEFINITIONS,
    // Admission only: the daemon's desktop invocable inventory refresh (CAN-9911).
    ...CORE_CATALOG_INVOCABLE_INVENTORY_INSTRUCTION_DEFINITIONS,
    // Admission only: the daemon's Claude Mod admission updates (CAN-9911).
    ...CORE_CATALOG_CLAUDE_MODS_INSTRUCTION_DEFINITIONS,
    // Admission only: the daemon's local Collection store writes (CAN-9911 T02);
    // the daemon is the store's one writer, never Electron.
    ...CORE_CATALOG_COLLECTION_STORE_INSTRUCTION_DEFINITIONS,
    // Admission only: the daemon's hosted Collection share writes (CAN-9911 T04).
    ...CORE_CATALOG_COLLECTION_SHARED_INSTRUCTION_DEFINITIONS,
    ...CORE_CATALOG_SKILL_SHARED_INSTRUCTION_DEFINITIONS,
    // Admission only: the daemon's Collection entry delete (CAN-9911 S-E1)
    // and upsert (S-E2).
    'core.catalog.entry.delete':
      CORE_CATALOG_COLLECTION_INSTRUCTION_DEFINITIONS[
        'core.catalog.entry.delete'
      ],
    'core.catalog.entry.upsert':
      CORE_CATALOG_COLLECTION_INSTRUCTION_DEFINITIONS[
        'core.catalog.entry.upsert'
      ],
    // Admission only: the daemon's local Collection duplicate (CAN-9911 L5).
    ...CORE_CATALOG_COLLECTION_DUPLICATE_INSTRUCTION_DEFINITIONS,
    // Admission only: the daemon's catalog source upsert and delete (CAN-9911 L5).
    'core.catalog.source.upsert':
      CORE_CATALOG_SOURCE_INSTRUCTION_DEFINITIONS['core.catalog.source.upsert'],
    'core.catalog.source.delete':
      CORE_CATALOG_SOURCE_INSTRUCTION_DEFINITIONS['core.catalog.source.delete'],
    ...CORE_AUTOMATION_STORE_INSTRUCTION_DEFINITIONS,
    // Admission only: assignment changes and main's catalog facts (CAN-9905).
    ...CORE_MODEL_HARNESS_ASSIGNMENTS_INSTRUCTION_DEFINITIONS,
    // Admission only: the daemon's memory Explorer CRUD writes on macOS and
    // Linux (CAN-9910 M1a); the daemon installs these, never Electron.
    ...CORE_MEMORY_SYNC_INSTRUCTION_DEFINITIONS,
    ...CORE_MEMORY_EXPLORER_INSTRUCTION_DEFINITIONS,
    // Admission only: the daemon's memory snapshot restore on macOS and
    // Linux (CAN-9910 M2a); the daemon installs this, never Electron.
    'core.memory.snapshot.restore':
      CORE_MEMORY_MAINTENANCE_INSTRUCTION_DEFINITIONS[
        'core.memory.snapshot.restore'
      ],
    // Admission only: the daemon's memory note append on macOS, Linux, and
    // Windows (CAN-9910 M1b); the daemon installs this.
    'core.memory.entry.append':
      CORE_MEMORY_INSTRUCTION_DEFINITIONS['core.memory.entry.append'],
    // Admission only: the daemon's owner-only chat transcript learning on
    // macOS, Linux, and Windows (CAN-9910 M2c); never exposed to interface/relay.
    'core.memory.chats.learn':
      CORE_MEMORY_INSTRUCTION_DEFINITIONS['core.memory.chats.learn'],
    // Admission only: the daemon's memory consolidation run and rebuild
    // (CAN-9910 M2b); the daemon installs these, never Electron.
    'core.memory.consolidation.run':
      CORE_MEMORY_MAINTENANCE_INSTRUCTION_DEFINITIONS[
        'core.memory.consolidation.run'
      ],
    'core.memory.consolidation.rebuild':
      CORE_MEMORY_MAINTENANCE_INSTRUCTION_DEFINITIONS[
        'core.memory.consolidation.rebuild'
      ],
    // Admission only: the daemon's external memory imports on macOS, Linux
    // and Windows (CAN-9905), confirmed and automatic; the daemon installs
    // these, never Electron.
    'core.memory.import.external':
      CORE_MEMORY_MAINTENANCE_INSTRUCTION_DEFINITIONS[
        'core.memory.import.external'
      ],
    ...CORE_MEMORY_IMPORT_AUTOMATIC_INSTRUCTION_DEFINITIONS,
    // Admission only: the daemon's local Agent definitions (CAN-3166).
    ...CORE_AGENT_DEFINITIONS_INSTRUCTION_DEFINITIONS,
    // Admission only: the daemon's local Ollama server (CAN-9909 P1).
    ...CORE_OLLAMA_INSTRUCTION_DEFINITIONS,
    // Admission only: the daemon's cost index, its only writer (CAN-9905).
    ...COST_INDEX_INSTRUCTION_DEFINITIONS,
    // Admission only: the daemon's Agent Ledger host channel (CAN-9905 LG-3a).
    ...LEDGER_HOST_INSTRUCTION_DEFINITIONS,
    // Admission only: the daemon's Ledger lifecycle (CAN-9905 LG-3b1).
    ...LEDGER_LIFECYCLE_INSTRUCTION_DEFINITIONS,
    // Admission only: main's Ledger bookkeeping (CAN-9905 LG-3b2), and the
    // E2E-only hand-back, which production bundles drop.
    ...LEDGER_BOOKKEEPING_INSTRUCTION_DEFINITIONS,
    ...(typeof __CANOPY_E2E__ !== 'undefined' && __CANOPY_E2E__
      ? LEDGER_E2E_INSTRUCTION_DEFINITIONS
      : {}),
    // Admission only: the daemon's diagnostics log, its only writer (CAN-9905).
    ...CORE_OBSERVABILITY_INSTRUCTIONS,
    // Admission only: the daemon's Cursor connection (CAN-9909).
    ...CORE_CURSOR_CONNECTION_INSTRUCTION_DEFINITIONS,
    // Admission only: the daemon's managed OpenCode connection (CAN-9909).
    ...CORE_OPENCODE_INSTRUCTION_DEFINITIONS,
    // Admission only: the daemon's AI Gateway model catalog Retry (CAN-9909).
    ...CORE_MODEL_GATEWAY_CATALOG_INSTRUCTION_DEFINITIONS,
    // Admission only: the daemon's Agent sharing mutations & host bridge (CAN-9909).
    ...CORE_AGENT_SHARING_INSTRUCTION_DEFINITIONS,
    // Admission only: the daemon's native provider auth state (CAN-9909 A3).
    ...CORE_PROVIDER_AUTH_INSTRUCTION_DEFINITIONS,
    // Admission only: local plugin and marketplace writes for the launching desktop peer (CAN-3166 S9).
    ...CORE_CATALOG_PLUGIN_WRITE_INSTRUCTION_DEFINITIONS,
    // Admission only: the daemon's catalog selection change (CAN-9911 T05).
    'core.catalog.selection.update':
      CORE_CATALOG_INSTRUCTION_DEFINITIONS['core.catalog.selection.update'],
    // Admission only: the daemon's catalog install alias (CAN-9911 I3).
    'core.catalog.plugin.install':
      CORE_CATALOG_SOURCE_INSTRUCTION_DEFINITIONS[
        'core.catalog.plugin.install'
      ],
    // Admission only: a plugin's publish without a package (CAN-9911 S-E3a).
    'core.catalog.entry.publish':
      CORE_CATALOG_PUBLISH_INSTRUCTION_DEFINITIONS[
        'core.catalog.entry.publish'
      ],
    // Admission only: namespaced preference writes on the daemon (CAN-9905).
    ...CORE_CONFIG_INSTRUCTION_DEFINITIONS,
    // Admission only: telemetry-sharing feature opt-in on the daemon (CAN-9905 / CAN-6997).
    ...CORE_CONFIG_TELEMETRY_SHARING_INSTRUCTION_DEFINITIONS,
    // Admission only: Settings' Browse for Git on the daemon (CAN-9912).
    ...CORE_CONFIG_GIT_EXECUTABLE_INSTRUCTION_DEFINITIONS,
    // Admission only: the daemon's agent turn runs behind the agent host gate
    // (CAN-6995 S5c-1); the gate is closed in every build.
    'worker.agent.turn.run':
      WORKER_AGENT_RUN_INSTRUCTION_DEFINITIONS['worker.agent.turn.run'],
    // Admission only: the daemon's controls of those runs, for their question
    // waits and withdrawals (CAN-9909 S2), and their steers (S1).
    ...WORKER_AGENT_TURN_CONTROL_INSTRUCTION_DEFINITIONS,
    // Admission only: the daemon's pipeline package dismissal write (CAN-9910 S6).
    ...PIPELINE_PACKAGE_INSTRUCTION_DEFINITIONS,
    // Admission only: the daemon's pipeline model alias save (CAN-9910 P1a).
    ...PIPELINE_PREFERENCE_INSTRUCTION_DEFINITIONS,
    // Admission only: the daemon's approval rule and mode mutations (CAN-3166).
    ...CORE_APPROVAL_RULES_INSTRUCTION_DEFINITIONS,
    // Admission only: the daemon's MCP server lifecycle writes & probes (CAN-3166 S11a).
    ...CORE_CATALOG_MCP_SERVER_INSTRUCTION_DEFINITIONS,
    // Admission only: managed delegation control & owner host-request settlement (CAN-9909, CAN-9911).
    ...CORE_MANAGED_DELEGATION_INSTRUCTION_DEFINITIONS,
    ...CORE_MANAGED_DELEGATION_CONTROL_EXTENSION_INSTRUCTION_DEFINITIONS,
    ...CORE_MANAGED_DELEGATION_HOST_INSTRUCTION_DEFINITIONS,
    // Admission only: the daemon's default panel layouts and layout modes (CAN-9905).
    ...CORE_PANEL_LAYOUT_INSTRUCTION_DEFINITIONS,
    ...ANTIGRAVITY_RUNTIME_INSTRUCTION_DEFINITIONS,
    ...WORKER_AGENT_SUBAGENT_CONTROL_INSTRUCTION_DEFINITIONS,
    // Admission only: the daemon's curated Cowork blueprint refresh (CAN-9199 S38).
    ...CORE_CATALOG_BLUEPRINT_INSTRUCTION_DEFINITIONS,
    // Admission only: the daemon's MCP curated refresh and recommended connectors (CAN-3166 S11b).
    ...CORE_CATALOG_MCP_CURATED_INSTRUCTION_DEFINITIONS,
    // Forced device MCP removal and its daemon-only confirm step (CAN-10223).
    ...CORE_CATALOG_MCP_REMOVAL_INSTRUCTION_DEFINITIONS,
    ...CORE_CATALOG_MCP_REMOVAL_DAEMON_INSTRUCTION_DEFINITIONS,
    'core.catalog.recommendedConnectors.dismiss':
      CORE_CATALOG_RECOMMENDED_CONNECTORS_INSTRUCTION_DEFINITIONS[
        'core.catalog.recommendedConnectors.dismiss'
      ],
    // CAN-9911: the member's suggested-Bot Hide, relayed like dismiss.
    'core.catalog.suggestedBots.hide':
      CORE_CATALOG_CAPABILITY_SETUP_INSTRUCTION_DEFINITIONS[
        'core.catalog.suggestedBots.hide'
      ],
    // CAN-9911: the organization-admin capability setup writes, relayed.
    'core.catalog.organizationDefaults.update':
      CORE_CATALOG_CAPABILITY_SETUP_INSTRUCTION_DEFINITIONS[
        'core.catalog.organizationDefaults.update'
      ],
    'core.catalog.projectSetup.update':
      CORE_CATALOG_CAPABILITY_SETUP_INSTRUCTION_DEFINITIONS[
        'core.catalog.projectSetup.update'
      ],
    'core.catalog.recommendedConnectors.projects.update':
      CORE_CATALOG_RECOMMENDED_CONNECTORS_INSTRUCTION_DEFINITIONS[
        'core.catalog.recommendedConnectors.projects.update'
      ],
    // Admission only: the daemon's workspace context authority (CAN-9912).
    ...CORE_WORKSPACE_CONTEXT_INSTRUCTION_DEFINITIONS,
    ...CORE_ORG_PROJECT_CATALOG_INSTRUCTION_DEFINITIONS,
    ...CORE_ORG_PROJECT_LINKS_INSTRUCTION_DEFINITIONS,
    // Admission only: the daemon's subagent runs on the same serving host,
    // behind the same gate (CAN-9909).
    'worker.agent.subagent.run':
      WORKER_AGENT_RUN_INSTRUCTION_DEFINITIONS['worker.agent.subagent.run'],
    // Admission only: the daemon's MCP account writes (CAN-3166 S12).
    ...CORE_CATALOG_MCP_ACCOUNT_INSTRUCTION_DEFINITIONS,
    // Admission only: the daemon's hook run execution and stop (CAN-3166).
    ...CORE_HOOK_RUN_INSTRUCTION_DEFINITIONS,
    ...CORE_HOOK_QUEUE_INSTRUCTION_DEFINITIONS,
    // Admission only: the daemon's shared-plugin cloud CRUD writes (CAN-9911).
    ...CORE_CATALOG_PLUGIN_SHARED_INSTRUCTION_DEFINITIONS,
    ...CORE_PIPELINE_SHARED_INSTRUCTION_DEFINITIONS,
    ...CORE_AUTOMATION_SHARED_INSTRUCTION_DEFINITIONS,
    // Admission only: the daemon's Bot legacy task migration writes (CAN-9910 B3a).
    ...BOT_LEGACY_MIGRATION_INSTRUCTION_DEFINITIONS,
    // Admission only: the daemon's Bot-mode approvals writes (CAN-10157).
    ...BOT_APPROVAL_INSTRUCTION_DEFINITIONS,
    // Admission only: the agent worker's owner channel, settled by its owner
    // alone (CAN-9909 B1).
    ...WORKER_AGENT_HOST_REQUEST_INSTRUCTION_DEFINITIONS,
    // Admission only: the owner's portable helper requests (CAN-9909 H).
    ...WORKER_AGENT_HELPER_REQUEST_INSTRUCTION_DEFINITIONS,
    // Admission only: the daemon's pending approval broker (CAN-9909).
    ...CORE_APPROVAL_PENDING_INSTRUCTION_DEFINITIONS,
    // Admission only: the daemon's deferred tools load & host bridge (CAN-9909).
    ...CORE_AGENT_DEFERRED_TOOLS_INSTRUCTION_DEFINITIONS,
    ...CORE_AGENT_DEFERRED_TOOLS_HOST_INSTRUCTION_DEFINITIONS,
    // Admission only: the daemon's Electron main PID record replaces (CAN-9909).
    ...CORE_AGENT_PROCESS_PIDS_INSTRUCTION_DEFINITIONS,
    // Admission only: the daemon's Codex reconstruction seeds (CAN-9909 P4a).
    ...CORE_AGENT_CODEX_RECONSTRUCTION_SEED_INSTRUCTION_DEFINITIONS,
    // Admission only: the daemon's PR watcher refresh ledger (CAN-9912).
    ...CORE_PULL_REQUEST_WATCH_LEDGER_INSTRUCTION_DEFINITIONS,
    // Admission only: the daemon's plugin catalog and cache index
    // publication, its single writer (CAN-9911 T03).
    ...WORKER_CATALOG_CACHE_INSTRUCTION_DEFINITIONS,
    // Admission only: served by the daemon chat host's scope module
    // (CAN-9199 S27a flush and deletion fence; CAN-9176 S15 capture, import
    // and copy); no composed core registry lists them (scope.ts).
    ...CORE_CHAT_SCOPE_INSTRUCTION_DEFINITIONS,
    // Admission only: the daemon chat host's search index writes for the
    // desktop peer (CAN-9199 B1); no composed core registry lists them.
    ...CORE_SEARCH_INSTRUCTION_DEFINITIONS,
  },
  stream: {
    ...CORE_WORKSPACE_REFERENCE_REPO_STREAM_DEFINITIONS,
    ...CANOPY_STREAM_DEFINITIONS,
    // The daemon's feature flag events (CAN-9905).
    ...CORE_FEATURE_FLAG_STREAM_DEFINITIONS,
    ...CORE_FEATURE_FLAG_LABS_STREAM_DEFINITIONS,
    ...CORE_NOTIFICATION_STREAM_DEFINITIONS,
    // Admission only: a live-share viewer's file change notices (CAN-10120).
    ...CORE_LIVE_SHARE_HOST_STREAM_DEFINITIONS,
    // Admission only: live share comment events (CAN-10119).
    ...CORE_LIVE_SHARE_COMMENT_STREAM_DEFINITIONS,
    ...CORE_TRANSPORT_STREAM_DEFINITIONS,
    ...ANTIGRAVITY_RUNTIME_STREAM_DEFINITIONS,
    ...WORKER_TERMINAL_STREAM_DEFINITIONS,
    // The terminal events stream the daemon's terminal module composes (CAN-8038).
    ...WORKER_TERMINAL_EVENTS_STREAM_DEFINITIONS,
    // The script output stream the daemon's script module composes (CAN-5087).
    ...WORKER_SCRIPT_STREAM_DEFINITIONS,
    // The generation queue stream the daemon's code-graph module composes (CAN-5628).
    ...WORKER_CODE_GRAPH_STREAM_DEFINITIONS,
    // Admission only: the ledger's events for its owner (CAN-6986 L3).
    ...CORE_OPERATION_LEDGER_STREAM_DEFINITIONS,
    // Admission only: the daemon's write activity for its owner (CAN-4730
    // E2 2b); the daemon installs this, never Electron, and no interface.
    ...CORE_MUTATION_FENCE_STREAM_DEFINITIONS,
    // Admission only: the daemon's local Agent definitions change stream (CAN-3166).
    ...CORE_AGENT_DEFINITIONS_STREAM_DEFINITIONS,
    // Admission only: the daemon's local Ollama events (CAN-9909 P1).
    ...CORE_OLLAMA_STREAM_DEFINITIONS,
    // Admission only: the daemon's model harness assignment events (CAN-9905).
    ...CORE_MODEL_HARNESS_ASSIGNMENTS_STREAM_DEFINITIONS,
    // Admission only: the daemon's cost index, its only writer (CAN-9905).
    ...COST_INDEX_STREAM_DEFINITIONS,
    // Admission only: the daemon's Agent Ledger host channel (CAN-9905 LG-3a).
    ...LEDGER_HOST_STREAM_DEFINITIONS,
    // Admission only: the daemon's AI Gateway model catalog events (CAN-9909).
    ...CORE_MODEL_GATEWAY_CATALOG_STREAM_DEFINITIONS,
    // Admission only: the daemon's Agent sharing host-request stream (CAN-9909).
    ...CORE_AGENT_SHARING_STREAM_DEFINITIONS,
    // Admission only: the daemon's provider auth revisions (CAN-9909 A3).
    ...CORE_PROVIDER_AUTH_STREAM_DEFINITIONS,
    // Admission only: the daemon's delegation change streams (CAN-3166).
    ...CORE_MANAGED_DELEGATION_READ_STREAM_DEFINITIONS,
    // Admission only: the daemon's agent turn events (CAN-6995 S5c-1).
    'worker.agent.turn.events':
      WORKER_AGENT_RUN_STREAM_DEFINITIONS['worker.agent.turn.events'],
    // Admission only: the daemon's memory scope watch stream on macOS, Linux,
    // and Windows (CAN-9910 M1b); the daemon installs this.
    ...CORE_MEMORY_SYNC_STREAM_DEFINITIONS,
    ...CORE_MEMORY_STREAM_DEFINITIONS,
    // Admission only: managed delegation control owner host-request stream (CAN-9909).
    ...CORE_MANAGED_DELEGATION_HOST_STREAM_DEFINITIONS,
    // Admission only: the daemon's plugin operation-progress stream (CAN-3166 S8).
    ...CORE_CATALOG_PLUGIN_READ_STREAM_DEFINITIONS,
    // Admission only: keyed marketplace add/refresh progress (CAN-9911 S1b).
    ...CORE_CATALOG_PLUGIN_MARKETPLACE_PROGRESS_STREAM_DEFINITIONS,
    // Admission only: the daemon's MCP curated & removal change stream (CAN-3166 S11b).
    ...CORE_CATALOG_MCP_CURATED_STREAM_DEFINITIONS,
    // Admission only: the daemon's workspace context stream (CAN-9912).
    ...CORE_WORKSPACE_CONTEXT_STREAM_DEFINITIONS,
    ...CORE_ORG_PROJECT_CATALOG_STREAM_DEFINITIONS,
    // Admission only: the daemon's live hook run event stream (CAN-3166).
    ...CORE_HOOK_RUN_STREAM_DEFINITIONS,
    ...CORE_HOOK_QUEUE_STREAM_DEFINITIONS,
    // Admission only: the agent worker's owner channel (CAN-9909 B1).
    ...WORKER_AGENT_HOST_REQUEST_STREAM_DEFINITIONS,
    ...WORKER_AGENT_SESSION_EVENT_STREAM_DEFINITIONS,
    // Admission only: the daemon's pending approval broker events (CAN-9909).
    ...CORE_APPROVAL_PENDING_STREAM_DEFINITIONS,
    // Admission only: the daemon's deferred tools host-request stream (CAN-9909).
    ...CORE_AGENT_DEFERRED_TOOLS_HOST_STREAM_DEFINITIONS,
  },
};

interface DomainPolicy {
  readonly installed: readonly string[];
  readonly principals: readonly string[];
  readonly modes: Readonly<Record<string, readonly string[]>>;
}
// Annotations, not casts: the compiler checks the generated shape.
const DOMAINS: Readonly<
  Record<CanopyRuntimeProfile, Readonly<Record<string, DomainPolicy>>>
> = RUNTIME_PROFILE_DOMAINS;
const ACCESS_MODES: Readonly<Record<string, readonly string[]>> =
  RUNTIME_PROFILE_ACCESS_MODES;
const AUTHORITY_ONLY: readonly string[] = RUNTIME_PROFILE_AUTHORITY_ONLY;

export interface EffectiveRuntimeOperationsInput {
  profile: CanopyRuntimeProfile;
  /** The definitions the composition registered, never the whole catalog. */
  definitions: {
    queries: CanopyQueryDefinitionMap;
    instructions: CanopyInstructionDefinitionMap;
    streams: CanopyStreamDefinitionMap;
  };
  /** Resolved by the trusted host, never from caller identity fields; `null` fails closed. */
  principal: RuntimePrincipal | null;
  grants: readonly string[];
  /** Also list reachable operations the grants do not cover. */
  includeUnavailable?: boolean;
}

// Concrete shape: the manifest schema's catchall would widen fields to JSON.
interface Operation {
  name: string;
  kind: RuntimeOperationKind;
  version: number;
  placement: CanopyOperationPlacement;
  requiredGrants: string[];
}
interface OperationDefinition {
  readonly version: number;
  readonly placement: CanopyOperationPlacement;
  readonly requiredGrants: readonly string[];
}

/** Matches one operation against '*', 'reads', names, and '!name' tokens. */
function listed(
  tokens: readonly string[],
  name: string,
  kind: RuntimeOperationKind,
): boolean {
  return (
    !tokens.includes(`!${name}`) &&
    tokens.some(
      (token) =>
        token === '*' ||
        token === name ||
        (token === 'reads' && kind !== 'instruction'),
    )
  );
}

function policyFor(
  profile: CanopyRuntimeProfile,
  name: string,
): DomainPolicy | undefined {
  const rows = DOMAINS[profile];
  const domain = name.split('.').slice(0, 2).join('.');
  return Object.keys(rows).includes(domain) ? rows[domain] : undefined;
}

/** Whether `profile` installs the operation; absent domains install nothing. */
export function runtimeProfileInstalls(
  profile: CanopyRuntimeProfile,
  name: string,
  kind: RuntimeOperationKind,
): boolean {
  const policy = policyFor(profile, name);
  return (
    Object.prototype.hasOwnProperty.call(CATALOG[kind], name) &&
    policy !== undefined &&
    listed(policy.installed, name, kind)
  );
}

function operationsOf(
  definitions: EffectiveRuntimeOperationsInput['definitions'],
): Operation[] {
  const groups: readonly (readonly [
    RuntimeOperationKind,
    Readonly<Record<string, OperationDefinition>>,
  ])[] = [
    ['query', definitions.queries],
    ['instruction', definitions.instructions],
    ['stream', definitions.streams],
  ];
  return groups.flatMap(([kind, map]) =>
    Object.keys(map).map((name) => {
      const { version, placement, requiredGrants } = map[name];
      return {
        name,
        kind,
        version,
        placement,
        requiredGrants: [...requiredGrants],
      };
    }),
  );
}

/**
 * The installed operations `principal` may reach under runtime-profiles.yaml:
 * the domain row admits the principal and an access mode open to it lists the
 * operation. Core and authorityOnly operations stay with the host owner, so
 * only the authority mode reaches them. Domains without a row (fixtures,
 * unclassified modules) advertise nothing; use `runtimeProfileInstalls` to
 * reject them at composition.
 */
export function effectiveRuntimeOperations(
  input: EffectiveRuntimeOperationsInput,
): CoreRuntimeManifestOperation[] {
  const { profile, principal, grants } = input;
  if (principal === null || !RUNTIME_PRINCIPALS.includes(principal)) return [];
  const restricted = (name: string): boolean =>
    name.startsWith('core.') || AUTHORITY_ONLY.includes(name);
  const manifest: CoreRuntimeManifestOperation[] = [];
  for (const operation of operationsOf(input.definitions)) {
    const { name, kind } = operation;
    const policy = policyFor(profile, name);
    if (
      !policy?.principals.includes(principal) ||
      !runtimeProfileInstalls(profile, name, kind)
    )
      continue;
    const reachable = Object.keys(ACCESS_MODES).some(
      (mode) =>
        ACCESS_MODES[mode].includes(principal) &&
        (mode === 'authority' || mode === 'owner' || !restricted(name)) &&
        listed(policy.modes[mode] ?? [], name, kind),
    );
    const available = operation.requiredGrants.every((grant) =>
      grants.includes(grant),
    );
    if (reachable && (available || input.includeUnavailable))
      manifest.push({ ...operation, available });
  }
  return manifest.sort((a, b) => a.name.localeCompare(b.name));
}
