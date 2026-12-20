// Electron daemon client definition groups (CAN-9907), in sections headed by
// the lane that started each group. A group may hold other lanes' operations
// (its comments name their tickets); add an operation to the group the host
// already spreads where it belongs. The groups share one module on purpose:
// every extra module costs the main bundle an esbuild init wrapper. The host
// (electron-daemon-host.ts) composes ELECTRON_DAEMON_DEFINITIONS from these;
// a new group, or a protocol constant spread directly, is added there.
import {
  CanopyErrorPayloadSchema,
  CORE_AGENT_CLAUDE_WORKER_RUNTIME_INSTRUCTION_DEFINITIONS,
  CORE_AGENT_CODEX_RECONSTRUCTION_SEED_INSTRUCTION_DEFINITIONS,
  CORE_AGENT_COMMAND_SPOOL_INSTRUCTION_DEFINITIONS,
  CORE_CHAT_TRANSFER_INSTRUCTION_DEFINITIONS,
  CORE_CHAT_VISUAL_STAGE_INSTRUCTION_DEFINITIONS,
  CORE_CLIENT_WINDOW_INSTRUCTION_DEFINITIONS,
  CORE_CLOUD_ACCOUNT_CUSTODY_INSTRUCTION_DEFINITIONS,
  CORE_CLOUD_ACCOUNT_CUSTODY_QUERY_DEFINITIONS,
  CORE_CLOUD_ACCOUNT_QUERY_DEFINITIONS,
  CORE_CONFIG_DOCUMENT_INSTRUCTION_DEFINITIONS,
  CORE_GUARDED_SETTINGS_INSTRUCTION_DEFINITIONS,
  CORE_SIDEBAR_GROUP_INSTRUCTION_DEFINITIONS,
  CORE_SIDEBAR_GROUP_QUERY_DEFINITIONS,
  CORE_WORK_ENTRY_INSTRUCTION_DEFINITIONS,
  CORE_WORK_ENTRY_QUERY_DEFINITIONS,
  CORE_SOURCE_COMPOSITION_INSTRUCTION_DEFINITIONS,
  CORE_WORKTREE_SETUP_INSTRUCTIONS,
  CORE_WORKSPACE_COMMAND_INSTRUCTION_DEFINITIONS,
  CORE_WORKSPACE_METADATA_INSTRUCTION_DEFINITIONS,
  CORE_MANAGED_DELEGATION_READ_STREAM_DEFINITIONS,
  CORE_EXECUTION_STREAMS,
  CORE_INTEGRATION_CREDENTIAL_INSTRUCTIONS,
  CORE_INTEGRATION_INSTRUCTIONS,
  CORE_VAULT_EXECUTION_SECRET_QUERY_DEFINITIONS,
  CORE_VAULT_FAMILY_SEED_INSTRUCTION_DEFINITIONS,
  CORE_INTEGRATION_ORGANIZATION_CONNECTION_INSTRUCTION_DEFINITIONS,
  CORE_PUBLICATION_COMMENT_THREAD_INSTRUCTION_DEFINITIONS,
  CORE_PUBLICATION_COMMENT_INSTRUCTION_DEFINITIONS,
  CORE_PUBLICATION_COMMENT_QUERY_DEFINITIONS,
  CORE_PUBLICATION_COMMENT_STREAM_DEFINITIONS,
  CORE_PUBLICATION_COMMENT_WATCH_INSTRUCTION_DEFINITIONS,
  CORE_INTEGRATION_SHARED_CONNECTION_QUERY_DEFINITIONS,
  CORE_MEMORY_IMPORT_AUTOMATIC_INSTRUCTION_DEFINITIONS,
  CORE_MEMORY_MAINTENANCE_INSTRUCTION_DEFINITIONS,
  CORE_MEMORY_MAINTENANCE_QUERY_DEFINITIONS,
  CORE_MEMORY_CONSOLIDATION_QUERY_DEFINITIONS,
  CORE_PIPELINE_EXECUTION_QUERY_DEFINITIONS,
  CORE_MEMORY_EXPLORER_QUERY_DEFINITIONS,
  CORE_MEMORY_EXPLORER_INSTRUCTION_DEFINITIONS,
  CORE_MEMORY_ORG_FEEDBACK_QUERY_DEFINITIONS,
  CORE_PLAN_COMMENT_INSTRUCTION_DEFINITIONS,
  CORE_PLAN_DETECTED_STORE_INSTRUCTION_DEFINITIONS,
  CORE_PLAN_INSTRUCTION_DEFINITIONS,
  CORE_PLAN_SHARE_INSTRUCTION_DEFINITIONS,
  CORE_PLAN_SHARE_STREAM_DEFINITIONS,
  CORE_PLAN_STORE_INSTRUCTION_DEFINITIONS,
  CORE_PLAN_QUERY_DEFINITIONS,
  CORE_QUERY_DEFINITIONS,
  CORE_SCRIPT_DEFINITION_INSTRUCTIONS,
  CORE_SUMMARY_INSTRUCTION_DEFINITIONS,
  CORE_TRANSPORT_QUERY_DEFINITIONS,
  CORE_TRANSPORT_INSTRUCTION_DEFINITIONS,
  CORE_TRANSPORT_STREAM_DEFINITIONS,
  CORE_WORKSPACE_RECORDS_INSTRUCTION_DEFINITIONS,
  CORE_WORKSPACE_RECORDS_QUERY_DEFINITIONS,
  CORE_WORKTREE_READ_QUERY_DEFINITIONS,
  CORE_WORKTREE_SUMMARY_INSTRUCTION_DEFINITIONS,
  CORE_WORKTREE_RECOVERY_JOURNAL_QUERY_DEFINITIONS,
  PIPELINE_PROJECT_INSTRUCTION_DEFINITIONS,
  PIPELINE_PROJECT_QUERY_DEFINITIONS,
  OPERATION_INSTRUCTION_DEFINITIONS,
  OPERATION_QUERY_DEFINITIONS,
  OPERATION_STREAM_DEFINITIONS,
  PIPELINE_DEFINITION_INSTRUCTION_DEFINITIONS,
  PIPELINE_DEFINITION_QUERY_DEFINITIONS,
  PIPELINE_PACKAGE_INSTRUCTION_DEFINITIONS,
  PIPELINE_PACKAGE_QUERY_DEFINITIONS,
  PIPELINE_PREFERENCE_INSTRUCTION_DEFINITIONS,
  PIPELINE_PREFERENCE_QUERY_DEFINITIONS,
  WORKER_CODE_GRAPH_INSTRUCTION_DEFINITIONS,
  WORKER_CODE_GRAPH_QUERY_DEFINITIONS,
  WORKER_CODE_GRAPH_READ_QUERY_DEFINITIONS,
  WORKER_PIPELINE_INSTRUCTION_DEFINITIONS,
  WORKER_PIPELINE_QUERY_DEFINITIONS,
  WORKER_PIPELINE_STREAM_DEFINITIONS,
  WORKER_CODE_GRAPH_STREAM_DEFINITIONS,
  WORKER_QUERY_DEFINITIONS,
  WORKER_GIT_FACT_QUERY_DEFINITIONS,
  WORKER_FILESYSTEM_ENTRY_INSTRUCTION_DEFINITIONS,
  WORKER_FILESYSTEM_WRITE_INSTRUCTION_DEFINITIONS,
  WORKER_GIT_BRANCH_REF_INSTRUCTION_DEFINITIONS,
  WORKER_GIT_BRANCH_WRITE_INSTRUCTION_DEFINITIONS,
  WORKER_GIT_CHECKOUT_WRITE_INSTRUCTION_DEFINITIONS,
  WORKER_GIT_REPO_SHADOW_INSTRUCTION_DEFINITIONS,
  WORKER_GIT_COMMIT_PUSH_INSTRUCTION_DEFINITIONS,
  WORKER_GIT_MERGE_INSTRUCTION_DEFINITIONS,
  WORKER_GIT_SYNC_WRITE_INSTRUCTION_DEFINITIONS,
  WORKER_GIT_WORKTREE_WRITE_INSTRUCTION_DEFINITIONS,
  WORKER_STREAM_DEFINITIONS,
  WORKER_SCRIPT_INSTRUCTION_DEFINITIONS,
  WORKER_SCRIPT_QUERY_DEFINITIONS,
  WORKER_SHARED_ARTIFACT_QUERY_DEFINITIONS,
  CORE_SCRIPT_DEFINITION_QUERIES,
  CORE_PULL_REQUEST_QUERY_DEFINITIONS,
  CORE_PULL_REQUEST_INSTRUCTION_DEFINITIONS,
  CORE_PULL_REQUEST_MERGE_QUEUE_QUERY_DEFINITIONS,
  CORE_WORKSPACE_INSTRUCTIONS_QUERIES,
  CORE_WORKSPACE_CONTEXT_STREAM_DEFINITIONS,
  CORE_ORG_PROJECT_CATALOG_STREAM_DEFINITIONS,
  CORE_INITIATED_WORK_SOURCE_QUERIES,
  CORE_HOOK_RUN_QUERY_DEFINITIONS,
  CORE_HOOK_RUN_INSTRUCTION_DEFINITIONS,
  CORE_HOOK_RUN_STREAM_DEFINITIONS,
  CORE_REVIEW_QUERY_DEFINITIONS,
  ANNOTATION_INSTRUCTION_DEFINITIONS,
  ANNOTATION_QUERY_DEFINITIONS,
  CORE_AGENT_DEFINITIONS_STREAM_DEFINITIONS,
  CORE_OLLAMA_INSTRUCTION_DEFINITIONS,
  CORE_PROVIDER_AUTH_INSTRUCTION_DEFINITIONS,
  COST_INDEX_INSTRUCTION_DEFINITIONS,
  COST_INDEX_QUERY_DEFINITIONS,
  COST_INDEX_STREAM_DEFINITIONS,
  LEDGER_STORE_QUERY_DEFINITIONS,
  LEDGER_HOST_INSTRUCTION_DEFINITIONS,
  LEDGER_HOST_STREAM_DEFINITIONS,
  LEDGER_INSTRUCTION_DEFINITIONS,
  LEDGER_QUERY_DEFINITIONS,
  LEDGER_LIFECYCLE_INSTRUCTION_DEFINITIONS,
  LEDGER_LIFECYCLE_QUERY_DEFINITIONS,
  LEDGER_BOOKKEEPING_INSTRUCTION_DEFINITIONS,
  LEDGER_BOOKKEEPING_QUERY_DEFINITIONS,
  LEDGER_FEED_QUERY_DEFINITIONS,
  CORE_OBSERVABILITY_INSTRUCTIONS,
  ANTIGRAVITY_RUNTIME_QUERY_DEFINITIONS,
  ANTIGRAVITY_RUNTIME_INSTRUCTION_DEFINITIONS,
  ANTIGRAVITY_RUNTIME_STREAM_DEFINITIONS,
  CORE_OLLAMA_QUERY_DEFINITIONS,
  CORE_PROVIDER_AUTH_QUERY_DEFINITIONS,
  CORE_OLLAMA_STREAM_DEFINITIONS,
  CORE_PROVIDER_AUTH_STREAM_DEFINITIONS,
  CORE_CURSOR_CONNECTION_INSTRUCTION_DEFINITIONS,
  CORE_CURSOR_CONNECTION_QUERY_DEFINITIONS,
  CORE_OPENCODE_INSTRUCTION_DEFINITIONS,
  CORE_OPENCODE_QUERY_DEFINITIONS,
  DICTATION_INSTRUCTION_DEFINITIONS,
  DICTATION_QUERY_DEFINITIONS,
  VOICE_INSTRUCTION_DEFINITIONS,
  VOICE_QUERY_DEFINITIONS,
  CORE_MODEL_GATEWAY_CATALOG_INSTRUCTION_DEFINITIONS,
  CORE_MODEL_GATEWAY_CATALOG_QUERY_DEFINITIONS,
  CORE_MODEL_GATEWAY_CATALOG_STREAM_DEFINITIONS,
  CORE_ARCHIVE_EXECUTION_QUERY_DEFINITIONS,
  CORE_ARCHIVE_CHAT_READ_QUERY_DEFINITIONS,
  CORE_ARCHIVE_PULL_REQUEST_QUERY_DEFINITIONS,
  CORE_WORKSPACE_DRIFT_QUERY_DEFINITIONS,
  CORE_WORKSPACE_ADHOC_JOIN_OPTIONS_QUERY_DEFINITIONS,
  CORE_WORKSPACE_PERSONAL_UPGRADE_QUERY_DEFINITIONS,
  CORE_COWORK_FOLDER_QUERIES,
  CORE_WORKSPACE_REFERENCE_REPO_INSTRUCTION_DEFINITIONS,
  CORE_WORKSPACE_REFERENCE_REPO_STREAM_DEFINITIONS,
  CORE_WORKSPACE_SETTINGS_QUERY_DEFINITIONS,
  CORE_ARCHIVE_QUERY_DEFINITIONS,
  CORE_CATALOG_PLUGIN_READ_STREAM_DEFINITIONS,
  CORE_CATALOG_MCP_CURATED_STREAM_DEFINITIONS,
  WORKER_SCRIPT_STREAM_DEFINITIONS,
  WORKER_TERMINAL_INSTRUCTION_DEFINITIONS,
  WORKER_TERMINAL_PROFILE_QUERY_DEFINITIONS,
  WORKER_TERMINAL_QUERY_DEFINITIONS,
  WORKER_TERMINAL_RECORD_INSTRUCTION_DEFINITIONS,
  WORKER_TERMINAL_RECORD_LIFECYCLE_INSTRUCTION_DEFINITIONS,
  WORKER_TERMINAL_RECORD_QUERY_DEFINITIONS,
  WORKER_TERMINAL_SESSION_INSTRUCTION_DEFINITIONS,
  WORKER_OPERATION_RECEIPT_INSTRUCTION_DEFINITIONS,
  WORKER_OPERATION_RECEIPT_QUERY_DEFINITIONS,
  WORKER_TERMINAL_EVENTS_STREAM_DEFINITIONS,
  WORKER_TERMINAL_STREAM_DEFINITIONS,
  CORE_APPROVAL_PENDING_QUERY_DEFINITIONS,
  CORE_APPROVAL_PENDING_STREAM_DEFINITIONS,
  CORE_LIVE_SHARE_COMMENT_INSTRUCTION_DEFINITIONS,
  CORE_LIVE_SHARE_COMMENT_QUERY_DEFINITIONS,
  CORE_LIVE_SHARE_COMMENT_STREAM_DEFINITIONS,
  CORE_LIVE_SHARE_HOST_INSTRUCTION_DEFINITIONS,
  CORE_LIVE_SHARE_HOST_QUERY_DEFINITIONS,
  CORE_LIVE_SHARE_HOST_STREAM_DEFINITIONS,
  CORE_CHAT_SCOPE_INSTRUCTION_DEFINITIONS,
  BOT_QUERY_DEFINITIONS,
  CORE_MANAGED_DELEGATION_QUERY_DEFINITIONS,
  CORE_MANAGED_DELEGATION_READ_QUERY_DEFINITIONS,
  CORE_WORKSPACE_ITEM_QUERIES,
  CORE_WORKSPACE_CONTEXT_QUERY_DEFINITIONS,
  CORE_ORG_PROJECT_CATALOG_QUERY_DEFINITIONS,
  CORE_ORG_PROJECT_FOLDER_INSPECTION_QUERY_DEFINITIONS,
  CORE_ORG_PROJECT_LINKS_QUERY_DEFINITIONS,
  CORE_SLACK_INTEREST_TERMS_QUERY_DEFINITIONS,
  CORE_SLACK_INTEREST_BLOCK_LIST_QUERY_DEFINITIONS,
  CORE_APP_ADVISOR_WORKSPACE_QUERY_DEFINITIONS,
  CORE_SHARE_RESOLVE_QUERY_DEFINITIONS,
  CORE_WORKSPACE_EXTERNAL_PROVIDER_PRESENCE_QUERY_DEFINITIONS,
  CORE_SHARED_MULTI_REPO_QUERIES,
  CORE_INTEGRATION_GITHUB_REPOSITORIES_QUERY_DEFINITIONS,
  CORE_INTEGRATION_LINEAR_CREDENTIAL_PRESENCE_QUERY_DEFINITIONS,
  CORE_INTEGRATION_LINEAR_ISSUES_QUERY_DEFINITIONS,
  CORE_INTEGRATION_QUERIES,
  CORE_CHAT_MESSAGE_INSTRUCTION_DEFINITIONS,
  CORE_CHAT_TURN_LAUNCH_INSTRUCTION_DEFINITIONS,
  CORE_CHAT_INPUT_DELIVERY_INSTRUCTION_DEFINITIONS,
  CORE_CHAT_QUESTION_INSTRUCTION_DEFINITIONS,
  CORE_CHAT_TURN_RESUME_INSTRUCTION_DEFINITIONS,
  CORE_CHAT_RETRY_INSTRUCTION_DEFINITIONS,
  CORE_CHAT_RETRY_QUERY_DEFINITIONS,
  CORE_CHAT_SESSION_INSTRUCTION_DEFINITIONS,
  CORE_CHAT_SESSION_QUERY_DEFINITIONS,
  CORE_STREAM_DEFINITIONS,
  CORE_INSTRUCTION_DEFINITIONS,
  CORE_MANAGED_DELEGATION_CONTROL_EXTENSION_INSTRUCTION_DEFINITIONS,
  CORE_MANAGED_DELEGATION_INSTRUCTION_DEFINITIONS,
  WORKER_AGENT_SUBAGENT_CONTROL_INSTRUCTION_DEFINITIONS,
  CORE_MEMORY_SYNC_QUERY_DEFINITIONS,
  CORE_MEMORY_QUERY_DEFINITIONS,
  CORE_MEMORY_SYNC_INSTRUCTION_DEFINITIONS,
  CORE_MEMORY_INSTRUCTION_DEFINITIONS,
  CORE_MEMORY_SYNC_STREAM_DEFINITIONS,
  CORE_MEMORY_STREAM_DEFINITIONS,
  BOT_INSTRUCTION_DEFINITIONS,
  CORE_CONFIG_INSTRUCTION_DEFINITIONS,
  CORE_CONFIG_MODEL_GATEWAY_DEVICE_USE_INSTRUCTION_DEFINITIONS,
  CORE_CONFIG_MODEL_GATEWAY_DEVICE_USE_QUERY_DEFINITIONS,
  CORE_CONFIG_TELEMETRY_SHARING_INSTRUCTION_DEFINITIONS,
  CORE_CONFIG_TELEMETRY_SYNC_INSTRUCTION_DEFINITIONS,
  CORE_CONFIG_TELEMETRY_SYNC_QUERY_DEFINITIONS,
  CORE_CONFIG_TELEMETRY_SYNC_STREAM_DEFINITIONS,
  CORE_CONFIG_GIT_EXECUTABLE_INSTRUCTION_DEFINITIONS,
  CORE_CONFIG_ENVIRONMENT_INSTRUCTION_DEFINITIONS,
  CORE_CONFIG_PROVIDER_CARRYOVER_QUERY_DEFINITIONS,
  CORE_PIPELINE_EXECUTION_INSTRUCTION_DEFINITIONS,
  CORE_PULL_REQUEST_MERGE_INSTRUCTION_DEFINITIONS,
  CORE_PULL_REQUEST_LIFECYCLE_INSTRUCTION_DEFINITIONS,
  CORE_PULL_REQUEST_METADATA_INSTRUCTION_DEFINITIONS,
  CORE_WORKSPACE_ITEM_INSTRUCTIONS,
  CORE_WORKSPACE_ITEM_ROLLBACK_INSTRUCTIONS,
  CORE_WORKSPACE_CONTEXT_INSTRUCTION_DEFINITIONS,
  CORE_ORG_PROJECT_CATALOG_INSTRUCTION_DEFINITIONS,
  CORE_SLACK_INTEREST_TERMS_INSTRUCTION_DEFINITIONS,
  CORE_ORG_PROJECT_LINKS_INSTRUCTION_DEFINITIONS,
  CORE_SLACK_INTEREST_BLOCK_LIST_INSTRUCTION_DEFINITIONS,
  CORE_CATALOG_MCP_PROXY_QUERY_DEFINITIONS,
  CORE_CATALOG_MCP_PROXY_INSTRUCTION_DEFINITIONS,
  CORE_CATALOG_MCP_PROXY_HOST_INSTRUCTION_DEFINITIONS,
  CORE_CATALOG_MCP_PROXY_HOST_STREAM_DEFINITIONS,
  CORE_APP_ADVISOR_WORKSPACE_INSTRUCTION_DEFINITIONS,
  CORE_AGENT_DEFINITIONS_INSTRUCTION_DEFINITIONS,
  CORE_AGENT_DEFINITIONS_QUERY_DEFINITIONS,
  CORE_CATALOG_SOURCE_QUERY_DEFINITIONS,
  CORE_CATALOG_SKILL_QUERY_DEFINITIONS,
  CORE_CATALOG_SKILL_PEER_QUERY_DEFINITIONS,
  CORE_CATALOG_SKILL_INSTRUCTION_DEFINITIONS,
  CORE_CATALOG_SKILL_STORE_WRITE_DEFINITIONS,
  CORE_CATALOG_SKILL_HOST_INSTRUCTION_DEFINITIONS,
  CORE_CATALOG_SKILL_HOST_STREAM_DEFINITIONS,
  CORE_CATALOG_QUERY_DEFINITIONS,
  CORE_CATALOG_INSTRUCTION_DEFINITIONS,
  CORE_CATALOG_PUBLISH_INSTRUCTION_DEFINITIONS,
  CORE_CATALOG_PLUGIN_SHARED_QUERY_DEFINITIONS,
  CORE_PIPELINE_SHARED_QUERY_DEFINITIONS,
  CORE_CATALOG_PLUGIN_SHARED_INSTRUCTION_DEFINITIONS,
  CORE_PIPELINE_SHARED_INSTRUCTION_DEFINITIONS,
  CORE_AUTOMATION_SHARED_QUERY_DEFINITIONS,
  CORE_AUTOMATION_SHARED_INSTRUCTION_DEFINITIONS,
  WORKER_MARKETPLACE_SCAN_QUERY_DEFINITIONS,
  WORKER_CATALOG_CACHE_INSTRUCTION_DEFINITIONS,
  CORE_TERMINAL_SETTINGS_QUERIES,
  CORE_TERMINAL_SETTINGS_INSTRUCTIONS,
  CORE_PULL_REQUEST_WATCH_LEDGER_QUERY_DEFINITIONS,
  CORE_PULL_REQUEST_WATCH_LEDGER_INSTRUCTION_DEFINITIONS,
  CORE_PULL_REQUEST_SPLIT_MAP_QUERY_DEFINITIONS,
  CORE_WORKSPACE_EXTERNAL_PROJECT_LEDGER_QUERY_DEFINITIONS,
  CORE_WORKSPACE_EXTERNAL_PROJECT_LEDGER_INSTRUCTION_DEFINITIONS,
  CORE_FEATURE_FLAG_INSTRUCTION_DEFINITIONS,
  CORE_FEATURE_FLAG_LABS_INSTRUCTION_DEFINITIONS,
  CORE_FEATURE_FLAG_LABS_QUERY_DEFINITIONS,
  CORE_FEATURE_FLAG_LABS_STREAM_DEFINITIONS,
  CORE_FEEDBACK_INSTRUCTION_DEFINITIONS,
  CORE_FEEDBACK_QUERY_DEFINITIONS,
  CORE_NOTIFICATION_INSTRUCTION_DEFINITIONS,
  CORE_NOTIFICATION_QUERY_DEFINITIONS,
  CORE_NOTIFICATION_STREAM_DEFINITIONS,
  CORE_FEATURE_FLAG_QUERY_DEFINITIONS,
  CORE_FEATURE_FLAG_STREAM_DEFINITIONS,
  CORE_CATALOG_PLUGIN_READ_QUERY_DEFINITIONS,
  CORE_CATALOG_MCP_HARNESS_INSTALL_QUERY_DEFINITIONS,
  CORE_CATALOG_MCP_HARNESS_INSTALL_INSTRUCTION_DEFINITIONS,
  CORE_CATALOG_BLUEPRINT_INSTRUCTION_DEFINITIONS,
  CORE_CATALOG_BLUEPRINT_QUERY_DEFINITIONS,
  CORE_CATALOG_INVOCABLE_INVENTORY_QUERY_DEFINITIONS,
  CORE_CATALOG_INVOCABLE_INVENTORY_INSTRUCTION_DEFINITIONS,
  CORE_CATALOG_PACKAGE_ANALYSIS_QUERY_DEFINITIONS,
  CORE_CATALOG_PACKAGE_ANALYSIS_INSTRUCTION_DEFINITIONS,
  CORE_CATALOG_CLAUDE_MODS_QUERY_DEFINITIONS,
  CORE_CATALOG_CLAUDE_MODS_INSTRUCTION_DEFINITIONS,
  CORE_CATALOG_COLLECTION_STORE_QUERY_DEFINITIONS,
  CORE_CATALOG_COLLECTION_STORE_INSTRUCTION_DEFINITIONS,
  CORE_CATALOG_COLLECTION_DUPLICATE_INSTRUCTION_DEFINITIONS,
  CORE_CATALOG_COLLECTION_SHARED_QUERY_DEFINITIONS,
  CORE_CATALOG_COLLECTION_SHARED_INSTRUCTION_DEFINITIONS,
  CORE_CATALOG_SKILL_SHARED_QUERY_DEFINITIONS,
  CORE_CATALOG_SKILL_SHARED_INSTRUCTION_DEFINITIONS,
  CORE_CATALOG_SKILL_SHARE_NUDGE_INSTRUCTION_DEFINITIONS,
  CORE_CATALOG_SKILL_SHARE_NUDGE_QUERY_DEFINITIONS,
  CORE_CATALOG_SKILL_SHARE_NUDGE_STREAM_DEFINITIONS,
  CORE_CATALOG_SKILL_SUGGESTION_INSTRUCTION_DEFINITIONS,
  CORE_CATALOG_CHAT_PLUGIN_DEFINITIONS,
  CORE_CATALOG_SKILL_SUGGESTION_QUERY_DEFINITIONS,
  CORE_CATALOG_SKILL_SUGGESTION_STREAM_DEFINITIONS,
  CORE_CATALOG_COLLECTION_QUERY_DEFINITIONS,
  CORE_CATALOG_COLLECTION_INSTRUCTION_DEFINITIONS,
  CORE_AUTOMATION_STORE_QUERY_DEFINITIONS,
  CORE_AUTOMATION_MANAGE_QUERY_DEFINITIONS,
  CORE_AUTOMATION_MANAGE_INSTRUCTION_DEFINITIONS,
  CORE_AUTOMATION_RUN_QUERY_DEFINITIONS,
  CORE_AUTOMATION_STORE_INSTRUCTION_DEFINITIONS,
  CORE_INITIATED_WORK_WATCHER_INSTRUCTION_DEFINITIONS,
  CORE_INITIATED_WORK_WATCHER_QUERY_DEFINITIONS,
  CORE_WATCHER_CONTROL_INSTRUCTION_DEFINITIONS,
  CORE_WATCHER_STORE_QUERY_DEFINITIONS,
  CORE_WATCHER_STORE_INSTRUCTION_DEFINITIONS,
  CORE_WATCHER_STORE_STREAM_DEFINITIONS,
  CORE_MODEL_HARNESS_ASSIGNMENTS_INSTRUCTION_DEFINITIONS,
  CORE_CATALOG_MCP_CURATED_INSTRUCTION_DEFINITIONS,
  CORE_CATALOG_MCP_CURATED_QUERY_DEFINITIONS,
  CORE_CATALOG_MCP_REMOVAL_QUERY_DEFINITIONS,
  CORE_CATALOG_MCP_REMOVAL_INSTRUCTION_DEFINITIONS,
  CORE_CATALOG_MCP_REMOVAL_DAEMON_INSTRUCTION_DEFINITIONS,
  CORE_CATALOG_CAPABILITY_SETUP_INSTRUCTION_DEFINITIONS,
  CORE_CATALOG_CAPABILITY_SETUP_QUERY_DEFINITIONS,
  CORE_CATALOG_RECOMMENDED_CONNECTORS_INSTRUCTION_DEFINITIONS,
  CORE_CATALOG_RECOMMENDED_CONNECTORS_QUERY_DEFINITIONS,
  CORE_CATALOG_PLUGIN_MARKETPLACE_PROGRESS_STREAM_DEFINITIONS,
  CORE_CATALOG_PLUGIN_WRITE_INSTRUCTION_DEFINITIONS,
  CORE_CATALOG_SOURCE_INSTRUCTION_DEFINITIONS,
  CORE_APPROVAL_PENDING_INSTRUCTION_DEFINITIONS,
  CORE_WORKSPACE_INSTRUCTIONS_INSTRUCTIONS,
  CORE_CATALOG_MCP_ACCOUNT_QUERY_DEFINITIONS,
  CORE_CATALOG_MCP_ACCOUNT_INSTRUCTION_DEFINITIONS,
  CORE_EXECUTION_QUERIES,
} from '@canopy/protocol/canopy-core';

// Shared base definitions and streams (Lane 0, CAN-9907): operations that
// belong to no lane group below. The object stays whole so its key order is
// unchanged.
export const ELECTRON_DAEMON_BASE_DEFINITIONS = {
  queries: {
    ...CORE_TRANSPORT_QUERY_DEFINITIONS,
    // Only the Files reads the opt-in route has a daemon path for (CAN-4305,
    // CAN-5509); its selection set decides which ones leave.
    'worker.filesystem.roots.list':
      WORKER_QUERY_DEFINITIONS['worker.filesystem.roots.list'],
    'worker.filesystem.directory.list':
      WORKER_QUERY_DEFINITIONS['worker.filesystem.directory.list'],
    'worker.filesystem.file.read':
      WORKER_QUERY_DEFINITIONS['worker.filesystem.file.read'],
    'worker.filesystem.search':
      WORKER_QUERY_DEFINITIONS['worker.filesystem.search'],
    'worker.filesystem.link.resolve':
      WORKER_QUERY_DEFINITIONS['worker.filesystem.link.resolve'],
    // CAN-5501, CAN-9905: typed client; macOS, Linux and Windows select it (DAEMON_GIT_PRODUCTION_SELECTION); needs worker.git.read.
    'worker.git.branch.list':
      WORKER_QUERY_DEFINITIONS['worker.git.branch.list'],
    // CAN-4729, CAN-9905: worktree health on macOS, Linux and Windows, codes only.
    'worker.git.worktree.health.get':
      WORKER_QUERY_DEFINITIONS['worker.git.worktree.health.get'],
    // CAN-4729, CAN-9905: changed files on macOS, Linux and Windows, revision 3 only.
    'worker.git.diff.get': WORKER_QUERY_DEFINITIONS['worker.git.diff.get'],
    // CAN-4729, CAN-9905: the GitHub slug's recorded remote read on macOS, Linux and Windows.
    'worker.git.remote.get': WORKER_QUERY_DEFINITIONS['worker.git.remote.get'],
    // CAN-9905: Git executable status and recheck on macOS, Linux and Windows, revision 2 only.
    'worker.git.executable.get':
      WORKER_QUERY_DEFINITIONS['worker.git.executable.get'],
    // CAN-6803, CAN-9905: the merge base and branch publication facts on macOS, Linux and Windows.
    ...WORKER_GIT_FACT_QUERY_DEFINITIONS,
    // W6g's record port (CAN-5528): served only by a W5 qualification daemon,
    // so production's manifest refuses each call capability_unavailable.
    ...CORE_WORKSPACE_RECORDS_QUERY_DEFINITIONS,
    // CAN-9907: shared artifact source reads (`worker.sharedArtifact.source.*`).
    ...WORKER_SHARED_ARTIFACT_QUERY_DEFINITIONS,
    // Default eligible local renderer summary reads (CAN-5719).
    'worker.codeGraph.query':
      WORKER_CODE_GRAPH_READ_QUERY_DEFINITIONS['worker.codeGraph.query'],
    // Eligible agent status reads and steering language checks (CAN-5093).
    'worker.codeGraph.status.get':
      WORKER_CODE_GRAPH_READ_QUERY_DEFINITIONS['worker.codeGraph.status.get'],
    'worker.codeGraph.languages.validate':
      WORKER_CODE_GRAPH_READ_QUERY_DEFINITIONS[
        'worker.codeGraph.languages.validate'
      ],
    // The generation queue core-daemon serves (CAN-9905).
    'worker.codeGraph.buildQueue.get':
      WORKER_CODE_GRAPH_QUERY_DEFINITIONS['worker.codeGraph.buildQueue.get'],
    // Orphaned Claude terminals after a main crash (CAN-5097).
    'worker.terminal.list':
      WORKER_TERMINAL_QUERY_DEFINITIONS['worker.terminal.list'],
    // Shell profile discovery on macOS, Linux, and Windows (CAN-9905).
    ...WORKER_TERMINAL_PROFILE_QUERY_DEFINITIONS,
    // How a terminal create lost with its connection ended (CAN-10140).
    ...WORKER_OPERATION_RECEIPT_QUERY_DEFINITIONS,
    // The worktree terminal record's history (CAN-7051); a daemon without it
    // is not used for records.
    ...WORKER_TERMINAL_RECORD_QUERY_DEFINITIONS,
    // Eligible local window workflows without model steps (CAN-5086).
    'worker.pipeline.execution.get':
      WORKER_PIPELINE_QUERY_DEFINITIONS['worker.pipeline.execution.get'],
    // Merged with Electron main's own runs on macOS and Linux.
    'worker.pipeline.execution.list':
      WORKER_PIPELINE_QUERY_DEFINITIONS['worker.pipeline.execution.list'],
    // Script run reads: each key's latest run, one run, and an orphaned
    // run's group members for a Force stop's confirmation (CAN-7663).
    'worker.script.execution.get':
      WORKER_SCRIPT_QUERY_DEFINITIONS['worker.script.execution.get'],
    'worker.script.execution.list':
      WORKER_SCRIPT_QUERY_DEFINITIONS['worker.script.execution.list'],
    'worker.script.execution.groupMembers':
      WORKER_SCRIPT_QUERY_DEFINITIONS['worker.script.execution.groupMembers'],
    // Script definition reads of workspace targets (CAN-7973).
    'core.script.definition.list':
      CORE_SCRIPT_DEFINITION_QUERIES['core.script.definition.list'],
    'core.script.definition.get':
      CORE_SCRIPT_DEFINITION_QUERIES['core.script.definition.get'],
    // Pull request reads outside a projection (CAN-4109).
    'core.pullRequest.get':
      CORE_PULL_REQUEST_QUERY_DEFINITIONS['core.pullRequest.get'],
    'core.pullRequest.list':
      CORE_PULL_REQUEST_QUERY_DEFINITIONS['core.pullRequest.list'],
    'core.pullRequest.mergeQueue.get':
      CORE_PULL_REQUEST_MERGE_QUEUE_QUERY_DEFINITIONS[
        'core.pullRequest.mergeQueue.get'
      ],
    // CAN-5092 S1a: typing only; production daemons do not serve operation
    // records, so the manifest refuses each call capability_unavailable.
    ...OPERATION_QUERY_DEFINITIONS,
    // CAN-9910 S1: project workflow share links, served by the daemon.
    ...PIPELINE_PROJECT_QUERY_DEFINITIONS,
    // CAN-5092 S1b: typing only; production daemons do not serve workflow
    // definitions, so the manifest refuses each call capability_unavailable.
    ...PIPELINE_DEFINITION_QUERY_DEFINITIONS,
    // S4 pipeline execution reads over the shared data root (CAN-3166).
    ...CORE_PIPELINE_EXECUTION_QUERY_DEFINITIONS,
    // S6 pipeline package reads (CAN-9910).
    ...PIPELINE_PACKAGE_QUERY_DEFINITIONS,
    // Pipeline model alias choices (CAN-9910).
    ...PIPELINE_PREFERENCE_QUERY_DEFINITIONS,
    // CAN-6997: typing only until account authority activation is selected;
    // a daemon not holding the account refuses each call.
    ...CORE_CLOUD_ACCOUNT_CUSTODY_QUERY_DEFINITIONS,
    // CAN-9905: the build's Cloud endpoint and sign-in methods, credential-free.
    ...CORE_CLOUD_ACCOUNT_QUERY_DEFINITIONS,
    // CAN-6995 S7b-1: typing only; chat state reads go to the daemon only
    // under the daemon agent host route, which production never selects.
    'core.chat.snapshot.get': CORE_QUERY_DEFINITIONS['core.chat.snapshot.get'],
    'core.chat.list': CORE_QUERY_DEFINITIONS['core.chat.list'],
    // Canonical workspace list and get where W5 is the daemon's (CAN-8809).
    'core.workspace.list': CORE_QUERY_DEFINITIONS['core.workspace.list'],
    'core.workspace.get': CORE_QUERY_DEFINITIONS['core.workspace.get'],
    // A worktree's drift counts, daemon only (CAN-9910).
    ...CORE_WORKSPACE_DRIFT_QUERY_DEFINITIONS,
    // Ad-hoc multi-repo join options, daemon only (CAN-9912).
    ...CORE_WORKSPACE_ADHOC_JOIN_OPTIONS_QUERY_DEFINITIONS,
    // Personal organization upgrade preview list, daemon only (CAN-9912).
    ...CORE_WORKSPACE_PERSONAL_UPGRADE_QUERY_DEFINITIONS,
    // The Cowork folder check, daemon only (CAN-9912 L6).
    ...CORE_COWORK_FOLDER_QUERIES,
    // Settings and reference repository status on core-daemon (CAN-9912).
    ...CORE_WORKSPACE_SETTINGS_QUERY_DEFINITIONS,
    // Canonical worktree list, get, summary and base-branch reads (CAN-9912).
    'core.worktree.list': CORE_QUERY_DEFINITIONS['core.worktree.list'],
    'core.worktree.get': CORE_QUERY_DEFINITIONS['core.worktree.get'],
    'core.summary.get': CORE_QUERY_DEFINITIONS['core.summary.get'],
    ...CORE_WORKTREE_READ_QUERY_DEFINITIONS,
    // Destructive lifecycle journal inspection, proven desktop peer only (CAN-9912).
    ...CORE_WORKTREE_RECOVERY_JOURNAL_QUERY_DEFINITIONS,
    // The Work Entry registry's rows and revision (CAN-9912 L6 W5).
    ...CORE_WORK_ENTRY_QUERY_DEFINITIONS,
    // Read-only sidebar item group listing (CAN-9905).
    ...CORE_SIDEBAR_GROUP_QUERY_DEFINITIONS,
    // Eligible local detected-plan list reads.
    'core.plan.detected.list':
      CORE_PLAN_QUERY_DEFINITIONS['core.plan.detected.list'],
    // Eligible local tracked plan reads.
    'core.plan.list': CORE_PLAN_QUERY_DEFINITIONS['core.plan.list'],
    'core.plan.get': CORE_PLAN_QUERY_DEFINITIONS['core.plan.get'],
    // Eligible local memory snapshot list reads (CAN-9056).
    'core.memory.snapshot.list':
      CORE_MEMORY_MAINTENANCE_QUERY_DEFINITIONS['core.memory.snapshot.list'],
    // Eligible local memory Explorer reads (CAN-9910 M1a).
    ...CORE_MEMORY_EXPLORER_QUERY_DEFINITIONS,
    // Organization memory feedback lookup over daemon Cloud custody (CAN-9910).
    ...CORE_MEMORY_ORG_FEEDBACK_QUERY_DEFINITIONS,
    // Eligible local memory consolidation status reads (CAN-9910 M2a).
    ...CORE_MEMORY_CONSOLIDATION_QUERY_DEFINITIONS,
    // CAN-6995 S4: approval-pending and cursor-check queries served by the daemon.
    ...CORE_APPROVAL_PENDING_QUERY_DEFINITIONS,
    // CAN-10120: the live-share host's grant list, admission and viewer file reads.
    ...CORE_LIVE_SHARE_HOST_QUERY_DEFINITIONS,
    // CAN-10119: live share comment reads and the owner's quote.
    ...CORE_LIVE_SHARE_COMMENT_QUERY_DEFINITIONS,
    // Eligible local manual memory import lists (CAN-9123).
    'core.memory.import.sources.list':
      CORE_MEMORY_MAINTENANCE_QUERY_DEFINITIONS[
        'core.memory.import.sources.list'
      ],
    // Eligible local workspace instruction reads (CAN-8801).
    'core.workspace.instructions.get':
      CORE_WORKSPACE_INSTRUCTIONS_QUERIES['core.workspace.instructions.get'],
    // Eligible local hook source reads (CAN-9076, CAN-9910).
    'core.initiatedWork.source.get':
      CORE_INITIATED_WORK_SOURCE_QUERIES['core.initiatedWork.source.get'],
    'core.initiatedWork.source.list':
      CORE_INITIATED_WORK_SOURCE_QUERIES['core.initiatedWork.source.list'],
    // Eligible local hook run list and chat plugin dependency inspection (CAN-3166).
    ...CORE_HOOK_RUN_QUERY_DEFINITIONS,
    // Eligible local window review reads (CAN-8939).
    'core.review.get': CORE_REVIEW_QUERY_DEFINITIONS['core.review.get'],
    // Eligible local annotation document and thread reads (CAN-4735).
    ...ANNOTATION_QUERY_DEFINITIONS,
    // Eligible local archived container lists (CAN-4098) and chats (CAN-9908).
    'core.archive.container.list':
      CORE_ARCHIVE_QUERY_DEFINITIONS['core.archive.container.list'],
    'core.archive.chat.get':
      CORE_ARCHIVE_QUERY_DEFINITIONS['core.archive.chat.get'],
    // Archived container execution reads, daemon only (CAN-9910 s20v2).
    ...CORE_ARCHIVE_EXECUTION_QUERY_DEFINITIONS,
    // Archived container chat list and viewer tab, daemon only (CAN-9912).
    ...CORE_ARCHIVE_CHAT_READ_QUERY_DEFINITIONS,
    // An archived worktree's pull request refresh, daemon only (CAN-9912).
    ...CORE_ARCHIVE_PULL_REQUEST_QUERY_DEFINITIONS,
    // The daemon's on-demand execution status read for core.execution.status.get
    // and resource-monitor:get-snapshot (CAN-9907 R208).
    'core.execution.status.get':
      CORE_EXECUTION_QUERIES['core.execution.status.get'],
  },
  instructions: {
    // CAN-5908: typing only; no production entry route is selected.
    ...WORKER_FILESYSTEM_ENTRY_INSTRUCTION_DEFINITIONS,
    ...WORKER_FILESYSTEM_WRITE_INSTRUCTION_DEFINITIONS,
    // CAN-4731: the Git writes the daemon grants this desktop's proven peer;
    // DAEMON_GIT_WRITE_PRODUCTION_SELECTION decides which ones leave.
    ...WORKER_GIT_BRANCH_WRITE_INSTRUCTION_DEFINITIONS,
    ...WORKER_GIT_BRANCH_REF_INSTRUCTION_DEFINITIONS,
    ...WORKER_GIT_SYNC_WRITE_INSTRUCTION_DEFINITIONS,
    ...WORKER_GIT_COMMIT_PUSH_INSTRUCTION_DEFINITIONS,
    ...WORKER_GIT_MERGE_INSTRUCTION_DEFINITIONS,
    // CAN-9221: worktree create's add only; remove and prune stay in process.
    'worker.git.worktree.add':
      WORKER_GIT_WORKTREE_WRITE_INSTRUCTION_DEFINITIONS[
        'worker.git.worktree.add'
      ],
    // CAN-9912: remaining checkout/remote Git writes and action cancellation.
    ...WORKER_GIT_CHECKOUT_WRITE_INSTRUCTION_DEFINITIONS,
    // CAN-9912: repository shadows, main's own requests only.
    ...WORKER_GIT_REPO_SHADOW_INSTRUCTION_DEFINITIONS,
    ...CORE_WORKSPACE_REFERENCE_REPO_INSTRUCTION_DEFINITIONS,
    ...CORE_INTEGRATION_CREDENTIAL_INSTRUCTIONS,
    // CAN-10295: the environments family seed, sent by the credential route.
    ...CORE_VAULT_FAMILY_SEED_INSTRUCTION_DEFINITIONS,
    // CAN-9907: the source repository star the daemon runs with bundled `gh`.
    'core.integration.sourceRepository.star':
      CORE_INTEGRATION_INSTRUCTIONS['core.integration.sourceRepository.star'],
    // CAN-9905: candidate Linear API token probe on the daemon; stores nothing.
    'core.integration.credential.validate':
      CORE_INTEGRATION_INSTRUCTIONS['core.integration.credential.validate'],
    // CAN-6997: provisioning the daemon's own account from this app's
    // sign-in; typing only until account authority is selected.
    'core.integration.cloudAccount.provision':
      CORE_CLOUD_ACCOUNT_CUSTODY_INSTRUCTION_DEFINITIONS[
        'core.integration.cloudAccount.provision'
      ],
    ...CORE_TRANSPORT_INSTRUCTION_DEFINITIONS,
    ...CORE_WORKSPACE_RECORDS_INSTRUCTION_DEFINITIONS,
    // Eligible local window terminals (CAN-5088).
    ...WORKER_TERMINAL_INSTRUCTION_DEFINITIONS,
    ...WORKER_TERMINAL_SESSION_INSTRUCTION_DEFINITIONS,
    // Seals a terminal create lost with its connection (CAN-10140).
    ...WORKER_OPERATION_RECEIPT_INSTRUCTION_DEFINITIONS,
    // The worktree terminal record (CAN-7051).
    ...WORKER_TERMINAL_RECORD_INSTRUCTION_DEFINITIONS,
    ...WORKER_TERMINAL_RECORD_LIFECYCLE_INSTRUCTION_DEFINITIONS,
    // Window tickets and terminal grants for this app's own windows
    // (CAN-8068); a daemon without them keeps every window on main's relay.
    ...CORE_CLIENT_WINDOW_INSTRUCTION_DEFINITIONS,
    // Annotation writes, which only a daemon the rows make file_annotations'
    // writer serves; no build's rows do yet (CAN-4735).
    ...ANNOTATION_INSTRUCTION_DEFINITIONS,
    // Eligible local memory Explorer writes (CAN-9910 M1a).
    ...CORE_MEMORY_EXPLORER_INSTRUCTION_DEFINITIONS,
    // Every detected-plan scan and update; the daemon is their only writer (CAN-9910).
    'core.plan.detected.scan':
      CORE_PLAN_INSTRUCTION_DEFINITIONS['core.plan.detected.scan'],
    'core.plan.detected.update':
      CORE_PLAN_INSTRUCTION_DEFINITIONS['core.plan.detected.update'],
    // A deleted worktree's detected-plans clear, under its data hold (CAN-4494).
    ...CORE_PLAN_DETECTED_STORE_INSTRUCTION_DEFINITIONS,
    // Every tracked-plans write; the daemon is the file's only writer (CAN-9910).
    'core.plan.create': CORE_PLAN_INSTRUCTION_DEFINITIONS['core.plan.create'],
    'core.plan.update': CORE_PLAN_INSTRUCTION_DEFINITIONS['core.plan.update'],
    'core.plan.delete': CORE_PLAN_INSTRUCTION_DEFINITIONS['core.plan.delete'],
    'core.plan.import': CORE_PLAN_INSTRUCTION_DEFINITIONS['core.plan.import'],
    ...CORE_PLAN_STORE_INSTRUCTION_DEFINITIONS,
    // Comment saves, agent replies and Cloud comment pulls (CAN-9910).
    ...CORE_PLAN_COMMENT_INSTRUCTION_DEFINITIONS,
    // Shared-plan publication, unshare and debounced background sync (CAN-9910).
    ...CORE_PLAN_SHARE_INSTRUCTION_DEFINITIONS,
    // Eligible local memory snapshot restore writes (CAN-9910 M2a).
    'core.memory.snapshot.restore':
      CORE_MEMORY_MAINTENANCE_INSTRUCTION_DEFINITIONS[
        'core.memory.snapshot.restore'
      ],
    // External memory imports, which only the daemon runs (CAN-9905).
    'core.memory.import.external':
      CORE_MEMORY_MAINTENANCE_INSTRUCTION_DEFINITIONS[
        'core.memory.import.external'
      ],
    ...CORE_MEMORY_IMPORT_AUTOMATIC_INSTRUCTION_DEFINITIONS,
    // Main's own hook pauses, which the daemon grants this app's proven peer
    // only (CAN-8885); DAEMON_HOOK_PAUSE_PLATFORMS decides where they leave.
    'core.worktree.hooks.setPaused':
      CORE_GUARDED_SETTINGS_INSTRUCTION_DEFINITIONS[
        'core.worktree.hooks.setPaused'
      ],
    // Main's own branch renames, which the daemon grants this app's proven
    // peer only (CAN-3820); DAEMON_BRANCH_RENAME_PLATFORMS decides where they
    // leave.
    'core.worktree.branch.rename':
      CORE_SOURCE_COMPOSITION_INSTRUCTION_DEFINITIONS[
        'core.worktree.branch.rename'
      ],
    // Main's own setup cancels, which the daemon grants this app's proven
    // peer only (CAN-4737); DAEMON_SETUP_CANCEL_PLATFORMS decides where they
    // leave.
    ...CORE_WORKTREE_SETUP_INSTRUCTIONS,
    // Main's own hook settings saves, which the daemon grants this app's
    // proven peer only (CAN-4413); DAEMON_HOOK_SETTINGS_PLATFORMS decides
    // where they leave.
    'core.workspace.hooks.update':
      CORE_GUARDED_SETTINGS_INSTRUCTION_DEFINITIONS[
        'core.workspace.hooks.update'
      ],
    // The local window's own worktree update and move and retention saves,
    // which the daemon serves this app's proven peer only (CAN-9912);
    // DAEMON_WORKTREE_SETTINGS_PLATFORMS decides where they leave.
    'core.worktree.update':
      CORE_WORKSPACE_COMMAND_INSTRUCTION_DEFINITIONS['core.worktree.update'],
    'core.worktree.reorder':
      CORE_GUARDED_SETTINGS_INSTRUCTION_DEFINITIONS['core.worktree.reorder'],
    'core.worktree.pipelineResults.markSeen':
      CORE_GUARDED_SETTINGS_INSTRUCTION_DEFINITIONS[
        'core.worktree.pipelineResults.markSeen'
      ],
    'core.workspace.retention.update':
      CORE_GUARDED_SETTINGS_INSTRUCTION_DEFINITIONS[
        'core.workspace.retention.update'
      ],
    // Eligible local hook command runs and stops, proven peer only (CAN-3166).
    ...CORE_HOOK_RUN_INSTRUCTION_DEFINITIONS,
    // The local window's own W5 metadata saves, decided by the daemon's
    // hosted module (CAN-9912); DAEMON_WORKSPACE_METADATA_PLATFORMS decides
    // where they leave.
    'core.workspace.update':
      CORE_WORKSPACE_COMMAND_INSTRUCTION_DEFINITIONS['core.workspace.update'],
    'core.workspace.reorder':
      CORE_WORKSPACE_METADATA_INSTRUCTION_DEFINITIONS['core.workspace.reorder'],
    'core.workspace.planDetection.update':
      CORE_WORKSPACE_METADATA_INSTRUCTION_DEFINITIONS[
        'core.workspace.planDetection.update'
      ],
    'core.workspace.privateMemory.update':
      CORE_WORKSPACE_METADATA_INSTRUCTION_DEFINITIONS[
        'core.workspace.privateMemory.update'
      ],
    'core.workspace.repository.remove':
      CORE_WORKSPACE_METADATA_INSTRUCTION_DEFINITIONS[
        'core.workspace.repository.remove'
      ],
    // The local window's own conversion to single-repo, decided by the
    // daemon's W5 host for this app's proven peer (CAN-9912);
    // DAEMON_WORKSPACE_TYPE_CONVERT_PLATFORMS decides where it leaves.
    'core.workspace.type.convert':
      CORE_SOURCE_COMPOSITION_INSTRUCTION_DEFINITIONS[
        'core.workspace.type.convert'
      ],
    // And its renderer worktree builds (CAN-5089).
    'worker.codeGraph.build':
      WORKER_CODE_GRAPH_INSTRUCTION_DEFINITIONS['worker.codeGraph.build'],
    // Worktree cleanup ends the worktree's daemon builds (CAN-5089).
    'worker.codeGraph.builds.cancel':
      WORKER_CODE_GRAPH_INSTRUCTION_DEFINITIONS[
        'worker.codeGraph.builds.cancel'
      ],
    // Eligible local window workflows without model steps (CAN-5086).
    'worker.pipeline.execution.start':
      WORKER_PIPELINE_INSTRUCTION_DEFINITIONS[
        'worker.pipeline.execution.start'
      ],
    'worker.pipeline.execution.cancel':
      WORKER_PIPELINE_INSTRUCTION_DEFINITIONS[
        'worker.pipeline.execution.cancel'
      ],
    // Daemon-started run controls on all platforms (CAN-9910 S3).
    'worker.pipeline.execution.resume':
      WORKER_PIPELINE_INSTRUCTION_DEFINITIONS[
        'worker.pipeline.execution.resume'
      ],
    'worker.pipeline.execution.retry':
      WORKER_PIPELINE_INSTRUCTION_DEFINITIONS[
        'worker.pipeline.execution.retry'
      ],
    'worker.pipeline.matrixJob.retry':
      WORKER_PIPELINE_INSTRUCTION_DEFINITIONS[
        'worker.pipeline.matrixJob.retry'
      ],
    'worker.pipeline.matrixVariant.cancel':
      WORKER_PIPELINE_INSTRUCTION_DEFINITIONS[
        'worker.pipeline.matrixVariant.cancel'
      ],
    // The generation queue core-daemon serves (CAN-5628, CAN-9905).
    'worker.codeGraph.buildQueue.update':
      WORKER_CODE_GRAPH_INSTRUCTION_DEFINITIONS[
        'worker.codeGraph.buildQueue.update'
      ],
    // The generation queue core-daemon serves (CAN-5628, CAN-9905).
    'worker.codeGraph.build.cancel':
      WORKER_CODE_GRAPH_INSTRUCTION_DEFINITIONS[
        'worker.codeGraph.build.cancel'
      ],
    // Eligible local renderer script runs (CAN-5087).
    'worker.script.execute':
      WORKER_SCRIPT_INSTRUCTION_DEFINITIONS['worker.script.execute'],
    'worker.script.execution.cancel':
      WORKER_SCRIPT_INSTRUCTION_DEFINITIONS['worker.script.execution.cancel'],
    // A finished run's clear, keyed (CAN-7663).
    'worker.script.execution.clear':
      WORKER_SCRIPT_INSTRUCTION_DEFINITIONS['worker.script.execution.clear'],
    'worker.script.execution.stop':
      WORKER_SCRIPT_INSTRUCTION_DEFINITIONS['worker.script.execution.stop'],
    // Eligible local script definition writes (CAN-7973).
    'core.script.definition.upsert':
      CORE_SCRIPT_DEFINITION_INSTRUCTIONS['core.script.definition.upsert'],
    'core.script.definition.delete':
      CORE_SCRIPT_DEFINITION_INSTRUCTIONS['core.script.definition.delete'],
    // A window's pull request create and base update (CAN-9827), which the
    // daemon grants this app's proven peer only (CAN-9259);
    // DAEMON_PULL_REQUEST_WRITE_PLATFORMS decides where they leave. Merge is
    // not routed.
    'core.pullRequest.create':
      CORE_PULL_REQUEST_INSTRUCTION_DEFINITIONS['core.pullRequest.create'],
    'core.pullRequest.update':
      CORE_PULL_REQUEST_INSTRUCTION_DEFINITIONS['core.pullRequest.update'],
    // CAN-5092 S1a: typing only, as the operation record queries.
    ...OPERATION_INSTRUCTION_DEFINITIONS,
    // CAN-9910 S1: project discovery and share-link writes, on the daemon.
    ...PIPELINE_PROJECT_INSTRUCTION_DEFINITIONS,
    // CAN-5092 S1b: typing only, as the definition queries. No import: it is
    // not on the interface authority list.
    'core.pipeline.definition.upsert':
      PIPELINE_DEFINITION_INSTRUCTION_DEFINITIONS[
        'core.pipeline.definition.upsert'
      ],
    'core.pipeline.definition.delete':
      PIPELINE_DEFINITION_INSTRUCTION_DEFINITIONS[
        'core.pipeline.definition.delete'
      ],
    'core.pipeline.definition.duplicate':
      PIPELINE_DEFINITION_INSTRUCTION_DEFINITIONS[
        'core.pipeline.definition.duplicate'
      ],
    'core.pipeline.definition.setEnabled':
      PIPELINE_DEFINITION_INSTRUCTION_DEFINITIONS[
        'core.pipeline.definition.setEnabled'
      ],
    'core.pipeline.definition.remote.set':
      PIPELINE_DEFINITION_INSTRUCTION_DEFINITIONS[
        'core.pipeline.definition.remote.set'
      ],
    'core.pipeline.definition.remote.clear':
      PIPELINE_DEFINITION_INSTRUCTION_DEFINITIONS[
        'core.pipeline.definition.remote.clear'
      ],
    // S6 pipeline package dismissal writes (CAN-9910).
    ...PIPELINE_PACKAGE_INSTRUCTION_DEFINITIONS,
    // Pipeline model alias saves (CAN-9910).
    ...PIPELINE_PREFERENCE_INSTRUCTION_DEFINITIONS,
    // CAN-7991: typing only, as the document queries. The owner writes go
    // over the owner connection alone.
    'core.config.document.update':
      CORE_CONFIG_DOCUMENT_INSTRUCTION_DEFINITIONS[
        'core.config.document.update'
      ],
    // CAN-9910: summary regeneration and manual worktree summary refresh on core-daemon.
    ...CORE_SUMMARY_INSTRUCTION_DEFINITIONS,
    ...CORE_WORKTREE_SUMMARY_INSTRUCTION_DEFINITIONS,
  },
};
export const ELECTRON_DAEMON_BASE_STREAMS = {
  // File-tree watch route on macOS, Linux and Windows (CAN-3166, CAN-9905).
  'worker.filesystem.watch':
    WORKER_STREAM_DEFINITIONS['worker.filesystem.watch'],
  'core.runtime.events':
    CORE_TRANSPORT_STREAM_DEFINITIONS['core.runtime.events'],
  // W5e: served only by a W5 qualification daemon; production's manifest
  // lacks it, so the subscriber never attaches there.
  'core.events.subscribe':
    CORE_TRANSPORT_STREAM_DEFINITIONS['core.events.subscribe'],
  ...WORKER_TERMINAL_STREAM_DEFINITIONS,
  // Main's terminal status (CAN-8071); never on a renderer relay.
  ...WORKER_TERMINAL_EVENTS_STREAM_DEFINITIONS,
  ...WORKER_SCRIPT_STREAM_DEFINITIONS,
  // The daemon's feature flag events, which main mirrors and relays (CAN-9905).
  ...CORE_FEATURE_FLAG_STREAM_DEFINITIONS,
  ...CORE_FEATURE_FLAG_LABS_STREAM_DEFINITIONS,
  // Space notification policy + campaign config main mirrors (CAN-9905).
  ...CORE_NOTIFICATION_STREAM_DEFINITIONS,
  // CAN-9905: telemetry sync status + summaries sharing stream on main's proven peer.
  ...CORE_CONFIG_TELEMETRY_SYNC_STREAM_DEFINITIONS,
  // CAN-9911: the daemon's MCP proxy host requests to main's listener.
  ...CORE_CATALOG_MCP_PROXY_HOST_STREAM_DEFINITIONS,
  // The daemon's execution status for the resource monitor (CAN-5690);
  // a daemon without it refuses the stream and the monitor goes on alone.
  'core.execution.status.events':
    CORE_EXECUTION_STREAMS['core.execution.status.events'],
  // Workspace navigation context change events (CAN-9912).
  ...CORE_WORKSPACE_CONTEXT_STREAM_DEFINITIONS,
  ...CORE_ORG_PROJECT_CATALOG_STREAM_DEFINITIONS,
  // Shared-run comment events main relays to its windows (CAN-10301 A2).
  ...CORE_PUBLICATION_COMMENT_STREAM_DEFINITIONS,
  // Shared-plan update events main relays to its windows (CAN-9910).
  ...CORE_PLAN_SHARE_STREAM_DEFINITIONS,
  // Skill share nudge changes for main's mirror (CAN-9911).
  ...CORE_CATALOG_SKILL_SHARE_NUDGE_STREAM_DEFINITIONS,
  // Skill suggestion changes for main's mirror and windows (CAN-9911).
  ...CORE_CATALOG_SKILL_SUGGESTION_STREAM_DEFINITIONS,
  // CAN-9911: skill host responder callback stream.
  ...CORE_CATALOG_SKILL_HOST_STREAM_DEFINITIONS,
  // Eligible local window workflows without model steps (CAN-5086).
  'worker.pipeline.execution.events':
    WORKER_PIPELINE_STREAM_DEFINITIONS['worker.pipeline.execution.events'],
  // The merged generation queue (CAN-5628).
  'worker.codeGraph.buildQueue.events':
    WORKER_CODE_GRAPH_STREAM_DEFINITIONS['worker.codeGraph.buildQueue.events'],
  // Worktree build status in main's windows (CAN-9073).
  'worker.codeGraph.events':
    WORKER_CODE_GRAPH_STREAM_DEFINITIONS['worker.codeGraph.events'],
  // CAN-5092 S1a: typing only, as the operation record queries.
  ...OPERATION_STREAM_DEFINITIONS,
  // Marketplace operation-progress stream (CAN-3166 S8).
  ...CORE_CATALOG_PLUGIN_READ_STREAM_DEFINITIONS,
  // Routed add and refresh frames, keyed by the write's key (CAN-9911 S1b).
  ...CORE_CATALOG_PLUGIN_MARKETPLACE_PROGRESS_STREAM_DEFINITIONS,
  // MCP curated & removal change events for main window pushes (CAN-3166 S11b).
  ...CORE_CATALOG_MCP_CURATED_STREAM_DEFINITIONS,
  // Local Agent definitions change events on core-daemon (CAN-3166).
  ...ANTIGRAVITY_RUNTIME_STREAM_DEFINITIONS,
  ...CORE_AGENT_DEFINITIONS_STREAM_DEFINITIONS,
  // The local Ollama server's events (CAN-9909 P1).
  ...CORE_OLLAMA_STREAM_DEFINITIONS,
  // The AI Gateway model catalog's state changes (CAN-9909).
  ...CORE_MODEL_GATEWAY_CATALOG_STREAM_DEFINITIONS,
  // Native provider auth state (CAN-9909 A3).
  ...CORE_PROVIDER_AUTH_STREAM_DEFINITIONS,
  // Delegation activity and lifetime change streams (CAN-3166).
  ...CORE_MANAGED_DELEGATION_READ_STREAM_DEFINITIONS,
  // CAN-6995 S4: approval-pending events stream served by the daemon.
  ...CORE_APPROVAL_PENDING_STREAM_DEFINITIONS,
  // CAN-10120: a live-share viewer's scoped change notices.
  ...CORE_LIVE_SHARE_HOST_STREAM_DEFINITIONS,
  // CAN-10119: a live-share viewer's comment events.
  ...CORE_LIVE_SHARE_COMMENT_STREAM_DEFINITIONS,
  // Live started/output/complete events for daemon hook runs (CAN-3166).
  ...CORE_HOOK_RUN_STREAM_DEFINITIONS,
  // CAN-9910 advwatch S2: core-daemon watcher store live admission stream.
  ...CORE_WATCHER_STORE_STREAM_DEFINITIONS,
  // The cost index's revised scopes, for the cost panels (CAN-9905).
  ...COST_INDEX_STREAM_DEFINITIONS,
  // The Agent Ledger host channel (CAN-9905 LG-3a).
  ...LEDGER_HOST_STREAM_DEFINITIONS,
  // Reference repository status on core-daemon (CAN-9912).
  ...CORE_WORKSPACE_REFERENCE_REPO_STREAM_DEFINITIONS,
};

// Runtime read query definitions (Lane 1, CAN-9905).
// Workspace item/context, cost, observability, bot-registry, and delegation
// query definitions, composed through a named type so the client's definition
// type stays within what the compiler serializes (TS7056).
export const ELECTRON_DAEMON_RUNTIME_READS_QUERIES = {
  // Code-workspace attachment reads and workspace context snapshot (CAN-9912).
  'core.workspace.item.get':
    CORE_WORKSPACE_ITEM_QUERIES['core.workspace.item.get'],
  'core.workspace.item.list':
    CORE_WORKSPACE_ITEM_QUERIES['core.workspace.item.list'],
  ...CORE_WORKSPACE_CONTEXT_QUERY_DEFINITIONS,
  ...CORE_ORG_PROJECT_CATALOG_QUERY_DEFINITIONS,
  ...CORE_ORG_PROJECT_FOLDER_INSPECTION_QUERY_DEFINITIONS,
  ...CORE_ORG_PROJECT_LINKS_QUERY_DEFINITIONS,
  // The Slack interest profile sync, tab and relevance snapshot (CAN-9910).
  ...CORE_SLACK_INTEREST_TERMS_QUERY_DEFINITIONS,
  // The Slack interest block list, the daemon its one writer (CAN-9910).
  ...CORE_SLACK_INTEREST_BLOCK_LIST_QUERY_DEFINITIONS,
  ...CORE_APP_ADVISOR_WORKSPACE_QUERY_DEFINITIONS,
  // The deep-link landing's share read (CAN-9913 L7).
  ...CORE_SHARE_RESOLVE_QUERY_DEFINITIONS,
  // The external project import's provider presence probe (CAN-9912 L6).
  ...CORE_WORKSPACE_EXTERNAL_PROVIDER_PRESENCE_QUERY_DEFINITIONS,
  // The Create shared project preview, main's peer session only (CAN-9912 L6).
  'core.workspace.sharedMultiRepo.prepare':
    CORE_SHARED_MULTI_REPO_QUERIES['core.workspace.sharedMultiRepo.prepare'],
  // The GitHub repository listing, main's peer session only (CAN-9912 L6).
  ...CORE_INTEGRATION_GITHUB_REPOSITORIES_QUERY_DEFINITIONS,
  // Linear issue search, main's leased session (CAN-9905).
  ...CORE_INTEGRATION_LINEAR_ISSUES_QUERY_DEFINITIONS,
  // Whether the daemon holds the Linear key, without it (CAN-10593).
  ...CORE_INTEGRATION_LINEAR_CREDENTIAL_PRESENCE_QUERY_DEFINITIONS,
  // q-10: the Linear key for main's pipeline bindings, main's peer only
  // (CAN-10593); refused until a family is owned.
  ...CORE_VAULT_EXECUTION_SECRET_QUERY_DEFINITIONS,
  // The bundled GitHub CLI status, main's peer session only (CAN-9912 L6).
  'core.integration.githubCli.status.read':
    CORE_INTEGRATION_QUERIES['core.integration.githubCli.status.read'],
  // The daemon's feature flag snapshot, which main mirrors and relays (CAN-9905).
  ...CORE_FEATURE_FLAG_QUERY_DEFINITIONS,
  ...CORE_FEATURE_FLAG_LABS_QUERY_DEFINITIONS,
  // Space notification policy + campaign config main mirrors (CAN-9905).
  ...CORE_NOTIFICATION_QUERY_DEFINITIONS,
  // Turn feedback list routed to core-daemon (CAN-9905 / CAN-4171).
  ...CORE_FEEDBACK_QUERY_DEFINITIONS,
  // Eligible local cost scope, chat (CAN-9231) and workflow run (CAN-9910)
  // reads.
  'core.cost.scope.get': CORE_QUERY_DEFINITIONS['core.cost.scope.get'],
  'core.cost.chat.get': CORE_QUERY_DEFINITIONS['core.cost.chat.get'],
  'core.cost.pipelineRun.get':
    CORE_QUERY_DEFINITIONS['core.cost.pipelineRun.get'],
  // The cost index's retained totals and bytes (CAN-9905).
  ...COST_INDEX_QUERY_DEFINITIONS,
  // The Agent Ledger store probe and journal reads on core-daemon (CAN-9905 LG-2a).
  ...LEDGER_STORE_QUERY_DEFINITIONS,
  // The Agent Ledger's reads on core-daemon (CAN-9905 LG-3a).
  ...LEDGER_QUERY_DEFINITIONS,
  // The Agent Ledger lifecycle's workspace capture (CAN-9905 LG-3b1).
  ...LEDGER_LIFECYCLE_QUERY_DEFINITIONS,
  // Main's Ledger bookkeeping reads and the Feed (CAN-9905 LG-3b2, LG-4).
  ...LEDGER_BOOKKEEPING_QUERY_DEFINITIONS,
  ...LEDGER_FEED_QUERY_DEFINITIONS,
  // Eligible local observability audit list, usage and tab summary reads
  // (CAN-9905).
  'core.observability.audit.list':
    CORE_QUERY_DEFINITIONS['core.observability.audit.list'],
  'core.observability.audit.transcript.get':
    CORE_QUERY_DEFINITIONS['core.observability.audit.transcript.get'],
  'core.observability.usage.query':
    CORE_QUERY_DEFINITIONS['core.observability.usage.query'],
  'core.observability.summary.get':
    CORE_QUERY_DEFINITIONS['core.observability.summary.get'],
  // CAN-9905: effective usage-data policy read on main's peer config session.
  'core.config.usageDataPolicy.get':
    CORE_QUERY_DEFINITIONS['core.config.usageDataPolicy.get'],
  // CAN-9913: Personal AI gateway per-computer opt-outs on main's proven peer.
  ...CORE_CONFIG_MODEL_GATEWAY_DEVICE_USE_QUERY_DEFINITIONS,
  // Bot registry and monitor reads served by core-daemon (CAN-9910).
  'core.bots.list': BOT_QUERY_DEFINITIONS['core.bots.list'],
  'core.bots.get': BOT_QUERY_DEFINITIONS['core.bots.get'],
  'core.bots.monitors.list': BOT_QUERY_DEFINITIONS['core.bots.monitors.list'],
  'core.bots.archive.progress':
    BOT_QUERY_DEFINITIONS['core.bots.archive.progress'],
  // Delegation reads over the daemon's data root (CAN-3166, CAN-9911).
  ...CORE_MANAGED_DELEGATION_READ_QUERY_DEFINITIONS,
  ...CORE_MANAGED_DELEGATION_QUERY_DEFINITIONS,
  // CAN-9905: terminal settings get, served by the daemon where it owns
  // preferences.
  'core.terminal.settings.get':
    CORE_TERMINAL_SETTINGS_QUERIES['core.terminal.settings.get'],
  // The PR watcher refresh ledger read, core-daemon's alone (CAN-9912 L6).
  ...CORE_PULL_REQUEST_WATCH_LEDGER_QUERY_DEFINITIONS,
  // The legacy PR split map read; main stays its writer (CAN-9912 L6 row 21).
  ...CORE_PULL_REQUEST_SPLIT_MAP_QUERY_DEFINITIONS,
  // The external project imports ledger read, core-daemon's alone (CAN-9912 L6).
  ...CORE_WORKSPACE_EXTERNAL_PROJECT_LEDGER_QUERY_DEFINITIONS,
};

// Chat definitions (Lane 2, CAN-9908).
/**
 * CAN-9913 7.3a/7.3b: typing only; transcript, content, receipt and directory
 * reads go to the daemon only under the daemon agent host route, which
 * production never selects. Composed through a named type so the client's
 * definition type stays within what the compiler serializes (TS7056).
 */
export const ELECTRON_DAEMON_CHAT_READ_QUERIES = {
  'core.chat.transcript.search':
    CORE_QUERY_DEFINITIONS['core.chat.transcript.search'],
  'core.chat.transcript.page':
    CORE_QUERY_DEFINITIONS['core.chat.transcript.page'],
  'core.chat.transcript.blocks.page':
    CORE_QUERY_DEFINITIONS['core.chat.transcript.blocks.page'],
  'core.chat.content.read': CORE_QUERY_DEFINITIONS['core.chat.content.read'],
  'core.chat.toolOutput.read':
    CORE_QUERY_DEFINITIONS['core.chat.toolOutput.read'],
  'core.chat.visual.read': CORE_QUERY_DEFINITIONS['core.chat.visual.read'],
  'core.chat.directory.list':
    CORE_QUERY_DEFINITIONS['core.chat.directory.list'],
  'core.chat.send.receipt': CORE_QUERY_DEFINITIONS['core.chat.send.receipt'],
  // CAN-9199: a paired phone's attachment bytes, screened by main after.
  'core.chat.attachmentPreview.bytes':
    CORE_QUERY_DEFINITIONS['core.chat.attachmentPreview.bytes'],
  // CAN-9199 S39: chat:read-archive on the daemon agent host route.
  'core.chat.history.list': CORE_QUERY_DEFINITIONS['core.chat.history.list'],
  'core.chat.locate': CORE_QUERY_DEFINITIONS['core.chat.locate'],
  'core.chat.archives.list': CORE_QUERY_DEFINITIONS['core.chat.archives.list'],
  'core.chat.archive.get': CORE_QUERY_DEFINITIONS['core.chat.archive.get'],
  // CAN-9199 B2-A: the daemon chat host's queue snapshot read.
  'core.chat.queue.snapshot.get':
    CORE_QUERY_DEFINITIONS['core.chat.queue.snapshot.get'],
  // CAN-9199 L2 T1: the chat transfer list, Cloud only.
  'core.chat.transfer.list': CORE_QUERY_DEFINITIONS['core.chat.transfer.list'],
  // CAN-9199 B2-B: live session reads and transient retries, under the same
  // daemon agent host route.
  ...CORE_CHAT_SESSION_QUERY_DEFINITIONS,
  ...CORE_CHAT_RETRY_QUERY_DEFINITIONS,
};
/**
 * CAN-9199 S29a/S31a/S32a: typing only; chat queue cancel and update, a
 * terminal prompt commit, and an idle or archived chat's turn cancel go to the
 * daemon only under the daemon agent host route, which production does not
 * select yet. Composed through a named type so the client's definition type
 * stays within what the compiler serializes (TS7056).
 */
export const ELECTRON_DAEMON_CHAT_INSTRUCTIONS = {
  // CAN-9908 / CAN-9199 L2 T1: the chat transfer delete, Cloud only.
  'core.chat.transfer.delete':
    CORE_CHAT_TRANSFER_INSTRUCTION_DEFINITIONS['core.chat.transfer.delete'],
  'core.chat.queue.entry.cancel':
    CORE_INSTRUCTION_DEFINITIONS['core.chat.queue.entry.cancel'],
  'core.chat.queue.entry.update':
    CORE_INSTRUCTION_DEFINITIONS['core.chat.queue.entry.update'],
  'core.chat.message.send':
    CORE_INSTRUCTION_DEFINITIONS['core.chat.message.send'],
  // CAN-9909 8-C S31b: a daemon-admitted send's launch, same route; the
  // desktop in-process dispatcher registers no copy (Ruling 09:58).
  'core.chat.turn.launch':
    CORE_CHAT_TURN_LAUNCH_INSTRUCTION_DEFINITIONS['core.chat.turn.launch'],
  'core.chat.turn.cancel':
    CORE_CHAT_MESSAGE_INSTRUCTION_DEFINITIONS['core.chat.turn.cancel'],
  // CAN-9199 B2-A: the daemon chat host's live-turn operations, under the
  // same daemon agent host route.
  'core.chat.queue.entry.force':
    CORE_INSTRUCTION_DEFINITIONS['core.chat.queue.entry.force'],
  'core.chat.inputDelivery.action':
    CORE_CHAT_INPUT_DELIVERY_INSTRUCTION_DEFINITIONS[
      'core.chat.inputDelivery.action'
    ],
  'core.chat.question.respond':
    CORE_CHAT_QUESTION_INSTRUCTION_DEFINITIONS['core.chat.question.respond'],
  'core.chat.turn.resume':
    CORE_CHAT_TURN_RESUME_INSTRUCTION_DEFINITIONS['core.chat.turn.resume'],
  // CAN-9199 B2-B: live session controls and transient retry cancel, under
  // the same daemon agent host route.
  ...CORE_CHAT_SESSION_INSTRUCTION_DEFINITIONS,
  ...CORE_CHAT_RETRY_INSTRUCTION_DEFINITIONS,
};
/**
 * CAN-9199 S26: typing only; chat events open on the daemon only under the
 * daemon agent host route, which production never selects.
 */
export const ELECTRON_DAEMON_CHAT_EVENTS_STREAMS = {
  'core.chat.events': CORE_STREAM_DEFINITIONS['core.chat.events'],
};
/**
 * CAN-9199 S28: chat create and update go to the daemon only under the
 * daemon agent host route, which production does not select yet, and only
 * for the commands the daemon serves whole (daemon-chat-lifecycle-route.ts).
 * Composed through a named type so the client's definition type stays
 * within what the compiler serializes (TS7056).
 */
export const ELECTRON_DAEMON_CHAT_LIFECYCLE_INSTRUCTIONS = {
  ...CORE_CHAT_VISUAL_STAGE_INSTRUCTION_DEFINITIONS,
  'core.chat.archive': CORE_INSTRUCTION_DEFINITIONS['core.chat.archive'],
  'core.chat.fork': CORE_INSTRUCTION_DEFINITIONS['core.chat.fork'],
  'core.chat.create': CORE_INSTRUCTION_DEFINITIONS['core.chat.create'],
  'core.chat.update': CORE_INSTRUCTION_DEFINITIONS['core.chat.update'],
  // CAN-9199 B3-E: chat:reset-to-point (daemon-chat-lifecycle-instructions-route.ts).
  'core.chat.resetToPoint':
    CORE_INSTRUCTION_DEFINITIONS['core.chat.resetToPoint'],
  // CAN-9199 L2-2: bots:decision-override (daemon-chat-bot-decision-route.ts).
  'core.chat.botDecision.override':
    CORE_INSTRUCTION_DEFINITIONS['core.chat.botDecision.override'],
};
/**
 * CAN-9199 S27a: the chat scope flush and deletion fence ChatStateService
 * routes to the daemon only under the daemon agent host route, which
 * production does not select yet. Composed through a named type so the
 * client's definition type stays within what the compiler serializes (TS7056).
 */
export const ELECTRON_DAEMON_CHAT_SCOPE_INSTRUCTIONS = {
  'core.chat.scope.flush':
    CORE_CHAT_SCOPE_INSTRUCTION_DEFINITIONS['core.chat.scope.flush'],
  'core.chat.scope.deletion.begin':
    CORE_CHAT_SCOPE_INSTRUCTION_DEFINITIONS['core.chat.scope.deletion.begin'],
  'core.chat.scope.deletion.complete':
    CORE_CHAT_SCOPE_INSTRUCTION_DEFINITIONS[
      'core.chat.scope.deletion.complete'
    ],
  'core.chat.scope.deletion.abort':
    CORE_CHAT_SCOPE_INSTRUCTION_DEFINITIONS['core.chat.scope.deletion.abort'],
  // CAN-9908: an external project import's prepared tabs, when main does not
  // compose its own chat state service.
  'core.chat.scope.importTabs':
    CORE_CHAT_SCOPE_INSTRUCTION_DEFINITIONS['core.chat.scope.importTabs'],
  // CAN-9908: temporary workspace split and undo when main does not compose
  // its own chat state service.
  'core.chat.scope.split':
    CORE_CHAT_SCOPE_INSTRUCTION_DEFINITIONS['core.chat.scope.split'],
  'core.chat.scope.split.undo':
    CORE_CHAT_SCOPE_INSTRUCTION_DEFINITIONS['core.chat.scope.split.undo'],
  'core.chat.scope.capture':
    CORE_CHAT_SCOPE_INSTRUCTION_DEFINITIONS['core.chat.scope.capture'],
};

// Delegation control instruction definitions (Lane 3, CAN-9909).
/**
 * Managed delegation control and the worker-plane native subagent interrupt
 * on core-daemon (CAN-9909). Composed through named types so the client's
 * definition type stays within what the compiler serializes (TS7056).
 */
export const ELECTRON_DAEMON_DELEGATION_CONTROL_INSTRUCTIONS = {
  ...CORE_MANAGED_DELEGATION_INSTRUCTION_DEFINITIONS,
  ...CORE_MANAGED_DELEGATION_CONTROL_EXTENSION_INSTRUCTION_DEFINITIONS,
  ...WORKER_AGENT_SUBAGENT_CONTROL_INSTRUCTION_DEFINITIONS,
  // Electron main's Codex reconstruction seed publishes (CAN-9909 P4a).
  ...CORE_AGENT_CODEX_RECONSTRUCTION_SEED_INSTRUCTION_DEFINITIONS,
  // Electron main's Claude worker runtime folders (CAN-9909 W-a1').
  ...CORE_AGENT_CLAUDE_WORKER_RUNTIME_INSTRUCTION_DEFINITIONS,
  // Electron main's delegated command output spools (CAN-9909).
  ...CORE_AGENT_COMMAND_SPOOL_INSTRUCTION_DEFINITIONS,
};

// Memory definitions (Lane 4, CAN-9910).
/**
 * Memory agent tools and scope watch events on core-daemon (CAN-9910 M1b).
 * Composed through named types so the client's definition type stays within
 * what the compiler serializes (TS7056).
 */
export const ELECTRON_DAEMON_MEMORY_TOOLS_DEFINITIONS = {
  queries: {
    ...CORE_MEMORY_SYNC_QUERY_DEFINITIONS,
    'core.memory.chats.search':
      CORE_MEMORY_QUERY_DEFINITIONS['core.memory.chats.search'],
    'core.memory.chats.excerpt':
      CORE_MEMORY_QUERY_DEFINITIONS['core.memory.chats.excerpt'],
    'core.memory.search': CORE_MEMORY_QUERY_DEFINITIONS['core.memory.search'],
    'core.memory.entry.get':
      CORE_MEMORY_QUERY_DEFINITIONS['core.memory.entry.get'],
    'core.memory.scopes.list':
      CORE_MEMORY_QUERY_DEFINITIONS['core.memory.scopes.list'],
  },
  instructions: {
    ...CORE_MEMORY_SYNC_INSTRUCTION_DEFINITIONS,
    'core.memory.entry.append':
      CORE_MEMORY_INSTRUCTION_DEFINITIONS['core.memory.entry.append'],
  },
  streams: {
    ...CORE_MEMORY_SYNC_STREAM_DEFINITIONS,
    ...CORE_MEMORY_STREAM_DEFINITIONS,
  },
};
/**
 * Memory consolidation run and rebuild on core-daemon (CAN-9910 M2b).
 * Composed through named types so the client's definition type stays within
 * what the compiler serializes (TS7056).
 */
export const ELECTRON_DAEMON_MEMORY_CONSOLIDATION_RUN_INSTRUCTIONS = {
  'core.memory.consolidation.run':
    CORE_MEMORY_MAINTENANCE_INSTRUCTION_DEFINITIONS[
      'core.memory.consolidation.run'
    ],
  'core.memory.consolidation.rebuild':
    CORE_MEMORY_MAINTENANCE_INSTRUCTION_DEFINITIONS[
      'core.memory.consolidation.rebuild'
    ],
};

// Catalog, MCP, plugin and agent definitions (Lane 5, CAN-9911).
// Catalog source, shared/read plugin, MCP harness/curated/removal/recommended,
// and agent-definitions query definitions composed through a named type so the
// base object's inferred type stays within what the compiler serializes (TS7056).
export const ELECTRON_DAEMON_CATALOG_AND_AGENT_QUERIES = {
  // Org shared connections reads, relayed by the daemon (CAN-9911).
  ...CORE_INTEGRATION_SHARED_CONNECTION_QUERY_DEFINITIONS,
  // A shared chat's comments and seen marker (CAN-10301 A2).
  ...CORE_PUBLICATION_COMMENT_QUERY_DEFINITIONS,
  // The plugin cache's source list for main's own callers (CAN-9057).
  ...WORKER_MARKETPLACE_SCAN_QUERY_DEFINITIONS,
  // The daemon's MCP proxy state, main's pinned peer only (CAN-9911).
  ...CORE_CATALOG_MCP_PROXY_QUERY_DEFINITIONS,
  ...CORE_CATALOG_SOURCE_QUERY_DEFINITIONS,
  ...CORE_CATALOG_SKILL_QUERY_DEFINITIONS,
  // The publisher catalog and dependency readiness, peer only (CAN-9911).
  ...CORE_CATALOG_SKILL_PEER_QUERY_DEFINITIONS,
  // The catalog snapshot and selections, for every caller (CAN-9911 T05).
  'core.catalog.snapshot.get':
    CORE_CATALOG_QUERY_DEFINITIONS['core.catalog.snapshot.get'],
  'core.catalog.selection.get':
    CORE_CATALOG_QUERY_DEFINITIONS['core.catalog.selection.get'],
  // Shared-plugin cloud CRUD reads (CAN-9911).
  ...CORE_CATALOG_PLUGIN_SHARED_QUERY_DEFINITIONS,
  ...CORE_PIPELINE_SHARED_QUERY_DEFINITIONS,
  ...CORE_AUTOMATION_SHARED_QUERY_DEFINITIONS,
  // Plugin and marketplace reads for main's own callers (CAN-3166 S8).
  ...CORE_CATALOG_PLUGIN_READ_QUERY_DEFINITIONS,
  // MCP harness install records and the provider connector read (CAN-3166 S14).
  ...CORE_CATALOG_MCP_HARNESS_INSTALL_QUERY_DEFINITIONS,
  // Curated Cowork blueprint catalog (CAN-9199 S38).
  ...CORE_CATALOG_BLUEPRINT_QUERY_DEFINITIONS,
  // Desktop invocable inventory cache reads and selection resolution (CAN-9911).
  ...CORE_CATALOG_INVOCABLE_INVENTORY_QUERY_DEFINITIONS,
  // Sole-owner capability & pipeline package analysis registry reads (CAN-9911).
  ...CORE_CATALOG_PACKAGE_ANALYSIS_QUERY_DEFINITIONS,
  // Claude Mod admission reads on core-daemon (CAN-9911).
  ...CORE_CATALOG_CLAUDE_MODS_QUERY_DEFINITIONS,
  // The local Collection store's reads for main's own callers (CAN-9911 T02).
  ...CORE_CATALOG_COLLECTION_STORE_QUERY_DEFINITIONS,
  // Hosted Collection share reads under the daemon's cloud account (CAN-9911 T04).
  ...CORE_CATALOG_COLLECTION_SHARED_QUERY_DEFINITIONS,
  // Hosted shared-skill reads under the daemon's cloud account (CAN-9911 S2).
  ...CORE_CATALOG_SKILL_SHARED_QUERY_DEFINITIONS,
  // Skill share nudges on the daemon, their single writer (CAN-9911).
  ...CORE_CATALOG_SKILL_SHARE_NUDGE_QUERY_DEFINITIONS,
  // Skill suggestions on the daemon, their single writer (CAN-9911).
  ...CORE_CATALOG_SKILL_SUGGESTION_QUERY_DEFINITIONS,
  // Collection entry management read on core-daemon (CAN-9911 S-E1).
  ...CORE_CATALOG_COLLECTION_QUERY_DEFINITIONS,
  ...CORE_AUTOMATION_STORE_QUERY_DEFINITIONS,
  // CAN-9910 W611: the Automations page on core-daemon.
  ...CORE_AUTOMATION_MANAGE_QUERY_DEFINITIONS,
  ...CORE_AUTOMATION_RUN_QUERY_DEFINITIONS,
  // CAN-9910 advwatch S2/S3: core-daemon watcher store and control ports.
  ...CORE_WATCHER_STORE_QUERY_DEFINITIONS,
  ...CORE_INITIATED_WORK_WATCHER_QUERY_DEFINITIONS,
  // Curated catalog and both removal reads (forced removal: instructions).
  ...CORE_CATALOG_MCP_CURATED_QUERY_DEFINITIONS,
  ...CORE_CATALOG_MCP_REMOVAL_QUERY_DEFINITIONS,
  'core.catalog.recommendedConnectors.list':
    CORE_CATALOG_RECOMMENDED_CONNECTORS_QUERY_DEFINITIONS[
      'core.catalog.recommendedConnectors.list'
    ],
  // The organization capability setup reads the daemon relays (CAN-9911).
  ...CORE_CATALOG_CAPABILITY_SETUP_QUERY_DEFINITIONS,
  'core.catalog.recommendedConnectors.candidates':
    CORE_CATALOG_RECOMMENDED_CONNECTORS_QUERY_DEFINITIONS[
      'core.catalog.recommendedConnectors.candidates'
    ],
  'core.catalog.recommendedConnectors.organization.list':
    CORE_CATALOG_RECOMMENDED_CONNECTORS_QUERY_DEFINITIONS[
      'core.catalog.recommendedConnectors.organization.list'
    ],
  // Local Agent definitions on core-daemon (CAN-3166).
  ...ANTIGRAVITY_RUNTIME_QUERY_DEFINITIONS,
  ...CORE_AGENT_DEFINITIONS_QUERY_DEFINITIONS,
  // The local Ollama server's state and connection probe (CAN-9909 P1).
  ...CORE_OLLAMA_QUERY_DEFINITIONS,
  // Native provider auth state (CAN-9909 A3).
  ...CORE_PROVIDER_AUTH_QUERY_DEFINITIONS,
  // The Cursor connection's core-owned status (CAN-9909).
  ...CORE_CURSOR_CONNECTION_QUERY_DEFINITIONS,
  // CAN-9911 S12: daemon-served MCP account read queries (get, list, tools.listUpstream).
  ...CORE_CATALOG_MCP_ACCOUNT_QUERY_DEFINITIONS,
  // The managed OpenCode connection's status (CAN-9909).
  ...CORE_OPENCODE_QUERY_DEFINITIONS,
  // Speech recognition and voice synthesis model status reads (CAN-9909).
  ...DICTATION_QUERY_DEFINITIONS,
  'core.voice.model.status.get':
    VOICE_QUERY_DEFINITIONS['core.voice.model.status.get'],
  // The paid cloud voice's availability on the daemon's Cloud account (CAN-9909).
  'core.voice.speech.availability.get':
    VOICE_QUERY_DEFINITIONS['core.voice.speech.availability.get'],
  // The AI Gateway model catalog state (CAN-9909).
  ...CORE_MODEL_GATEWAY_CATALOG_QUERY_DEFINITIONS,
  // Settings' provider carry-over summary, on main's config session (CAN-9909).
  ...CORE_CONFIG_PROVIDER_CARRYOVER_QUERY_DEFINITIONS,
  // CAN-9905: telemetry sync status and PR reconcile reads on main's proven peer.
  ...CORE_CONFIG_TELEMETRY_SYNC_QUERY_DEFINITIONS,
};
// Catalog/MCP/PR/bot/workspace-item instruction definitions composed through a
// named type so the base object's inferred type stays serializable (TS7056).
export const ELECTRON_DAEMON_CATALOG_AND_PR_INSTRUCTIONS = {
  // A catalog selection change, for every caller (CAN-9911 T05).
  'core.catalog.selection.update':
    CORE_CATALOG_INSTRUCTION_DEFINITIONS['core.catalog.selection.update'],
  // Org shared connections admin writes, relayed by the daemon (CAN-9911).
  ...CORE_INTEGRATION_ORGANIZATION_CONNECTION_INSTRUCTION_DEFINITIONS,
  // Shared-run comment writes, sent by the daemon (CAN-10301).
  ...CORE_PUBLICATION_COMMENT_THREAD_INSTRUCTION_DEFINITIONS,
  // The comments registry's markSeen, watch, unwatch and poll (CAN-10301 A2).
  ...CORE_PUBLICATION_COMMENT_INSTRUCTION_DEFINITIONS,
  ...CORE_PUBLICATION_COMMENT_WATCH_INSTRUCTION_DEFINITIONS,
  // The daemon's MCP proxy port change and main's listener replies (CAN-9911).
  ...CORE_CATALOG_MCP_PROXY_INSTRUCTION_DEFINITIONS,
  ...CORE_CATALOG_MCP_PROXY_HOST_INSTRUCTION_DEFINITIONS,
  // A plugin's publish without a package, for every caller (CAN-9911 S-E3a).
  'core.catalog.entry.publish':
    CORE_CATALOG_PUBLISH_INSTRUCTION_DEFINITIONS['core.catalog.entry.publish'],
  // Shared-plugin cloud CRUD writes (CAN-9911).
  ...CORE_CATALOG_PLUGIN_SHARED_INSTRUCTION_DEFINITIONS,
  ...CORE_PIPELINE_SHARED_INSTRUCTION_DEFINITIONS,
  ...CORE_AUTOMATION_SHARED_INSTRUCTION_DEFINITIONS,
  // Plugin catalog and cache index publication, daemon-owned (CAN-9911 T03).
  ...WORKER_CATALOG_CACHE_INSTRUCTION_DEFINITIONS,
  // CAN-9905: terminal settings update, served by the daemon where it owns
  // preferences.
  'core.terminal.settings.update':
    CORE_TERMINAL_SETTINGS_INSTRUCTIONS['core.terminal.settings.update'],
  // The PR watcher refresh ledger writes, core-daemon's alone (CAN-9912 L6).
  ...CORE_PULL_REQUEST_WATCH_LEDGER_INSTRUCTION_DEFINITIONS,
  // The external project imports ledger writes, core-daemon's alone (CAN-9912 L6).
  ...CORE_WORKSPACE_EXTERNAL_PROJECT_LEDGER_INSTRUCTION_DEFINITIONS,
  // CAN-9905: targeting publish, context refresh and retry for the daemon's
  // feature flag evaluator (main's proven peer).
  ...CORE_FEATURE_FLAG_INSTRUCTION_DEFINITIONS,
  ...CORE_FEATURE_FLAG_LABS_INSTRUCTION_DEFINITIONS,
  // Space notification policy + campaign config main mirrors (CAN-9905).
  ...CORE_NOTIFICATION_INSTRUCTION_DEFINITIONS,
  // Turn ratings, detail, clear and org-memory feedback on core-daemon (CAN-9905 / CAN-4171).
  ...CORE_FEEDBACK_INSTRUCTION_DEFINITIONS,
  // S4 pipeline execution light write (setHidden) over the shared data root (CAN-3166).
  ...CORE_PIPELINE_EXECUTION_INSTRUCTION_DEFINITIONS,
  // MCP harness install record commits and removal (CAN-3166 S14).
  ...CORE_CATALOG_MCP_HARNESS_INSTALL_INSTRUCTION_DEFINITIONS,
  // CAN-9911 S12: MCP account writes (remove, disconnect, tools.set) served on
  // the daemon under core.catalog.mcpAccount.write.
  ...CORE_CATALOG_MCP_ACCOUNT_INSTRUCTION_DEFINITIONS,
  // Curated Cowork blueprint catalog refresh (CAN-9199 S38).
  ...CORE_CATALOG_BLUEPRINT_INSTRUCTION_DEFINITIONS,
  // Desktop invocable inventory cache refresh (CAN-9911).
  ...CORE_CATALOG_INVOCABLE_INVENTORY_INSTRUCTION_DEFINITIONS,
  // Sole-owner capability & pipeline package analysis registry writes (CAN-9911).
  ...CORE_CATALOG_PACKAGE_ANALYSIS_INSTRUCTION_DEFINITIONS,
  // Claude Mod admission updates on core-daemon (CAN-9911).
  ...CORE_CATALOG_CLAUDE_MODS_INSTRUCTION_DEFINITIONS,
  // The local Collection store's writes; the daemon is its one writer (CAN-9911 T02).
  ...CORE_CATALOG_COLLECTION_STORE_INSTRUCTION_DEFINITIONS,
  // Hosted Collection share writes and their share links (CAN-9911 T04).
  ...CORE_CATALOG_COLLECTION_SHARED_INSTRUCTION_DEFINITIONS,
  ...CORE_CATALOG_SKILL_SHARED_INSTRUCTION_DEFINITIONS,
  // Skill share nudges on the daemon, their single writer (CAN-9911).
  ...CORE_CATALOG_SKILL_SHARE_NUDGE_INSTRUCTION_DEFINITIONS,
  // Skill suggestions on the daemon, their single writer (CAN-9911).
  ...CORE_CATALOG_SKILL_SUGGESTION_INSTRUCTION_DEFINITIONS,
  // The sole `<data>/chat-plugins` writer on core-daemon (CAN-9911).
  ...CORE_CATALOG_CHAT_PLUGIN_DEFINITIONS,
  // CAN-9911: sole `<data>/skills` writer instructions and host responder replies.
  ...CORE_CATALOG_SKILL_INSTRUCTION_DEFINITIONS,
  ...CORE_CATALOG_SKILL_STORE_WRITE_DEFINITIONS,
  ...CORE_CATALOG_SKILL_HOST_INSTRUCTION_DEFINITIONS,
  // Collection entry delete (S-E1) and upsert (S-E2) on core-daemon (CAN-9911).
  'core.catalog.entry.delete':
    CORE_CATALOG_COLLECTION_INSTRUCTION_DEFINITIONS[
      'core.catalog.entry.delete'
    ],
  'core.catalog.entry.upsert':
    CORE_CATALOG_COLLECTION_INSTRUCTION_DEFINITIONS[
      'core.catalog.entry.upsert'
    ],
  // The local Collection duplicate on core-daemon (CAN-9911 L5).
  ...CORE_CATALOG_COLLECTION_DUPLICATE_INSTRUCTION_DEFINITIONS,
  // Catalog source upsert, delete and refresh on core-daemon (CAN-9911 L5).
  'core.catalog.source.upsert':
    CORE_CATALOG_SOURCE_INSTRUCTION_DEFINITIONS['core.catalog.source.upsert'],
  'core.catalog.source.delete':
    CORE_CATALOG_SOURCE_INSTRUCTION_DEFINITIONS['core.catalog.source.delete'],
  'core.catalog.source.refresh':
    CORE_CATALOG_SOURCE_INSTRUCTION_DEFINITIONS['core.catalog.source.refresh'],
  ...CORE_AUTOMATION_STORE_INSTRUCTION_DEFINITIONS,
  // CAN-9910 W611: the Automations page on core-daemon.
  ...CORE_AUTOMATION_MANAGE_INSTRUCTION_DEFINITIONS,
  // CAN-9910 advwatch S2/S3: core-daemon watcher store and control ports.
  ...CORE_WATCHER_STORE_INSTRUCTION_DEFINITIONS,
  ...CORE_INITIATED_WORK_WATCHER_INSTRUCTION_DEFINITIONS,
  ...CORE_WATCHER_CONTROL_INSTRUCTION_DEFINITIONS,
  // Model harness assignment changes and main's catalog facts (CAN-9905).
  ...CORE_MODEL_HARNESS_ASSIGNMENTS_INSTRUCTION_DEFINITIONS,
  // MCP curated refresh and recommended connectors (CAN-3166 S11b).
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
  // The organization-admin capability setup writes, relayed (CAN-9911).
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
  // CAN-9912: close and reopen route to the daemon; merge stays in-process
  // (projection coupling); labels.replace and reviewers.request stay in-process
  // (write-grant pending). All four definition objects are typed here for the
  // daemon client so future routing changes need only the route adapter.
  ...CORE_PULL_REQUEST_MERGE_INSTRUCTION_DEFINITIONS,
  ...CORE_PULL_REQUEST_LIFECYCLE_INSTRUCTION_DEFINITIONS,
  ...CORE_PULL_REQUEST_METADATA_INSTRUCTION_DEFINITIONS,
  // Local Agent definitions mutations on core-daemon (CAN-3166).
  ...ANTIGRAVITY_RUNTIME_INSTRUCTION_DEFINITIONS,
  ...CORE_AGENT_DEFINITIONS_INSTRUCTION_DEFINITIONS,
  // The local Ollama server's writes and app-quit stop (CAN-9909 P1).
  ...CORE_OLLAMA_INSTRUCTION_DEFINITIONS,
  // Native provider auth state (CAN-9909 A3).
  ...CORE_PROVIDER_AUTH_INSTRUCTION_DEFINITIONS,
  // The cost index on core-daemon, its only writer (CAN-9905): refresh,
  // watched scopes, the archive lifecycle and audit retention.
  'core.cost.index.refresh':
    CORE_INSTRUCTION_DEFINITIONS['core.cost.index.refresh'],
  ...COST_INDEX_INSTRUCTION_DEFINITIONS,
  // The Agent Ledger's writes and host channel on core-daemon (CAN-9905 LG-3a).
  ...LEDGER_INSTRUCTION_DEFINITIONS,
  ...LEDGER_HOST_INSTRUCTION_DEFINITIONS,
  // The Agent Ledger lifecycle's participants (CAN-9905 LG-3b1) and main's
  // bookkeeping writes (LG-3b2).
  ...LEDGER_LIFECYCLE_INSTRUCTION_DEFINITIONS,
  ...LEDGER_BOOKKEEPING_INSTRUCTION_DEFINITIONS,
  // The diagnostics log's appends and worktree purge, its only writer (CAN-9905).
  ...CORE_OBSERVABILITY_INSTRUCTIONS,
  // The Cursor connection's setup admission and enable/disable writes (CAN-9909).
  ...CORE_CURSOR_CONNECTION_INSTRUCTION_DEFINITIONS,
  // The managed OpenCode connection's setup: connect, enable, cancel and
  // disconnect (CAN-9909).
  ...CORE_OPENCODE_INSTRUCTION_DEFINITIONS,
  // Speech recognition and voice synthesis model mutations (CAN-9909).
  ...DICTATION_INSTRUCTION_DEFINITIONS,
  ...VOICE_INSTRUCTION_DEFINITIONS,
  // The AI Gateway model catalog Retry (CAN-9909).
  ...CORE_MODEL_GATEWAY_CATALOG_INSTRUCTION_DEFINITIONS,
  // Bot sidebar placement and monitor stops served by core-daemon (CAN-9910).
  'core.bots.placement.update':
    BOT_INSTRUCTION_DEFINITIONS['core.bots.placement.update'],
  'core.bots.placement.pins.set':
    BOT_INSTRUCTION_DEFINITIONS['core.bots.placement.pins.set'],
  'core.bots.monitors.stop':
    BOT_INSTRUCTION_DEFINITIONS['core.bots.monitors.stop'],
  // CAN-6995 S4: approval-pending broker served by the daemon.
  ...CORE_APPROVAL_PENDING_INSTRUCTION_DEFINITIONS,
  // CAN-10120: the live-share host's grant list writes (main's proven peer).
  ...CORE_LIVE_SHARE_HOST_INSTRUCTION_DEFINITIONS,
  // CAN-10119: live share comment writes (main's proven peer).
  ...CORE_LIVE_SHARE_COMMENT_INSTRUCTION_DEFINITIONS,
  // Local plugin and marketplace writes routed by main's proven peer (CAN-3166 S9).
  ...CORE_CATALOG_PLUGIN_WRITE_INSTRUCTION_DEFINITIONS,
  // The catalog install alias, on the same session (CAN-9911 I3).
  'core.catalog.plugin.install':
    CORE_CATALOG_SOURCE_INSTRUCTION_DEFINITIONS['core.catalog.plugin.install'],
  // CAN-9905: namespaced preference writes on the daemon (main's proven peer).
  'core.config.update':
    CORE_CONFIG_INSTRUCTION_DEFINITIONS['core.config.update'],
  // CAN-9905 / CAN-6997: telemetry-sharing feature opt-in on the daemon (main's proven peer).
  ...CORE_CONFIG_TELEMETRY_SHARING_INSTRUCTION_DEFINITIONS,
  // CAN-9913: Personal AI gateway per-computer opt-outs on the daemon (main's proven peer).
  ...CORE_CONFIG_MODEL_GATEWAY_DEVICE_USE_INSTRUCTION_DEFINITIONS,
  // CAN-9905: telemetry sync single-writer instructions on the daemon (main's proven peer).
  ...CORE_CONFIG_TELEMETRY_SYNC_INSTRUCTION_DEFINITIONS,
  // CAN-9912: Settings' Browse for Git, on the same proven peer session.
  ...CORE_CONFIG_GIT_EXECUTABLE_INSTRUCTION_DEFINITIONS,
  // CAN-9905: environment config persistence, on the same proven peer session.
  ...CORE_CONFIG_ENVIRONMENT_INSTRUCTION_DEFINITIONS,
  // Code-workspace attachment writes and workspace context switches (CAN-9912).
  'core.workspace.item.import':
    CORE_WORKSPACE_ITEM_INSTRUCTIONS['core.workspace.item.import'],
  'core.workspace.item.upsert':
    CORE_WORKSPACE_ITEM_INSTRUCTIONS['core.workspace.item.upsert'],
  'core.workspace.item.delete':
    CORE_WORKSPACE_ITEM_INSTRUCTIONS['core.workspace.item.delete'],
  'core.workspace.item.rollbackPromoted':
    CORE_WORKSPACE_ITEM_ROLLBACK_INSTRUCTIONS[
      'core.workspace.item.rollbackPromoted'
    ],
  ...CORE_WORKSPACE_CONTEXT_INSTRUCTION_DEFINITIONS,
  ...CORE_ORG_PROJECT_CATALOG_INSTRUCTION_DEFINITIONS,
  ...CORE_SLACK_INTEREST_TERMS_INSTRUCTION_DEFINITIONS,
  ...CORE_ORG_PROJECT_LINKS_INSTRUCTION_DEFINITIONS,
  ...CORE_SLACK_INTEREST_BLOCK_LIST_INSTRUCTION_DEFINITIONS,
  ...CORE_APP_ADVISOR_WORKSPACE_INSTRUCTION_DEFINITIONS,
};

// Workspace definitions (Lane 6, CAN-9912).
/**
 * Workspace repository add on core-daemon (CAN-9912). Composed through named
 * types so the client's definition type stays within what the compiler
 * serializes (TS7056).
 */
export type ElectronDaemonWorkspaceRepositoryAddInstructions = {
  readonly 'core.workspace.repository.add': (typeof CORE_WORKSPACE_METADATA_INSTRUCTION_DEFINITIONS)['core.workspace.repository.add'];
};
export const ELECTRON_DAEMON_WORKSPACE_REPOSITORY_ADD_INSTRUCTIONS: ElectronDaemonWorkspaceRepositoryAddInstructions =
  {
    'core.workspace.repository.add':
      CORE_WORKSPACE_METADATA_INSTRUCTION_DEFINITIONS[
        'core.workspace.repository.add'
      ],
  };
/**
 * Workspace plugins and scripts update instructions on core-daemon
 * (CAN-9912). Composed through a named type so the client's definition type
 * stays within what the compiler serializes (TS7056).
 */
export const ELECTRON_DAEMON_WORKSPACE_PLUGINS_AND_SCRIPTS_INSTRUCTIONS = {
  'core.workspace.plugins.update':
    CORE_GUARDED_SETTINGS_INSTRUCTION_DEFINITIONS[
      'core.workspace.plugins.update'
    ],
  'core.workspace.scripts.update':
    CORE_WORKSPACE_METADATA_INSTRUCTION_DEFINITIONS[
      'core.workspace.scripts.update'
    ],
};
/**
 * Local window workspace instruction saves on core-daemon (CAN-9912), which the
 * daemon serves only for the launching desktop's proven peer;
 * DAEMON_WORKSPACE_INSTRUCTIONS_WRITE_PLATFORMS decides where they leave. Also
 * the workspace Cowork settings update. Composed through a named type so the
 * client's definition type stays within what the compiler serializes
 * (TS7056).
 */
const workspaceCreateBase =
  CORE_WORKSPACE_COMMAND_INSTRUCTION_DEFINITIONS['core.workspace.create'];
// The daemon control plane's pre-dispatch in-flight cap replies with
// `resource_exhausted` + `same_request` before reaching the keyed handler;
// accept that exact payload on the client so `createCanopyClient` preserves
// it for `createUnsent` instead of downgrading it to `internal` (CAN-9912).
const workspaceCreateControlPlaneOverloadError =
  CanopyErrorPayloadSchema.refine(
    (payload) =>
      payload.kind === 'resource_exhausted' &&
      payload.code === undefined &&
      payload.message === 'Too many requests in flight on this connection.' &&
      payload.retry.kind === 'same_request',
  );
const workspaceCreateClientDefinition = {
  ...workspaceCreateBase,
  error: workspaceCreateBase.error.or(workspaceCreateControlPlaneOverloadError),
};

export const ELECTRON_DAEMON_WORKSPACE_SETTINGS_INSTRUCTIONS = {
  'core.workspace.instructions.update':
    CORE_WORKSPACE_INSTRUCTIONS_INSTRUCTIONS[
      'core.workspace.instructions.update'
    ],
  'core.workspace.cowork.update':
    CORE_GUARDED_SETTINGS_INSTRUCTION_DEFINITIONS[
      'core.workspace.cowork.update'
    ],
  // A window's empty Cowork project create (CAN-9912 L6 S2).
  'core.workspace.create': workspaceCreateClientDefinition,
  // A code project's sidebar group writes (CAN-9912 B-1).
  ...CORE_SIDEBAR_GROUP_INSTRUCTION_DEFINITIONS,
  // A Cowork or Bot project's Work Entry order and pin (CAN-9912 L6 W5), plus
  // admission-only create/delete definitions gated on work_entries ownership.
  'core.workEntry.create':
    CORE_WORK_ENTRY_INSTRUCTION_DEFINITIONS['core.workEntry.create'],
  'core.workEntry.delete':
    CORE_WORK_ENTRY_INSTRUCTION_DEFINITIONS['core.workEntry.delete'],
  'core.workEntry.reorder':
    CORE_WORK_ENTRY_INSTRUCTION_DEFINITIONS['core.workEntry.reorder'],
  'core.workEntry.update':
    CORE_WORK_ENTRY_INSTRUCTION_DEFINITIONS['core.workEntry.update'],
};
