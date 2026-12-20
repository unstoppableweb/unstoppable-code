import {
  CANOPY_DAEMON_LEASED_PRINCIPAL_ID,
  CatalogPluginCodexCompatResultSchema,
} from '@canopy/protocol/canopy-core';
import { CLIENT_FEATURE_FLAGS } from '@canopy/protocol/feature-flags';
import { createGitHubCredentialLeasePort } from '@canopy/core-runtime/node/git/github-credential-lease';
import type { ChatStateV2Repository } from '@canopy/core-runtime/node/chat/state/services/chat-state-v2-repository';
import {
  dataDirectoryOverride,
  isDevelopmentOrTestBuild,
} from '@canopy/core-runtime/node/build-identity';
import {
  isHostAbsolute,
  withGitSelectionSettlement,
} from '@canopy/core-platform/git-read/host';
import { hostOperatingSystem } from '@canopy/core-platform/host-platform';
import {
  asyncW5ConfinedFileReader,
  windowsConfinedFs,
} from '@canopy/core-platform/windows-confined-fs';
import {
  createLegacyPatGenerationReader,
  createIntegrationCredentialFamiliesModule,
  createVaultExecutionReadModule,
  createVaultFamilyAuthority,
  createVaultFamilySeedModule,
  createUserEnvironmentVault,
  createRemoteControlDeviceKeyMirrorFamily,
  daemonVaultFamilyRowForKind,
  GITHUB_PAT_FAMILY_ROW,
  LINEAR_TOKEN_FAMILY_ROW,
  type DaemonVaultFamilyRow,
  observeRemoteControlDeviceKeySource,
  REMOTE_CONTROL_DEVICE_KEY_FILE,
  REMOTE_CONTROL_DEVICE_KEY_MIRROR_FAMILY_ROW,
  USER_ENVIRONMENT_SECRETS_FAMILY_ROW,
  type UserEnvironmentExecutionSource,
  type UserEnvironmentInjectorPort,
  type VaultFamilyExecutionSource,
  type IntegrationCredentialFamily,
  createDaemonWorkflowRecordSealer,
  createWorkflowVaultKeysConflictMarker,
  createWorkflowVaultKeysFamily,
  WORKFLOW_VAULT_KEYS_FAMILY_ROW,
  WORKFLOW_VAULT_KEYS_FILE,
  type DaemonWorkflowRecordSealerFactory,
} from '@canopy/core-runtime/node/vault';
import { defaultEnvironmentNames } from '@canopy/core-runtime/user-environment';
import {
  acquireW5RootPresence,
  listW5RootPresencePeerRecords,
  type W5RootPresence,
} from '@canopy/core-platform/w5-root-presence';
import {
  createDaemonVault,
  createGitHubCredentialAuthority,
  createGitHubCredentialFenceStore,
  type GitHubCredentialAuthority,
  type GitHubCredentialIdentity,
  createVaultModule,
  type DaemonVault,
} from '@canopy/core-runtime/node/vault';
import type { PlatformSecretProtectionServices } from '@canopy/core-runtime';
import { randomUUID } from 'node:crypto';
import { basename, isAbsolute, join, resolve, sep } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import {
  createExecutionProcessServices,
  createPlatformEndpointServices,
  deriveLocalAuthorityIdentity,
  type GitReadSelections,
  hostLocalAuthorityObservation,
  hostPlatformOperatingSystem,
  hostPlatformServices,
  LocalAuthorityIdentityError,
  loadConfinedAtomicWrite,
  loadFolderEntryCommit,
  loadWindowsPipeSecurity,
  windowsPrincipalObserver,
  type ConfinedAtomicWrite,
  type FolderEntryCommit,
  type LocalAuthorityIdentity,
  type NativeSecretProtectionOwner,
} from '@canopy/core-platform';
import {
  CanopyOperationError,
  canopyCapabilityUnavailableError,
  createSupervisedLocalWorker,
  DESKTOP_DISPATCH_TAG_PRINCIPAL,
  type CanopyDispatcher,
  type CanopyRuntime,
  type PlatformOperatingSystem,
  type PlatformServices,
  type RuntimeInstructionGuard,
  type RuntimeModule,
  type RuntimeProfileGraph,
  type RuntimeService,
  type ShutdownReport,
  type WorkerBindingDefinitions,
} from '@canopy/core-runtime';
import {
  fileWriteLockDirectory,
  CANOPY_OWNER_LEASE_GRACE_MS,
  composeCanopyControlReplyFits,
  createCanopyOwnerHandover,
  createFilesystemScopeResolver,
  prepareCanopyDaemonRuntimeDirectory,
  type CanopyDaemonHeldClaim,
  publishCanopyDaemon,
  readNativeRootIdentity,
  readRecordedWorktreeIds,
  serveCanopyDaemonControlPlane,
  type CanopyControlConnectionIdentity,
  type CanopyControlStreamSession,
  type CanopyObligationRegistry,
  worktreeDataFenceKey,
  worktreeFenceKey,
} from '@canopy/core-runtime/node';
import type { HeapGuard } from '@canopy/core-runtime/node/heap-guard';
import { createCoreSlackInterestBlockListModule } from '@canopy/core-runtime/node/slack-interest/block-list';
import { createCoreAppAdvisorWorkspaceModule } from '@canopy/core-runtime/node/app-advisor';
import { APP_ADVISOR_PROJECT_ID } from '@canopy/protocol/chat-targets';
import {
  CORE_PANEL_LAYOUT_CALLER_GRANTS,
  createDaemonPanelLayoutModule,
} from '@canopy/core-runtime/node/panels/daemon-panel-layout';
import { CORE_SCRIPT_ACTIONS_CALLER_GRANTS } from '@canopy/core-runtime/node/script-actions';
import { createDaemonScriptActionsModule } from './script-actions';
import {
  CORE_ACTIVITY_CALLER_GRANTS,
  type CoreActivityBgTasksHost,
} from '@canopy/core-runtime/node/activity/bg-tasks';
import type { DaemonActivityOutputPollerOptions } from '@canopy/core-runtime/node/activity/output-poller';
import {
  CORE_CLONE_JOB_CALLER_GRANTS,
  type DaemonCloneJobRegistry,
} from '@canopy/core-runtime/node/clone-jobs/registry';
import { CORE_WORKTREE_ACTIVITY_CALLER_GRANTS } from '@canopy/core-runtime/node/worktree/daemon-worktree-activity';
import {
  CORE_WORKSPACE_LOCAL_REPOSITORY_CALLER_GRANTS,
  createDaemonLocalRepositoryModule,
} from '@canopy/core-runtime/node/workspace/local-repositories';
import {
  CORE_WORKTREE_READ_CALLER_GRANTS,
  createCoreWorktreeReadModule,
} from '@canopy/core-runtime/node/worktree/daemon-worktree-reads';
import {
  CORE_SUMMARY_WRITE_CALLER_GRANTS,
  createDaemonSummaryScheduleModule,
  type DaemonSummaryScheduleBundle,
} from './summary-schedule';
import { readinessBrandOf } from '@canopy/core-runtime/node/worktree/workspace-readiness';
import {
  createDaemonGitActionCancellationRegistry,
  createRecordedWorkerGitHosts,
  createRepoShadowManager,
  NODE_FILES,
  type GitHubCredentialLeasePort,
  type GitRepositoryReader,
  type RecordedWorkerGitHosts,
} from '@canopy/core-runtime/node/git';
import { gitCommonDirKey } from '@canopy/core-runtime/node/git/git-common-dir-key';
import { createRecordedGitRepositoryKeys } from '@canopy/core-runtime/node/git/recorded-git-repository-keys';
import {
  CORE_BOTS_B2_OWNER_GRANTS,
  CORE_BOTS_B2_PEER_CALLER_GRANTS,
} from '@canopy/core-runtime/node/bots/monitors-proposals-module';
import type { BotMonitorTimer } from '@canopy/core-runtime/node/bots/monitors';
import { CORE_BOTS_ARCHIVE_OWNER_GRANTS } from '@canopy/core-runtime/node/bots/archive-module';
import {
  CORE_BOTS_OWNER_GRANTS,
  CORE_BOTS_PEER_CALLER_GRANTS,
} from '@canopy/core-runtime/node/bots/module';
import { CORE_BOTS_SHARED_UPDATES_OWNER_GRANTS } from '@canopy/core-runtime/node/bots/shared-updates-module';
import { CORE_BOTS_SHARE_OWNER_GRANTS } from '@canopy/core-runtime/node/bots/share/module';
import {
  CORE_OPERATION_CALLER_GRANTS,
  createCoreOperationModule,
  createDaemonOperationService,
  DAEMON_OPERATION_LEDGER_PLATFORMS,
  isDaemonOperationLedgerOwner,
} from '@canopy/core-runtime/node/operations/daemon';
import type { OperationServicePort } from '@canopy/core-runtime/node/operations';
import {
  CORE_PIPELINE_DEFINITION_CALLER_GRANTS,
  createCorePipelineDefinitionModule,
  createDaemonPipelineDefinitionHost,
  isDaemonPipelineDefinitionOwner,
  type DaemonPipelineDefinitionHostOptions,
} from '@canopy/core-runtime/node/pipeline/daemon';
import { createPipelineOwnerChannel } from '@canopy/core-runtime/node/pipeline/execution/owner-channel';
import {
  evaluateStorageWrite,
  STORAGE_OWNERSHIP,
  type StorageOwnershipRow,
} from '@canopy/core-runtime/storage';
import { isDaemonPreferencesWriter } from '@canopy/core-runtime/node/preferences/daemon-writer-row';
import type { PreferenceMigrationLedger } from '@canopy/core-runtime/node/preferences/domain';
import {
  CORE_APPROVAL_RULES_CALLER_GRANTS,
  type PreferencesApprovalsWritePath,
} from '@canopy/core-runtime/node/agent/approvals/daemon';
import {
  evaluateClaudeWorkerRuntimeWrite,
  isAgentDaemonHostingRequired,
} from '@canopy/core-runtime/node/agent/hosting';
import { CORE_CHAT_TURN_EVENT_FAMILY } from '@canopy/core-runtime/node/chat/host/turn-frames';
import { createDaemonApprovalPendingModule } from '@canopy/core-runtime/node/agent/approvals';
import {
  createW5RecordPortModule,
  W5_RECORD_PORT_GRANTS,
} from '@canopy/core-runtime/node/w5/record-port';
import type { W5CommitLogHostPort } from '@canopy/core-runtime/node/w5/commit-log-file-store';
import {
  createWorktreeResidueModule,
  type WorktreeResidueModuleOptions,
} from '@canopy/core-runtime/node/worktree/residue';
import { installDetectedPlansPathResolver } from '@canopy/core-runtime/node/plans';
import {
  CORE_PLAN_DETECTED_CALLER_GRANTS,
  CORE_PLAN_DETECTED_WRITE_CALLER_GRANTS,
  createCorePlanDetectedModule,
  createDaemonDetectedPlansPathResolver,
} from '@canopy/core-runtime/node/plans/daemon-detected-plans';
import { createCorePlanReadModule } from '@canopy/core-runtime/node/plans/daemon-plan-reads';
import {
  createCoreWorkspaceDriftReadModule,
  createCoreWorkspaceReadModule,
  createCoreWorkspaceReadsLoader,
  type CoreWorkspaceReadsLoader,
  type CoreWorkspaceReadsOptions,
} from '@canopy/core-runtime/node/workspace/core-workspace-read-module';
import { createDaemonAdhocJoinOptionsModule } from './adhoc-join-options';
import { createDaemonPersonalUpgradeListModule } from './personal-upgrade-list';
import {
  createCoreWorkspaceReferenceRepoModule,
  createReferenceRepoProbePorts,
} from '@canopy/core-runtime/node/workspace/reference-repo-module';
import { isW5DaemonHostingRequired } from '@canopy/core-runtime/node/w5/storage-binding';
import { W5CommitLogError } from '@canopy/core-runtime/node/w5/commit-log/errors';
import { W5DataFolderRefusedError } from '@canopy/core-runtime/node/w5/commit-log-host';
import {
  createCleanedWorktreeData,
  createDaemonDetectedPlansRename,
  createDaemonPlanDetectedSources,
} from './plan-detected-sources';
import {
  createDaemonPlanImportSources,
  createDaemonPlanShareSources,
} from './plan-import-share-sources';
import { installDaemonWorktreeRowSource } from './worktree-row-source';
import {
  DelegationHostPortsConflictError,
  installDelegationHostPorts,
  chatPortsInUseService,
  DaemonChatPortsInUseError,
  installDaemonChatHostPorts,
} from './chat-host-ports';
import {
  createW5HostedMetadataModule,
  DAEMON_REPOSITORY_ADD_CALLER_GRANTS,
  type W5HostedMetadataModuleOptions,
} from '@canopy/core-runtime/node/w5/workspace-metadata/module';
import {
  createW5HostedHookPauseModule,
  W5_HOSTED_HOOK_PAUSE_OPERATIONS,
} from '@canopy/core-runtime/node/w5/workspace-metadata/hook-pause-module';
import {
  createW5HostedBranchRenameModule,
  W5_HOSTED_BRANCH_RENAME_OPERATIONS,
  type W5BranchRenameGitHost,
} from '@canopy/core-runtime/node/w5/workspace-metadata/branch-rename-module';
import {
  createW5HostedWorktreeRepairModule,
  W5_HOSTED_WORKTREE_REPAIR_OPERATIONS,
} from '@canopy/core-runtime/node/w5/workspace-metadata/worktree-repair-module';
import {
  createW5HostedWorktreeCreateModule,
  W5_HOSTED_WORKTREE_CREATE_OPERATIONS,
} from '@canopy/core-runtime/node/w5/workspace-metadata/worktree-create-module';
import {
  createW5HostedHookSettingsModule,
  DAEMON_HOOK_SETTINGS_CALLER_GRANTS,
} from '@canopy/core-runtime/node/w5/workspace-metadata/hook-settings-module';
import {
  createW5HostedTypeConvertModule,
  DAEMON_TYPE_CONVERT_CALLER_GRANTS,
} from '@canopy/core-runtime/node/w5/workspace-metadata/type-convert-module';
import {
  daemonReferenceRepoPath,
  daemonTypeConversion,
} from './type-convert-host';
import {
  createDaemonWorktreeRepairReach,
  type DaemonWorktreeRepairReach,
} from './worktree-repair-host';
import {
  createDaemonWorktreeCreateReach,
  type DaemonWorktreeCreateReach,
} from './worktree-create-host';
import { createWorkspaceLifecycleSerializer } from '@canopy/core-runtime/node/w5/workspace-lifecycle-serializer';
import type { W5AccountMcpRefs } from '@canopy/core-runtime/node/w5/workspace-metadata/ports';
import {
  createW5HostedPluginsUpdate,
  createW5HostedWorktreeSettingsModule,
  type W5RetentionLifecycle,
  W5_RETENTION_SPLIT_LOCKED_MESSAGE,
  DAEMON_COWORK_SETTINGS_CALLER_GRANTS,
  DAEMON_RETENTION_CALLER_GRANTS,
  DAEMON_SIDEBAR_GROUP_CALLER_GRANTS,
  DAEMON_PLUGIN_DEFAULTS_CALLER_GRANTS,
  W5_HOSTED_WORKTREE_SETTINGS_OPERATIONS,
} from '@canopy/core-runtime/node/w5/workspace-metadata/worktree-settings-module';
import {
  createCanopyStartupClaimPort,
  type CanopyStartupClaimPort,
} from '@canopy/core-transport/node';
import {
  CANOPY_IN_PROCESS_WORKER_TARGET_ID,
  CATALOG_GRANTS,
  PIPELINE_PREFERENCE_GRANTS,
  CORE_CATALOG_SKILL_SHARED_READ_GRANT,
  CORE_CATALOG_SKILL_SHARED_WRITE_GRANT,
  CORE_PIPELINE_SHARED_READ_GRANT,
  CORE_PIPELINE_SHARED_WRITE_GRANT,
  CORE_AUTOMATION_SHARED_READ_GRANT,
  CORE_AUTOMATION_SHARED_WRITE_GRANT,
  CORE_CATALOG_PLUGIN_SHARED_READ_GRANT,
  SHARED_BLUEPRINT_READ_GRANT,
  CORE_ORG_PROJECT_CATALOG_GRANTS,
  CORE_ORG_PROJECT_FOLDER_INSPECTION_GRANTS,
  CORE_ORG_PROJECT_LINKS_GRANTS,
  CORE_SLACK_INTEREST_BLOCK_LIST_GRANTS,
  CORE_APP_ADVISOR_WORKSPACE_GRANTS,
  CORE_SHARE_GRANTS,
  CORE_CATALOG_PLUGIN_SHARED_WRITE_GRANT,
  CORE_SLACK_INTEREST_TERMS_GRANTS,
  PUBLICATION_GRANTS,
  CORE_CATALOG_INVOCABLE_INVENTORY_GRANT,
  MCP_HARNESS_INSTALL_GRANT,
  MCP_REMOVAL_GRANT,
  CORE_OLLAMA_GRANT,
  CORE_CURSOR_CONNECTION_GRANT,
  CORE_OPENCODE_GRANT,
  CATALOG_COLLECTION_STORE_GRANT,
  CORE_CATALOG_COLLECTION_SHARED_READ_GRANT,
  CORE_CATALOG_COLLECTION_SHARED_WRITE_GRANT,
  CORE_PROVIDER_AUTH_GRANT,
  MCP_PROVIDER_CONNECTOR_READ_GRANT,
  AUTOMATION_MANAGE_GRANT,
  AUTOMATION_STORE_GRANT,
  WATCHER_STORE_GRANT,
  CORE_INITIATED_WORK_WATCHER_GRANTS,
  CHAT_PLUGIN_WRITE_GRANT,
  CORE_MODEL_HARNESS_OVERRIDES_GRANT,
  CORE_MODEL_HARNESS_ASSIGNMENTS_READ_GRANT,
  CORE_MODEL_GATEWAY_CATALOG_GRANT,
  CLOUD_ACCOUNT_TRUSTED_CONNECTION_GRANT,
  CORE_APPROVAL_PENDING_GRANTS,
  CORE_CLIENT_WINDOW_GRANTS,
  CORE_CONFIG_EVENT_FAMILY,
  CORE_SEARCH_EVENT_FAMILY,
  CORE_HOOK_CONFIG_GRANTS,
  CORE_PULL_REQUEST_GRANTS,
  CORE_INTEGRATION_GITHUB_REPOSITORIES_GRANT,
  CORE_INTEGRATION_GITHUB_CLI_STATUS_GRANT,
  CORE_INTEGRATION_LINEAR_ISSUES_SEARCH_GRANT,
  CORE_SEARCH_GRANTS,
  CORE_TRANSPORT_QUERY_DEFINITIONS,
  CORE_WORKSPACE_METADATA_GRANTS,
  ANTIGRAVITY_RUNTIME_GRANT,
  WORKER_AGENT_PROVIDER_USAGE_GRANT,
  WORKER_SHARED_ARTIFACT_GRANTS,
  WORKER_AGENT_GRANTS,
  WORKER_GIT_GRANTS,
  type CanopyCallerDescriptor,
  type CanopyRuntimeDescriptor,
  MUTATION_FENCE_GRANTS,
  REPO_SHADOW_PIN_GRANTS,
} from '@canopy/protocol/canopy-core';
import {
  isLegacyWorkflowArchiveScopeId,
  isWorkflowAssistantScopeId,
  PIPELINE_EDITOR_PROJECT_ID,
} from '@canopy/protocol/chat-targets';
import type { CanopyDaemonArguments } from './arguments';
import type { DaemonMigrationHook } from './migration';
import {
  awaitingOwnerLogLine,
  createMutationFenceGuard,
  createMutationFenceModule,
  createMutationFenceRegistry,
  daemonWorktreeRootLookup,
} from './mutation-fence';
import * as destructiveJournal from './w5-destructive-journal-host';
import {
  admitRepositoryPathChain,
  createGitRepositoryChain,
  createRecordedDefaultBranchEffect,
  createSerializedGitWriteGuard,
  gitWriteHeldLogLine,
} from './git-repository-chain';
import type { DaemonFilesystemWatchOptions } from './filesystem-watch';
import {
  flushDirectory,
  flushDirectorySync,
} from '@canopy/core-platform/directory-flush';
import type { ExecutionHostShellCommand } from '@canopy/core-platform/execution-host';
import { installItemFile } from '@canopy/core-platform/item-file-install';
import {
  createDaemonBotsCore,
  createDaemonBotsLegacyMigrationModule,
} from './bots';
import { createDaemonBotsArchiveModule } from './bots-archive';
import {
  withBotHomeRootLookup,
  withGitHomeCheckouts,
} from './git-home-checkout';
import { daemonGitRecordFiles } from './git-no-follow-unlink';
import { createDaemonBotsApprovalsModule } from './bots-approvals';
import { createDaemonBotsMonitorsProposalsModule } from './bots-monitors-proposals';
import { createDaemonBotsShareModule } from './bots-share';
import { createDaemonBotsShareWrites } from './bots-share-writes';
import { createSlackInterestBlockList } from '@canopy/core-runtime/node/slack-interest/block-list';
import {
  createDaemonSlackInterestTerms,
  type DaemonSlackInterestTermsTestingOptions,
} from './slack-interest-terms';
import {
  createCanopyDaemonGraph,
  createCanopyDaemonSplitGraph,
  DAEMON_WORKER_MODULES,
  type CanopyDaemonGraphOptions,
  DAEMON_OWNER_PRINCIPAL_ID,
  WORKER_CODE_GRAPH_CALLER_GRANTS,
  WORKER_SCRIPT_CALLER_GRANTS,
  WORKER_PIPELINE_CALLER_GRANTS,
  WORKER_PIPELINE_OWNER_GRANTS,
  WORKER_TERMINAL_CALLER_GRANTS,
  WORKER_TERMINAL_PROFILE_CALLER_GRANTS,
} from './bundled-graph';
import { WORKER_CATALOG_CACHE_CALLER_GRANTS } from '@canopy/protocol/canopy-core';
import {
  VAULT_EXECUTION_READ_GRANT,
  VAULT_SEED_GRANT,
} from '@canopy/protocol/canopy-core';
import {
  CORE_LEDGER_CALLER_GRANTS,
  CORE_LEDGER_STORE_CALLER_GRANTS,
  createDaemonLedgerHost,
  createDaemonLedgerService,
  createDaemonLedgerStoreModule,
} from './ledger-host';
import { createDaemonLedgerLifecycle } from './ledger-lifecycle';
import {
  daemonCodexMcpLauncher,
  createDaemonExecutionHostPort,
  createDaemonAgentHostPort,
  daemonCodeGraphResourcesDir,
} from './execution-hosts';
import {
  createDaemonPullRequestReads,
  assertDaemonPullRequestWrite,
  createGitHubCredentialEpoch,
} from './github-pr-reads-source';
import {
  daemonFolderCommitAddon,
  daemonOwnedChildAddon,
} from './companion-paths';
import { createDaemonMemorySyncModule, MEMORY_SYNC_GRANT } from './memory-sync';
import {
  CORE_MEMORY_MAINTENANCE_READ_CALLER_GRANTS,
  createDaemonMemoryMaintenanceReadModule,
  daemonMemoryImportSourceReads,
  workspaceListedBy,
} from './memory-maintenance-reads';
import { createDaemonApprovalRulesModule } from './approvals';
import {
  CORE_MEMORY_IMPORT_CALLER_GRANTS,
  createDaemonMemoryImportModule,
} from './memory-import';
import {
  createDaemonConfigReadService,
  DAEMON_CONFIG_READ_CALLER_GRANTS,
} from './config-reads';
import { daemonSidebarGroups } from './sidebar-group-ports';
import { daemonWorkEntries } from './work-entry-ports';
import {
  createDaemonWorkEntryLifecycleWritesModule,
  type DaemonWorkEntryLifecycleWritesOptions,
} from './work-entry-lifecycle-writes';
import {
  createW5WorkEntryHost,
  DAEMON_WORK_ENTRY_CALLER_GRANTS,
} from '@canopy/core-runtime/node/work-entries/daemon-host';
import {
  CORE_MEMORY_EXPLORER_CALLER_GRANTS,
  createDaemonMemoryExplorerModuleForDaemon,
  ownerBotGateGenerationCheck,
} from './memory-explorer';
import {
  CORE_MEMORY_CONSOLIDATION_STATUS_CALLER_GRANTS,
  createDaemonMemoryConsolidationModule,
  CORE_MEMORY_TOOLS_CALLER_GRANTS,
  createDaemonMemoryModuleForDaemon,
} from './memory';
import {
  CORE_MEMORY_SNAPSHOT_RESTORE_CALLER_GRANTS,
  createDaemonMemorySnapshotRestoreModule,
} from './memory-snapshot-restore-module';
import {
  CORE_MEMORY_CHATS_LEARN_OWNER_GRANTS,
  createDaemonMemoryChatsLearnModuleForDaemon,
} from './memory-chats-learn';
import {
  CORE_MEMORY_CONSOLIDATION_RUN_CALLER_GRANTS,
  createDaemonMemoryConsolidationRunModuleForDaemon,
  daemonMemoryConsolidationShared,
} from './memory-consolidation-run';
import { createDaemonConsolidationScheduler } from './memory-consolidation-scheduler';
import type { ChatLearningCoordinator } from '@canopy/core-runtime/node/memory/transcript-learning';
import {
  CORE_DELEGATION_READ_CALLER_GRANTS,
  createDaemonDelegationReadModule,
  type DaemonDelegationReadsOverrides,
} from './delegation-reads';
import { daemonSocketPeerAddon, loadDaemonSocketPeer } from './socket-peer';
import type { DaemonStartupTiming } from './startup-timing';
import { createDaemonScriptProcessServices } from './script-processes';
import {
  createDaemonScriptModule,
  createDaemonScriptWorker,
  createDaemonWorktreeSetupModule,
  DAEMON_WORKTREE_SETUP_OPERATIONS,
} from './scripts';
import {
  createCoreScriptDefinitionModule,
  createDaemonScriptDefinitionsHost,
} from '@canopy/core-runtime/node/script/daemon-script-definitions';
import type { CoreWorkspaceMetadataHost } from '@canopy/core-runtime/node/workspace/metadata-commands';
import {
  daemonHookCanopyJsonSource,
  desktopSharedCanopyJsonSource,
  desktopSharedHookNormalizer,
  desktopSharedPluginSelectionsNormalizer,
  desktopSharedWorkspaceConfigNormalizer,
} from './canopy-json-source';
import {
  CORE_WORKSPACE_INSTRUCTIONS_CALLER_GRANTS,
  CORE_WORKSPACE_INSTRUCTIONS_WRITE_CALLER_GRANTS,
  createCoreWorkspaceInstructionsModule,
  createCoreWorkspaceInstructionsReadModule,
  createDaemonWorkspaceInstructionsHost,
  gitReferenceRepoRoot,
  NODE_INSTRUCTION_FILE_READS,
} from '@canopy/core-runtime/node/workspace/daemon-workspace-instructions';
import {
  createCoreWorkspaceRepoRulesModule,
  DAEMON_WORKSPACE_REPO_RULES_PEER_GRANTS,
} from '@canopy/core-runtime/node/workspace/daemon-workspace-repo-rules';
import { CORE_REVIEW_READ_CALLER_GRANTS } from '@canopy/core-runtime/node/review/daemon-review-reads';
import {
  CORE_WORKSPACE_ITEMS_WRITE_CALLER_GRANTS,
  createCoreWorkspaceItemsDaemonModule,
} from '@canopy/core-runtime/node/workspace/daemon-workspace-items';
import { createDaemonWorkspaceTextItemsHost } from '@canopy/core-runtime/node/workspace/daemon-workspace-text-items';
import {
  CORE_WORKSPACE_CONTEXT_CALLER_GRANTS,
  createCoreWorkspaceContextModule,
  workspaceContextStoreOf,
} from '@canopy/core-runtime/node/workspace/daemon-workspace-context';
import {
  CORE_ARCHIVE_LIST_CALLER_GRANTS,
  createCoreArchiveChatReadModule,
  createCoreArchiveListReadModule,
} from '@canopy/core-runtime/node/archive/daemon-archive-reads';
import {
  createDaemonArchiveChatGet,
  createDaemonArchiveChatReads,
  createDaemonArchiveListHost,
  withDaemonArchivePullRequestRefresh,
} from './archive-reads-source';
import { createDaemonArchiveExecutionReadsModule } from './archive-execution-reads';
import {
  CORE_COST_READ_CALLER_GRANTS,
  createDaemonCostIndex,
} from './cost-reads';
import {
  CORE_OBSERVABILITY_READ_CALLER_GRANTS,
  createCoreObservabilityReadModule,
  createDaemonObservabilityReadHost,
} from './observability-reads';
import {
  CORE_OBSERVABILITY_DIAGNOSTICS_CALLER_GRANTS,
  createDaemonObservabilityDiagnostics,
} from './observability-diagnostics';
import { createDiagnosticsLog } from '@canopy/core-runtime/node/observability/diagnostics-log';
import {
  CORE_INITIATED_WORK_SOURCE_CALLER_GRANTS,
  createCoreInitiatedWorkSourceReadModule,
  createDaemonHookSourceHost,
} from '@canopy/core-runtime/node/initiated-work/daemon-hook-sources';
import {
  CORE_HOOK_CONFIG_CALLER_GRANTS,
  createDaemonHookConfig,
} from './hook-config';
import { CORE_HOOK_RUN_CALLER_GRANTS } from '@canopy/core-runtime/node/initiated-work/daemon-hook-runs';
import type { DaemonHookHostActions } from '@canopy/core-runtime/node/initiated-work/daemon-hook-queue';
import { CORE_HOOK_QUEUE_GRANTS } from '@canopy/protocol/canopy-core';
import { brandEnvPrefixesFor, createDaemonHookRunsModule } from './hook-runs';
import { createDaemonChatPluginModule } from './chat-plugins';
import {
  createDaemonHookQueueModule,
  createDaemonWatcherStoreModule,
} from './initiated-work';
import {
  activateFileAnnotationsOwnerFlip,
  CORE_ANNOTATION_READ_CALLER_GRANTS,
  CORE_ANNOTATION_WRITE_CALLER_GRANTS,
  createCoreAnnotationReadModule,
  createCoreAnnotationWriteModule,
  createDaemonAnnotationReadHost,
  isDaemonAnnotationsWriter,
  opensFileAnnotationWrites,
} from '@canopy/core-runtime/node/annotations/daemon-annotation-reads';
import { createDaemonCatalogSourceList } from './catalog-source-list';
import {
  createDaemonProviderCarryoverModule,
  type DaemonProviderCarryoverCodex,
} from './provider-carryover-module';
import {
  createDaemonSkillCatalogList,
  DAEMON_SKILL_LIST_CALLER_GRANTS,
} from './skill-catalog-reads';
import { SKILL_HOST_PEER_GRANT } from './skill-host-channel';
import {
  createDaemonSkillWriteBundle,
  daemonSkillGitHubToken,
  type DaemonSkillWriteBundle,
} from './skill-store-host';
import {
  CATALOG_READ_SELECTION_PEER_GRANT,
  createDaemonCatalogSelection,
  daemonAccountMcpRefs,
  daemonCatalogCollections,
  type InvocableChatList,
  type InvocableChatResolve,
} from './catalog-selection';
import { installWorkspaceClaudeMd } from '@canopy/core-platform/workspace-claude-md-install';
import { createDaemonMcpAccountOps } from './mcp-account-ops';
import {
  createDaemonAccountMcpRefListReader,
  readDaemonAccountMcpList,
} from './account-mcp-ref-reader';
import {
  createDaemonCatalogMaterialization,
  WORKER_CATALOG_OWNER_GRANTS,
  type DaemonCatalogMaterialization,
} from './catalog-materialization';
import {
  CORE_MANAGED_DELEGATION_CONTROL_CALLER_GRANTS,
  CORE_MANAGED_DELEGATION_HOST_OWNER_GRANTS,
  createDaemonDelegationControlModules,
  type DaemonDelegationControlOverrides,
} from './delegation-control';
import {
  createDaemonDelegationBrokerHost,
  withDaemonDelegationBrokers,
  type DaemonDelegationBrokerHost,
} from './delegation-broker-host';
import { withDaemonDelegationRepair } from './delegation-repair-host';
import { createDaemonPipelineSharedModule } from './pipeline-shared';
import { createDaemonAutomationSharedModule } from './automation-shared';
import {
  createDaemonPluginSharedModule,
  createDaemonSkillSharedModule,
} from './plugin-shared';
import {
  createDaemonPublicationCommentsModule,
  createDaemonPublicationCommentWatchModule,
} from './publication-comments';
import { createDaemonCatalogPluginPublish } from './catalog-plugin-publish';
import { createDaemonOrgProjectCatalogModule } from './org-project-catalog';
import { createDaemonOrgProjectLinksModule } from './org-project-links';
import { createDaemonSharedMultiRepoPrepareModule } from './shared-multi-repo-prepare';
import { createDaemonShareModule } from './share-resolve';
import { createDaemonChatTransferModule } from './chat-transfer-cloud';
import { createDaemonOrgMemoryFeedbackModule } from './org-memory-feedback';
import { createDaemonExternalProviderPresenceModule } from './external-provider-presence';
import { createDaemonCoworkFolderCheckModule } from './cowork-folder-check';
import { createW5DaemonMetadataBinding } from '@canopy/core-runtime/node/w5/workspace-metadata/daemon-binding';
import {
  createDaemonPluginReads,
  resolveDaemonBundledPluginsDir,
  resolveDaemonBundledSkillsDir,
} from './plugin-reads';
import {
  createDaemonCatalogCache,
  createShareAdmissionGate,
} from './catalog-cache-writes';
import { createDaemonCodexCompatDisabledHost } from './codex-compat-disabled-host';
import {
  createDaemonMcpProxyPort,
  DAEMON_MCP_PROXY_PEER_CALLER_GRANTS,
} from './mcp-proxy-port';
import { createDaemonCodexCompatGc } from './codex-compat-gc-host';
import { createDaemonCodexCompatPrepareHost } from './codex-compat-prepare-host';
import {
  DAEMON_MARKETPLACE_ADD_SELECTION,
  createDaemonMarketplaceAddHost,
  createMarketplaceMutationLock,
  defaultProviderStateRoots,
  type DaemonCatalogSourceHost,
  type MarketplaceAddLauncher,
} from './marketplace-add-host';
import {
  createDaemonPluginInstallHost,
  sweepDaemonPluginCopies,
} from './plugin-install-host';
import {
  createDaemonCatalogPluginInstallAlias,
  type DaemonCatalogInstallHost,
} from './catalog-plugin-install-alias';
import { createProviderCliLauncher } from '@canopy/core-platform/provider-cli-launcher';
import { isSea } from 'node:sea';
import { createDaemonMcpHarnessInstalls } from './mcp-harness-installs';
import { createDaemonPluginHarnessInstallHost } from './plugin-harness-install-host';
import { createDaemonInvocableInventory } from './invocable-inventory';
import {
  createDaemonCatalogCollections,
  createDaemonCollectionStore,
} from './catalog-collections';
import { createDaemonCollectionSharedModule } from './collection-shared';
import { createDaemonCatalogCollectionEntries } from './catalog-collection-entries';
import { createDaemonCatalogSourceWrites } from './catalog-source-writes';
import {
  createDaemonPackageAnalysisCloudPort,
  createDaemonPackageAnalysisModule,
} from './package-analysis';
import { createDaemonSharedArtifactSourceModule } from './shared-artifact-source';
import { CORE_CATALOG_PACKAGE_ANALYSIS_GRANT } from '@canopy/protocol/canopy-core';
import { createDaemonSourceRepositoryStar } from './integration-source-repository';
import { createDaemonIntegrationCredentialValidate } from './integration-credential-validate';
import {
  createDaemonLinearCredentialPresence,
  createDaemonLinearIssuesSearch,
} from './integration-linear-issues-search';
import { createDaemonGitHubCliLeases } from './github-cli-credential';
import { createDaemonGitHubRepositoriesModule } from './integration-github-repositories';
import type {
  LinearIntegrationPort,
  SourceRepositoryStarHost,
} from '@canopy/core-runtime/node/github';
import {
  createCoreProviderAuthModule,
  createProviderAuthStateMachine,
} from '@canopy/core-runtime/node/agent/provider-auth';
import {
  createAutomationStoreModule,
  type AutomationManageHost,
  type AutomationSchedulerHost,
} from '@canopy/core-runtime/node/automation/module';
import { createAutomationSchedulerHost } from './automation-scheduler-host';
import { createAutomationManageHost } from './automation-manage-host';
import { createDaemonAntigravityRuntime } from './antigravity-runtime';
import { createDaemonAgentProviderUsage } from './agent-provider-usage';
import { createDaemonModelHarnesses } from './model-harness-assignments';
import { createDaemonModelGatewayCatalog } from './model-gateway-catalog';
import { createDaemonOllama, type DaemonOllama } from './ollama';
import { createDaemonOpenCode, type DaemonOpenCode } from './opencode';
import {
  createDaemonCursorConnection,
  type DaemonCursorConnection,
} from './cursor-connection';
import {
  createDaemonSpeechModels,
  DAEMON_SPEECH_MODEL_CALLER_GRANTS,
  type DaemonSpeechModelsTestOptions,
} from './speech-models';
import { createDaemonEgressPolicy } from './egress-policy';
import { createDaemonCloudSpeechAvailability } from './cloud-speech-availability';
import { createDaemonCatalogBlueprints } from './catalog-blueprints';
import {
  CORE_CATALOG_CLAUDE_MODS_CALLER_GRANTS,
  createDaemonClaudeModsModule,
} from './claude-mods';
import {
  createCloudAccountTelemetrySharingPort,
  createDaemonTelemetrySharingModule,
  createInactiveTelemetrySharingCloudAccountPort,
  DAEMON_TELEMETRY_SHARING_CALLER_GRANTS,
} from './telemetry-sharing-module';
import {
  createCloudAccountUsageDataPolicyPort,
  createDaemonUsageDataPolicyModule,
  createSignedOutUsageDataPolicyCloudAccountPort,
  createInactiveUsageDataPolicyCloudAccountPort,
  createWorkspaceContextUsageDataPolicyPort,
  DAEMON_USAGE_DATA_POLICY_CALLER_GRANTS,
} from './usage-data-policy-module';
import {
  createDaemonModelGatewayDeviceUseModule,
  DAEMON_MODEL_GATEWAY_DEVICE_USE_CALLER_GRANTS,
} from './model-gateway-device-use';
import {
  createDaemonPersonalOrgLinkResolver,
  createDaemonTelemetrySyncModule,
  DAEMON_TELEMETRY_SYNC_CALLER_GRANTS,
} from './telemetry-sync/module';
import {
  createDaemonFeatureFlagModule,
  DAEMON_FEATURE_FLAG_CALLER_GRANTS,
  DAEMON_FEATURE_FLAG_READ_GRANTS,
} from './feature-flag-module';
import { createDaemonLabsExperimentsModule } from './labs-experiments-module';
import {
  createDaemonFeedbackModule,
  DAEMON_FEEDBACK_CALLER_GRANTS,
  type DaemonFeedbackWorkOwnerResolver,
} from '@canopy/core-runtime/node/feedback';
import { orgProjectLinksServiceOf } from './org-project-links';
import {
  createDaemonNotificationsModule,
  DAEMON_NOTIFICATION_CALLER_GRANTS,
} from './notifications-module';
import {
  createDaemonMcpServerRepository,
  createDaemonMcpServers,
  createDaemonUserEnvironment,
  DAEMON_MCP_SERVER_WRITE_CALLER_GRANTS,
  readDaemonMcpServerForCopy,
} from './mcp-servers';
import {
  DAEMON_RECOMMENDED_CONNECTORS_PEER_GRANT,
  createDaemonCatalogMcpCurated,
  createDaemonCuratedMcpCatalog,
  createDaemonRecommendedConnectorUseHere,
} from './catalog-mcp-curated';
import {
  createDaemonIntegrationSharedConnections,
  readFencedCloudCredentials,
} from './integration-shared-connections';
import {
  CORE_AGENT_DEFINITIONS_CALLER_GRANTS,
  createDaemonAgentDefinitions,
} from './agent-definitions';
import {
  CORE_AGENT_SHARING_CALLER_GRANTS,
  createDaemonAgentSharingModule,
} from './agent-sharing';
import {
  CORE_AGENT_DEFERRED_TOOLS_CALLER_GRANTS,
  createDaemonAgentDeferredToolsModule,
} from './agent-deferred-tools';
import {
  CORE_AGENT_PROCESS_PIDS_CALLER_GRANTS,
  createDaemonAgentProcessPids,
} from './agent-process-pids';
import { daemonCodexSeeds } from './agent-codex-reconstruction-seeds';
import { daemonClaudeWorkerRuntime } from './agent-claude-worker-runtime';
import { daemonCommandSpools } from './agent-command-spools';
import {
  createDaemonClaudeWorkerRunner,
  DAEMON_CLAUDE_WORKER_RUNNER_OWNER_GRANTS,
  type DaemonClaudeWorkerRunnerOverrides,
} from './agent-claude-worker-runner';
import { daemonSkillShareNudges } from './skill-share-nudge';
import {
  createDaemonSkillNudgeModules,
  daemonSkillSuggestions,
} from './skill-suggestions';
import {
  CORE_PULL_REQUEST_WATCH_LEDGER_CALLER_GRANTS,
  createDaemonGitHubRefreshLedgerModule,
} from './github-refresh-ledger';
import {
  CORE_PULL_REQUEST_SPLIT_MAP_CALLER_GRANTS,
  createDaemonGitHubSplitMapModule,
} from './github-split-map';
import {
  CORE_PULL_REQUEST_POLLER_CALLER_GRANTS,
  createDaemonGitHubPrPoller,
} from './github-pr-poller';
import {
  ensurePrivateLockDirectory,
  withOwnerLockFile,
} from '@canopy/core-platform/owner-lock-file';
import {
  createCoreExternalProjectLedgerModule,
  createExternalProjectLedgerStore,
} from '@canopy/core-runtime/node/external-projects/ledger-store';
import { CORE_WORKSPACE_EXTERNAL_PROJECT_LEDGER_GRANTS } from '@canopy/protocol/canopy-core';
import { composeDaemonHelperRequests } from './agent-helper-requests';
import {
  createDaemonAgentProvidersModule,
  WORKER_AGENT_PROVIDERS_CALLER_GRANTS,
  type DaemonAgentProvidersOverrides,
} from './agent-providers';
import {
  CORE_CATALOG_PLUGIN_WRITE_CALLER_GRANTS,
  createDaemonPluginWritesModule,
} from './plugin-writes';
import type { CoreCatalogPluginWriteHandlerOptions } from '@canopy/core-runtime/node/catalog/plugin-write-handlers';
import {
  readMcpRemovalPreferencesAuthority,
  type DaemonMcpRemovalPreferences,
} from '@canopy/core-runtime/node/catalog/mcp-removal-core';
import { MarketplaceProgressHub } from '@canopy/core-runtime/node/catalog/marketplace-progress';
import type { CoreCatalogPluginWriteHost } from '@canopy/core-runtime/node/catalog/plugin-write-host';
import {
  createDaemonTerminalRuntime,
  type DaemonManagedTerminalPort,
} from './terminals';
import {
  createDaemonTerminalProfileModule,
  type DaemonTerminalProfilesOverrides,
} from './terminal-profiles';
import { createDaemonPipelineModule } from './pipelines';
import {
  CORE_PIPELINE_PROJECT_CALLER_GRANTS,
  createDaemonPipelineProjectsModule,
} from './pipeline-projects';
import { createDaemonActivityBgTasksModule } from './activity-bg-tasks';
import { createDaemonActivityOutputPollingModule } from './activity-output-polling';
import { createDaemonCloneJobsModule } from './clone-jobs';
import { createDaemonWorktreeActivityModule } from './worktree-activity';
import { createDaemonWorktreeRepoEntriesLister } from './worktree-repo-entries';
import { createDaemonChatResetCheckouts } from './chat-reset-checkouts';
import {
  CORE_PIPELINE_PACKAGE_CALLER_GRANTS,
  createDaemonPipelinePackagesModule,
} from './pipeline-packages';
import { createDaemonPipelinePreferencesModule } from './pipeline-preferences';
import {
  CORE_AUTOMATION_RUN_READ_CALLER_GRANTS,
  createDaemonAutomationRunsModule,
} from './automation-runs';
import {
  CORE_PIPELINE_EXECUTION_CALLER_GRANTS,
  createDaemonPipelineExecutionReadsModule,
  loadExecutionState,
  type DaemonPipelineExecutionReadsOptions,
} from './pipeline-execution-reads';
import {
  bundledPipelinesOverride,
  productionPipelineDefinitions,
} from './pipeline-definition-production';
import {
  codeGraphGenerationReportFit,
  codeGraphReadReportFit,
} from '@canopy/core-runtime/node/code-graph';
import { createCodeGraphPreferenceSource } from '@canopy/core-runtime/node/code-graph/preferences';
import { createDaemonCodeGraphModule } from './code-graph';
import { retireCodeGraphBasesForShadowKeys } from './code-graph-workspace-base-builds';
import {
  createDaemonExecutionAccounting,
  createDaemonExecutionModule,
  DAEMON_EXECUTION_CALLER_GRANTS,
} from './execution';
import { createClosureGate, type ClosureGate } from './closure-gate';
import { refuseUnadmittedGitBridgeOrigin } from './git-bridge-admission';
import {
  createDaemonWindowAdmission,
  windowConnectionCaller,
  WINDOW_OPERATIONS,
} from './window-admission';
import {
  createDaemonWakeLock,
  createKeepAwakePreferenceSource,
} from './wake-lock';
import {
  createDaemonPreferenceDocument,
  DAEMON_PREFERENCE_CALLER_GRANTS,
  DAEMON_PREFERENCE_OWNER_GRANTS,
  PREFERENCE_ACTIVATION_READINESS_MS,
  type DaemonPreferenceDocument,
  type DaemonPreferenceLog,
  type DaemonPreferencePeer,
} from './preferences';
import type { PreferencesData } from '@canopy/protocol/preferences';
import {
  createDaemonConfigUpdateModule,
  DAEMON_CONFIG_UPDATE_CALLER_GRANTS,
} from './config-update-module';
import { createDaemonGitExecutableSelectModule } from './git-executable-select-module';
import { sealClosure } from './seal-closure';
import {
  composeDaemonOwnerProof,
  createSpawnOwnerEpoch,
  type SpawnOwnerEpoch,
} from './spawn-owner-epoch';
import { createDaemonTrashServices } from './native-trash';
import {
  createDaemonDirectoryInputs,
  type DaemonDirectoryInputs,
  type DaemonDirectoryInputsOptions,
} from './directory-inputs';
import { createDaemonEnvironmentConfigModule } from './environment-config';
import {
  CLOUD_ACCOUNT_AUTHORITY_COMPOSITION_SELECTED,
  createDaemonCloudAccountServices,
  hasCloudAccountCredential,
  readCloudAccountAccess,
  withCloudAccountRejection,
  type CloudAccountSessionProbe,
  type DaemonCloudAccountServices,
  type DaemonCloudEndpoint,
} from '@canopy/core-runtime/node/cloud-account/daemon';
import type { CreateDaemonW5Host, DaemonW5Host } from './w5-host';
import {
  createDaemonWorkerSupervisor,
  daemonWorkerCommand,
  type DaemonWorkerCommand,
  type DaemonWorkerRestartPolicy,
  type DaemonWorkerStatus,
} from './worker-supervisor';
import {
  DAEMON_W5_HOST_SERVICE,
  type DaemonW5HostUnavailableReason,
  unavailableDaemonW5HostService,
} from './w5-host-health';
import {
  DAEMON_AGENT_HOST_SERVICE,
  type DaemonAgentHostUnavailableReason,
  unavailableDaemonAgentHostService,
} from './agent-host-health';
import type { CreateDaemonAgentHost, DaemonAgentHost } from './agent-host';
import {
  createDaemonAgentWorker,
  isNativeClaudeModel,
  type DaemonAgentHelperWorker,
  type DaemonAgentWorker,
} from './agent-host-worker';
import { createDaemonChatBotArchiveStates } from './chat-bot-archive-state';
import {
  DAEMON_CHAT_HOST_SEAMS,
  createDaemonChatHostFactory,
} from './chat-host';
import { daemonChatFileRoots, daemonChatTurnCwd } from './chat-host-file-roots';
import { createDaemonChatTurnEnd } from './chat-host-messaging';
import {
  createDaemonChatTurnAttempts,
  type DaemonChatTurnAttempts,
} from './chat-turn-launch';
import {
  createDaemonChatTurnFacts,
  createDaemonHostedClaudeFacts,
} from './chat-turn-facts';
import { createDaemonChatTurnHandoffs } from './chat-turn-handoff';
import { daemonChatTurnParking } from './chat-turn-ownership';
import {
  DAEMON_CHAT_LIFECYCLE_MODULE,
  DAEMON_CHAT_LIFECYCLE_PEER_GRANTS,
} from './chat-host-lifecycle';
import {
  DAEMON_CHAT_SCOPE_MODULE,
  DAEMON_CHAT_SCOPE_PEER_GRANTS,
} from './chat-host-scope';
import {
  DAEMON_CHAT_EVENTS_ALL_READ_GRANT,
  DAEMON_CHAT_EVENTS_PEER_GRANTS,
  isDaemonWorkflowChatScope,
} from './chat-host-events';
import { createDaemonAgentTurnModule } from './agent-turn-runs';
import { createDaemonCanopyToolServer } from './canopy-tool-server';
import {
  createDaemonHelperHost,
  type DaemonHelperHost,
} from './agent-helper-runs';
import {
  DAEMON_CHAT_TURN_FRAME_CALLER_GRANTS,
  guardChatTurnFrameReads,
} from './chat-turn-frame-reads';
import { AgentSessionEventHub } from '@canopy/core-runtime/node/agent/session-events';
import {
  createTurnModelPolicyCheck,
  toIsModelBlocked,
} from '@canopy/core-runtime/node/agent/turn-model-policy';
import {
  LIVE_SHARE_COMMENT_GRANTS,
  LIVE_SHARE_HOST_GRANTS,
  SESSION_EVENTS_OWNER,
} from '@canopy/protocol/canopy-core';
import { createDaemonLiveShareHostModules } from './live-share-host';
import {
  createLiveShareCommentStore,
  createLiveShareQuotes,
} from '@canopy/core-runtime/node/live-share';
import type { TurnLaunchReferencePort } from '@canopy/core-runtime/node/agent/turns';
import {
  createRefusingDaemonAgentRunWorkers,
  type DaemonAgentRunWorkers,
} from './chat-host-turns';
import { createDaemonOperationLedgerFailures } from './operation-ledger-health';
import { createDaemonExecutionSampleFailures } from './execution-health';
import {
  isDaemonLeaseBoundOperation,
  isDaemonSameKeyFencedOperation,
} from './route-registry';
import {
  createDaemonTerminalSettingsModule,
  DAEMON_TERMINAL_SETTINGS_CALLER_GRANTS,
} from './terminal-settings-module';

const HEALTH = 'core.runtime.health.get';
// CAN-10106: migrated desktop features hold separate leases alongside
// renderer, CLI and owner clients. Bound the control endpoint independently
// of the worker and recovery endpoints.
const DAEMON_MAX_LIVE_CLIENTS = 96;
// Rides out a launcher briefly holding the startup claim (about 1.5 s in all).
const CLOSE_ATTEMPTS = 5;
const CLOSE_BACKOFF_MS = 100;
// Bounds a code-graph worktree's `git-dir` probe.
const GIT_PROBE_TIMEOUT_MS = 30_000;

// Bounds the hosted repository add's `git-dir` probe.
const REPOSITORY_PROBE_TIMEOUT_MS = 30_000;

// Widened on purpose: one more literal in connectionCaller's grant list
// makes the inferred union too complex for TypeScript (TS2590).
const MEMORY_DESKTOP_PEER_WRITE_GRANTS: Readonly<
  CanopyCallerDescriptor['grants']
> = [...CORE_MEMORY_SNAPSHOT_RESTORE_CALLER_GRANTS, MEMORY_SYNC_GRANT];
// Widened for the same reason (CAN-9912 L6).
const GITHUB_REPOSITORIES_PEER_GRANTS: Readonly<
  CanopyCallerDescriptor['grants']
> = [CORE_INTEGRATION_GITHUB_REPOSITORIES_GRANT];
// CAN-9912 L6: the GitHub CLI status read, widened likewise.
const GITHUB_CLI_STATUS_PEER_GRANTS: Readonly<
  CanopyCallerDescriptor['grants']
> = [CORE_INTEGRATION_GITHUB_CLI_STATUS_GRANT];

/**
 * Every authenticated peer proved the owner-only token, so it is the same OS
 * user. Clients get runtime reads, their own lease, filesystem reads and Git
 * reads (`worker.git.read`, CAN-4729: a same-user peer can already run Git as
 * that user); the control plane serves the reads only while the connection
 * holds its lease. No peer gets `worker.git.write`.
 * Where the daemon serves terminals (CAN-5088), they also get
 * `worker.terminal.read` and `.write`, lease-bound the same way: a same-user
 * peer can already start any process as that user. Where it serves the code
 * graph (CAN-5089), they get `worker.codeGraph.read` and `.write` the same
 * way: a same-user peer can already read and write the graph files. With
 * either they also get `core.execution.read` (CAN-5627, CAN-5690): the
 * daemon's process sample, pressure and family counts, which a same-user
 * peer can already read from the process table.
 * Where it serves scripts (CAN-5087), they get `worker.script.execute` and
 * `.read` the same way: a same-user peer can already start any process as
 * that user, with any environment, and read the run logs under the data
 * root. With scripts alone they also get `core.execution.read`.
 * Where it serves workflows (CAN-5086), they get `worker.pipeline.read` and
 * `.write` the same way: a same-user peer can already run any command as
 * that user, and the daemon runs only launches whose paths lie in the
 * worktree and data roots it serves. No peer gets `worker.pipeline.host`
 * here: only `ownerConnectionCaller` does, for the connection that proved
 * the owner secret (CAN-5771).
 * Where compiled ownership makes the daemon the operation ledger's writer
 * (CAN-5092), they get `core.operation.read` and `.cancel` the same way, as
 * every Electron main client holds them: a same-user peer can already read
 * and write the ledger file. A first read is not read-only: it opens the
 * ledger, runs compaction and reconciles interrupted work. `requestedBy`
 * names the principal, so a cancel cannot yet be attributed to one client.
 * Builds compose it on every platform (`DAEMON_OPERATION_LEDGER_PLATFORMS`),
 * where Electron main's operation list reads use it (CAN-9238). The grants a
 * peer asks for are not narrowed here: one asking for the read grant alone
 * still gets both.
 * Where the trusted seam makes the daemon the definitions' writer (CAN-5092
 * S1b), they get `core.pipeline.read` and `.write` the same way, as the
 * desktop window and the CLI hold them: a same-user peer can already read
 * and write the definition files. Never `core.pipeline.ownerRead`. No
 * production build composes it.
 * Every peer gets `core.client.window.issue` (CAN-8039): a ticket admits a
 * window narrower than the peer that issued it, so it escalates nothing.
 */
const DAEMON_SKILL_PEER_CALLER_GRANTS: Readonly<
  CanopyCallerDescriptor['grants']
> = [...DAEMON_SKILL_LIST_CALLER_GRANTS, SKILL_HOST_PEER_GRANT];

export function connectionCaller(
  { connectionId, lease, peer, window }: CanopyControlConnectionIdentity,
  authorityId: string,
  /**
   * W5 host only: W6g's record port, W5e's `core.events`, the
   * `core.workspace.*` metadata commands' `core.workspace.write` (W7a-3) and
   * the workspace and worktree list and get reads (CAN-8350). Any same-user
   * peer gets them (tracked debt before W15).
   */
  w5Grants: Readonly<CanopyCallerDescriptor['grants']>,
  /** Where this daemon serves terminals (CAN-5088). */
  terminalGrants: Readonly<CanopyCallerDescriptor['grants']>,
  /** Where this daemon serves the code graph (CAN-5089). */
  codeGraphGrants: Readonly<CanopyCallerDescriptor['grants']>,
  /** Where this daemon serves scripts (CAN-5087). */
  scriptGrants: Readonly<CanopyCallerDescriptor['grants']>,
  /** Where this daemon serves workflows (CAN-5086). */
  pipelineGrants: Readonly<CanopyCallerDescriptor['grants']>,
  /** Where this daemon accounts terminal or graph hosts (CAN-5627, CAN-5690). */
  executionGrants: Readonly<CanopyCallerDescriptor['grants']>,
  /** Where compiled ownership makes this daemon the operation ledger's writer (CAN-5092). */
  operationGrants: Readonly<CanopyCallerDescriptor['grants']>,
  /** Where the trusted seam makes this daemon the definitions' writer (CAN-5092). */
  definitionGrants: Readonly<CanopyCallerDescriptor['grants']>,
  /**
   * Cloud account grants; the trusted one reaches only the launching
   * desktop's proven peer (CAN-6997). Never inferred from interfaceKind.
   */
  cloudAccountGrants: Readonly<CanopyCallerDescriptor['grants']>,
  /** Where the rows make this daemon the preferences writer (CAN-8106). */
  preferenceGrants: Readonly<CanopyCallerDescriptor['grants']>,
  /** Where the W5 host serves the worktree hook pause (CAN-8885). */
  hookPauseGrants: Readonly<CanopyCallerDescriptor['grants']>,
  /**
   * Where the W5 host serves the hook settings save (CAN-4413) and the
   * conversion to single-repo (CAN-9912): their peer-only markers.
   */
  hookSettingsGrants: Readonly<CanopyCallerDescriptor['grants']>,
  /** Where the rows make this daemon file_annotations' writer (CAN-4735). */
  annotationWriteGrants: Readonly<CanopyCallerDescriptor['grants']> = [],
  /** Where a composed agent host installs modules (CAN-6995 S7b-1). */
  chatReadGrants: Readonly<CanopyCallerDescriptor['grants']> = [],
  /** Where the chat host publishes turn frames on core.events (CAN-9909). */
  chatTurnFrameGrants: Readonly<CanopyCallerDescriptor['grants']> = [],
  /** Where the W5 host serves the retention save (CAN-9912). */
  retentionGrants: Readonly<CanopyCallerDescriptor['grants']> = [],
  /** Where the bundled daemon serves workspace instructions updates (CAN-9912). */
  workspaceInstructionsWriteGrants: Readonly<
    CanopyCallerDescriptor['grants']
  > = [],
  /**
   * Shared plugins and workflows use the same proven desktop peer for their
   * peer-only read and write grants.
   */
  sharedCloudGrants: Readonly<CanopyCallerDescriptor['grants']> = [],
  pluginDefaultsGrants: Readonly<CanopyCallerDescriptor['grants']> = [],
  /** Where a composed agent host registers `core.search.query` (CAN-9199 S13). */
  chatSearchGrants: Readonly<CanopyCallerDescriptor['grants']> = [],
  /**
   * Where the chat host composes the lifecycle writes (CAN-9199 S20) and the
   * scope deletion fence's `core.chat.host` (CAN-9199 S27a).
   */
  chatLifecycleGrants: Readonly<CanopyCallerDescriptor['grants']> = [],
  /** Where the W5 host serves desktop-peer repository adds (CAN-9912). */
  repositoryAddGrants: Readonly<CanopyCallerDescriptor['grants']> = [],
  /** Where the W5 host serves the Cowork settings save (CAN-9912). */
  coworkSettingsGrants: Readonly<CanopyCallerDescriptor['grants']> = [],
  /** Where the daemon hosts hooks configuration and pause settings (CAN-9909). */
  hookConfigGrants: Readonly<CanopyCallerDescriptor['grants']> = [],
  /** Where the daemon serves `core.config.update` (CAN-9905). */
  configUpdateGrants: Readonly<CanopyCallerDescriptor['grants']> = [],
  /** Where the chat host serves `core.chat.events`: the scope-`all` marker (CAN-9199 S26). */
  chatEventsPeerGrants: Readonly<CanopyCallerDescriptor['grants']> = [],
  /** Where the bundled worker owns the plugin catalog documents (CAN-9911 T03). */
  catalogCacheGrants: Readonly<CanopyCallerDescriptor['grants']> = [],
  /** Where the daemon serves terminal settings (CAN-9905). */
  terminalSettingsGrants: Readonly<CanopyCallerDescriptor['grants']> = [],
  /**
   * Where this daemon composes hosted Collection sharing (CAN-9911 T04): its
   * peer-only read and write grants.
   */
  collectionSharedGrants: Readonly<CanopyCallerDescriptor['grants']> = [],
  /** Where this daemon composes Claude Mod admission controls (CAN-9911). */
  claudeModsGrants: Readonly<CanopyCallerDescriptor['grants']> = [],
  /** Where this daemon serves `core.config.telemetrySharing.enable` (CAN-9905 / CAN-6997). */
  telemetrySharingGrants: Readonly<CanopyCallerDescriptor['grants']> = [],
  /**
   * Where this daemon runs the feature flag evaluator (CAN-9905): the read
   * grant every caller gets, and the desktop grant only the launching
   * desktop's proven peer gets.
   */
  featureFlagGrants: {
    readonly read: Readonly<CanopyCallerDescriptor['grants']>;
    readonly desktop: Readonly<CanopyCallerDescriptor['grants']>;
  } = { read: [], desktop: [] },
  /**
   * CAN-10238 CF-0r: `core.vault.executionRead`, the q-10 (a) execution
   * read, for the launching desktop's proven peer only. Production composes
   * it with the execution read module (CAN-9910); every call stays lease-bound
   * (CAN-10311) and answers custodyLegacy until a family's custody switch.
   */
  executionReadGrants: Readonly<CanopyCallerDescriptor['grants']> = [],
  /**
   * CAN-10293: `core.vault.seed`, the generic family seed, where this daemon
   * composes it: the environments (CAN-10295) and, on Windows, the device-key
   * mirror (CAN-5865), which also needs the spawn owner epoch.
   */
  vaultSeedGrants: Readonly<CanopyCallerDescriptor['grants']> = [],
): CanopyCallerDescriptor {
  return {
    principalId: CANOPY_DAEMON_LEASED_PRINCIPAL_ID,
    clientInstanceId: lease?.clientInstanceId ?? connectionId,
    authorityId,
    // Informational only; an unleased connection has not declared its kind.
    interfaceKind: lease?.interfaceKind ?? 'daemon',
    grants: [
      'core.runtime.read',
      'core.client.manage',
      CORE_CLIENT_WINDOW_GRANTS.issue,
      // D-V6-3: every token holder gets metadata reads, never vault writes.
      'core.vault.read',
      // q-20: every daemon token holder may save integration credentials.
      'core.integration.write',
      // CAN-9905: Linear issue search for the launching desktop's proven peer.
      ...(peer && window === null
        ? [CORE_INTEGRATION_LINEAR_ISSUES_SEARCH_GRANT]
        : []),
      'worker.filesystem.read',
      // CAN-4730 E2-4: writes still pass the owner's mutation fence first.
      'worker.filesystem.write',
      // CAN-4729: Git reads, lease-bound like the filesystem reads.
      WORKER_GIT_GRANTS.read,
      // CAN-4731: the Git writes, each past the owner's mutation fence, only
      // for the launching desktop's proven peer. The worker sees every caller
      // as the core, so this grant is the only place CAN-4108 Q8's
      // desktop-only rule holds: the bridge, Portal, the CLI and renderer
      // windows get none.
      ...(peer && window === null ? [WORKER_GIT_GRANTS.write] : []),
      // CAN-9912 Ruling 14:10: only that peer may name the paired Remote
      // Control device a routed file revert is for (git-bridge-admission.ts).
      ...(peer && window === null ? [WORKER_GIT_GRANTS.bridgeOrigin] : []),
      // CAN-9912: and the paired device a routed save or file-tree create is
      // for, under the same admission (git-bridge-admission.ts).
      ...(peer && window === null
        ? (['worker.filesystem.bridgeOrigin'] as const)
        : []),
      // CAN-9221: worktree create's checkout add, past the same fence and the
      // per-repository Git chain, only for the launching desktop's proven
      // peer. The guard refuses remove and prune, which no peer sends yet.
      ...(peer && window === null ? [WORKER_GIT_GRANTS.worktreeWrite] : []),
      // CAN-8885: the worktree hook pause, past the same mutation fence, only
      // for the launching desktop's proven peer. The instruction guard keeps
      // the grant to DAEMON_PEER_WORKTREE_WRITE_OPERATIONS.
      ...(peer && window === null ? hookPauseGrants : []),
      // CAN-4413: the hook settings save takes a context main captured, so
      // only the launching desktop's proven peer gets the marker the hosted
      // module requires; core.workspace.write alone does not reach it.
      ...(peer && window === null ? hookSettingsGrants : []),
      // CAN-9905: terminal settings update (core.config.write), only for the
      // launching desktop's proven peer; get uses core.config.read from preferenceGrants.
      ...(peer && window === null ? terminalSettingsGrants : []),
      // CAN-9909: hooks configuration reads, saves, deletes, and worktree
      // pauses over this root's W5 manifests and worktrees, only for the
      // launching desktop's proven peer (never renderer windows or non-peers).
      ...(peer && window === null ? hookConfigGrants : []),
      // CAN-9912: the retention save stamps every worktree's activity, so
      // only the launching desktop's proven peer gets the marker the hosted
      // module requires; core.workspace.write alone does not reach it.
      ...(peer && window === null ? retentionGrants : []),
      // CAN-9912: desktop-peer repository add accepts main's selected local
      // path in host-reserved metadata, so only the launching desktop's proven
      // peer gets its marker; core.workspace.write alone does not reach it.
      ...(peer && window === null ? repositoryAddGrants : []),
      // CAN-9912: the Cowork settings save derives preset plugin defaults and
      // relies on main's pre-decision host effects, so only the launching
      // desktop's proven peer gets the marker the hosted module requires;
      // core.workspace.write alone does not reach it.
      ...(peer && window === null ? coworkSettingsGrants : []),
      // CAN-9911 T03: plugin catalog and cache index publication, only for
      // the launching desktop's proven peer. Windows, the bridge, Portal and
      // the CLI never publish the catalog.
      ...(peer && window === null ? catalogCacheGrants : []),
      ...(peer && window === null ? pluginDefaultsGrants : []),
      // CAN-9905: `core.config.update`, only for the launching desktop's
      // proven peer; `core.config.read` is already in preferenceGrants.
      ...(peer && window === null ? configUpdateGrants : []),
      // CAN-9905 / CAN-6997: `core.config.telemetrySharing.enable`, only for
      // the launching desktop's proven peer (never ordinary peers or windows).
      ...(peer && window === null ? telemetrySharingGrants : []),
      // CAN-9905: `core.config.usageDataPolicy.get`, only for the launching
      // desktop's proven peer when preferences are daemon-hosted.
      ...(peer && window === null && preferenceGrants.length > 0
        ? DAEMON_USAGE_DATA_POLICY_CALLER_GRANTS
        : []),
      // CAN-9913: `core.config.modelGatewayDeviceUse.{get,set}`, only for the
      // launching desktop's proven peer when preferences are daemon-hosted.
      ...(peer && window === null && preferenceGrants.length > 0
        ? DAEMON_MODEL_GATEWAY_DEVICE_USE_CALLER_GRANTS
        : []),
      // Detected-plan list reads, served from this root's files.
      ...CORE_PLAN_DETECTED_CALLER_GRANTS,
      // CAN-9910: detected-plan scans and updates, this root's files' only
      // writer, only for the launching desktop's proven peer, which sends
      // every one; windows and other peers are refused.
      ...(peer && window === null
        ? CORE_PLAN_DETECTED_WRITE_CALLER_GRANTS
        : []),
      // CAN-9912: worktree summary and tracked base branch reads, served from
      // this root's files. Adds core.summary.read, core.worktree.baseBranch.read,
      // and core.worktree.read only for the launching desktop's proven peer
      // (matching CAN-4098 and CAN-8939). All five daemon worktree read ops
      // (core.summary.get, core.worktree.summary.get, core.worktree.summary.batchGet,
      // core.worktree.baseBranch.get, core.worktree.repoEntries.list) require a
      // desktop-peer-only grant and stay absent from ordinary peer manifests even
      // when W5 is composed. core.worktree.repoEntries.read names local checkout
      // paths, so windows, other peers and Remote Control never get it.
      ...(peer && window === null ? CORE_WORKTREE_READ_CALLER_GRANTS : []),
      // CAN-9910: summary regeneration and manual refresh trigger a charged
      // helper call via the desktop owner; only the launching desktop's proven
      // peer gets core.summary.write (never windows or ordinary peers).
      ...(peer && window === null ? CORE_SUMMARY_WRITE_CALLER_GRANTS : []),
      // CAN-9912: destructive lifecycle journal inspection, only for the
      // launching desktop's proven peer (never renderer windows or ordinary
      // peers; main holds withSharedLifecycleJournalAccess around it).
      ...(peer && window === null
        ? [destructiveJournal.W5_DESTRUCTIVE_JOURNAL_GRANTS.read]
        : []),
      // CAN-9912: read-only worktree activity entities (plans, scripts, hooks,
      // local workflows, summary), served from this root's files only for the
      // launching desktop's proven peer on macOS, Linux, and Windows.
      ...(peer && window === null ? CORE_WORKTREE_ACTIVITY_CALLER_GRANTS : []),
      // CAN-9912: activity output polling, background task controls/reads, and
      // clone jobs, served only for the launching desktop's proven peer.
      ...(peer && window === null ? CORE_ACTIVITY_CALLER_GRANTS : []),
      ...(peer && window === null ? CORE_CLONE_JOB_CALLER_GRANTS : []),
      // CAN-9905: default panel layout templates and per-worktree layout mode
      // persistence, served only for the launching desktop's proven peer.
      ...(peer && window === null ? CORE_PANEL_LAYOUT_CALLER_GRANTS : []),
      // CAN-9910: script actions sole writer, scanner and event stream, served
      // only for the launching desktop's proven peer on macOS, Linux and Windows.
      ...(peer && window === null ? CORE_SCRIPT_ACTIONS_CALLER_GRANTS : []),
      // CAN-9912: the add-repository local reads (default clone folder, its
      // checkouts, clone destination probe, a checkout's canopy.json) name
      // any local path, so only the launching desktop's proven peer gets them.
      ...(peer && window === null
        ? CORE_WORKSPACE_LOCAL_REPOSITORY_CALLER_GRANTS
        : []),
      // CAN-4109: pull request get, list and mergeQueue.get, read from GitHub
      // under the daemon's own github-api lease, limited to those reads'
      // documents. Unlike the file reads, this lets a same-user peer use the
      // stored GitHub credential for those reads (security read).
      CORE_PULL_REQUEST_GRANTS.read,
      // CAN-4109 E1 + CAN-9912: pull request lifecycle writes (create, update,
      // merge, close, reopen) under the daemon's github-api-write lease, only
      // for the launching desktop's proven peer, as the Git writes above.
      // CAN-9912: the peer also sends metadata writes. The instruction guard
      // confines core.pullRequest.write to labels and reviewer requests;
      // refresh, alignBase and review publishing stay unavailable.
      ...(peer && window === null
        ? [
            CORE_PULL_REQUEST_GRANTS.lifecycleWrite,
            CORE_PULL_REQUEST_GRANTS.write,
          ]
        : []),
      // CAN-9912 L6: the GitHub repository listing, read with the stored PAT
      // or the `gh` sign-in, only for the launching desktop's proven peer,
      // as the pull request reads' `gh` fallback is.
      ...(peer && window === null ? GITHUB_REPOSITORIES_PEER_GRANTS : []),
      // CAN-9912 L6: the bundled `gh auth status` read behind
      // settings:github-cli-status, only for the launching desktop's proven
      // peer; windows, the CLI, the bridge and other peers never get it.
      ...(peer && window === null ? GITHUB_CLI_STATUS_PEER_GRANTS : []),
      ...terminalGrants,
      ...codeGraphGrants,
      ...scriptGrants,
      // Workspace instruction reads, served from this root's files (CAN-8801),
      // and updates for the launching desktop's proven peer (CAN-9912).
      ...CORE_WORKSPACE_INSTRUCTIONS_CALLER_GRANTS,
      ...(peer && window === null ? workspaceInstructionsWriteGrants : []),
      // Hook source reads, served from this root's files (CAN-9076).
      ...CORE_INITIATED_WORK_SOURCE_CALLER_GRANTS,
      // CAN-3166: hook runs execute user-configured shell commands and stream
      // live output, so only the launching desktop's proven peer receives
      // these narrow grants — never windows, never unleased connections.
      ...(peer && window === null ? CORE_HOOK_RUN_CALLER_GRANTS : []),
      // CAN-9910 S1: project workflow discovery and its share-link catalog,
      // whose only writer is this daemon, for the launching desktop's proven
      // peer alone; windows and other peers are refused.
      ...(peer && window === null ? CORE_PIPELINE_PROJECT_CALLER_GRANTS : []),
      // Annotation reads, served from this root's files (CAN-4735).
      ...CORE_ANNOTATION_READ_CALLER_GRANTS,
      // CAN-9910 S6: pipeline package installs/readiness reads and dismissals
      // store, only for the launching desktop's proven peer; windows and other
      // peers are refused.
      ...(peer && window === null ? CORE_PIPELINE_PACKAGE_CALLER_GRANTS : []),
      // CAN-9910 P1a: pipeline model alias choices, the same way.
      ...(peer && window === null
        ? Object.values(PIPELINE_PREFERENCE_GRANTS)
        : []),
      // CAN-4098: archived container lists, served from this root's files,
      // only for the launching desktop's proven peer, as Electron main routes
      // them; other peers, windows included, are refused.
      ...(peer && window === null ? CORE_ARCHIVE_LIST_CALLER_GRANTS : []),
      // CAN-9231: cost scope, chat and workflow run reads, the same way:
      // only the launching desktop's proven peer, which routes them; windows
      // are refused.
      ...(peer && window === null ? CORE_COST_READ_CALLER_GRANTS : []),
      // CAN-9905 LG-2a: the Agent Ledger store call and journals, only for
      // the launching desktop's proven peer, whose engine still runs in
      // Electron main; windows, the relay and other peers are refused.
      ...(peer && window === null ? CORE_LEDGER_STORE_CALLER_GRANTS : []),
      // CAN-9905 LG-3a: the Ledger operations main forwards with each
      // caller's binding, and the host channel, the same way.
      ...(peer && window === null ? CORE_LEDGER_CALLER_GRANTS : []),
      // CAN-9905: observability audit list, usage and tab summary reads, the same way:
      // only the launching desktop's proven peer, which routes them; windows
      // and other peers are refused.
      // CAN-9905: the diagnostics log's appends and worktree purge, the same way.
      ...(peer && window === null
        ? [
            ...CORE_OBSERVABILITY_READ_CALLER_GRANTS,
            ...CORE_OBSERVABILITY_DIAGNOSTICS_CALLER_GRANTS,
          ]
        : []),
      // CAN-8939: the review read, from this root's records and Git, only
      // for the launching desktop's proven peer, which Electron main routes
      // its windows' reads through: the patch may lazily fetch with the
      // user's own Git credentials. Windows and other peers are refused.
      ...(peer && window === null ? CORE_REVIEW_READ_CALLER_GRANTS : []),
      // CAN-4735: annotation writes, likewise only for that proven peer,
      // which Electron main writes through.
      ...(peer && window === null ? annotationWriteGrants : []),
      // The plugin cache's source list, read without a reader lease (CAN-9057).
      CATALOG_GRANTS.read,
      // CAN-10223: forced MCP removal and its confirm step, for every caller
      // that may read removal state: no per-client gate (Mike, q-9 option
      // b). A non-desktop caller's force leaves the MCP OAuth tokens
      // Electron main holds until CAN-10239 moves them here. A ticketed
      // window still never negotiates either: window admission keeps only
      // its terminal and lease grants and operations, as for every catalog
      // operation.
      MCP_REMOVAL_GRANT,
      // CAN-3166 S11a: MCP server config writes and health/connection probes,
      // granted only to the launching desktop's proven peer, never windows.
      ...(peer && window === null ? DAEMON_MCP_SERVER_WRITE_CALLER_GRANTS : []),
      // CAN-9911 S12: narrow grants for the three daemon-served MCP account
      // reads (get, list, tools.listUpstream) and writes (remove, disconnect,
      // tools.set). They run under the daemon's cloud credential, so only the
      // launching desktop's proven peer holds them — never unproven peers,
      // never windows, and never core.catalog.write.
      ...(peer && window === null
        ? [CATALOG_GRANTS.mcpAccountRead, CATALOG_GRANTS.mcpAccountWrite]
        : []),
      // Shared plugins and workflows require the launching desktop peer.
      // Each operation runs under
      // the daemon's cloud credential, and the organization guard
      // (assertResourceContext) lives in Electron main, so windows, the CLI,
      // the bridge, Portal and other same-user peers get neither grant.
      ...(peer && window === null ? sharedCloudGrants : []),
      // CAN-10120: the live-share host's grant list and its relay transport
      // adapter's viewer reads. Only the launching desktop's proven peer
      // holds the relay socket and the relay's attestation, so windows, the
      // CLI, the bridge, Portal and other peers never get either grant.
      ...(peer && window === null
        ? [LIVE_SHARE_HOST_GRANTS.owner, LIVE_SHARE_HOST_GRANTS.transport]
        : []),
      // CAN-10119: live share comments, the viewer's (transport) and the
      // owner's (reads, deletes, the quote an owner's Send attaches). The
      // same proven peer alone holds them.
      ...(peer && window === null
        ? [LIVE_SHARE_COMMENT_GRANTS.owner, LIVE_SHARE_COMMENT_GRANTS.transport]
        : []),
      // CAN-3166 S14: provider connector reads run on macOS, Linux and Windows
      // for non-window same-user peers; windows never get it. CAN-4706: the
      // saved model harness overrides read the same way, so the desktop CLI
      // reads them through the daemon (one spread, grant union limit).
      ...(window === null
        ? [
            MCP_PROVIDER_CONNECTOR_READ_GRANT,
            CORE_MODEL_HARNESS_ASSIGNMENTS_READ_GRANT,
          ]
        : []),
      // CAN-3166 S14: MCP harness install records, only for the launching
      // desktop's proven peer, which routes them; windows, the CLI, the bridge
      // and other peers never get it.
      ...(peer && window === null ? [MCP_HARNESS_INSTALL_GRANT] : []),
      // CAN-9911: desktop invocable inventory cache reads, rebuilds and
      // selection resolution; only the launching desktop's proven peer gets
      // this grant so renderer windows, CLI, bridge, and other peers are refused.
      ...(peer && window === null
        ? [CORE_CATALOG_INVOCABLE_INVENTORY_GRANT]
        : []),
      // CAN-9911: sole-owner capability & pipeline package analysis registry;
      // only the launching desktop's proven non-window peer holds this grant.
      ...(peer && window === null ? [CORE_CATALOG_PACKAGE_ANALYSIS_GRANT] : []),
      // CAN-9911: Claude Mod admission controls, only when preferences are
      // composed and only for the launching desktop's proven peer; windows,
      // the CLI, the bridge, Portal and ordinary peers never get them.
      ...(peer && window === null ? claudeModsGrants : []),
      // CAN-9905: the core view of the feature flags for every caller (as the
      // web core serves it); targeting publish, context refresh, retry and the
      // whole-state desktop scope only for the launching desktop's proven
      // peer (Electron main mirrors it). Windows keep their own allowlist.
      ...featureFlagGrants.read,
      ...(peer && window === null ? featureFlagGrants.desktop : []),
      // CAN-10238 CF-0r: the execution read returns material, so only the
      // launching desktop's proven peer may ever hold it; windows, the CLI,
      // the bridge, Portal and ordinary peers never do.
      ...(peer && window === null ? executionReadGrants : []),
      // CAN-10293: a seed carries a family's secret material, so only the
      // launching desktop's proven peer, the one sender, may hold it; windows,
      // the CLI, the bridge, Portal and ordinary peers never do.
      ...(peer && window === null ? vaultSeedGrants : []),
      // CAN-9911 T02: the local Collection store, only for the launching
      // desktop's proven peer, which keeps every authorization decision and
      // routes it; windows, the CLI, the bridge and other peers never get it.
      // CAN-9911 T04: hosted Collection sharing runs under the daemon's cloud
      // credential and writes share links into the store, and the resource
      // context guard lives in Electron main: only the launching desktop's
      // proven peer gets either grant, never windows, the CLI, the bridge,
      // Portal or other same-user peers.
      // CAN-9907: likewise the source repository star with the bundled `gh`
      // (one spread: another conditional exceeds the grant union's limit).
      ...(peer && window === null
        ? [
            CATALOG_COLLECTION_STORE_GRANT,
            ...collectionSharedGrants,
            'core.integration.star' as const,
            // Native provider auth state belongs to this same desktop peer.
            CORE_PROVIDER_AUTH_GRANT,
          ]
        : []),
      // CAN-9905: model harness overrides, only for the launching desktop's
      // proven peer, which keeps the assignment policy; windows, the CLI,
      // the bridge and other peers never get it. Likewise the notification
      // policy and campaign config main mirrors (one spread, grant limit).
      ...(peer && window === null
        ? [
            CORE_MODEL_HARNESS_OVERRIDES_GRANT,
            ...DAEMON_NOTIFICATION_CALLER_GRANTS,
            ...DAEMON_FEEDBACK_CALLER_GRANTS,
          ]
        : []),
      // CAN-9910: the automations store writer and the run archive reads,
      // only for the launching desktop's proven peer, which keeps the
      // scheduler, IPC and resource context checks.
      ...(peer && window === null
        ? ([
            AUTOMATION_STORE_GRANT,
            // CAN-9910 W611: the Automations page's list and writes.
            AUTOMATION_MANAGE_GRANT,
            WATCHER_STORE_GRANT,
            CORE_INITIATED_WORK_WATCHER_GRANTS.read,
            CORE_INITIATED_WORK_WATCHER_GRANTS.write,
            CHAT_PLUGIN_WRITE_GRANT,
            ...CORE_AUTOMATION_RUN_READ_CALLER_GRANTS,
          ] as const)
        : []),
      // CAN-9909: the AI Gateway model catalog, only for the launching
      // desktop's proven peer, which applies it to its model registry;
      // windows, the CLI, the bridge and other peers never get it.
      ...(peer && window === null ? [CORE_MODEL_GATEWAY_CATALOG_GRANT] : []),
      // CAN-9909 P1: the local Ollama server, only for the launching
      // desktop's proven peer, which keeps the file dialog, the window
      // broadcasts and the build gate; windows, the CLI, the bridge and other
      // peers never get it.
      ...(peer && window === null ? [CORE_OLLAMA_GRANT] : []),
      // CAN-9909: the Cursor connection, only for the launching desktop's
      // proven peer, which keeps the windows, the local browser and the model
      // registry; windows, the CLI, the bridge and other peers never get it.
      ...(peer && window === null ? [CORE_CURSOR_CONNECTION_GRANT] : []),
      // CAN-9909: the managed OpenCode connection, only for the launching
      // desktop's proven peer, which keeps the window that owns each setup,
      // the Remote Control sign-in guards and its live runtime leases;
      // windows, the CLI, the bridge and other peers never get it.
      ...(peer && window === null ? [CORE_OPENCODE_GRANT] : []),
      // CAN-9909: speech recognition and voice synthesis model store under
      // `<dataRoot>/dictation/models`, only for the launching desktop's proven
      // peer; windows, CLI, bridge, Portal and other peers never get them.
      ...(peer && window === null ? DAEMON_SPEECH_MODEL_CALLER_GRANTS : []),
      // CAN-3166: local Agent definitions reads and writes: only the launching
      // desktop's proven peer (Electron main) receives these grants. Reads
      // return every stored row of this data root without Electron main's
      // workspace and organization context filter (filterStoredAgentContexts),
      // and writes depend on Electron main's assertStoredAgentContext,
      // assertBaseModel, provenance, and import checks. Renderer windows, the
      // bridge, Portal, and non-peer CLI clients are refused.
      ...(peer && window === null ? CORE_AGENT_DEFINITIONS_CALLER_GRANTS : []),
      ...(peer && window === null ? CORE_AGENT_SHARING_CALLER_GRANTS : []),
      ...(peer && window === null
        ? CORE_AGENT_DEFERRED_TOOLS_CALLER_GRANTS
        : []),
      // CAN-9909: Electron main's Claude CLI and Codex app-server PID
      // records; windows, the bridge and other peers never receive it.
      ...(peer && window === null ? CORE_AGENT_PROCESS_PIDS_CALLER_GRANTS : []),
      ...(peer && window === null ? daemonCodexSeeds.callerGrants : []),
      // CAN-9909 W-a1': Claude worker runtime folders, main's peer only.
      ...(peer && window === null
        ? daemonClaudeWorkerRuntime.callerGrants
        : []),
      // CAN-9909: delegated command output spools, main's peer only.
      ...(peer && window === null ? daemonCommandSpools.callerGrants : []),
      // CAN-9911: skill share nudges, Electron main's proven peer only.
      ...(peer && window === null ? daemonSkillShareNudges.callerGrants : []),
      // CAN-9911: skill suggestions, Electron main's proven peer only.
      ...(peer && window === null ? daemonSkillSuggestions.callerGrants : []),
      // CAN-9912: Electron main's PR watcher refresh ledger, its proven peer only.
      ...(peer && window === null
        ? CORE_PULL_REQUEST_WATCH_LEDGER_CALLER_GRANTS
        : []),
      // CAN-9912 row 21: the legacy PR split map read, its proven peer only.
      ...(peer && window === null
        ? CORE_PULL_REQUEST_SPLIT_MAP_CALLER_GRANTS
        : []),
      // CAN-9912: Electron main's external project ledger, its proven peer only.
      ...(peer && window === null
        ? [CORE_WORKSPACE_EXTERNAL_PROJECT_LEDGER_GRANTS.host]
        : []),
      // CAN-9912 S3f: the PR poller, its proven peer only.
      ...(peer && window === null
        ? CORE_PULL_REQUEST_POLLER_CALLER_GRANTS
        : []),
      // CAN-9909: worker-plane provider platform support, only for the
      // launching desktop's proven peer; windows, CLI, bridge and ordinary
      // same-user peers never receive worker.agent.read.
      ...(peer && window === null
        ? [...WORKER_AGENT_PROVIDERS_CALLER_GRANTS, ANTIGRAVITY_RUNTIME_GRANT]
        : []),
      // CAN-9909: the provider usage snapshot behind provider-usage:load,
      // published and read only by the launching desktop's proven peer.
      ...(peer && window === null ? [WORKER_AGENT_PROVIDER_USAGE_GRANT] : []),
      // CAN-9907: shared artifact source reads (`worker.sharedArtifact.source.*`),
      // for the launching desktop's proven peer only; windows, CLI, bridge and
      // ordinary same-user peers never receive worker.sharedArtifact.read.
      ...(peer && window === null ? [WORKER_SHARED_ARTIFACT_GRANTS.read] : []),
      // CAN-9911: the MCP proxy port operations and the proxy host channel
      // main's listener answers on, only for the launching desktop's proven peer.
      ...(peer && window === null ? DAEMON_MCP_PROXY_PEER_CALLER_GRANTS : []),
      // CAN-3166 S11b: MCP curated writes and recommended connectors (including
      // authenticated cloud reads via recommendedConnectors.list) are granted
      // only to the launching desktop's proven peer (never windows, CLI, remote
      // bridge, or ordinary peers). Removal inspection needs only catalog.read.
      // No forced removal grant or OAuth cleanup is available here.
      // CAN-9911 T05: the catalog snapshot and selection marker, likewise
      // only for that peer; core.catalog.read alone does not reach them.
      ...(peer && window === null
        ? [
            CATALOG_GRANTS.write,
            CATALOG_READ_SELECTION_PEER_GRANT,
            DAEMON_RECOMMENDED_CONNECTORS_PEER_GRANT,
            ...CORE_CATALOG_PLUGIN_WRITE_CALLER_GRANTS,
          ]
        : []),
      // CAN-9056: the memory snapshot list and import sources, from this
      // root's device-local memory, only for the launching desktop's proven
      // peer (macOS and Linux, and Windows after CAN-5771 D19 / #13001).
      ...(peer && window === null
        ? [...CORE_MEMORY_MAINTENANCE_READ_CALLER_GRANTS]
        : []),
      // CAN-4483: the skill list, read-only, only for the launching desktop's
      // proven peer; its marker is what the list requires past core.catalog.read.
      // CAN-9911: skillHost peer callback + sole `<data>/skills` writer grants.
      ...(peer && window === null ? DAEMON_SKILL_PEER_CALLER_GRANTS : []),
      // CAN-3166: approval rules, default-mode resolution and mode transitions,
      // only for the launching desktop's proven peer; windows, remote bridges
      // and CLI peers never get direct approval policy grants.
      ...(peer && window === null
        ? [...CORE_APPROVAL_RULES_CALLER_GRANTS]
        : []),
      // CAN-9905: external memory imports, and the automatic import trigger
      // only this peer holds; windows and agent actions never start one.
      ...(peer && window === null ? [...CORE_MEMORY_IMPORT_CALLER_GRANTS] : []),
      // CAN-3166: read-only config queries (core.config.get,
      // core.config.document.get, core.config.legacyClientLocal.get) for the
      // launching desktop's proven peer while preferences stay legacy-owned
      // (once CAN-8422 activates, `preferenceGrants` also carries core.config.read).
      ...(peer && window === null ? [...DAEMON_CONFIG_READ_CALLER_GRANTS] : []),
      // CAN-9909: managed delegation control writes/stops/steers/lifetime extend
      // and worker-plane native subagent interrupt, only for the launching
      // desktop's proven peer.
      ...(peer && window === null
        ? CORE_MANAGED_DELEGATION_CONTROL_CALLER_GRANTS
        : []),
      // CAN-3166 S4: pipeline execution reads and setHidden light write over
      // this root's pipeline-executions store, only for the launching desktop's
      // proven peer; windows and untrusted peers never get these grants.
      ...(peer && window === null
        ? [...CORE_PIPELINE_EXECUTION_CALLER_GRANTS]
        : []),
      // CAN-9910 M1a: Explorer CRUD (list, read, write, delete, item mutations),
      // from this root's device-local memory, only for the launching desktop's
      // proven peer. core.memory.read + core.memory.write; windows never get it.
      ...(peer && window === null
        ? [...CORE_MEMORY_EXPLORER_CALLER_GRANTS]
        : []),
      // CAN-9910 M2a: memory consolidation status read on macOS, Linux and
      // Windows; proven desktop peers only (CAN-5771 D19: Windows daemons are
      // proven peers after PR #13001, so this gate includes win32).
      ...(peer && window === null
        ? [...CORE_MEMORY_CONSOLIDATION_STATUS_CALLER_GRANTS]
        : []),
      // CAN-9910 M2a: snapshot restore write, only for the launching desktop's
      // proven peer (macOS, Linux and Windows after CAN-5771 D19 / #13001).
      // M3: memory sync, the same peer only.
      ...(peer && window === null ? MEMORY_DESKTOP_PEER_WRITE_GRANTS : []),
      // CAN-9910 M1b: memory agent tools and scope watch stream, only for the
      // launching desktop's proven peer; windows never get it.
      ...(peer && window === null ? [...CORE_MEMORY_TOOLS_CALLER_GRANTS] : []),
      // CAN-9910 M2b: memory consolidation run and rebuild, only for the
      // launching desktop's proven peer; windows never get it.
      ...(peer && window === null
        ? [...CORE_MEMORY_CONSOLIDATION_RUN_CALLER_GRANTS]
        : []),
      // CAN-9910: Bot registry reads, placement writes, and monitor stops, only
      // for the launching desktop's proven peer; windows and other peers get none.
      ...(peer && window === null
        ? [...CORE_BOTS_PEER_CALLER_GRANTS, ...CORE_BOTS_B2_PEER_CALLER_GRANTS]
        : []),
      // CAN-3166: delegation reads and change streams over this root's
      // delegation records, only for the launching desktop's proven peer.
      ...(peer && window === null
        ? [...CORE_DELEGATION_READ_CALLER_GRANTS]
        : []),
      // CAN-9912: code-workspace attachment writes and workspace navigation
      // context authority, only for the launching desktop's proven peer.
      ...(peer && window === null
        ? [
            ...CORE_WORKSPACE_ITEMS_WRITE_CALLER_GRANTS,
            ...CORE_WORKSPACE_CONTEXT_CALLER_GRANTS,
          ]
        : []),
      ...pipelineGrants,
      ...executionGrants,
      ...operationGrants,
      ...definitionGrants,
      // CAN-6997: only the launching desktop's proven peer seeds, reads or
      // clears the daemon's Cloud account; windows and other peers never do.
      ...(peer && window === null
        ? cloudAccountGrants
        : cloudAccountGrants.filter(
            (grant) => grant !== CLOUD_ACCOUNT_TRUSTED_CONNECTION_GRANT,
          )),
      ...preferenceGrants,
      // CAN-6995 S7b-1: chat state reads, only while a composed agent host
      // installs modules; windows are narrowed past it, owners never get it.
      ...chatReadGrants,
      // Palette scope hints and catalog coordinates are private to the
      // launching desktop. The transport also binds both reads to its lease.
      ...(peer && window === null ? chatSearchGrants : []),
      // CAN-9909: the chat host's turn frames on core.events, only for the
      // launching desktop's proven peer; windows and other peers are refused.
      ...(peer && window === null ? chatTurnFrameGrants : []),
      // CAN-9199 S20: core.chat.write creates and updates chats, so only the
      // launching desktop's proven peer gets it; windows, the owner, the CLI
      // and other peers never do. CAN-9199 S27a: the same for core.chat.host,
      // which fences and wipes whole chat scopes.
      ...(peer && window === null ? chatLifecycleGrants : []),
      // CAN-9199 S26: every scope's chat events at once, only for the
      // launching desktop's proven peer; others name one scope.
      ...(peer && window === null ? chatEventsPeerGrants : []),
      ...w5Grants,
      // CAN-6995 S4: approval-pending broker served by the daemon.
      // All approval grants (host, read, respond) are scoped to the launching
      // desktop's proven peer (main process). Windows reach these operations
      // through the main-process IPC bridge; CLI, bridge and Portal must not
      // access approval data or answer approvals directly.
      ...(peer && window === null
        ? ([
            CORE_APPROVAL_PENDING_GRANTS.host,
            CORE_APPROVAL_PENDING_GRANTS.read,
            CORE_APPROVAL_PENDING_GRANTS.respond,
          ] as const)
        : []),
    ],
  };
}

const DAEMON_CHAT_READ_GRANT = 'core.chat.read';

const ownField = (value: unknown, key: string): unknown =>
  typeof value === 'object' &&
  value !== null &&
  !Array.isArray(value) &&
  Object.prototype.hasOwnProperty.call(value, key)
    ? Reflect.get(value, key)
    : undefined;

/**
 * Why the daemon refuses a chat state read's scope, if it does. A missing or
 * malformed scope, another authority or a target, and a workflow assistant
 * scope (no daemon owner check yet: the open S9 row workflow_assistant_chats)
 * all refuse, so nothing falls through to the handler.
 */
function chatReadScopeRefusal(
  params: unknown,
  authorityId: string,
  workspaceOnly = false,
): CanopyOperationError | undefined {
  const scope = ownField(params, 'scope');
  const workspaceId = ownField(scope, 'workspaceId');
  const worktreeId = ownField(scope, 'worktreeId');
  if (
    typeof workspaceId !== 'string' ||
    (typeof worktreeId !== 'string' &&
      !(workspaceOnly && worktreeId === undefined))
  )
    return new CanopyOperationError({
      kind: 'invalid_argument',
      message: 'A chat read needs a workspace and worktree scope.',
      retry: { kind: 'never' },
    });
  const scopeAuthority = ownField(scope, 'authorityId');
  if (
    ownField(scope, 'targetId') !== undefined ||
    (scopeAuthority !== undefined && scopeAuthority !== authorityId)
  )
    return new CanopyOperationError({
      kind: 'capability_unavailable',
      message: 'The selected chat authority or target is unavailable.',
      retry: { kind: 'never' },
    });
  const foldedWorkspaceId = workspaceId.toLowerCase();
  const foldedWorktreeId =
    typeof worktreeId === 'string' ? worktreeId.toLowerCase() : undefined;
  if (
    foldedWorkspaceId === PIPELINE_EDITOR_PROJECT_ID ||
    (typeof worktreeId === 'string' &&
      foldedWorktreeId !== undefined &&
      (isWorkflowAssistantScopeId(worktreeId) ||
        isWorkflowAssistantScopeId(foldedWorktreeId) ||
        isLegacyWorkflowArchiveScopeId(worktreeId) ||
        isLegacyWorkflowArchiveScopeId(foldedWorktreeId)))
  )
    return new CanopyOperationError({
      kind: 'permission_denied',
      message: 'Workflow assistant chats are not read here.',
      retry: { kind: 'never' },
    });
  return undefined;
}

const DAEMON_CHAT_EVENTS = 'core.chat.events';

/**
 * `core.chat.archive.get` (CAN-9199 S39) takes the desktop channel's flat
 * `projectId`/`worktreeId`; the guard reads them as the chat read scope.
 */
const DAEMON_CHAT_ARCHIVE_GET = 'core.chat.archive.get';
const flatChatReadScope = (params: unknown): unknown => ({
  scope: {
    workspaceId: ownField(params, 'projectId'),
    worktreeId: ownField(params, 'worktreeId'),
  },
});

/**
 * Why the daemon refuses a `core.chat.events` subscription's scope, if it
 * does (CAN-9199 S26). Scope `all` needs the proven peer's marker; a scope
 * needs its project and worktree; a workflow assistant scope refuses, as
 * chat reads do (no daemon owner check before S9).
 */
function chatEventsScopeRefusal(
  params: unknown,
  /** The handler context's caller grants. */
  grants: unknown,
): CanopyOperationError | undefined {
  const scope = ownField(params, 'scope');
  if (scope === 'all')
    return Array.isArray(grants) &&
      grants.includes(DAEMON_CHAT_EVENTS_ALL_READ_GRANT)
      ? undefined
      : new CanopyOperationError({
          kind: 'permission_denied',
          message:
            'Every chat scope is streamed only to the desktop that runs them.',
          retry: { kind: 'never' },
        });
  const projectId = ownField(scope, 'projectId');
  const worktreeId = ownField(scope, 'worktreeId');
  if (typeof projectId !== 'string' || typeof worktreeId !== 'string')
    return new CanopyOperationError({
      kind: 'invalid_argument',
      message: 'Chat events need a project and worktree scope.',
      retry: { kind: 'never' },
    });
  if (isDaemonWorkflowChatScope(projectId, worktreeId))
    return new CanopyOperationError({
      kind: 'permission_denied',
      message: 'Workflow assistant chats are not read here.',
      retry: { kind: 'never' },
    });
  return undefined;
}

/**
 * CAN-6995 S7b-1 (#220): a composed agent host's modules with every
 * operation that requires core.chat.read wrapped, chosen by grant rather
 * than by name, so the daemon checks the read's scope before any of the
 * module's handler code runs, whatever the client checked.
 */
export function guardChatReadScope(
  modules: readonly RuntimeModule[],
  authorityId: string,
): RuntimeModule[] {
  const readsChat = (
    definitions: Readonly<
      Record<string, { readonly requiredGrants: readonly string[] }>
    >,
    name: string,
  ): boolean =>
    definitions[name]?.requiredGrants.some(
      (grant) => grant === DAEMON_CHAT_READ_GRANT,
    ) === true;
  const wrap = <Rest extends unknown[], Result>(
    handlers: Readonly<
      Record<string, (params: unknown, ...rest: Rest) => Result>
    >,
    definitions: Readonly<
      Record<string, { readonly requiredGrants: readonly string[] }>
    >,
  ): Record<string, (params: unknown, ...rest: Rest) => Result> =>
    Object.fromEntries(
      Object.entries(handlers).map(([name, handler]) => [
        name,
        readsChat(definitions, name)
          ? (params: unknown, ...rest: Rest): Result => {
              const grants = ownField(ownField(rest[0], 'caller'), 'grants');
              const refusal =
                name === DAEMON_CHAT_EVENTS
                  ? chatEventsScopeRefusal(params, grants)
                  : // An unscoped retry snapshot reads every scope: only the
                    // proven desktop peer's all-scope marker admits it.
                    name === 'core.chat.transientRetry.snapshot.get' &&
                      ownField(params, 'scope') === undefined
                    ? chatEventsScopeRefusal({ scope: 'all' }, grants)
                    : chatReadScopeRefusal(
                        name === DAEMON_CHAT_ARCHIVE_GET ||
                          name === 'core.chat.archives.list' ||
                          name === 'core.chat.history.list'
                          ? flatChatReadScope(params)
                          : params,
                        authorityId,
                        name === 'core.chat.locate',
                      );
              if (refusal) throw refusal;
              return handler(params, ...rest);
            }
          : handler,
      ]),
    );
  return modules.map((module) => ({
    ...module,
    handlers: {
      queries: wrap(module.handlers.queries, module.definitions.queries),
      instructions: wrap(
        module.handlers.instructions,
        module.definitions.instructions,
      ),
      streams: wrap(module.handlers.streams, module.definitions.streams),
    },
  }));
}

/**
 * The daemon owner's caller (CAN-5771): only a connection that proved the
 * owner secret its launcher handed this daemon on stdin. It settles host
 * requests and nothing else, so it holds only runtime reads, its own lease
 * and, where the daemon serves workflows, `worker.pipeline.host`.
 */
function ownerConnectionCaller(
  { connectionId, lease }: CanopyControlConnectionIdentity,
  authorityId: string,
  pipelineOwnerGrants: Readonly<CanopyCallerDescriptor['grants']>,
  /** The preferences document's owner path, where the daemon serves it (CAN-8106). */
  preferenceOwnerGrants: Readonly<CanopyCallerDescriptor['grants']>,
): CanopyCallerDescriptor {
  return {
    principalId: DAEMON_OWNER_PRINCIPAL_ID,
    clientInstanceId: lease?.clientInstanceId ?? connectionId,
    authorityId,
    interfaceKind: 'desktop',
    grants: [
      'core.runtime.read',
      'core.client.manage',
      // CAN-4730 E2-G: only the proven owner publishes its split-lock fences.
      MUTATION_FENCE_GRANTS.publish,
      // CAN-9912 D3-3a: only the proven owner writes the destructive journal.
      destructiveJournal.W5_DESTRUCTIVE_JOURNAL_GRANTS.write,
      // CAN-9912: only the proven owner pins a repository shadow for a build.
      REPO_SHADOW_PIN_GRANTS.pin,
      // CAN-9909: only the proven owner settles managed delegation host requests.
      ...CORE_MANAGED_DELEGATION_HOST_OWNER_GRANTS,
      ...pipelineOwnerGrants,
      ...preferenceOwnerGrants,
      // CAN-9910 M2c: chat transcript learning over the proven desktop owner connection.
      ...CORE_MEMORY_CHATS_LEARN_OWNER_GRANTS,
      // CAN-9909 H2 A: the hook queue and hook chat claims, owner only.
      CORE_HOOK_QUEUE_GRANTS.owner,
      // CAN-9910: Bot registry/settings/monitors/proposals mutations and change
      // stream over the proven desktop owner connection.
      ...CORE_BOTS_OWNER_GRANTS,
      ...CORE_BOTS_B2_OWNER_GRANTS,
      // CAN-9910 B3b: archive and unarchive over the proven owner connection,
      // which settles the archive's activity-stop callbacks.
      ...CORE_BOTS_ARCHIVE_OWNER_GRANTS,
      // CAN-9910 B4a/B4b: a shared Bot copy's update check and Not now,
      // owner only.
      ...CORE_BOTS_SHARED_UPDATES_OWNER_GRANTS,
      // CAN-9910: Share, Publish update and Stop sharing, owner only.
      ...CORE_BOTS_SHARE_OWNER_GRANTS,
    ],
  };
}

/** The launching desktop's tag principal for a proven desktop peer that is not a window. */
export function daemonDispatchTagPrincipal(
  identity: CanopyControlConnectionIdentity,
): string | undefined {
  return identity.peer && !identity.window
    ? DESKTOP_DISPATCH_TAG_PRINCIPAL
    : undefined;
}

/**
 * Reads the daemon vault's current key-protection state (CAN-9912).
 *
 * `repository().status()` is observation-only: if an existing vault opened
 * while protection was locked or unavailable, the daemon retains that
 * repository and an empty PAT family never triggers a key read on its own.
 * Only a positively confirmed `available` state is reused directly; whenever
 * protection is unconfirmed (`locked`, `unavailable`, `denied`, `unknown`,
 * `key_missing`, or any other non-`available` state), re-probe through the
 * vault's throttled, prompt-free `probeKeyIfDue()` before reading status
 * again so unlock or backend recovery takes effect on retry without
 * restarting the daemon. Errors propagate so callers fail closed.
 */
export async function daemonVaultProtectionState(
  vault: Pick<DaemonVault, 'repository' | 'probeKeyIfDue'>,
): Promise<string> {
  const repository = await vault.repository();
  const state = repository.status().protection.state;
  if (state === 'available') return state;
  await vault.probeKeyIfDue();
  return (await vault.repository()).status().protection.state;
}

/**
 * The worktree writes the launching desktop's peer may send: the hook pause
 * (CAN-8885), the worktree update and move (CAN-9912), the worktree branch
 * rename (CAN-3820) and the setup cancel (CAN-4737).
 */
export const DAEMON_PEER_WORKTREE_WRITE_OPERATIONS: readonly string[] = [
  ...W5_HOSTED_HOOK_PAUSE_OPERATIONS,
  ...W5_HOSTED_WORKTREE_SETTINGS_OPERATIONS,
  ...W5_HOSTED_BRANCH_RENAME_OPERATIONS,
  // CAN-10303: worktree repair, as the peer's own caller.
  ...W5_HOSTED_WORKTREE_REPAIR_OPERATIONS,
  // CAN-10304: worktree create, the peer only.
  ...W5_HOSTED_WORKTREE_CREATE_OPERATIONS,
  ...DAEMON_WORKTREE_SETUP_OPERATIONS,
  // CAN-9912 D3-3a: owner only, under its own grant core.worktree.write lacks.
  ...destructiveJournal.W5_DESTRUCTIVE_JOURNAL_WRITE_OPERATIONS,
  // CAN-9910: worktree summary refresh, schedule, and cancel, proven desktop peer only.
  'core.worktree.summary.refresh',
  'core.worktree.summary.schedule',
  'core.worktree.summary.cancel',
];
const DAEMON_HOOK_PAUSE_CALLER_GRANTS: Readonly<
  CanopyCallerDescriptor['grants']
> = ['core.worktree.write'];

/** Startup composed `core.worktree.*` writes the peer allow-list omits. */
export class DaemonWorktreeWriteAllowListError extends Error {
  override readonly name = 'DaemonWorktreeWriteAllowListError';

  constructor(readonly operations: readonly string[]) {
    super(
      `The daemon composes worktree writes outside the peer allow-list: ${operations.join(', ')}`,
    );
  }
}

/**
 * The graph guards only forwarded worker instructions, so a core-plane
 * `core.worktree.*` instruction would hold the peer's `core.worktree.write`
 * unguarded: startup refuses any the allow-list does not name (CAN-8885).
 * This fails closed on purpose, so a new one joins the allow-list in the PR
 * that composes it.
 */
export function assertWorktreeWritesAllowListed(
  operations: readonly { readonly name: string; readonly kind: string }[],
): void {
  const unlisted = operations
    .filter(
      ({ name, kind }) =>
        kind === 'instruction' &&
        name.startsWith('core.worktree.') &&
        !DAEMON_PEER_WORKTREE_WRITE_OPERATIONS.includes(name),
    )
    .map(({ name }) => name);
  if (unlisted.length > 0)
    throw new DaemonWorktreeWriteAllowListError(unlisted);
}

/**
 * `worker.git.worktree.write` admits add, remove and prune; only worktree
 * create's add is sent to the daemon (CAN-9221), so the other two are refused
 * until a sender for them is designed.
 */
export function refuseUnroutedWorktreeLifecycle(operation: string): void {
  if (
    operation === 'worker.git.worktree.remove' ||
    operation === 'worker.git.worktree.prune'
  )
    throw new CanopyOperationError({
      kind: 'permission_denied',
      message: 'This worktree change is unavailable on this host.',
      retry: { kind: 'never' },
    });
}

/**
 * Every `core.worktree.*` instruction is a write, so a future one is refused
 * by default: `core.worktree.write` reaches only the allow-listed ones.
 */
export function refuseUnlistedWorktreeWrite(operation: string): void {
  if (
    operation.startsWith('core.worktree.') &&
    !DAEMON_PEER_WORKTREE_WRITE_OPERATIONS.includes(operation)
  )
    throw new CanopyOperationError({
      kind: 'permission_denied',
      message: 'This worktree change is unavailable on this host.',
      retry: { kind: 'never' },
    });
}

function w5Grants(
  w5: DaemonW5Host | undefined,
): Readonly<CanopyCallerDescriptor['grants']> {
  if (!w5) return [];
  // W5e: commit events, and so the metadata commands, exist only when the
  // host composes them.
  return w5.events
    ? [
        ...W5_RECORD_PORT_GRANTS,
        'core.workspace.read',
        'core.worktree.read',
        'core.events.read',
        CORE_WORKSPACE_METADATA_GRANTS.write,
      ]
    : [...W5_RECORD_PORT_GRANTS, 'core.worktree.read'];
}

/** The workspace reads' options and the one loader every reader shares. */
interface DaemonWorkspaceReads {
  readonly options: CoreWorkspaceReadsOptions;
  readonly loader: CoreWorkspaceReadsLoader;
}

/**
 * The workspace and worktree list and get's W5 read model (CAN-8350), built
 * once: the memory snapshot list checks a project against the same listing
 * (CAN-9056), so no second read model runs.
 */
function daemonWorkspaceReads(
  events: NonNullable<DaemonW5Host['events']>,
  authorityId: string,
  dataRoot: string,
  git: GitRepositoryReader,
): DaemonWorkspaceReads {
  const options: CoreWorkspaceReadsOptions = {
    events,
    authorityId,
    normalizer: desktopSharedWorkspaceConfigNormalizer,
    // CAN-8809: the source overlay and checkout reads the desktop
    // makes for a listing, read-only.
    checkout: {
      dataRoot,
      canopyJson: desktopSharedCanopyJsonSource,
      repoRoot: gitReferenceRepoRoot(git, GIT_PROBE_TIMEOUT_MS),
    },
    log: (message, { reason }): void => {
      process.stderr.write(
        `${JSON.stringify({ level: 'warn', message, reason })}\n`,
      );
    },
  };
  return { options, loader: createCoreWorkspaceReadsLoader(options) };
}

/**
 * The daemon's worktree residue report (CAN-8758). On Windows it lists and
 * reads only through the owned-child addon's asynchronous handle-confined
 * calls (CAN-9905), which run on a libuv pool thread, never on this one;
 * without them the report refuses.
 */
export function createDaemonWorktreeResidueModule(
  dataRoot: string,
  os: PlatformOperatingSystem,
  rows: WorktreeResidueModuleOptions['rows'],
  confinedFs?: WorktreeResidueModuleOptions['confinedFs'],
): RuntimeModule {
  return createWorktreeResidueModule({
    dataRoot,
    platform: os,
    rows,
    ...(confinedFs && { confinedFs }),
  });
}

/**
 * W6g's record port over the W5 host, then the host's own modules. With W5e
 * events, each caller's commits carry its client instance as `publishedBy`,
 * so that client's own subscriber skips them. The authority's other calls go
 * through the plain view, so a replacement worker that any of them starts
 * publishes what it recovered at once; every view keeps the host's queue.
 * The `core.workspace.*` metadata commands (W7a-3, over W5d1's binding) exist
 * only with events (hosting rule (d)): they commit through the plain view,
 * since no process ran post-commit work for them, so every subscriber, the
 * caller's own included, applies them. No standalone repository selection
 * mint/redeem service is composed yet; the launching desktop's proven peer
 * supplies the selected local folder in host-reserved metadata behind
 * `DAEMON_REPOSITORY_ADD_PEER_GRANT`, while non-peers are refused with
 * `permission_denied`. With events the daemon also serves the
 * workspace and worktree list and get from its W5 read model (CAN-8350),
 * which sees every view's decisions through the source's observer.
 */
function daemonW5Modules(
  w5: DaemonW5Host,
  dataRoot: string,
  git: GitRepositoryReader,
  os: PlatformOperatingSystem,
  authorityId: string,
  /** The core's instruction guard; the hook pause runs it itself (CAN-8885). */
  guard: RuntimeInstructionGuard,
  onUpdateScripts?: W5HostedMetadataModuleOptions['onUpdateScripts'],
  workspaceReads?: DaemonWorkspaceReads,
  /** Git branch rename host for the daemon's branch rename module (CAN-3820). */
  branchRenameGit?: W5BranchRenameGitHost,
  /** The owned-child addon path, for the residue report's Windows reads. */
  nativePath?: string,
  /** The product name drift issue messages use (CAN-9910). */
  productName = '',
  /** The workspace lifecycle serializer retention holds (CAN-9912 L6 D3-0). */
  lifecycle?: W5RetentionLifecycle,
  /** The daemon's reach for worktree repair (CAN-10303). */
  worktreeRepair?: DaemonWorktreeRepairReach,
  /** The daemon's reach for worktree create (CAN-10304). */
  worktreeCreate?: DaemonWorktreeCreateReach,
  /** Legacy account refs in plugins and Cowork saves (CAN-10590). */
  accountMcpRefs?: W5AccountMcpRefs,
): RuntimeModule[] {
  const { events } = w5;
  // One Work Entry host for settings and create: their sidebar builds then
  // install the same sidecar store ports (CAN-10304).
  const workEntries = daemonWorkEntries(dataRoot);
  return [
    createDaemonWorktreeResidueModule(
      dataRoot,
      os,
      w5.port,
      os === 'win32' ? windowsConfinedFs(os, nativePath) : undefined,
    ),
    createW5RecordPortModule(
      events
        ? {
            host: events.port(),
            portFor: (caller): W5CommitLogHostPort =>
              events.port({ publishedBy: caller.clientInstanceId }),
          }
        : { host: w5.port },
    ),
    ...(events
      ? [
          createW5HostedMetadataModule({
            host: events.port(),
            getReceiptStore: w5.getReceiptStore,
            pathFlavor: os === 'win32' ? 'win32' : 'posix',
            onUpdateScripts,
            // The worker plane's probe, as Electron's `rev-parse --git-dir`.
            isRepository: (repoPath) =>
              git
                .read({ kind: 'git-dir' }, repoPath, {
                  signal: AbortSignal.timeout(REPOSITORY_PROBE_TIMEOUT_MS),
                  environment: undefined,
                })
                .then(
                  () => true,
                  () => false,
                ),
          }),
          createW5HostedHookPauseModule({
            host: events.port(),
            getReceiptStore: w5.getReceiptStore,
            pathFlavor: os === 'win32' ? 'win32' : 'posix',
            guard,
          }),
          ...(branchRenameGit
            ? [
                createW5HostedBranchRenameModule({
                  host: events.port(),
                  getReceiptStore: w5.getReceiptStore,
                  pathFlavor: os === 'win32' ? 'win32' : 'posix',
                  guard,
                  branchRenameGit,
                }),
              ]
            : []),
          ...(worktreeRepair
            ? [
                createW5HostedWorktreeRepairModule({
                  ...worktreeRepair,
                  host: events.port(),
                  getReceiptStore: w5.getReceiptStore,
                  pathFlavor: os === 'win32' ? 'win32' : 'posix',
                  guard,
                }),
              ]
            : []),
          ...(worktreeCreate
            ? [
                createW5HostedWorktreeCreateModule({
                  ...worktreeCreate,
                  // As settings', so the list writes reconcile the groups.
                  sidebarGroupHost: daemonSidebarGroups(dataRoot),
                  workEntries,
                  // Its keep-and-log lines (a refused branch delete, an
                  // ignored base) reach the daemon's stderr log.
                  warn: (message, details): void =>
                    DAEMON_PREFERENCE_LOG.warn(message, {
                      consumer: 'worktree_create',
                      ...details,
                    }),
                  host: events.port(),
                  getReceiptStore: w5.getReceiptStore,
                  pathFlavor: os === 'win32' ? 'win32' : 'posix',
                  guard,
                }),
              ]
            : []),
          createW5HostedHookSettingsModule({
            host: events.port(),
            getReceiptStore: w5.getReceiptStore,
            pathFlavor: os === 'win32' ? 'win32' : 'posix',
            guard,
            // The desktop read's hook normalizer and stored hook reader, under
            // canopy-json-source's exception.
            normalizeHookInputMap: desktopSharedHookNormalizer,
            readStoredHooks:
              desktopSharedWorkspaceConfigNormalizer.readStoredHooks,
            isStoredHookAction:
              desktopSharedWorkspaceConfigNormalizer.isStoredHookAction,
          }),
          // CAN-9912: the conversion to single-repo, for the desktop peer.
          createW5HostedTypeConvertModule({
            host: events.port(),
            getReceiptStore: w5.getReceiptStore,
            pathFlavor: os === 'win32' ? 'win32' : 'posix',
            guard,
            typeConversion: daemonTypeConversion(git),
          }),
          // CAN-9912: the worktree update and move, retention and Cowork
          // settings saves, past the same fence.
          createW5HostedWorktreeSettingsModule({
            sidebarGroupHost: daemonSidebarGroups(dataRoot),
            // CAN-9912 L6 W5: the Work Entry reorder.
            workEntries,
            normalizePluginSelections: desktopSharedPluginSelectionsNormalizer,
            ...(accountMcpRefs && { accountMcpRefs }),
            host: events.port(),
            getReceiptStore: w5.getReceiptStore,
            pathFlavor: os === 'win32' ? 'win32' : 'posix',
            guard,
            ...(lifecycle && { lifecycle }),
          }),
          ...(workspaceReads
            ? [
                createCoreWorkspaceReadModule(
                  workspaceReads.options,
                  workspaceReads.loader,
                ),
              ]
            : []),
          // CAN-9910: a worktree's drift counts, read-only.
          createCoreWorkspaceDriftReadModule({
            dataRoot,
            normalizer: desktopSharedWorkspaceConfigNormalizer,
            canopyJson: desktopSharedCanopyJsonSource,
            repoRoot: gitReferenceRepoRoot(git, GIT_PROBE_TIMEOUT_MS),
            productName,
          }),
          // CAN-9912: personal project preview list for Personal -> Team upgrade.
          createDaemonPersonalUpgradeListModule({
            dataRoot,
            os,
          }),
          // CAN-9912: ad-hoc multi-repo join options list, read-only.
          createDaemonAdhocJoinOptionsModule({
            dataRoot,
            os,
            normalizer: desktopSharedWorkspaceConfigNormalizer,
            git,
            gitProbeTimeoutMs: GIT_PROBE_TIMEOUT_MS,
          }),
        ]
      : []),
    ...(w5.modules ?? []),
  ];
}

export interface StartCanopyDaemonOptions extends CanopyDaemonArguments {
  readonly buildVersion: string;
  /** Per-step start timing (CAN-9855); only the packaged entrypoint passes one. */
  readonly startupTiming?: DaemonStartupTiming;
  /**
   * Trusted composition only: the device key's copy (CAN-9055) or a
   * qualification. Passing it opens the vault's migration slot for it.
   */
  readonly migration?: DaemonMigrationHook;
  /** Trusted build brand, supplied by packaged composition, never a peer. */
  readonly brandId: string;
  /** Optional build brand display name for Bot watcher messages. */
  readonly brandDisplayName?: string;
  /** Optional build brand tool namespace for Bot watcher tags. */
  readonly brandToolNamespace?: string;
  /** The build brand's source repository URL; without one nothing is starred. */
  readonly sourceRepositoryUrl?: string;
  /** Test seam: the staged bundled skills the skill list reads (CAN-4483). */
  readonly bundledSkillsDir?: string;
  /** Test seam: replaces the star's bundled `gh` request (CAN-9907). */
  readonly starSourceRepository?: SourceRepositoryStarHost['starRepository'];
  /** Test seam: replaces the Linear token probe (CAN-9905). */
  readonly validateLinearToken?: LinearIntegrationPort['validate'];
  /** Release build flavor used by `speechModels` to gate dev model-source overrides (CAN-9909). */
  readonly buildFlavor?: string;
  /** Whether the daemon runs as a packaged SEA binary, used by `speechModels` override gating (CAN-9909). */
  readonly isPackaged?: boolean;
  /** Optional test seams for `core.dictation.model.*` and `core.voice.model.*` (CAN-9909). */
  readonly speechModels?: DaemonSpeechModelsTestOptions;
  /** Optional test seams for B2 Bot monitors and task-result delivery timing. */
  readonly botsTesting?: {
    readonly scheduleMonitorBatch?: (
      run: () => void,
      ms: number,
    ) => BotMonitorTimer;
    readonly taskResultReadDelaysMs?: readonly number[];
    readonly taskResultBusyRetryMs?: number;
  };
  /** Optional test seams for `core.slack.interestTerms.*` profile sync (CAN-9910). */
  readonly slackInterest?: DaemonSlackInterestTermsTestingOptions;
  /** Resolved by daemon main from its compiled brand and build, never a peer. */
  readonly secureDataRoot: string;
  /** The build brand's managed Cowork folder name; an invalid one refuses startup. */
  readonly coworkManagedDirName: string;
  /**
   * Every project config folder name of the build brand, in lookup order,
   * for project workflow discovery (CAN-9910 S1). Absent: the managed Cowork
   * folder alone.
   */
  readonly projectConfigDirNames?: readonly string[];
  /**
   * The build brand's tool namespace, for the delegation host ports; an
   * invalid one refuses startup. Packaged composition always supplies it.
   */
  readonly toolsNamespace?: string;
  /**
   * The daemon's own environment, snapshot after the claim marker is consumed.
   * Only the Git read host uses it; a peer never changes it. A peer's
   * per-request `_execution` environment replaces it for that request's
   * `worker.git.*` repository reads only, and is never kept (CAN-5496).
   */
  readonly environment: Readonly<Record<string, string | undefined>>;
  /**
   * CAN-9911: GITHUB_TOKEN/GH_TOKEN main.ts removed from the environment at
   * startup; only the skill store's GitHub reads use them.
   */
  readonly skillGitHubTokens?: Readonly<{
    GITHUB_TOKEN?: string;
    GH_TOKEN?: string;
  }>;
  /** Extra core services; tests use one to drive health-change events. */
  readonly services?: readonly RuntimeService[];
  /** Test seam for the worker's native watch and attachment lifecycle. */
  readonly filesystemWatch?: DaemonFilesystemWatchOptions;
  /** Test seam for observing the bundled worker binding. */
  readonly createWorkerPair?: CanopyDaemonGraphOptions['createWorkerPair'];
  /** Test seam: decorates the host platform before the closure gate holds it. */
  readonly platformFor?: (platform: PlatformServices) => PlatformServices;
  /** Optional hook environment prefixes override (defaults to active brand prefixes). */
  readonly hookEnvPrefixes?: readonly string[];
  /** Trusted compatibility seam for injected protection services. */
  readonly secretProtectionFor?: (
    platform: PlatformServices,
    identity: LocalAuthorityIdentity & {
      readonly windowsPrincipalSid?: string;
    },
  ) =>
    | PlatformSecretProtectionServices
    | null
    | Promise<PlatformSecretProtectionServices | null>;
  /** Owns preparation, adapters and submitted native work for this invocation. */
  readonly nativeProtectionFor?: (
    platform: PlatformServices,
    identity: LocalAuthorityIdentity & {
      readonly windowsPrincipalSid?: string;
    },
  ) => NativeSecretProtectionOwner;
  readonly startupSignal?: AbortSignal;
  readonly recordStartupSeal?: (sealed: boolean) => void;
  /** Trusted composition only; CAN-5783 supplies the compiled identity later. */
  readonly githubCredentialIdentity?: GitHubCredentialIdentity;
  readonly legacyPatPaths?: readonly string[];
  /** The Linear family's legacy `linear-token.enc` paths (CAN-10292). */
  readonly legacyLinearPaths?: readonly string[];
  /** Test seam: the composed Linear family, as Lane 3 receives it. */
  readonly linearCredentials?: {
    readonly composed?: (source: VaultFamilyExecutionSource) => void;
  };
  /**
   * Test seam (CAN-10593): the vault family table, so a test composes a
   * reserved custody successor (`linear-token.owned`) as active before its
   * switch. Production composes the compiled table.
   */
  readonly vaultFamilyRows?: readonly DaemonVaultFamilyRow[];
  /** Test seam: the composed environments family (CAN-10295), as Lane 4 (CAN-9910) wires it. */
  readonly userEnvironment?: {
    readonly composed?: (composed: {
      readonly injector: UserEnvironmentInjectorPort;
      readonly executionSource: UserEnvironmentExecutionSource;
    }) => void;
  };
  /**
   * CAN-10549: the record sealer over the workflow data keys' vault copy,
   * for the first daemon workflow writer (Lane 3, Phase 5 or CAN-5092).
   */
  readonly workflowVaultKeys?: {
    readonly composed?: (sealer: DaemonWorkflowRecordSealerFactory) => void;
  };
  /** A1 test seam; A2 supplies the real generation reader, never a peer. */
  readonly githubCredentials?: {
    readonly legacyGeneration?: (
      source: GitHubCredentialIdentity,
    ) => Promise<string | null>;
    readonly seed?: (
      authority: GitHubCredentialAuthority,
      leases: GitHubCredentialLeasePort,
    ) => Promise<void>;
  };
  /** Test seam for the Git read host factory. */
  readonly createGitHost?: DaemonDirectoryInputsOptions['createGitHost'];
  /** Optional host/DNS seam for `core.catalog.*` plugin writes (CAN-3166 S9). */
  readonly pluginWrites?: CoreCatalogPluginWriteHandlerOptions;
  /** Test seam: the bundled provider CLI launcher (CAN-9911 S1/S2); selects add and refresh. */
  readonly marketplaceProviderLauncher?: MarketplaceAddLauncher;
  /** Test seam: override the bundled built-in plugins folder scanned by the daemon. */
  readonly bundledPluginsDir?: string;
  /** Lease-free time before an idle stop; the control plane defaults to 30 s. */
  readonly idleGraceMs?: number;
  /** Optional process heap guard for registering droppable daemon caches. */
  readonly heapGuard?: HeapGuard;
  /** Windows only: the staged pipe-security addon. Absent or unloadable fails closed. */
  readonly pipeSecurityModule?: string;
  readonly windowsProcessPath?: string;
  /**
   * Windows only: the owned-child addon every execution process tree starts
   * suspended inside a job object with (CAN-5140); defaults to the one staged
   * beside the daemon. Without it Windows execution refuses to start.
   */
  readonly ownedChildAddon?: string;
  /** A trusted launcher's startup claim to adopt; absent means a standalone start. */
  readonly claimHandle?: object;
  /** The owner secret from the launcher's stdin handoff (CAN-5771); copied into the verifier only. */
  readonly ownerSecret?: Uint8Array;
  /** The launcher holding the owner secret, from a `stdin-owner-v2` handoff (CAN-6986). */
  readonly ownerProcess?: {
    readonly pid: number;
    readonly startIdentity: string;
  };
  /**
   * Trusted test composition only (CAN-5865 L10): composes the device key's
   * mirror family off Windows, as win32 always does. Main never supplies it.
   */
  readonly windowsDeviceKeySeed?: boolean;
  /**
   * Trusted composition only (CAN-10549): composes the workflow data keys
   * family, and with it the spawn owner epoch, on every OS. Scoped to that
   * family: the device key's mirror stays behind `windowsDeviceKeySeed`.
   * Defaults on; tests turn it off.
   */
  readonly workflowVaultKeysSeed?: boolean;
  /**
   * Test seam: the owned-child addon for socket peer credentials (CAN-6986).
   * Production loads the copy staged beside the daemon.
   */
  readonly socketPeerAddon?: string;
  /** Test seam for the W5 host factory, honored for qualification or activated ownership. */
  readonly createW5Host?: CreateDaemonW5Host;
  /**
   * Trusted test composition only: ownership rows that replace the compiled
   * ones for the operation ledger's gate and its open (CAN-5092). Main never
   * supplies them, so production keeps the compiled rows, which leave the
   * ledger with Electron main, and the default retry window.
   */
  readonly operationLedger?: {
    readonly ownership: readonly StorageOwnershipRow[];
    readonly retryAfterMs?: number;
  };
  /**
   * Trusted test composition only (CAN-5092 S1b): ownership rows that replace
   * the compiled ones for the definitions' gate, and the store's sources.
   * Main never supplies them, so production takes its own composition
   * (CAN-7522), whose compiled rows leave the definitions with Electron main
   * and the CLI, and composes nothing.
   */
  readonly pipelineDefinitions?: {
    readonly ownership: readonly StorageOwnershipRow[];
    readonly sources: DaemonPipelineDefinitionHostOptions['sources'];
    readonly writeReplays?: DaemonPipelineDefinitionHostOptions['writeReplays'];
    readonly localMetadata?: DaemonPipelineDefinitionHostOptions['localMetadata'];
    readonly localMetadataCodec?: DaemonPipelineDefinitionHostOptions['localMetadataCodec'];
  };
  /**
   * Trusted test composition only (CAN-6995): ownership rows that replace the
   * compiled ones for the agent host's gate. Main never supplies them, so
   * production keeps the compiled rows, which leave every chat with Electron
   * main.
   */
  readonly agentHost?: {
    readonly ownership: readonly StorageOwnershipRow[];
  };
  /**
   * Trusted test composition only (CAN-9912): ownership rows and host ports
   * for `core.workEntry.{create,delete}`. Production reads compiled
   * `STORAGE_OWNERSHIP`, which keeps `work_entries` legacy until the owner
   * flip and teardown ports land.
   */
  readonly workEntryLifecycleWrites?: Omit<
    DaemonWorkEntryLifecycleWritesOptions,
    'dataRoot' | 'includeFullUpdate'
  >;
  /** Test seam overrides for delegation control (CAN-9909). */
  readonly delegationControl?: DaemonDelegationControlOverrides;
  /** Test seam options for daemon activity output polling (CAN-9912). */
  readonly activityOutputPollerOptions?: Partial<DaemonActivityOutputPollerOptions>;
  /** Test seam host for daemon activity background-task ops (CAN-9912). */
  readonly activityBgTasksHost?: CoreActivityBgTasksHost;
  /** Test seam registry for daemon clone-job ops (CAN-9912). */
  readonly cloneJobRegistry?: DaemonCloneJobRegistry;
  /**
   * Test seam for the agent host factory (CAN-6995 S6c), as `createW5Host` is
   * for W5. Called only when the ownership rows hand the daemon every agent
   * namespace, in the bundled composition. Without it the daemon composes
   * its chat host (`createDaemonChatHostFactory`, CAN-6995 C3).
   */
  readonly createAgentHost?: CreateDaemonAgentHost;
  /**
   * The agent worker (CAN-6995 S5b), whose host reaps at start, composed
   * only when the ownership rows hand the daemon every agent namespace. The
   * daemon executable supplies `DAEMON_AGENT_WORKER` (CAN-9909 G0-2); `shell`
   * and `reapTimeoutMs` are test seams. With it, the daemon
   * also registers `worker.agent.turn.run` and `worker.agent.turn.events`
   * (S5c-1), served on a host launched on the first turn. A launch's
   * references come from the chat turn hand-off (AQ-5b2) unless a test
   * supplies `references`.
   */
  readonly agentWorker?: {
    readonly shell?: ExecutionHostShellCommand;
    readonly reapTimeoutMs?: number;
    readonly references?: TurnLaunchReferencePort;
    readonly idleTimeoutMs?: number;
  };
  /** Optional overrides/seams for the daemon Claude worker runner (CAN-9909 B4). */
  readonly claudeWorkerRunner?: DaemonClaudeWorkerRunnerOverrides;
  /**
   * Trusted test composition only (CAN-4735 7b-1): ownership rows that
   * replace the compiled ones for the file_annotations gate and every
   * annotation write. Main never supplies them, so production keeps the
   * compiled rows, which name the daemon file_annotations' writer outside
   * Windows (the CAN-4735 turn-on). `peers` replaces the presence records the
   * owner-flip activation defers on (7b-2), and `readinessMs` how long the
   * start waits for that activation; production uses
   * PREFERENCE_ACTIVATION_READINESS_MS. `os` replaces the host platform for
   * the annotation writer row; main never supplies it. `activationRetryMs`
   * replaces the least time between retries of a deferred flip.
   */
  readonly annotations?: {
    readonly ownership: readonly StorageOwnershipRow[];
    readonly peers?: () => Promise<readonly string[]>;
    readonly readinessMs?: number;
    readonly os?: PlatformOperatingSystem;
    readonly activationRetryMs?: number;
  };
  /**
   * Trusted test composition only (CAN-8106): ownership rows that replace the
   * compiled ones for the preferences row's gate and every write, and a
   * ledger for the format migrations the daemon runs at load in place of the
   * app's migration record (CAN-8140). Main never supplies them, so
   * production keeps the compiled rows, which make the daemon the
   * preferences writer (CAN-8422). `peers` replaces the presence records the
   * owner-flip activation defers on, and `activationRetryMs` the least time
   * between its retries (CAN-8139). `stopSettleMs` replaces how long a stop
   * waits for preference writes to settle (CAN-8592).
   */
  readonly preferences?: {
    readonly ownership: readonly StorageOwnershipRow[];
    readonly migrationLedger?: PreferenceMigrationLedger;
    readonly peers?: () => Promise<readonly DaemonPreferencePeer[]>;
    readonly activationRetryMs?: number;
    readonly stopSettleMs?: number;
  };
  /**
   * Serve `worker.terminal.*` from a supervised terminal host (CAN-5088; on
   * Windows CAN-5091), in the bundled composition. `shell` replaces this
   * executable's entry mode, for a source run.
   */
  readonly terminals?: { readonly shell?: ExecutionHostShellCommand };
  /** Test seam for `worker.terminal.profile.list` (CAN-9905). */
  readonly terminalProfiles?: DaemonTerminalProfilesOverrides;
  /**
   * Serve `worker.codeGraph.*` from budgeted graph hosts (CAN-5089; on Windows
   * CAN-5091), in the bundled composition. `shell` replaces this
   * executable's entry mode and `resourcesDir` its staged graph runtime, for
   * a source run.
   */
  readonly codeGraph?: {
    readonly shell?: ExecutionHostShellCommand;
    readonly resourcesDir?: string;
  };
  /** Serve worker.script.* in this process (CAN-5087; on Windows CAN-5091), in the bundled composition. */
  readonly scripts?: boolean;
  /** Test seam for worker-plane provider platform support (CAN-9909). */
  readonly agentProviders?: DaemonAgentProvidersOverrides;
  /** Serve worker.pipeline.* from a supervised pipeline host (CAN-5086; on Windows CAN-5091). */
  readonly pipelines?: {
    readonly shell?: ExecutionHostShellCommand;
    /** Test seam for automatic launcher-root propagation without an explicit override. */
    readonly dataDirectoryOverrides?: boolean;
  };
  /**
   * Compose the Cloud account services on the vault's `cloud-account` family
   * (CAN-6997). Inert unless activation is selected: construction does no I/O.
   */
  readonly cloudAccount?: {
    readonly cloud: DaemonCloudEndpoint | null;
    /** Trusted test composition only; production uses the code selection. */
    readonly activationSelected?: boolean;
  };
  /** Split only: how to relaunch this daemon as its worker; defaults to itself. */
  readonly workerCommand?: DaemonWorkerCommand;
  /** Split only: test seam for the worker restart budget. */
  readonly workerRestart?: DaemonWorkerRestartPolicy;
  /** Test seam for how long a window ticket can be presented (CAN-8039). */
  readonly windowTicketTtlMs?: number;
  /**
   * Test seam: provides chat titles for the pipeline history view. Production
   * passes nothing here until the chat service moves into the daemon (Lane 2).
   */
  readonly readChatTitles?: DaemonPipelineExecutionReadsOptions['readChatTitles'];
  /** Test seam for `core.feedback.*` local-only profile or work-owner resolution (CAN-9905). */
  readonly feedback?: {
    readonly localOnly?: boolean;
    readonly resolveWorkOwner?: DaemonFeedbackWorkOwnerResolver;
  };
  /** Test seam for overriding delegation read stores and probes (CAN-3166). */
  readonly delegationReads?: DaemonDelegationReadsOverrides;
}

export interface RunningCanopyDaemon {
  readonly descriptor: CanopyRuntimeDescriptor;
  readonly runtime: CanopyRuntime<CanopyDispatcher>;
  /**
   * Resolves with the reason when the control plane asks for a stop: `idle`
   * once the idle grace elapses, `accept loop failed` once no new client can
   * connect (CAN-7116).
   */
  readonly idle: Promise<string>;
  /**
   * Kernel phases 1–7, then endpoint close and descriptor removal. Concurrent
   * calls share one attempt; after a rejection a later call retries.
   */
  stop(reason: string): Promise<ShutdownReport>;
  /**
   * Ends every creation-capable owner: stops the Git read host unless phase 5
   * did, then refuses identity and permission helpers. Idempotent, bounded,
   * and never rejects; `false` means closure is unconfirmed.
   */
  seal(): Promise<boolean>;
  /** The Gits the daemon ran `check-ignore` with, for the Git receipt. */
  gitSelections(): GitReadSelections;
  /** Split only: the supervised worker's state; absent when bundled. */
  readonly worker?: () => DaemonWorkerStatus;
  /** CAN-9909 B2b: the delegation broker actors, for B4/B5 composition. */
  readonly delegationBrokers: DaemonDelegationBrokerHost;
}

/** Every operation the split core routes to its worker, as the worker declares them. */
function daemonWorkerDefinitions(): WorkerBindingDefinitions {
  const definitions: WorkerBindingDefinitions = {
    queries: {},
    instructions: {},
    streams: {},
  };
  for (const module of DAEMON_WORKER_MODULES) {
    Object.assign(definitions.queries, module.definitions.queries);
    Object.assign(definitions.instructions, module.definitions.instructions);
    Object.assign(definitions.streams, module.definitions.streams);
  }
  return definitions;
}

const uncertainRootPresence = new Set<W5RootPresence>();

const NO_GIT_SELECTIONS: GitReadSelections = Object.freeze({
  selections: Object.freeze([]),
  overflow: false,
});

/**
 * Activated ownership hosts W5 except in manual split-worker qualification.
 * The flag retains the legacy qualification composition until activation.
 */
async function selectW5Host(
  options: StartCanopyDaemonOptions,
): Promise<CreateDaemonW5Host | undefined> {
  if (options.splitWorker) return undefined;
  if (options.w5Host !== true && !isW5DaemonHostingRequired()) return undefined;
  if (options.createW5Host) return options.createW5Host;
  const { createDaemonW5Host } = await import('./w5-host');
  return createDaemonW5Host;
}

/**
 * The ownership rows that let this daemon serve `core.operation.*`, or
 * undefined: compiled ownership, never a runtime opt-in, as for W5. The
 * compiled rows name the daemon (CAN-6986 L5), and production composes the
 * ledger only where Electron main reaches it over an owner session
 * (`DAEMON_OPERATION_LEDGER_PLATFORMS`). Split mode serves none.
 */
function selectOperationLedger(options: StartCanopyDaemonOptions):
  | {
      readonly ownership?: readonly StorageOwnershipRow[];
      readonly retryAfterMs?: number;
    }
  | undefined {
  if (options.splitWorker) return undefined;
  const ownership = options.operationLedger?.ownership;
  if (
    ownership === undefined &&
    !DAEMON_OPERATION_LEDGER_PLATFORMS[hostPlatformOperatingSystem()]
  )
    return undefined;
  if (!isDaemonOperationLedgerOwner(ownership)) return undefined;
  const retryAfterMs = options.operationLedger?.retryAfterMs;
  return {
    ...(ownership && { ownership }),
    ...(retryAfterMs !== undefined && { retryAfterMs }),
  };
}

/**
 * What lets this daemon serve `core.pipeline.definition.*`, or undefined:
 * compiled ownership, never a runtime opt-in. Without a trusted test
 * composition, the daemon's production composition (CAN-7522): the compiled
 * rows keep pipeline_definitions legacy, so production composes nothing and
 * never touches the store or its replay receipts. Split mode serves none.
 */
function selectPipelineDefinitions(
  options: StartCanopyDaemonOptions,
  os: PlatformOperatingSystem,
): StartCanopyDaemonOptions['pipelineDefinitions'] {
  if (options.splitWorker) return undefined;
  const seam =
    options.pipelineDefinitions ??
    productionPipelineDefinitions({
      dataRoot: options.dataRoot,
      platform: os,
      bundledPipelinesDir: bundledPipelinesOverride(
        options.environment,
        isDevelopmentOrTestBuild(),
      ),
    });
  if (!isDaemonPipelineDefinitionOwner(os, seam.ownership)) return undefined;
  return seam;
}

/**
 * What lets this daemon serve the preferences document (CAN-8106), or
 * undefined: compiled ownership, never a runtime opt-in. The compiled rows
 * make the daemon the preferences writer (CAN-8422), so production composes
 * the document and uses it for the keep-awake reader.
 * Split mode serves none.
 */
/**
 * Global approval-rule writes go through the same repository queue, write
 * latch and `core.config.committed` publisher as `core.config.update`
 * (CAN-9909).
 */
function daemonPreferencesWritePath(
  document: DaemonPreferenceDocument,
): PreferencesApprovalsWritePath {
  return {
    repository: document.preferences.repository,
    events: document.commitEvents,
    admitWrite: () => document.writes.admit('client'),
  };
}

function selectPreferences(options: StartCanopyDaemonOptions):
  | {
      readonly ownership: readonly StorageOwnershipRow[];
      readonly migrationLedger: PreferenceMigrationLedger | undefined;
      readonly peers:
        | (() => Promise<readonly DaemonPreferencePeer[]>)
        | undefined;
      readonly activationRetryMs: number | undefined;
    }
  | undefined {
  if (options.splitWorker) return undefined;
  const ownership = options.preferences?.ownership ?? STORAGE_OWNERSHIP;
  if (!isDaemonPreferencesWriter(ownership)) return undefined;
  return {
    ownership,
    migrationLedger: options.preferences?.migrationLedger,
    peers: options.preferences?.peers,
    activationRetryMs: options.preferences?.activationRetryMs,
  };
}

/**
 * The other live processes on the data root, from their presence records. A
 * peer is a flip build when its record carries CAN-8141's
 * `preferencesOwner: 'daemon'`; an earlier build's, or an `unknown` one, is not.
 */
function presencePreferencePeers(
  dataRoot: string,
  platform: Pick<PlatformServices, 'supervision'>,
): () => Promise<readonly DaemonPreferencePeer[]> {
  return async () =>
    (
      await listW5RootPresencePeerRecords({
        dataRoot,
        inspect: (pid) => platform.supervision.inspectProcess({ pid }),
      })
    ).map(({ hostKind, daemonPreferencesOwner }) => ({
      hostKind,
      flipBuild: daemonPreferencesOwner,
    }));
}

/** Error causes as text; everything else as given. */
function logDetails(details: unknown): unknown {
  return details instanceof Error ? String(details) : details;
}

/** The preference document's log: one JSON line per entry on stderr. */
const DAEMON_PREFERENCE_LOG: DaemonPreferenceLog = {
  error: (message, error): void => {
    process.stderr.write(
      `${JSON.stringify({ level: 'error', message, error: String(error) })}\n`,
    );
  },
  warn: (message, details): void => {
    process.stderr.write(
      `${JSON.stringify({ level: 'warn', message, details: logDetails(details) })}\n`,
    );
  },
  info: (message, details): void => {
    process.stderr.write(
      `${JSON.stringify({ level: 'info', message, details: logDetails(details) })}\n`,
    );
  },
};

type AgentHostSelection =
  | {
      readonly kind: 'composed';
      /** The test seam's factory; without one, the daemon chat host. */
      readonly create: CreateDaemonAgentHost | undefined;
      readonly ownership: readonly StorageOwnershipRow[];
    }
  | {
      readonly kind: 'not_composed';
      readonly reason: DaemonAgentHostUnavailableReason;
    };

/**
 * The agent host when the ownership rows hand it to this daemon: compiled
 * ownership, never a runtime opt-in, as for W5. The compiled rows keep every
 * agent namespace with Electron main, so production selects nothing. Split
 * mode hosts none.
 */
function selectAgentHost(
  options: StartCanopyDaemonOptions,
  holdsChatPorts: boolean,
): AgentHostSelection | undefined {
  if (options.splitWorker) return undefined;
  const ownership = options.agentHost?.ownership ?? STORAGE_OWNERSHIP;
  if (!isAgentDaemonHostingRequired(ownership)) return undefined;
  if (!selectOperationLedger(options))
    return { kind: 'not_composed', reason: 'no_operation_ledger' };
  if (!holdsChatPorts)
    return { kind: 'not_composed', reason: 'chat_ports_in_use' };
  return { kind: 'composed', create: options.createAgentHost, ownership };
}

/**
 * The eager open, under the startup claim and before the graph. Only a log
 * another process holds (`WRITER_UNAVAILABLE`, such as an older desktop's
 * in-process host or a backup) degrades the daemon, once that host's worker
 * has exited; every other open failure refuses startup, fail-closed. A
 * maintenance-held root never gets here: maintenance holds the startup claim
 * for its whole run, so the claim refuses first, with or without the flag.
 * A maintenance record without the claim is the host cohort's (CAN-3795 B7).
 */
async function openW5Host(
  w5: DaemonW5Host,
): Promise<DaemonW5HostUnavailableReason | undefined> {
  try {
    await w5.open();
    return undefined;
  } catch (error) {
    if (
      error instanceof W5CommitLogError &&
      error.code === 'WRITER_UNAVAILABLE' &&
      (await w5Exited(w5))
    )
      return 'writer_unavailable';
    const message = error instanceof Error ? error.message : String(error);
    const text = `Service ${DAEMON_W5_HOST_SERVICE} failed to start: ${message}`;
    // Keeps its closed evidence so the exit code names it (CAN-10339).
    if (error instanceof W5DataFolderRefusedError)
      throw Object.assign(new W5DataFolderRefusedError(error.evidence, text), {
        cause: error,
      });
    throw Object.assign(new Error(text), { cause: error });
  }
}

/** Disposes the core-owned vault before sealing the platform closure gate. */
export function sealDaemonClosure(
  gate: ClosureGate,
  directory: DaemonDirectoryInputs | undefined,
  w5?: DaemonW5Host,
  vault?: DaemonVault,
  native?: NativeSecretProtectionOwner,
): Promise<boolean> {
  native?.closeAdmission();
  return sealClosure(gate, directory, w5, async (signal) => {
    const disposal = vault?.dispose();
    const drained = native?.drain(signal) ?? Promise.resolve(true);
    const [, confirmed] = await Promise.all([disposal, drained]);
    return confirmed;
  });
}

/** Past phase 7's 5 s; CAN-8314's 60 s wait still covers the stop. */
const PREFERENCE_STOP_SETTLE_MS = 10_000;

/** The least time between file_annotations owner flip retries, as preferences'. */
const ANNOTATION_FLIP_RETRY_MS = 10_000;

/**
 * Waits for `work`, at most `ms` or until `signal` aborts; past either the
 * work goes on in the background (CAN-8592).
 */
async function withinReadiness(
  work: Promise<void>,
  signal: AbortSignal | undefined,
  ms: number,
): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort = (): void => undefined;
  try {
    await Promise.race([
      work,
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, ms);
        onAbort = resolve;
        if (signal?.aborted) resolve();
        signal?.addEventListener('abort', onAbort, { once: true });
      }),
    ]);
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', onAbort);
  }
}

/** Whether `work` settles within `ms`; the timer never outlives the race. */
async function settlesWithin(
  work: Promise<void>,
  ms: number,
): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      work.then(() => true),
      new Promise<boolean>((resolve) => {
        timer = setTimeout(() => resolve(false), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/** Stops the W5 host, if any; whether no W5 worker can still hold the log. */
async function w5Exited(w5: DaemonW5Host | undefined): Promise<boolean> {
  if (!w5) return true;
  return (await w5.stop().catch(() => 'unconfirmed')) === 'stopped';
}

/** Composes the host platform, startup claim, bundled graph, and publication. */
export async function startCanopyDaemon(
  options: StartCanopyDaemonOptions,
): Promise<RunningCanopyDaemon> {
  const signal = options.startupSignal;
  let cancel = (): Promise<boolean> => Promise.resolve(false);
  let rejectStop: (error: Error) => void = (): void => undefined;
  const stopped = new Promise<never>((_resolve, reject) => {
    rejectStop = reject;
  });
  const onAbort = (): void => {
    void cancel().then((sealed) => {
      options.recordStartupSeal?.(sealed);
      rejectStop(new Error('Daemon startup stopped.'));
    });
  };
  signal?.addEventListener('abort', onAbort, { once: true });
  const starting = startOwnedDaemon(options, (cleanup) => {
    cancel = cleanup;
  });
  if (signal?.aborted) onAbort();
  try {
    return await Promise.race([starting, stopped]);
  } finally {
    signal?.removeEventListener('abort', onAbort);
  }
}

async function startOwnedDaemon(
  options: StartCanopyDaemonOptions,
  ownCancellation: (cleanup: () => Promise<boolean>) => void,
): Promise<RunningCanopyDaemon> {
  let startupComplete = false;
  let publicationAdmitted = false;
  let startupExpired = false;
  const publicationLifetime = new AbortController();
  const checkStartup = (): void => {
    if ((!startupComplete && !publicationAdmitted) || startupExpired)
      options.startupSignal?.throwIfAborted();
  };
  checkStartup();
  // First: a W5 host that fails to load starts no helper and writes nothing.
  const createW5Host = await selectW5Host(options);
  const timing = options.startupTiming;
  timing?.mark('w5_host_selected');
  checkStartup();
  // The endpoint family verifies claims the port below issues.
  const claimPort: { current?: CanopyStartupClaimPort } = {};
  const os = hostPlatformOperatingSystem();
  // Windows execution trees start suspended inside their job object, and the
  // wake lock sets the thread execution state, through this addon (CAN-5140,
  // CAN-5091).
  const nativePath =
    os === 'win32'
      ? (options.ownedChildAddon ?? daemonOwnedChildAddon(os))
      : undefined;
  // Windows split mode is out of CAN-5091; the parser already refuses W5 with it.
  if (options.splitWorker && (os === 'win32' || createW5Host))
    throw new Error('Split worker unavailable.');
  const decorate =
    options.platformFor ?? ((raw: PlatformServices): PlatformServices => raw);
  // The module that serves the pipe; the owner handover reuses it (CAN-6986).
  const pipeSecurity =
    os === 'win32'
      ? loadWindowsPipeSecurity(options.pipeSecurityModule ?? '')
      : undefined;
  const gate = createClosureGate(
    decorate(
      hostPlatformServices(
        createPlatformEndpointServices(os, {
          maxLiveClients: DAEMON_MAX_LIVE_CLIENTS,
          validateStartupClaim: (claim) =>
            claimPort.current?.verify(claim) ?? Promise.resolve(false),
          // Loaded before anything else so a missing resource fails closed early.
          ...(pipeSecurity && { namedPipeSecurity: pipeSecurity }),
        }),
        {
          windowsProcessPath: options.windowsProcessPath,
          ...(nativePath !== undefined && { ownedChildPath: nativePath }),
          trash: createDaemonTrashServices(os),
        },
      ),
    ),
    // The same selected helper as process inspection; absent refuses authority.
    os === 'win32' && options.windowsProcessPath
      ? {
          windowsPrincipal: windowsPrincipalObserver(
            options.windowsProcessPath,
            nativePath,
          ),
        }
      : {},
  );
  const { platform } = gate;
  let vault: DaemonVault | undefined;
  let cloudAccount: DaemonCloudAccountServices | undefined;
  let cloudAccountModule: RuntimeModule | undefined;
  let familySeedModule: RuntimeModule | undefined;
  // Composed after the vault (it needs the handover); closed until then.
  let spawnOwnerEpoch: SpawnOwnerEpoch | undefined;
  // CAN-5865 L10: gated on platform, not flavor: CI and the runner build dev.
  const windowsDeviceKeySeed =
    os === 'win32' || options.windowsDeviceKeySeed === true;
  const workflowVaultKeysSeed = options.workflowVaultKeysSeed !== false;
  let executionReadModule: RuntimeModule | undefined;
  let native: NativeSecretProtectionOwner | undefined;
  let directory: DaemonDirectoryInputs | undefined;
  let w5: DaemonW5Host | undefined;
  let rootPresence: W5RootPresence | undefined;
  let w5Unavailable: DaemonW5HostUnavailableReason | undefined;
  // W5e: the runtime and the W5 commit journal issue cursors in one epoch.
  let daemonEpoch: string | undefined;
  // Q8(a): the startup claim a W5 start holds from before the W5 host exists
  // until publication succeeds, or until a failed start's W5 worker exits.
  let held: CanopyDaemonHeldClaim | undefined;
  // Publication releases the held claim only once the endpoint is bound; the
  // endpoint then protects the root until the daemon withdraws it.
  const endpoint = { withdrawn: false };
  let sealing: Promise<boolean> | undefined;
  let startupFailed = false;
  let cancellingStartup = false;
  let stopAfterStartup: (() => Promise<ShutdownReport>) | undefined;
  // Set once the annotation flip runs: a failed or cancelled start switches
  // its retries off before it awaits anything.
  let haltAnnotationRetries = (): void => undefined;
  let startupQuiet = (): void => undefined;
  const quiet = new Promise<void>((resolve) => {
    startupQuiet = resolve;
  });
  // CAN-10348: the daemon's one user-environment resolver, shared by MCP
  // probes and repository Git reads. Creating it starts nothing (the capture
  // is lazy); seal, rollback and stop dispose it before any await, so no
  // login-shell capture outlives the daemon.
  const userEnvironment = createDaemonUserEnvironment();
  const undo: (() => Promise<unknown>)[] = [];
  let startupRollback: Promise<void> | undefined;
  const rollbackStartup = (): Promise<void> =>
    (startupRollback ??= (async (): Promise<void> => {
      userEnvironment.dispose?.();
      for (const step of undo)
        await Promise.resolve()
          .then(step)
          .catch(() => undefined);
      if (held && !held.released && (await w5Exited(w5))) {
        await claimPort.current?.release(held.current).catch(() => undefined);
        held.released = true;
      }
    })());
  const seal = (): Promise<boolean> => {
    userEnvironment.dispose?.();
    // CAN-5865 L10: seal is teardown (after stop, or a failed or cancelled
    // start), never a successful start's; stop and rollback dispose it too.
    spawnOwnerEpoch?.dispose();
    native?.closeAdmission();
    // Runtime shutdown drains account refresh in phase 4 and releases broker
    // routes in phase 6; this covers a startup that never reached them.
    // Disposal is idempotent.
    const accountDisposal = cloudAccount?.dispose();
    // Abort opening synchronously; disposal keeps submitted initialization alive.
    if (!cloudAccount) void vault?.dispose();
    return (sealing ??= sealClosure(gate, directory, w5, async (signal) => {
      signal.addEventListener('abort', () => publicationLifetime.abort(), {
        once: true,
      });
      const drained = native?.drain(signal) ?? Promise.resolve(true);
      await quiet;
      if (startupFailed) await rollbackStartup();
      else if (cancellingStartup) await stopAfterStartup?.();
      native?.closeAdmission();
      await accountDisposal;
      const disposal = vault?.dispose();
      const [, confirmed] = await Promise.all([disposal, drained]);
      return confirmed;
    }).then((confirmed) => {
      if (!confirmed) {
        startupExpired = true;
        publicationLifetime.abort();
      }
      return confirmed;
    }));
  };
  ownCancellation(() => {
    haltAnnotationRetries();
    cancellingStartup = true;
    endpoint.withdrawn = true;
    return seal();
  });

  try {
    // On Windows the gated principal is the first helper the daemon starts.
    let principal: Promise<string> | undefined;
    const observePrincipal = gate.windowsPrincipal;
    const windowsPrincipal =
      observePrincipal &&
      ((): Promise<string> => (principal ??= observePrincipal()));
    const { authorityId, canonicalDataRoot } =
      await deriveLocalAuthorityIdentity(
        { brandId: options.brandId, dataRoot: options.dataRoot },
        hostLocalAuthorityObservation(windowsPrincipal),
      );
    timing?.mark('authority_identity');
    checkStartup();
    if (canonicalDataRoot !== options.dataRoot)
      throw new LocalAuthorityIdentityError('invalid_root');
    checkStartup();
    // Worktree key seams read this root's lists until this daemon stops.
    const uninstallRowSource = installDaemonWorktreeRowSource(options.dataRoot);
    undo.push(() => Promise.resolve(uninstallRowSource()));
    // Detected-plan lists read this root's files, as Electron main resolves them.
    const uninstallDetectedPlans = installDetectedPlansPathResolver(
      createDaemonDetectedPlansPathResolver(options.dataRoot),
    );
    undo.push(() => Promise.resolve(uninstallDetectedPlans()));
    // Chat storage seams read this root until this daemon stops. One chat host
    // per process: a second daemon with another root serves no chat.
    let uninstallChatPorts: (() => void) | undefined;
    try {
      uninstallChatPorts = installDaemonChatHostPorts({
        dataRoot: canonicalDataRoot,
        ...(options.toolsNamespace !== undefined && {
          toolsNamespace: options.toolsNamespace,
        }),
      });
      undo.push(() => Promise.resolve(uninstallChatPorts?.()));
    } catch (error) {
      if (!(error instanceof DaemonChatPortsInUseError)) throw error;
    }
    // CAN-9909: delegation control storage reads the host OS port. The chat
    // host installs it when a tools namespace is set; otherwise this daemon
    // holds it under its brand until it stops. A second daemon in the process
    // under another brand keeps the first install (only the OS port is read).
    let uninstallDelegationPorts: (() => void) | undefined;
    if (
      uninstallChatPorts === undefined ||
      options.toolsNamespace === undefined
    ) {
      try {
        uninstallDelegationPorts = installDelegationHostPorts({
          operatingSystem: hostOperatingSystem,
          toolsNamespace: options.toolsNamespace ?? options.brandId,
        });
        undo.push(() => Promise.resolve(uninstallDelegationPorts?.()));
      } catch (error) {
        if (!(error instanceof DelegationHostPortsConflictError)) throw error;
      }
    }
    const resolveScope = await createFilesystemScopeResolver({
      canonicalDataRoot,
      authorityId,
      targetId: CANOPY_IN_PROCESS_WORKER_TARGET_ID,
      coworkManagedDirName: options.coworkManagedDirName,
      paths: { join, resolve, isAbsolute, sep, basename },
      rootIdentity: readNativeRootIdentity,
    });
    // CAN-4730 E2-G: one fence key per worktree, checked on the core before
    // any write reaches a bundled or split worker.
    // CAN-9912 L6 (Ruling 13:58): a custom Bot's home keys its own fence.
    const lookupWorktreeRoot = withBotHomeRootLookup(
      daemonWorktreeRootLookup(resolveScope),
      canonicalDataRoot,
    );
    // CAN-9910: worktrees whose data a lifted dataCleanup hold removed, so a
    // late detected-plan scan can't recreate it before the row goes.
    const cleanedWorktreeData = createCleanedWorktreeData();
    const mutationFence = createMutationFenceRegistry(
      // A dataCleanup hold fences the worktree's data under the data root by
      // its worktree ID, with or without a checkout or a row.
      (target) =>
        target.hold === 'dataCleanup'
          ? Promise.resolve(
              worktreeDataFenceKey(target.workspaceId, target.worktreeId),
            )
          : worktreeFenceKey(
              target.workspaceId,
              target.worktreeId,
              lookupWorktreeRoot,
            ),
      {
        // No native UI in the daemon: a lost owner shows in the log.
        onAwaitingOwnerOverdue: (waitedMs) =>
          process.stderr.write(awaitingOwnerLogLine('overdue', waitedMs)),
        onAwaitingOwnerRecovered: (waitedMs) =>
          process.stderr.write(awaitingOwnerLogLine('recovered', waitedMs)),
        onDataCleanupReleased: (key) => cleanedWorktreeData.released(key),
      },
    );
    const mutationFenceGuard = createMutationFenceGuard({
      registry: mutationFence,
      lookupWorktreeRoot,
      // CAN-4731: a merge or branch delete is fenced by every worktree.
      listRecordedWorktrees: async (workspaceId) =>
        readRecordedWorktreeIds(
          workspaceId,
          await resolveScope({ workspaceId }, 'roots'),
        ),
    });
    const mutationFenceModule = createMutationFenceModule(mutationFence);
    const destructiveJournalModule =
      destructiveJournal.createDaemonDestructiveJournalModule({
        dataRoot: canonicalDataRoot,
      });
    // CAN-9912 L6 D3-0 (Ruling 9792): one lifecycle turn per workspace,
    // composed once. Retention takes it, and is refused while the owner's
    // published split lock holds a worktree of the workspace.
    const retentionLifecycle: W5RetentionLifecycle = {
      serializer: createWorkspaceLifecycleSerializer(),
      retentionBusy: (workspaceId) =>
        mutationFence.workspaceHeld(workspaceId, 'splitLock')
          ? W5_RETENTION_SPLIT_LOCKED_MESSAGE
          : undefined,
    };
    const folderCommitAddonPath =
      options.ownedChildAddon ?? daemonFolderCommitAddon(os);
    let panelLayoutConfinedWrite: ConfinedAtomicWrite | undefined;
    let coworkFolderEntryCommit: FolderEntryCommit | undefined;
    if (folderCommitAddonPath !== undefined) {
      try {
        panelLayoutConfinedWrite = loadConfinedAtomicWrite(
          os,
          folderCommitAddonPath,
        );
      } catch {
        panelLayoutConfinedWrite = undefined;
      }
      try {
        coworkFolderEntryCommit = loadFolderEntryCommit(
          os,
          folderCommitAddonPath,
        );
      } catch {
        coworkFolderEntryCommit = undefined;
      }
    }
    const panelLayoutWorktreeAdmission = {
      ...(panelLayoutConfinedWrite !== undefined && {
        confinedWriteAtomic: panelLayoutConfinedWrite,
      }),
      assertDataCleanupHeld: (key: string): void => {
        mutationFence.assertHeld(key, 'dataCleanup');
      },
      admitWorktreeDataKey: (
        key: string,
        scope: { readonly workspaceId: string; readonly worktreeId: string },
      ): (() => void) =>
        // Use fence-only admission so maintenance initialize replays (including
        // existing-mode no-ops) and failed writes still enforce owner readiness
        // and dataCleanup draining without recording worktree activity or
        // postponing Auto Delete.
        mutationFence.admit(key, scope, 'fence'),
      listRecordedWorktrees: async (
        workspaceId: string,
      ): Promise<readonly string[] | null> => {
        try {
          const ids = await readRecordedWorktreeIds(
            workspaceId,
            await resolveScope({ workspaceId }, 'roots'),
          );
          return typeof ids === 'symbol' ? null : ids;
        } catch {
          return null;
        }
      },
    };
    // CAN-8039: window tickets and grants; the guard checks window callers only.
    const windowAdmission = createDaemonWindowAdmission({
      ...(options.windowTicketTtlMs !== undefined && {
        ticketTtlMs: options.windowTicketTtlMs,
      }),
    });
    // CAN-9221: every forwarded Git write waits for its repository;
    // CAN-9912: `worker.git.action.cancel` cancels queued/active actions on the same registry.
    const gitActionCancellation = createDaemonGitActionCancellationRegistry();
    // One chain: the serialized guard's, and worktree create's own cleanup
    // by repository path (CAN-10304 ruling (a)).
    const gitRepositoryChain = createGitRepositoryChain();
    const serializedGuard = createSerializedGitWriteGuard({
      chain: gitRepositoryChain,
      fence: mutationFenceGuard,
      repositoryKey: createRecordedGitRepositoryKeys({
        dataRoot: canonicalDataRoot,
        authorityId,
        recordsTargetId: CANOPY_IN_PROCESS_WORKER_TARGET_ID,
        os,
        arch: process.arch,
      }),
      actionCancellation: gitActionCancellation,
      onHeldPastCeiling: (held) =>
        process.stderr.write(gitWriteHeldLogLine(held)),
    });
    const instructionGuard: RuntimeInstructionGuard = (
      operation,
      params,
      context,
    ) => {
      windowAdmission.instructionGuard(operation, params, context);
      assertDaemonPullRequestWrite(operation);
      refuseUnlistedWorktreeWrite(operation);
      refuseUnroutedWorktreeLifecycle(operation);
      refuseUnadmittedGitBridgeOrigin(operation, params, context);
      return serializedGuard(operation, params, context);
    };
    checkStartup();
    await prepareCanopyDaemonRuntimeDirectory(canonicalDataRoot, platform);
    timing?.mark('runtime_directory');
    checkStartup();
    rootPresence = await acquireW5RootPresence(
      canonicalDataRoot,
      'host',
      'daemon',
      () => platform.supervision.inspectProcess({ pid: process.pid }),
    );
    timing?.mark('w5_root_presence');
    // Only the daemon that holds the root writes the log: a refused or
    // losing start leaves nothing in the data root.
    timing?.open(canonicalDataRoot);
    checkStartup();
    const identityContext = {
      authorityId,
      canonicalDataRoot,
      ...(windowsPrincipal && {
        windowsPrincipalSid: await windowsPrincipal(),
      }),
    };
    checkStartup();
    native = options.nativeProtectionFor?.(platform, identityContext);
    const slots = native
      ? await native.services
      : ((await options.secretProtectionFor?.(platform, identityContext)) ??
        null);
    const loadFailure = native ? await native.failure : null;
    timing?.mark('native_services');
    checkStartup();
    vault = createDaemonVault({
      cloudAccountSelected:
        options.cloudAccount !== undefined &&
        (options.cloudAccount.activationSelected ??
          CLOUD_ACCOUNT_AUTHORITY_COMPOSITION_SELECTED),
      secureDataRoot: options.secureDataRoot,
      platform,
      slots,
      loadFailure,
      ...(options.migration && {
        migrationSlots: ['remote-control-device-key'],
      }),
      ...(options.vaultFamilyRows && { rows: options.vaultFamilyRows }),
      selectedFamilies: [
        ...(windowsDeviceKeySeed
          ? [REMOTE_CONTROL_DEVICE_KEY_MIRROR_FAMILY_ROW.family]
          : []),
        ...(workflowVaultKeysSeed
          ? [WORKFLOW_VAULT_KEYS_FAMILY_ROW.family]
          : []),
      ],
    });
    const ownedVault = vault;
    const credentialIdentity = options.githubCredentialIdentity ?? {
      brandId: options.brandId,
      build: '',
    };
    const legacyGeneration =
      options.githubCredentials?.legacyGeneration ??
      createLegacyPatGenerationReader({
        identity: credentialIdentity,
        paths: options.legacyPatPaths ?? [],
      });
    const githubCredentials = createGitHubCredentialAuthority({
      identity: credentialIdentity,
      repository: () => ownedVault.repository(),
      probeKeyIfDue: () => ownedVault.probeKeyIfDue(),
      writer: () => ownedVault.writer(GITHUB_PAT_FAMILY_ROW.family),
      fences: createGitHubCredentialFenceStore({
        secureDataRoot: options.secureDataRoot,
        secureFiles: platform.secureFiles,
      }),
      legacyGeneration,
    });
    // CAN-4109: daemon credential writes, like desktop saves, end the
    // daemon's cached pull request reads.
    const githubCredentialEpoch = createGitHubCredentialEpoch({
      authority: githubCredentials,
      legacyGeneration: () => legacyGeneration(credentialIdentity),
    });
    const githubLeases = createGitHubCredentialLeasePort({
      source: githubCredentials,
      signal: ownedVault.signal,
    });
    await options.githubCredentials?.seed?.(githubCredentials, githubLeases);
    timing?.mark('vault_ready');
    checkStartup();
    const feedbackFlushRef: { trigger?: () => void } = {};
    const telemetrySyncConfirmRef: {
      trigger?: (probe?: CloudAccountSessionProbe) => void;
    } = {};
    if (
      options.cloudAccount &&
      (options.cloudAccount.activationSelected ??
        CLOUD_ACCOUNT_AUTHORITY_COMPOSITION_SELECTED)
    ) {
      const composed = createDaemonCloudAccountServices({
        repository: () => ownedVault.repository(),
        probeKeyIfDue: () => ownedVault.probeKeyIfDue(),
        writer: () => ownedVault.writer('cloud-account'),
        cloud: options.cloudAccount.cloud,
        events: {
          onChange: (record) => {
            if (record !== null) feedbackFlushRef.trigger?.();
          },
          onConfirm: (probe) => {
            feedbackFlushRef.trigger?.();
            telemetrySyncConfirmRef.trigger?.(probe);
          },
        },
      });
      cloudAccount = composed;
      // Independent client sign-in stays local; only selected composition
      // constructs daemon custody and serves the account operations.
      cloudAccountModule = composed.module;
    }
    const linearGeneration = createLegacyPatGenerationReader({
      identity: credentialIdentity,
      paths: options.legacyLinearPaths ?? [],
    });
    // CAN-10593: the kind's active row, the mirror until the owned row's
    // switch (L-3b); every Linear consumer below composes this one authority.
    const linearRow =
      daemonVaultFamilyRowForKind('linear.apiToken', options.vaultFamilyRows) ??
      LINEAR_TOKEN_FAMILY_ROW;
    const linearOwned = linearRow.custody === 'owned';
    const linearCredentials = createVaultFamilyAuthority({
      row: linearRow,
      identity: credentialIdentity,
      repository: () => ownedVault.repository(),
      probeKeyIfDue: () => ownedVault.probeKeyIfDue(),
      writer: () => ownedVault.writer(linearRow.family),
      journal: () => ownedVault.familyJournal(linearRow.family),
      legacyGeneration: linearGeneration,
    });
    // CAN-10292: Lane 3 composes this into its in-daemon execution reader.
    const linearExecutionSource: VaultFamilyExecutionSource = {
      row: linearRow,
      authority: linearCredentials,
    };
    options.linearCredentials?.composed?.(linearExecutionSource);
    // CAN-10295: the generation hashes `<secure>/environments.json` only;
    // main migrates the legacy copies on its next read.
    const environmentsPath = join(options.secureDataRoot, 'environments.json');
    const environmentsGeneration = createLegacyPatGenerationReader({
      identity: credentialIdentity,
      paths: [environmentsPath],
    });
    const userEnvironmentVault = createUserEnvironmentVault({
      authority: createVaultFamilyAuthority({
        row: USER_ENVIRONMENT_SECRETS_FAMILY_ROW,
        identity: credentialIdentity,
        repository: () => ownedVault.repository(),
        probeKeyIfDue: () => ownedVault.probeKeyIfDue(),
        writer: () =>
          ownedVault.writer(USER_ENVIRONMENT_SECRETS_FAMILY_ROW.family),
        journal: () =>
          ownedVault.familyJournal(USER_ENVIRONMENT_SECRETS_FAMILY_ROW.family),
        legacyGeneration: environmentsGeneration,
      }),
      identity: credentialIdentity,
      legacyGeneration: environmentsGeneration,
      names: defaultEnvironmentNames(
        options.brandDisplayName ?? options.brandId,
      ),
    });
    // CAN-5865 q-11 route B: the Windows device key, sealed to the spawn
    // secret. The generation hashes the exact key-file bytes, so a rotation
    // fences the copy.
    const deviceKeyGeneration = windowsDeviceKeySeed
      ? createLegacyPatGenerationReader({
          identity: credentialIdentity,
          paths: [join(options.dataRoot, REMOTE_CONTROL_DEVICE_KEY_FILE)],
        })
      : undefined;
    const deviceKeyMirror = deviceKeyGeneration
      ? createRemoteControlDeviceKeyMirrorFamily({
          row: REMOTE_CONTROL_DEVICE_KEY_MIRROR_FAMILY_ROW,
          authority: createVaultFamilyAuthority({
            row: REMOTE_CONTROL_DEVICE_KEY_MIRROR_FAMILY_ROW,
            identity: credentialIdentity,
            repository: () => ownedVault.repository(),
            probeKeyIfDue: () => ownedVault.probeKeyIfDue(),
            writer: () =>
              ownedVault.writer(
                REMOTE_CONTROL_DEVICE_KEY_MIRROR_FAMILY_ROW.family,
              ),
            journal: () =>
              ownedVault.familyJournal(
                REMOTE_CONTROL_DEVICE_KEY_MIRROR_FAMILY_ROW.family,
              ),
            legacyGeneration: deviceKeyGeneration,
          }),
          legacyGeneration: deviceKeyGeneration,
          epoch: {
            state: () => spawnOwnerEpoch?.state() ?? 'closed',
            unseal: (family, generation, envelope) => {
              if (!spawnOwnerEpoch)
                throw new Error('The spawn owner epoch is closed.');
              return spawnOwnerEpoch.unseal(family, generation, envelope);
            },
          },
          observe: () =>
            observeRemoteControlDeviceKeySource({ dataRoot: options.dataRoot }),
        })
      : undefined;
    // CAN-10549 (WF-1b): main's workflow data keys, sealed to the spawn
    // secret on every OS. The generation hashes the exact key-file bytes;
    // with no file there is nothing to seed.
    let workflowVaultKeys: IntegrationCredentialFamily | undefined;
    if (workflowVaultKeysSeed) {
      const workflowKeysGeneration = createLegacyPatGenerationReader({
        identity: credentialIdentity,
        paths: [join(options.dataRoot, WORKFLOW_VAULT_KEYS_FILE)],
      });
      const workflowKeysAuthority = createVaultFamilyAuthority({
        row: WORKFLOW_VAULT_KEYS_FAMILY_ROW,
        identity: credentialIdentity,
        repository: () => ownedVault.repository(),
        probeKeyIfDue: () => ownedVault.probeKeyIfDue(),
        writer: () => ownedVault.writer(WORKFLOW_VAULT_KEYS_FAMILY_ROW.family),
        journal: () =>
          ownedVault.familyJournal(WORKFLOW_VAULT_KEYS_FAMILY_ROW.family),
        legacyGeneration: workflowKeysGeneration,
      });
      // Val's condition 3: a seed conflict fails every daemon writer closed.
      const conflicts = createWorkflowVaultKeysConflictMarker({
        secureDataRoot: options.secureDataRoot,
        secureFiles: platform.secureFiles,
      });
      workflowVaultKeys = createWorkflowVaultKeysFamily({
        authority: workflowKeysAuthority,
        legacyGeneration: workflowKeysGeneration,
        epoch: {
          state: () => spawnOwnerEpoch?.state() ?? 'closed',
          unseal: (family, generation, envelope) => {
            if (!spawnOwnerEpoch)
              throw new Error('The spawn owner epoch is closed.');
            return spawnOwnerEpoch.unseal(family, generation, envelope);
          },
        },
        conflicts,
      });
      // Not the chat-scope provider: the first daemon workflow writer installs it.
      options.workflowVaultKeys?.composed?.(
        createDaemonWorkflowRecordSealer({
          authority: workflowKeysAuthority,
          conflicts,
        }),
      );
    }
    // Lane 4 (CAN-9910) wires these into its launches and execution reader.
    options.userEnvironment?.composed?.({
      injector: userEnvironmentVault.injector,
      executionSource: userEnvironmentVault.executionSource,
    });
    const vaultModule = createVaultModule(vault);
    // CAN-10238: one entry per served `credential.set` family; a family joins
    // with its row, legacy paths and fence (q-15), never bespoke code.
    const credentialsModule = createIntegrationCredentialFamiliesModule({
      identity: credentialIdentity,
      families: [
        {
          row: GITHUB_PAT_FAMILY_ROW,
          authority: githubCredentialEpoch.authority,
          legacyGeneration,
        },
        {
          row: linearRow,
          authority: linearCredentials,
          legacyGeneration: linearGeneration,
        },
      ],
    });
    // CAN-10238 CF-0r: lease-bound; answers custodyLegacy until a row is
    // owned. CAN-10593 serves the Linear token once its owned row is active.
    const executionSecretsModule = createVaultExecutionReadModule({
      ...(options.vaultFamilyRows && { rows: options.vaultFamilyRows }),
      families: [linearExecutionSource],
    });
    executionReadModule = executionSecretsModule;
    // CAN-10293: the generic family seed. A family joins with its active
    // `wire.op: 'family'` row, authority and legacy generation: the
    // environments (CAN-10295) and, on Windows, the device key (CAN-5865).
    const familySeed = createVaultFamilySeedModule({
      identity: credentialIdentity,
      families: [
        userEnvironmentVault.family,
        ...(deviceKeyMirror ? [deviceKeyMirror] : []),
        ...(workflowVaultKeys ? [workflowVaultKeys] : []),
      ],
    });
    familySeedModule = familySeed;
    const hostCaller: CanopyCallerDescriptor = {
      principalId: 'core',
      clientInstanceId: 'daemon-host',
      authorityId,
      interfaceKind: 'daemon',
      grants: ['core.runtime.read'],
    };
    const self = await platform.supervision.inspectProcess({
      pid: process.pid,
    });
    checkStartup();
    if (self.state !== 'running')
      throw new Error('Daemon process identity is unverifiable.');
    const { startIdentity } = self;
    const claims = createCanopyStartupClaimPort({
      dataRoot: options.dataRoot,
      owner: { pid: process.pid, startIdentity },
      inspectProcess: async (pid, signal) => {
        const found = await platform.supervision.inspectProcess({
          pid,
          signal,
        });
        if (found.state === 'running')
          return { kind: 'alive', startIdentity: found.startIdentity };
        return { kind: found.state === 'absent' ? 'dead' : 'unknown' };
      },
      // CAN-8679: no PostHog in the daemon; the reclaim shows in its log.
      onGuardRecovered: (recovery) => {
        process.stderr.write(
          `${JSON.stringify({ level: 'warn', message: 'Removed a startup guard left by a stopped process', details: recovery })}\n`,
        );
      },
    });
    claimPort.current = claims;

    const preferenceSelection = selectPreferences(options);
    const chatHostSelected =
      selectAgentHost(options, uninstallChatPorts !== undefined)?.kind ===
        'composed' && !options.createAgentHost;
    // Q8(a): a W5 writer exists only under the startup claim, acquired or
    // adopted here, before the graph, and handed to publication as held.
    if (createW5Host) {
      checkStartup();
      await prepareCanopyDaemonRuntimeDirectory(canonicalDataRoot, platform);
      checkStartup();
      const startup = options.claimHandle
        ? await claims.adopt(options.claimHandle)
        : await claims.tryAcquire(undefined, { recoverDeparted: true });
      if (startup.kind !== 'acquired')
        throw new Error('Startup claim unavailable.');
      // CAN-7672: reports a stranded claim this start recovered (an adopted
      // claim's recovery was the launcher's). Windows owned-child launches send
      // stderr to NUL until CAN-7669; POSIX, direct launches and tests keep it.
      if (startup.recovered && !options.claimHandle)
        process.stderr.write(
          `${JSON.stringify({ level: 'warn', message: 'Recovered a startup claim left by a stopped process', details: startup.recovered })}\n`,
        );
      timing?.mark('startup_claim');
      const claim: CanopyDaemonHeldClaim = {
        current: startup.handle,
        released: false,
        ...(startup.recovered && { recovered: startup.recovered }),
      };
      held = claim;
      checkStartup();
      daemonEpoch = `runtime:${randomUUID()}`;
      const endpointProtects = (): boolean =>
        claim.released && !endpoint.withdrawn;
      checkStartup();
      w5 = createW5Host({
        canonicalDataRoot,
        os: platform.os,
        daemonEpoch,
        // CAN-8106: one core.events, so the preference commits share W5e's
        // journal; CAN-6995 C3: so do the chat host's turn frames.
        ...((preferenceSelection || chatHostSelected) && {
          eventFamilies: [
            ...(preferenceSelection ? [CORE_CONFIG_EVENT_FAMILY] : []),
            ...(chatHostSelected
              ? [CORE_CHAT_TURN_EVENT_FAMILY, CORE_SEARCH_EVENT_FAMILY]
              : []),
          ],
        }),
        // Every worker start, including a relaunch, needs live protection.
        // Rechecked after the claim check: publication may release it then.
        admission: async () => {
          checkStartup();
          if (endpointProtects()) return;
          const claimHeld =
            !claim.released && (await claims.identity(claim.current));
          checkStartup();
          if (claimHeld || endpointProtects()) return;
          throw new Error('W5 host protection lapsed.');
        },
      });
      w5Unavailable = await openW5Host(w5);
      timing?.mark('w5_opened');
      // Degraded: no W5 host, so no record port, events or their grants.
      if (w5Unavailable) w5 = undefined;
    }

    checkStartup();
    let runtime: RuntimeProfileGraph;
    // CAN-9912: the bundled graph's shadow owner, whose pins end with their lease.
    let repoShadowHosts: RecordedWorkerGitHosts | undefined;
    let worker: (() => DaemonWorkerStatus) | undefined;
    // The daemon's hosted settings command, handed out with its W5 modules.
    let hostedUpdateScripts:
      | CoreWorkspaceMetadataHost['updateScripts']
      | undefined;
    const receiveHostedUpdateScripts = (
      update: CoreWorkspaceMetadataHost['updateScripts'],
    ): void => {
      hostedUpdateScripts = update;
    };
    // CAN-9911 T03: the bundled worker's plugin catalog publication; the
    // split worker serves none, so its peer finds the operations unadvertised.
    let catalogCache: RuntimeModule | undefined;
    // CAN-9911: the bundled worker's catalog materialization; split serves none.
    let catalogMaterialization: DaemonCatalogMaterialization | undefined;
    // CAN-9911 L5: the source writes' host, where the marketplace host runs.
    let catalogSourceHost: DaemonCatalogSourceHost | undefined;
    // CAN-5088: the bundled composition's terminals; split serves none yet.
    let terminals: RuntimeModule | undefined;
    let managedTerminals: DaemonManagedTerminalPort | undefined;
    // CAN-9909 B4 Batch 1: daemon-hosted Claude worker runner; bundled only.
    let claudeWorkerRunner:
      | ReturnType<typeof createDaemonClaudeWorkerRunner>
      | undefined;
    // CAN-9905: shell profile listing runs in the bundled composition on
    // macOS, Linux, and Windows, independent of `options.terminals`.
    let terminalProfiles: RuntimeModule | undefined;
    // CAN-5089: the bundled composition's code graph; split serves none yet.
    let codeGraph: RuntimeModule | undefined;
    // CAN-5087: the bundled composition's scripts; split serves none yet.
    let scripts: RuntimeModule | undefined;
    // CAN-4737: the setup cancel over the scripts module's worker.
    let worktreeSetup: RuntimeModule | undefined;
    // CAN-7973: script definition list and get, with the scripts module.
    let scriptDefinitions: RuntimeModule | undefined;
    // CAN-4109: pull request get, list and mergeQueue.get.
    let pullRequestReads:
      | ReturnType<typeof createDaemonPullRequestReads>
      | undefined;
    // CAN-9912 L6: core.integration.github.repositories.read, peer only.
    let githubRepositories:
      | ReturnType<typeof createDaemonGitHubRepositoriesModule>
      | undefined;
    // CAN-9911 BF1 (#13636 residual 5): the provider launcher stops with us.
    let stopMarketplaceLauncher: (() => Promise<void>) | undefined;
    const unregisterHeapHooks: (() => void)[] = [];
    // CAN-9910 S1: project workflow discovery and the share-link catalog.
    const pipelineProjects = createDaemonPipelineProjectsModule({
      dataRoot: canonicalDataRoot,
      projectConfigDirNames: options.projectConfigDirNames ?? [
        options.coworkManagedDirName,
      ],
      warn: (message): void =>
        DAEMON_PREFERENCE_LOG.warn(message, { consumer: 'pipeline_projects' }),
    });
    // CAN-8801: workspace instruction reads with the daemon's Git reader.
    let workspaceInstructions: RuntimeModule | undefined;
    // CAN-9910 S6: pipeline package installs, readiness, and dismissals store.
    const pipelinePackages = createDaemonPipelinePackagesModule({
      dataRoot: canonicalDataRoot,
      environment: options.environment,
      warn: (message): void =>
        DAEMON_PREFERENCE_LOG.warn(message, { consumer: 'pipeline_packages' }),
    });
    // CAN-9910 P1a: pipeline model alias choices, an opted-in legacy writer.
    const pipelinePreferences = createDaemonPipelinePreferencesModule({
      dataRoot: canonicalDataRoot,
    });
    // CAN-9912: repository rules, the workspace_repo_rules writer.
    let workspaceRepoRules: RuntimeModule | undefined;
    // CAN-9912 L6: the external project import's provider presence probe.
    let externalProviderPresence: RuntimeModule | undefined;
    let coworkFolderCheck: RuntimeModule | undefined;
    // CAN-4098: the archived container list, read-only over main's archive;
    // CAN-9908: an archived chat, from its committed v2 storage, read-only.
    const archiveListHost = createDaemonArchiveListHost({
      dataRoot: canonicalDataRoot,
    });
    const archiveChatSource = {
      dataRoot: canonicalDataRoot,
      host: archiveListHost,
      ownership: options.agentHost?.ownership ?? STORAGE_OWNERSHIP,
    };
    // CAN-9912: archived pull requests, live over S2c's GitHub reader.
    const archiveReads = withDaemonArchivePullRequestRefresh(
      createCoreArchiveListReadModule(
        archiveListHost,
        createDaemonArchiveChatGet(archiveChatSource),
      ),
      {
        dataRoot: canonicalDataRoot,
        readOriginUrl: async (repoPath) => {
          if (!directory) throw new Error('Git is unavailable.');
          return (
            await directory.git.read({ kind: 'origin-url' }, repoPath, {
              signal: AbortSignal.timeout(GIT_PROBE_TIMEOUT_MS),
              environment: undefined,
            })
          ).trim();
        },
        referenceRoot: (path) =>
          directory
            ? gitReferenceRepoRoot(directory.git, GIT_PROBE_TIMEOUT_MS)(path)
            : Promise.resolve(path),
        prTrackingReader: () => pullRequestReads?.prTrackingReader,
        resolveGitExecutable: (signal): Promise<string> =>
          directory
            ? directory.selectGitExecutable(signal)
            : Promise.reject(new Error('Git is unavailable.')),
      },
    );
    // CAN-9912: an archived container's chat list and viewer tab, read the
    // same way on the same grant.
    const archiveChatReads = createCoreArchiveChatReadModule(
      createDaemonArchiveChatReads(archiveChatSource),
    );
    // CAN-9910 s20v2: an archived container's pipeline executions,
    // read-only over main's archive, on the list's core.archive.read grant.
    const archiveExecutionReads = createDaemonArchiveExecutionReadsModule({
      dataRoot: canonicalDataRoot,
      windowsFs: os === 'win32' ? windowsConfinedFs(os, nativePath) : undefined,
    });
    // CAN-9912: Work Entry create and delete; composed only once compiled
    // ownership (or test injection) assigns work_entries to daemon so Electron
    // main remains the sole writer for lifecycle mutations until flip.
    const workEntryLifecycleOwnership =
      options.workEntryLifecycleWrites?.ownership ?? STORAGE_OWNERSHIP;
    const workEntryLifecycleWrites = evaluateStorageWrite(
      'work_entries',
      'daemon',
      workEntryLifecycleOwnership,
    ).allowed
      ? createDaemonWorkEntryLifecycleWritesModule({
          ...options.workEntryLifecycleWrites,
          dataRoot: canonicalDataRoot,
          ownership: workEntryLifecycleOwnership,
        })
      : undefined;
    // The build brand's name in prompts; unbundled runs pass no display name.
    const brandDisplayName =
      options.brandDisplayName ??
      (options.brandId === 'unstoppable-code' ? 'Unstoppable Code' : 'Canopy');
    // CAN-9912: read-only worktree summary and tracked base-branch reads, and
    // repository listing where the bundled composition probes Git.
    let repoEntriesGitProbe:
      | ((directory: string) => Promise<boolean>)
      | undefined;
    let isSummaryPending:
      | ((scope: {
          readonly workspaceId: string;
          readonly worktreeId: string;
        }) => boolean)
      | undefined;
    let closeSummaryWrites: (() => Promise<void>) | undefined;
    const worktreeReads = createCoreWorktreeReadModule({
      dataRoot: canonicalDataRoot,
      authorityId,
      effective: {
        canopyJson: desktopSharedCanopyJsonSource,
        normalizer: desktopSharedWorkspaceConfigNormalizer,
        normalizeHookInputMap: desktopSharedHookNormalizer,
        // As main's resolveWorkspaceReferenceRepoPath; no Git reads the path.
        repoRoot: (path): Promise<string> =>
          directory
            ? gitReferenceRepoRoot(directory.git, GIT_PROBE_TIMEOUT_MS)(path)
            : Promise.resolve(path),
      },
      readiness: {
        worktreeList: (repositoryPath): Promise<string> =>
          directory
            ? directory.git.read({ kind: 'worktree-list' }, repositoryPath, {
                signal: AbortSignal.timeout(GIT_PROBE_TIMEOUT_MS),
                environment: undefined,
              })
            : Promise.reject(new Error('Git is not ready yet.')),
        instructionFiles: NODE_INSTRUCTION_FILE_READS,
        platform: hostPlatformOperatingSystem(),
        gitReady: () => directory !== undefined,
        brand: readinessBrandOf(
          options.brandId,
          brandDisplayName,
          desktopSharedCanopyJsonSource.candidates(''),
        ),
      },
      listRepoEntries: createDaemonWorktreeRepoEntriesLister({
        dataRoot: canonicalDataRoot,
        normalizer: desktopSharedWorkspaceConfigNormalizer,
        isGitRepo: () => repoEntriesGitProbe,
      }),
      isSummaryPending: (scope) => isSummaryPending?.(scope) ?? false,
    });
    // CAN-9905 (Ruling 15:13 C): the cost index, whole. The daemon is the only
    // writer of <dataRoot>/cost-index/ and serves every cost read, the
    // refresh and the archive lifecycle; it starts once the daemon serves.
    const costIndex = createDaemonCostIndex({
      dataRoot: canonicalDataRoot,
      loadExecutionState,
      log: DAEMON_PREFERENCE_LOG,
    });
    const costReads = costIndex.module;
    // CAN-9905 LG-2a: the Agent Ledger store and its intent journals, whose
    // only writer is this daemon; nothing opens until the Ledger's first use.
    const ledgerHost = createDaemonLedgerHost({ dataRoot: canonicalDataRoot });
    const ledgerStore = createDaemonLedgerStoreModule(ledgerHost);
    // CAN-9905 LG-3a: the Ledger service and its host channel, over that
    // store, under the daemon's flag evaluator and provisioned account.
    const ledgerService = createDaemonLedgerService(ledgerHost, {
      isFlagEnabled: (key) => featureFlags.evaluator.isEnabled(key),
      readAccountId: async () => {
        const read = await cloudAccount?.authority.read();
        if (read === undefined || read.kind === 'inactive') return null;
        if (read.kind !== 'ok') throw new Error('The account is unavailable');
        return read.record?.accountId ?? null;
      },
      requests: () => cloudAccount?.requests,
    });
    const ledger = ledgerService.module;
    // CAN-9905 LG-3b1/LG-3b2: the Ledger lifecycle, session-end sweep and
    // sync run here too, sync over the daemon's own cloud custody (R4);
    // main's participants and sync controls arrive as operations.
    const ledgerLifecycle = createDaemonLedgerLifecycle(ledgerHost, {
      ask: ledgerService.ask,
      cloud: () => cloudAccount,
      log: (kind, reason) =>
        DAEMON_PREFERENCE_LOG.warn('Agent Ledger', { kind, reason }),
      onSyncProhibited: () => ledgerService.emit({ kind: 'syncProhibited' }),
    });
    // CAN-9905: observability audit lists, usage queries and tab summaries,
    // read-only over the JSONL day files Electron main writes.
    const observabilityReadHost = createDaemonObservabilityReadHost({
      dataRoot: canonicalDataRoot,
    });
    const observabilityReads = createCoreObservabilityReadModule(
      observabilityReadHost,
    );
    // CAN-9905: the diagnostics log's one writer (app and session events).
    const diagnosticsLog = createDiagnosticsLog({
      dataRoot: observabilityReadHost.dataRoot,
    });
    const observabilityDiagnostics = createDaemonObservabilityDiagnostics(
      observabilityReadHost,
      diagnosticsLog,
    );
    // CAN-9076: hook source reads with the daemon's Git reader.
    let hookSources: RuntimeModule | undefined;
    // CAN-9909: hooks configuration reads, saves, deletes, and worktree pauses.
    let hookConfig: RuntimeModule | undefined;
    // CAN-3166: daemon-hosted hook runs with supervised process execution.
    let hookRuns: RuntimeModule | undefined;
    // CAN-4735: the annotation reads, for scopes this root tracks, and the
    // writes only where the rows name the daemon file_annotations' writer.
    // Those stay closed until its owner flip (7b-2), run once this daemon
    // has published, opens them.
    const annotationOwnership =
      options.annotations?.ownership ?? STORAGE_OWNERSHIP;
    const annotationWriter = isDaemonAnnotationsWriter(
      annotationOwnership,
      options.annotations?.os ?? os,
    );
    let annotationWritesOpen = false;
    // Set where the flip first runs; a refused write retries a deferred one.
    let retryAnnotationFlip = (): void => undefined;
    const annotationHost = createDaemonAnnotationReadHost({
      dataRoot: canonicalDataRoot,
      platform: platform.os,
      resolveScope,
      ...(annotationWriter && {
        writeOwnership: annotationOwnership,
        writesOpen: (): boolean => {
          if (!annotationWritesOpen) retryAnnotationFlip();
          return annotationWritesOpen;
        },
      }),
    });
    const annotationReads = createCoreAnnotationReadModule(annotationHost);
    const annotationWrites = annotationWriter
      ? createCoreAnnotationWriteModule(annotationHost)
      : undefined;
    // CAN-9057: the plugin cache's source list, read-only. Live refreshState
    // binds once the marketplace host is composed so clients see running
    // refresh operations.
    let catalogSourceRefreshState:
      | DaemonCatalogSourceHost['refreshState']
      | undefined;
    const catalogSourceList = createDaemonCatalogSourceList({
      dataRoot: canonicalDataRoot,
      refreshState: (id) =>
        catalogSourceRefreshState?.(id) ?? {
          running: false,
          operationId: null,
          generation: 0,
        },
    });
    // CAN-9909: the provider carry-over summary; its Codex calls bind once
    // the marketplace launcher is composed.
    let providerCarryoverCodex: DaemonProviderCarryoverCodex | undefined;
    const providerCarryover = createDaemonProviderCarryoverModule({
      dataRoot: canonicalDataRoot,
      ...(options.environment !== undefined && {
        environment: options.environment,
      }),
      codex: () => providerCarryoverCodex,
    });
    // CAN-3166 S11a: local MCP server registry + health/test/tools/detected.
    // CAN-10223: its locked repository also serves forced removal.
    // CAN-10242: its writes read the curated catalog the S11b module lists.
    const curatedMcpCatalog = createDaemonCuratedMcpCatalog({
      dataRoot: canonicalDataRoot,
      cloud: options.cloudAccount?.cloud ?? null,
      // CAN-6997: a Cloud 401 on the daemon's credential evicts it.
      ...(cloudAccount && {
        fetch: withCloudAccountRejection(cloudAccount.authority),
      }),
    });
    const mcpServerRepository = createDaemonMcpServerRepository(
      canonicalDataRoot,
      { secureFiles: platform.secureFiles, curatedCatalog: curatedMcpCatalog },
    );
    // CAN-9912: workspace navigation context. CAN-10242: an MCP delete
    // re-checks its caller's scope against it at its commit.
    const workspaceContext = createCoreWorkspaceContextModule({
      dataRoot: canonicalDataRoot,
      os: platform.os,
    });
    const workspaceContextStore = workspaceContextStoreOf(workspaceContext);
    const mcpServerStore = createDaemonMcpServers({
      dataRoot: canonicalDataRoot,
      repository: mcpServerRepository,
      userEnvironment,
      ...(workspaceContextStore && { workspaceContext: workspaceContextStore }),
      ...(cloudAccount
        ? { findAccountConnection: cloudAccount.mcpConnections.find }
        : {}),
    });
    const mcpServers = mcpServerStore.module;
    // CAN-9909: managed delegation control & proven-owner reverse host-request channel.
    // CAN-6995 S6c: only where the rows hand the daemon every agent namespace.
    let agentHost: DaemonAgentHost | undefined;
    // CAN-9909 B2b: one delegation broker actor per scope, over the chat
    // host's transcript port; it builds none without one.
    const delegationBrokers = createDaemonDelegationBrokerHost({
      dataRoot: canonicalDataRoot,
      agentHost: () => agentHost,
      // The same members as this daemon's own install above, so they join it.
      hostPorts: {
        operatingSystem: hostOperatingSystem,
        toolsNamespace: options.toolsNamespace ?? options.brandId,
      },
      ...(options.delegationControl?.lifetimeCap !== undefined && {
        lifetimeCap: options.delegationControl.lifetimeCap,
      }),
      // Record writes decide by the agent host rows (tests inject them).
      ownership: options.agentHost?.ownership ?? STORAGE_OWNERSHIP,
    });
    const delegationControl = createDaemonDelegationControlModules({
      dataRoot: canonicalDataRoot,
      toolsNamespace: options.brandId,
      resolveScope,
      ...options.delegationControl,
      // CAN-9909 S4 R1: a scope close holds the broker actors and startup
      // repairs off until its drains and owner cleanup settle.
      scopeFence: (scope, chat) => delegationBrokers.holdScope(scope, chat),
    });
    // Compose shared workflows and plugins only with active Cloud custody.
    const pipelineShared =
      cloudAccount && options.cloudAccount?.cloud
        ? createDaemonPipelineSharedModule(
            cloudAccount,
            options.cloudAccount.cloud,
            () => runtime.dispatcher,
          )
        : undefined;
    const automationShared =
      cloudAccount && options.cloudAccount?.cloud
        ? createDaemonAutomationSharedModule(
            cloudAccount,
            options.cloudAccount.cloud,
            { environment: options.environment },
          )
        : undefined;
    const pluginShared =
      cloudAccount && options.cloudAccount?.cloud
        ? createDaemonPluginSharedModule(cloudAccount, {
            cloud: options.cloudAccount.cloud,
          })
        : undefined;
    // CAN-10301: shared-run comment writes, same request port.
    const publicationComments =
      cloudAccount && options.cloudAccount?.cloud
        ? createDaemonPublicationCommentsModule(
            cloudAccount,
            options.cloudAccount.cloud,
            canonicalDataRoot,
          )
        : undefined;
    // CAN-10301 A2: the comments registry's single writer and its poller.
    const publicationCommentWatch =
      cloudAccount && options.cloudAccount?.cloud
        ? createDaemonPublicationCommentWatchModule({
            cloudAccount,
            cloud: options.cloudAccount.cloud,
            dataRoot: canonicalDataRoot,
            os: platform.os,
            diagnostics: diagnosticsLog,
          })
        : undefined;
    // CAN-9911 S2: shared-skill reads and public links, same request port.
    const skillShared =
      cloudAccount && options.cloudAccount?.cloud
        ? createDaemonSkillSharedModule(
            cloudAccount,
            options.cloudAccount.cloud,
          )
        : undefined;
    // CAN-3166 S8: plugin and marketplace reads and operation-progress stream.
    const pluginReads = createDaemonPluginReads({
      dataRoot: canonicalDataRoot,
      canopyJson: desktopSharedCanopyJsonSource,
      platform: platform.os,
      brandId: options.brandId,
    });
    // CAN-3166 S14: the MCP harness install record writer.
    // CAN-9911 T02: the local Collection store's one writer.
    const collectionStore = createDaemonCollectionStore({
      dataRoot: canonicalDataRoot,
    });
    const catalogCollections = createDaemonCatalogCollections({
      dataRoot: canonicalDataRoot,
      store: collectionStore,
    });
    // CAN-9911 T04: hosted Collection sharing; only where the cloud account is
    // active. Its share links go through the same store queue.
    const collectionShared =
      cloudAccount && options.cloudAccount?.cloud
        ? createDaemonCollectionSharedModule(cloudAccount, {
            cloud: options.cloudAccount.cloud,
            links: collectionStore,
          })
        : undefined;
    // CAN-9907: the source repository star, under the user's own `gh` login.
    const integrationSourceRepository = createDaemonSourceRepositoryStar({
      sourceRepositoryUrl: options.sourceRepositoryUrl,
      environment: options.environment,
      ...(options.starSourceRepository && {
        starRepository: options.starSourceRepository,
      }),
    });
    // CAN-9905: candidate Linear token and Cloud key probes; store nothing.
    const integrationCredentialValidate =
      createDaemonIntegrationCredentialValidate({
        dataRoot: canonicalDataRoot,
        egressPolicy: createDaemonEgressPolicy(),
        cloud: options.cloudAccount?.cloud ?? null,
        cloudDisplayName: `${brandDisplayName} Cloud`,
        ...(options.validateLinearToken && {
          validateLinearToken: options.validateLinearToken,
        }),
      });
    // CAN-9905: Linear issue search over the daemon's mirrored Linear token.
    const integrationLinearIssuesSearch = createDaemonLinearIssuesSearch({
      dataRoot: canonicalDataRoot,
      egressPolicy: createDaemonEgressPolicy(),
      linearCredentials,
      // Owned custody has no legacy probe: absent is not connected.
      legacyGeneration: linearOwned
        ? null
        : (): Promise<string | null> => linearGeneration(credentialIdentity),
    });
    const integrationLinearCredentialPresence =
      createDaemonLinearCredentialPresence({
        linearCredentials,
        owned: linearOwned,
      });
    const mcpHarnessInstalls = createDaemonMcpHarnessInstalls({
      dataRoot: canonicalDataRoot,
      environment: options.environment,
    });
    // CAN-9199 S38: curated Cowork blueprint catalog (public, credential-free).
    const catalogBlueprints = createDaemonCatalogBlueprints({
      ...(cloudAccount && { requests: cloudAccount.requests }),
      dataRoot: canonicalDataRoot,
      cloud: options.cloudAccount?.cloud ?? null,
    });
    // CAN-9911: desktop invocable inventory cache single writer and resolver;
    // chatList attaches with the catalog selection, over its owner channel.
    let invocableChatList: InvocableChatList | undefined;
    let invocableChatResolve: InvocableChatResolve | undefined;
    const invocableInventory = createDaemonInvocableInventory({
      dataRoot: canonicalDataRoot,
      listForChat: () => invocableChatList,
      resolveForChat: () => invocableChatResolve,
      brandId: options.brandId,
      brandDisplayName,
      environment: options.environment,
      os: platform.os,
      logWarn: (message, error) => {
        const errorText =
          error instanceof Error
            ? error.message
            : typeof error === 'string'
              ? error
              : undefined;
        process.stderr.write(
          `${JSON.stringify({
            level: 'warn',
            component: 'invocable-inventory',
            message,
            ...(errorText !== undefined ? { error: errorText } : {}),
          })}\n`,
        );
      },
    });
    // CAN-4483: the skill list, read-only, for the launching desktop's peer,
    // over the bundled skills staged beside the daemon. Built after the MCP
    // server store and the invocable inventory it reads for dependency
    // readiness (CAN-9911), so both exist when it is composed.
    const skillCatalogList = createDaemonSkillCatalogList({
      dataRoot: canonicalDataRoot,
      ...(options.bundledSkillsDir !== undefined && {
        bundledSkillsDir: options.bundledSkillsDir,
      }),
      // CAN-9911: the public publisher catalog and dependency readiness.
      cloud: options.cloudAccount?.cloud ?? null,
      readiness: {
        mcpRepository: mcpServerRepository,
        inventory: invocableInventory.module,
      },
    });
    // CAN-9911: the MCP proxy port preference and port changes; main keeps
    // the listener and answers over the proven peer's proxy host channel.
    const mcpProxyPort = createDaemonMcpProxyPort({
      preferences: () => preferenceDocument?.hostStore,
    });
    // CAN-9909 A3: the one writer of the native provider auth state; G0-1's
    // turn-start credential fact reads the same machine.
    const providerAuthState = createProviderAuthStateMachine({
      epoch: randomUUID(),
    });
    const providerAuth = createCoreProviderAuthModule({
      machine: providerAuthState,
    });
    // CAN-9911: sole-owner capability & pipeline package analysis registry and
    // Cloud upload commit under the daemon's own Cloud account authority.
    const packageAnalysis = createDaemonPackageAnalysisModule({
      ...(cloudAccount && options.cloudAccount?.cloud
        ? {
            commit: {
              cloud: createDaemonPackageAnalysisCloudPort(
                cloudAccount,
                options.cloudAccount.cloud,
              ),
            },
          }
        : {}),
    });
    // CAN-9910 A1: composed where an owner channel exists, the store also
    // runs the automation clock; the split-worker graph has none and fires
    // nothing.
    // CAN-9910 W611: the same owner channel answers the Automations page's
    // list, create, delete, Run now and Run in (`core.automation.manage.*`).
    const automationStoreModule = (
      host?: AutomationSchedulerHost,
      manageHost?: AutomationManageHost,
    ): RuntimeModule =>
      createAutomationStoreModule(
        canonicalDataRoot,
        flushDirectory,
        os === 'win32',
        host && {
          host,
          options: {
            warn: (message) =>
              DAEMON_PREFERENCE_LOG.warn(message, { consumer: 'automations' }),
          },
        },
        manageHost,
      );
    // CAN-9910 S8: automation run archive reads.
    const automationRuns = createDaemonAutomationRunsModule({
      dataRoot: canonicalDataRoot,
    });
    // CAN-9905: the assignment policy on main's published catalog (CAN-5092),
    // the overrides file's one writer.
    const modelHarnesses = createDaemonModelHarnesses({
      dataRoot: canonicalDataRoot,
    });
    // CAN-9909: the single writer of `<dataRoot>/dictation/models` and `.staging/`.
    const speechModels = createDaemonSpeechModels({
      dataRoot: canonicalDataRoot,
      environment: options.environment,
      brandEnvPrefixes: brandEnvPrefixesFor(options.brandId),
      egressPolicy: createDaemonEgressPolicy(),
      ...(options.buildFlavor !== undefined && {
        buildFlavor: options.buildFlavor,
      }),
      ...(options.isPackaged !== undefined && {
        isPackaged: options.isPackaged,
      }),
      ...(options.speechModels && { testing: options.speechModels }),
      // CAN-9909: availability on the daemon's Cloud account (CAN-6997).
      cloudSpeechAvailable: createDaemonCloudSpeechAvailability({
        cloud: options.cloudAccount?.cloud ?? null,
        buildVersion: options.buildVersion,
        ...(cloudAccount && {
          fetch: withCloudAccountRejection(cloudAccount.authority),
          readCloudCredentials: readFencedCloudCredentials.bind(
            null,
            cloudAccount.authority,
          ),
        }),
      }),
    });
    // CAN-9909: the AI Gateway model catalog refresh and cache writer, on
    // the build's public catalog route (credential-free, as blueprints).
    const modelGatewayCatalog = createDaemonModelGatewayCatalog({
      dataRoot: canonicalDataRoot,
      cloud: options.cloudAccount?.cloud ?? null,
    }).module;
    // The one `core.catalog.mcpAccount` module (and 60 s list cache) the
    // daemon registers, in either worker layout.
    const mcpAccountOps = createDaemonMcpAccountOps({
      authority: cloudAccount?.authority,
      cloud: options.cloudAccount?.cloud ?? null,
      readDeviceServer: readDaemonMcpServerForCopy(mcpServerRepository),
    });
    // CAN-10590: legacy `account:` refs in W5 plugins and Cowork saves,
    // resolved from that cache for the account the caller names. None
    // without a cloud: the build has no account connections.
    const accountMcpRefs: W5AccountMcpRefs | undefined = options.cloudAccount
      ?.cloud
      ? daemonAccountMcpRefs(
          createDaemonAccountMcpRefListReader(mcpAccountOps, authorityId),
        )
      : undefined;
    // CAN-3166 S11b: MCP curated catalog, remote images, read-only removal
    // candidates and inspection, and recommended connectors.
    const catalogMcpCurated = createDaemonCatalogMcpCurated({
      dataRoot: canonicalDataRoot,
      secureFiles: platform.secureFiles,
      // CAN-10223: one locked repository for removal and server writes; the
      // preference document is composed later, so it is read per call.
      mcpServerRepository: mcpServerStore.repository,
      curatedCatalog: curatedMcpCatalog,
      removalPreferences: (): DaemonMcpRemovalPreferences | undefined => {
        const document = preferenceDocument;
        if (!document) return undefined;
        return {
          // With its authority: a fallback can't decide a pending uninstall.
          read: (): ReturnType<DaemonMcpRemovalPreferences['read']> =>
            readMcpRemovalPreferencesAuthority(document),
          update: (updater): Promise<unknown> =>
            document.hostStore.update(updater),
          // A force is a client's request: held during startup like client
          // saves, as the Cursor and OpenCode writers ask.
          admitWrite: (): void => document.writes.admit('client'),
        };
      },
      onMcpServerCustody: mcpServerStore.clearHealthForServer,
      cloud: options.cloudAccount?.cloud ?? null,
      buildVersion: options.buildVersion,
      // CAN-6997: a Cloud 401 on the daemon's credential evicts it.
      ...(cloudAccount && {
        fetch: withCloudAccountRejection(cloudAccount.authority),
      }),
      // CAN-6997: an expired (401-evicted) session refuses before any call.
      // CAN-6997: the exchange is fenced to the generation read here.
      readCloudCredentials: async () => {
        const authority = cloudAccount?.authority;
        if (!authority) return null;
        // Subscribed before the read: a change in between still aborts.
        const changed = new AbortController();
        const invalidate = (): void => changed.abort();
        const offChanged = authority.onAccountChanged(invalidate);
        const offCustody = authority.onCustodyInvalidated?.(invalidate);
        let released = false;
        const release = (): void => {
          if (released) return;
          released = true;
          offChanged();
          offCustody?.();
        };
        let read: Awaited<ReturnType<typeof authority.read>>;
        try {
          read = await authority.read();
        } catch (error) {
          release();
          throw error;
        }
        if (
          changed.signal.aborted ||
          read.kind !== 'ok' ||
          !hasCloudAccountCredential(read.record) ||
          read.sessionExpired ||
          !read.record.accountId
        ) {
          release();
          return null;
        }
        const credentialGeneration = read.credentialGeneration;
        return {
          apiKey: read.record.apiKey,
          accountId: read.record.accountId,
          fence: {
            credentialGeneration,
            signal: changed.signal,
            revalidate: async (): Promise<boolean> => {
              const latest = await authority.read().catch(() => null);
              return (
                !changed.signal.aborted &&
                latest?.kind === 'ok' &&
                latest.credentialGeneration === credentialGeneration &&
                hasCloudAccountCredential(latest.record) &&
                !latest.sessionExpired
              );
            },
            release,
          },
        };
      },
      // CAN-9911: a recommended connector's "use here", decided by the W5
      // host's guarded plugins update; no cloud call.
      ...(w5?.events && {
        useRecommendedConnectorHere: createDaemonRecommendedConnectorUseHere(
          createW5HostedPluginsUpdate({
            normalizePluginSelections: desktopSharedPluginSelectionsNormalizer,
            normalizeWorkspaceConfig:
              desktopSharedWorkspaceConfigNormalizer.normalizeWorkspaceConfig,
            ...(accountMcpRefs && { accountMcpRefs }),
            host: w5.events.port(),
            getReceiptStore: w5.getReceiptStore,
            pathFlavor: platform.os === 'win32' ? 'win32' : 'posix',
            guard: instructionGuard,
          }),
        ),
        useHereResolvesAccountMcpRefs: accountMcpRefs !== undefined,
      }),
    });
    // CAN-9911: the organization Settings Connectors calls, relayed to the
    // hosted web core with the daemon's credential, for the proven peer only.
    const integrationSharedConnections =
      createDaemonIntegrationSharedConnections({
        cloud: options.cloudAccount?.cloud ?? null,
        buildVersion: options.buildVersion,
        ...(cloudAccount && {
          fetch: withCloudAccountRejection(cloudAccount.authority),
          readCloudCredentials: readFencedCloudCredentials.bind(
            null,
            cloudAccount.authority,
          ),
        }),
      });
    // CAN-3166: local Agent definitions (`core.agentDefinitions.*`) owning the
    // single `agent-models.json` store instance for this daemon root.
    const agentDefinitionsHandle = createDaemonAgentDefinitions({
      dataRoot: canonicalDataRoot,
      os: platform.os,
      brandId: options.brandId,
    });
    const agentDefinitions = agentDefinitionsHandle.module;
    // CAN-9909: shared Agent operations (`core.agentSharing.*`), sharing the
    // exact same `AgentDefinitionsStore` instance so there is only one writer.
    const agentSharing = createDaemonAgentSharingModule({
      store: agentDefinitionsHandle.store,
      ...(options.cloudAccount?.cloud?.apiNamespace
        ? { apiNamespace: options.cloudAccount.cloud.apiNamespace }
        : {}),
      ...(options.brandId ? { brandInternalName: options.brandId } : {}),
    });
    // CAN-9909: deferred tools search/load (`core.agent.deferredTools.*`)
    // with peer-bound reverse hostRequests bridge.
    // CAN-9909: the single writer of the Claude CLI and Codex app-server PID
    // files, Electron main's slice served to the launching desktop peer.
    const agentProcessPids = createDaemonAgentProcessPids({
      dataRoot: canonicalDataRoot,
      platform: platform.os,
    });
    // CAN-9912: the only reader and writer of the PR watcher refresh ledger.
    const githubRefreshLedger = createDaemonGitHubRefreshLedgerModule({
      dataRoot: canonicalDataRoot,
      platform: platform.os,
    });
    // CAN-9912 row 21: reads the legacy PR split maps main's executor writes.
    const githubSplitMap = createDaemonGitHubSplitMapModule({
      dataRoot: canonicalDataRoot,
    });
    // CAN-9912 L6: the single writer of external_project_imports.
    const externalProjectLedger = createCoreExternalProjectLedgerModule(
      createExternalProjectLedgerStore({
        dataRoot: canonicalDataRoot,
        platform: platform.os,
        lock: {
          ensurePrivateLockDirectory,
          withOwnerLockFile,
          flushDirectory: (directory) => flushDirectory(directory, { os }),
        },
      }),
    );
    // CAN-9912 S3f: the PR poller's operations, inert until the S4 cutover
    // composes its host: every call refuses as unavailable until then.
    const githubPrPoller = createDaemonGitHubPrPoller({ host: null });
    undo.push(() => Promise.resolve(githubPrPoller.stop()));
    let disposePlanShare: (() => Promise<void>) | undefined;
    undo.push(() => disposePlanShare?.() ?? Promise.resolve());
    const agentDeferredTools = createDaemonAgentDeferredToolsModule({
      ...(options.brandId ? { brandInternalName: options.brandId } : {}),
    });
    // CAN-3166: delegation reads and change streams over this root's files.
    let selectDelegationGitExecutable:
      | ((signal: AbortSignal) => Promise<string>)
      | undefined;
    const delegationReads = createDaemonDelegationReadModule({
      dataRoot: canonicalDataRoot,
      environment: options.environment,
      resolveScope,
      gitExecutable: (signal): Promise<string> =>
        selectDelegationGitExecutable
          ? selectDelegationGitExecutable(signal)
          : Promise.reject(
              canopyCapabilityUnavailableError(
                'Validated git executable is unavailable on this daemon composition.',
              ),
            ),
      // Windows reads go through the owned-child addon's handle-anchored
      // walk, as W5 captures do (CAN-5202), but its asynchronous call: the
      // walk runs on a libuv pool thread, never blocking this JS thread. It
      // loads once, on the first Windows read.
      confinedReader: asyncW5ConfinedFileReader(
        windowsConfinedFs(
          platform.os,
          options.ownedChildAddon ?? daemonOwnedChildAddon(platform.os),
        ),
      ),
      getChatRepository: () => agentHost?.repository?.(),
      ...options.delegationReads,
    });
    // CAN-3166 S9: local plugin and marketplace writes for main's proven peer.
    // CAN-9911 S1/S2: the bundled graph attaches add and refresh once its store exists.
    const pluginWriteHost: Partial<CoreCatalogPluginWriteHost> = {};
    // CAN-9911: the one writer of the plugin install records, once attached.
    let pluginHarnessHost:
      | ReturnType<typeof createDaemonPluginHarnessInstallHost>
      | undefined;
    // CAN-9911 S1b: add and refresh frames, keyed by the write's key, for main.
    const marketplaceProgress = new MarketplaceProgressHub();
    // CAN-9911 I3: the catalog alias's host, attached with I1/I2's below.
    const catalogInstallHost: DaemonCatalogInstallHost = {};
    const pluginWrites = createDaemonPluginWritesModule({
      productName: options.brandDisplayName,
      host: pluginWriteHost,
      progress: marketplaceProgress,
      ...options.pluginWrites,
    });
    // CAN-9912: code-workspace attachments, notes and prompts, and workspace
    // navigation context. Notes and prompts install as Electron main did.
    const workspaceItems = createCoreWorkspaceItemsDaemonModule({
      dataRoot: canonicalDataRoot,
      platform: platform.os,
      coworkManagedDirName: options.coworkManagedDirName,
      ...(coworkFolderEntryCommit !== undefined
        ? {
            coworkCommitVerified: (
              operation,
              anchor,
              from,
              to,
            ): Promise<void> => {
              coworkFolderEntryCommit(operation, anchor, from, to);
              return Promise.resolve();
            },
          }
        : {}),
      textItems: createDaemonWorkspaceTextItemsHost({
        dataRoot: canonicalDataRoot,
        platform: platform.os,
        files: {
          installItemFile: (target, data, beforeRename) =>
            installItemFile(target, data, 'private', undefined, beforeRename),
          flushDirectory: async (folder) => {
            await flushDirectory(folder, { os: platform.os });
          },
        },
      }),
    });
    // CAN-9912 L6 A1: the org project catalog owner, with active Cloud custody.
    const orgProjectCatalogOwner =
      cloudAccount && options.cloudAccount?.cloud && workspaceContextStore
        ? createDaemonOrgProjectCatalogModule({
            cloudAccount,
            workspaceContext: workspaceContextStore,
            dataRoot: canonicalDataRoot,
            os: platform.os,
          })
        : undefined;
    const orgProjectCatalog = orgProjectCatalogOwner?.module;
    // CAN-10302: the org project links over that catalog; the one writer of
    // `org-project-links.json`. Git reads need the bundled composition's
    // reader, assigned below; split mode answers `remote-unavailable`.
    const orgProjectLinks =
      orgProjectCatalogOwner && workspaceContextStore
        ? createDaemonOrgProjectLinksModule({
            catalog: orgProjectCatalogOwner.service,
            workspaceContext: workspaceContextStore,
            dataRoot: canonicalDataRoot,
            os: platform.os,
            git: () => directory?.git,
            gitTimeoutMs: GIT_PROBE_TIMEOUT_MS,
            canopyJson: desktopSharedCanopyJsonSource,
          })
        : undefined;
    // CAN-9912 L6: the Create shared project preview, read only, over the
    // same catalog, context, W5 records and Git reader as the links.
    const sharedMultiRepoPrepare =
      orgProjectCatalogOwner && workspaceContextStore && cloudAccount
        ? createDaemonSharedMultiRepoPrepareModule({
            cloudAccount,
            catalog: orgProjectCatalogOwner.service,
            workspaceContext: workspaceContextStore,
            dataRoot: canonicalDataRoot,
            git: () => directory?.git,
            gitTimeoutMs: GIT_PROBE_TIMEOUT_MS,
          })
        : undefined;
    // CAN-9910: the one writer of `slack-interest-block-list.json`, served to
    // main's peer only; main's profile sync reads and adds through it.
    // Set once the control plane serves; an add can't run before that.
    let slackInterestLeaseHolder: ((leaseId: string) => unknown) | null = null;
    const slackInterestTouchLease = (leaseId: string): void => {
      slackInterestLeaseHolder?.(leaseId);
    };
    const slackInterestBlockListService = createSlackInterestBlockList({
      file: join(canonicalDataRoot, 'slack-interest-block-list.json'),
      platform: platform.os,
      touchLease: slackInterestTouchLease,
      warn: (message): void =>
        DAEMON_PREFERENCE_LOG.warn(message, {
          consumer: 'slack_interest_block_list',
        }),
    });
    const slackInterestBlockList = createCoreSlackInterestBlockListModule({
      blockList: slackInterestBlockListService,
      file: join(canonicalDataRoot, 'slack-interest-block-list.json'),
      platform: platform.os,
      // Before each rename: an expired admitting lease ends then.
      touchLease: slackInterestTouchLease,
      warn: (message): void =>
        DAEMON_PREFERENCE_LOG.warn(message, {
          consumer: 'slack_interest_block_list',
        }),
    });
    // CAN-9910: the one writer of Orchestrator instructions (`app_advisor_home`
    // instruction pair + `app_advisor_instruction_save`) and workspace settings
    // (`app_advisor_settings`), served to the launching desktop's proven peer
    // alone. Reuses the admitted `work_entries` daemon host for the Auto Delete
    // baseline stamp when Auto Delete flips from off to on.
    const appAdvisorWorkEntries = createW5WorkEntryHost({
      ...daemonWorkEntries(canonicalDataRoot),
      root: join(canonicalDataRoot, 'workspaces'),
      readManifest: () => Promise.resolve({ authority: 'absent' }),
      isIndexed: () => Promise.resolve(false),
      orderGroups: daemonSidebarGroups(canonicalDataRoot).orderGroups,
    });
    const appAdvisorWorkspace = createCoreAppAdvisorWorkspaceModule({
      dataRoot: canonicalDataRoot,
      projectConfigDirName:
        options.projectConfigDirNames?.[0] ?? options.coworkManagedDirName,
      platform: platform.os,
      syncDirectory: async (directoryPath) => {
        await platform.secureFiles.syncDirectory(directoryPath);
      },
      touchAllWorkEntries: (touchedAt, touchOptions) =>
        appAdvisorWorkEntries.touchAll(
          APP_ADVISOR_PROJECT_ID,
          touchedAt,
          touchOptions,
        ),
      touchLease: (leaseId): void => {
        slackInterestLeaseHolder?.(leaseId);
      },
      warn: (message): void =>
        DAEMON_PREFERENCE_LOG.warn(message, {
          consumer: 'app_advisor_workspace',
        }),
    });
    // CAN-9908 / CAN-9199 L2 T1: the chat transfer list and delete, Cloud
    // only, with active custody. The rest of core.chat.transfer stays in main.
    const chatTransferAuthority = cloudAccount?.authority;
    const chatTransferRefresher = cloudAccount?.refresher;
    const chatTransfer =
      cloudAccount &&
      chatTransferAuthority &&
      chatTransferRefresher &&
      options.cloudAccount?.cloud
        ? createDaemonChatTransferModule({
            requests: cloudAccount.requests,
            access: readCloudAccountAccess.bind(null, cloudAccount.authority),
            // CAN-9908: the delete's session-exports capability gate, over
            // the account custody holds, and its live re-probe.
            capabilities: {
              read: async () => {
                const read = await chatTransferAuthority.read();
                if (read.kind !== 'ok') return null;
                const listed: unknown = read.record?.entry['capabilities'];
                return {
                  accountId: read.record?.accountId ?? null,
                  credentialGeneration: read.credentialGeneration,
                  capabilities: Array.isArray(listed)
                    ? listed.filter(
                        (item): item is string => typeof item === 'string',
                      )
                    : null,
                };
              },
              refresh: async (pinned) => {
                const refreshed = await chatTransferRefresher.refresh({
                  expectedAccountId: pinned.accountId,
                  expectedCredentialGeneration: pinned.credentialGeneration,
                });
                switch (refreshed.outcome) {
                  case 'applied':
                    return refreshed.capabilitiesConfirmed
                      ? { kind: 'confirmed' }
                      : { kind: 'unavailable' };
                  case 'unauthenticated':
                  case 'no-key':
                    return { kind: 'unauthenticated' };
                  case 'forbidden':
                    return { kind: 'forbidden' };
                  case 'stale-probe':
                    return { kind: 'stale' };
                  default:
                    return { kind: 'unavailable' };
                }
              },
            },
          })
        : undefined;
    // CAN-9910: organization memory feedback lookup, Cloud only, with active
    // custody.
    const orgMemoryFeedback =
      cloudAccount && options.cloudAccount?.cloud
        ? createDaemonOrgMemoryFeedbackModule({
            cloudAccount,
            cloud: options.cloudAccount.cloud,
          })
        : undefined;
    // CAN-9913 L7: the deep-link landing's share read, with active custody.
    const share =
      cloudAccount && options.cloudAccount?.cloud
        ? createDaemonShareModule({
            cloudAccount,
            cloud: options.cloudAccount.cloud,
            workspaceContext,
            dataRoot: canonicalDataRoot,
          })
        : undefined;
    // CAN-5086: the bundled composition's workflows; split serves none yet.
    let pipelines: RuntimeModule | undefined;
    const pipelineObligations: {
      current?: Pick<CanopyObligationRegistry, 'hold'>;
    } = {};
    let execution: RuntimeModule | undefined;
    // CAN-5092: only where compiled ownership makes the daemon its writer.
    let operations: RuntimeModule | undefined;
    let skillWrites: DaemonSkillWriteBundle | undefined;
    // CAN-6995 S6c: the same service, handed to the agent host.
    let operationService: OperationServicePort | undefined;
    // CAN-9909 H2 A: the hook queue over the concrete ledger service.
    let hookQueue: RuntimeModule | undefined;
    // CAN-9913 H1: hook runs ask the queue's owner to launch chats/workflows.
    let hookHostActions: DaemonHookHostActions | undefined;
    // CAN-5092 S1b: only where the trusted seam makes the daemon the writer.
    let pipelineDefinitions: RuntimeModule | undefined;
    // CAN-8106: only where the rows make the daemon the preferences writer.
    let preferenceDocument: DaemonPreferenceDocument | undefined;
    // CAN-9905: namespaced config writes, composed alongside preferences.
    let configUpdateModule: RuntimeModule | undefined;
    // CAN-9905 / CAN-6997: telemetry-sharing feature opt-in over daemon preferences + cloud custody.
    let telemetrySharingModule: RuntimeModule | undefined;
    // CAN-9905: effective usage-data policy read over daemon preferences + cloud custody + workspace context.
    let usageDataPolicyModule: RuntimeModule | undefined;
    // CAN-9913: Personal AI gateway per-computer opt-outs (`<data>/model-gateway-device-use.json`).
    let modelGatewayDeviceUseModule: RuntimeModule | undefined;
    let telemetrySyncModule: RuntimeModule | undefined;
    let telemetrySyncStart: (() => void) | undefined;
    let telemetrySyncSettle: (() => Promise<void>) | undefined;
    // CAN-9912: Settings' Browse for Git, composed alongside preferences.
    let gitExecutableSelectModule: RuntimeModule | undefined;
    // CAN-9905: environment config persistence, composed alongside preferences.
    let environmentConfigSaveModule: RuntimeModule | undefined;
    let ollama: DaemonOllama | undefined;
    let cursorConnection: DaemonCursorConnection | undefined;
    // CAN-9909: only where the daemon owns preferences.
    let opencode: DaemonOpenCode | undefined;
    // CAN-9905: only where the daemon owns preferences.
    let terminalSettingsModule:
      | ReturnType<typeof createDaemonTerminalSettingsModule>
      | undefined;
    // CAN-9905: the one feature flag evaluator (Electron main mirrors it).
    const featureFlags = createDaemonFeatureFlagModule({
      dataRoot: canonicalDataRoot,
      egress: createDaemonEgressPolicy(),
    });
    // CAN-9905: Labs experiments over that evaluator and the Cloud account.
    const labsExperiments = createDaemonLabsExperimentsModule({
      dataRoot: canonicalDataRoot,
      evaluator: featureFlags.evaluator,
      ...(cloudAccount && { account: cloudAccount }),
      cloudBaseUrl: options.cloudAccount?.cloud?.baseUrl ?? null,
    });
    // CAN-9905: space notification policy + served campaign config.
    const notifications = createDaemonNotificationsModule({
      dataRoot: canonicalDataRoot,
      ...(cloudAccount && { account: cloudAccount }),
      cloud: options.cloudAccount?.cloud ?? null,
      localOnly: createDaemonEgressPolicy().profile === 'local-only',
    });
    // CAN-9905: turn feedback ratings + outbox + org-memory feedback.
    const feedbackLinksService = orgProjectLinksServiceOf(orgProjectLinks);
    const feedback = createDaemonFeedbackModule({
      dataRoot: canonicalDataRoot,
      platform: platform.os,
      buildVersion: options.buildVersion,
      localOnly:
        options.feedback?.localOnly ??
        createDaemonEgressPolicy().profile === 'local-only',
      cloud: options.cloudAccount?.cloud ?? null,
      ...(cloudAccount && { cloudAccount }),
      ...(workspaceContextStore && { workspaceContext: workspaceContextStore }),
      ...(feedbackLinksService && {
        listOrgProjectLinks: (
          params,
        ): ReturnType<typeof feedbackLinksService.list> =>
          feedbackLinksService.list(params),
      }),
      ...(options.feedback?.resolveWorkOwner && {
        resolveWorkOwner: options.feedback.resolveWorkOwner,
      }),
    });
    feedbackFlushRef.trigger = (): void => {
      feedback.triggerFlush();
    };
    const identity = { runtimeId: randomUUID(), hostId: 'local', authorityId };
    const agentHostSelection = selectAgentHost(
      options,
      uninstallChatPorts !== undefined,
    );
    // CAN-6995 S5b: the same selection, composed only through its trusted seam.
    let agentWorker: DaemonAgentWorker | undefined;
    // CAN-9909 AQ-5b2: chat turns hand off to that worker, once composed.
    const chatTurns = createDaemonChatTurnHandoffs({
      worker: () => agentWorker,
    });
    let agentTurns: RuntimeModule | undefined;
    let agentSessionEvents: AgentSessionEventHub | undefined;
    // CAN-9909 B1: helper composition and its owner channel, with the ledger
    // and behind the agent host gate.
    let helperHost: DaemonHelperHost | undefined;
    // CAN-9909 B2: the agent worker's helper runs, once it is composed.
    let agentHelpers: DaemonAgentHelperWorker | undefined;
    // CAN-6995 C3, CAN-9909: the same serving host's turns and subagents,
    // for the chat host's seam.
    let agentWorkerRuns:
      | Pick<DaemonAgentRunWorkers, 'turns' | 'subagents'>
      | undefined;
    // CAN-9911 A8 8b-2 & CAN-9909 B4: the Canopy tool server. Starts eagerly
    // as a daemon service when the agent host is composed; otherwise starts
    // lazily on the first Claude worker launch so idle daemons bind no port.
    const eagerCanopyToolServer = agentHostSelection?.kind === 'composed';
    const canopyToolServer =
      !options.splitWorker &&
      (eagerCanopyToolServer ||
        options.terminals !== undefined ||
        options.claudeWorkerRunner !== undefined)
        ? createDaemonCanopyToolServer({
            authorityId,
            serverName:
              options.toolsNamespace ?? options.brandId.replace(/-/g, '_'),
            dispatcher: () => runtime.dispatcher,
          })
        : undefined;
    // Only a composed (eagerly started) server is handed to the agent host
    // and agent worker; a lazy one serves Claude worker routes alone.
    const composedCanopyToolServer = eagerCanopyToolServer
      ? canopyToolServer
      : undefined;
    const services = [
      ...(options.services ?? []),
      ...(eagerCanopyToolServer && canopyToolServer
        ? [canopyToolServer.service]
        : []),
      ...(w5Unavailable ? [unavailableDaemonW5HostService(w5Unavailable)] : []),
      ...(uninstallChatPorts ? [] : [chatPortsInUseService()]),
      // A selection the daemon can't compose (no factory, no operation ledger,
      // or chat ports another daemon holds) is degraded.
      ...(agentHostSelection?.kind === 'not_composed'
        ? [unavailableDaemonAgentHostService(agentHostSelection.reason)]
        : []),
    ];
    if (options.splitWorker) {
      // The worker binds its private endpoint here, beside the daemon's own.
      checkStartup();
      await prepareCanopyDaemonRuntimeDirectory(canonicalDataRoot, platform);
      checkStartup();
      const definitions = daemonWorkerDefinitions();
      const route = createSupervisedLocalWorker({ definitions });
      const supervisor = createDaemonWorkerSupervisor({
        services: createExecutionProcessServices({ os }),
        command: options.workerCommand ?? daemonWorkerCommand(),
        dataRoot: canonicalDataRoot,
        runtimeMode: options.runtimeMode,
        authorityId,
        coworkManagedDirName: options.coworkManagedDirName,
        environment: options.environment,
        endpoints: platform.endpoints,
        worker: route,
        definitions,
        ...(options.workerRestart && { restart: options.workerRestart }),
      });
      worker = (): DaemonWorkerStatus => supervisor.status();
      const splitBotsBundle = createDaemonBotsCore({
        dataRoot: canonicalDataRoot,
        os,
        brandInternalName: options.brandId,
      });
      // CAN-9910: Bot sharing wherever the Cloud-account authority is
      // composed, as in the bundled graph.
      const splitBotsShareWrites = cloudAccount
        ? createDaemonBotsShareWrites({
            botsBundle: splitBotsBundle,
            labs: labsExperiments.service,
            cloudAccount,
            cloud: options.cloudAccount?.cloud ?? null,
            dataRoot: canonicalDataRoot,
            os,
          })
        : undefined;
      const splitConfigReads = createDaemonConfigReadService({
        dataRoot: canonicalDataRoot,
        platform: os,
        syncDirectory: (folder) => flushDirectory(folder, { os }),
        log: DAEMON_PREFERENCE_LOG,
      });
      const splitPreferences = { readTyped: splitConfigReads.readTyped };
      const splitSlackInterestTerms = createDaemonSlackInterestTerms({
        dataRoot: canonicalDataRoot,
        blockList: slackInterestBlockListService,
        featureFlags: featureFlags.evaluator,
        labs: labsExperiments.service,
        botsStore: splitBotsBundle.core.store,
        getPreferences: () => splitPreferences,
        getW5Events: () => w5?.events,
        linearCredentials,
        ...(cloudAccount && { cloudAccount }),
        cloud: options.cloudAccount?.cloud ?? null,
        egressPolicy: createDaemonEgressPolicy(),
        buildVersion: options.buildVersion,
        touchLease: slackInterestTouchLease,
        log: (message, meta): void =>
          DAEMON_PREFERENCE_LOG.info(message, {
            consumer: 'slack_interest_terms',
            ...meta,
          }),
        ...(options.slackInterest && { testing: options.slackInterest }),
      });
      const splitBotsBrand = {
        displayName:
          options.brandDisplayName ??
          (options.brandId.length > 0
            ? `${options.brandId.slice(0, 1).toUpperCase()}${options.brandId.slice(1)}`
            : options.brandId),
        toolNamespace:
          options.brandToolNamespace ?? options.brandId.replace(/-/g, '_'),
      };
      const memorySync = createDaemonMemorySyncModule({
        dataRoot: options.dataRoot,
        authority: cloudAccount?.authority,
        cloud: options.cloudAccount?.cloud,
        normalizer: desktopSharedWorkspaceConfigNormalizer,
      });
      const memoryRuns = daemonMemoryConsolidationShared(memorySync.replicas);
      runtime = createCanopyDaemonSplitGraph({
        identity,
        ...(timing && {
          onServiceStart: (name: string, durationMs: number): void =>
            timing.service(name, durationMs),
        }),
        worker: route,
        vault: vaultModule,
        credentials: credentialsModule,
        executionSecrets: executionSecretsModule,
        familySeed,
        mutationFence: mutationFenceModule,
        destructiveJournal: destructiveJournalModule,
        windowAdmission: windowAdmission.module,
        instructionGuard,
        streamGuard: windowAdmission.streamGuard,
        ...(cloudAccountModule && { cloudAccount: cloudAccountModule }),
        planDetected: createCorePlanDetectedModule({
          dataRoot: options.dataRoot,
        }),
        planReads: createCorePlanReadModule({ dataRoot: options.dataRoot }),
        worktreeReads,
        worktreeActivity: createDaemonWorktreeActivityModule({
          dataRoot: canonicalDataRoot,
          canopyJson: desktopSharedCanopyJsonSource,
          normalizer: desktopSharedWorkspaceConfigNormalizer,
          resolveScope,
          environment: options.environment,
          os,
          ...(os === 'win32' && {
            windowsFs: windowsConfinedFs(os, nativePath),
          }),
        }),
        activityOutputPolling: createDaemonActivityOutputPollingModule({
          os,
          ...(options.activityOutputPollerOptions && {
            pollerOptions: options.activityOutputPollerOptions,
          }),
        }),
        activityBgTasks: createDaemonActivityBgTasksModule({
          getHost: () => options.activityBgTasksHost,
          os,
        }),
        cloneJobs: createDaemonCloneJobsModule({
          ...(options.cloneJobRegistry && {
            registry: options.cloneJobRegistry,
          }),
        }),
        panelLayout: createDaemonPanelLayoutModule({
          dataRoot: canonicalDataRoot,
          ...panelLayoutWorktreeAdmission,
        }),
        scriptActions: createDaemonScriptActionsModule({
          dataRoot: canonicalDataRoot,
          os,
          environment: options.environment,
          // CAN-9910: identity-bound saves, so a replaced app-data parent
          // directory can never redirect a script-actions store write.
          ...(panelLayoutConfinedWrite !== undefined && {
            confinedWriteAtomic: panelLayoutConfinedWrite,
          }),
          warn: (message): void =>
            DAEMON_PREFERENCE_LOG.warn(message, {
              consumer: 'script_actions',
              os,
            }),
        }),
        memoryMaintenanceReads: createDaemonMemoryMaintenanceReadModule({
          dataRoot: options.dataRoot,
          replicas: memorySync.replicas,
        }),
        approvalRules: createDaemonApprovalRulesModule({
          dataRoot: canonicalDataRoot,
          canopyJson: desktopSharedCanopyJsonSource,
          syncDirectory: (folder) => flushDirectory(folder, { os }),
          platform: os,
        }),
        configReads: splitConfigReads.module,
        pipelineExecutionReads: createDaemonPipelineExecutionReadsModule({
          dataRoot: canonicalDataRoot,
          platform: os,
          canopyJson: desktopSharedCanopyJsonSource,
          ...(options.readChatTitles && {
            readChatTitles: options.readChatTitles,
          }),
        }),
        memoryExplorer: createDaemonMemoryExplorerModuleForDaemon(
          options.dataRoot,
          undefined,
          undefined,
          undefined,
          memorySync.canWriteDeviceLocal,
          memorySync.replicas,
        ),
        memoryConsolidation: createDaemonMemoryConsolidationModule(
          options.dataRoot,
          undefined,
          memoryRuns,
        ),
        memorySnapshotRestore: createDaemonMemorySnapshotRestoreModule(
          options.dataRoot,
          undefined,
          undefined,
          undefined,
          memorySync.canWriteDeviceLocal,
          memorySync.replicas,
        ),
        memorySync,
        memoryTools: createDaemonMemoryModuleForDaemon(
          options.dataRoot,
          authorityId,
          undefined,
          memorySync.canWriteDeviceLocal,
          memorySync.replicas,
        ),
        memoryChatsLearn: createDaemonMemoryChatsLearnModuleForDaemon({
          dataRoot: options.dataRoot,
          canWriteDeviceLocal: memorySync.canWriteDeviceLocal,
        }),
        memoryConsolidationRun:
          createDaemonMemoryConsolidationRunModuleForDaemon(
            options.dataRoot,
            undefined,
            undefined,
            memoryRuns,
          ),
        // CAN-9910: the --split-worker v1 graph has no owner host-request
        // channel, so core.bots.create skips eager Primary provisioning there
        // (documented in CAN-9910-b1-bots-registry.yaml).
        bots: splitBotsBundle.core.module,
        botsMonitorsProposals: createDaemonBotsMonitorsProposalsModule({
          dataRoot: canonicalDataRoot,
          os,
          botsBundle: splitBotsBundle,
          brand: splitBotsBrand,
          ...(options.botsTesting?.scheduleMonitorBatch && {
            scheduleMonitorBatch: options.botsTesting.scheduleMonitorBatch,
          }),
          ...(options.botsTesting?.taskResultReadDelaysMs && {
            taskResultReadDelaysMs: options.botsTesting.taskResultReadDelaysMs,
          }),
          ...(options.botsTesting?.taskResultBusyRetryMs !== undefined && {
            taskResultBusyRetryMs: options.botsTesting.taskResultBusyRetryMs,
          }),
        }),
        botsArchive: createDaemonBotsArchiveModule({
          botsBundle: splitBotsBundle,
          ...(splitBotsShareWrites && {
            share: splitBotsShareWrites.handlers,
          }),
        }),
        botsLegacyMigration: createDaemonBotsLegacyMigrationModule({
          dataRoot: canonicalDataRoot,
          os,
          botsBundle: splitBotsBundle,
        }),
        // CAN-10157: no owner channel here, so approval notices are not
        // delivered under --split-worker, as proposal notices are not.
        botsApprovals: createDaemonBotsApprovalsModule({
          dataRoot: canonicalDataRoot,
          botsBundle: splitBotsBundle,
          brand: splitBotsBrand,
        }),
        // CAN-9910 B4a/B4b: no owner channel here, so no share is read
        // (the check shows no update) and Not now dismisses nothing.
        botsShare: createDaemonBotsShareModule({ botsBundle: splitBotsBundle }),
        ...(splitBotsShareWrites && {
          botsShareWrites: splitBotsShareWrites.module,
        }),
        feedback: feedback.module,
        // CAN-8801: the split daemon has no Git reader of its own, so a
        // source path is read as configured. It composes only the read.
        workspaceInstructions: createCoreWorkspaceInstructionsReadModule(
          createDaemonWorkspaceInstructionsHost({
            dataRoot: canonicalDataRoot,
          }),
        ),
        hookSources: createCoreInitiatedWorkSourceReadModule(
          createDaemonHookSourceHost({
            dataRoot: canonicalDataRoot,
            canopyJson: daemonHookCanopyJsonSource,
            normalizer: desktopSharedWorkspaceConfigNormalizer,
            normalizeHookInputMap: desktopSharedHookNormalizer,
            settleManifestReads: true,
          }),
        ),
        hookConfig: createDaemonHookConfig({
          dataRoot: canonicalDataRoot,
          hookSourceHost: createDaemonHookSourceHost({
            dataRoot: canonicalDataRoot,
            canopyJson: desktopSharedCanopyJsonSource,
            normalizer: desktopSharedWorkspaceConfigNormalizer,
            normalizeHookInputMap: desktopSharedHookNormalizer,
          }),
          os,
          guard: instructionGuard,
        }),
        annotationReads,
        ...(annotationWrites && { annotationWrites }),
        pipelinePackages,
        pipelinePreferences,
        archiveReads,
        archiveChatReads,
        archiveExecutionReads,
        catalogSourceList,
        // CAN-9909: no provider carry-over here: the split graph offers the
        // peer no core.config.write, so nothing could reach the summary.
        pipelineProjects,
        skillCatalogList,
        ...(skillWrites && {
          skillCatalogWrites: skillWrites.writeModule,
          skillHost: skillWrites.hostModule,
        }),
        mcpServers,
        ...(pluginShared && { pluginShared }),
        ...(publicationComments && { publicationComments }),
        ...(publicationCommentWatch && { publicationCommentWatch }),
        mcpProxyPort: mcpProxyPort.module,
        ...(skillShared && { skillShared }),
        ...(orgProjectCatalog && { orgProjectCatalog }),
        ...(orgProjectLinks && { orgProjectLinks }),
        ...(sharedMultiRepoPrepare && { sharedMultiRepoPrepare }),
        slackInterestBlockList,
        appAdvisorWorkspace,
        ...(share && { share }),
        ...(chatTransfer && { chatTransfer }),
        ...(orgMemoryFeedback && { orgMemoryFeedback }),
        ...(pipelineShared && { pipelineShared }),
        ...(automationShared && { automationShared }),
        slackInterestTerms: splitSlackInterestTerms.module,
        featureFlags: featureFlags.module,
        labsExperiments: labsExperiments.module,
        pluginReads,
        catalogMcpCurated,
        integrationSharedConnections,
        catalogBlueprints,
        agentDefinitions,
        pluginWrites,
        mcpHarnessInstalls,
        invocableInventory: invocableInventory.module,
        packageAnalysis: packageAnalysis.module,
        catalogCollections,
        ...(collectionShared && { collectionShared }),
        integrationSourceRepository,
        integrationCredentialValidate,
        integrationLinearIssuesSearch,
        integrationLinearCredentialPresence,
        providerAuth,
        automationStore: automationStoreModule(),
        watcherStore: createDaemonWatcherStoreModule({
          canonicalDataRoot,
          os,
          botsBundle: splitBotsBundle,
        }).module,
        chatPlugins: createDaemonChatPluginModule({ canonicalDataRoot, os }),
        automationRuns,
        modelHarnessAssignments: modelHarnesses.assignments,
        speechModels: speechModels.module,
        modelGatewayCatalog,
        workspaceItems,
        workspaceContext,
        costReads,
        ledgerStore,
        ledger,
        ledgerLifecycle: ledgerLifecycle.module,
        agentSharing,
        agentDeferredTools,
        agentProcessPids: agentProcessPids.module,
        agentCodexSeeds: daemonCodexSeeds.create(canonicalDataRoot).module,
        agentClaudeWorkerRuntime:
          daemonClaudeWorkerRuntime.create(canonicalDataRoot).module,
        agentCommandSpools:
          daemonCommandSpools.create(canonicalDataRoot).module,
        ...createDaemonSkillNudgeModules(canonicalDataRoot, platform.os),
        githubRefreshLedger,
        githubSplitMap,
        externalProjectLedger,
        githubPrPoller: githubPrPoller.module,
        mcpAccountOps,
        delegationControl: delegationControl.coreModule,
        observabilityReads,
        observabilityDiagnostics,
        delegationReads,
        services: [...services, supervisor.service],
      });
    } else {
      const inputs = createDaemonDirectoryInputs({
        os,
        githubLeases,
        canonicalDataRoot,
        environment: options.environment,
        userEnvironment,
        ...(options.createGitHost && { createGitHost: options.createGitHost }),
      });
      selectDelegationGitExecutable = (signal): Promise<string> =>
        inputs.selectGitExecutable(signal);
      repoEntriesGitProbe = async (directory): Promise<boolean> => {
        try {
          await inputs.git.read({ kind: 'git-dir' }, directory, {
            signal: AbortSignal.timeout(GIT_PROBE_TIMEOUT_MS),
            environment: undefined,
          });
          return true;
        } catch {
          return false;
        }
      };
      directory = inputs;
      if (preferenceSelection) {
        daemonEpoch ??= `runtime:${randomUUID()}`;
        preferenceDocument = createDaemonPreferenceDocument({
          dataRoot: canonicalDataRoot,
          daemonEpoch,
          ...(w5?.events && { journal: w5.events.journal }),
          platform: os,
          syncDirectory: (folder) => flushDirectory(folder, { os }),
          flushRequiresWriteHandle: os === 'win32',
          ownership: preferenceSelection.ownership,
          // Without a trusted test ledger, the app's migration record.
          ...(preferenceSelection.migrationLedger && {
            migrationLedger: preferenceSelection.migrationLedger,
          }),
          peers:
            preferenceSelection.peers ??
            presencePreferencePeers(canonicalDataRoot, platform),
          ...(preferenceSelection.activationRetryMs !== undefined && {
            activationRetryMs: preferenceSelection.activationRetryMs,
          }),
          log: DAEMON_PREFERENCE_LOG,
        });
        configUpdateModule = createDaemonConfigUpdateModule(
          preferenceDocument.preferences,
          preferenceDocument.writes,
          preferenceDocument.commitEvents,
        );
        telemetrySharingModule = createDaemonTelemetrySharingModule({
          preferences: preferenceDocument.preferences,
          latch: preferenceDocument.writes,
          cloudAccount: cloudAccount
            ? createCloudAccountTelemetrySharingPort(cloudAccount)
            : createInactiveTelemetrySharingCloudAccountPort(),
          onCommitted: preferenceDocument.notifyCommitted,
        });
        modelGatewayDeviceUseModule = createDaemonModelGatewayDeviceUseModule({
          dataRoot: canonicalDataRoot,
          latch: preferenceDocument.writes,
          isStopped: () =>
            runtime ? runtime.health().state === 'stopping' : false,
        });
        const usageDataEgressProfile = createDaemonEgressPolicy().profile;
        const usageDataCloudAccountAuthority = cloudAccount?.authority;
        const usageDataWorkspaceContextStore = workspaceContextStore;
        usageDataPolicyModule = createDaemonUsageDataPolicyModule({
          preferences: preferenceDocument.preferences,
          cloudAccount:
            usageDataEgressProfile === 'local-only'
              ? createSignedOutUsageDataPolicyCloudAccountPort()
              : cloudAccount
                ? createCloudAccountUsageDataPolicyPort(cloudAccount)
                : createInactiveUsageDataPolicyCloudAccountPort(),
          ...(usageDataWorkspaceContextStore && {
            workspaceContext: createWorkspaceContextUsageDataPolicyPort(
              usageDataWorkspaceContextStore,
            ),
          }),
          activeUseSignalAllowed: usageDataEgressProfile === 'default',
          isStopped: () =>
            runtime ? runtime.health().state === 'stopping' : false,
          invalidation: {
            journal: preferenceDocument.commitEvents.journal,
            ...(usageDataCloudAccountAuthority && {
              onCloudAccountChanged: (listener): (() => void) => {
                const offChanged =
                  usageDataCloudAccountAuthority.onAccountChanged(listener);
                const offCustody =
                  usageDataCloudAccountAuthority.onCustodyInvalidated?.(
                    listener,
                  );
                return () => {
                  offChanged();
                  offCustody?.();
                };
              },
            }),
            ...(usageDataWorkspaceContextStore && {
              onWorkspaceContextChanged: (listener): (() => void) =>
                usageDataWorkspaceContextStore.subscribe(() => listener()),
            }),
          },
        });
        const telemetrySync = createDaemonTelemetrySyncModule({
          dataRoot: canonicalDataRoot,
          preferences: preferenceDocument.preferences,
          commitEvents: preferenceDocument.commitEvents,
          deferStartUntilPublished: true,
          automaticUploadsAllowed: usageDataEgressProfile === 'default',
          ...(cloudAccount ? { cloudAccount } : {}),
          cloud: options.cloudAccount?.cloud ?? null,
          diagnostics: diagnosticsLog,
          ...(workspaceContextStore
            ? { workspaceContext: workspaceContextStore }
            : {}),
          ...(orgProjectCatalogOwner && orgProjectLinks
            ? {
                resolvePersonalOrgLink: createDaemonPersonalOrgLinkResolver({
                  catalog: orgProjectCatalogOwner.service,
                  linksModule: orgProjectLinks,
                }),
              }
            : {}),
        });
        telemetrySyncModule = telemetrySync.module;
        telemetrySyncStart = telemetrySync.start;
        telemetrySyncSettle = telemetrySync.settle;
        telemetrySyncConfirmRef.trigger = (probe): void => {
          telemetrySync.service.triggerAccountPolicyConfirmed(probe);
        };
        gitExecutableSelectModule = createDaemonGitExecutableSelectModule({
          preferences: preferenceDocument.preferences,
          latch: preferenceDocument.writes,
          events: preferenceDocument.commitEvents,
          validate: inputs.validateGitExecutable,
        });
        environmentConfigSaveModule = createDaemonEnvironmentConfigModule({
          secureDataRoot: options.secureDataRoot,
          dataRoot: canonicalDataRoot,
          os,
        });
        // CAN-9909 P1: the one writer of the managed Ollama server, its port
        // and model cache; its preferences go through this document.
        ollama = createDaemonOllama({
          dataRoot: canonicalDataRoot,
          platform: process.platform,
          brand: {
            id: options.brandId,
            displayName:
              options.brandDisplayName ??
              (options.brandId.length > 0
                ? `${options.brandId.slice(0, 1).toUpperCase()}${options.brandId.slice(1)}`
                : options.brandId),
            environmentPrefixes: brandEnvPrefixesFor(options.brandId),
          },
          environment: options.environment,
          preferences: preferenceDocument.hostStore,
          log: DAEMON_PREFERENCE_LOG,
        });
        // CAN-9909: the one writer of `cursorEnabled` and setup/account-change
        // admission, plus runtime status inspection and CLI account probes.
        cursorConnection = createDaemonCursorConnection({
          preferences: preferenceDocument.hostStore,
          // Client-level admission: held during startup like client saves.
          writes: preferenceDocument.writes,
          dataRoot: canonicalDataRoot,
          os,
          arch: process.arch,
          environment: options.environment,
          egressPolicy: createDaemonEgressPolicy(),
        });
        // CAN-9909: the one writer of `opencodeEnabled`; writes go through
        // this document with client-level write admission.
        opencode = createDaemonOpenCode({
          preferences: preferenceDocument.hostStore,
          writes: preferenceDocument.writes,
        });
        terminalSettingsModule = createDaemonTerminalSettingsModule(
          preferenceDocument.preferences,
          preferenceDocument.writes,
          preferenceDocument.notifyCommitted,
        );
        // CAN-9911 B1: the Codex compat opt-out, saved through this document.
        pluginWriteHost.setCodexCompatDisabled =
          createDaemonCodexCompatDisabledHost({
            dataRoot: canonicalDataRoot,
            preferences: preferenceDocument.hostStore,
            writes: preferenceDocument.writes,
          });
        // CAN-9911: One Add for every harness, Try again and every write to
        // the plugin install records and stand-in links, on this daemon
        // alone; it reads the opt-outs above from this same document.
        const harnessPreferences = preferenceDocument.hostStore;
        pluginHarnessHost = createDaemonPluginHarnessInstallHost({
          dataRoot: canonicalDataRoot,
          os,
          brand: options.brandId,
          bundledSkillsDir: () =>
            options.bundledSkillsDir ??
            resolveDaemonBundledSkillsDir({ brandId: options.brandId }),
          readPreferences: () => harnessPreferences.read(),
          log: (message) =>
            DAEMON_PREFERENCE_LOG.warn(message, {
              consumer: 'plugin_harness_installs',
            }),
        });
        Object.assign(pluginWriteHost, pluginHarnessHost);
      }
      // Terminal, graph and pipeline hosts and script processes hold
      // execution leases (CAN-5627, CAN-5690, CAN-5087, CAN-5086), which
      // clients read through `core.execution.status.*`.
      // Running workflows keep the computer awake while the desktop's
      // keep-awake preference is on (CAN-5872). Where the daemon owns the
      // document it reads its own; otherwise main's files, read only.
      const wakeLock = options.pipelines
        ? createDaemonWakeLock({
            os,
            power: platform.power,
            preference:
              preferenceDocument?.keepAwake ??
              createKeepAwakePreferenceSource({ canonicalDataRoot }),
          })
        : undefined;
      const executionServices = (): ReturnType<
        typeof createExecutionProcessServices
      > =>
        createExecutionProcessServices({
          os,
          ...(nativePath !== undefined && { nativePath }),
        });
      const sampleFailures = createDaemonExecutionSampleFailures();
      const accounting =
        options.terminals ||
        options.codeGraph ||
        options.scripts ||
        options.pipelines
          ? createDaemonExecutionAccounting({
              supervision: platform.supervision,
              ...(wakeLock && { wakeLock }),
              onSampleFailure: sampleFailures.record,
            })
          : undefined;
      if (accounting)
        execution = createDaemonExecutionModule(accounting, {
          ...(wakeLock && { wakeLock }),
          health: sampleFailures.health,
        });
      if (options.terminals) {
        const processes = executionServices();
        const terminalRuntime = createDaemonTerminalRuntime({
          accounting,
          hosts: createDaemonExecutionHostPort({
            services: processes,
            cwd: canonicalDataRoot,
            environment: () => options.environment,
            ...(options.terminals.shell && { shell: options.terminals.shell }),
          }),
          shutdown: () => processes.shutdown(),
          resolveScope,
          dataRoot: canonicalDataRoot,
          flushDirectorySync: (directory) =>
            flushDirectorySync(directory, { os }),
          log: (message, details): void => {
            process.stderr.write(
              `${JSON.stringify({ level: 'warn', message, name: details.name })}\n`,
            );
          },
        });
        terminals = terminalRuntime.module;
        managedTerminals = terminalRuntime.managed;
      }
      terminalProfiles = createDaemonTerminalProfileModule({
        os,
        arch: process.arch,
        environment: options.environment,
        userEnvironment,
        selectGitExecutable: (signal) => inputs.selectGitExecutable(signal),
        ...options.terminalProfiles,
      });
      if (options.codeGraph) {
        const processes = executionServices();
        codeGraph = await createDaemonCodeGraphModule({
          accounting,
          hosts: createDaemonExecutionHostPort({
            services: processes,
            cwd: canonicalDataRoot,
            environment: () => options.environment,
            ...(options.codeGraph.shell && { shell: options.codeGraph.shell }),
          }),
          shutdown: () => processes.shutdown(),
          resolveScope,
          dataRoot: canonicalDataRoot,
          resourcesDir:
            options.codeGraph.resourcesDir ?? daemonCodeGraphResourcesDir(),
          gitExecutable: (signal) => inputs.selectGitExecutable(signal),
          isGitRepo: async (directory) => {
            try {
              await inputs.git.read({ kind: 'git-dir' }, directory, {
                signal: AbortSignal.timeout(GIT_PROBE_TIMEOUT_MS),
                environment: undefined,
              });
              return true;
            } catch {
              return false;
            }
          },
          canonicalRepoRoot: (configured, signal) =>
            gitReferenceRepoRoot(inputs.git, GIT_PROBE_TIMEOUT_MS)(
              configured,
              signal,
            ).catch(() => configured),
          checkoutHead: async (directory) => {
            try {
              const head = (
                await inputs.git.read({ kind: 'head-commit' }, directory, {
                  signal: AbortSignal.timeout(GIT_PROBE_TIMEOUT_MS),
                  environment: undefined,
                })
              ).trim();
              return head === '' ? null : head;
            } catch {
              return null;
            }
          },
          preferences: createCodeGraphPreferenceSource({
            canonicalDataRoot,
            paths: { join, isAbsolute },
          }),
          repoShadow: () => repoShadowHosts?.repoShadow,
        });
      }
      checkStartup();
      const operationLedger = selectOperationLedger(options);
      if (operationLedger) {
        const failures = createDaemonOperationLedgerFailures();
        const service = createDaemonOperationService({
          dataRoot: canonicalDataRoot,
          syncDirectory: (folder) => flushDirectory(folder, { os }),
          flushRequiresWriteHandle: os === 'win32',
          ...operationLedger,
          onError: failures.record,
          // CAN-8606: a set-aside failure reference, by operation id and a
          // fixed code, never the stored value.
          onDiagnostic: (diagnostic): void => {
            process.stderr.write(
              `${JSON.stringify({ level: 'warn', message: 'operation ledger diagnostic', details: diagnostic })}\n`,
            );
          },
        });
        operationService = service;
        ({ module: hookQueue, hostActions: hookHostActions } =
          createDaemonHookQueueModule({
            canonicalDataRoot,
            operations: service,
          }));
        // CAN-9911: sole `<data>/skills` writer instructions + skillHost peer channel.
        skillWrites = createDaemonSkillWriteBundle({
          store: {
            dataRoot: canonicalDataRoot,
            githubToken: daemonSkillGitHubToken(
              options.environment,
              options.skillGitHubTokens,
            ),
            bundledSkillsDir:
              options.bundledSkillsDir ??
              resolveDaemonBundledSkillsDir({ brandId: options.brandId }) ??
              join(canonicalDataRoot, '.no-bundled-skills'),
            brand: {
              internalName: options.brandId,
              displayName: brandDisplayName,
            },
            logWarn: (message, context) => {
              process.stderr.write(
                `${JSON.stringify({
                  level: 'warn',
                  component: 'skill-store',
                  message,
                  ...(context !== undefined ? { context } : {}),
                })}\n`,
              );
            },
          },
          operations: service,
        });
        operations = createCoreOperationModule(service, {
          health: failures.health,
        });
        // Behind the agent host gate, as the turn runs are: the helper
        // runner arrives with the agent host (CAN-9909 B2).
        if (agentHostSelection?.kind === 'composed') {
          const composed = createDaemonHelperHost({
            operations: service,
            systemOwnerId: authorityId,
            helpers: () => agentHelpers,
          });
          helperHost = composed;
          undo.push(() => composed.close());
        }
      }
      const definitions = selectPipelineDefinitions(options, os);
      // The daemon keeps one owner subscription: where pipelines compose,
      // definitions and bots share its channel (CAN-7522, CAN-9910).
      const owner = options.pipelines
        ? createPipelineOwnerChannel()
        : undefined;
      let summaryWrites: DaemonSummaryScheduleBundle | undefined;
      if (operationService) {
        summaryWrites = createDaemonSummaryScheduleModule({
          dataRoot: canonicalDataRoot,
          authorityId,
          operations: operationService,
          ...(owner && { owner }),
        });
        isSummaryPending = summaryWrites.isPending;
        closeSummaryWrites = (): Promise<void> =>
          summaryWrites?.close() ?? Promise.resolve();
        undo.push(() => summaryWrites?.close() ?? Promise.resolve());
      }
      if (definitions)
        pipelineDefinitions = createCorePipelineDefinitionModule(
          createDaemonPipelineDefinitionHost({
            dataRoot: canonicalDataRoot,
            authorityId,
            flushDirectory: (folder) => flushDirectory(folder, { os }),
            ...definitions,
            disabledDefinitionIds: async () => {
              const snapshot =
                await preferenceDocument?.preferences.repository.readEnablementSnapshot();
              if (!snapshot || snapshot.status === 'unreadable')
                throw new Error('Workflow enablement is unavailable.');
              return new Set(snapshot.disabledPipelineIds);
            },
            // The daemon's own OS, never the seam's (CAN-7524).
            platform: os,
            ...(owner && { owner }),
          }),
        );
      if (options.scripts) {
        const scriptOptions = {
          os,
          authorityId,
          canonicalDataRoot,
          environment: options.environment,
          resolveScope,
          processes: createDaemonScriptProcessServices(os, nativePath),
          supervision: platform.supervision,
          accounting,
        };
        const scriptWorker = createDaemonScriptWorker(scriptOptions);
        scripts = createDaemonScriptModule(scriptOptions, scriptWorker);
        // Only where the peer-only core.worktree.write is issued (CAN-4737).
        if (w5?.events)
          worktreeSetup = createDaemonWorktreeSetupModule(scriptWorker);
      }
      const w5Port = w5?.port;
      if (options.scripts)
        scriptDefinitions = createCoreScriptDefinitionModule(
          createDaemonScriptDefinitionsHost({
            dataRoot: canonicalDataRoot,
            canopyJson: desktopSharedCanopyJsonSource,
            repoRoot: gitReferenceRepoRoot(inputs.git, GIT_PROBE_TIMEOUT_MS),
            capture: w5Port
              ? (
                  request,
                  signal,
                  captureOptions,
                ): ReturnType<W5CommitLogHostPort['capture']> =>
                  w5Port.capture(request, signal, captureOptions)
              : undefined,
            readRevision: w5Port
              ? (resource, forCommit): Promise<number> =>
                  w5Port.revision(resource, forCommit)
              : undefined,
            updateScripts: () => hostedUpdateScripts,
          }),
          { writes: w5?.events !== undefined },
        );
      // A locked or unprobed vault fails closed for null-epoch write
      // refusals (CAN-9912): no legacy write unless protection is confirmed;
      // when it is unconfirmed, re-probe through the vault's throttled,
      // prompt-free probe so unlock or backend recovery takes effect on retry
      // without restarting the daemon.
      const vaultProtection = (): Promise<string> =>
        daemonVaultProtectionState(ownedVault);
      pullRequestReads = createDaemonPullRequestReads({
        leases: githubLeases,
        // CAN-9912 (Rulings 13:12 and 13:51 Dec 15): the `gh` sign-in, for
        // every caller's reads and writes while the desktop holds no PAT,
        // the vault locked or unavailable included (github-cli-credential.ts).
        githubCliLeases: createDaemonGitHubCliLeases({
          environment: options.environment,
          legacyGeneration: () => legacyGeneration(credentialIdentity),
          signal: ownedVault.signal,
        }),
        vaultProtection,
        dataRoot: canonicalDataRoot,
        credentialEpoch: githubCredentialEpoch.epoch,
        // CAN-9912: the account that scopes GitHub reference previews.
        ...(cloudAccount && { cloudAccount: cloudAccount.requests }),
        readOriginUrl: async (repoPath) =>
          (
            await inputs.git.read({ kind: 'origin-url' }, repoPath, {
              signal: AbortSignal.timeout(GIT_PROBE_TIMEOUT_MS),
              environment: undefined,
            })
          ).trim(),
        log: (message) => {
          process.stderr.write(
            `${JSON.stringify({ level: 'info', message })}\n`,
          );
        },
      });
      // CAN-9912 L6 (Ruling 13:12): the repository listing, with the app's
      // credential order: the stored PAT, else the `gh` sign-in's token.
      githubRepositories = createDaemonGitHubRepositoriesModule({
        pat: githubCredentials,
        legacyGeneration: () => legacyGeneration(credentialIdentity),
        environment: options.environment,
        signal: ownedVault.signal,
        log: (message) => {
          process.stderr.write(
            `${JSON.stringify({ level: 'info', message })}\n`,
          );
        },
      });
      if (options.heapGuard) {
        const repositories = githubRepositories;
        const unregisterRepositories = options.heapGuard.registerShedHook({
          id: 'daemon:github-repository-listing',
          priority: 'low',
          order: 10,
          shed(): void {
            repositories.clearCaches();
          },
        });
        undo.push(() => Promise.resolve(unregisterRepositories()));
        unregisterHeapHooks.push(unregisterRepositories);
      }
      if (options.heapGuard) {
        const prReads = pullRequestReads;
        const unregisterPrCache = options.heapGuard.registerShedHook({
          id: 'daemon:github-pr-read-model',
          priority: 'low',
          order: 10,
          shed(): void {
            prReads.clearCaches();
          },
        });
        undo.push(() => Promise.resolve(unregisterPrCache()));
        unregisterHeapHooks.push(unregisterPrCache);
      }
      // CAN-9912: repository rules (scan, preview, status, check, apply),
      // over the W5 records the workspace reads use. The daemon is the only
      // writer of workspace_repo_rules; core.workspace.read and write exist
      // only with W5 events, so the module does too.
      if (w5?.events)
        workspaceRepoRules = createCoreWorkspaceRepoRulesModule({
          dataRoot: canonicalDataRoot,
          git: inputs.git,
          flush: (folder) => flushDirectory(folder, { os }),
          os,
        });
      // CAN-9912 L6: provider store presence, read only. It excludes attached
      // Cowork folders from the W5 records, so it is served with them.
      if (w5?.events)
        externalProviderPresence = createDaemonExternalProviderPresenceModule({
          dataRoot: canonicalDataRoot,
          secureDataRoot: options.secureDataRoot,
          brandId: options.brandId,
          environment: options.environment,
          normalizer: desktopSharedWorkspaceConfigNormalizer,
        });
      // CAN-9912 L6: the Cowork folder check, over the W5 records and this
      // daemon's own Cloud account; served with the W5 events, read only.
      if (w5?.events) {
        const contextStore = workspaceContextStore;
        const account = cloudAccount?.authority;
        coworkFolderCheck = createDaemonCoworkFolderCheckModule({
          dataRoot: canonicalDataRoot,
          records: createW5DaemonMetadataBinding({
            host: w5.events.port(),
            pathFlavor: os === 'win32' ? 'win32' : 'posix',
          }),
          normalizer: desktopSharedWorkspaceConfigNormalizer,
          organizationProjectsAvailable: () =>
            contextStore?.organizationProjectsAvailable() ?? false,
          ...(account && {
            readAccount: (): ReturnType<typeof account.read> => account.read(),
          }),
        });
      }
      // CAN-8801 / CAN-9912: workspace instruction reads and updates,
      // resolved as Electron main resolves them.
      workspaceInstructions = createCoreWorkspaceInstructionsModule(
        createDaemonWorkspaceInstructionsHost({
          dataRoot: canonicalDataRoot,
          repoRoot: gitReferenceRepoRoot(inputs.git, GIT_PROBE_TIMEOUT_MS),
          installLocalCopy: installWorkspaceClaudeMd,
          platform: os,
        }),
      );
      // CAN-9076 / CAN-9910: the hook source reads, layered as Electron main
      // layers them, over the bounded no-follow canopy.json reader.
      hookSources = createCoreInitiatedWorkSourceReadModule(
        createDaemonHookSourceHost({
          dataRoot: canonicalDataRoot,
          canopyJson: daemonHookCanopyJsonSource,
          normalizer: desktopSharedWorkspaceConfigNormalizer,
          normalizeHookInputMap: desktopSharedHookNormalizer,
          repoRoot: gitReferenceRepoRoot(inputs.git, GIT_PROBE_TIMEOUT_MS),
          settleManifestReads: true,
        }),
      );
      // CAN-9909: hooks configuration reads, saves, deletes, and worktree pauses,
      // over the legacy canopy.json reader as before CAN-9910.
      hookConfig = createDaemonHookConfig({
        dataRoot: canonicalDataRoot,
        hookSourceHost: createDaemonHookSourceHost({
          dataRoot: canonicalDataRoot,
          canopyJson: desktopSharedCanopyJsonSource,
          normalizer: desktopSharedWorkspaceConfigNormalizer,
          repoRoot: gitReferenceRepoRoot(inputs.git, GIT_PROBE_TIMEOUT_MS),
        }),
        os,
        guard: instructionGuard,
        ...(w5?.events
          ? {
              w5: {
                host: w5.events.port(),
                ...(w5.getReceiptStore
                  ? { getReceiptStore: w5.getReceiptStore }
                  : {}),
              },
            }
          : {}),
      });
      // CAN-3166: daemon-hosted hook runs over supervised execution processes.
      hookRuns = createDaemonHookRunsModule({
        os,
        brandId: options.brandId,
        canonicalDataRoot,
        environment: options.environment,
        processes: createDaemonScriptProcessServices(os, nativePath),
        accounting,
        repoRoot: gitReferenceRepoRoot(inputs.git, GIT_PROBE_TIMEOUT_MS),
        ...(options.hookEnvPrefixes
          ? { envPrefixes: options.hookEnvPrefixes }
          : {}),
        ...(hookHostActions && { hostActions: hookHostActions }),
      });
      if (options.pipelines) {
        const processes = executionServices();
        const account = cloudAccountModule ? cloudAccount : undefined;
        pipelines = createDaemonPipelineModule({
          accounting,
          // CAN-6997: governed-native and AI Credits survival, only with
          // selected account authority. Older launch evidence defaults to
          // union; current evidence records the desktop's enforcement scope.
          ...(account && {
            managed: {
              authority: account.authority,
              availability: account.availability,
              broker: account.broker,
              brokerReady: (): boolean => true,
              policyScope: 'union',
            },
          }),
          hosts: createDaemonExecutionHostPort({
            services: processes,
            cwd: canonicalDataRoot,
            // Explicit overrides follow the launcher's canonical root in every
            // build. Without one, release hosts retain their default routing.
            environment: () => {
              const automaticRootPropagation =
                options.pipelines?.dataDirectoryOverrides ??
                isDevelopmentOrTestBuild();
              const explicitDataRoot = dataDirectoryOverride(
                options.environment,
                'CANOPY_DATA_DIR',
              );
              return {
                ...options.environment,
                ...((automaticRootPropagation || explicitDataRoot) && {
                  CANOPY_DATA_DIR: canonicalDataRoot,
                }),
              };
            },
            ...(options.pipelines.shell && { shell: options.pipelines.shell }),
          }),
          shutdown: () => processes.shutdown(),
          resolveScope,
          dataRoot: canonicalDataRoot,
          codexMcpLauncher: daemonCodexMcpLauncher(options.pipelines.shell),
          obligations: pipelineObligations,
          ...(owner && { owner }),
          // CAN-9910 run-advisor S1: Workflow Advisor turns on the helper
          // host. Read at each turn: composeDaemonHelperRequests below
          // composes it wherever the operation ledger is, agent host or not.
          helpers: () => helperHost,
          preferences: async () => {
            const read = await preferenceDocument?.readTyped();
            return read && read.authority !== 'unreadable'
              ? read.preferences
              : undefined;
          },
        });
      }
      const bundledBotsBundle = createDaemonBotsCore({
        dataRoot: canonicalDataRoot,
        os,
        brandInternalName: options.brandId,
        ...(owner && { owner }),
      });
      const bundledConfigReads = createDaemonConfigReadService({
        dataRoot: canonicalDataRoot,
        platform: os,
        syncDirectory: (folder) => flushDirectory(folder, { os }),
        log: DAEMON_PREFERENCE_LOG,
        ...(preferenceDocument && {
          existingPreferences: preferenceDocument.preferences,
        }),
      });
      const bundledPreferences = preferenceDocument ?? {
        readTyped: bundledConfigReads.readTyped,
      };
      const bundledSlackInterestTerms = createDaemonSlackInterestTerms({
        dataRoot: canonicalDataRoot,
        blockList: slackInterestBlockListService,
        featureFlags: featureFlags.evaluator,
        labs: labsExperiments.service,
        botsStore: bundledBotsBundle.core.store,
        getPreferences: () => bundledPreferences,
        getW5Events: () => w5?.events,
        linearCredentials,
        ...(cloudAccount && { cloudAccount }),
        cloud: options.cloudAccount?.cloud ?? null,
        egressPolicy: createDaemonEgressPolicy(),
        buildVersion: options.buildVersion,
        touchLease: slackInterestTouchLease,
        log: (message, meta): void =>
          DAEMON_PREFERENCE_LOG.info(message, {
            consumer: 'slack_interest_terms',
            ...meta,
          }),
        ...(options.slackInterest && { testing: options.slackInterest }),
      });
      // CAN-10119 / CAN-10172: one live share comment store, served by
      // core.liveShareComment.* and read by the chat send route's quotes.
      const liveShareComments = createLiveShareCommentStore({
        dataRoot: canonicalDataRoot,
      });
      const liveShareQuotes = createLiveShareQuotes(liveShareComments);
      if (agentHostSelection?.kind === 'composed') {
        if (!operationService)
          throw new Error(
            `Service ${DAEMON_AGENT_HOST_SERVICE} failed to start: the daemon holds no operation ledger.`,
          );
        // CAN-6995 C3: the chat host publishes turn frames on W5e's journal,
        // the daemon's one core.events.
        // Its turns and subagents run on the agent worker's serving host
        // where one is composed (CAN-9142, CAN-9909); the seam is read at the
        // host's start, after the worker below exists.
        // CAN-9199 B2-B: file tabs resolve against the filesystem roots.
        const fileRoots = daemonChatFileRoots(resolveScope);
        const turnModelPolicy = createTurnModelPolicyCheck(
          () => helperHost?.ownerPorts,
        );
        const create =
          agentHostSelection.create ??
          createDaemonChatHostFactory({
            ...DAEMON_CHAT_HOST_SEAMS,
            fileRoots,
            isModelBlocked: toIsModelBlocked(turnModelPolicy),
            // CAN-9909 8-C D5a (Ruling 16:34): the turn attempts, composed
            // only here, behind every agent namespace row.
            // D3 wiring: a claim parks behind the host's own waking turn.
            turnAttemptsFrom: ({
              getRepository,
              ownership,
              getTurns,
            }): DaemonChatTurnAttempts =>
              createDaemonChatTurnAttempts({
                getRepository,
                fileRoots,
                liveShareQuotes,
                modelPolicy: turnModelPolicy,
                // CAN-9909 G0-1: gates 5-7 from the daemon's own reads.
                facts: createDaemonChatTurnFacts({
                  dataRoot: canonicalDataRoot,
                  environment: () => options.environment,
                  getRepository,
                  preferences: () => preferenceDocument?.hostStore.read(),
                  providerAuth: () => providerAuthState.snapshot(),
                }),
                ...daemonChatTurnParking(ownership),
                foregroundBlocker: chatTurns.foreground(ownership).blocker,
                handoff: chatTurns.handoff({
                  getRepository,
                  ownership,
                  getTurns,
                }),
                // CAN-9199 L2-1': an accepted run's Stop reaches its provider.
                providerStop: {
                  held: (turnRunId): boolean => chatTurns.holdsRun(turnRunId),
                  revoke: (turnRunId): void => {
                    chatTurns.stopRun(turnRunId);
                  },
                },
                endTurn: createDaemonChatTurnEnd(),
              }),
            liveShareQuotes,
            agentRuns: (hostOptions, context) => {
              const refusing = createRefusingDaemonAgentRunWorkers(
                hostOptions,
                context,
              );
              return agentWorkerRuns
                ? { ...refusing, ...agentWorkerRuns }
                : refusing;
            },
            ...(w5?.events && { events: w5.events.journal }),
            // CAN-9909 8-C D5a OQ-10: Bot archive states, from the one store.
            botArchiveState: createDaemonChatBotArchiveStates(
              bundledBotsBundle.core.store,
            ),
            // CAN-9909 8-C D5c-R: reset checkouts over the recorded Git hosts;
            // restores run the fenced worker.git.checkout.snapshot.restore.
            resetCheckouts: createDaemonChatResetCheckouts({
              dataRoot: canonicalDataRoot,
              normalizer: desktopSharedWorkspaceConfigNormalizer,
              gitHosts: () => repoShadowHosts,
              isGitRepo: () => repoEntriesGitProbe,
              gitExecutable: () => selectDelegationGitExecutable,
              dispatcher: () => (runtime ? runtime.dispatcher : undefined),
              environment: options.environment,
              platform: os,
            }),
          });
        agentHost = create({
          canonicalDataRoot,
          ownership: agentHostSelection.ownership,
          operations: operationService,
          ...(options.toolsNamespace !== undefined && {
            toolsNamespace: options.toolsNamespace,
          }),
          inspectProcess: (pid) => platform.supervision.inspectProcess({ pid }),
          // The independent generic host can register write-capable routes.
          // Never even hand that capability to the agent worker composition.
          ...(composedCanopyToolServer &&
            agentHostSelection.create &&
            !options.agentWorker && {
              canopyTools: composedCanopyToolServer.routes,
            }),
        });
        agentHost = withDaemonDelegationBrokers(agentHost, delegationBrokers);
        // CAN-9909 S4 R1: only where the rows hand the daemon the pass.
        agentHost = withDaemonDelegationRepair(agentHost, {
          dataRoot: canonicalDataRoot,
          ownership: options.agentHost?.ownership ?? STORAGE_OWNERSHIP,
          brokers: delegationBrokers,
        });
      }
      if (agentHostSelection && options.agentWorker) {
        agentSessionEvents = new AgentSessionEventHub();
        const processes = executionServices();
        // Windows runs no Claude turn here until its owned-tree adapter
        // lands (G0-3b-2b): the hosted gate refuses before any host starts.
        const claudeTools =
          platform.os === 'win32' ? undefined : composedCanopyToolServer;
        const worker = createDaemonAgentWorker({
          sessionEvents: agentSessionEvents,
          os: platform.os,
          environment: () => options.environment,
          hosts: createDaemonAgentHostPort({
            os: platform.os,
            services: processes,
            cwd: canonicalDataRoot,
            // CAN-9909 G0-3a: Codex turns re-bind the launch's worker root.
            resolveCwd: daemonChatTurnCwd(daemonChatFileRoots(resolveScope)),
            // CAN-9909 G0-3b-2: Claude turns get only toolless routes.
            ...(claudeTools && {
              claude: {
                routes: claudeTools.toolless,
                toolsNamespace:
                  options.toolsNamespace ?? options.brandId.replace(/-/g, '_'),
                // Fail closed: an unreadable document fails the turn.
                readPreferences: (): Promise<PreferencesData> | undefined =>
                  preferenceDocument
                    ?.readTyped()
                    .then(({ preferences, authority }) => {
                      if (authority === 'unreadable')
                        throw new Error('The preferences are unreadable.');
                      return preferences;
                    }),
              },
            }),
            ...(options.agentWorker.shell && {
              shell: options.agentWorker.shell,
            }),
          }),
          dataRoot: canonicalDataRoot,
          pidFiles: agentProcessPids.files,
          ownership: options.agentHost?.ownership ?? STORAGE_OWNERSHIP,
          ...(options.agentWorker.reapTimeoutMs !== undefined && {
            reapTimeoutMs: options.agentWorker.reapTimeoutMs,
          }),
          references: options.agentWorker.references ?? chatTurns.references,
          // CAN-9909 G0-3b: the hosted Claude gate's facts, per run.
          claudeFacts: createDaemonHostedClaudeFacts({
            dataRoot: canonicalDataRoot,
            environment: () => options.environment,
            getRepository: () => agentHost?.repository?.(),
            preferences: () => preferenceDocument?.hostStore.read(),
            providerAuth: () => providerAuthState.snapshot(),
            nativeModel: isNativeClaudeModel,
          }),
          // CAN-9909 G0-3b-2: the host composes the Claude turn harness.
          ...(claudeTools && { claudeHarness: true }),
          ...(options.agentWorker.idleTimeoutMs !== undefined && {
            idleTimeoutMs: options.agentWorker.idleTimeoutMs,
          }),
          shutdown: () => processes.shutdown(),
        });
        agentWorker = worker;
        agentWorkerRuns = { turns: worker.turns, subagents: worker.subagents };
        agentHelpers = worker.helpers;
        agentTurns = createDaemonAgentTurnModule({
          turns: worker.turns,
          subagents: worker.subagents,
          epoch: `agent:${randomUUID()}`,
        });
      }
      // CAN-9909 H (Ruling 19:45): HELPER_DAEMON_KINDS run here, except on an
      // account proxy, model gateway or AI Credits route, which main runs.
      helperHost = composeDaemonHelperRequests({
        helperHost,
        operations: operationService,
        systemOwnerId: authorityId,
        os: platform.os,
        environment: () => options.environment,
        dataRoot: canonicalDataRoot,
        executionServices,
        pidFiles: agentProcessPids.files,
        ownership: options.agentHost?.ownership ?? STORAGE_OWNERSHIP,
      });
      // CAN-9909 B4 Batch 1: daemon-hosted Claude worker runner over B1 routes,
      // B2 tool approvals, B3a-v2 launch builder, and exact-env managed PTYs.
      const claudeWorkerTerminals =
        options.claudeWorkerRunner?.terminals ?? managedTerminals;
      if (helperHost && canopyToolServer && claudeWorkerTerminals) {
        const defaultClaudeWorkerPolicy = {
          isEnabled: (): Promise<boolean> =>
            Promise.resolve(
              evaluateClaudeWorkerRuntimeWrite(
                options.claudeWorkerRunner?.runtimeRows ??
                  options.agentHost?.ownership ??
                  STORAGE_OWNERSHIP,
                platform.os,
              ).allowed &&
                featureFlags.evaluator.isEnabled(
                  CLIENT_FEATURE_FLAGS.canopyDesktopClaudeTuiWorkers.key,
                ),
            ),
          isSignedIn: (): Promise<boolean> => {
            const claudeAuth = providerAuthState.snapshot().providers.claude;
            const effectiveStatus =
              claudeAuth.cache && claudeAuth.cache.status.probeFailed !== true
                ? claudeAuth.cache.status
                : claudeAuth.lastConfirmedStatus;
            return Promise.resolve(effectiveStatus?.authenticated === true);
          },
          concurrencyLimit: async (): Promise<number> => {
            try {
              const read = await bundledPreferences.readTyped();
              const raw = read.preferences.workerConcurrencyLimit;
              if (typeof raw === 'number' && Number.isFinite(raw)) {
                return Math.max(1, Math.min(16, Math.round(raw)));
              }
            } catch {
              // Fall back to the canonical default when preferences cannot be read.
            }
            return 5;
          },
        };
        claudeWorkerRunner = createDaemonClaudeWorkerRunner({
          os: platform.os,
          dataRoot: canonicalDataRoot,
          brandId: options.brandId,
          ...(options.brandDisplayName !== undefined && {
            brandDisplayName: options.brandDisplayName,
          }),
          ...(options.toolsNamespace !== undefined && {
            toolsNamespace: options.toolsNamespace,
          }),
          environment: () => options.environment,
          resolveScope,
          toolServer: canopyToolServer,
          stopToolServerOnClose: !eagerCanopyToolServer,
          approvals: helperHost.claudeWorkerApprovals,
          ownerPolicy: helperHost.ownerPorts.policy,
          terminals: claudeWorkerTerminals,
          ...(options.claudeWorkerRunner?.binaries && {
            binaries: options.claudeWorkerRunner.binaries,
          }),
          policy: {
            ...defaultClaudeWorkerPolicy,
            ...options.claudeWorkerRunner?.policy,
          },
          ...(options.claudeWorkerRunner?.modelPolicy && {
            modelPolicy: options.claudeWorkerRunner.modelPolicy,
          }),
          ...(options.claudeWorkerRunner?.claudeConfigDir !== undefined && {
            claudeConfigDir: options.claudeWorkerRunner.claudeConfigDir,
          }),
          ...(options.claudeWorkerRunner?.allowedTranscriptRoots && {
            allowedTranscriptRoots:
              options.claudeWorkerRunner.allowedTranscriptRoots,
          }),
          ...(options.claudeWorkerRunner?.runtimeRows && {
            runtimeRows: options.claudeWorkerRunner.runtimeRows,
          }),
          ...(options.claudeWorkerRunner?.defaultTimeoutMs !== undefined && {
            defaultTimeoutMs: options.claudeWorkerRunner.defaultTimeoutMs,
          }),
          ...(options.claudeWorkerRunner?.defaultStartupTimeoutMs !==
            undefined && {
            defaultStartupTimeoutMs:
              options.claudeWorkerRunner.defaultStartupTimeoutMs,
          }),
          ...(options.claudeWorkerRunner?.maxQueuedRuns !== undefined && {
            maxQueuedRuns: options.claudeWorkerRunner.maxQueuedRuns,
          }),
          ...(options.claudeWorkerRunner?.maxWaitersPerRun !== undefined && {
            maxWaitersPerRun: options.claudeWorkerRunner.maxWaitersPerRun,
          }),
          ...(options.claudeWorkerRunner?.transcriptReadTimeoutMs !==
            undefined && {
            transcriptReadTimeoutMs:
              options.claudeWorkerRunner.transcriptReadTimeoutMs,
          }),
        });
      }
      const workspaceReads = w5?.events
        ? daemonWorkspaceReads(
            w5.events,
            authorityId,
            canonicalDataRoot,
            inputs.git,
          )
        : undefined;
      // CAN-9910: Bot sharing, only where the Cloud account is active
      // (CAN-6997). The daemon is then the share record's one writer, and
      // its archive and delete stop sharing in the same per-Bot queue.
      // A build with no Cloud reads as signed out, as main's share did.
      const bundledBotsShareWrites = cloudAccount
        ? createDaemonBotsShareWrites({
            botsBundle: bundledBotsBundle,
            labs: labsExperiments.service,
            cloudAccount,
            cloud: options.cloudAccount?.cloud ?? null,
            dataRoot: canonicalDataRoot,
            os,
            ...(owner && { owner }),
          })
        : undefined;
      const bundledBotsBrand = {
        displayName:
          options.brandDisplayName ??
          (options.brandId.length > 0
            ? `${options.brandId.slice(0, 1).toUpperCase()}${options.brandId.slice(1)}`
            : options.brandId),
        toolNamespace:
          options.brandToolNamespace ?? options.brandId.replace(/-/g, '_'),
      };
      const daemonBranchRenameGit: W5BranchRenameGitHost | undefined =
        w5?.events
          ? {
              rename: async (scope, name, context) => {
                if (!runtime)
                  throw new Error('Daemon runtime is not initialized.');
                // A started branch rename is never aborted: omit caller signal
                // and deadlineAt so disconnect/timeout cannot strand worktrees.json
                // after git branch -m, and never escalate grants beyond what the
                // caller already holds.
                const { traceparent, tracestate } = context.metadata;
                await runtime.dispatcher.instruction(
                  'worker.git.branch.rename',
                  { scope, name },
                  {
                    caller: {
                      ...context.caller,
                      grants: context.caller.grants.filter(
                        (grant) => grant === WORKER_GIT_GRANTS.write,
                      ),
                    },
                    metadata: {
                      ...(traceparent !== undefined && { traceparent }),
                      ...(tracestate !== undefined && { tracestate }),
                    },
                  },
                );
              },
            }
          : undefined;
      const shareGate = createShareAdmissionGate();
      const cache = createDaemonCatalogCache({
        dataRoot: canonicalDataRoot,
        brandId: options.brandId,
        flushDirectorySync: (directory) =>
          flushDirectorySync(directory, { os }),
        shareGate,
      });
      catalogCache = cache.module;
      const marketplaceLock = createMarketplaceMutationLock({
        dataRoot: canonicalDataRoot,
        providerStateRoots: () =>
          defaultProviderStateRoots(options.environment),
      });
      // A prepare triggers only the compat GC. Catalog writes also sweep
      // retired copies once the marketplace provider has been attached.
      let sweepCopies: (() => Promise<void>) | undefined;
      const compatGc = createDaemonCodexCompatGc({
        sweep: () => sweepCopies?.() ?? Promise.resolve(),
        dataRoot: canonicalDataRoot,
        lock: marketplaceLock,
      });
      // CAN-9911 P1: Codex compat builds, their facet through this store.
      const prepareCodexCompat = createDaemonCodexCompatPrepareHost({
        dataRoot: canonicalDataRoot,
        store: cache.store,
      });
      pluginWriteHost.prepareCodexCompatibility = async (
        request,
      ): ReturnType<typeof prepareCodexCompat> => {
        const prepared = await prepareCodexCompat(request);
        if (prepared.success) void compatGc.afterWrite();
        return prepared;
      };
      const productionLauncher =
        options.marketplaceProviderLauncher === undefined &&
        DAEMON_MARKETPLACE_ADD_SELECTION[os]
          ? createProviderCliLauncher({
              selectGitExecutable: inputs.selectGitExecutable,
              os,
              environment: options.environment,
              location: {
                isSea: isSea(),
                execPath: process.execPath,
                argv1: process.argv[1],
                platform: process.platform,
                arch: process.arch,
              },
              ...(nativePath !== undefined && { nativePath }),
            })
          : undefined;
      if (productionLauncher)
        stopMarketplaceLauncher = (): Promise<void> =>
          productionLauncher.shutdown();
      const marketplaceLauncher =
        options.marketplaceProviderLauncher ?? productionLauncher;
      if (marketplaceLauncher) {
        const lock = marketplaceLock;
        const bundledPlugins =
          options.bundledPluginsDir ??
          resolveDaemonBundledPluginsDir({
            ...(options.brandId !== undefined && { brandId: options.brandId }),
          });
        const marketplaces = createDaemonMarketplaceAddHost({
          dataRoot: canonicalDataRoot,
          writeHost: pluginWriteHost,
          environment: options.environment,
          os,
          store: cache.store,
          shareGate,
          launcher: marketplaceLauncher,
          lock,
          progress: marketplaceProgress,
          ...(bundledPlugins && { bundledPluginsDir: bundledPlugins }),
        });
        sweepCopies = (): Promise<void> =>
          sweepDaemonPluginCopies({
            dataRoot: canonicalDataRoot,
            environment: options.environment,
            store: cache.store,
            listCodexPlugins: () => marketplaces.builtIn.listCodexPlugins(),
          });
        pluginWriteHost.addMarketplace = marketplaces.addMarketplace;
        providerCarryoverCodex = {
          listCodexPlugins: (): ReturnType<
            DaemonProviderCarryoverCodex['listCodexPlugins']
          > => marketplaces.builtIn.listCodexPlugins(),
          listCodexSkills: (): ReturnType<
            DaemonProviderCarryoverCodex['listCodexSkills']
          > => marketplaces.listCodexSkills(),
        };
        catalogSourceHost = marketplaces.sourceHost;
        catalogSourceRefreshState = marketplaces.sourceHost.refreshState;
        pluginWriteHost.refreshMarketplaces = async (
          request,
        ): ReturnType<typeof marketplaces.refreshMarketplaces> => {
          const refreshed = await marketplaces.refreshMarketplaces(request);
          if (refreshed.success) await compatGc.afterWrite('catalog');
          return refreshed;
        };
        // CAN-9911 I1/I2: external and built-in installs under the same lock,
        // dark (Q1). Without Git an external install is hostless.
        const git =
          marketplaceLauncher.git ??
          ((): Promise<never> =>
            Promise.reject(new Error('Git cannot run here.')));
        const preferences = preferenceDocument?.hostStore;
        if (preferences) {
          const { findPlugin, installPlugin, ...installs } =
            createDaemonPluginInstallHost({
              dataRoot: canonicalDataRoot,
              environment: options.environment,
              store: cache.store,
              lock,
              git,
              ...(bundledPlugins && {
                builtIn: {
                  bundledPluginsDir: bundledPlugins,
                  ...marketplaces.builtIn,
                },
              }),
              // T08 checks plugin targets only.
              pendingUninstalls: async () =>
                (
                  (await preferences.read()).pendingInstalledItemUninstalls ??
                  []
                ).flatMap(({ target }) =>
                  target.kind === 'plugin' ? [{ target }] : [],
                ),
              refresh: () => marketplaces.refreshMarketplaces({}),
              afterInstall: () => compatGc.afterWrite('catalog'),
              ...(options.pluginWrites?.dnsLookup && {
                dnsLookup: options.pluginWrites.dnsLookup,
              }),
            });
          Object.assign(pluginWriteHost, installs);
          // CAN-9911: a plugin installed on its own is no item's copy any
          // more. The record writer lets go of its links in this same write,
          // so it never depends on a second call from main.
          const harnessHost = pluginHarnessHost;
          if (harnessHost) {
            const releaseLinks = async (
              marketplaceId: string,
              pluginName: string,
            ): Promise<void> => {
              await harnessHost
                .updateHarnessRecords({
                  change: {
                    kind: 'releaseLinks',
                    item: { kind: 'plugin', marketplaceId, pluginName },
                  },
                })
                .catch(() => undefined);
            };
            pluginWriteHost.installExternalPlugin = async (
              request,
            ): ReturnType<typeof installs.installExternalPlugin> => {
              const result = await installs.installExternalPlugin(request);
              if (result.success && request.asCompanion !== true)
                await releaseLinks(request.marketplaceId, request.pluginName);
              return result;
            };
            pluginWriteHost.installBuiltInPlugin = async (
              request,
            ): ReturnType<typeof installs.installBuiltInPlugin> => {
              const result = await installs.installBuiltInPlugin(request);
              if (result.success)
                await releaseLinks(request.marketplaceId, request.pluginName);
              return result;
            };
          }
          // I3: the alias on the very same service instance.
          Object.assign(catalogInstallHost, {
            findPlugin,
            // CAN-9911: the alias installs on its own too, so the record
            // writer lets go of the plugin's links in this same write.
            installPlugin: async (
              target: Parameters<typeof installPlugin>[0],
              providers: Parameters<typeof installPlugin>[1],
            ): ReturnType<typeof installPlugin> => {
              const outcome = await installPlugin(target, providers);
              if (outcome.installed.length > 0)
                await pluginHarnessHost
                  ?.updateHarnessRecords({
                    change: {
                      kind: 'releaseLinks',
                      item: {
                        kind: 'plugin',
                        marketplaceId: target.marketplaceId,
                        pluginName: target.pluginName,
                      },
                    },
                  })
                  .catch(() => undefined);
              return outcome;
            },
          });
        }
      }
      const memorySync = createDaemonMemorySyncModule({
        dataRoot: options.dataRoot,
        authority: cloudAccount?.authority,
        cloud: options.cloudAccount?.cloud,
        normalizer: desktopSharedWorkspaceConfigNormalizer,
        owner,
        retryConsolidation: (target, delayMs) =>
          memoryScheduler.retry(target, delayMs),
      });
      // CAN-9910 O6: background consolidation runs here, never in main.
      let memoryLearner: ChatLearningCoordinator | undefined;
      const memoryShared = daemonMemoryConsolidationShared(memorySync.replicas);
      const memoryScheduler = createDaemonConsolidationScheduler({
        dataRoot: options.dataRoot,
        ...memoryShared,
        ...(owner && { owner }),
        learner: () => memoryLearner,
      });
      const memoryRuns = { ...memoryShared, scheduler: memoryScheduler };
      const activityWindowsFs =
        os === 'win32' ? windowsConfinedFs(os, nativePath) : undefined;
      const recordedGitHosts = createRecordedWorkerGitHosts({
        dataRoot: canonicalDataRoot,
        authorityId,
        recordsTargetId: CANOPY_IN_PROCESS_WORKER_TARGET_ID,
        os,
        arch: process.arch,
        git: inputs.git,
        writes: inputs.writes,
        // CAN-9912 L6 (Ruling 20:24): untracked reverts unlink without
        // following links, through the owned-child addon.
        files: daemonGitRecordFiles({ os, addonPath: folderCommitAddonPath }),
        // CAN-9912: the one writer of a branch list's remote default.
        remoteDefaultEffect: createRecordedDefaultBranchEffect({
          admitRepair: (scope, context) =>
            serializedGuard('worker.git.branch.list', { scope }, context),
          dataRoot: canonicalDataRoot,
          git: inputs.git,
          writes: inputs.writes,
        }),
        ...(activityWindowsFs && { windowsFs: activityWindowsFs }),
        // CAN-9912: the daemon alone composes the shadow writer; its reaps
        // retire the Code Graph bases beside them (CAN-9905).
        repoShadowManager: (shadowOptions) =>
          createRepoShadowManager({
            ...shadowOptions,
            reaped: retireCodeGraphBasesForShadowKeys,
          }),
      });
      // CAN-9912 L6 (Ruling 13:58): Cowork and custom Bot homes revert here.
      const gitHosts = withGitHomeCheckouts(recordedGitHosts, {
        dataRoot: canonicalDataRoot,
        resolveScope,
        coworkManagedDirName: options.coworkManagedDirName,
      });
      repoShadowHosts = gitHosts;
      // CAN-10303: worktree repair's reach, for the W5 host's module.
      const worktreeRepair: DaemonWorktreeRepairReach | undefined = w5?.events
        ? createDaemonWorktreeRepairReach({
            dataRoot: canonicalDataRoot,
            platform: os,
            gitHosts: recordedGitHosts,
            serializedGuard,
            admitDataKey: (key) => mutationFence.admit(key),
            cleaned: cleanedWorktreeData,
            lookupWorktreeRoot,
            resolveReferenceRepoPath: daemonReferenceRepoPath(inputs.git),
            instruction: (operation, params, context) => {
              if (!runtime)
                throw new Error('Daemon runtime is not initialized.');
              return runtime.dispatcher.instruction(operation, params, context);
            },
          })
        : undefined;
      // CAN-10304: worktree create's reach, repair's plus the create's reads.
      // The recorded hosts' own files, so the create's keys are theirs.
      const createRecordFiles = {
        ...NODE_FILES,
        ...daemonGitRecordFiles({ os, addonPath: folderCommitAddonPath }),
      };
      const worktreeCreate: DaemonWorktreeCreateReach | undefined = w5?.events
        ? createDaemonWorktreeCreateReach({
            dataRoot: canonicalDataRoot,
            platform: os,
            gitHosts: recordedGitHosts,
            createGitHosts: recordedGitHosts,
            writes: inputs.writes,
            gitReads: inputs.git,
            runtimeMode: options.runtimeMode,
            holdRepository: (repositoryPath, signal) =>
              admitRepositoryPathChain(
                gitRepositoryChain,
                createRecordFiles,
                repositoryPath,
                signal,
              ),
            repositoryKey: recordedGitHosts.repositoryKey,
            repositoryKeyOf: (repositoryPath) =>
              gitCommonDirKey(repositoryPath, createRecordFiles),
            serializedGuard,
            admitDataKey: (key) => mutationFence.admit(key),
            cleaned: cleanedWorktreeData,
            lookupWorktreeRoot,
            resolveReferenceRepoPath: daemonReferenceRepoPath(inputs.git),
            instruction: (operation, params, context) => {
              if (!runtime)
                throw new Error('Daemon runtime is not initialized.');
              return runtime.dispatcher.instruction(operation, params, context);
            },
            dispatch: (operation, params, context) => {
              if (!runtime)
                throw new Error('Daemon runtime is not initialized.');
              return runtime.dispatcher.instruction(operation, params, context);
            },
            preferences: () => preferenceDocument,
          })
        : undefined;
      const liveShareModules = createDaemonLiveShareHostModules({
        dataRoot: canonicalDataRoot,
        comments: liveShareComments,
        resolveScope,
        directoryInputs: inputs.directoryInputs,
        watch: options.filesystemWatch,
        coworkManagedDirName: options.coworkManagedDirName,
        warn: (message, details): void =>
          DAEMON_PREFERENCE_LOG.warn(message, {
            consumer: 'live_share_host',
            details,
          }),
      });
      const preferenceHostStore = preferenceDocument?.hostStore;
      catalogMaterialization = createDaemonCatalogMaterialization({
        dataRoot: canonicalDataRoot,
        os,
        ...(options.brandId !== undefined ? { brandId: options.brandId } : {}),
        bundledSkillsDir: () =>
          options.bundledSkillsDir ??
          resolveDaemonBundledSkillsDir({ brandId: options.brandId }),
        ...(preferenceHostStore
          ? {
              readPreferences: (): Promise<{
                readonly codexCompatDisabledPlugins?: readonly string[];
              }> => preferenceHostStore.read(),
            }
          : {}),
        mcpServerRepository,
        readCloudAccount: async () => {
          if (!cloudAccount?.authority) return { kind: 'signed_out' };
          const custody = await cloudAccount.authority.read();
          if (
            custody.kind === 'unavailable' ||
            (custody.kind === 'ok' && custody.sessionExpired)
          ) {
            return { kind: 'unavailable' };
          }
          if (custody.kind !== 'ok' || !custody.record?.accountId) {
            return { kind: 'signed_out' };
          }
          return { kind: 'ok', accountId: custody.record.accountId };
        },
        listAccountMcpConnections: async (
          signal,
          expectedCloudAccountId,
          listOptions,
        ) => {
          const requestedAccountId =
            expectedCloudAccountId?.trim() || undefined;
          let boundAccountId = requestedAccountId;
          if (!boundAccountId) {
            if (!cloudAccount?.authority) return [];
            const custody = await cloudAccount.authority.read();
            if (
              custody.kind === 'unavailable' ||
              (custody.kind === 'ok' && custody.sessionExpired)
            ) {
              return null;
            }
            if (custody.kind !== 'ok' || !custody.record?.accountId) {
              return [];
            }
            boundAccountId = custody.record.accountId;
          }
          try {
            return await readDaemonAccountMcpList(
              mcpAccountOps,
              authorityId,
              boundAccountId,
              {
                signal,
                // Materialization reads past the 60 s list cache (CAN-9911).
                fresh: listOptions?.fresh === true,
                consumer: 'daemon-catalog-materialization',
              },
            );
          } catch (error) {
            if (
              !requestedAccountId &&
              error instanceof CanopyOperationError &&
              (error.payload.code ===
                'core.catalog.mcpAccount.hostUnattached' ||
                error.payload.code === 'core.catalog.mcpAccount.notProvisioned')
            ) {
              return [];
            }
            return null;
          }
        },
      });
      runtime = await createCanopyDaemonGraph({
        identity,
        ...(timing && {
          onServiceStart: (name: string, durationMs: number): void =>
            timing.service(name, durationMs),
        }),
        catalogCache,
        catalogMaterialization: catalogMaterialization.module,
        vault: vaultModule,
        credentials: credentialsModule,
        executionSecrets: executionSecretsModule,
        familySeed,
        mutationFence: mutationFenceModule,
        destructiveJournal: destructiveJournalModule,
        windowAdmission: windowAdmission.module,
        instructionGuard,
        streamGuard: windowAdmission.streamGuard,
        ...(cloudAccountModule && { cloudAccount: cloudAccountModule }),
        filesystem: {
          os,
          ...(platform.trash && { trash: platform.trash }),
          resolveScope,
          fileWriteLockDirectory: fileWriteLockDirectory(canonicalDataRoot),
          directoryInputs: inputs.directoryInputs,
          watch: options.filesystemWatch,
          services: inputs.services,
        },
        // CAN-10120: the live-share host (grant list, admission, scoped
        // viewer file reads) over the same trusted scope readers, and its
        // comment store (CAN-10119).
        liveShareHost: liveShareModules.host,
        liveShareComment: liveShareModules.comments,
        git: gitHosts,
        workspaceReferenceRepo: createCoreWorkspaceReferenceRepoModule({
          dataRoot: canonicalDataRoot,
          normalizer: desktopSharedWorkspaceConfigNormalizer,
          canopyJson: desktopSharedCanopyJsonSource,
          repoRoot: gitReferenceRepoRoot(inputs.git, GIT_PROBE_TIMEOUT_MS),
          productName: bundledBotsBrand.displayName,
          fileIndexInputs: inputs.directoryInputs,
          probe: createReferenceRepoProbePorts({
            authorityId,
            remote: gitHosts.remote,
            referenceRoot: (configured) =>
              gitReferenceRepoRoot(
                inputs.git,
                GIT_PROBE_TIMEOUT_MS,
              )(configured).then(
                (root) => root.trim() || configured,
                () => configured,
              ),
            dispatcher: () => runtime.dispatcher,
          }),
        }),
        services,
        ...(w5 && {
          w5: {
            services: [w5.service],
            // CAN-9909: where the chat host's turn frames ride this
            // core.events, only the launching desktop's proven peer may
            // subscribe to them.
            modules: guardChatTurnFrameReads(
              daemonW5Modules(
                w5,
                canonicalDataRoot,
                inputs.git,
                os,
                authorityId,
                instructionGuard,
                receiveHostedUpdateScripts,
                workspaceReads,
                daemonBranchRenameGit,
                nativePath,
                bundledBotsBrand.displayName,
                retentionLifecycle,
                worktreeRepair,
                worktreeCreate,
                accountMcpRefs,
              ),
              chatHostSelected,
            ),
          },
          daemonEpoch,
        }),
        ...(options.createWorkerPair && {
          createWorkerPair: options.createWorkerPair,
        }),
        ...(terminals && { terminals }),
        ...(terminalProfiles && { terminalProfiles }),
        ...(codeGraph && { codeGraph }),
        ...(scripts && { scripts }),
        ...(worktreeSetup && { worktreeSetup }),
        ...(hookRuns && { hookRuns }),
        ...(scriptDefinitions && { scriptDefinitions }),
        ...(pullRequestReads && { pullRequestReads: pullRequestReads.module }),
        ...(githubRepositories && {
          githubRepositories: githubRepositories.module,
        }),
        ...(workspaceInstructions && { workspaceInstructions }),
        ...(workspaceRepoRules && { workspaceRepoRules }),
        ...(externalProviderPresence && { externalProviderPresence }),
        ...(coworkFolderCheck && { coworkFolderCheck }),
        ...(hookSources && { hookSources }),
        ...(hookConfig && { hookConfig }),
        annotationReads,
        ...(annotationWrites && { annotationWrites }),
        pipelinePackages,
        pipelinePreferences,
        archiveReads,
        archiveChatReads,
        archiveExecutionReads,
        ...(workEntryLifecycleWrites && { workEntryLifecycleWrites }),
        catalogSourceList,
        // CAN-9909: only where the peer is offered core.config.write, the
        // grant the summary requires; elsewhere it is not advertised.
        ...(configUpdateModule && { providerCarryover }),
        pipelineProjects,
        skillCatalogList,
        ...(skillWrites && {
          skillCatalogWrites: skillWrites.writeModule,
          skillHost: skillWrites.hostModule,
        }),
        mcpServers,
        ...(pluginShared && { pluginShared }),
        ...(publicationComments && { publicationComments }),
        ...(publicationCommentWatch && { publicationCommentWatch }),
        mcpProxyPort: mcpProxyPort.module,
        ...(skillShared && { skillShared }),
        ...(orgProjectCatalog && { orgProjectCatalog }),
        ...(orgProjectLinks && { orgProjectLinks }),
        ...(sharedMultiRepoPrepare && { sharedMultiRepoPrepare }),
        slackInterestBlockList,
        appAdvisorWorkspace,
        ...(share && { share }),
        ...(chatTransfer && { chatTransfer }),
        ...(orgMemoryFeedback && { orgMemoryFeedback }),
        ...(pipelineShared && { pipelineShared }),
        ...(automationShared && { automationShared }),
        slackInterestTerms: bundledSlackInterestTerms.module,
        pluginReads,
        catalogMcpCurated,
        // CAN-9911 T05: the catalog snapshot and selections, where main's
        // owner channel, the preferences writer, the operation ledger and
        // the W5 host are all here.
        ...(owner &&
          preferenceDocument &&
          operationService &&
          w5?.events && {
            catalogSelection: createDaemonCatalogSelection({
              dataRoot: canonicalDataRoot,
              owner,
              preferences: preferenceDocument,
              operations: operationService,
              w5: {
                host: w5.events.port(),
                getReceiptStore: w5.getReceiptStore,
                pathFlavor: os === 'win32' ? 'win32' : 'posix',
                guard: instructionGuard,
              },
              // Chat tabs from the daemon's chat host where the ownership
              // table moves chats here; otherwise main still owns them and
              // answers a read-only projection (CAN-9911 T05).
              ...(agentHostSelection && {
                chats: (): ChatStateV2Repository | undefined =>
                  agentHost?.repository?.(),
              }),
              // The one Collection store (T02/T04) and the inventory's
              // installed-item policy (#13239), filtered by main's facts.
              collections: daemonCatalogCollections(collectionStore),
              installedItemPolicy: invocableInventory.readDisabledPolicy,
              attachChatList: (list, resolve) => {
                invocableChatList = list;
                invocableChatResolve = resolve;
              },
              prepareCodexCompat: async (params, context) => {
                const prepare =
                  pluginWrites.handlers.instructions[
                    'core.catalog.plugin.codexCompat.prepare'
                  ];
                if (!prepare) throw new Error('Codex preparation is not served.'); // prettier-ignore
                const { grants } = context.caller;
                const granted = CORE_CATALOG_PLUGIN_WRITE_CALLER_GRANTS.every(
                  (grant) => grants.includes(grant),
                );
                if (!granted)
                  throw new Error('The caller may not prepare plugins.');
                return CatalogPluginCodexCompatResultSchema.parse(
                  await prepare(params, context),
                );
              },
              // CAN-9911 S-E3a: a plugin's public marketplace published to
              // the account's cloud marketplaces, with active Cloud custody.
              ...(cloudAccount &&
                options.cloudAccount?.cloud && {
                  pluginPublish: createDaemonCatalogPluginPublish({
                    dataRoot: canonicalDataRoot,
                    requests: cloudAccount.requests,
                  }),
                }),
            }),
          }),
        integrationSharedConnections,
        catalogBlueprints,
        agentDefinitions,
        pluginWrites,
        mcpHarnessInstalls,
        invocableInventory: invocableInventory.module,
        packageAnalysis: packageAnalysis.module,
        catalogCollections,
        ...(collectionShared && { collectionShared }),
        // CAN-9911 I3: core.catalog.plugin.install, hostless until attached.
        ...(operationService && {
          catalogPluginInstall: createDaemonCatalogPluginInstallAlias({
            host: catalogInstallHost,
            operations: operationService,
          }),
        }),
        // CAN-9911 S-E1: Collection entry delete and management read.
        ...(hookQueue && { hookQueue }),
        ...(operationService && {
          catalogCollectionEntries: createDaemonCatalogCollectionEntries({
            store: collectionStore,
            operations: operationService,
            workspaceContext,
            ...(cloudAccount && { cloudAccount }),
            dataRoot: canonicalDataRoot,
            pluginReads,
          }),
        }),
        // CAN-9911 L5: source upsert and delete over the marketplace host.
        ...(operationService &&
          catalogSourceHost && {
            catalogSourceWrites: createDaemonCatalogSourceWrites({
              host: catalogSourceHost,
              operations: operationService,
            }),
          }),
        integrationSourceRepository,
        integrationCredentialValidate,
        integrationLinearIssuesSearch,
        integrationLinearCredentialPresence,
        providerAuth,
        automationStore: automationStoreModule(
          owner && createAutomationSchedulerHost(owner),
          owner && createAutomationManageHost(owner),
        ),
        watcherStore: createDaemonWatcherStoreModule({
          canonicalDataRoot,
          os,
          botsBundle: bundledBotsBundle,
          ...(owner && { owner }),
        }).module,
        chatPlugins: createDaemonChatPluginModule({ canonicalDataRoot, os }),
        automationRuns,
        modelHarnessAssignments: modelHarnesses.assignments,
        modelGatewayCatalog,
        ...(ollama && { ollama: ollama.module }),
        ...(cursorConnection && {
          cursorConnection: cursorConnection.module,
        }),
        ...(opencode && { opencode: opencode.module }),
        speechModels: speechModels.module,
        workspaceItems,
        workspaceContext,
        costReads,
        ledgerStore,
        ledger,
        ledgerLifecycle: ledgerLifecycle.module,
        agentSharing,
        agentDeferredTools,
        agentProcessPids: agentProcessPids.module,
        agentCodexSeeds: daemonCodexSeeds.create(canonicalDataRoot).module,
        agentClaudeWorkerRuntime:
          daemonClaudeWorkerRuntime.create(canonicalDataRoot).module,
        agentCommandSpools:
          daemonCommandSpools.create(canonicalDataRoot).module,
        ...createDaemonSkillNudgeModules(canonicalDataRoot, platform.os),
        githubRefreshLedger,
        githubSplitMap,
        externalProjectLedger,
        githubPrPoller: githubPrPoller.module,
        mcpAccountOps,
        delegationControl: delegationControl.coreModule,
        delegationSubagentControl:
          delegationControl.workerSubagentControlModule,
        antigravityRuntime: createDaemonAntigravityRuntime(canonicalDataRoot),
        agentProviders: createDaemonAgentProvidersModule({
          authorityId,
          os,
          arch: process.arch,
          ...options.agentProviders,
        }),
        agentProviderUsage: createDaemonAgentProviderUsage(),
        sharedArtifactSource: createDaemonSharedArtifactSourceModule({
          canonicalDataRoot,
          resolveScope,
        }),
        observabilityReads,
        observabilityDiagnostics,
        delegationReads,
        ...(pipelines && { pipelines }),
        ...(execution && { execution }),
        ...(operations && { operations }),
        ...(pipelineDefinitions && { pipelineDefinitions }),
        // CAN-9910: the daemon is the detected-plans file's only writer.
        planDetected: createCorePlanDetectedModule({
          dataRoot: options.dataRoot,
          writes: createDaemonPlanDetectedSources({
            dataRoot: canonicalDataRoot,
            canopyJson: desktopSharedCanopyJsonSource,
            normalizer: desktopSharedWorkspaceConfigNormalizer,
            isGitRepo: async (directory) => {
              try {
                await inputs.git.read({ kind: 'git-dir' }, directory, {
                  signal: AbortSignal.timeout(GIT_PROBE_TIMEOUT_MS),
                  environment: undefined,
                });
                return true;
              } catch {
                return false;
              }
            },
            repoRoot: gitReferenceRepoRoot(inputs.git, GIT_PROBE_TIMEOUT_MS),
            admitKey: (key) => mutationFence.admit(key),
            cleaned: cleanedWorktreeData,
          }),
          rename: createDaemonDetectedPlansRename(),
          // CAN-4494: a deleted worktree's file, only under its data hold.
          assertDataCleanupHeld: (key) =>
            mutationFence.assertHeld(key, 'dataCleanup'),
        }),
        // CAN-9910: and the tracked-plans file's, under the same fence.
        planReads: createCorePlanReadModule({
          dataRoot: options.dataRoot,
          writes: { admitKey: (key) => mutationFence.admit(key) },
          ...(activityWindowsFs && { windowsFs: activityWindowsFs }),
          importSources: createDaemonPlanImportSources({
            dataRoot: canonicalDataRoot,
            os,
            normalizer: desktopSharedWorkspaceConfigNormalizer,
            guardCustomBotProjectEntry: (projectId, targets) =>
              bundledBotsBundle.core.home.guardCustomBotProjectEntry(
                projectId,
                targets,
              ),
          }),
          // A shared plan's comment refresh and share/unshare/sync use the daemon's account.
          ...(cloudAccount &&
            options.cloudAccount?.cloud && {
              sharedPlans: {
                requests: cloudAccount.requests,
                apiPrefix: `/api/v1/${options.cloudAccount.cloud.apiNamespace}`,
              },
              shareSources: createDaemonPlanShareSources({
                dataRoot: canonicalDataRoot,
                normalizer: desktopSharedWorkspaceConfigNormalizer,
                git: inputs.git,
                gitTimeoutMs: GIT_PROBE_TIMEOUT_MS,
                cloudAccount,
                apiPrefix: `/api/v1/${options.cloudAccount.cloud.apiNamespace}`,
              }),
            }),
          onDispose: (dispose) => {
            disposePlanShare = dispose;
          },
        }),
        worktreeReads,
        ...(summaryWrites && { summaryWrites: summaryWrites.module }),
        worktreeActivity: createDaemonWorktreeActivityModule({
          dataRoot: canonicalDataRoot,
          canopyJson: desktopSharedCanopyJsonSource,
          normalizer: desktopSharedWorkspaceConfigNormalizer,
          resolveScope,
          ...(workspaceReads && { workspaceReads: workspaceReads.loader }),
          repoRoot: gitReferenceRepoRoot(inputs.git, GIT_PROBE_TIMEOUT_MS),
          activityFileDiff: gitHosts.activityFileDiff,
          environment: options.environment,
          os,
          ...(activityWindowsFs && { windowsFs: activityWindowsFs }),
        }),
        activityOutputPolling: createDaemonActivityOutputPollingModule({
          os,
          ...(options.activityOutputPollerOptions && {
            pollerOptions: options.activityOutputPollerOptions,
          }),
        }),
        activityBgTasks: createDaemonActivityBgTasksModule({
          getHost: () => options.activityBgTasksHost,
          os,
        }),
        cloneJobs: createDaemonCloneJobsModule({
          ...(options.cloneJobRegistry && {
            registry: options.cloneJobRegistry,
          }),
        }),
        panelLayout: createDaemonPanelLayoutModule({
          dataRoot: canonicalDataRoot,
          ...panelLayoutWorktreeAdmission,
        }),
        scriptActions: createDaemonScriptActionsModule({
          dataRoot: canonicalDataRoot,
          os,
          environment: options.environment,
          // CAN-9910: identity-bound saves, so a replaced app-data parent
          // directory can never redirect a script-actions store write.
          ...(panelLayoutConfinedWrite !== undefined && {
            confinedWriteAtomic: panelLayoutConfinedWrite,
          }),
          warn: (message): void =>
            DAEMON_PREFERENCE_LOG.warn(message, {
              consumer: 'script_actions',
              os,
            }),
        }),
        localRepositories: createDaemonLocalRepositoryModule({
          withGitSelectionSettlement,
          windowPreflightClientInstanceId: 'electron-main:workspace-preflight',
          threadPoolSize: options.environment['UV_THREADPOOL_SIZE'],
          dataRoot: options.dataRoot,
          git: inputs.git,
          canopyJson: desktopSharedCanopyJsonSource,
          gitTimeoutMs: GIT_PROBE_TIMEOUT_MS,
          hostAbsolute: (path) => isHostAbsolute(os, path),
          platform: os,
        }),
        memoryMaintenanceReads: createDaemonMemoryMaintenanceReadModule({
          dataRoot: options.dataRoot,
          replicas: memorySync.replicas,
          ...(workspaceReads && {
            workspaceKnown: workspaceListedBy(workspaceReads.loader),
            importSources: daemonMemoryImportSourceReads(workspaceReads),
          }),
        }),
        approvalRules: createDaemonApprovalRulesModule({
          dataRoot: canonicalDataRoot,
          canopyJson: desktopSharedCanopyJsonSource,
          repoRoot: gitReferenceRepoRoot(inputs.git, GIT_PROBE_TIMEOUT_MS),
          syncDirectory: (folder) => flushDirectory(folder, { os }),
          platform: os,
          revisions: chatTurns.revisions,
          ...(preferenceDocument && {
            preferencesWritePath:
              daemonPreferencesWritePath(preferenceDocument),
          }),
        }),
        // CAN-9905: the one writer of external memory imports, confirmed and
        // automatic; it reads the projects as the import source list does.
        ...(workspaceReads && {
          memoryImport: createDaemonMemoryImportModule({
            dataRoot: options.dataRoot,
            importSources: daemonMemoryImportSourceReads(workspaceReads),
            workspaceKnown: workspaceListedBy(workspaceReads.loader),
            rearm: (target) => memoryScheduler.request(target),
          }),
        }),
        configReads: bundledConfigReads.module,
        pipelineExecutionReads: createDaemonPipelineExecutionReadsModule({
          dataRoot: canonicalDataRoot,
          platform: os,
          resolveScope,
          canopyJson: desktopSharedCanopyJsonSource,
          ...(workspaceReads && { workspaceReads: workspaceReads.loader }),
          ...(options.readChatTitles && {
            readChatTitles: options.readChatTitles,
          }),
        }),
        memoryExplorer: createDaemonMemoryExplorerModuleForDaemon(
          options.dataRoot,
          workspaceReads?.loader,
          undefined,
          owner,
          memorySync.canWriteDeviceLocal,
          memorySync.replicas,
        ),
        memoryConsolidation: createDaemonMemoryConsolidationModule(
          options.dataRoot,
          workspaceReads?.loader,
          memoryRuns,
        ),
        memorySnapshotRestore: createDaemonMemorySnapshotRestoreModule(
          options.dataRoot,
          workspaceReads?.loader,
          undefined,
          owner && ownerBotGateGenerationCheck(owner),
          memorySync.canWriteDeviceLocal,
          memorySync.replicas,
        ),
        memoryTools: createDaemonMemoryModuleForDaemon(
          options.dataRoot,
          authorityId,
          workspaceReads?.loader,
          memorySync.canWriteDeviceLocal,
          memorySync.replicas,
        ),
        memorySync,
        memoryChatsLearn: createDaemonMemoryChatsLearnModuleForDaemon({
          dataRoot: options.dataRoot,
          ...(workspaceReads && { loader: workspaceReads.loader }),
          ...(owner && { owner }),
          canWriteDeviceLocal: memorySync.canWriteDeviceLocal,
          onCoordinator: (coordinator) => {
            memoryLearner = coordinator;
          },
        }),
        memoryConsolidationRun:
          createDaemonMemoryConsolidationRunModuleForDaemon(
            options.dataRoot,
            workspaceReads?.loader,
            owner,
            memoryRuns,
            owner && ownerBotGateGenerationCheck(owner),
          ),
        bots: bundledBotsBundle.core.module,
        botsMonitorsProposals: createDaemonBotsMonitorsProposalsModule({
          dataRoot: canonicalDataRoot,
          os,
          botsBundle: bundledBotsBundle,
          brand: bundledBotsBrand,
          ...(owner && { owner }),
          ...(options.botsTesting?.scheduleMonitorBatch && {
            scheduleMonitorBatch: options.botsTesting.scheduleMonitorBatch,
          }),
          ...(options.botsTesting?.taskResultReadDelaysMs && {
            taskResultReadDelaysMs: options.botsTesting.taskResultReadDelaysMs,
          }),
          ...(options.botsTesting?.taskResultBusyRetryMs !== undefined && {
            taskResultBusyRetryMs: options.botsTesting.taskResultBusyRetryMs,
          }),
        }),
        botsArchive: createDaemonBotsArchiveModule({
          botsBundle: bundledBotsBundle,
          ...(owner && { owner }),
          ...(bundledBotsShareWrites && {
            share: bundledBotsShareWrites.handlers,
          }),
        }),
        botsLegacyMigration: createDaemonBotsLegacyMigrationModule({
          dataRoot: canonicalDataRoot,
          os,
          botsBundle: bundledBotsBundle,
          ...(owner && { owner }),
        }),
        botsApprovals: createDaemonBotsApprovalsModule({
          dataRoot: canonicalDataRoot,
          botsBundle: bundledBotsBundle,
          brand: bundledBotsBrand,
          ...(owner && { owner }),
        }),
        botsShare: createDaemonBotsShareModule({
          botsBundle: bundledBotsBundle,
          ...(owner && { owner }),
        }),
        ...(bundledBotsShareWrites && {
          botsShareWrites: bundledBotsShareWrites.module,
        }),
        featureFlags: featureFlags.module,
        labsExperiments: labsExperiments.module,
        notifications: notifications.module,
        feedback: feedback.module,
        ...(preferenceDocument && {
          preferences: [
            preferenceDocument.module,
            ...preferenceDocument.events,
            ...(configUpdateModule ? [configUpdateModule] : []),
            ...(telemetrySharingModule ? [telemetrySharingModule] : []),
            ...(usageDataPolicyModule ? [usageDataPolicyModule] : []),
            ...(modelGatewayDeviceUseModule
              ? [modelGatewayDeviceUseModule]
              : []),
            ...(telemetrySyncModule ? [telemetrySyncModule] : []),
            ...(gitExecutableSelectModule ? [gitExecutableSelectModule] : []),
            ...(environmentConfigSaveModule
              ? [environmentConfigSaveModule]
              : []),
            ...(terminalSettingsModule ? [terminalSettingsModule] : []),
          ],
          claudeMods: createDaemonClaudeModsModule({
            dataRoot: canonicalDataRoot,
            preferences: preferenceDocument,
            botsBundle: bundledBotsBundle,
            ...(options.environment !== undefined
              ? { environment: options.environment }
              : {}),
            os,
            logWarn: (message) => {
              process.stderr.write(`${message}\n`);
            },
          }),
          daemonEpoch,
        }),
        ...(agentWorker && { agentWorker }),
        ...(agentTurns && { agentTurns }),
        ...(agentSessionEvents && { agentSessionEvents }),
        ...(helperHost && { agentHelpers: helperHost.module }),
        ...(claudeWorkerRunner && { claudeWorkerRunner }),
        ...(agentHost && {
          agentHost: {
            service: agentHost.service,
            modules: guardChatReadScope(agentHost.modules ?? [], authorityId),
          },
        }),
        // CAN-6995 S4: approval-pending broker served by the daemon.
        approvalPending: createDaemonApprovalPendingModule(),
      });
    }
    timing?.mark('graph_composed');
    undo.push(() => runtime.shutdown('startup failed'));
    checkStartup();
    await runtime.start(options.startupSignal);
    timing?.mark('services_started');
    checkStartup();
    const health = CORE_TRANSPORT_QUERY_DEFINITIONS[HEALTH].result.parse(
      await runtime.dispatcher.query(HEALTH, {}, { caller: hostCaller }),
    );
    const versions = health.runtime.protocolVersions;
    checkStartup();
    const publication = await publishCanopyDaemon({
      signal: options.startupSignal,
      admitPublication: () => {
        checkStartup();
        publicationAdmitted = true;
        return publicationLifetime.signal;
      },
      dataRoot: options.dataRoot,
      runtimeMode: options.runtimeMode,
      platform,
      claims,
      ...(held
        ? { heldClaim: held }
        : options.claimHandle && { claimHandle: options.claimHandle }),
      pid: process.pid,
      startIdentity,
      buildVersion: options.buildVersion,
      protocolRange: { min: Math.min(...versions), max: Math.max(...versions) },
    });
    timing?.mark('published');

    // publication.close() needs the startup claim and stays retryable when it is held.
    const closePublication = async (): Promise<void> => {
      endpoint.withdrawn = true;
      for (let attempt = 1; ; attempt += 1) {
        try {
          await publication.close();
          return;
        } catch (error) {
          if (attempt === CLOSE_ATTEMPTS) throw error;
          await delay(CLOSE_BACKOFF_MS * attempt);
        }
      }
    };
    // The endpoint keeps protecting the root while a W5 worker or a
    // preferences write may run. Undo runs the runtime's shutdown first, and
    // `quiesce` is shared with its stop hook, so a rollback waits too.
    const settleMs =
      options.preferences?.stopSettleMs ?? PREFERENCE_STOP_SETTLE_MS;
    const preferencesSettled = async (): Promise<boolean> =>
      !preferenceDocument ||
      (await settlesWithin(preferenceDocument.quiesce(), settleMs));
    // The file_annotations flip writes the root too, so the endpoint stays
    // until it has settled as well.
    let annotationActivation: Promise<void> | undefined;
    let annotationRetriesStopped = false;
    let annotationRetryTimer: ReturnType<typeof setTimeout> | undefined;
    // Every retry trigger (lease change, refused write, interval timer, an
    // attempt's queued rerun) asks this flag first.
    const stopAnnotationRetries = (): void => {
      annotationRetriesStopped = true;
      clearTimeout(annotationRetryTimer);
    };
    haltAnnotationRetries = stopAnnotationRetries;
    // Stops retries first, so no attempt starts after the one it waits for.
    const annotationsSettled = async (): Promise<boolean> => {
      stopAnnotationRetries();
      return (
        !annotationActivation ||
        (await settlesWithin(annotationActivation, settleMs))
      );
    };
    const invocableInventorySettled = async (): Promise<boolean> =>
      settlesWithin(invocableInventory.drain(), settleMs);
    // CAN-9905: Labs refuses new writes at once; admitted ones keep the endpoint.
    const labsSettled = (): Promise<boolean> =>
      settlesWithin(labsExperiments.settle(), settleMs);
    // CAN-9905: Telemetry sync aborts in-flight uploads and finishes pending disk writes before the endpoint goes.
    const telemetrySyncSettled = (): Promise<boolean> =>
      telemetrySyncSettle
        ? settlesWithin(telemetrySyncSettle(), settleMs)
        : Promise.resolve(true);
    // Past a bound the endpoint stays: a failed start exits like a crash.
    undo.push(async () => {
      if (
        !(await w5Exited(w5)) ||
        !(await preferencesSettled()) ||
        !(await annotationsSettled()) ||
        !(await invocableInventorySettled()) ||
        !(await labsSettled()) ||
        !(await telemetrySyncSettled())
      )
        return;
      await closePublication();
    });
    // CAN-9905: Labs' writes and account work, only in the daemon that published.
    labsExperiments.start();
    // CAN-9905: Telemetry sync's writes and queue hydration, only in the daemon that published.
    telemetrySyncStart?.();
    // CAN-8592: the activation, migrations and stamp write the preferences
    // family, so only the daemon that published runs them; one that lost the
    // endpoint threw above. Past the bound it finishes in the background and
    // the write latch refuses saves meanwhile. Never rejects; the runtime's
    // stop waits for it, and the endpoint stays until it has settled.
    if (preferenceDocument)
      await withinReadiness(
        preferenceDocument.load(),
        options.startupSignal,
        PREFERENCE_ACTIVATION_READINESS_MS,
      );
    timing?.mark('preferences_ready');
    // CAN-4735 7b-2: as the preferences activation (CAN-8592), only the
    // daemon that published flips file_annotations; one that lost the
    // endpoint threw above. Writes are refused until it opens them, and past
    // the readiness bound it finishes in the background. Never rejects.
    // A deferred flip retries as preferences' does (CAN-8139): on a new or
    // ended connection and a refused write, one attempt at a time, at most
    // once per interval; a trigger held back runs once later.
    if (annotationWriter) {
      const retryMs =
        options.annotations?.activationRetryMs ?? ANNOTATION_FLIP_RETRY_MS;
      let deferred = false;
      let attempting = false;
      let triggeredDuringAttempt = false;
      let lastAttemptAt = Number.NEGATIVE_INFINITY;
      const flipAnnotations = (): Promise<void> => {
        attempting = true;
        deferred = false;
        lastAttemptAt = performance.now();
        annotationActivation = activateFileAnnotationsOwnerFlip({
          dataRoot: canonicalDataRoot,
          ownership: annotationOwnership,
          // A peer whose presence says it writes annotations through the
          // daemon is no pre-flip writer; every other live peer but a daemon
          // defers the flip.
          preFlipWriters: async () =>
            options.annotations?.peers
              ? options.annotations.peers()
              : (
                  await listW5RootPresencePeerRecords({
                    dataRoot: canonicalDataRoot,
                    inspect: (pid) =>
                      platform.supervision.inspectProcess({ pid }),
                  })
                )
                  .filter(
                    ({ hostKind, daemonAnnotationsOwner }) =>
                      hostKind !== 'daemon' && !daemonAnnotationsOwner,
                  )
                  .map(({ hostKind }) => hostKind),
          syncDirectory: (folder) => flushDirectory(folder, { os }),
          flushRequiresWriteHandle: os === 'win32',
          log: DAEMON_PREFERENCE_LOG,
        })
          .then(
            (outcome) => {
              annotationWritesOpen = opensFileAnnotationWrites(outcome);
              deferred = outcome.kind === 'deferred';
            },
            (error: unknown) => {
              DAEMON_PREFERENCE_LOG.error(
                'The file annotations owner flip failed; writes stay closed and the next launch retries.',
                error,
              );
            },
          )
          .finally(() => {
            attempting = false;
            if (!triggeredDuringAttempt) return;
            triggeredDuringAttempt = false;
            retryAnnotationFlip();
          });
        return annotationActivation;
      };
      retryAnnotationFlip = (): void => {
        if (annotationRetriesStopped) return;
        if (attempting) {
          triggeredDuringAttempt = true;
          return;
        }
        if (!deferred) return;
        const wait = lastAttemptAt + retryMs - performance.now();
        if (wait > 0) {
          annotationRetryTimer ??= setTimeout(() => {
            annotationRetryTimer = undefined;
            retryAnnotationFlip();
          }, wait);
          annotationRetryTimer.unref?.();
          return;
        }
        clearTimeout(annotationRetryTimer);
        annotationRetryTimer = undefined;
        DAEMON_PREFERENCE_LOG.info(
          'The file annotations owner flip is retried.',
          {},
        );
        void flipAnnotations();
      };
      await withinReadiness(
        flipAnnotations(),
        options.startupSignal,
        options.annotations?.readinessMs ?? PREFERENCE_ACTIVATION_READINESS_MS,
      );
    }
    timing?.mark('annotations_ready');
    checkStartup();
    let requestStop: (reason: string) => void = () => undefined;
    const idle = new Promise<string>((resolve) => {
      requestStop = resolve;
    });
    // CAN-6986: a same-user desktop may take over only from a dead owner, and
    // only where the host reads the claimant itself: the kernel's socket peer
    // credentials on POSIX, the pipe client's token on Windows (PR5).
    const peerAddon = options.ownerProcess
      ? loadDaemonSocketPeer(
          os,
          options.socketPeerAddon ?? daemonSocketPeerAddon(os),
          // Windows: the staged pipe module is the one already serving.
          (file) =>
            pipeSecurity && file === options.pipeSecurityModule
              ? pipeSecurity
              : loadWindowsPipeSecurity(file),
        )
      : undefined;
    timing?.mark('socket_peer_loaded');
    const socketPeer =
      peerAddon && 'read' in peerAddon ? peerAddon.read : undefined;
    const pipePeer =
      os === 'win32' && peerAddon && 'stream' in peerAddon
        ? peerAddon.stream
        : undefined;
    // Logged once, with fixed text and the loader's reason, path redacted.
    if (peerAddon && 'unavailable' in peerAddon)
      process.stderr.write(
        `${JSON.stringify({
          level: 'warn',
          message:
            'Owner handover unavailable: the socket peer addon did not load.',
          reason: peerAddon.unavailable,
        })}\n`,
      );
    const daemonUid = process.getuid?.();
    // POSIX authorizes by uid; Windows by the pipe client's token alone
    // (canopyWindowsPipeClaimAuthorized), never by its pid.
    const claimant =
      socketPeer && daemonUid !== undefined
        ? { uid: daemonUid }
        : pipePeer
          ? { windowsPipe: true as const }
          : undefined;
    const ownerHandover =
      claimant && options.ownerSecret && options.ownerProcess
        ? createCanopyOwnerHandover({
            secret: options.ownerSecret,
            dataRootHash: publication.auth.dataRootHash,
            owner: options.ownerProcess,
            ...claimant,
            inspectProcess: async (pid) => {
              const observed = await platform.supervision.inspectProcess({
                pid,
              });
              return observed.state === 'unverifiable'
                ? { state: 'unknown' }
                : observed;
            },
            // CAN-10553, on every OS: the owner lives while one of its
            // owner-proved control connections is open (the plane reports
            // them), plus this grace; its pid only ever proves death.
            leaseGraceMs: CANOPY_OWNER_LEASE_GRACE_MS,
          })
        : undefined;
    undo.push(() => Promise.resolve(ownerHandover?.dispose()));
    const daemonOwnerProof = composeDaemonOwnerProof({
      secret: options.ownerSecret,
      dataRootHash: publication.auth.dataRootHash,
      handover: ownerHandover,
    });
    undo.push(() => Promise.resolve(daemonOwnerProof.dispose()));
    const ownerProof = daemonOwnerProof.verifier;
    // CAN-5865 L10 (F-A): composed before any other swap listener, so the
    // first swap closes it before the logging line or an owner connection's
    // close runs. The workflow data keys compose it on every OS (CAN-10549),
    // never the device key's B3 copy-slot family; a start without a spawn
    // secret (the CLI) gets a closed epoch.
    const composedEpoch =
      windowsDeviceKeySeed || workflowVaultKeysSeed
        ? await createSpawnOwnerEpoch({
            secret: options.ownerSecret,
            dataRootHash: publication.auth.dataRootHash,
            verifier: ownerProof,
            ...(ownerHandover && {
              onSwap: (
                listener: (ownerGeneration: number) => void,
              ): (() => void) => ownerHandover.onSwap(listener),
            }),
            families: [
              ...(workflowVaultKeysSeed
                ? [WORKFLOW_VAULT_KEYS_FAMILY_ROW.family]
                : []),
              ...(windowsDeviceKeySeed
                ? [REMOTE_CONTROL_DEVICE_KEY_MIRROR_FAMILY_ROW.family]
                : []),
            ],
          })
        : undefined;
    spawnOwnerEpoch = composedEpoch;
    undo.push(() => Promise.resolve(composedEpoch?.dispose()));
    // One fixed-text line per accepted takeover; never the secret or a pid.
    ownerHandover?.onSwap((ownerGeneration) =>
      process.stderr.write(
        `${JSON.stringify({ level: 'info', message: 'Owner handover accepted.', ownerGeneration })}\n`,
      ),
    );
    // CAN-6997: `connectionCaller` gives the trusted grant only to the
    // launching desktop's proven peer; others keep `core.integration.read`.
    // Owner proof and a caller-declared interface kind do not define trust.
    const cloudAccountGrants: CanopyCallerDescriptor['grants'] =
      cloudAccountModule
        ? ['core.integration.read', CLOUD_ACCOUNT_TRUSTED_CONNECTION_GRANT]
        : [];
    assertWorktreeWritesAllowListed(runtime.operations);
    const controlPlane = serveCanopyDaemonControlPlane({
      binding: publication,
      dispatcher: runtime.dispatcher,
      operations: runtime.operations,
      // Owner > window > peer > ordinary. A window is its peer or ordinary
      // caller narrowed, never widened (CAN-8039).
      callerFor: (identity) => {
        if (identity.owner)
          return ownerConnectionCaller(
            identity,
            authorityId,
            [
              ...(pipelines ? WORKER_PIPELINE_OWNER_GRANTS : []),
              // CAN-9909 B1: the owner settles the agent worker's host requests.
              ...(helperHost ? [WORKER_AGENT_GRANTS.host] : []),
              // CAN-9909 B4: the owner stages, runs, polls, inspects, and cancels daemon Claude workers.
              ...(claudeWorkerRunner
                ? DAEMON_CLAUDE_WORKER_RUNNER_OWNER_GRANTS
                : []),
              // The control plane makes owner and peer mutually exclusive.
              ...(agentSessionEvents && identity.window === null
                ? ([SESSION_EVENTS_OWNER] as const)
                : []),
              // CAN-9911: worker catalog materialization, owner only.
              ...(catalogMaterialization && identity.window === null
                ? WORKER_CATALOG_OWNER_GRANTS
                : []),
            ],
            preferenceDocument ? DAEMON_PREFERENCE_OWNER_GRANTS : [],
          );
        const caller = connectionCaller(
          identity,
          authorityId,
          w5Grants(w5),
          terminals
            ? WORKER_TERMINAL_CALLER_GRANTS
            : terminalProfiles
              ? WORKER_TERMINAL_PROFILE_CALLER_GRANTS
              : [],
          codeGraph ? WORKER_CODE_GRAPH_CALLER_GRANTS : [],
          scripts ? WORKER_SCRIPT_CALLER_GRANTS : [],
          pipelines ? WORKER_PIPELINE_CALLER_GRANTS : [],
          execution ? DAEMON_EXECUTION_CALLER_GRANTS : [],
          operations ? CORE_OPERATION_CALLER_GRANTS : [],
          pipelineDefinitions ? CORE_PIPELINE_DEFINITION_CALLER_GRANTS : [],
          cloudAccountGrants,
          preferenceDocument ? DAEMON_PREFERENCE_CALLER_GRANTS : [],
          w5?.events ? DAEMON_HOOK_PAUSE_CALLER_GRANTS : [],
          // The peer-only W5 markers: hook settings (CAN-4413), the
          // conversion to single-repo and repository rules (CAN-9912).
          w5?.events
            ? [
                ...DAEMON_HOOK_SETTINGS_CALLER_GRANTS,
                ...DAEMON_TYPE_CONVERT_CALLER_GRANTS,
                ...(workspaceRepoRules
                  ? DAEMON_WORKSPACE_REPO_RULES_PEER_GRANTS
                  : []),
              ]
            : [],
          annotationWrites ? CORE_ANNOTATION_WRITE_CALLER_GRANTS : [],
          agentHost?.modules?.length ? [DAEMON_CHAT_READ_GRANT] : [],
          chatHostSelected ? DAEMON_CHAT_TURN_FRAME_CALLER_GRANTS : [],
          w5?.events ? DAEMON_RETENTION_CALLER_GRANTS : [],
          options.splitWorker
            ? []
            : CORE_WORKSPACE_INSTRUCTIONS_WRITE_CALLER_GRANTS,
          [
            ...(cloudAccount && options.cloudAccount?.cloud
              ? [SHARED_BLUEPRINT_READ_GRANT]
              : []),
            ...(pluginShared
              ? [
                  CORE_CATALOG_PLUGIN_SHARED_READ_GRANT.read,
                  CORE_CATALOG_PLUGIN_SHARED_WRITE_GRANT.write,
                ]
              : []),
            ...(skillShared
              ? [
                  CORE_CATALOG_SKILL_SHARED_READ_GRANT,
                  CORE_CATALOG_SKILL_SHARED_WRITE_GRANT,
                ]
              : []),
            // CAN-10301: the comment writes name a local chat, as main's do;
            // A2 adds the list and the events stream, on the read grant.
            ...(publicationComments ? [PUBLICATION_GRANTS.write] : []),
            ...(publicationCommentWatch ? [PUBLICATION_GRANTS.read] : []),
            ...(orgProjectCatalog
              ? [
                  CORE_ORG_PROJECT_CATALOG_GRANTS.read,
                  CORE_ORG_PROJECT_CATALOG_GRANTS.write,
                ]
              : []),
            ...(orgProjectLinks
              ? [
                  CORE_ORG_PROJECT_LINKS_GRANTS.read,
                  CORE_ORG_PROJECT_LINKS_GRANTS.write,
                  CORE_ORG_PROJECT_FOLDER_INSPECTION_GRANTS.read,
                ]
              : []),
            CORE_SLACK_INTEREST_BLOCK_LIST_GRANTS.read,
            CORE_SLACK_INTEREST_BLOCK_LIST_GRANTS.write,
            CORE_APP_ADVISOR_WORKSPACE_GRANTS.instructionsRead,
            CORE_APP_ADVISOR_WORKSPACE_GRANTS.instructionsWrite,
            CORE_APP_ADVISOR_WORKSPACE_GRANTS.settingsRead,
            CORE_APP_ADVISOR_WORKSPACE_GRANTS.settingsWrite,
            ...(share ? [CORE_SHARE_GRANTS.read] : []),
            // CAN-9908 / CAN-9199 L2 T1: the transfer list's and delete's chat
            // grants, peer only.
            ...(chatTransfer
              ? (['core.chat.read', 'core.chat.write'] as const)
              : []),
            ...(pipelineShared
              ? [
                  CORE_PIPELINE_SHARED_READ_GRANT.read,
                  CORE_PIPELINE_SHARED_WRITE_GRANT.write,
                ]
              : []),
            ...(automationShared
              ? [
                  CORE_AUTOMATION_SHARED_READ_GRANT.read,
                  CORE_AUTOMATION_SHARED_WRITE_GRANT.write,
                ]
              : []),
            CORE_SLACK_INTEREST_TERMS_GRANTS.read,
            CORE_SLACK_INTEREST_TERMS_GRANTS.write,
          ],
          w5?.events ? DAEMON_PLUGIN_DEFAULTS_CALLER_GRANTS : [],
          // CAN-9199 B1: the module's index writes need core.search.index.
          agentHost?.modules?.some((module) =>
            Object.prototype.hasOwnProperty.call(
              module.definitions.queries,
              'core.search.query',
            ),
          )
            ? [CORE_SEARCH_GRANTS.read, CORE_SEARCH_GRANTS.index]
            : [],
          [
            ...(agentHost?.modules?.some(
              ({ name }) => name === DAEMON_CHAT_LIFECYCLE_MODULE,
            )
              ? DAEMON_CHAT_LIFECYCLE_PEER_GRANTS
              : []),
            ...(agentHost?.modules?.some(
              ({ name }) => name === DAEMON_CHAT_SCOPE_MODULE,
            )
              ? DAEMON_CHAT_SCOPE_PEER_GRANTS
              : []),
          ],
          w5?.events ? DAEMON_REPOSITORY_ADD_CALLER_GRANTS : [],
          // CAN-9912 B-1: with the five sidebar group writes of a code project.
          w5?.events
            ? [
                ...DAEMON_COWORK_SETTINGS_CALLER_GRANTS,
                ...DAEMON_SIDEBAR_GROUP_CALLER_GRANTS,
                // CAN-9912 L6 W5: the Work Entry reorder.
                ...DAEMON_WORK_ENTRY_CALLER_GRANTS,
              ]
            : [],
          w5?.events
            ? CORE_HOOK_CONFIG_CALLER_GRANTS
            : [CORE_HOOK_CONFIG_GRANTS.read],
          configUpdateModule ? DAEMON_CONFIG_UPDATE_CALLER_GRANTS : [],
          agentHost?.modules?.some((module) =>
            Object.prototype.hasOwnProperty.call(
              module.definitions.streams,
              DAEMON_CHAT_EVENTS,
            ),
          )
            ? DAEMON_CHAT_EVENTS_PEER_GRANTS
            : [],
          catalogCache ? WORKER_CATALOG_CACHE_CALLER_GRANTS : [],
          terminalSettingsModule ? DAEMON_TERMINAL_SETTINGS_CALLER_GRANTS : [],
          collectionShared
            ? [
                CORE_CATALOG_COLLECTION_SHARED_READ_GRANT,
                CORE_CATALOG_COLLECTION_SHARED_WRITE_GRANT,
              ]
            : [],
          preferenceDocument ? CORE_CATALOG_CLAUDE_MODS_CALLER_GRANTS : [],
          [
            ...(telemetrySharingModule
              ? DAEMON_TELEMETRY_SHARING_CALLER_GRANTS
              : []),
            ...(telemetrySyncModule ? DAEMON_TELEMETRY_SYNC_CALLER_GRANTS : []),
          ],
          {
            read: DAEMON_FEATURE_FLAG_READ_GRANTS,
            desktop: DAEMON_FEATURE_FLAG_CALLER_GRANTS,
          },
          // CAN-9910: the execution read (CF-0r) for the launching desktop's
          // proven peer only (connectionCaller never gives it to windows), and
          // each call still needs that connection's live lease (CAN-10311).
          executionReadModule ? [VAULT_EXECUTION_READ_GRANT] : [],
          familySeedModule ? [VAULT_SEED_GRANT] : [],
        );
        return identity.window
          ? windowConnectionCaller(caller, identity.window)
          : caller;
      },
      operationsFor: (identity) =>
        identity.window ? WINDOW_OPERATIONS : undefined,
      windowTickets: windowAdmission.tickets,
      dispatchTagPrincipalFor: daemonDispatchTagPrincipal,
      ...(ownerProof && { ownerProof }),
      ...(ownerHandover && {
        ownerProof: ownerHandover.verifier,
        ownerHandover,
        ...(socketPeer && { socketPeer }),
        ...(pipePeer && { pipePeer }),
      }),
      ...(composedEpoch && {
        serverProof: (connectionId: string, challenge: string): string | null =>
          composedEpoch.serverProof(connectionId, challenge),
      }),
      // Generation and read reports reach only clients that decode them
      // (CAN-5627, CAN-5691).
      fitReply: composeCanopyControlReplyFits(
        codeGraphGenerationReportFit,
        codeGraphReadReportFit,
      ),
      // Failure references on every refusal, for clients that decode them
      // (CAN-8606).
      errorReferences: true,
      // The bundled worker sees one fixed trusted caller, so the interface
      // lease is enforced here, at the outer boundary, for every worker read.
      // The W5 record port (W6g), the metadata commands, the workspace and
      // worktree reads (CAN-8350) and, where served, the operation records
      // and the workflow definitions (CAN-5092) are bound to a lease too.
      leaseBoundOperations: runtime.operations
        .filter(isDaemonLeaseBoundOperation)
        .map(({ name }) => name),
      // W5 receipts name the principal (DM-5 #4). Entry outcome replay still
      // needs CAN-4733 before E2; q-22(d) requires the same-key directive now.
      sameKeyFencedOperations: runtime.operations
        .filter(({ name }) => isDaemonSameKeyFencedOperation(name))
        .map(({ name }) => name),
      buildVersion: options.buildVersion,
      idleGrace: { graceMs: options.idleGraceMs },
      onIdle: () => requestStop('idle'),
      onAcceptFailed: () => requestStop('accept loop failed'),
    });
    // CAN-9910: `holder` ends an expired lease on access, aborting its calls.
    slackInterestLeaseHolder = (leaseId): unknown =>
      controlPlane.leases.holder(leaseId);
    timing?.mark('serving');
    pipelineObligations.current = controlPlane.obligations;
    let migration: CanopyControlStreamSession | undefined;
    undo.push(() => controlPlane.close());
    // An ended owner lease keeps its fences until a live owner publishes;
    // only the lease that published a set ends it.
    const offFenceOwners = controlPlane.leases.onEnd((lease) => {
      mutationFence.ownerLeaseEnded(lease.leaseId);
      // CAN-9912: a pin on an ended lease keeps its exclusion until it
      // expires, but can no longer be renewed or released.
      repoShadowHosts?.repoShadow.manager?.transportLeaseEnded(lease.leaseId);
      // CAN-9911: an MCP proxy host responder bound under it detaches.
      mcpProxyPort.channel.leaseEnded(lease.leaseId);
      // CAN-8039: a lease's tickets and the windows it issued end with it.
      windowAdmission.leaseEnded(lease.leaseId);
      // CAN-9199 S27a: so do the unclaimed chat scope fences begun under it.
      agentHost?.clientLeaseEnded?.(lease.leaseId);
      // CAN-9911: a skillHost responder bound under an ended lease detaches.
      skillWrites?.channel.leaseEnded(lease.leaseId);
    });
    undo.push(() => Promise.resolve(offFenceOwners()));
    // CAN-8139: a deferred preferences owner flip retries on a new connection.
    const preferenceRetry = preferenceDocument;
    const offPreferenceRetry = preferenceRetry
      ? controlPlane.leases.onChange(() => preferenceRetry.retryActivation())
      : undefined;
    undo.push(() => Promise.resolve(offPreferenceRetry?.()));
    // CAN-4735: so does a deferred file_annotations owner flip.
    const offAnnotationRetry = annotationWriter
      ? controlPlane.leases.onChange(() => retryAnnotationFlip())
      : undefined;
    undo.push(() => Promise.resolve(offAnnotationRetry?.()));
    if (options.migration) {
      migration = await options.migration({
        obligations: controlPlane.obligations,
        migrationSlot: (family) => ownedVault.migrationSlot(family),
        identity,
      });
      undo.push(() => migration?.close() ?? Promise.resolve());
    }
    let stopping: Promise<ShutdownReport> | undefined;
    const stop = async (reason: string): Promise<ShutdownReport> => {
      githubPrPoller.stop();
      // CAN-9911: pending MCP proxy host requests fail fast.
      mcpProxyPort.channel.close();
      userEnvironment.dispose?.();
      // Before any await: no seed opens and no server proof goes out once
      // the daemon stops.
      spawnOwnerEpoch?.dispose();
      // Before any await: no annotation flip starts while the daemon stops.
      stopAnnotationRetries();
      // CAN-9911: close skillHost callback channel so pending requests fail fast.
      skillWrites?.channel.close();
      // CAN-9910: stop summary schedule timers and drain active callbacks while
      // the owner stream and operation ledger are still open.
      await closeSummaryWrites?.().catch(() => undefined);
      native?.closeAdmission();
      // Start plan-share disposal synchronously right after admission closes so
      // timers clear and in-flight Cloud calls abort before runtime shutdown;
      // await its tracked writes once the runtime finishes draining RPCs.
      const planShareDisposed = disposePlanShare?.();
      await migration?.close();
      const report = await runtime.shutdown(reason);
      await planShareDisposed;
      await disposePlanShare?.();
      // CAN-9905: the cost index's timers stop with the runtime.
      costIndex.dispose();
      // CAN-9905 LG-2a: the Agent Ledger store's lock goes with the runtime.
      // CAN-9905 LG-3b1/LG-3b2: sync stops and queued lifecycle work
      // settles first.
      await ledgerLifecycle.close();
      ledgerService.close();
      await ledgerHost.close();
      // CAN-9909 B1: queued helpers are refused and the private helper
      // worker closes once the runtime stops serving.
      await helperHost?.close();
      for (const unregister of unregisterHeapHooks) unregister();
      pullRequestReads?.shutdown();
      githubRepositories?.shutdown();
      await stopMarketplaceLauncher?.().catch(() => undefined);
      await controlPlane.close();
      // Phase 7 stopped W5; until its worker exits the endpoint stays.
      if (!(await w5Exited(w5)))
        throw new Error('The W5 commit log worker has not exited.');
      // Phase 7's deadline can end its wait for the preferences activation;
      // this one waits on, bounded, before the endpoint goes.
      if (!(await preferencesSettled()))
        throw new Error('The preferences activation has not settled.');
      if (!(await annotationsSettled()))
        throw new Error('The file annotations owner flip has not settled.');
      if (!(await invocableInventorySettled()))
        throw new Error('The invocable inventory writer has not settled.');
      if (!(await labsSettled()))
        throw new Error('The Labs experiments writer has not settled.');
      if (!(await telemetrySyncSettled()))
        throw new Error('The telemetry sync writer has not settled.');
      // CAN-9909 B4-0: the agent host's stop phase closes the brokers; this
      // also covers a host that never started. A record write still pending
      // keeps the endpoint, as the writers above do. A rejected close has
      // still settled every actor's teardown (`settleAll`), so it counts.
      if (
        !(await settlesWithin(
          delegationBrokers.close().catch(() => undefined),
          settleMs,
        ))
      )
        throw new Error('The delegation brokers have not closed.');
      await closePublication();
      uninstallRowSource();
      uninstallDetectedPlans();
      uninstallChatPorts?.();
      uninstallDelegationPorts?.();
      rootPresence?.close();
      return report;
    };
    const running: RunningCanopyDaemon = {
      descriptor: publication.descriptor,
      runtime,
      idle,
      stop: (reason) =>
        (stopping ??= stop(reason).catch((error: unknown) => {
          stopping = undefined;
          throw error;
        })),
      seal,
      gitSelections: () => directory?.gitSelections() ?? NO_GIT_SELECTIONS,
      delegationBrokers,
      ...(worker && { worker }),
    };
    stopAfterStartup = (): Promise<ShutdownReport> =>
      running.stop('startup stop after publication admission');
    checkStartup();
    startupComplete = true;
    timing?.mark('ready');
    startupQuiet();
    // Custody reads and the first refresh are not readiness dependencies. The
    // account authority still fences every use; start() checks disposal too.
    const account = cloudAccountModule ? cloudAccount : undefined;
    if (account)
      setImmediate(() => {
        void account.start().catch(() => false);
      });
    return running;
  } catch (error) {
    haltAnnotationRetries();
    endpoint.withdrawn = true;
    startupFailed = true;
    startupQuiet();
    const confirmed = await seal();
    // The outer stop race is bounded; its late continuation still owns undo.
    if (options.startupSignal?.aborted) await rollbackStartup();
    options.recordStartupSeal?.(confirmed);
    if (confirmed || !w5) rootPresence?.close();
    else if (rootPresence) uncertainRootPresence.add(rootPresence);
    throw error;
  }
}
