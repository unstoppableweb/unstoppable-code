import {
  CORE_LIVE_SHARE_TRANSCRIPT_QUERY_DEFINITIONS,
  CANOPY_QUERY_DEFINITIONS,
  CORE_PIPELINE_EXECUTION_QUERY_DEFINITIONS,
  CORE_WORKTREE_RECOVERY_QUERIES,
  CORE_COWORK_FOLDER_QUERIES,
  CORE_CATALOG_QUERY_DEFINITIONS,
  CORE_CATALOG_SKILL_QUERY_DEFINITIONS,
  CORE_CATALOG_MCP_REMOVAL_QUERY_DEFINITIONS,
  CORE_CATALOG_MCP_HARNESS_INSTALL_QUERY_DEFINITIONS,
  CORE_CATALOG_MCP_PROXY_QUERY_DEFINITIONS,
  CORE_CATALOG_SOURCE_QUERY_DEFINITIONS,
  CORE_CONFIG_QUERY_DEFINITIONS,
  CORE_CATALOG_COLLECTION_QUERY_DEFINITIONS,
  CORE_MEMORY_QUERY_DEFINITIONS,
  CORE_MEMORY_MAINTENANCE_QUERY_DEFINITIONS,
  CORE_ARCHIVE_QUERY_DEFINITIONS,
  CORE_LOCAL_SANDBOX_QUERIES,
  CORE_INITIATED_WORK_WATCHER_QUERY_DEFINITIONS,
  CORE_HOOK_RUN_QUERY_DEFINITIONS,
  CORE_AGENT_DEFERRED_TOOLS_QUERY_DEFINITIONS,
  CORE_MANAGED_DELEGATION_QUERY_DEFINITIONS,
  CORE_PLAN_QUERY_DEFINITIONS,
  CORE_REVIEW_QUERY_DEFINITIONS,
  CORE_FEATURE_FLAG_QUERY_DEFINITIONS,
  CORE_FEEDBACK_QUERY_DEFINITIONS,
  CORE_PUBLICATION_COMMENT_QUERY_DEFINITIONS,
  WORKER_CATALOG_QUERY_DEFINITIONS,
  WORKER_VISUAL_QUERY_DEFINITIONS,
  WORKER_SHARED_ARTIFACT_QUERY_DEFINITIONS,
  WORKER_GIT_FACT_QUERY_DEFINITIONS,
  composeCanopyQueryRegistries,
} from '@canopy/protocol/canopy-core';

// CAN-9905: code-graph snapshot export is core-daemon's alone; this
// dispatcher registers no copy, so a relayed call is an unknown operation.
// CAN-9199: these IPC projections are daemon-only; their compatibility paths
// use the existing services until the storage owner changes.
const {
  'worker.codeGraph.snapshot.export': codeGraphSnapshotExport,
  'core.chat.archives.list': archivesList,
  'core.chat.history.list': historyList,
  'core.search.catalog': searchCatalog,
  // CAN-9199: the daemon's unscreened preview bytes, never served here.
  'core.chat.attachmentPreview.bytes': attachmentPreviewBytes,
  // CAN-9910 O3a: owner only, served by the daemon to main's owner session.
  'core.pipeline.definition.metadata.read': pipelineDefinitionMetadataRead,
  // CAN-9912: only the daemon's core.integration.sourceRepository module
  // serves this query, on the launching desktop's proven peer session.
  'core.integration.githubCli.status.read': githubCliStatusRead,
  // CAN-9905: only core-daemon serves the effective usage-data policy read.
  'core.config.usageDataPolicy.get': usageDataPolicyGet,
  // CAN-9910: Bot share import review is core-daemon's alone, owner only.
  'core.bots.share.inspectImport': botShareInspectImport,
  ...DESKTOP_CANOPY_QUERY_DEFINITIONS
} = CANOPY_QUERY_DEFINITIONS;
void codeGraphSnapshotExport;
void archivesList;
void historyList;
void searchCatalog;
void attachmentPreviewBytes;
void pipelineDefinitionMetadataRead;
void githubCliStatusRead;
void usageDataPolicyGet;
void botShareInspectImport;

const {
  'core.pipeline.execution.queued.list': pipelineExecutionQueuedList,
  'core.pipeline.history.get': pipelineHistoryGet,
  'core.pipeline.worktree.execution.list': pipelineWorktreeExecutionList,
  'core.pipeline.worktree.execution.get': pipelineWorktreeExecutionGet,
  'core.pipeline.worktree.list': pipelineWorktreeList,
} = CORE_PIPELINE_EXECUTION_QUERY_DEFINITIONS;

// CAN-9913 L7-S79l: only the reads the dispatcher forwards to the daemon.
const DESKTOP_PIPELINE_EXECUTION_QUERY_DEFINITIONS = {
  'core.pipeline.execution.queued.list': pipelineExecutionQueuedList,
  'core.pipeline.history.get': pipelineHistoryGet,
  'core.pipeline.worktree.execution.list': pipelineWorktreeExecutionList,
  'core.pipeline.worktree.execution.get': pipelineWorktreeExecutionGet,
  'core.pipeline.worktree.list': pipelineWorktreeList,
} as const;

/** The desktop dispatcher's queries: the composed registry plus the catalog reads, the in-process worker's materialization read (CAN-4123), the config read (CAN-5992), the memory reads (CAN-5993), the agent watcher list (CAN-5994), the deferred tools search (CAN-5995), visual rendering (CAN-6040), the shared artifact source reads (CAN-8223), the managed delegation reads (CAN-6291), the tracked and detected plan reads (CAN-4165), the code review read (CAN-4167), the feature flag snapshot (CAN-4181), the turn feedback list (CAN-4171 B3a) and the shared-run comment list (CAN-4169 PR 3b) the daemon does not serve, plus the pipeline execution reads forwarded to the daemon (CAN-9913). */
export const DESKTOP_QUERY_DEFINITIONS = composeCanopyQueryRegistries(
  DESKTOP_CANOPY_QUERY_DEFINITIONS,
  DESKTOP_PIPELINE_EXECUTION_QUERY_DEFINITIONS,
  // CAN-6803: the Git facts, also served by the daemon's worker.git module.
  WORKER_GIT_FACT_QUERY_DEFINITIONS,
  CORE_WORKTREE_RECOVERY_QUERIES,
  CORE_COWORK_FOLDER_QUERIES,
  CORE_CATALOG_QUERY_DEFINITIONS,
  CORE_CATALOG_SOURCE_QUERY_DEFINITIONS,
  WORKER_CATALOG_QUERY_DEFINITIONS,
  CORE_CATALOG_SKILL_QUERY_DEFINITIONS,
  CORE_CATALOG_MCP_REMOVAL_QUERY_DEFINITIONS,
  CORE_CATALOG_MCP_HARNESS_INSTALL_QUERY_DEFINITIONS,
  CORE_CATALOG_MCP_PROXY_QUERY_DEFINITIONS,
  CORE_CONFIG_QUERY_DEFINITIONS,
  CORE_MEMORY_QUERY_DEFINITIONS,
  CORE_MEMORY_MAINTENANCE_QUERY_DEFINITIONS,
  CORE_ARCHIVE_QUERY_DEFINITIONS,
  CORE_LOCAL_SANDBOX_QUERIES,
  CORE_INITIATED_WORK_WATCHER_QUERY_DEFINITIONS,
  CORE_HOOK_RUN_QUERY_DEFINITIONS,
  CORE_AGENT_DEFERRED_TOOLS_QUERY_DEFINITIONS,
  WORKER_VISUAL_QUERY_DEFINITIONS,
  WORKER_SHARED_ARTIFACT_QUERY_DEFINITIONS,
  CORE_MANAGED_DELEGATION_QUERY_DEFINITIONS,
  CORE_PLAN_QUERY_DEFINITIONS,
  CORE_REVIEW_QUERY_DEFINITIONS,
  CORE_FEATURE_FLAG_QUERY_DEFINITIONS,
  CORE_FEEDBACK_QUERY_DEFINITIONS,
  CORE_CATALOG_COLLECTION_QUERY_DEFINITIONS,
  CORE_PUBLICATION_COMMENT_QUERY_DEFINITIONS,
  // CAN-10120: a live-share viewer's chat reads, in process until the
  // agent-host flip (main-op ratchet exception).
  CORE_LIVE_SHARE_TRANSCRIPT_QUERY_DEFINITIONS,
);
export type DesktopQueryDefinitions = typeof DESKTOP_QUERY_DEFINITIONS;
