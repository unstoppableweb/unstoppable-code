import {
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
  composeCanopyQueryRegistries,
} from '@canopy/protocol/canopy-core';

const {
  'worker.codeGraph.snapshot.export': codeGraphSnapshotExport,
  'core.chat.archives.list': archivesList,
  'core.chat.history.list': historyList,
  'core.search.catalog': searchCatalog,
  'core.chat.attachmentPreview.bytes': attachmentPreviewBytes,
  'core.pipeline.definition.metadata.read': pipelineDefinitionMetadataRead,
  'core.integration.githubCli.status.read': githubCliStatusRead,
  'core.config.usageDataPolicy.get': usageDataPolicyGet,
  'core.bots.share.inspectImport': botShareInspectImport,
  'core.bots.mode.get': botModeGet,
  'core.pullRequest.list': pullRequestList,
  'core.workspace.repoRules.scan': repoRulesScan,
  'core.workspace.repoRules.preview': repoRulesPreview,
  'core.workspace.repoRules.status': repoRulesStatus,
  'core.workspace.repoRules.check': repoRulesCheck,
  'core.workspace.repoRules.compose': repoRulesCompose,
  'core.workspace.repoRules.presence': repoRulesPresence,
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
void botModeGet;
void pullRequestList;
void repoRulesScan;
void repoRulesPreview;
void repoRulesStatus;
void repoRulesCheck;
void repoRulesCompose;
void repoRulesPresence;

const {
  'core.pipeline.execution.queued.list': pipelineExecutionQueuedList,
  'core.pipeline.history.get': pipelineHistoryGet,
  'core.pipeline.worktree.execution.list': pipelineWorktreeExecutionList,
  'core.pipeline.worktree.execution.get': pipelineWorktreeExecutionGet,
  'core.pipeline.worktree.list': pipelineWorktreeList,
} = CORE_PIPELINE_EXECUTION_QUERY_DEFINITIONS;

const DESKTOP_PIPELINE_EXECUTION_QUERY_DEFINITIONS = {
  'core.pipeline.execution.queued.list': pipelineExecutionQueuedList,
  'core.pipeline.history.get': pipelineHistoryGet,
  'core.pipeline.worktree.execution.list': pipelineWorktreeExecutionList,
  'core.pipeline.worktree.execution.get': pipelineWorktreeExecutionGet,
  'core.pipeline.worktree.list': pipelineWorktreeList,
} as const;

export const DESKTOP_QUERY_DEFINITIONS = composeCanopyQueryRegistries(
  DESKTOP_CANOPY_QUERY_DEFINITIONS,
  DESKTOP_PIPELINE_EXECUTION_QUERY_DEFINITIONS,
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
);
export type DesktopQueryDefinitions = typeof DESKTOP_QUERY_DEFINITIONS;
