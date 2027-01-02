import { claudePlaceEnvironment } from '@canopy/core-platform/claude-place';
import { createAttachmentImportAdmission } from './attachment-import-admission';
import { createDaemonChatHistoryRecordsModule } from './chat-host-history-records';
import { createDaemonChatHistoryWritesModule } from './chat-host-history-writes';
import { createDaemonChatBundleModule } from './chat-host-bundle';
import {
  createDaemonChatStandaloneModule,
  daemonChatStandaloneUnavailable,
} from './chat-host-standalone';
import {
  createDaemonChatHistoryArchiveModule,
  createDaemonChatHistoryArchiveStorage,
} from './chat-host-history-archive';
import { loadDaemonClaudeModels } from './chat-repository-port';
import { prepareSplitInputs } from '@canopy/core-runtime/node/github/split-workflow';
import {
  CANOPY_DAEMON_LEASED_PRINCIPAL_ID,
  CODEX_SPEED_HOST_GRANT,
  CatalogPluginCodexCompatResultSchema,
  type BotTurnToolDefinition,
  type WorkerAgentAppToolResult,
  type WorkerAgentShowFilesResult,
  type CoreProviderAuthStatus,
  type WorkerAgentTurnCapabilities,
  type WorkerVisualPageResult,
  type WorkerAgentTurnScope,
  type WorkerAgentTurnMcpServer,
} from '@canopy/protocol/canopy-core';
import { CLIENT_FEATURE_FLAGS } from '@canopy/protocol/feature-flags';
import { hasIssueTrackerChoice } from '@canopy/protocol/issue-trackers';
import { createGitHubCredentialLeasePort } from '@canopy/core-runtime/node/git/github-credential-lease';
import type { DelegationTranscriptPort } from '@canopy/core-runtime/node/chat/delegation/transcript-port';
import type { ChatStateV2Repository } from '@canopy/core-runtime/node/chat/state/services/chat-state-v2-repository';
import { assertDerivedChatStorageConfined } from './chat-host-reads';
import { withChatStorageRefusals } from './chat-storage-refusals';
import type { LedgerHostChatTab } from '@canopy/core-runtime/node/ledger/host-ports';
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
import { COPILOT_SEALED_IMPORT_SWITCH } from '@canopy/core-platform/copilot-sealed-import-switch';
import {
  COPILOT_ACCOUNT_FAMILY_ROW,
  COPILOT_LEGACY_CREDENTIAL_FILE,
  COPILOT_SEALED_IMPORT_FAMILY,
  createCopilotLegacyGenerationReader,
  createCopilotSealedImport,
  createCopilotSealedImportModule,
  createCopilotSelectionReceipt,
  type CopilotGrantHead,
  type CopilotPilotState,
  type CopilotSealedImport,
  type CopilotSealedImportEvent,
  type CopilotSealedImportModule,
  type MigrationDeletionResult,
  createLegacyPatGenerationReader,
  createLegacyCredentialDeletion,
  legacySecretNeedsApp,
  legacySecretState,
  readLegacySecretReport,
  type LegacySecretSource,
  type LegacySecretState,
  createOwnedLinearCredentialModule,
  createOwnedLinearCredentialSaver,
  createIntegrationCredentialFamiliesModule,
  createDaemonExecutionSecretReader,
  createMcpServerSecretsVault,
  MCP_OAUTH_TOKENS_FAMILY_ROW,
  createVaultExecutionReadModule,
  createVaultFamilyAuthority,
  createVaultFamilySeedModule,
  daemonVaultFamilyRow,
  MCP_SERVER_SECRETS_FAMILY_ROW,
  type McpServerSecretsStore,
  ACCOUNT_PROXY_KEYS_FAMILY_ROW,
  ACCOUNT_PROXY_KEYS_FILE,
  createAccountProxyKeysVault,
  type AccountProxyKeysReader,
  createUserEnvironmentVault,
  createModelGatewayCustody,
  createModelGatewayCustodyFamily,
  type ModelGatewayCustodyFamily,
  createModelGatewayLegacyCleanup,
  legacyLocalModelGatewayFileReadInFull,
  legacyModelGatewayFileReadInFull,
  readImportedLegacyDeviceConfigOnlyMode,
  type ModelGatewayLegacyCleanup,
  LOCAL_MODEL_GATEWAY_FAMILY_ROW,
  MODEL_GATEWAY_FAMILY_ROW,
  createRemoteControlDeviceKeyMirrorFamily,
  daemonVaultFamilyRowForKind,
  GITHUB_PAT_FAMILY_ROW,
  JIRA_CONNECTIONS_FAMILY_ROW,
  LINEAR_TOKEN_FAMILY_ROW,
  type DaemonVaultFamilyRow,
  observeRemoteControlDeviceKeySource,
  REMOTE_CONTROL_DEVICE_KEY_FILE,
  REMOTE_CONTROL_DEVICE_KEY_MIRROR_FAMILY_ROW,
  REMOTE_CONTROL_HOST_KEY_FAMILY_ROW,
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
  accountModelGatewayBaseUrls,
  modelGatewayOwnerFields,
} from '@canopy/core-runtime/node/vault';
import {
  createSavedSecretValues,
  type OldSecretFile,
} from '@canopy/core-runtime/node/vault/saved-secret-values';
import {
  CodexGatewayProxyService,
  createDaemonGatewayModelBroker,
  createDaemonGatewayRouteAuthority,
  readDaemonModelGatewayIndex,
} from '@canopy/core-runtime/node/model-broker';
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
import { createHash, randomUUID } from 'node:crypto';
import { stat } from 'node:fs/promises';
import { homedir, hostname } from 'node:os';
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
  type RuntimeStreamGuard,
  type ShutdownReport,
  type WorkerBindingDefinitions,
} from '@canopy/core-runtime';
import {
  fileWriteLockDirectory,
  CANOPY_OWNER_LEASE_GRACE_MS,
  createCanopyObligationRegistry,
  createCanopyOwnerHandover,
  type CanopyOwnerProcess,
  createFilesystemScopeResolver,
  prepareCanopyDaemonRuntimeDirectory,
  type CanopyDaemonHeldClaim,
  assertCanopyDaemonEndpointFree,
  publishCanopyDaemon,
  readNativeRootIdentity,
  readRecordedWorktreeIds,
  serveCanopyDaemonControlPlane,
  type CanopyControlConnectionIdentity,
  type CanopyControlStreamSession,
  type CanopyLeaseRegistry,
  type CanopyObligationRegistry,
  type PipelineProjectOwners,
  worktreeDataFenceKey,
  worktreeFenceKey,
} from '@canopy/core-runtime/node';
import type { HeapGuard } from '@canopy/core-runtime/node/heap-guard';
import { shutdownSqliteStoreHosts } from '@canopy/core-runtime/node/sqlite-store/shutdown';
import { createCoreSlackInterestBlockListModule } from '@canopy/core-runtime/node/slack-interest/block-list';
import { createAdvisorArchiveExpiry } from './app-advisor-archive-expiry';
import {
  createCoreAppAdvisorWorkspaceRuntime,
  type AppAdvisorFileIndexInputs,
  type AdvisorViewInputs,
  advisorViewUnavailable,
  readAdvisorAgents,
} from '@canopy/core-runtime/node/app-advisor';
import {
  APP_ADVISOR_PROJECT_ID,
  isBotProjectId,
} from '@canopy/protocol/chat-targets';
import type { WorkEntryAutoDeleteStoreDeps } from '@canopy/core-runtime/node/work-entries/auto-delete-store';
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
  DaemonCloneJobRegistry,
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
import { CORE_BOTS_WORK_OWNER_GRANTS } from '@canopy/core-runtime/node/bots/work-module';
import { CORE_BOTS_DECISIONS_OWNER_GRANTS } from '@canopy/core-runtime/node/bots/decisions-module';
import {
  CORE_OPERATION_CALLER_GRANTS,
  createCoreOperationModule,
  createDaemonOperationService,
  hasDaemonOperationLedger,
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
import { sharedProjectSetup } from './multi-repo-owner';
import { createPipelineOwnerChannel } from '@canopy/core-runtime/node/pipeline/execution/owner-channel';
import { createDaemonOperationOwnerCancel } from './operation-owner-cancel';
import {
  evaluateDaemonStorageWrite,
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
import {
  createDaemonAdhocJoinOptionsModule,
  daemonRepositorySelectionOptions,
} from './adhoc-join-options';
import { createCoreWorkspaceTaskModule } from '@canopy/core-runtime/node/workspace/project-task-module';
import { createDaemonPersonalUpgradeListModule } from './personal-upgrade-list';
import {
  createCoreWorkspaceReferenceRepoModule,
  createReferenceRepoProbePorts,
} from '@canopy/core-runtime/node/workspace/reference-repo-module';
import { isW5DaemonHostingRequired } from '@canopy/core-runtime/node/w5/storage-binding';
import { W5CommitLogError } from '@canopy/core-runtime/node/w5/commit-log/errors';
import {
  W5CommitLogStartupTimeoutError,
  W5DataFolderRefusedError,
} from '@canopy/core-runtime/node/w5/commit-log-host';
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
import { startDeferredWorktreeCleanup } from './deferred-worktree-cleanup';
import {
  DelegationHostPortsConflictError,
  installDelegationHostPorts,
  chatPortsInUseService,
  DaemonChatPortsInUseError,
  installDaemonChatHostPorts,
  installDaemonWorkflowChatSealing,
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
  runGuardedW5BranchRename,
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
  createW5HostedBoundCreateModule,
  DAEMON_WORKSPACE_BOUND_CREATE_CALLER_GRANTS,
} from '@canopy/core-runtime/node/w5/workspace-metadata/bound-create-module';
import {
  createW5HostedSourceRepoInitModule,
  DAEMON_SOURCE_REPO_INIT_CALLER_GRANTS,
  type W5HostedSourceRepoInitReach,
} from '@canopy/core-runtime/node/w5/workspace-metadata/source-repo-init-module';
import {
  createW5HostedWorktreeRepoMembershipModule,
  W5_HOSTED_WORKTREE_REPO_MEMBERSHIP_OPERATIONS,
  type W5HostedWorktreeRepoMembershipReach,
} from '@canopy/core-runtime/node/w5/workspace-metadata/worktree-repo-membership-module';
import {
  daemonReferenceRepoPath,
  daemonTypeConversion,
} from './type-convert-host';
import { createDaemonSourceRepoInitReach } from './source-repo-init-host';
import { createDaemonWorktreeRepoMembershipReach } from './worktree-repo-membership-host';
import { createWorktreeRemovalCoordinator } from '@canopy/core-runtime/node/git/safe-worktree-removal';
import {
  createDaemonWorktreeRepairReach,
  type DaemonWorktreeRepairReach,
} from './worktree-repair-host';
import {
  createDaemonWorktreeCreateReach,
  type DaemonWorktreeCreateReach,
} from './worktree-create-host';
import {
  createDaemonDeferredSetups,
  type DaemonDeferredSetups,
} from '@canopy/core-runtime/node/worktree/daemon-deferred-setups';
import { createWorkspaceLifecycleSerializer } from '@canopy/core-runtime/node/w5/workspace-lifecycle-serializer';
import type { W5AccountMcpRefs } from '@canopy/core-runtime/node/w5/workspace-metadata/ports';
import {
  createW5HostedPluginsUpdate,
  createW5RecommendedPluginsPort,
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
  CORE_ORG_PROJECT_MEMBER_MULTI_REPO_GRANTS,
  CORE_SLACK_INTEREST_BLOCK_LIST_GRANTS,
  CORE_APP_ADVISOR_WORKSPACE_GRANTS,
  CORE_WORK_ENTRY_AUTO_DELETE_GRANTS,
  CORE_COWORK_CHAT_PROJECT_GRANTS,
  CORE_SHARE_GRANTS,
  CORE_CATALOG_PLUGIN_SHARED_WRITE_GRANT,
  CORE_SLACK_INTEREST_TERMS_GRANTS,
  PUBLICATION_GRANTS,
  CatalogInvocableInventoryLoadResultSchema,
  type CatalogInvocableInventoryLoadResult,
  CORE_CATALOG_INVOCABLE_INVENTORY_GRANT,
  MCP_HARNESS_INSTALL_GRANT,
  MCP_REMOVAL_GRANT,
  CORE_OLLAMA_GRANT,
  CORE_CURSOR_CONNECTION_GRANT,
  CORE_OPENCODE_GRANT,
  CatalogCollectionStoreIndexGetResultSchema,
  CatalogMcpServerIndexListResultSchema,
  CATALOG_COLLECTION_STORE_GRANT,
  CORE_CATALOG_COLLECTION_SHARED_READ_GRANT,
  CORE_CATALOG_COLLECTION_SHARED_WRITE_GRANT,
  CORE_PROVIDER_AUTH_GRANT,
  CORE_RUNTIME_STOP_GRANT,
  CORE_PROVIDER_SIGN_IN_GRANT,
  MCP_PROVIDER_CONNECTOR_READ_GRANT,
  AUTOMATION_MANAGE_GRANT,
  AUTOMATION_STORE_GRANT,
  WATCHER_STORE_GRANT,
  CORE_INITIATED_WORK_WATCHER_GRANTS,
  CHAT_PLUGIN_WRITE_GRANT,
  CORE_MODEL_HARNESS_OVERRIDES_GRANT,
  CORE_MODEL_HARNESS_ASSIGNMENTS_READ_GRANT,
  CORE_MODEL_GATEWAY_CATALOG_GRANT,
  CLOUD_ACCOUNT_SIGN_IN_GRANT,
  CLOUD_ACCOUNT_TRUSTED_CONNECTION_GRANT,
  CORE_APPROVAL_PENDING_GRANTS,
  CORE_CLIENT_WINDOW_GRANTS,
  CORE_CONFIG_EVENT_FAMILY,
  CORE_SEARCH_EVENT_FAMILY,
  CORE_HOOK_CONFIG_GRANTS,
  CORE_PULL_REQUEST_GRANTS,
  CORE_INTEGRATION_GITHUB_REPOSITORIES_GRANT,
  CORE_INTEGRATION_GITHUB_CLI_STATUS_GRANT,
  CORE_INTEGRATION_CONNECTIONS_PEER_GRANT,
  CORE_INTEGRATION_LINEAR_ISSUES_SEARCH_GRANT,
  CORE_INTEGRATION_ISSUE_TRACKER_CREDENTIAL_WRITE_GRANT,
  CORE_INTEGRATION_ISSUE_TRACKER_READ_GRANT,
  LINEAR_CREDENTIAL_WRITE_GRANT,
  SESSION_SNAPSHOT_GRANT,
  CORE_SEARCH_GRANTS,
  CORE_TRANSPORT_QUERY_DEFINITIONS,
  CORE_WORKSPACE_METADATA_GRANTS,
  ANTIGRAVITY_RUNTIME_GRANT,
  WORKER_AGENT_PROVIDER_USAGE_GRANT,
  WORKER_AGENT_COPILOT_CONNECTION_GRANT,
  BOT_GMAIL_GRANT,
  WORKER_AGENT_USAGE_LOCK_GRANT,
  WORKER_AGENT_USAGE_LIMITS_PUBLISH_GRANT,
  WORKER_FILESYSTEM_PATH_PREVIEW_GRANT,
  WORKER_SHARED_ARTIFACT_GRANTS,
  WORKER_AGENT_GRANTS,
  WORKER_GIT_GRANTS,
  CoreWorktreeRepoAddParamsSchema,
  type CanopyCallerDescriptor,
  type CanopyRuntimeDescriptor,
  MUTATION_FENCE_GRANTS,
  MODEL_GATEWAY_CUSTODY_ERROR_CODES,
} from '@canopy/protocol/canopy-core';
import {
  isLegacyWorkflowArchiveScopeId,
  isWorkflowAssistantScopeId,
  PIPELINE_EDITOR_PROJECT_ID,
} from '@canopy/protocol/chat-targets';
import {
  agentCustodyMode,
  custodySides,
  type CanopyDaemonArguments,
  daemonLifetimeMode,
} from './arguments';
import { startDaemonBackgroundLifetime } from './background-lifetime';
import { createDaemonChatReplyHolds } from './chat-reply-holds';
import type { DaemonServiceRestarting } from './chat-turn-split-lock';
import type { ServiceHeldMessage } from '@canopy/core-runtime/node/service/layout';
import {
  CHAT_PREPARATION_HOLD,
  type DaemonLifetimeReport,
  daemonLifetimeService,
  appMayConnect,
  ownerIsGone,
} from './lifetime-health';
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
  admitCreationDirectory,
  createRecordedDefaultBranchEffect,
  createSerializedGitWriteGuard,
  createWorktreeRewrites,
  gitWriteHeldLogLine,
} from './git-repository-chain';
import {
  daemonBotWatchHomes,
  refuseUnadmittedBotWatch,
  type DaemonFilesystemWatchOptions,
} from './filesystem-watch';
import {
  flushDirectory,
  flushDirectorySync,
} from '@canopy/core-platform/directory-flush';
import type { ExecutionHostShellCommand } from '@canopy/core-platform/execution-host';
import { installItemFile } from '@canopy/core-platform/item-file-install';
import {
  createDaemonBotsCore,
  daemonBotChatUnavailable,
  createDaemonBotsLegacyMigrationModule,
} from './bots';
import {
  createBotQueueDiscard,
  createDaemonBotsArchiveModule,
} from './bots-archive';
import { createDaemonBotModeReader } from './bots-mode';
import { createCommitBotFirstTask } from './bots-first-task';
import {
  withBotHomeRootLookup,
  withGitHomeCheckouts,
} from './git-home-checkout';
import { daemonGitRecordFiles } from './git-no-follow-unlink';
import type { DaemonBotToolCheck } from './agent-claude-bot-tools';
import { createDaemonBotTurnPrompt } from './bots-turn-context';
import {
  createDaemonBotTurnReader,
  type DaemonBotTurn,
} from './bots-turn-origins';
import { createDaemonBotsApprovalsModule } from './bots-approvals';
import { createDaemonBotsWork } from './bots-work';
import { createDaemonBotsDecisionsModule } from './bots-decisions';
import { createDaemonBotsSignIns } from './bots-sign-ins';
import type { BotAppToolGate } from '@canopy/core-runtime/node/bots/approvals-module';
import {
  createDaemonBotsMonitorsProposalsModule,
  raiseBotOwnerRequest,
} from './bots-monitors-proposals';
import { createDaemonBotOwnTools } from './canopy-turn-bot-own-tools';
import type { DaemonTurnToolPorts } from './canopy-turn-tools';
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
  WORKER_SCRIPT_CALLER_GRANTS,
  WORKER_PIPELINE_CALLER_GRANTS,
  WORKER_PIPELINE_OWNER_GRANTS,
  WORKER_TERMINAL_CALLER_GRANTS,
  WORKER_TERMINAL_PROFILE_CALLER_GRANTS,
} from './bundled-graph';
import { WORKER_CATALOG_CACHE_CALLER_GRANTS } from '@canopy/protocol/canopy-core';
import {
  CORE_VAULT_COPILOT_CONNECTION_GRANT,
  VAULT_EXECUTION_READ_GRANT,
  VAULT_EXECUTION_READ_MCP_SERVER_GRANT,
  VAULT_SEED_GRANT,
  INSTALLED_ITEM_HOST_GRANT,
} from '@canopy/protocol/canopy-core';
import { createInstalledItemHostChannel } from './installed-item-host-channel';
import {
  createDaemonInstalledItemUninstall,
  createDaemonPluginMutationSlot,
} from './installed-item-uninstall';
import {
  CORE_LEDGER_CALLER_GRANTS,
  CORE_LEDGER_STORE_CALLER_GRANTS,
  createDaemonLedgerHost,
  createDaemonLedgerService,
  createDaemonLedgerStoreModule,
} from './ledger-host';
import {
  createDaemonLedgerDelegates,
  type DaemonLedgerDelegates,
} from './ledger-delegates';
import { createDaemonLedgerLifecycle } from './ledger-lifecycle';
import { createDaemonLedgerLocalReads } from './ledger-local-reads';
import { createDaemonLedgerSourceStores } from './ledger-source-stores';
import {
  daemonBundledActionsDir,
  daemonCodexMcpLauncher,
  createDaemonExecutionHostPort,
  createDaemonAgentHostPort,
} from './execution-hosts';
import {
  readCodexSignIn,
  runDaemonClaudeModSurfaceCommand,
} from './agent-host-in-process';
import {
  createDaemonPullRequestReads,
  assertDaemonPullRequestWrite,
  createGitHubCredentialEpoch,
} from './github-pr-reads-source';
import {
  daemonFolderCommitAddon,
  daemonOwnedChildAddon,
} from './companion-paths';
import {
  createDaemonMemorySyncModule,
  MEMORY_SYNC_GRANT,
  type DaemonMemoryToolsReplicas,
} from './memory-sync';
import {
  CORE_MEMORY_MAINTENANCE_READ_CALLER_GRANTS,
  createDaemonMemoryMaintenanceReadModule,
  daemonMemoryImportSourceReads,
  workspaceListedBy,
} from './memory-maintenance-reads';
import {
  createDaemonApprovalRulesRuntime,
  type DaemonStepApprovalRulesReader,
  type DaemonClaudeTerminalRuleSource,
  readDaemonApprovalDefault,
} from './approvals';
import {
  createDaemonChatTurnApprovalPort,
  type DaemonChatTurnApprovalPort,
  createDaemonChatTurnChatRules,
  daemonChatTurnApprovalCaller,
  isDaemonChatTurnApprovalCaller,
} from './agent-claude-turn-approval-port';
import {
  codexProjectEnvironment,
  createDaemonTurnEnvironmentReader,
  createDaemonTurnEnvironments,
} from './agent-turn-environment';
import {
  createDaemonTurnSettingsSecrets,
  createDaemonTurnSettingsValues,
} from './agent-turn-settings-secrets';
import { createDaemonCodexLeftWorkReader } from './chat-codex-left-work';
import {
  createDaemonAutomationGrantsReader,
  createDaemonOwnScheduleReader,
  createDaemonScheduleTurnReader,
  createDaemonTurnAutomationReader,
  createDaemonTurnPersonReader,
  createDaemonAskedByPersonReader,
  createDaemonTurnStartedByReader,
  createDaemonTurnStarterReader,
} from './chat-turn-starter';
import { createDaemonFollowUpReturnReader } from './chat-host-requeue';
import { readBootIdentity } from '@canopy/core-platform/boot-identity';
import { createDaemonAgentSettings } from './agent-settings-service';
import type { CodexSettingsPeople } from './codex-settings-question';
import {
  createClaudeLeftOutNoticeSaver,
  SCHEDULE_RAN_WITHOUT_SERVERS,
} from './claude-left-out-notices';
import { createTurnPickNotices } from './skipped-picks-notices';
import { createLeftOutLog } from './left-out-picks';
import { createClaudeTerminalBotHome } from './claude-terminal-bot-scope';
import {
  claudeTerminalLaunchEnvNames,
  createClaudeTerminalHooks,
} from './claude-terminal-hooks';
import {
  CORE_MEMORY_IMPORT_CALLER_GRANTS,
  createDaemonMemoryImportModule,
} from './memory-import';
import {
  createDaemonConfigReadService,
  DAEMON_CONFIG_READ_CALLER_GRANTS,
} from './config-reads';
import { daemonSidebarGroups } from './sidebar-group-ports';
import {
  daemonWorkEntries,
  daemonWorkEntryAutoDeleteBotGuard,
  daemonWorkEntryList,
} from './work-entry-ports';
import {
  createDaemonWorkEntryLifecycleWritesModule,
  desktopWorkEntryWriterAdmitted,
  type DaemonWorkEntryLifecycleWritesOptions,
} from './work-entry-lifecycle-writes';
import { CORE_WORKSPACE_PERSONAL_UPGRADE_CONVERSION_CALLER_GRANTS } from '@canopy/core-runtime/node/workspace/personal-upgrade-conversion';
import {
  createDaemonPersonalUpgradeConversionModule,
  type DaemonPersonalUpgradeConversionOptions,
} from './personal-upgrade-conversion';
import { createPersonalUpgradeHostChannel } from './personal-upgrade-host-channel';
import { CORE_WORKTREE_RECOVERY_INSTRUCTION_OPERATIONS } from '@canopy/core-runtime/node/worktree/daemon-worktree-recovery';
import {
  createDaemonWorktreeRecoveryModule,
  isDaemonWorktreeRecoveryAdmitted,
  type DaemonWorktreeRecoveryOptions,
} from './worktree-recovery';
import {
  createW5WorkEntryHost,
  type W5WorkEntryHost,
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
import {
  daemonSocketPeerAddon,
  loadDaemonLivingSocketPeer,
  loadDaemonSocketPeer,
} from './socket-peer';
import { withCliChatGrants } from './cli-chat-caller';
import type { NoAppAnswerer } from './no-app-answers';
import {
  createCliLoginSessionCheck,
  type CliLoginReads,
} from './cli-chat-person';
import type { DaemonStartupTiming } from './startup-timing';
import { createDaemonScriptProcessServices } from './script-processes';
import {
  createDaemonWorktreeSetups,
  createWorktreeChildEnvironment,
  type DaemonWorktreeSetups,
} from './worktree-setup';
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
  daemonApprovalCanopyJsonSource,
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
  createCoreWorkspaceRepoRulesHost,
  DAEMON_WORKSPACE_REPO_RULES_PEER_GRANTS,
} from '@canopy/core-runtime/node/workspace/daemon-workspace-repo-rules';
import { CORE_REVIEW_READ_CALLER_GRANTS } from '@canopy/core-runtime/node/review/daemon-review-reads';
import {
  CORE_WORKSPACE_ITEMS_WRITE_CALLER_GRANTS,
  CORE_WORKSPACE_PROMPT_FILE_CALLER_GRANTS,
  createCoreWorkspaceItemsDaemonModule,
} from '@canopy/core-runtime/node/workspace/daemon-workspace-items';
import { daemonBotStorageAuthority } from './chat-repository-port';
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
import { CORE_ARCHIVE_WRITE_CALLER_GRANTS } from '@canopy/core-runtime/node/archive/daemon-archive-writes';
import {
  createDaemonArchiveWritesModule,
  type DaemonArchiveRestoreEffectPort,
} from './archive-writes';
import { CORE_ARCHIVE_DELETE_CALLER_GRANTS } from '@canopy/core-runtime/node/archive/daemon-archive-delete';
import {
  createDaemonArchiveDeleteModule,
  type DaemonArchiveDeleteOptions,
} from './archive-delete';
import {
  createDaemonArchiveChatGet,
  createDaemonArchiveChatReads,
  createDaemonArchiveListHost,
  withDaemonArchivePullRequestRefresh,
} from './archive-reads-source';
import { createDaemonArchiveExecutionReadsModule } from './archive-execution-reads';
import { createDaemonWorkEntryAutoDelete } from './archive-on-merge';
import { createDaemonArchiveStorageModule } from './archive-storage';
import { ARCHIVE_STORAGE_GRANT } from '@canopy/protocol/canopy-core';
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
import type {
  DaemonHookHostActions,
  DaemonHookQueue,
} from '@canopy/core-runtime/node/initiated-work/daemon-hook-queue';
import {
  isQueuedHookPipelineWaiting,
  readHookRunCause,
} from '@canopy/core-runtime/node/initiated-work';
import { CORE_HOOK_QUEUE_GRANTS } from '@canopy/protocol/canopy-core';
import { brandEnvPrefixesFor, createDaemonHookRuns } from './hook-runs';
import { createDaemonHookStartsHost } from './hook-starts';
import type { DaemonHookStarts } from '@canopy/core-runtime/node/initiated-work/daemon-hook-starts';
import {
  createDaemonChatPluginBundle,
  createDaemonChatPluginModule,
} from './chat-plugins';
import {
  createDaemonHomeEnvironmentDiscoveryPorts,
  type DaemonHomeEnvironmentDiscoveryTesting,
} from './home-environment-discovery';
import type { ProviderLaunchPort } from '@canopy/core-runtime/node/catalog/provider-launch';
import type { VaultFamilyAuthority } from '@canopy/core-runtime/node/vault/github-credential-authority';
import {
  CORE_REVIEW_WRITE_CALLER_GRANTS,
  createDaemonReviewControlModule,
} from './code-review';
import { createDaemonPlanDiagramHost } from './plan-diagram';
import {
  createDaemonHookQueueModule,
  createDaemonWatcherStoreModule,
} from './initiated-work';
import type { AnnotationFileRoot } from '@canopy/core-runtime/node/annotations';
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
import { createDaemonSkillContext } from './skill-context-access';
import { SKILL_HOST_PEER_GRANT } from './skill-host-channel';
import {
  createDaemonSkillWriteBundle,
  daemonSkillGitHubToken,
  type DaemonSkillWriteBundle,
} from './skill-store-host';
import {
  CATALOG_READ_SELECTION_PEER_GRANT,
  chatLayerWorkspaceId,
  createDaemonCatalogSelection,
  createOrganizationWorkspaceReader,
  daemonAccountMcpRefs,
  daemonCatalogCollections,
  isOrganizationSkillSourceId,
  type DaemonDiscoverySelections,
  type InvocableChatList,
  type InvocableChatResolve,
} from './catalog-selection';
import { installWorkspaceClaudeMd } from '@canopy/core-platform/workspace-claude-md-install';
import { createDaemonMcpAccountServices } from './mcp-account-ops';
import { createAccountMcpProxyTransport } from './mcp-account-proxy';
import type { McpAccountReauthMarks } from './mcp-account-reauth';
import {
  createDaemonAccountMcpRefListReader,
  readDaemonAccountMcpList,
} from './account-mcp-ref-reader';
import { createMcpServerManagement } from '@canopy/core-runtime/node/catalog/mcp-server-management';
import { mcpAccountManagementFor } from './mcp-account-ops';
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
import {
  createDaemonPipelineSharedModule,
  createLivePipelinePackageConfirmation,
} from './pipeline-shared';
import {
  createDaemonCloudRunsAvailability,
  createDaemonPipelineShareTargetsModule,
  createDaemonShareTargetReads,
  withCloudEnvelopeRejection,
} from './pipeline-share-targets';
import { createDaemonAutomationSharedModule } from './automation-shared';
import { daemonSaveImpactPorts } from './automation-shared-save-impact';
import {
  createDaemonPluginSharedModule,
  createDaemonSkillSharedModule,
} from './plugin-shared';
import {
  committedSharedRun,
  createDaemonPublicationCommentsModule,
  createDaemonPublicationCommentWatchModule,
} from './publication-comments';
import {
  createDaemonRunSharePreparation,
  sharedRunCheckouts,
} from './publication-run-share';
import { createDaemonCatalogPluginPublish } from './catalog-plugin-publish';
import { createDaemonCatalogEntryUnpublish } from './catalog-entry-unpublish';
import { createDaemonOrgProjectCatalogModule } from './org-project-catalog';
import { createDaemonOrgProjectLinksModule } from './org-project-links';
import { createDaemonSharedMultiRepoPrepareModule } from './shared-multi-repo-prepare';
import {
  createDaemonSharedMultiRepoCreateModule,
  type DaemonSharedMultiRepoCreateOptions,
} from './shared-multi-repo-create';
import { createDaemonShareModule } from './share-resolve';
import { scopeHoldsChats } from './chat-transfer-destination';
import { DaemonSessionTransfers } from './chat-transfer-sessions';
import { createDaemonChatTransferModule } from './chat-transfer-cloud';
import { createDaemonOrgMemoryFeedbackModule } from './org-memory-feedback';
import { createDaemonExternalProjectDiscoveryModule } from './external-project-discovery';
import { createDaemonExternalProviderPresenceModule } from './external-provider-presence';
import { createDaemonCoworkFolderCheckModule } from './cowork-folder-check';
import { createDaemonCoworkDerivedDirModule } from './cowork-derived-dir';
import { createDaemonCoworkChatProjectModule } from './cowork-chat-project';
import type { WatcherStore } from '@canopy/core-runtime/node/initiated-work/watcher-store';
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
  createDaemonLiveArtifacts,
  DAEMON_LIVE_ARTIFACT_PEER_CALLER_GRANTS,
} from './live-artifacts';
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
  daemonCodexAccountReadOptions,
  defaultProviderStateRoots,
  type DaemonCatalogSourceHost,
  type MarketplaceAddLauncher,
} from './marketplace-add-host';
import {
  createDaemonCodexPluginInstallHost,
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
import { CollectionReceiptChannel } from './collection-receipt-channel';
import { createDaemonCatalogCollectionEntries } from './catalog-collection-entries';
import { createDaemonCatalogSourceWrites } from './catalog-source-writes';
import {
  createDaemonPackageAnalysisCloudPort,
  createDaemonPackageAnalysisModule,
} from './package-analysis';
import { createDaemonSharedArtifactSourceModule } from './shared-artifact-source';
import {
  CORE_CATALOG_PACKAGE_ANALYSIS_GRANT,
  CORE_INTEGRATION_MCP_OAUTH_GRANT,
  CORE_INTEGRATION_MODEL_GATEWAY_CUSTODY_GRANT,
} from '@canopy/protocol/canopy-core';
import { ibmBobUserAgent } from '@canopy/protocol/model-gateway/ibm-bob';
import { createDaemonSourceRepositoryStar } from './integration-source-repository';
import { createDaemonIntegrationCredentialValidate } from './integration-credential-validate';
import {
  createDaemonModelGatewayCustodyModule,
  type DaemonModelGatewayCustodyModule,
} from './integration-model-gateway-custody';
import type { CallbackPageStyle } from '@canopy/core-runtime/node/branded-callback-page';
import { McpOAuthTokenStoreUnavailableError } from '@canopy/core-runtime/node/mcp-oauth';
import {
  createDaemonMcpOAuth,
  mcpOAuthAccessNotingRefusals,
  mcpOAuthSignInWorks,
  type DaemonMcpOAuth,
} from './mcp-oauth-custody';
import {
  claudeCodeMcpCommand,
  createClaudeCodeMcpSignIn,
} from './claude-code-mcp-sign-in';
import {
  createDaemonMcpOAuthPluginServers,
  type DaemonMcpOAuthPluginHost,
} from './mcp-oauth-plugin-servers';
import {
  e2eModelGatewayRequestOrigin,
  gatewayEgressDecision,
  gatewayRouteBlockedByEgress,
} from './model-gateway-egress';
import {
  createModelGatewayProbe,
  type ModelGatewayProbe,
} from './model-gateway-probe';
import {
  CLOUD_SIGN_IN_STEP_TIMEOUT_MS,
  createDaemonCloudAccountSignIn,
  createDaemonCloudSignInTransport,
} from './cloud-account-sign-in';
import {
  createDaemonCloudAccountDaemonSignIn,
  type DaemonCloudAccountSignIn,
} from './cloud-account-daemon-sign-in';
import {
  createDaemonLinearIssuesSearchOptions,
  daemonLinearEgressGuards,
  resolveDaemonLinearSearchEndpoint,
} from './integration-linear-issues-search';
import {
  createDaemonIssueTracker,
  createDaemonIssueTrackerInEffect,
} from './integration-issue-tracker';
import { createJiraConnectionsAuthority } from '@canopy/core-runtime/node/jira';
import { createDaemonJira } from './integration-jira';
import {
  createDaemonOrganizationIssueTrackers,
  signedInAccountId,
} from './organization-issue-tracker';
import { createDaemonGitHubCliLeases } from './github-cli-credential';
import { createDaemonGitHubRepositoriesModule } from './integration-github-repositories';
import {
  createDaemonGitHubCliObserver,
  createDaemonIntegrationConnections,
  createDaemonLinearPreviewReader,
  createDaemonLinearReadPort,
  type DaemonIntegrationLinearSource,
} from './integration-connections';
import type {
  LinearIntegrationPort,
  SourceRepositoryStarHost,
} from '@canopy/core-runtime/node/github';
import {
  createCoreProviderAuthModule,
  createProviderAuthStateMachine,
  type CoreProviderAuthStatusPort,
  type CoreProviderAuthClaudeStatusPort,
} from '@canopy/core-runtime/node/agent/provider-auth';
import { createDaemonCodexAuthStatusPort } from './provider-auth-codex-status';
import {
  createDaemonProviderSignIn,
  PROVIDER_SIGN_IN_TTL_MS,
  type DaemonProviderSignIn,
} from './provider-sign-in';
import { startCodexDeviceLogin } from '@canopy/core-runtime/node/catalog/codex-admin-client';
import { resolveCodexHomeFromEnvironment } from '@canopy/core-platform/codex-home';
import { readCodexSavedAccount } from '@canopy/core-platform/codex-saved-account';
import {
  attemptPayer,
  turnRunIsBilled,
  type DaemonTurnCredentials,
  type DaemonTurnLeaseHold,
} from './chat-turn-credentials';
import type { DaemonCodexTurnLease } from './agent-host-in-process';
import { createDaemonClaudeWorkerApprover } from './agent-claude-worker-approvals';
import {
  createDaemonSelfCustody,
  type DaemonSelfCustody,
} from './agent-self-custody';
import type { DaemonAgentStandIn } from './agent-stand-in';
import { createDaemonStandInKey } from './agent-stand-in-key';
import {
  createAppFreeService,
  isNoAppRunning,
  mayHaveUnfinishedDeletion,
  type AppFreeService,
} from './app-free-service';
import { createServiceAppOwner } from './service-app-owner';
import {
  createServiceLastOwnerFile,
  type ServiceLastOwner,
} from './service-last-owner';
import {
  createDaemonStandInSender,
  type DaemonSavingSender,
} from './agent-stand-in-sender';
import {
  createNoAppChatSend,
  type NoAppChatSend,
} from './pipeline-no-app-chat-send';
import { PIPELINE_NO_APP_CALLER } from './internal-worktree-create';
import {
  createRunCanceledReader,
  createScheduledStanding,
} from './chat-scheduled-standing';
import { createScheduleSenders } from './schedule-senders';
import {
  createHelperPolicyPreflight,
  type WorkOwnershipReader,
} from '@canopy/core-runtime/node/agent/host-requests';
import {
  createDaemonTurnPayer,
  createDaemonTurnWorkOwner,
  createDaemonWorkOwnershipReader,
  readSteerOwnerRevision,
  selectedContext,
} from './daemon-work-ownership';
import {
  createFolderAccountReader,
  createOwnKeyMarkReader,
  readCanopyAccount,
} from './chat-turn-started-for';
import {
  canAccessWorkOwner,
  createDaemonDefinitionVisibility,
  createWorkAccessGuard,
} from './pipeline-definition-visibility';
import {
  createDaemonAgentAnswers,
  serviceNeverHadApp,
  type DaemonAgentAnswers,
} from './pipeline-agent-answers';
import { createDaemonAgentRuns } from './pipeline-agent-runs';
import { createDaemonAgentSteps } from './pipeline-agent-steps';
import type { NoAppChildPorts } from './pipeline-no-app-children';
import { createDaemonPipelineNoAppOwner } from './pipeline-no-app-owner';
import { worktreeRemovalHeldError } from './worktree-removal-slots';
import { pairedRunCheck } from './pipeline-no-app-refusal';
import {
  createDaemonClaudeAuthStatusPort,
  type DaemonClaudeLoginProbePort,
  type DaemonClaudeSignInPort,
} from './provider-auth-claude-status';
import { claudeLoginDigest } from './agent-self-custody-claude';
import { createDaemonClaudeSignInStore } from './claude-sign-in-store';
import {
  createDaemonRuntimeSetupModule,
  setsProfileVariable,
} from './runtime-setup';
import { createDaemonRuntimeStop } from './runtime-stop';
import {
  AutomationStore,
  createAutomationStoreModule,
  type AutomationAppSaves,
  type AutomationManageHost,
  type AutomationManageRemoteOptions,
  type AutomationSchedulerHost,
} from '@canopy/core-runtime/node/automation/module';
import type { RunIfCommandProcess } from '@canopy/core-runtime/node/automation/if-command';
import type { PairedDeviceProjects } from '@canopy/core-runtime/node/automation/paired-schedule';
import type { AutomationUnattendedRunner } from '@canopy/core-runtime/node/automation/scheduler';
import { createAutomationSchedulerHost } from './automation-scheduler-host';
import type { ScriptExecutionWorker } from '@canopy/core-runtime/node/script/execution';
import { createUnattendedScheduleRunner } from './automation-unattended';
import { createDaemonHookPipelineRunner } from './hook-queue-pipelines';
import {
  daemonConditionPlace,
  daemonConditionProcess,
} from './automation-condition';
import {
  createUnattendedScheduleLauncher,
  daemonPipelineDefinitions,
  daemonScheduleChatTurns,
  canRunWithoutApp,
  daemonSchedulePeers,
  daemonUnattendedLaunchPorts,
  daemonUnattendedRunHolds,
} from './automation-unattended-launch';
import { createUnattendedCommandChecks } from './unattended-command-checks';
import { createAutomationManageHost } from './automation-manage-host';
import {
  createNoOwnerManage,
  daemonWorkflowPageMarker,
  noOwnerPairedRefusal,
  noOwnerPairingResolver,
  noOwnerPickedInputs,
  type NoOwnerManagePorts,
} from './automation-no-owner-manage';
import { createDaemonScheduleOwnership } from './remote-schedule-ownership';
import {
  createDaemonAntigravityRuntime,
  type DaemonAntigravityRuntimeOptions,
} from './antigravity-runtime';
import { createDaemonAgentProviderUsage } from './agent-provider-usage';
import { createDaemonAgentCopilotConnection } from './agent-copilot-connection';
import {
  composeDaemonCopilotPilot,
  daemonCopilotPilotInitialization,
  daemonCopilotSelectionRepository,
  type DaemonCopilotPilotHandle,
  type DaemonCopilotPilotRuntime,
  type DaemonCopilotPilotVerification,
} from './copilot-pilot';
import {
  createDaemonCopilotPolicyStore,
  createDaemonCopilotVaultConnectionModule,
  type DaemonCopilotPolicyStore,
  type DaemonCopilotVaultConnection,
} from './copilot-vault-connection';
import {
  createDaemonCopilotTurnAvailability,
  readCopilotSignInReason,
} from './copilot-turn-availability';
import {
  createDaemonCopilotTurnSource,
  type DaemonCopilotTurnSource,
} from './agent-copilot-turn-source';
import {
  createDaemonLentCopilotTurnSource,
  daemonCopilotTurnSourceOf,
  type DaemonLentCopilotTurnSource,
} from './agent-copilot-lent-source';
import { daemonCopilotRuntimeReceiptsDir } from './copilot-runtime-folders';
import { deferredCopilotLender } from './copilot-sign-in-lender';
import { createCopilotVaultEvidence } from './copilot-vault-evidence';
import type { CopilotRecipientRefusal } from '@canopy/protocol/copilot-recipient';
import { createDaemonGmail } from './bots-gmail';
import { ProviderUsageAuthority } from '@canopy/core-runtime/node/agent/providers';
import { createDaemonAgentUsageLimits } from './agent-usage-limits';
import {
  createDaemonAgentProviderRegistryModule,
  WORKER_AGENT_PROVIDER_REGISTRY_PUBLISHER_GRANTS,
} from './agent-provider-registry';
import { createDaemonModelHarnesses } from './model-harness-assignments';
import {
  createDaemonModelGatewayCatalog,
  readDaemonGatewayCatalog,
} from './model-gateway-catalog';
import { createDaemonGatewayModels } from './chat-turn-gateway-models';
import { createDaemonCodexAccountModels } from './codex-account-models';
import { createDaemonOllama, type DaemonOllama } from './ollama';
import {
  createDaemonOllamaTurns,
  type OllamaTurnInvocation,
} from './agent-ollama-turns';
import { withTurnModelGatewayCheck } from './chat-turn-model-gateway';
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
import { readUsageDataPolicySnapshot } from '@canopy/core-runtime/node/preferences/usage-data-policy';
import type { FeatureFlagLaunchDarklyStart } from '@canopy/core-runtime/node/feature-flag';
import type { UsageDataPolicySnapshot } from '@canopy/protocol/usage-data';
import {
  createDaemonModelGatewayDeviceUse,
  DAEMON_MODEL_GATEWAY_DEVICE_USE_CALLER_GRANTS,
  type DaemonModelGatewayDeviceUse,
} from './model-gateway-device-use';
import {
  createDaemonPersonalOrgLinkResolver,
  createDaemonTelemetrySyncModule,
  type DaemonTelemetrySyncModuleHandle,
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
import { createDaemonSharedMultiRepoCreationsModule } from './shared-multi-repo-creations';
import {
  CORE_WORKSPACE_SPLIT_TEMPORARY_APPROVAL_CALLER_GRANTS,
  createDaemonSplitTemporaryPreviewModule,
} from './split-temporary-preview';
import { createDaemonExistingWorktreeJoinOptionsModule } from './existing-worktree-join-options';
import {
  createDaemonOrgMemberMultiRepoModule,
  daemonOrgProjectEligible,
  type DaemonOrgMemberMultiRepoHostOverrides,
} from './org-member-multi-repo-create';
import {
  createDaemonNotificationsModule,
  DAEMON_NOTIFICATION_CALLER_GRANTS,
} from './notifications-module';
import {
  createDaemonMcpServerRepository,
  createDaemonMcpServers,
  createDaemonUserEnvironment,
  DAEMON_MCP_SERVER_WRITE_CALLER_GRANTS,
  mcpOAuthDeletedSignInClears,
  readDaemonMcpServerForCopy,
  type DaemonMcpServers,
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
import type { StoredAgentAccess } from '@canopy/core-runtime/node/agent/sharing';
import { organizationAllowsAgent } from '@canopy/core-runtime/node/catalog/installed-items/organization-agents';
import {
  createDaemonAgentResourceContextGuard,
  readDaemonResourceContextAccount,
  readLoggedInAccount,
} from './resource-context-ports';
import { createDaemonAgentWorkflowHiddenReader } from './agent-workflow-visibility';
import type { PersonalOrgLinkResolver } from './telemetry-sync/data-root-readers';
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
import {
  createDaemonSecretGuard,
  daemonSecretsKept,
} from './agent-secret-guard';
import { createAgentSecretBroker } from './agent-secret-requests';
import {
  daemonSecretHiding,
  startingSecretApp,
  type DaemonTurnSecrets,
} from './agent-secret-turn-guard';
import { AGENT_SECRET_HOST_GRANT } from '@canopy/protocol/canopy-core';
import { daemonUsageLimitedChats } from './agent-usage-limited-chats';
import {
  CLAUDE_TERMINAL_CALLER_GRANTS,
  createClaudeTerminalModule,
} from './claude-terminal';
import { createDaemonCodexSpeed } from './codex-speed';
import { daemonCodexSeeds } from './agent-codex-reconstruction-seeds';
import { createDaemonAntigravityChats } from './agent-antigravity-chats';
import { createDaemonTurnGatewayRequirement } from './agent-gateway-requirement';
import type { WorkerAgentOpenCodeRouteLease } from '@canopy/protocol/canopy-core';
import { createDaemonClaudePlanProposals } from './claude-plan-proposals';
import {
  createDaemonCodexChildWatch,
  noticeDaemonCodexChildren,
} from './codex-child-watch';
import { createDaemonCodexPlanProposals } from './codex-plan-proposals';
import { createDaemonCodexThreadHistory } from './codex-thread-history';
import { daemonClaudeWorkerRuntime } from './agent-claude-worker-runtime';
import { daemonCommandSpools } from './agent-command-spools';
import {
  createDaemonClaudeWorkerRunner,
  DAEMON_CLAUDE_WORKER_READ_CALLER_GRANTS,
  DAEMON_CLAUDE_WORKER_RUNNER_OWNER_GRANTS,
  refuseAppWorkerStarts,
  type DaemonClaudeWorkerRunnerOverrides,
} from './agent-claude-worker-runner';
import {
  createDaemonStepApprovalPort,
  type DaemonStepApprovalPortOptions,
} from './agent-step-approvals';
import { loadClaudeWorkerTranscriptFs } from './claude-worker-transcript-fs';
import { removeRetiredSkillUsage } from './retired-skill-usage';
import { daemonSkillSuggestions } from './skill-suggestions';
import {
  CORE_PULL_REQUEST_WATCH_LEDGER_CALLER_GRANTS,
  createDaemonGitHubRefreshLedger,
} from './github-refresh-ledger';
import {
  CORE_PULL_REQUEST_SPLIT_MAP_CALLER_GRANTS,
  createDaemonGitHubSplitMapModule,
} from './github-split-map';
import {
  CORE_PULL_REQUEST_COMMIT_MESSAGES_CALLER_GRANTS,
  createDaemonGitHubCommitMessagesModule,
} from './github-commit-messages';
import {
  CORE_CHAT_HANDOFF_SUMMARY_CALLER_GRANTS,
  createDaemonChatHandoffSummaryModule,
} from './chat-handoff-summary';
import {
  CORE_CHAT_CODEX_THREAD_CALLER_GRANTS,
  createDaemonCodexThreadForks,
} from './chat-codex-thread-fork';
import { createDaemonPlanFileSyncModule } from './plan-file-sync';
import { daemonChatPlanApprovals } from './chat-plan-approvals';
import type { StructuredHelperService } from '@canopy/core-runtime/node/agent/helpers';
import type { GitRepositoryRead } from '@canopy/core-runtime/node/git/repository-reads';
import {
  CORE_WORKTREE_BRANCH_NAMING_CALLER_GRANTS,
  createDaemonWorktreeBranchNamingModule,
  createGitHubUsernameReader,
  type GuardedWorktreeBranchRenamer,
} from './worktree-branch-naming';
import {
  CORE_PULL_REQUEST_SPLIT_WORKFLOW_CALLER_GRANTS,
  createDaemonGitHubSplitWorkflow,
  createDaemonSplitWorkflowHostCoordination,
} from './github-split-workflow';
import {
  CORE_WORKTREE_DISCARD_DESCRIBE_CALLER_GRANTS,
  CORE_WORKTREE_DISCARD_EXECUTE_CALLER_GRANTS,
  createDaemonWorktreeDiscardDescribeModule,
  createDaemonWorktreeDiscardExecuteModule,
  isDaemonRemovalHostAdmitted,
  type DaemonWorktreeDiscardDescribeOptions,
  type DaemonWorktreeDiscardExecuteOptions,
} from './worktree-discard';
import {
  CORE_INTEGRATION_ACCOUNT_PROXY_SESSION_ACCOUNTS_CALLER_GRANTS,
  createDaemonAccountProxySessionAccountsModule,
} from './account-proxy-session-accounts';
import type {
  DaemonAccountProxyProcess,
  DaemonAccountProxyProcessOptions,
} from './account-proxy-process';
import {
  createDaemonAccountProxyDesktop,
  ACCOUNT_PROXY_DESKTOP_GRANT,
} from './account-proxy-desktop';
import {
  CORE_PULL_REQUEST_WORKTREE_STATUS_CALLER_GRANTS,
  createDaemonGitHubWorktreeStatusModule,
} from './github-worktree-status';
import {
  CORE_WORKTREE_REMOVAL_ADMISSION_CALLER_GRANTS,
  createDaemonWorktreeRemovalAdmissionModule,
} from './worktree-removal-admission';
import {
  CORE_PULL_REQUEST_POLLER_CALLER_GRANTS,
  createDaemonGitHubPrPoller,
} from './github-pr-poller';
import {
  createDaemonPrPollerHost,
  type DaemonPrPollerHandover,
  type DaemonPrPollerHostOptions,
} from './github-pr-poller-host';
import type { DaemonPrPollerRecords } from './github-pr-poller-retarget';
import {
  ensurePrivateLockDirectory,
  withOwnerLockFile,
} from '@canopy/core-platform/owner-lock-file';
import { CORE_WORKSPACE_EXTERNAL_PROJECT_DISCOVERY_CALLER_GRANTS } from '@canopy/core-runtime/node/external-projects/discovery-module';
import {
  createCoreExternalProjectLedgerModule,
  createExternalProjectLedgerStore,
} from '@canopy/core-runtime/node/external-projects/ledger-store';
import {
  createCoreForeignActivityModule,
  createDaemonForeignActivityStore,
  type DaemonForeignActivityWorkspaceResolution,
} from '@canopy/core-runtime/node/workspace/daemon-foreign-activity';
import {
  CORE_WORKSPACE_EXTERNAL_PROJECT_LEDGER_GRANTS,
  CORE_WORKSPACE_FOREIGN_ACTIVITY_GRANTS,
} from '@canopy/protocol/canopy-core';
import {
  readWorkspaceConfigDetailedFromDataRoot,
  readWorkspaceIndexEntryFromDataRoot,
} from './telemetry-sync/data-root-readers';
import { composeDaemonHelperRequests } from './agent-helper-requests';
import {
  createDeviceGatewayOnlyModeSource,
  readLocalDeviceGatewayOnlyModeFile,
  type DaemonConnectorReadDecisionDeps,
} from './connector-read-helper-policy';
import { resolveWorkspaceOwnerBindingFromDataRoot } from './telemetry-sync/data-root-readers';
import {
  createDaemonAgentProvidersModule,
  WORKER_AGENT_PROVIDERS_CALLER_GRANTS,
  type DaemonAgentProvidersOverrides,
} from './agent-providers';
import {
  CORE_CATALOG_PLUGIN_WRITE_CALLER_GRANTS,
  createDaemonPluginWritesModule,
  createRecommendedPluginsApply,
} from './plugin-writes';
import { PluginMutationQueue } from './plugin-mutation';
import type { CoreCatalogPluginWriteHandlerOptions } from '@canopy/core-runtime/node/catalog/plugin-write-handlers';
import {
  createDeferredMcpRemovalCredentialClear,
  readMcpRemovalPreferencesAuthority,
  sweepMcpRemovalCredentialOrphans,
  type DaemonMcpRemovalPreferences,
} from '@canopy/core-runtime/node/catalog/mcp-removal-core';
import type { CoreMcpRemovalHost } from '@canopy/core-runtime/node/catalog/mcp-removal-handlers';
import type { McpServerDiskRepository } from '@canopy/core-runtime/node/catalog/mcp-servers';
import { MarketplaceProgressHub } from '@canopy/core-runtime/node/catalog/marketplace-progress';
import type { CoreCatalogPluginWriteHost } from '@canopy/core-runtime/node/catalog/plugin-write-host';
import {
  createDaemonTerminalRuntime,
  type DaemonManagedTerminalPort,
  type DaemonTerminalRuntime,
  type HasLiveTerminals,
} from './terminals';
import {
  createDaemonTerminalProfileModule,
  type DaemonTerminalProfilesOverrides,
} from './terminal-profiles';
import { refuseForeignChildWorkflows } from './pipeline-child-admission';
import { refuseForeignModelProviders } from './pipeline-model-providers-admission';
import { refuseForeignProjectFolderRun } from './pipeline-folder-admission';
import { refuseForeignPlanFile } from './pipeline-launch-roots';
import { refuseForeignPipelinePackage } from './pipeline-package-admission';
import { createDaemonGroupSteps } from './pipeline-group-steps';
import { refuseForeignCodexPlugins } from './pipeline-codex-plugins-admission';
import { createPluginRefusalNote } from './plugin-refusal-note';
import { refuseForeignRuntimeModels } from './pipeline-runtime-models-admission';
import {
  createDaemonNoAppReviews,
  readDaemonReviewAccount,
} from './pipeline-no-app-reviews';
import { createDaemonReviewPublisher } from './pipeline-review-publisher';
import {
  createDaemonPipelineModule,
  daemonManualStartPort,
  type DaemonUnattendedPipelinePort,
} from './pipelines';
import {
  CORE_PIPELINE_PROJECT_CALLER_GRANTS,
  createDaemonPipelineProjectsModule,
} from './pipeline-projects';
import { createDaemonActivityBgTasksModule } from './activity-bg-tasks';
import { createDaemonActivityOutputPollingModule } from './activity-output-polling';
import { createDaemonRepositoryCreationHost } from './git-repository-creation';
import { createDaemonCloneJobsModule } from './clone-jobs';
import { createDaemonWorktreeActivityModule } from './worktree-activity';
import { createDaemonWorktreeRepoEntriesLister } from './worktree-repo-entries';
import { createDaemonChatResetCheckouts } from './chat-reset-checkouts';
import { createDaemonChatTurnBranchNaming } from './chat-turn-branch-naming';
import {
  createAppTurnStartCheck,
  createDaemonChatTurnDiffs,
} from './chat-turn-diffs';
import {
  CORE_PIPELINE_PACKAGE_CALLER_GRANTS,
  createDaemonPipelinePackageInstallWriter,
  createDaemonPipelinePackagesModule,
} from './pipeline-packages';
import { createDaemonPipelinePreferencesModule } from './pipeline-preferences';
import {
  CORE_AUTOMATION_RUN_READ_CALLER_GRANTS,
  createDaemonAutomationRunsModule,
} from './automation-runs';
import {
  CORE_AUTOMATION_SCHEDULE_READ_CALLER_GRANTS,
  createDaemonAutomationSchedulesModule,
} from './automation-schedules';
import {
  CORE_PIPELINE_EXECUTION_CALLER_GRANTS,
  createDaemonPipelineExecutionReadsModule,
  listWaitingHookPipelines,
  loadExecutionState,
  type DaemonPipelineExecutionReadsOptions,
} from './pipeline-execution-reads';
import {
  bundledPipelinesOverride,
  productionPipelineDefinitions,
} from './pipeline-definition-production';
import {
  createDaemonExecutionAccounting,
  createDaemonExecutionModule,
  DAEMON_EXECUTION_CALLER_GRANTS,
} from './execution';
import { createClosureGate, type ClosureGate } from './closure-gate';
import { refuseUnadmittedGitBridgeOrigin } from './git-bridge-admission';
import { refuseForeignPipelineResumeChanges } from './pipeline-resume-admission';
import { watchPairedRuns, type PairedRunStopOptions } from './paired-run-stop';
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
import { shutdownOutcome } from './process-control';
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
import { createDaemonClaudeOwnKeySource } from './agent-claude-own-key';
import type { CreateDaemonAgentHost, DaemonAgentHost } from './agent-host';
import {
  createDaemonAgentWorker,
  isNativeClaudeModel,
  type DaemonAgentHelperWorker,
  type DaemonAgentWorker,
} from './agent-host-worker';
import { createDaemonWorktreeFolders } from './agent-worktree-closing';
import { createDaemonChatBotArchiveStates } from './chat-bot-archive-state';
import { createDaemonChatModelChangeHooks } from './chat-host-model-change-hooks';
import { createDaemonOwnMemoryHold } from './chat-host-memory-hold';
import {
  createDaemonChatTurnCount,
  createDaemonChatTurnLimit,
} from './chat-turn-places';
import { createDaemonOutsideAgents } from './outside-agent-turns';
import { createDaemonProjectTurnTools } from './project-turn-tools';
import { createDaemonPairedCreateHooks } from './chat-host-paired-create';
import { createDaemonAgentSendCheck } from './chat-host-agent-send-check';
import { createDaemonChatAppWork } from './chat-host-app-work';
import {
  createDaemonChatCloseHooks,
  type DaemonChatCloseHooks,
} from './chat-host-close-hooks';
import { createDaemonChatCloseLocalSteps } from './chat-host-close-no-app';
import {
  DAEMON_CHAT_HOST_SEAMS,
  type DaemonChatHostSeams,
  createDaemonChatHostFactory,
} from './chat-host';
import {
  daemonBotHome,
  daemonChatFileRoots,
  daemonChatTurnCwd,
} from './chat-host-file-roots';
import type { ReadOrgMemoryCustody } from './chat-host-org-memory';
import { createDaemonChatTurnEnd } from './chat-host-messaging';
import { stopUnconfirmed } from './chat-host-turn-cancel-stop';
import {
  createDaemonChatTurnAttempts,
  type DelegateSent,
  type DaemonChatTurnAttempts,
} from './chat-turn-launch';
import {
  createDaemonChatSplitLockReader,
  registerDaemonChatSplitLock,
} from './chat-turn-split-lock';
import {
  createDaemonChatTurnFacts,
  createDaemonHostedClaudeFacts,
  delegatePayerNow,
  createOwnClaudeKeyReader,
  createSettingsClaudeFolderReader,
  createSettingsSignInTokenReader,
  ownSignInPays,
  ownSignInPaysTurn,
} from './chat-turn-facts';
import {
  createMainHostedDelegation,
  type MainHostedDelegation,
  type MainHostedParentSignIn,
} from './main-hosted-delegation';
import { createApprovalRuleRevisions } from '@canopy/core-runtime/node/agent/approvals';
import { daemonVoiceServices } from './voice-model';
import {
  createDaemonChatMainHosted,
  mainHostedLeaseActive,
  watchMainHostedLeases,
  watchMainHostedOwner,
  type DaemonChatMainHosted,
  type MainHostedLeases,
} from './chat-turn-main-hosted';
import {
  checkRemotePairing,
  remoteDevicePaired,
  remoteFullWindow,
  remotePairingStatus,
} from './chat-turn-remote-pairing';
import {
  createClaudeSetupCheck,
  type ClaudeSetupCheck,
} from './claude-setup-check';
import { createDaemonClaudePlugins } from './agent-claude-plugins';
import {
  createDaemonTurnMcpLeases,
  type DaemonTurnMcp,
} from './agent-turn-mcp-leases';
import {
  createDaemonToolSignIns,
  toolSignInPayerOf,
  type DaemonToolSignIns,
} from './chat-turn-tool-sign-in';
import {
  createDaemonTurnCapabilities,
  type OpenCodeTurnSources,
  type TurnMcpTrialCapabilities,
} from './agent-turn-capabilities';
import { readProviderConfig as readOpenCodeSettings } from './opencode-runtime-probe';
import { bindSettingsEnvironment } from './chat-turn-settings-environment';
import { createCodexTurnBuilder } from './codex-compat-build';
import {
  createDaemonChatTurnHandoffs,
  type DaemonChatForeground,
} from './chat-turn-handoff';
import {
  createDaemonClaudeTurnSetup,
  type DaemonClaudeTurnSetupOptions,
} from './chat-turn-claude-setup';
import { readDaemonTurnProject } from './chat-turn-instructions';
import { createDaemonSettingsVariables } from './agent-settings-variables';
import { createDaemonStoredApprovalModes } from './agent-turn-approval-mode';
import {
  createDaemonChatTurnAudit,
  daemonChatTurnAudit,
} from './chat-turn-run-audit';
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
  DAEMON_CHAT_INGEST_MODULE,
  DAEMON_CHAT_INGEST_PEER_GRANTS,
} from './chat-host-ingest';
import { createDaemonSafetyNotices } from './chat-host-approval-receipt';
import {
  DAEMON_CHAT_EVENTS_ALL_READ_GRANT,
  DAEMON_CHAT_EVENTS_PEER_GRANTS,
  isDaemonWorkflowChatScope,
} from './chat-host-events';
import { DaemonSubagentAdmissions } from './subagent-admission';
import {
  createDaemonDelegationParents,
  type DaemonDelegationParents,
  createDaemonParentDelegationPolicy,
  createDaemonToolDenyProbe,
  daemonChatSessionRules,
  daemonParentDelegationAdmitted,
  type DaemonParentCallDecision,
} from './daemon-parent-delegation';
import { normalizeTurnDefault } from './chat-turn-model-default';
import { createDelegateAgents } from './delegate-agents';
import { createDelegateToolRoutes } from './delegate-app-tools';
import { daemonChildApprovalMode } from './delegated-child-policy';
import { createDelegateFeeds } from './delegate-feed';
import { createDaemonChatLedgers } from './canopy-turn-ledger';
import {
  childSessionEnvironment,
  createDaemonChildSessions,
} from './delegated-child-sessions';
import { readOrganizationReceipts } from './organization-layer';
import {
  checksOtherCodexHome,
  createDaemonChildSignIn,
} from './delegated-child-sign-in';
import {
  createSignedInAccountReader,
  signedInAccountOf,
} from './chat-turn-expected-account';
import {
  createDaemonClaudeFolders,
  type DaemonClaudeFolder,
} from './claude-folder';
import { DaemonChildStage } from './delegated-child-stage';
import {
  daemonChildModel,
  daemonDelegatedChildren,
  daemonStoredApprovalMode,
} from './delegated-children';
import { createDaemonDelegationMessages } from './daemon-delegation-message';
import { createDaemonDelegationStops } from './daemon-delegation-stop';
import {
  createDaemonDelegationRevocation,
  type DaemonDelegationRevocation,
} from './daemon-delegation-revocation';
import { daemonSubagentPorts } from './subagent-delegations';
import { createDaemonDelegationChildRuns } from './delegation-child-runs';
import { parseWorkspaceContext } from '@canopy/protocol/workspace-context';
import { createDaemonChildPayments } from './delegated-child-payment';
import { createDaemonDelegatedSetupHint } from './delegated-setup-hint';
import { lazyDaemonDelegationWorkspaces } from './delegated-workspaces-lazy';
import { mayOpenWorkflowScope } from './chat-host-workflow-scopes';
import { createOrganizationAgentCheck } from './organization-layer';
import { createDaemonTurnAgents, isAgentModelId } from './chat-turn-agents';
import { createDaemonAgentTurnModule } from './agent-turn-runs';
import { createDesktopAgentTurns } from './desktop-agent-turns';
import {
  createDaemonSignInAttempts,
  DAEMON_SIGN_IN_OWNER_GRANTS,
  type DaemonSignInAttempts,
} from './sign-in-attempts';
import type {
  DaemonAppToolRunRequest,
  DaemonBotToolRunRequest,
} from './agent-app-tool-requests';
import type {
  DaemonShowFilesRequest,
  DaemonTurnCapabilitiesRequest,
} from './agent-interface-requests';
import { createDaemonAppChatToolSettings } from './app-chat-deferred-tools';
import { createDaemonBotTurnEnds } from './bots-turn-end';
import { daemonRunsBotMessage } from './bot-turn-place';
import {
  createDaemonBotAdmission,
  createDaemonBotModeNotices,
} from './bots-admission';
import type { BotToolSources } from '@canopy/core-runtime/node/bots/tool-check';
import { createBotAppChatToolSet } from './canopy-turn-bot-tools';
import { createDaemonBotCommandApproval } from './canopy-turn-bot-command';
import type { DaemonOwnedToolPorts } from './canopy-turn-owned-tools';
import {
  createCodexAppChatTools,
  type DaemonAppChatToolSets,
} from './app-chat-tools';
import { createDaemonWorkflowTurnFiles } from './chat-host-workflow-turn-files';
import {
  createWorkflowAssistantToolSet,
  getPipelineEditorSystemPrompt,
  WORKFLOW_FILE_READ_TOOL_NAME,
} from './workflow-assistant-turns';
import { createDaemonCanopyToolServer } from './canopy-tool-server';
import { createDaemonVisualImageRoots } from './canopy-turn-visual-tools';
import { createDaemonHomeMcpNames } from './agent-claude-home-mcp';
import {
  createDaemonTurnShell,
  createHelperNetworkEnvironment,
  withTurnShell,
  type DaemonTurnShell,
  type DaemonTurnShellAsk,
} from './turn-shell-environment';
import { createDaemonMcpServerRefusals } from './canopy-turn-deferred-tools';
import {
  createDaemonTurnToolReloads,
  type DaemonTurnToolReloads,
} from './turn-tool-reloads';
import { createDaemonCodexTurnToolRoutes } from './canopy-turn-codex-tools';
import { attachDaemonChatToolReloads } from './agent-turn-tool-reload-host';
import { createDaemonChatToolReloads } from './agent-turn-tool-reload';
import { daemonClaudeKeptSessions } from './agent-claude-kept-sessions';
import {
  createDaemonHelperHost,
  type DaemonHelperHost,
  type BrokeredHelperBinding,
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
  CORE_REMOTE_CONTROL_HOST_GRANTS,
  LIVE_SHARE_TRANSCRIPT_GRANTS,
  SESSION_EVENTS_OWNER,
  type WorkerPipelineOwnerRequest,
} from '@canopy/protocol/canopy-core';
import { createDaemonLiveShareHostModules } from './live-share-host';
import {
  createDaemonRemoteControlHost,
  remoteDeviceProjects,
  logRelayWarning,
  remoteControlRelayEnabled,
  type DaemonRemoteControlHost,
} from './remote-control-host';
import type { RemoteControlRelayChecks } from '@canopy/core-runtime/node/remote-control-host/relay-session';
import type { RemoteDeviceChats } from './remote-device-chat';
import { createRemoteDeviceReplacedValues } from './remote-device-replaced-values';
import { createDaemonRemoteDeviceFileReadSource } from './remote-device-file-read';
import { createDaemonLiveShareChatSource } from './live-share-transcript-chats';
import {
  createLiveShareCommentStore,
  createLiveShareQuotes,
} from '@canopy/core-runtime/node/live-share';
import { noChatSecretSaved } from '@canopy/core-runtime/node/agent/secrets';
import type { TurnLaunchReferencePort } from '@canopy/core-runtime/node/agent/turns';
import {
  createRefusingDaemonAgentRunWorkers,
  type DaemonAgentRunWorkers,
} from './chat-host-turns';
import { createDaemonOperationLedgerFailures } from './operation-ledger-health';
import { createDaemonExecutionSampleFailures } from './execution-health';
import { ownProgramReplaced } from './replaced-program';
import {
  isDaemonLeaseBoundOperation,
  isDaemonSameKeyFencedOperation,
} from './route-registry';
import {
  createDaemonTerminalSettingsModule,
  DAEMON_TERMINAL_SETTINGS_CALLER_GRANTS,
} from './terminal-settings-module';

const HEALTH = 'core.runtime.health.get';
const DAEMON_MAX_LIVE_CLIENTS = 96;
const CLOSE_ATTEMPTS = 5;
const CLOSE_BACKOFF_MS = 100;
const GIT_PROBE_TIMEOUT_MS = 30_000;
const GITHUB_LOGIN_READ_TIMEOUT_MS = 15_000;
const CODEX_FORK_ENVIRONMENT_TIMEOUT_MS = 15_000;

const REPOSITORY_PROBE_TIMEOUT_MS = 30_000;

const MEMORY_DESKTOP_PEER_WRITE_GRANTS: Readonly<
  CanopyCallerDescriptor['grants']
> = [...CORE_MEMORY_SNAPSHOT_RESTORE_CALLER_GRANTS, MEMORY_SYNC_GRANT];
const GITHUB_REPOSITORIES_PEER_GRANTS: Readonly<
  CanopyCallerDescriptor['grants']
> = [CORE_INTEGRATION_GITHUB_REPOSITORIES_GRANT];
const GITHUB_CLI_STATUS_PEER_GRANTS: Readonly<
  CanopyCallerDescriptor['grants']
> = [CORE_INTEGRATION_GITHUB_CLI_STATUS_GRANT];
const INTEGRATION_CONNECTIONS_PEER_GRANTS: Readonly<
  CanopyCallerDescriptor['grants']
> = [CORE_INTEGRATION_CONNECTIONS_PEER_GRANT];
const SESSION_SNAPSHOT_PEER_GRANTS: Readonly<CanopyCallerDescriptor['grants']> =
  [SESSION_SNAPSHOT_GRANT];
const CODEX_SPEED_PEER_GRANTS: Readonly<CanopyCallerDescriptor['grants']> = [
  CODEX_SPEED_HOST_GRANT,
];

const DAEMON_SKILL_PEER_CALLER_GRANTS: Readonly<
  CanopyCallerDescriptor['grants']
> = [...DAEMON_SKILL_LIST_CALLER_GRANTS, SKILL_HOST_PEER_GRANT];

const ACCOUNT_PROXY_PEER_GRANTS: Readonly<CanopyCallerDescriptor['grants']> = [
  ...CORE_INTEGRATION_ACCOUNT_PROXY_SESSION_ACCOUNTS_CALLER_GRANTS,
  ACCOUNT_PROXY_DESKTOP_GRANT,
];

function uniqueGrants(
  grants: readonly CanopyCallerDescriptor['grants'][number][],
): CanopyCallerDescriptor['grants'] {
  return [...new Set(grants)];
}

function receivesCloudAccountSignIn({
  window,
}: Pick<CanopyControlConnectionIdentity, 'window'>): boolean {
  return window === null;
}

export function connectionCaller(
  { connectionId, lease, peer, window }: CanopyControlConnectionIdentity,
  authorityId: string,
  w5Grants: Readonly<CanopyCallerDescriptor['grants']>,
  terminalGrants: Readonly<CanopyCallerDescriptor['grants']>,
  scriptGrants: Readonly<CanopyCallerDescriptor['grants']>,
  pipelineGrants: Readonly<CanopyCallerDescriptor['grants']>,
  executionGrants: Readonly<CanopyCallerDescriptor['grants']>,
  operationGrants: Readonly<CanopyCallerDescriptor['grants']>,
  definitionGrants: Readonly<CanopyCallerDescriptor['grants']>,
  cloudAccountGrants: Readonly<CanopyCallerDescriptor['grants']>,
  preferenceGrants: Readonly<CanopyCallerDescriptor['grants']>,
  hookPauseGrants: Readonly<CanopyCallerDescriptor['grants']>,
  hookSettingsGrants: Readonly<CanopyCallerDescriptor['grants']>,
  annotationWriteGrants: Readonly<CanopyCallerDescriptor['grants']> = [],
  chatReadGrants: Readonly<CanopyCallerDescriptor['grants']> = [],
  chatTurnFrameGrants: Readonly<CanopyCallerDescriptor['grants']> = [],
  retentionGrants: Readonly<CanopyCallerDescriptor['grants']> = [],
  workspaceInstructionsWriteGrants: Readonly<
    CanopyCallerDescriptor['grants']
  > = [],
  sharedCloudGrants: Readonly<CanopyCallerDescriptor['grants']> = [],
  pluginDefaultsGrants: Readonly<CanopyCallerDescriptor['grants']> = [],
  chatSearchGrants: Readonly<CanopyCallerDescriptor['grants']> = [],
  chatLifecycleGrants: Readonly<CanopyCallerDescriptor['grants']> = [],
  repositoryAddGrants: Readonly<CanopyCallerDescriptor['grants']> = [],
  coworkSettingsGrants: Readonly<CanopyCallerDescriptor['grants']> = [],
  hookConfigGrants: Readonly<CanopyCallerDescriptor['grants']> = [],
  configUpdateGrants: Readonly<CanopyCallerDescriptor['grants']> = [],
  chatEventsPeerGrants: Readonly<CanopyCallerDescriptor['grants']> = [],
  catalogCacheGrants: Readonly<CanopyCallerDescriptor['grants']> = [],
  terminalSettingsGrants: Readonly<CanopyCallerDescriptor['grants']> = [],
  collectionSharedGrants: Readonly<CanopyCallerDescriptor['grants']> = [],
  claudeModsGrants: Readonly<CanopyCallerDescriptor['grants']> = [],
  telemetrySharingGrants: Readonly<CanopyCallerDescriptor['grants']> = [],
  featureFlagGrants: {
    readonly read: Readonly<CanopyCallerDescriptor['grants']>;
    readonly desktop: Readonly<CanopyCallerDescriptor['grants']>;
  } = { read: [], desktop: [] },
  executionReadGrants: Readonly<CanopyCallerDescriptor['grants']> = [],
  vaultSeedGrants: Readonly<CanopyCallerDescriptor['grants']> = [],
  modelGatewayCustodyGrants: Readonly<CanopyCallerDescriptor['grants']> = [],
  mcpOAuthGrants: Readonly<CanopyCallerDescriptor['grants']> = [],
  mcpServerExecutionReadGrants: Readonly<CanopyCallerDescriptor['grants']> = [],
  copilotConnectionGrants: Readonly<CanopyCallerDescriptor['grants']> = [],
  runtimeStopGrants: Readonly<CanopyCallerDescriptor['grants']> = [],
  claudeWorkerReadGrants: Readonly<CanopyCallerDescriptor['grants']> = [],
): CanopyCallerDescriptor {
  const archivePeerGrants: CanopyCallerDescriptor['grants'] =
    peer && window === null
      ? [
          ...CORE_ARCHIVE_LIST_CALLER_GRANTS,
          ARCHIVE_STORAGE_GRANT,
          ...CORE_ARCHIVE_WRITE_CALLER_GRANTS,
        ]
      : [];
  return {
    principalId: CANOPY_DAEMON_LEASED_PRINCIPAL_ID,
    clientInstanceId: lease?.clientInstanceId ?? connectionId,
    authorityId,
    interfaceKind: lease?.interfaceKind ?? 'daemon',
    grants: uniqueGrants([
      'core.runtime.read',
      'core.client.manage',
      CORE_CLIENT_WINDOW_GRANTS.issue,
      'core.vault.read',
      'core.integration.write',
      ...(peer && window === null ? SESSION_SNAPSHOT_PEER_GRANTS : []),
      ...(peer && window === null
        ? ([
            CORE_INTEGRATION_LINEAR_ISSUES_SEARCH_GRANT,
            CORE_INTEGRATION_ISSUE_TRACKER_READ_GRANT,
            LINEAR_CREDENTIAL_WRITE_GRANT,
            CORE_INTEGRATION_ISSUE_TRACKER_CREDENTIAL_WRITE_GRANT,
          ] as const)
        : []),
      'worker.filesystem.read',
      'worker.filesystem.write',
      WORKER_GIT_GRANTS.read,
      ...(peer && window === null ? [WORKER_GIT_GRANTS.write] : []),
      ...(peer && window === null ? [WORKER_GIT_GRANTS.bridgeOrigin] : []),
      ...(peer && window === null
        ? (['worker.filesystem.bridgeOrigin'] as const)
        : []),
      ...(peer && window === null
        ? [WORKER_FILESYSTEM_PATH_PREVIEW_GRANT]
        : []),
      ...(peer && window === null ? [WORKER_GIT_GRANTS.worktreeWrite] : []),
      ...(peer && window === null ? hookPauseGrants : []),
      ...(peer && window === null ? hookSettingsGrants : []),
      ...(peer && window === null ? terminalSettingsGrants : []),
      ...(peer && window === null ? hookConfigGrants : []),
      ...(peer && window === null ? retentionGrants : []),
      ...(peer && window === null ? repositoryAddGrants : []),
      ...(peer && window === null ? coworkSettingsGrants : []),
      ...(peer && window === null ? catalogCacheGrants : []),
      ...(peer && window === null ? pluginDefaultsGrants : []),
      ...(peer && window === null ? configUpdateGrants : []),
      ...(peer && window === null ? telemetrySharingGrants : []),
      ...(peer && window === null && preferenceGrants.length > 0
        ? DAEMON_USAGE_DATA_POLICY_CALLER_GRANTS
        : []),
      ...(peer && window === null && preferenceGrants.length > 0
        ? DAEMON_MODEL_GATEWAY_DEVICE_USE_CALLER_GRANTS
        : []),
      ...CORE_PLAN_DETECTED_CALLER_GRANTS,
      ...(peer && window === null
        ? CORE_PLAN_DETECTED_WRITE_CALLER_GRANTS
        : []),
      ...(peer && window === null ? CORE_WORKTREE_READ_CALLER_GRANTS : []),
      ...(peer && window === null ? CORE_SUMMARY_WRITE_CALLER_GRANTS : []),
      ...(peer && window === null
        ? [destructiveJournal.W5_DESTRUCTIVE_JOURNAL_GRANTS.read]
        : []),
      ...(peer && window === null ? CORE_WORKTREE_ACTIVITY_CALLER_GRANTS : []),
      ...(peer && window === null ? CORE_ACTIVITY_CALLER_GRANTS : []),
      ...(peer && window === null ? CORE_CLONE_JOB_CALLER_GRANTS : []),
      ...(peer && window === null ? CORE_PANEL_LAYOUT_CALLER_GRANTS : []),
      ...(peer && window === null ? CORE_SCRIPT_ACTIONS_CALLER_GRANTS : []),
      ...(peer && window === null
        ? CORE_WORKSPACE_LOCAL_REPOSITORY_CALLER_GRANTS
        : []),
      CORE_PULL_REQUEST_GRANTS.read,
      ...(peer && window === null
        ? [
            CORE_PULL_REQUEST_GRANTS.lifecycleWrite,
            CORE_PULL_REQUEST_GRANTS.write,
          ]
        : []),
      ...(peer && window === null ? GITHUB_REPOSITORIES_PEER_GRANTS : []),
      ...(peer && window === null ? GITHUB_CLI_STATUS_PEER_GRANTS : []),
      ...(peer && window === null ? INTEGRATION_CONNECTIONS_PEER_GRANTS : []),
      ...terminalGrants,
      ...scriptGrants,
      ...CORE_WORKSPACE_INSTRUCTIONS_CALLER_GRANTS,
      ...(peer && window === null ? workspaceInstructionsWriteGrants : []),
      ...CORE_INITIATED_WORK_SOURCE_CALLER_GRANTS,
      ...(peer && window === null ? CORE_HOOK_RUN_CALLER_GRANTS : []),
      ...(peer && window === null ? CORE_PIPELINE_PROJECT_CALLER_GRANTS : []),
      ...CORE_ANNOTATION_READ_CALLER_GRANTS,
      ...(peer && window === null ? CORE_PIPELINE_PACKAGE_CALLER_GRANTS : []),
      ...(peer && window === null
        ? Object.values(PIPELINE_PREFERENCE_GRANTS)
        : []),
      ...archivePeerGrants,
      ...(peer && window === null ? CORE_COST_READ_CALLER_GRANTS : []),
      ...(peer && window === null ? CORE_LEDGER_STORE_CALLER_GRANTS : []),
      ...(peer && window === null ? CORE_LEDGER_CALLER_GRANTS : []),
      ...(peer && window === null
        ? ([INSTALLED_ITEM_HOST_GRANT] as const)
        : []),
      ...(peer && window === null
        ? [
            ...CORE_OBSERVABILITY_READ_CALLER_GRANTS,
            ...CORE_OBSERVABILITY_DIAGNOSTICS_CALLER_GRANTS,
          ]
        : []),
      ...(peer && window === null ? CORE_REVIEW_READ_CALLER_GRANTS : []),
      ...(peer && window === null ? CORE_REVIEW_WRITE_CALLER_GRANTS : []),
      ...(peer && window === null ? annotationWriteGrants : []),
      CATALOG_GRANTS.read,
      ...(peer && window === null ? [MCP_REMOVAL_GRANT] : []),
      ...(peer && window === null ? DAEMON_MCP_SERVER_WRITE_CALLER_GRANTS : []),
      ...(peer && window === null
        ? [CATALOG_GRANTS.mcpAccountRead, CATALOG_GRANTS.mcpAccountWrite]
        : []),
      ...(peer && window === null ? sharedCloudGrants : []),
      ...(peer && window === null
        ? [LIVE_SHARE_HOST_GRANTS.owner, LIVE_SHARE_HOST_GRANTS.transport]
        : []),
      ...(peer && window === null
        ? [LIVE_SHARE_COMMENT_GRANTS.owner, LIVE_SHARE_COMMENT_GRANTS.transport]
        : []),
      ...(peer && window === null
        ? [LIVE_SHARE_TRANSCRIPT_GRANTS.transport]
        : []),
      ...(peer && window === null
        ? [CORE_REMOTE_CONTROL_HOST_GRANTS.appName]
        : []),
      ...(!peer && window === null
        ? [
            CORE_REMOTE_CONTROL_HOST_GRANTS.setup,
            CORE_PROVIDER_SIGN_IN_GRANT,
            ...CORE_AUTOMATION_SCHEDULE_READ_CALLER_GRANTS,
          ]
        : []),
      ...(window === null
        ? [
            MCP_PROVIDER_CONNECTOR_READ_GRANT,
            CORE_MODEL_HARNESS_ASSIGNMENTS_READ_GRANT,
            ...mcpServerExecutionReadGrants,
            ...claudeWorkerReadGrants,
          ]
        : []),
      ...(peer && window === null ? [MCP_HARNESS_INSTALL_GRANT] : []),
      ...(peer && window === null
        ? [CORE_CATALOG_INVOCABLE_INVENTORY_GRANT]
        : []),
      ...(peer && window === null ? [CORE_CATALOG_PACKAGE_ANALYSIS_GRANT] : []),
      ...(peer && window === null ? claudeModsGrants : []),
      ...featureFlagGrants.read,
      ...(peer && window === null ? featureFlagGrants.desktop : []),
      ...(peer && window === null ? executionReadGrants : []),
      ...(peer && window === null ? vaultSeedGrants : []),
      ...(peer && window === null ? modelGatewayCustodyGrants : []),
      ...(peer && window === null ? mcpOAuthGrants : []),
      ...(peer && window === null ? copilotConnectionGrants : []),
      ...(peer && window === null ? runtimeStopGrants : []),
      ...(peer && window === null
        ? [
            CATALOG_COLLECTION_STORE_GRANT,
            ...collectionSharedGrants,
            'core.integration.star' as const,
            CORE_PROVIDER_AUTH_GRANT,
          ]
        : []),
      ...(peer && window === null
        ? [
            CORE_MODEL_HARNESS_OVERRIDES_GRANT,
            ...DAEMON_NOTIFICATION_CALLER_GRANTS,
            ...DAEMON_FEEDBACK_CALLER_GRANTS,
          ]
        : []),
      ...(peer && window === null
        ? ([
            AUTOMATION_STORE_GRANT,
            AUTOMATION_MANAGE_GRANT,
            WATCHER_STORE_GRANT,
            CORE_INITIATED_WORK_WATCHER_GRANTS.read,
            CORE_INITIATED_WORK_WATCHER_GRANTS.write,
            CHAT_PLUGIN_WRITE_GRANT,
            ...CORE_AUTOMATION_RUN_READ_CALLER_GRANTS,
          ] as const)
        : []),
      ...(peer && window === null ? [CORE_MODEL_GATEWAY_CATALOG_GRANT] : []),
      ...(peer && window === null ? [CORE_OLLAMA_GRANT] : []),
      ...(peer && window === null ? [CORE_CURSOR_CONNECTION_GRANT] : []),
      ...(peer && window === null ? [CORE_OPENCODE_GRANT] : []),
      ...(peer && window === null ? DAEMON_SPEECH_MODEL_CALLER_GRANTS : []),
      ...(peer && window === null ? CORE_AGENT_DEFINITIONS_CALLER_GRANTS : []),
      ...(peer && window === null ? CORE_AGENT_SHARING_CALLER_GRANTS : []),
      ...(peer && window === null
        ? CORE_AGENT_DEFERRED_TOOLS_CALLER_GRANTS
        : []),
      ...(peer && window === null ? [AGENT_SECRET_HOST_GRANT] : []),
      ...(peer && window === null ? daemonUsageLimitedChats.callerGrants : []),
      ...(peer && window === null ? CORE_AGENT_PROCESS_PIDS_CALLER_GRANTS : []),
      ...(peer && window === null ? CLAUDE_TERMINAL_CALLER_GRANTS : []),
      ...(peer && window === null ? CODEX_SPEED_PEER_GRANTS : []),
      ...(peer && window === null ? daemonCodexSeeds.callerGrants : []),
      ...(peer && window === null
        ? daemonClaudeWorkerRuntime.callerGrants
        : []),
      ...(peer && window === null ? daemonCommandSpools.callerGrants : []),
      ...(peer && window === null ? daemonSkillSuggestions.callerGrants : []),
      ...(peer && window === null
        ? CORE_PULL_REQUEST_WATCH_LEDGER_CALLER_GRANTS
        : []),
      ...(peer && window === null
        ? CORE_PULL_REQUEST_SPLIT_MAP_CALLER_GRANTS
        : []),
      ...(peer && window === null
        ? CORE_PULL_REQUEST_COMMIT_MESSAGES_CALLER_GRANTS
        : []),
      ...(peer && window === null
        ? CORE_WORKTREE_BRANCH_NAMING_CALLER_GRANTS
        : []),
      ...(peer && window === null
        ? CORE_CHAT_HANDOFF_SUMMARY_CALLER_GRANTS
        : []),
      ...(peer && window === null ? CORE_CHAT_CODEX_THREAD_CALLER_GRANTS : []),
      ...(peer && window === null
        ? CORE_PULL_REQUEST_SPLIT_WORKFLOW_CALLER_GRANTS
        : []),
      ...(peer && window === null
        ? [
            ...CORE_WORKTREE_DISCARD_DESCRIBE_CALLER_GRANTS,
            ...CORE_WORKTREE_DISCARD_EXECUTE_CALLER_GRANTS,
          ]
        : []),
      ...(peer && window === null ? ACCOUNT_PROXY_PEER_GRANTS : []),
      ...(peer && window === null
        ? CORE_WORKSPACE_SPLIT_TEMPORARY_APPROVAL_CALLER_GRANTS
        : []),
      ...(peer && window === null
        ? CORE_PULL_REQUEST_WORKTREE_STATUS_CALLER_GRANTS
        : []),
      ...(peer && window === null
        ? CORE_WORKTREE_REMOVAL_ADMISSION_CALLER_GRANTS
        : []),
      ...(peer && window === null
        ? [CORE_WORKSPACE_EXTERNAL_PROJECT_LEDGER_GRANTS.host]
        : []),
      ...(peer && window === null
        ? CORE_WORKSPACE_EXTERNAL_PROJECT_DISCOVERY_CALLER_GRANTS
        : []),
      ...(peer && window === null
        ? [CORE_WORKSPACE_FOREIGN_ACTIVITY_GRANTS.host]
        : []),
      ...(peer && window === null
        ? CORE_WORKSPACE_PERSONAL_UPGRADE_CONVERSION_CALLER_GRANTS
        : []),
      ...(peer && window === null
        ? CORE_PULL_REQUEST_POLLER_CALLER_GRANTS
        : []),
      ...(peer && window === null
        ? [...WORKER_AGENT_PROVIDERS_CALLER_GRANTS, ANTIGRAVITY_RUNTIME_GRANT]
        : []),
      ...(peer && window === null ? [WORKER_AGENT_PROVIDER_USAGE_GRANT] : []),
      ...(peer && window === null
        ? [WORKER_AGENT_COPILOT_CONNECTION_GRANT]
        : []),
      ...(peer && window === null
        ? WORKER_AGENT_PROVIDER_REGISTRY_PUBLISHER_GRANTS
        : []),
      ...(peer && window === null
        ? [
            WORKER_AGENT_GRANTS.usageRead,
            BOT_GMAIL_GRANT,
            WORKER_AGENT_USAGE_LOCK_GRANT,
            WORKER_AGENT_USAGE_LIMITS_PUBLISH_GRANT,
          ]
        : []),
      ...(peer && window === null ? [WORKER_SHARED_ARTIFACT_GRANTS.read] : []),
      ...(peer && window === null ? DAEMON_MCP_PROXY_PEER_CALLER_GRANTS : []),
      ...(peer && window === null
        ? DAEMON_LIVE_ARTIFACT_PEER_CALLER_GRANTS
        : []),
      ...(peer && window === null
        ? [
            CATALOG_GRANTS.write,
            CATALOG_READ_SELECTION_PEER_GRANT,
            DAEMON_RECOMMENDED_CONNECTORS_PEER_GRANT,
            ...CORE_CATALOG_PLUGIN_WRITE_CALLER_GRANTS,
          ]
        : []),
      ...(peer && window === null
        ? [...CORE_MEMORY_MAINTENANCE_READ_CALLER_GRANTS]
        : []),
      ...(peer && window === null ? DAEMON_SKILL_PEER_CALLER_GRANTS : []),
      ...(peer && window === null
        ? [...CORE_APPROVAL_RULES_CALLER_GRANTS]
        : []),
      ...(peer && window === null ? [...CORE_MEMORY_IMPORT_CALLER_GRANTS] : []),
      ...(peer && window === null ? [...DAEMON_CONFIG_READ_CALLER_GRANTS] : []),
      ...(peer && window === null
        ? CORE_MANAGED_DELEGATION_CONTROL_CALLER_GRANTS
        : []),
      ...(peer && window === null
        ? [...CORE_PIPELINE_EXECUTION_CALLER_GRANTS]
        : []),
      ...(peer && window === null
        ? [...CORE_MEMORY_EXPLORER_CALLER_GRANTS]
        : []),
      ...(peer && window === null
        ? [...CORE_MEMORY_CONSOLIDATION_STATUS_CALLER_GRANTS]
        : []),
      ...(peer && window === null ? MEMORY_DESKTOP_PEER_WRITE_GRANTS : []),
      ...(peer && window === null ? [...CORE_MEMORY_TOOLS_CALLER_GRANTS] : []),
      ...(peer && window === null
        ? [...CORE_MEMORY_CONSOLIDATION_RUN_CALLER_GRANTS]
        : []),
      ...(peer && window === null
        ? [...CORE_BOTS_PEER_CALLER_GRANTS, ...CORE_BOTS_B2_PEER_CALLER_GRANTS]
        : []),
      ...(peer && window === null
        ? [...CORE_DELEGATION_READ_CALLER_GRANTS]
        : []),
      ...(peer && window === null
        ? [
            ...CORE_WORKSPACE_ITEMS_WRITE_CALLER_GRANTS,
            ...CORE_WORKSPACE_PROMPT_FILE_CALLER_GRANTS,
            ...CORE_WORKSPACE_CONTEXT_CALLER_GRANTS,
          ]
        : []),
      ...pipelineGrants,
      ...executionGrants,
      ...operationGrants,
      ...definitionGrants,
      ...cloudAccountGrants.filter((grant) =>
        grant === CLOUD_ACCOUNT_TRUSTED_CONNECTION_GRANT
          ? peer && window === null
          : grant === CLOUD_ACCOUNT_SIGN_IN_GRANT
            ? receivesCloudAccountSignIn({ window })
            : true,
      ),
      ...preferenceGrants,
      ...chatReadGrants,
      ...(peer && window === null ? chatSearchGrants : []),
      ...(peer && window === null ? chatTurnFrameGrants : []),
      ...(peer && window === null ? chatLifecycleGrants : []),
      ...(peer && window === null ? chatEventsPeerGrants : []),
      ...w5Grants,
      ...(peer && window === null
        ? ([
            CORE_APPROVAL_PENDING_GRANTS.host,
            CORE_APPROVAL_PENDING_GRANTS.read,
            CORE_APPROVAL_PENDING_GRANTS.respond,
          ] as const)
        : []),
    ]),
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

function chatReadScopeRefusal(
  params: unknown,
  authorityId: string,
  workspaceOnly = false,
  grants?: unknown,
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
  if (
    typeof worktreeId === 'string' &&
    mayOpenWorkflowScope({ projectId: workspaceId, worktreeId }, grants)
  )
    return undefined;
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

const DAEMON_CHAT_ARCHIVE_GET = 'core.chat.archive.get';
const flatChatReadScope = (params: unknown): unknown => ({
  scope: {
    workspaceId: ownField(params, 'projectId'),
    worktreeId: ownField(params, 'worktreeId'),
  },
});

function chatEventsScopeRefusal(
  params: unknown,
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
  if (
    isDaemonWorkflowChatScope(projectId, worktreeId) &&
    !mayOpenWorkflowScope({ projectId, worktreeId }, grants)
  )
    return new CanopyOperationError({
      kind: 'permission_denied',
      message: 'Workflow assistant chats are not read here.',
      retry: { kind: 'never' },
    });
  return undefined;
}

export function guardChatTransferPeer(module: RuntimeModule): RuntimeModule {
  const refused = (): CanopyOperationError =>
    new CanopyOperationError({
      kind: 'capability_unavailable',
      message: 'Chat transfers are available only to this desktop.',
      retry: { kind: 'never' },
    });
  const wrap = <Rest extends unknown[], Result>(
    handlers: Readonly<
      Record<string, (params: unknown, ...rest: Rest) => Result>
    >,
  ): Record<string, (params: unknown, ...rest: Rest) => Result> =>
    Object.fromEntries(
      Object.entries(handlers).map(([name, handler]) => [
        name,
        (params: unknown, ...rest: Rest): Result => {
          const grants = ownField(ownField(rest[0], 'caller'), 'grants');
          if (
            !Array.isArray(grants) ||
            !grants.includes(CLOUD_ACCOUNT_TRUSTED_CONNECTION_GRANT)
          )
            throw refused();
          return handler(params, ...rest);
        },
      ]),
    );
  return {
    ...module,
    handlers: {
      queries: wrap(module.handlers.queries),
      instructions: wrap(module.handlers.instructions),
      streams: wrap(module.handlers.streams),
    },
  };
}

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
                  : name === 'core.chat.transientRetry.snapshot.get' &&
                      ownField(params, 'scope') === undefined
                    ? chatEventsScopeRefusal({ scope: 'all' }, grants)
                    : chatReadScopeRefusal(
                        name === DAEMON_CHAT_ARCHIVE_GET ||
                          name === 'core.chat.history.archive.get' ||
                          name === 'core.chat.archives.list' ||
                          name === 'core.chat.history.list'
                          ? flatChatReadScope(params)
                          : params,
                        authorityId,
                        name === 'core.chat.locate' ||
                          name === 'core.chat.history.archive.get',
                        grants,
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

function logSubagentAdmissionError(error: unknown, context: string): void {
  const code: unknown =
    error instanceof CanopyOperationError
      ? error.payload.code
      : typeof error === 'object' && error !== null
        ? Reflect.get(error, 'code')
        : undefined;
  const kind = error instanceof Error ? error.name : typeof error;
  process.stderr.write(
    `[core-daemon] ${context} refused (${kind}${typeof code === 'string' ? `: ${code.slice(0, 96)}` : ''})\n`,
  );
}

export function ownerConnectionCaller(
  { connectionId, lease }: CanopyControlConnectionIdentity,
  authorityId: string,
  pipelineOwnerGrants: Readonly<CanopyCallerDescriptor['grants']>,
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
      MUTATION_FENCE_GRANTS.publish,
      destructiveJournal.W5_DESTRUCTIVE_JOURNAL_GRANTS.write,
      ...CORE_MANAGED_DELEGATION_HOST_OWNER_GRANTS,
      ...pipelineOwnerGrants,
      ...preferenceOwnerGrants,
      ...CORE_MEMORY_CHATS_LEARN_OWNER_GRANTS,
      CORE_HOOK_QUEUE_GRANTS.owner,
      ...CORE_BOTS_OWNER_GRANTS,
      ...CORE_BOTS_B2_OWNER_GRANTS,
      ...CORE_BOTS_ARCHIVE_OWNER_GRANTS,
      ...CORE_BOTS_SHARED_UPDATES_OWNER_GRANTS,
      ...CORE_BOTS_SHARE_OWNER_GRANTS,
      ...CORE_BOTS_WORK_OWNER_GRANTS,
      ...CORE_BOTS_DECISIONS_OWNER_GRANTS,
    ],
  };
}

export function daemonDispatchTagPrincipal(
  identity: CanopyControlConnectionIdentity,
): string | undefined {
  return identity.peer && !identity.window
    ? DESKTOP_DISPATCH_TAG_PRINCIPAL
    : undefined;
}

export async function daemonVaultProtectionState(
  vault: Pick<DaemonVault, 'repository' | 'probeKeyIfDue'>,
): Promise<string> {
  const repository = await vault.repository();
  const state = repository.status().protection.state;
  if (state === 'available') return state;
  await vault.probeKeyIfDue();
  return (await vault.repository()).status().protection.state;
}

export const DAEMON_PEER_WORKTREE_WRITE_OPERATIONS: readonly string[] = [
  ...W5_HOSTED_HOOK_PAUSE_OPERATIONS,
  ...W5_HOSTED_WORKTREE_SETTINGS_OPERATIONS,
  ...W5_HOSTED_BRANCH_RENAME_OPERATIONS,
  ...W5_HOSTED_WORKTREE_REPAIR_OPERATIONS,
  ...W5_HOSTED_WORKTREE_REPO_MEMBERSHIP_OPERATIONS,
  ...W5_HOSTED_WORKTREE_CREATE_OPERATIONS,
  'core.worktree.archive',
  'core.worktree.delete',
  ...DAEMON_WORKTREE_SETUP_OPERATIONS,
  ...destructiveJournal.W5_DESTRUCTIVE_JOURNAL_WRITE_OPERATIONS,
  'core.worktree.summary.refresh',
  'core.worktree.summary.schedule',
  'core.worktree.summary.cancel',
  'core.worktree.discard.describe',
  'core.worktree.discard',
  'core.worktree.branchNaming.run',
  ...CORE_WORKTREE_RECOVERY_INSTRUCTION_OPERATIONS,
];
const DAEMON_HOOK_PAUSE_CALLER_GRANTS: Readonly<
  CanopyCallerDescriptor['grants']
> = ['core.worktree.write'];

export class DaemonWorktreeWriteAllowListError extends Error {
  override readonly name = 'DaemonWorktreeWriteAllowListError';

  constructor(readonly operations: readonly string[]) {
    super(
      `The daemon composes worktree writes outside the peer allow-list: ${operations.join(', ')}`,
    );
  }
}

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

function gitFenceOperation(options: {
  operation: string;
  cleanup?: { rollbackCreated?: boolean };
}): string {
  const { operation, cleanup } = options;
  if (operation === 'worker.git.worktree.remove' && cleanup?.rollbackCreated)
    return 'worker.git.worktree.add';
  if (operation === 'worker.git.worktree.prune')
    return 'worker.git.branch.delete';
  return operation;
}

export function refuseUnroutedWorktreeLifecycle(
  operation: string,
  cleanup?: { repository: string; expectedCheckoutName?: string },
): void {
  if (
    (operation === 'worker.git.worktree.remove' ||
      operation === 'worker.git.worktree.prune') &&
    (!cleanup ||
      !isAbsolute(cleanup.repository) ||
      (operation === 'worker.git.worktree.remove') !==
        (cleanup.expectedCheckoutName !== undefined))
  )
    throw new CanopyOperationError({
      kind: 'permission_denied',
      message: 'This worktree change is unavailable on this host.',
      retry: { kind: 'never' },
    });
}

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

interface DaemonWorkspaceReads {
  readonly options: CoreWorkspaceReadsOptions;
  readonly loader: CoreWorkspaceReadsLoader;
}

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

function daemonW5Modules(
  w5: DaemonW5Host,
  dataRoot: string,
  git: GitRepositoryReader,
  os: PlatformOperatingSystem,
  authorityId: string,
  guard: RuntimeInstructionGuard,
  onUpdateScripts?: W5HostedMetadataModuleOptions['onUpdateScripts'],
  workspaceReads?: DaemonWorkspaceReads,
  branchRenameGit?: W5BranchRenameGitHost,
  nativePath?: string,
  productName = '',
  lifecycle?: W5RetentionLifecycle,
  worktreeRepair?: DaemonWorktreeRepairReach,
  worktreeCreate?: DaemonWorktreeCreateReach,
  accountMcpRefs?: W5AccountMcpRefs,
  worktreeRepoMembership?: W5HostedWorktreeRepoMembershipReach,
  sourceRepoInit?: W5HostedSourceRepoInitReach,
): RuntimeModule[] {
  const { events } = w5;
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
                  sidebarGroupHost: daemonSidebarGroups(dataRoot),
                  workEntries,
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
            normalizeHookInputMap: desktopSharedHookNormalizer,
            readStoredHooks:
              desktopSharedWorkspaceConfigNormalizer.readStoredHooks,
            isStoredHookAction:
              desktopSharedWorkspaceConfigNormalizer.isStoredHookAction,
          }),
          createW5HostedTypeConvertModule({
            host: events.port(),
            getReceiptStore: w5.getReceiptStore,
            pathFlavor: os === 'win32' ? 'win32' : 'posix',
            guard,
            typeConversion: daemonTypeConversion(git),
          }),
          createW5HostedBoundCreateModule({
            host: events.port(),
            pathFlavor: os === 'win32' ? 'win32' : 'posix',
            platform: os,
            git: () => git,
            guard,
          }),
          ...(sourceRepoInit
            ? [
                createW5HostedSourceRepoInitModule({
                  host: events.port(),
                  getReceiptStore: w5.getReceiptStore,
                  pathFlavor: os === 'win32' ? 'win32' : 'posix',
                  platform: os,
                  guard,
                  reach: sourceRepoInit,
                }),
              ]
            : []),
          ...(worktreeRepoMembership
            ? [
                createW5HostedWorktreeRepoMembershipModule({
                  host: events.port(),
                  getReceiptStore: w5.getReceiptStore,
                  pathFlavor: os === 'win32' ? 'win32' : 'posix',
                  guard,
                  reach: worktreeRepoMembership,
                }),
              ]
            : []),
          createW5HostedWorktreeSettingsModule({
            temporaryProjects: daemonRepositorySelectionOptions({
              dataRoot,
              os,
              normalizer: desktopSharedWorkspaceConfigNormalizer,
              git,
              gitProbeTimeoutMs: GIT_PROBE_TIMEOUT_MS,
            }),
            sidebarGroupHost: daemonSidebarGroups(dataRoot),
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
          createCoreWorkspaceDriftReadModule({
            dataRoot,
            normalizer: desktopSharedWorkspaceConfigNormalizer,
            canopyJson: desktopSharedCanopyJsonSource,
            repoRoot: gitReferenceRepoRoot(git, GIT_PROBE_TIMEOUT_MS),
            productName,
          }),
          createCoreWorkspaceTaskModule({ dataRoot }),
          createDaemonSplitTemporaryPreviewModule({
            dataRoot,
            os,
            normalizer: desktopSharedWorkspaceConfigNormalizer,
            git,
            gitProbeTimeoutMs: GIT_PROBE_TIMEOUT_MS,
          }),
          createDaemonExistingWorktreeJoinOptionsModule({
            dataRoot,
            os,
            normalizer: desktopSharedWorkspaceConfigNormalizer,
            git,
            gitProbeTimeoutMs: GIT_PROBE_TIMEOUT_MS,
          }),
          createDaemonPersonalUpgradeListModule({
            dataRoot,
            os,
          }),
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

export interface DaemonCopilotSealedImportComposition {
  readonly identity: Parameters<
    typeof createCopilotSealedImport
  >[0]['identity'];
  readonly runtime?: DaemonCopilotPilotRuntime;
  readonly policies?: DaemonCopilotPolicyStore;
  readonly gitHubBaseUrl?: string;
  readonly published?: (head: CopilotGrantHead) => void;
  readonly closeAdmission?: () => void;
  readonly pilot?: (handle: DaemonCopilotPilotHandle) => void;
}

export type CopilotSealedImportSwitchTable = Readonly<
  Partial<Record<NodeJS.Platform, boolean>>
>;

export function copilotSealedImportComposed(
  os: NodeJS.Platform,
  composition: DaemonCopilotSealedImportComposition | undefined,
  table: CopilotSealedImportSwitchTable = COPILOT_SEALED_IMPORT_SWITCH,
): composition is DaemonCopilotSealedImportComposition {
  if (!composition) return false;
  return Object.prototype.hasOwnProperty.call(table, os) && table[os] === true;
}

export function copilotSealedImportFromBuild(
  identity: DaemonCopilotSealedImportComposition['identity'],
  gitHubBaseUrl?: string,
): DaemonCopilotSealedImportComposition | undefined {
  const { brand, build, sourceFlavor, sourceMode } = identity;
  if (!brand || !build || !sourceFlavor || !sourceMode) return undefined;
  return {
    identity: { brand, build, sourceFlavor, sourceMode },
    ...(gitHubBaseUrl !== undefined && { gitHubBaseUrl }),
  };
}

export interface StartCanopyDaemonOptions extends CanopyDaemonArguments {
  readonly brokeredHelpers?: Omit<BrokeredHelperBinding, 'dataRoot'>;
  readonly buildVersion: string;
  readonly serviceRestart?: {
    readonly isRestarting: () => Promise<boolean>;
    readonly noteHeld: (message: ServiceHeldMessage) => Promise<void>;
  };
  readonly startupTiming?: DaemonStartupTiming;
  readonly migration?: DaemonMigrationHook;
  readonly brandId: string;
  readonly brandDisplayName?: string;
  readonly callbackPageStyle?: CallbackPageStyle;
  readonly brandToolNamespace?: string;
  readonly sourceRepositoryUrl?: string;
  readonly bundledSkillsDir?: string;
  readonly starSourceRepository?: SourceRepositoryStarHost['starRepository'];
  readonly validateLinearToken?: LinearIntegrationPort['validate'];
  readonly buildFlavor?: string;
  readonly isPackaged?: boolean;
  readonly speechModels?: DaemonSpeechModelsTestOptions;
  readonly botsTesting?: {
    readonly scheduleMonitorBatch?: (
      run: () => void,
      ms: number,
    ) => BotMonitorTimer;
    readonly taskResultReadDelaysMs?: readonly number[];
    readonly taskResultBusyRetryMs?: number;
    readonly decisionsRolloutEnabled?: () => boolean;
    readonly decisionsDeliveryRetryMs?: number;
  };
  readonly slackInterest?: DaemonSlackInterestTermsTestingOptions;
  readonly commitMessagesAndBranchNamingTesting?: {
    readonly helperService?: () => StructuredHelperService | undefined;
    readonly hasPrBranchHistory?: (
      repoPath: string,
      branchName: string,
      signal: AbortSignal,
    ) => Promise<boolean>;
    readonly readGitHubUsername?: (
      signal: AbortSignal,
    ) => Promise<string | null>;
    readonly pullRequestFetch?: typeof fetch;
  };
  readonly githubPrPollerTesting?: Partial<
    Pick<
      DaemonPrPollerHostOptions,
      'handover' | 'github' | 'sourceHead' | 'organizationProjectsAvailable'
    >
  >;
  readonly chatHandoffSummaryTesting?: {
    readonly helperService?: () => StructuredHelperService | undefined;
    readonly readTranscriptForHandoff?: (
      projectId: string,
      worktreeId: string,
      chatId: string,
      signal: AbortSignal,
    ) => Promise<string>;
    readonly admitScope?: (
      projectId: string,
      worktreeId: string,
      signal: AbortSignal,
    ) => Promise<void>;
    readonly refreshDebounceMs?: number;
  };
  readonly homeEnvironmentDiscoveryTesting?: DaemonHomeEnvironmentDiscoveryTesting;
  readonly secureDataRoot: string;
  readonly coworkManagedDirName: string;
  readonly projectConfigDirNames?: readonly string[];
  readonly toolsNamespace?: string;
  readonly environment: Readonly<Record<string, string | undefined>>;
  readonly skillGitHubTokens?: Readonly<{
    GITHUB_TOKEN?: string;
    GH_TOKEN?: string;
  }>;
  readonly services?: readonly RuntimeService[];
  readonly filesystemWatch?: DaemonFilesystemWatchOptions;
  readonly createWorkerPair?: CanopyDaemonGraphOptions['createWorkerPair'];
  readonly platformFor?: (platform: PlatformServices) => PlatformServices;
  readonly hookEnvPrefixes?: readonly string[];
  readonly secretProtectionFor?: (
    platform: PlatformServices,
    identity: LocalAuthorityIdentity & {
      readonly windowsPrincipalSid?: string;
    },
  ) =>
    | PlatformSecretProtectionServices
    | null
    | Promise<PlatformSecretProtectionServices | null>;
  readonly nativeProtectionFor?: (
    platform: PlatformServices,
    identity: LocalAuthorityIdentity & {
      readonly windowsPrincipalSid?: string;
    },
  ) => NativeSecretProtectionOwner;
  readonly startupSignal?: AbortSignal;
  readonly recordStartupSeal?: (sealed: boolean) => void;
  readonly rootMigration?: DaemonClaudeTurnSetupOptions['rootMigration'];
  readonly githubCredentialIdentity?: GitHubCredentialIdentity;
  readonly legacyPatPaths?: readonly string[];
  readonly legacyLinearPaths?: readonly string[];
  readonly legacyModelGatewayPaths?: readonly string[];
  readonly legacyLocalModelGatewayPaths?: readonly string[];
  readonly legacyMcpOAuthTokenPaths?: readonly string[];
  readonly bundledGoogleOAuthClientSecret?: string;
  readonly modelGatewayProbe?: ModelGatewayProbe;
  readonly modelGatewayLegacyCleanup?: {
    readonly composed?: (cleanup: { idle(): Promise<void> }) => void;
  };
  readonly workEntryAutoDeleteBotGuard?: (
    workspaceId: string,
    targets: readonly string[],
  ) => Promise<void>;
  readonly workEntryAutoDeleteConfinementLstat?: WorkEntryAutoDeleteStoreDeps['confinementLstat'];
  readonly workEntryAutoDeleteRenameFile?: WorkEntryAutoDeleteStoreDeps['renameFile'];
  readonly linearCredentials?: {
    readonly composed?: (source: VaultFamilyExecutionSource) => void;
  };
  readonly vaultFamilyRows?: readonly DaemonVaultFamilyRow[];
  readonly userEnvironment?: {
    readonly composed?: (composed: {
      readonly injector: UserEnvironmentInjectorPort;
      readonly executionSource: UserEnvironmentExecutionSource;
    }) => void;
  };
  readonly answersWithoutOwner?: () => boolean;
  readonly accountProxyKeys?: {
    readonly composed?: (reader: AccountProxyKeysReader) => void;
  };
  readonly accountProxyProcess?: Pick<
    DaemonAccountProxyProcessOptions,
    'artifact'
  > & {
    readonly composed: (process: DaemonAccountProxyProcess) => void;
  };
  readonly agentCustodyTesting?: {
    readonly composed?: (composed: {
      readonly turnCredentials: DaemonTurnCredentials;
      readonly agentWorker: boolean;
    }) => void;
    readonly worktreeSetups?: (
      setups: DaemonWorktreeSetups,
      operations: OperationServicePort,
    ) => void;
  };
  readonly providerAuthClaudeStatus?: CoreProviderAuthClaudeStatusPort &
    Partial<DaemonClaudeSignInPort & DaemonClaudeLoginProbePort>;
  readonly providerAuthCodexStatus?: CoreProviderAuthStatusPort;
  readonly workflowVaultKeys?: {
    readonly composed?: (sealer: DaemonWorkflowRecordSealerFactory) => void;
  };
  readonly githubCredentials?: {
    readonly legacyGeneration?: (
      source: GitHubCredentialIdentity,
    ) => Promise<string | null>;
    readonly seed?: (
      authority: GitHubCredentialAuthority,
      leases: GitHubCredentialLeasePort,
    ) => Promise<void>;
  };
  readonly createGitHost?: DaemonDirectoryInputsOptions['createGitHost'];
  readonly wrapWorktreeCreateGitHosts?: (
    hosts: DaemonWorktreeCreateReach['git'],
  ) => DaemonWorktreeCreateReach['git'];
  readonly pluginWrites?: CoreCatalogPluginWriteHandlerOptions;
  readonly marketplaceProviderLauncher?: MarketplaceAddLauncher;
  readonly bundledPluginsDir?: string;
  readonly idleGraceMs?: number;
  readonly programReplaced?: () => boolean;
  readonly heapGuard?: HeapGuard;
  readonly pipeSecurityModule?: string;
  readonly windowsProcessPath?: string;
  readonly ownedChildAddon?: string;
  readonly claimHandle?: object;
  readonly ownerSecret?: Uint8Array;
  readonly ownerProcess?: {
    readonly pid: number;
    readonly startIdentity: string;
  };
  readonly windowsDeviceKeySeed?: boolean;
  readonly workflowVaultKeysSeed?: boolean;
  readonly mcpServerSecrets?: boolean;
  readonly mcpServerSecretsStrip?: boolean;
  readonly remoteControlHost?: boolean;
  readonly remoteControlDevices?: {
    readonly composed?: (
      remoteDevices: DaemonRemoteControlHost['remoteDevices'],
      chats: RemoteDeviceChats | undefined,
    ) => void;
  };
  readonly remoteControlRelay?: RemoteControlRelayChecks;
  readonly copilotSealedImport?: DaemonCopilotSealedImportComposition;
  readonly copilotSealedImportTestSwitch?: CopilotSealedImportSwitchTable;
  readonly copilotPilotTestProcess?: object;
  readonly socketPeerAddon?: string;
  readonly cliLoginReads?: CliLoginReads;
  readonly createW5Host?: CreateDaemonW5Host;
  readonly operationLedger?: {
    readonly ownership: readonly StorageOwnershipRow[];
    readonly retryAfterMs?: number;
  };
  readonly pipelineDefinitions?: {
    readonly ownership: readonly StorageOwnershipRow[];
    readonly sources: DaemonPipelineDefinitionHostOptions['sources'];
    readonly writeReplays?: DaemonPipelineDefinitionHostOptions['writeReplays'];
    readonly localMetadata?: DaemonPipelineDefinitionHostOptions['localMetadata'];
    readonly localMetadataCodec?: DaemonPipelineDefinitionHostOptions['localMetadataCodec'];
  };
  readonly agentHost?: {
    readonly ownership: readonly StorageOwnershipRow[];
  };
  readonly workEntryLifecycleWrites?: Omit<
    DaemonWorkEntryLifecycleWritesOptions,
    'dataRoot' | 'includeFullUpdate'
  >;
  readonly personalUpgradeConversion?: Partial<
    Pick<
      DaemonPersonalUpgradeConversionOptions,
      | 'ownership'
      | 'materialization'
      | 'now'
      | 'nowMs'
      | 'onContextSwitched'
      | 'onResumeFailure'
    >
  >;
  readonly archiveDelete?: Omit<
    DaemonArchiveDeleteOptions,
    'dataRoot' | 'authorityId'
  >;
  readonly sharedMultiRepoCreate?: Partial<
    Pick<
      DaemonSharedMultiRepoCreateOptions,
      'ownership' | 'readDeviceId' | 'setup' | 'now' | 'reportError'
    >
  >;
  readonly worktreeDiscard?: {
    readonly describe?: Omit<
      DaemonWorktreeDiscardDescribeOptions,
      'dataRoot' | 'os'
    >;
    readonly execute?: Omit<
      DaemonWorktreeDiscardExecuteOptions,
      'dataRoot' | 'os'
    >;
  };
  readonly worktreeRecovery?: Omit<DaemonWorktreeRecoveryOptions, 'dataRoot'>;
  readonly delegationControl?: DaemonDelegationControlOverrides;
  readonly activityOutputPollerOptions?: Partial<DaemonActivityOutputPollerOptions>;
  readonly activityBgTasksHost?: CoreActivityBgTasksHost;
  readonly cloneJobRegistry?: DaemonCloneJobRegistry;
  readonly createAgentHost?: CreateDaemonAgentHost;
  readonly agentWorker?: {
    readonly shell?: ExecutionHostShellCommand;
    readonly reapTimeoutMs?: number;
    readonly references?: TurnLaunchReferencePort;
    readonly idleTimeoutMs?: number;
  };
  readonly claudeWorkerRunner?: DaemonClaudeWorkerRunnerOverrides;
  readonly annotations?: {
    readonly ownership: readonly StorageOwnershipRow[];
    readonly peers?: () => Promise<readonly string[]>;
    readonly botPeers?: () => Promise<readonly string[]>;
    readonly readinessMs?: number;
    readonly os?: PlatformOperatingSystem;
    readonly activationRetryMs?: number;
  };
  readonly archiveWrites?: {
    readonly ownership?: readonly StorageOwnershipRow[];
    readonly now?: () => number;
    readonly restoreEffects?: DaemonArchiveRestoreEffectPort;
    readonly readWorktreeListRevision?: (
      workspaceId: string,
    ) => Promise<number | null>;
  };
  readonly preferences?: {
    readonly ownership: readonly StorageOwnershipRow[];
    readonly migrationLedger?: PreferenceMigrationLedger;
    readonly peers?: () => Promise<readonly DaemonPreferencePeer[]>;
    readonly activationRetryMs?: number;
    readonly stopSettleMs?: number;
  };
  readonly executionHostsDirectory?: string;
  readonly terminals?: { readonly shell?: ExecutionHostShellCommand };
  readonly terminalProfiles?: DaemonTerminalProfilesOverrides;
  readonly scripts?: boolean;
  readonly agentProviders?: DaemonAgentProvidersOverrides;
  readonly antigravityModelsProbe?: DaemonAntigravityRuntimeOptions['probeModels'];
  readonly antigravityModelsResolveExecutable?: DaemonAntigravityRuntimeOptions['resolveExecutable'];
  readonly orgMemberMultiRepo?: DaemonOrgMemberMultiRepoHostOverrides;
  readonly pipelines?: {
    readonly shell?: ExecutionHostShellCommand;
    readonly dataDirectoryOverrides?: boolean;
  };
  readonly cloudAccount?: {
    readonly cloud: DaemonCloudEndpoint | null;
    readonly activationSelected?: boolean;
  };
  readonly featureFlags?: {
    readonly clientSideId: string;
    readonly startLaunchDarkly?: FeatureFlagLaunchDarklyStart;
    readonly desktopGraceMs?: number;
  };
  readonly workerCommand?: DaemonWorkerCommand;
  readonly workerRestart?: DaemonWorkerRestartPolicy;
  readonly windowTicketTtlMs?: number;
  readonly readChatTitles?: DaemonPipelineExecutionReadsOptions['readChatTitles'];
  readonly feedback?: {
    readonly localOnly?: boolean;
    readonly resolveWorkOwner?: DaemonFeedbackWorkOwnerResolver;
  };
  readonly delegationReads?: DaemonDelegationReadsOverrides;
}

export interface RunningCanopyDaemon {
  readonly descriptor: CanopyRuntimeDescriptor;
  readonly runtime: CanopyRuntime<CanopyDispatcher>;
  readonly idle: Promise<string>;
  stop(reason: string): Promise<ShutdownReport>;
  seal(): Promise<boolean>;
  gitSelections(): GitReadSelections;
  readonly worker?: () => DaemonWorkerStatus;
  readonly delegationBrokers: DaemonDelegationBrokerHost;
}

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

async function selectW5Host(
  options: StartCanopyDaemonOptions,
): Promise<CreateDaemonW5Host | undefined> {
  if (options.splitWorker) return undefined;
  if (options.w5Host !== true && !isW5DaemonHostingRequired()) return undefined;
  if (options.createW5Host) return options.createW5Host;
  const { createDaemonW5Host } = await import('./w5-host');
  return createDaemonW5Host;
}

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

function logDetails(details: unknown): unknown {
  return details instanceof Error ? String(details) : details;
}

type CopilotSelfRecoverResult =
  | Awaited<ReturnType<CopilotSealedImport['recover']>>
  | 'current'
  | 'failed';

type CopilotVaultLogCode =
  | `copilot.import.${CopilotSealedImportEvent}`
  | `copilot.verify.${DaemonCopilotPilotVerification}`
  | `copilot.legacyDeletion.${MigrationDeletionResult['kind']}`
  | `copilot.reopen.selfRecover.${CopilotSelfRecoverResult}`
  | `copilot.turn.rejected.${CopilotRecipientRefusal}`
  | 'copilot.processRecovery.failed'
  | 'copilot.turn.failed';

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
      readonly create: CreateDaemonAgentHost | undefined;
      readonly ownership: readonly StorageOwnershipRow[];
    }
  | {
      readonly kind: 'not_composed';
      readonly reason: DaemonAgentHostUnavailableReason;
    };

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
    if (error instanceof W5DataFolderRefusedError)
      throw Object.assign(new W5DataFolderRefusedError(error.evidence, text), {
        cause: error,
      });
    if (error instanceof W5CommitLogStartupTimeoutError)
      throw Object.assign(
        new W5CommitLogStartupTimeoutError(error.step, text),
        { cause: error },
      );
    throw Object.assign(new Error(text), { cause: error });
  }
}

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

const W5_STOP_CUTOFF_MS = 44_000;
const W5_FINAL_WAIT_MS = 20_000;
const WINDOWS_W5_FINAL_WAIT_MS = 9_000;
const PREFERENCE_STOP_SETTLE_MS = 10_000;
const STARTUP_STOP_WAIT_MS = 5_000;
const TURN_DIFF_STOP_WAIT_MS = 10_000;

const COPILOT_PROBE_SETTLE_MS = PREFERENCE_STOP_SETTLE_MS;

const MCP_REMOVAL_SAVES_WAIT_MS = 5_000;

const ANNOTATION_FLIP_RETRY_MS = 10_000;

const REFUSED_CHATS_RETRY_MS = 10_000;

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

async function w5Exited(w5: DaemonW5Host | undefined): Promise<boolean> {
  if (!w5) return true;
  try {
    return (await w5.stop()) === 'stopped';
  } catch {
    return false;
  }
}

type CancelStartup = () => Promise<
  'startup ended' | { readonly sealed: boolean; readonly message: string }
>;

export async function startCanopyDaemon(
  options: StartCanopyDaemonOptions,
): Promise<RunningCanopyDaemon> {
  const signal = options.startupSignal;
  let cancel: CancelStartup = () =>
    Promise.resolve({ sealed: false, message: '' });
  let rejectStop: (error: Error) => void = (): void => undefined;
  const stopped = new Promise<never>((_resolve, reject) => {
    rejectStop = reject;
  });
  const onAbort = (): void => {
    void cancel().then((cancelled) => {
      if (cancelled === 'startup ended') return;
      options.recordStartupSeal?.(cancelled.sealed);
      rejectStop(
        new Error(`Daemon startup stopped. ${cancelled.message}`.trimEnd()),
      );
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
  ownCancellation: (cleanup: CancelStartup) => void,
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
  loadDaemonClaudeModels();
  const ownerless = !options.ownerSecret && !options.ownerProcess;
  if (options.lifetime === 'service' && !ownerless)
    throw new Error('A service daemon starts without an owner handoff.');
  const reportedCustody = agentCustodyMode(options);
  const { chats: agentCustody, runs: runCustody } =
    custodySides(reportedCustody);
  const createW5Host = await selectW5Host(options);
  const timing = options.startupTiming;
  timing?.mark('w5_host_selected');
  checkStartup();
  const claimPort: { current?: CanopyStartupClaimPort } = {};
  const os = hostPlatformOperatingSystem();
  const nativePath =
    os === 'win32'
      ? (options.ownedChildAddon ?? daemonOwnedChildAddon(os))
      : undefined;
  if (options.splitWorker && (os === 'win32' || createW5Host))
    throw new Error('Split worker unavailable.');
  if (reportedCustody !== 'desktop') {
    if (options.ownerSecret)
      throw new Error('Daemon agent custody takes no app as its owner.');
    if (options.splitWorker)
      throw new Error('Daemon agent custody takes no split worker.');
  }
  const decorate =
    options.platformFor ?? ((raw: PlatformServices): PlatformServices => raw);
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
          ...(pipeSecurity && { namedPipeSecurity: pipeSecurity }),
        }),
        {
          windowsProcessPath: options.windowsProcessPath,
          ...(nativePath !== undefined && { ownedChildPath: nativePath }),
          trash: createDaemonTrashServices(os),
        },
      ),
    ),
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
  let cloudAccountDaemonSignIn: DaemonCloudAccountSignIn | undefined;
  let endProviderSignIns: DaemonProviderSignIn['leaseEnded'] | undefined;
  let familySeedModule: RuntimeModule | undefined;
  let spawnOwnerEpoch: SpawnOwnerEpoch | undefined;
  let reviewControl:
    | ReturnType<typeof createDaemonReviewControlModule>
    | undefined;
  let homeUserEnvInjector: UserEnvironmentInjectorPort | undefined;
  let homeGithubPatAuthority: VaultFamilyAuthority | undefined;
  let homeGithubPatInApp: (() => Promise<LegacySecretState>) | undefined;
  let homeCodexLauncher: ProviderLaunchPort | undefined;
  const windowsDeviceKeySeed =
    os === 'win32' || options.windowsDeviceKeySeed === true;
  const workflowVaultKeysSeed = options.workflowVaultKeysSeed !== false;
  const mcpServerSecretsSelected = options.mcpServerSecrets !== false;
  const remoteControlHostSelected = options.remoteControlHost !== false;
  const preferenceSelection = selectPreferences(options);
  const copilotImportComposition =
    preferenceSelection !== undefined &&
    copilotSealedImportComposed(
      os,
      options.copilotSealedImport,
      options.copilotSealedImportTestSwitch,
    )
      ? options.copilotSealedImport
      : undefined;
  let copilotImport: CopilotSealedImportModule | undefined;
  let copilotConnection: DaemonCopilotVaultConnection | undefined;
  let copilotTurnSource: DaemonCopilotTurnSource | undefined;
  let copilotLent: DaemonLentCopilotTurnSource | undefined;
  let copilotPilot:
    | Promise<{
        readonly state: CopilotPilotState;
        readonly handle: DaemonCopilotPilotHandle;
      }>
    | undefined;
  let copilotPilotHandle: DaemonCopilotPilotHandle | undefined;
  let copilotPilotStopped = false;
  let executionReadModule: RuntimeModule | undefined;
  let modelGatewayCustodyModule: DaemonModelGatewayCustodyModule | undefined;
  let mcpOAuth: DaemonMcpOAuth | null = null;
  let native: NativeSecretProtectionOwner | undefined;
  let directory: DaemonDirectoryInputs | undefined;
  let w5: DaemonW5Host | undefined;
  let rootPresence: W5RootPresence | undefined;
  let w5Unavailable: DaemonW5HostUnavailableReason | undefined;
  let daemonEpoch: string | undefined;
  let held: CanopyDaemonHeldClaim | undefined;
  const endpoint = { withdrawn: false };
  let sealing: Promise<boolean> | undefined;
  let startupFailed = false;
  let saveUnfinished = (): Promise<string> => Promise.resolve('');
  let haltRetries = (): void => undefined;
  let startupQuiet = (): void => undefined;
  const quiet = new Promise<void>((resolve) => {
    startupQuiet = resolve;
  });
  const userEnvironment = createDaemonUserEnvironment();
  const undo: (() => Promise<unknown>)[] = [];
  const remoteDevicesTeardown: { dispose?: () => void } = {};
  let chatCloseHooks:
    | Pick<
        DaemonChatCloseHooks,
        'chatsStarted' | 'close' | 'release' | 'reportUnsaved'
      >
    | undefined;
  let startupRollback: Promise<void> | undefined;
  const rollbackStartup = (): Promise<void> =>
    (startupRollback ??= (async (): Promise<void> => {
      userEnvironment.dispose?.();
      remoteDevicesTeardown.dispose?.();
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
    spawnOwnerEpoch?.dispose();
    copilotImport?.stop();
    copilotLent?.stop();
    copilotConnection?.stop();
    copilotPilotStopped = true;
    const copilotProbeSettled = copilotPilotHandle?.stop();
    const copilotDrained = copilotPilotHandle?.pilot.quiesce();
    copilotPilotHandle?.pilot.close();
    native?.closeAdmission();
    const accountDisposal = cloudAccount?.dispose();
    const copilotSettled =
      copilotDrained &&
      Promise.all([
        copilotProbeSettled &&
          settlesWithin(copilotProbeSettled, COPILOT_PROBE_SETTLE_MS),
        copilotDrained,
      ]);
    if (!cloudAccount)
      void (copilotSettled
        ? copilotSettled.then(() => vault?.dispose())
        : vault?.dispose());
    return (sealing ??= sealClosure(gate, directory, w5, async (signal) => {
      signal.addEventListener('abort', () => publicationLifetime.abort(), {
        once: true,
      });
      const drained = native?.drain(signal) ?? Promise.resolve(true);
      await quiet;
      if (startupFailed) await rollbackStartup();
      native?.closeAdmission();
      await accountDisposal;
      await copilotSettled;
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
  ownCancellation(async () => {
    haltRetries();
    if (!publicationAdmitted) {
      endpoint.withdrawn = true;
      const sealed = await seal();
      return { sealed, message: sealed ? '' : await saveUnfinished() };
    }
    if (await settlesWithin(quiet, STARTUP_STOP_WAIT_MS))
      return 'startup ended';
    startupExpired = true;
    publicationLifetime.abort();
    sealing ??= Promise.resolve(false);
    const message = await saveUnfinished();
    endpoint.withdrawn = true;
    await seal();
    return { sealed: false, message };
  });

  try {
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
    const uninstallRowSource = installDaemonWorktreeRowSource(options.dataRoot);
    undo.push(() => Promise.resolve(uninstallRowSource()));
    const uninstallDetectedPlans = installDetectedPlansPathResolver(
      createDaemonDetectedPlansPathResolver(options.dataRoot),
    );
    undo.push(() => Promise.resolve(uninstallDetectedPlans()));
    const chatApprovalRevisions = createApprovalRuleRevisions();
    let uninstallChatPorts: (() => void) | undefined;
    try {
      uninstallChatPorts = installDaemonChatHostPorts({
        markChatApprovalStateChanged:
          chatApprovalRevisions.markChatApprovalStateChanged,
        dataRoot: canonicalDataRoot,
        ...(options.toolsNamespace !== undefined && {
          toolsNamespace: options.toolsNamespace,
        }),
      });
      undo.push(() => Promise.resolve(uninstallChatPorts?.()));
    } catch (error) {
      if (!(error instanceof DaemonChatPortsInUseError)) throw error;
    }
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
    const lookupWorktreeRoot = withBotHomeRootLookup(
      daemonWorktreeRootLookup(resolveScope),
      canonicalDataRoot,
    );
    const cleanedWorktreeData = createCleanedWorktreeData();
    const appFreeService: { current?: AppFreeService } = {};
    const mutationFence = createMutationFenceRegistry(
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
        agentCustody: runCustody,
        neverHadApp: () => appFreeService.current?.neverHadApp() === true,
        goneApp: {
          findGoneApp: () =>
            appFreeService.current?.findGoneApp() ?? Promise.resolve(undefined),
          isAppGone: (ownerGeneration) =>
            appFreeService.current?.isAppGone(ownerGeneration) === true,
        },
        onAwaitingOwnerOverdue: (waitedMs) =>
          process.stderr.write(awaitingOwnerLogLine('overdue', waitedMs)),
        onAwaitingOwnerRecovered: (waitedMs) =>
          process.stderr.write(awaitingOwnerLogLine('recovered', waitedMs)),
        onDataCleanupReleased: (key) => cleanedWorktreeData.released(key),
        onOwnerReady: () => planFileSync.checkRefusedSaves(),
      },
    );
    const mutationFenceGuard = createMutationFenceGuard({
      registry: mutationFence,
      lookupWorktreeRoot,
      listRecordedWorktrees: async (workspaceId) =>
        readRecordedWorktreeIds(
          workspaceId,
          await resolveScope({ workspaceId }, 'roots'),
        ),
      mayHaveUnfinishedDeletion: (workspaceId) =>
        mayHaveUnfinishedDeletion(canonicalDataRoot, workspaceId),
      isNoAppRunning: () =>
        isNoAppRunning(canonicalDataRoot, (pid) =>
          platform.supervision.inspectProcess({ pid }),
        ),
    });
    const mutationFenceModule = createMutationFenceModule(mutationFence);
    const removalJournal = destructiveJournal.createDaemonDestructiveJournal({
      dataRoot: canonicalDataRoot,
      isBeingRemoved: (scope) => agentHost?.isScopeClosing?.(scope) === true,
    });
    const removalSlots = removalJournal.slots;
    undo.push(() => Promise.resolve(removalSlots.close()));
    const destructiveJournalModule =
      destructiveJournal.createDaemonDestructiveJournalModule({
        dataRoot: canonicalDataRoot,
        journal: removalJournal,
      });
    const retentionLifecycle: W5RetentionLifecycle = {
      serializer: createWorkspaceLifecycleSerializer(),
      retentionBusy: (workspaceId) =>
        mutationFence.workspaceHeld(workspaceId, 'splitLock')
          ? W5_RETENTION_SPLIT_LOCKED_MESSAGE
          : undefined,
    };
    const lastOwnerFile =
      reportedCustody === 'shared'
        ? createServiceLastOwnerFile({
            secureDataRoot: options.secureDataRoot,
            secureFiles: platform.secureFiles,
            onProblem: (reason): void => {
              process.stderr.write(
                `${JSON.stringify({ level: 'warn', message: 'The record of the app that last claimed the service could not be used.', reason })}\n`,
              );
            },
          })
        : undefined;
    const recordedLastOwner = await lastOwnerFile?.read();
    const serviceLastOwner: ServiceLastOwner = recordedLastOwner ?? {
      kind: 'none',
    };
    const appFree = createAppFreeService({
      startedByApp: options.ownerSecret !== undefined,
      lastOwner: recordedLastOwner,
    });
    appFreeService.current = appFree;
    const serviceAppOwner = createServiceAppOwner({
      startedByApp: options.ownerSecret !== undefined,
      lastOwner: serviceLastOwner,
      inspectProcess: (request) => platform.supervision.inspectProcess(request),
    });
    const schedulePeers = daemonSchedulePeers({
      dataRoot: canonicalDataRoot,
      inspect: (pid) => platform.supervision.inspectProcess({ pid }),
    });
    const unregisterSplitLock = registerDaemonChatSplitLock(
      canonicalDataRoot,
      createDaemonChatSplitLockReader(
        mutationFence,
        lookupWorktreeRoot,
        () => serviceAppOwner.owned(),
        async () =>
          !canRunWithoutApp(await schedulePeers({ requireDirectory: true })),
      ),
    );
    undo.push(() => Promise.resolve(unregisterSplitLock()));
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
      ): (() => void) => mutationFence.admit(key, scope, 'fence'),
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
    const windowAdmission = createDaemonWindowAdmission({
      ...(options.windowTicketTtlMs !== undefined && {
        ticketTtlMs: options.windowTicketTtlMs,
      }),
    });
    const streamGuard: RuntimeStreamGuard = (
      operation,
      params,
      context,
      sink,
    ) => {
      refuseUnadmittedBotWatch(operation, params, context);
      return windowAdmission.streamGuard(operation, params, context, sink);
    };
    const gitActionCancellation = createDaemonGitActionCancellationRegistry();
    const gitRepositoryChain = createGitRepositoryChain();
    const worktreeRewrites = createWorktreeRewrites();
    const snapshotCheckouts = createDaemonChatResetCheckouts({
      dataRoot: canonicalDataRoot,
      normalizer: desktopSharedWorkspaceConfigNormalizer,
      gitHosts: () => repoShadowHosts,
      isGitRepo: () => repoEntriesGitProbe,
      gitExecutable: () => selectDelegationGitExecutable,
      dispatcher: () => (runtime ? runtime.dispatcher : undefined),
      environment: options.environment,
      platform: os,
    });
    const serializedGuard = createSerializedGitWriteGuard({
      chain: gitRepositoryChain,
      rewrites: worktreeRewrites,
      admitted: createAppTurnStartCheck({
        checkouts: snapshotCheckouts,
        rewrites: worktreeRewrites,
      }),
      fence: (operation, params, context) =>
        mutationFenceGuard(
          gitFenceOperation({
            operation,
            cleanup: context.execution?.gitCleanup,
          }),
          params,
          context,
          operation,
        ),
      cleanupKey: (repository) => gitCommonDirKey(repository, NODE_FILES),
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
      refuseUnroutedWorktreeLifecycle(operation, context.execution?.gitCleanup);
      if (
        operation === 'worker.git.repository.initialize' ||
        operation === 'worker.git.repository.clone'
      ) {
        mutationFence.assertReady();
        const binding = context.execution?.gitCreation;
        if (!binding || !isAbsolute(binding.directory))
          throw new CanopyOperationError({
            kind: 'failed_precondition',
            code: 'worker.git.repository.bindingUnavailable',
            message: 'The local Git request binding is unavailable.',
            retry: { kind: 'never' },
          });
        return admitCreationDirectory(
          gitRepositoryChain,
          binding.directory,
          context.signal,
          () => mutationFence.assertReady(),
        );
      }
      refuseUnadmittedGitBridgeOrigin(operation, params, context);
      refuseForeignModelProviders(operation, context);
      refuseForeignPipelineResumeChanges(operation, context);
      refuseForeignPipelinePackage(operation, context);
      refuseForeignPlanFile(operation, context);
      refuseForeignCodexPlugins(operation, context);
      refuseForeignChildWorkflows(operation, context);
      refuseForeignRuntimeModels(operation, context);
      const foreignFolderRun = refuseForeignProjectFolderRun(
        operation,
        params,
        context,
        {
          resolveScope,
          loadRun: (executionId) =>
            loadExecutionState(
              executionId,
              join(canonicalDataRoot, 'pipeline-executions'),
            ),
        },
      );
      if (foreignFolderRun)
        return foreignFolderRun.then(() =>
          serializedGuard(operation, params, context),
        );
      if (operation === 'core.worktree.repo.add') {
        const { workspaceId, worktreeId, repoId } =
          CoreWorktreeRepoAddParamsSchema.parse(params);
        return mutationFenceGuard(
          'worker.git.worktree.add',
          { scope: { workspaceId, worktreeId, repoId } },
          context,
          'core.worktree.repo.add',
        );
      }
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
    const replacedValues =
      remoteControlHostSelected && remoteControlRelayEnabled(options)
        ? createRemoteDeviceReplacedValues(({ message }) =>
            logRelayWarning('Hiding replaced secrets has a problem')(message),
          )
        : undefined;
    vault = createDaemonVault({
      documents: replacedValues?.documents,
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
        ...(copilotImportComposition
          ? [COPILOT_ACCOUNT_FAMILY_ROW.family]
          : []),
        ...(windowsDeviceKeySeed
          ? [REMOTE_CONTROL_DEVICE_KEY_MIRROR_FAMILY_ROW.family]
          : []),
        ...(workflowVaultKeysSeed
          ? [WORKFLOW_VAULT_KEYS_FAMILY_ROW.family]
          : []),
        ...(mcpServerSecretsSelected
          ? [MCP_SERVER_SECRETS_FAMILY_ROW.family]
          : []),
        ...(remoteControlHostSelected
          ? [REMOTE_CONTROL_HOST_KEY_FAMILY_ROW.family]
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
    homeGithubPatAuthority = githubCredentials;
    const legacySecrets: (LegacySecretSource & OldSecretFile)[] = [];
    const trackLegacySecret = (
      source: LegacySecretSource & OldSecretFile,
    ): (() => Promise<boolean>) => {
      legacySecrets.push(source);
      return () => legacySecretNeedsApp(source);
    };
    const githubPatSource: LegacySecretSource & OldSecretFile = {
      slot: 'github-pat',
      paths: options.legacyPatPaths ?? [],
      generation: () => legacyGeneration(credentialIdentity),
      held: (generation) => githubCredentials.legacyHeld(generation),
    };
    const githubPatNeedsApp = trackLegacySecret(githubPatSource);
    homeGithubPatInApp = (): Promise<LegacySecretState> =>
      legacySecretState(githubPatSource);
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
    const mcpReauthMarksRef: { current?: McpAccountReauthMarks } = {};
    const personalUpgradeResumeRef: { trigger?: () => void } = {};
    const telemetrySyncConfirmRef: {
      trigger?: (probe?: CloudAccountSessionProbe) => void;
    } = {};
    const cloudSignInTransport = createDaemonCloudSignInTransport({
      cloud: options.cloudAccount?.cloud ?? null,
      dataRoot: canonicalDataRoot,
      egressPolicy: createDaemonEgressPolicy(),
    });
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
        revokeIssuedKey: async (apiKey) => {
          await cloudSignInTransport
            .revokeKey(
              apiKey,
              AbortSignal.timeout(CLOUD_SIGN_IN_STEP_TIMEOUT_MS),
            )
            .catch(() => undefined);
        },
        events: {
          onChange: (record) => {
            mcpReauthMarksRef.current?.accountChanged(
              record?.accountId ?? null,
            );
            if (record !== null) {
              feedbackFlushRef.trigger?.();
              personalUpgradeResumeRef.trigger?.();
            }
          },
          onConfirm: (probe) => {
            feedbackFlushRef.trigger?.();
            telemetrySyncConfirmRef.trigger?.(probe);
          },
        },
      });
      cloudAccount = composed;
      cloudAccountModule = composed.module;
    }
    const linearGeneration = createLegacyPatGenerationReader({
      identity: credentialIdentity,
      paths: options.legacyLinearPaths ?? [],
    });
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
    const linearNeedsApp = trackLegacySecret({
      slot: 'linear-token',
      paths: options.legacyLinearPaths ?? [],
      generation: () => linearGeneration(credentialIdentity),
      held: (generation) => linearCredentials.legacyHeld(generation),
    });
    const linearDeletion =
      linearOwned && options.legacyLinearPaths?.length
        ? createLegacyCredentialDeletion({
            paths: options.legacyLinearPaths,
            journal: () => ownedVault.legacyDeletionJournal(linearRow.family),
            syncDirectory: (folder) =>
              platform.secureFiles.syncDirectory(folder),
          })
        : undefined;
    void linearDeletion?.reconcile();
    const linearMirror = linearOwned
      ? createVaultFamilyAuthority({
          row: LINEAR_TOKEN_FAMILY_ROW,
          identity: credentialIdentity,
          repository: () => ownedVault.repository(),
          probeKeyIfDue: () => ownedVault.probeKeyIfDue(),
          writer: () => ownedVault.writer(LINEAR_TOKEN_FAMILY_ROW.family),
          journal: () =>
            ownedVault.familyJournal(LINEAR_TOKEN_FAMILY_ROW.family),
          legacyGeneration: linearGeneration,
        })
      : undefined;
    const clearLinearMirrorAfterReady = async (
      mirror: NonNullable<typeof linearMirror>,
    ): Promise<void> => {
      let outcome: string;
      try {
        const cleared = await mirror.clear();
        if (
          ownedVault.signal.aborted ||
          cleared.kind === 'committed' ||
          cleared.kind === 'unchanged' ||
          (cleared.kind === 'blocked' &&
            (cleared.reason === 'denied' ||
              (cleared.reason === 'unavailable' &&
                !cleared.fenceReadFailure &&
                !cleared.storage)))
        )
          return;
        outcome =
          'reason' in cleared
            ? `${cleared.kind}:${cleared.reason}`
            : cleared.kind;
      } catch {
        if (ownedVault.signal.aborted) return;
        outcome = 'threw';
      }
      try {
        DAEMON_PREFERENCE_LOG.warn('Linear credential cleanup', {
          step: 'mirror',
          outcome,
        });
      } catch {}
    };
    const linearCredentialSaver = linearMirror
      ? createOwnedLinearCredentialSaver({
          identity: credentialIdentity,
          authority: linearCredentials,
          mirror: linearMirror,
          deletion: linearDeletion,
          onCleanupIncomplete: (step, outcome) =>
            DAEMON_PREFERENCE_LOG.warn('Linear credential cleanup', {
              step,
              outcome,
            }),
        })
      : undefined;
    const integrationLinearCredentialSave = linearCredentialSaver
      ? createOwnedLinearCredentialModule(linearCredentialSaver)
      : undefined;
    const linearExecutionSource: VaultFamilyExecutionSource = {
      row: linearRow,
      authority: linearCredentials,
    };
    options.linearCredentials?.composed?.(linearExecutionSource);
    const jiraRow =
      daemonVaultFamilyRow(
        JIRA_CONNECTIONS_FAMILY_ROW.family,
        options.vaultFamilyRows,
      ) ?? JIRA_CONNECTIONS_FAMILY_ROW;
    const jiraCredentials = createJiraConnectionsAuthority({
      row: jiraRow,
      identity: credentialIdentity,
      repository: () => ownedVault.repository(),
      probeKeyIfDue: () => ownedVault.probeKeyIfDue(),
      writer: () => ownedVault.writer(jiraRow.family),
      journal: () => ownedVault.familyJournal(jiraRow.family),
    });
    const environmentsPath = join(options.secureDataRoot, 'environments.json');
    const environmentsGeneration = createLegacyPatGenerationReader({
      identity: credentialIdentity,
      paths: [environmentsPath],
    });
    const environmentsAuthority = createVaultFamilyAuthority({
      row: USER_ENVIRONMENT_SECRETS_FAMILY_ROW,
      identity: credentialIdentity,
      repository: () => ownedVault.repository(),
      probeKeyIfDue: () => ownedVault.probeKeyIfDue(),
      writer: () =>
        ownedVault.writer(USER_ENVIRONMENT_SECRETS_FAMILY_ROW.family),
      journal: () =>
        ownedVault.familyJournal(USER_ENVIRONMENT_SECRETS_FAMILY_ROW.family),
      legacyGeneration: environmentsGeneration,
    });
    trackLegacySecret({
      slot: 'user-environment-secrets',
      paths: [environmentsPath],
      generation: () => environmentsGeneration(credentialIdentity),
      held: (generation) => environmentsAuthority.legacyHeld(generation),
    });
    const userEnvironmentVault = createUserEnvironmentVault({
      authority: environmentsAuthority,
      identity: credentialIdentity,
      legacyGeneration: environmentsGeneration,
      names: defaultEnvironmentNames(
        options.brandDisplayName ?? options.brandId,
      ),
    });
    const accountProxyKeysPath = join(
      options.secureDataRoot,
      ACCOUNT_PROXY_KEYS_FILE,
    );
    const accountProxyKeysGeneration = createLegacyPatGenerationReader({
      identity: credentialIdentity,
      paths: [accountProxyKeysPath],
    });
    const accountProxyKeysAuthority = createVaultFamilyAuthority({
      row: ACCOUNT_PROXY_KEYS_FAMILY_ROW,
      identity: credentialIdentity,
      repository: () => ownedVault.repository(),
      probeKeyIfDue: () => ownedVault.probeKeyIfDue(),
      writer: () => ownedVault.writer(ACCOUNT_PROXY_KEYS_FAMILY_ROW.family),
      journal: () =>
        ownedVault.familyJournal(ACCOUNT_PROXY_KEYS_FAMILY_ROW.family),
      legacyGeneration: accountProxyKeysGeneration,
    });
    const accountProxyKeys = createAccountProxyKeysVault({
      authority: accountProxyKeysAuthority,
      legacyGeneration: accountProxyKeysGeneration,
    });
    options.accountProxyKeys?.composed?.(accountProxyKeys.reader);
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
    let workflowVaultKeys: IntegrationCredentialFamily | undefined;
    let uninstallWorkflowChatSealing: (() => void) | undefined;
    let workflowRecordSealer: DaemonWorkflowRecordSealerFactory | undefined;
    if (workflowVaultKeysSeed) {
      const workflowKeysPath = join(options.dataRoot, WORKFLOW_VAULT_KEYS_FILE);
      const workflowKeysGeneration = createLegacyPatGenerationReader({
        identity: credentialIdentity,
        paths: [workflowKeysPath],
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
      const workflowSealer = createDaemonWorkflowRecordSealer({
        authority: workflowKeysAuthority,
        conflicts,
        needsApp: trackLegacySecret({
          slot: 'workflow-vault-keys',
          paths: [workflowKeysPath],
          generation: () => workflowKeysGeneration(credentialIdentity),
          held: (generation) => workflowKeysAuthority.legacyHeld(generation),
        }),
      });
      workflowRecordSealer = workflowSealer;
      if (uninstallChatPorts) {
        uninstallWorkflowChatSealing =
          installDaemonWorkflowChatSealing(workflowSealer);
        undo.push(() => Promise.resolve(uninstallWorkflowChatSealing?.()));
      }
      options.workflowVaultKeys?.composed?.(workflowSealer);
    }
    homeUserEnvInjector = userEnvironmentVault.injector;
    const unbindSettingsEnvironment = bindSettingsEnvironment(
      userEnvironmentVault.injector,
      { dataRoot: options.dataRoot, secureDataRoot: options.secureDataRoot },
      () => readOpenCodeSettings(options.environment ?? {}, platform.os),
    );
    undo.push(() => Promise.resolve(unbindSettingsEnvironment()));
    options.userEnvironment?.composed?.({
      injector: userEnvironmentVault.injector,
      executionSource: userEnvironmentVault.executionSource,
    });
    const vaultModule = createVaultModule(vault);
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
          async afterImport(generation): Promise<void> {
            if (!linearMirror) return;
            if (!(await linearCredentials.importedFrom(generation))) return;
            const warn = (step: 'mirror' | 'legacy', outcome: string): void =>
              DAEMON_PREFERENCE_LOG.warn('Linear credential cleanup', {
                step,
                outcome,
              });
            let cleared: Awaited<ReturnType<typeof linearMirror.clear>>;
            try {
              cleared = await linearMirror.clear();
            } catch {
              warn('mirror', 'threw');
              return;
            }
            if (cleared.kind !== 'committed' && cleared.kind !== 'unchanged') {
              warn(
                'mirror',
                'reason' in cleared
                  ? `${cleared.kind}:${cleared.reason}`
                  : cleared.kind,
              );
              return;
            }
            const removed = await linearDeletion?.remove({
              kind: 'import',
              generation,
            });
            if (
              removed &&
              removed.kind !== 'completed' &&
              removed.kind !== 'absent'
            )
              warn('legacy', removed.kind);
          },
        },
      ],
    });
    const mcpServerSecretsRow =
      daemonVaultFamilyRow(
        MCP_SERVER_SECRETS_FAMILY_ROW.family,
        options.vaultFamilyRows,
      ) ?? MCP_SERVER_SECRETS_FAMILY_ROW;
    const mcpServerSecrets: McpServerSecretsStore | undefined =
      mcpServerSecretsSelected
        ? createMcpServerSecretsVault({
            row: mcpServerSecretsRow,
            identity: credentialIdentity,
            repository: () => ownedVault.repository(),
            probeKeyIfDue: () => ownedVault.probeKeyIfDue(),
            writer: () => ownedVault.writer(mcpServerSecretsRow.family),
            journal: () => ownedVault.familyJournal(mcpServerSecretsRow.family),
          })
        : undefined;
    const remoteControlHostRow =
      daemonVaultFamilyRow(
        REMOTE_CONTROL_HOST_KEY_FAMILY_ROW.family,
        options.vaultFamilyRows,
      ) ?? REMOTE_CONTROL_HOST_KEY_FAMILY_ROW;
    const remoteControlHostObligations: {
      current?: Pick<CanopyObligationRegistry, 'hold'>;
    } = {};
    const remoteControlHostLeases: {
      current?: Pick<CanopyLeaseRegistry, 'holder' | 'some'>;
    } = {};
    const savedSecretValues = createSavedSecretValues({
      vault: ownedVault,
      secureDataRoot: options.secureDataRoot,
      oldFiles: () => [
        ...legacySecrets,
        {
          paths: [accountProxyKeysPath],
          generation: (): Promise<string | null> =>
            accountProxyKeysGeneration(credentialIdentity),
          held: (generation): Promise<boolean | null> =>
            accountProxyKeysAuthority.legacyHeld(generation),
        },
      ],
      mcpServers: () => mcpOAuthLate.repository,
    });
    const remoteControlHost = remoteControlHostSelected
      ? await createDaemonRemoteControlHost({
          dataRoot: canonicalDataRoot,
          secureDataRoot: options.secureDataRoot,
          secureFiles: platform.secureFiles,
          os: platform.os,
          leases: remoteControlHostLeases,
          obligations: remoteControlHostObligations,
          fileRead: createDaemonRemoteDeviceFileReadSource({
            dataRoot: canonicalDataRoot,
            secureDataRoot: options.secureDataRoot,
            git: () => directory?.git,
            environment: options.environment,
            vault: savedSecretValues,
            resolveScope: (scope) => resolveScope(scope, 'file'),
          }),
          egress: createDaemonEgressPolicy(),
          appVersion: options.buildVersion,
          relayEnabled: remoteControlRelayEnabled(options),
          ...(options.remoteControlRelay && {
            relayChecks: options.remoteControlRelay,
          }),
          ...(cloudAccount && { cloudAccount }),
          row: remoteControlHostRow,
          identity: credentialIdentity,
          repository: () => ownedVault.repository(),
          probeKeyIfDue: () => ownedVault.probeKeyIfDue(),
          writer: () => ownedVault.writer(remoteControlHostRow.family),
          journal: () => ownedVault.familyJournal(remoteControlHostRow.family),
        })
      : undefined;
    const pairedDeviceProjects: PairedDeviceProjects = (deviceId) =>
      remoteControlHost
        ? remoteDeviceProjects(remoteControlHost.state.store, deviceId)
        : Promise.resolve(undefined);
    let stopWatchingPairedRuns: (() => void) | undefined;
    let remoteDeviceChats: RemoteDeviceChats | undefined;
    if (remoteControlHost)
      remoteDevicesTeardown.dispose = (): void => {
        stopWatchingPairedRuns?.();
        remoteDeviceChats?.dispose();
        remoteControlHost.relay?.close();
        remoteControlHost.remoteDevices.dispose();
      };
    const gatewayRow = (family: string): DaemonVaultFamilyRow | undefined =>
      options.vaultFamilyRows?.find((row) => row.family === family);
    const gatewayCleanups: ModelGatewayLegacyCleanup[] = [];
    const gatewayFamily = (
      row: DaemonVaultFamilyRow,
      paths: readonly string[],
      classify: (bytes: Uint8Array) => boolean,
    ): {
      readonly family: ModelGatewayCustodyFamily;
      readonly cleanup?: ModelGatewayLegacyCleanup;
    } => {
      const family = createModelGatewayCustodyFamily({
        row,
        identity: credentialIdentity,
        repository: () => ownedVault.repository(),
        probeKeyIfDue: () => ownedVault.probeKeyIfDue(),
        writer: () => ownedVault.writer(row.family),
        journal: () => ownedVault.familyJournal(row.family),
        legacyGeneration: createLegacyPatGenerationReader({
          identity: credentialIdentity,
          paths,
        }),
      });
      if (row.state !== 'active' || row.custody !== 'owned' || !paths.length)
        return { family };
      trackLegacySecret({
        slot:
          row.family === LOCAL_MODEL_GATEWAY_FAMILY_ROW.family
            ? 'local-model-gateway'
            : 'model-gateway',
        paths,
        generation: () => family.legacyGeneration(credentialIdentity),
        held: async () => !(await family.unseeded()),
      });
      const deletion = createLegacyCredentialDeletion({
        paths,
        journal: () => ownedVault.legacyDeletionJournal(row.family),
        syncDirectory: (folder) => platform.secureFiles.syncDirectory(folder),
      });
      void deletion.reconcile();
      const cleanup = createModelGatewayLegacyCleanup({
        paths,
        classify,
        deletion,
        importedFrom: (generation) => family.importedFrom(generation),
        warn: (step, outcome) =>
          DAEMON_PREFERENCE_LOG.warn('AI gateway legacy file cleanup', {
            family: row.family,
            step,
            outcome,
          }),
      });
      gatewayCleanups.push(cleanup);
      return {
        family: {
          ...family,
          put: {
            put: async (material) => {
              const result = await family.put.put(material);
              if (result.kind === 'committed') void cleanup.afterCommittedPut();
              return result;
            },
          },
        },
        cleanup,
      };
    };
    const gatewayAccount = gatewayFamily(
      gatewayRow(MODEL_GATEWAY_FAMILY_ROW.family) ?? MODEL_GATEWAY_FAMILY_ROW,
      options.legacyModelGatewayPaths ?? [],
      legacyModelGatewayFileReadInFull,
    );
    const gatewayDevice = gatewayFamily(
      gatewayRow(LOCAL_MODEL_GATEWAY_FAMILY_ROW.family) ??
        LOCAL_MODEL_GATEWAY_FAMILY_ROW,
      options.legacyLocalModelGatewayPaths ?? [],
      legacyLocalModelGatewayFileReadInFull,
    );
    options.modelGatewayLegacyCleanup?.composed?.({
      idle: async () => {
        await Promise.all(gatewayCleanups.map((cleanup) => cleanup.idle()));
      },
    });
    const gatewayCloudAccount = cloudAccount?.authority;
    const modelGatewayCustody = createModelGatewayCustody({
      account: gatewayAccount.family,
      device: gatewayDevice.family,
      cloudAccount: {
        read: () =>
          gatewayCloudAccount
            ? gatewayCloudAccount.read()
            : Promise.resolve({ kind: 'inactive' }),
      },
    });
    const deviceGatewayOnlyMode = createDeviceGatewayOnlyModeSource({
      readDevice: () => modelGatewayCustody.readDevice(),
      onDeviceChange: (listener) =>
        modelGatewayCustody.onChange((change) => {
          if (change.family === 'local-model-gateway') listener();
        }),
      readFile: () =>
        readLocalDeviceGatewayOnlyModeFile(options.secureDataRoot),
      importedConfigVerdict: () =>
        readImportedLegacyDeviceConfigOnlyMode({
          paths: options.legacyLocalModelGatewayPaths ?? [],
          importedFrom: (generation) =>
            gatewayDevice.family.importedFrom(generation),
        }),
    });
    const gatewayEgress = createDaemonEgressPolicy();
    modelGatewayCustodyModule = createDaemonModelGatewayCustodyModule({
      custody: modelGatewayCustody,
      probe:
        options.modelGatewayProbe ??
        createModelGatewayProbe({
          userAgent: ibmBobUserAgent(
            `${options.brandId || 'canopy'}-daemon/${credentialIdentity.build || 'dev'}`,
          ),
        }),
      blockedByEgress: (baseUrl) =>
        gatewayEgressDecision(baseUrl, {
          dataRoot: canonicalDataRoot,
          egressPolicy: gatewayEgress,
          serverBaseUrl: options.cloudAccount?.cloud?.baseUrl ?? null,
        }),
    });
    const mcpOAuthRow =
      daemonVaultFamilyRow(
        MCP_OAUTH_TOKENS_FAMILY_ROW.family,
        options.vaultFamilyRows,
      ) ?? MCP_OAUTH_TOKENS_FAMILY_ROW;
    const mcpOAuthLate: {
      agentSettings?: ReturnType<typeof createDaemonAgentSettings>['gate'];
      repository?: McpServerDiskRepository;
      probes?: DaemonMcpServers;
      plugins?: DaemonMcpOAuthPluginHost;
      catalog?: ReturnType<typeof createDaemonCuratedMcpCatalog>;
    } = {};
    const toolSignInsRef: {
      current?: DaemonToolSignIns;
      servers?: (turnRunId: string) => readonly WorkerAgentTurnMcpServer[];
    } = {};
    mcpOAuth = createDaemonMcpOAuth({
      row: mcpOAuthRow,
      vault: {
        identity: credentialIdentity,
        repository: () => ownedVault.repository(),
        probeKeyIfDue: () => ownedVault.probeKeyIfDue(),
        writer: () => ownedVault.writer(mcpOAuthRow.family),
        journal: () => ownedVault.familyJournal(mcpOAuthRow.family),
      },
      legacyPaths: options.legacyMcpOAuthTokenPaths ?? [],
      repository: () => mcpOAuthLate.repository,
      probes: () => mcpOAuthLate.probes,
      catalog: () => mcpOAuthLate.catalog,
      onSignedIn: () => void toolSignInsRef.current?.signedIn(),
      claudeCode: createClaudeCodeMcpSignIn({
        agentSettings: () => mcpOAuthLate.agentSettings,
        terminals: () => managedTerminals,
        command: (workspaceId, signal) =>
          claudeCodeMcpCommand({
            os: platform.os,
            arch: process.arch,
            environment: options.environment,
            brandId: options.brandId,
            injector: homeUserEnvInjector,
            workspaceId,
            signal,
          }),
        homeDirectory: () => options.environment.HOME ?? homedir(),
        worktreeRoot: async (workspaceId, worktreeId) =>
          lookupWorktreeRoot(workspaceId, worktreeId),
        onSignedIn: () => void toolSignInsRef.current?.signedIn(),
        onReleaseFailed: (error) =>
          process.stderr.write(
            `${JSON.stringify({
              level: 'warn',
              message: 'A Claude Code login terminal did not close.',
              name: error instanceof Error ? error.name : 'unknown',
            })}\n`,
          ),
      }),
      plugins: (custody) =>
        createDaemonMcpOAuthPluginServers({
          dataRoot: canonicalDataRoot,
          host: () => mcpOAuthLate.plugins ?? {},
          adoptPluginAlias: (definition, config, sources) =>
            custody.authority.adoptPluginAlias(definition, config, sources),
        }),
      brandId: options.brandId || 'canopy',
      callbackPageBrand: {
        displayName: options.brandDisplayName ?? (options.brandId || 'canopy'),
        ...(options.callbackPageStyle && { style: options.callbackPageStyle }),
      },
      cloudBaseUrl: options.cloudAccount?.cloud?.baseUrl ?? null,
      ...(options.bundledGoogleOAuthClientSecret !== undefined && {
        bundledGoogleClientSecret: options.bundledGoogleOAuthClientSecret,
      }),
    });
    if (mcpOAuth) {
      const { custody } = mcpOAuth;
      trackLegacySecret({
        slot: 'mcp-oauth-tokens',
        paths: options.legacyMcpOAuthTokenPaths ?? [],
        generation: () =>
          custody.seedFamily.legacyGeneration(credentialIdentity),
        held: () => custody.legacyHeld(),
      });
    }
    const familySeed = createVaultFamilySeedModule({
      identity: credentialIdentity,
      families: [
        userEnvironmentVault.family,
        ...(deviceKeyMirror ? [deviceKeyMirror] : []),
        ...(workflowVaultKeys ? [workflowVaultKeys] : []),
        ...modelGatewayCustody.seedFamilies().map((family) => {
          const cleanup =
            family.row.family === MODEL_GATEWAY_FAMILY_ROW.family
              ? gatewayAccount.cleanup
              : gatewayDevice.cleanup;
          return cleanup
            ? {
                ...family,
                afterImport: (generation: string): Promise<void> =>
                  cleanup.afterImport(generation),
              }
            : family;
        }),
        ...(mcpOAuth ? [mcpOAuth.custody.seedFamily] : []),
        accountProxyKeys.family,
      ],
    });
    familySeedModule = familySeed;
    const copilotPolicies =
      options.copilotSealedImport?.policies ?? createDaemonCopilotPolicyStore();
    const composeCopilotRuntime =
      async (): Promise<DaemonCopilotPilotRuntime> => {
        const composition = options.copilotSealedImport;
        const runtime: DaemonCopilotPilotRuntime =
          composition?.runtime ??
          (await import('./copilot-runtime').then((copilotRuntime) =>
            copilotRuntime.createDaemonCopilotRuntimeSource({
              os,
              arch: process.arch,
              dataRoot: canonicalDataRoot,
              environment: options.environment,
              executionProcesses: createExecutionProcessServices({
                os,
                ...(nativePath !== undefined && { nativePath }),
              }),
              egress: createDaemonEgressPolicy(),
              resolveLaunch: copilotRuntime.daemonCopilotLaunchResolver(
                copilotPolicies,
                canonicalDataRoot,
              ),
              ...(composition?.gitHubBaseUrl !== undefined && {
                gitHubBaseUrl: composition.gitHubBaseUrl,
              }),
            }),
          ));
        const recoverReceipts = runtime.recoverRuntimeReceipts?.bind(runtime);
        let copilotRecovery: Promise<void> | undefined;
        const recoverCopilotProcesses =
          recoverReceipts &&
          ((): Promise<void> =>
            (copilotRecovery ??= recoverReceipts().catch((error: unknown) => {
              copilotRecovery = undefined;
              throw error;
            })));
        return {
          start: (policyKey, signal, owner) =>
            runtime.start(policyKey, signal, owner),
          capable: () => runtime.capable(),
          classifyProbeFailure: (error) => runtime.classifyProbeFailure(error),
          refresh: (grant, signal) => runtime.refresh(grant, signal),
          ...(recoverCopilotProcesses && {
            recoverRuntimeReceipts: recoverCopilotProcesses,
          }),
        };
      };
    let copilotRuntimeOnce: Promise<DaemonCopilotPilotRuntime> | undefined;
    const copilotRuntime = (): Promise<DaemonCopilotPilotRuntime> =>
      (copilotRuntimeOnce ??= composeCopilotRuntime().catch(
        (error: unknown) => {
          copilotRuntimeOnce = undefined;
          throw error;
        },
      ));
    if (copilotImportComposition) {
      const composition = copilotImportComposition;
      const policies = copilotPolicies;
      const pilotRuntime = await copilotRuntime();
      checkStartup();
      const recoverCopilotProcesses = pilotRuntime.recoverRuntimeReceipts;
      const selection = createCopilotSelectionReceipt(
        daemonCopilotSelectionRepository(() => preferenceDocument),
      );
      const initialization = daemonCopilotPilotInitialization(
        canonicalDataRoot,
        platform.secureFiles,
      );
      let imported: ReturnType<typeof createCopilotSealedImport> | undefined;
      const copilotPath = join(
        options.secureDataRoot,
        COPILOT_LEGACY_CREDENTIAL_FILE,
      );
      const copilotDeletion = createLegacyCredentialDeletion({
        paths: [copilotPath],
        journal: () =>
          ownedVault.legacyDeletionJournal(COPILOT_ACCOUNT_FAMILY_ROW.family),
        syncDirectory: (folder) => platform.secureFiles.syncDirectory(folder),
      });
      trackLegacySecret({
        slot: 'copilot-account',
        paths: [copilotPath],
        generation: createCopilotLegacyGenerationReader({ path: copilotPath }),
        held: () => Promise.resolve(false),
      });
      const copilotEvidence = createCopilotVaultEvidence(canonicalDataRoot);
      const logCopilot = (
        code: CopilotVaultLogCode,
        details: {
          readonly trigger?: Parameters<
            typeof copilotDeletion.remove
          >[0]['kind'];
          readonly field?: string;
        } = {},
        level: 'info' | 'warn' = 'info',
      ): void => {
        try {
          const line = `${JSON.stringify({ level, message: 'Copilot vault', details: { code, ...details } })}\n`;
          copilotEvidence(line);
          process.stderr.write(line);
        } catch {}
      };
      const removeCopilotLegacy = async (
        trigger: Parameters<typeof copilotDeletion.remove>[0],
      ): Promise<MigrationDeletionResult['kind']> => {
        const removed = await copilotDeletion.remove(trigger);
        logCopilot(
          `copilot.legacyDeletion.${removed.kind}`,
          { trigger: trigger.kind },
          removed.kind === 'completed' || removed.kind === 'absent'
            ? 'info'
            : 'warn',
        );
        return removed.kind;
      };
      let importDeletionSettled = false;
      let verifyingGeneration: string | undefined;
      const verifyThenRemove = (
        handle: DaemonCopilotPilotHandle,
        state: CopilotPilotState,
      ): void => {
        const generation = publishedGeneration(state);
        if (
          generation === undefined ||
          importDeletionSettled ||
          verifyingGeneration === generation
        )
          return;
        verifyingGeneration = generation;
        void handle
          .verify()
          .then(async (verified) => {
            logCopilot(`copilot.verify.${verified}`);
            if (
              verified !== 'verified' ||
              importDeletionSettled ||
              imported?.current() !== true
            )
              return;
            const outcome = await removeCopilotLegacy({
              kind: 'import',
              generation,
            });
            if (['completed', 'absent', 'changed'].includes(outcome))
              importDeletionSettled = true;
          })
          .catch(() => undefined)
          .finally(() => {
            if (verifyingGeneration === generation)
              verifyingGeneration = undefined;
          });
      };
      const publishedGeneration = (
        state: CopilotPilotState,
      ): string | undefined => {
        try {
          const b = state.read().binding;
          return b?.phase === 'published' ? b.identity.generation : undefined;
        } catch {
          return undefined;
        }
      };
      const pilotFor = (): NonNullable<typeof copilotPilot> =>
        (copilotPilot ??= (async () => {
          const state = await ownedVault.copilotPilotState(
            await initialization(),
          );
          const handle = composeDaemonCopilotPilot({
            state,
            repository: () => ownedVault.repository(),
            probeKeyIfDue: () => ownedVault.probeKeyIfDue(),
            selection,
            ...(options.copilotPilotTestProcess && {
              processLifetime: options.copilotPilotTestProcess,
            }),
            runtime: pilotRuntime,
            current: () => imported?.current() === true,
            rejected: (reason, field) =>
              logCopilot(`copilot.turn.rejected.${reason}`, { field }, 'warn'),
          });
          copilotPilotHandle = handle;
          if (copilotPilotStopped) void handle.stop();
          try {
            composition.pilot?.(handle);
          } catch {
            process.stderr.write(
              `${JSON.stringify({ level: 'warn', message: 'A Copilot pilot observer failed' })}\n`,
            );
          }
          return { state, handle };
        })().catch((error: unknown) => {
          copilotPilot = undefined;
          throw error;
        }));
      let recovering: Promise<void> | undefined;
      const recoverCopilotImport = (): Promise<void> =>
        (recovering ??= (async (): Promise<void> => {
          let result: CopilotSelfRecoverResult;
          try {
            const opened = await sealedImport.open();
            result = opened.current() ? 'current' : await opened.recover();
          } catch {
            result = 'failed';
          }
          logCopilot(`copilot.reopen.selfRecover.${result}`);
        })().finally(() => {
          recovering = undefined;
        }));
      const sealedImport = createCopilotSealedImportModule({
        open: async () => {
          const { state, handle } = await pilotFor();
          imported = createCopilotSealedImport({
            state,
            identity: composition.identity,
            legacyGeneration: createCopilotLegacyGenerationReader({
              path: join(
                options.secureDataRoot,
                COPILOT_LEGACY_CREDENTIAL_FILE,
              ),
            }),
            epoch: {
              state: () => spawnOwnerEpoch?.state() ?? 'closed',
              unseal: (family, generation, envelope) => {
                if (!spawnOwnerEpoch)
                  throw new Error('The spawn owner epoch is closed.');
                return spawnOwnerEpoch.unseal(family, generation, envelope);
              },
            },
            selection,
            published: (head) => {
              handle.published();
              verifyThenRemove(handle, state);
              composition.published?.(head);
            },
            closeAdmission: () => {
              handle.pilot.revoke();
              composition.closeAdmission?.();
            },
          });
          return imported;
        },
        observe: (event) => logCopilot(`copilot.import.${event}`),
      });
      copilotImport = sealedImport;
      copilotConnection = createDaemonCopilotVaultConnectionModule({
        pilot: async () => (await pilotFor()).handle,
        unseal: (family, generation, envelope) => {
          if (!spawnOwnerEpoch)
            throw new Error('The spawn owner epoch is closed.');
          return spawnOwnerEpoch.unseal(family, generation, envelope);
        },
        admitReopen: async ({ origin }) => {
          if (origin === 'setup') return true;
          if (!imported) await recoverCopilotImport();
          return imported?.current() === true;
        },
        reopened: (handle, origin) => {
          if (origin === 'import' && imported?.current() === true)
            void pilotFor().then(
              ({ state }) => verifyThenRemove(handle, state),
              () => undefined,
            );
        },
        setupCommitted: () => {
          void removeCopilotLegacy({ kind: 'supersede' }).catch(
            () => undefined,
          );
        },
        stopped: () => copilotPilotStopped,
        policies,
      });
      const connection = copilotConnection;
      copilotTurnSource = createDaemonCopilotTurnSource({
        pilot: async () => (await pilotFor()).handle,
        reopen: () => connection.reopen(),
        policies,
        signIn: () =>
          readCopilotSignInReason(
            () =>
              preferenceDocument
                ?.readTyped()
                .then(({ preferences, authority }) => {
                  if (authority === 'unreadable')
                    throw new Error('The preferences are unreadable.');
                  return preferences;
                }),
            true,
          ),
        stopped: () => copilotPilotStopped,
        onTurnFailure: ({ stage, name, code }) =>
          logCopilot(
            'copilot.turn.failed',
            { field: [stage, name, code].filter(Boolean).join(':') },
            'warn',
          ),
      });
      void recoverCopilotProcesses?.().catch(() =>
        logCopilot('copilot.processRecovery.failed', {}, 'warn'),
      );
    }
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
      onGuardRecovered: (recovery) => {
        process.stderr.write(
          `${JSON.stringify({ level: 'warn', message: 'Removed a startup guard left by a stopped process', details: recovery })}\n`,
        );
      },
    });
    claimPort.current = claims;

    const chatHostSelected =
      selectAgentHost(options, uninstallChatPorts !== undefined)?.kind ===
        'composed' && !options.createAgentHost;
    if (createW5Host) {
      checkStartup();
      await prepareCanopyDaemonRuntimeDirectory(canonicalDataRoot, platform);
      checkStartup();
      const startup = options.claimHandle
        ? await claims.adopt(options.claimHandle)
        : await claims.tryAcquire(undefined, { recoverDeparted: true });
      if (startup.kind !== 'acquired')
        throw new Error('Startup claim unavailable.');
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
      await assertCanopyDaemonEndpointFree({
        dataRoot: canonicalDataRoot,
        platform,
        claims,
        claimHandle: claim.current,
        recoveredEndpointBind: claim.recovered?.endpointBound === true,
        signal: options.startupSignal,
      });
      checkStartup();
      if (options.lifetime === 'service' && os !== 'win32') {
        const { prepareServiceDataRoot } = await import('./service-root-setup');
        await prepareServiceDataRoot({
          canonicalDataRoot,
          os,
          buildVersion: options.buildVersion,
        });
        checkStartup();
      }
      await appFree.checkFolder(canonicalDataRoot);
      checkStartup();
      daemonEpoch = `runtime:${randomUUID()}`;
      const endpointProtects = (): boolean =>
        claim.released && !endpoint.withdrawn;
      checkStartup();
      w5 = createW5Host({
        canonicalDataRoot,
        os: platform.os,
        daemonEpoch,
        ...((preferenceSelection || chatHostSelected) && {
          eventFamilies: [
            ...(preferenceSelection ? [CORE_CONFIG_EVENT_FAMILY] : []),
            ...(chatHostSelected
              ? [CORE_CHAT_TURN_EVENT_FAMILY, CORE_SEARCH_EVENT_FAMILY]
              : []),
          ],
        }),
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
      if (w5Unavailable) w5 = undefined;
    }

    checkStartup();
    let runtime: RuntimeProfileGraph;
    let repoShadowHosts: RecordedWorkerGitHosts | undefined;
    let worker: (() => DaemonWorkerStatus) | undefined;
    let hostedUpdateScripts:
      | CoreWorkspaceMetadataHost['updateScripts']
      | undefined;
    const receiveHostedUpdateScripts = (
      update: CoreWorkspaceMetadataHost['updateScripts'],
    ): void => {
      hostedUpdateScripts = update;
    };
    let catalogCache: RuntimeModule | undefined;
    let catalogMaterialization: DaemonCatalogMaterialization | undefined;
    let catalogSourceHost: DaemonCatalogSourceHost | undefined;
    let terminals: RuntimeModule | undefined;
    let managedTerminals: DaemonManagedTerminalPort | undefined;
    let liveTerminals: HasLiveTerminals | undefined;
    let openedTerminals: DaemonTerminalRuntime['opened'] | undefined;
    const hasLiveTerminals: HasLiveTerminals = async (scope) =>
      (await liveTerminals?.(scope)) ?? false;
    let claudeWorkerRunner:
      | ReturnType<typeof createDaemonClaudeWorkerRunner>
      | undefined;
    let terminalProfiles: RuntimeModule | undefined;
    let scripts: RuntimeModule | undefined;
    let conditionWorker: ScriptExecutionWorker | undefined;
    let worktreeSetup: RuntimeModule | undefined;
    let worktreeSetups: DaemonWorktreeSetups | undefined;
    let scriptDefinitions: RuntimeModule | undefined;
    let pullRequestReads:
      | ReturnType<typeof createDaemonPullRequestReads>
      | undefined;
    let githubRepositories:
      | ReturnType<typeof createDaemonGitHubRepositoriesModule>
      | undefined;
    let integrationConnections: RuntimeModule | undefined;
    let stopMarketplaceLauncher: (() => Promise<void>) | undefined;
    const unregisterHeapHooks: (() => void)[] = [];
    const projectConfigDirNames = options.projectConfigDirNames ?? [
      options.coworkManagedDirName,
    ];
    const pipelineProjects = createDaemonPipelineProjectsModule({
      dataRoot: canonicalDataRoot,
      projectConfigDirNames,
      warn: (message): void =>
        DAEMON_PREFERENCE_LOG.warn(message, { consumer: 'pipeline_projects' }),
    });
    let workspaceInstructions: RuntimeModule | undefined;
    const packageInstallWriter =
      createDaemonPipelinePackageInstallWriter(canonicalDataRoot);
    const pipelinePackages = createDaemonPipelinePackagesModule({
      dataRoot: canonicalDataRoot,
      environment: options.environment,
      installWriter: packageInstallWriter,
      warn: (message): void =>
        DAEMON_PREFERENCE_LOG.warn(message, { consumer: 'pipeline_packages' }),
    });
    const pipelinePreferences = createDaemonPipelinePreferencesModule({
      dataRoot: canonicalDataRoot,
    });
    let workspaceRepoRules:
      | ReturnType<typeof createCoreWorkspaceRepoRulesHost>
      | undefined;
    let externalProviderPresence: RuntimeModule | undefined;
    let coworkFolderCheck: RuntimeModule | undefined;
    let coworkDerivedDir: RuntimeModule | undefined;
    let coworkChatProject: RuntimeModule | undefined;
    const archiveListHost = createDaemonArchiveListHost({
      dataRoot: canonicalDataRoot,
    });
    const archiveChatSource = {
      dataRoot: canonicalDataRoot,
      host: archiveListHost,
      ownership: options.agentHost?.ownership ?? STORAGE_OWNERSHIP,
    };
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
    const archiveChatReads = createCoreArchiveChatReadModule(
      createDaemonArchiveChatReads(archiveChatSource),
    );
    const sharedArchiveWriter =
      evaluateDaemonStorageWrite('archived_containers', STORAGE_OWNERSHIP, os)
        .allowed &&
      !evaluateStorageWrite(
        'archived_containers',
        'daemon',
        STORAGE_OWNERSHIP,
        os,
      ).allowed;
    const preparedArchiveWrites =
      sharedArchiveWriter && !options.archiveWrites && !options.archiveDelete;
    const archiveStorage = createDaemonArchiveStorageModule(
      {
        dataRoot: canonicalDataRoot,
        authorityId,
        platform: os,
      },
      preparedArchiveWrites,
    );
    const archiveExecutionReads = createDaemonArchiveExecutionReadsModule({
      dataRoot: canonicalDataRoot,
      windowsFs: os === 'win32' ? windowsConfinedFs(os, nativePath) : undefined,
    });
    const archiveWriteOwnership =
      options.archiveWrites?.ownership ?? STORAGE_OWNERSHIP;
    const archiveWrites = evaluateStorageWrite(
      'archived_containers',
      'daemon',
      archiveWriteOwnership,
    ).allowed
      ? createDaemonArchiveWritesModule({
          dataRoot: canonicalDataRoot,
          ownership: archiveWriteOwnership,
          ...(options.archiveWrites?.now
            ? { now: options.archiveWrites.now }
            : {}),
          ...(options.archiveWrites?.restoreEffects
            ? { restoreEffects: options.archiveWrites.restoreEffects }
            : {}),
          ...(options.archiveWrites?.readWorktreeListRevision
            ? {
                readWorktreeListRevision:
                  options.archiveWrites.readWorktreeListRevision,
              }
            : {}),
        })
      : undefined;
    const archiveDeleteOwnership =
      options.archiveDelete?.ownership ?? STORAGE_OWNERSHIP;
    const archiveDelete =
      evaluateStorageWrite(
        'archived_containers',
        'daemon',
        archiveDeleteOwnership,
      ).allowed &&
      options.archiveDelete?.deleteEffects !== undefined &&
      options.archiveDelete?.isRestoreInProgress !== undefined
        ? createDaemonArchiveDeleteModule({
            ...options.archiveDelete,
            dataRoot: canonicalDataRoot,
            authorityId,
            ownership: archiveDeleteOwnership,
          })
        : undefined;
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
    const desktopWorkEntryLifecycle =
      ((options.ownerProcess && options.ownerSecret) || ownerless) &&
      !workEntryLifecycleWrites &&
      desktopWorkEntryWriterAdmitted(workEntryLifecycleOwnership)
        ? createDaemonWorkEntryLifecycleWritesModule({
            dataRoot: canonicalDataRoot,
            ownership: workEntryLifecycleOwnership,
            desktopLifecycle: true,
          })
        : undefined;
    const worktreeRecoveryOwnership =
      options.worktreeRecovery?.ownership ?? STORAGE_OWNERSHIP;
    const recoveryWrites = isDaemonWorktreeRecoveryAdmitted(
      worktreeRecoveryOwnership,
    );
    const brandDisplayName =
      options.brandDisplayName ??
      (options.brandId === 'unstoppable-code' ? 'Unstoppable Code' : 'Canopy');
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
    const costIndex = createDaemonCostIndex({
      dataRoot: canonicalDataRoot,
      loadExecutionState,
      log: DAEMON_PREFERENCE_LOG,
    });
    const costReads = costIndex.module;
    const ledgerHost = createDaemonLedgerHost({ dataRoot: canonicalDataRoot });
    const ledgerStore = createDaemonLedgerStoreModule(ledgerHost);
    let ledgerDelegates: DaemonLedgerDelegates | undefined;
    const localLedgerReads =
      runCustody === 'daemon'
        ? createDaemonLedgerLocalReads({ dataRoot: canonicalDataRoot })
        : undefined;
    let ownedChatRepository:
      | (() => ChatStateV2Repository | undefined)
      | undefined;
    const ledgerService = createDaemonLedgerService(ledgerHost, {
      delegates: () => ledgerDelegates,
      isFlagEnabled: (key) => featureFlags.evaluator.isEnabled(key),
      readAccountId: async () => {
        const read = await cloudAccount?.authority.read();
        if (read === undefined || read.kind === 'inactive') return null;
        if (read.kind !== 'ok') throw new Error('The account is unavailable');
        return read.record?.accountId ?? null;
      },
      requests: () => cloudAccount?.requests,
      ...(localLedgerReads && { readWorkNames: localLedgerReads.workNames }),
      sourceStores: createDaemonLedgerSourceStores({
        dataRoot: canonicalDataRoot,
        chats: () => ownedChatRepository?.(),
      }),
    });
    const ledger = ledgerService.module;
    const ledgerLifecycle = createDaemonLedgerLifecycle(ledgerHost, {
      ask: ledgerService.ask,
      delegates: () => ledgerDelegates,
      ...(localLedgerReads && { localReads: localLedgerReads }),
      ownedChatTabs: () => {
        const chats = ownedChatRepository;
        if (!chats) return undefined;
        return async (
          projectId: string,
          worktreeId: string,
        ): Promise<{ tabs: LedgerHostChatTab[] }> => {
          const repository = chats();
          if (!repository)
            throw new Error('The daemon chat state host is not ready.');
          await assertDerivedChatStorageConfined(canonicalDataRoot, {
            workspaceId: projectId,
            worktreeId,
          });
          const { tabsFile } = await repository.getState(
            { projectId, worktreeId },
            {},
            { initializeIfMissing: false },
          );
          return {
            tabs: tabsFile.tabs.map((tab) => ({
              kind: tab.kind,
              id: tab.id,
              title: tab.title,
              customTitle: tab.customTitle,
              description: tab.description,
              createdAt: tab.createdAt,
              transcript: { lastMessageAt: tab.transcript?.lastMessageAt },
            })),
          };
        };
      },
      cloud: () => cloudAccount,
      log: (kind, reason) =>
        DAEMON_PREFERENCE_LOG.warn('Agent Ledger', { kind, reason }),
      onSyncProhibited: () => ledgerService.emit({ kind: 'syncProhibited' }),
    });
    const observabilityReadHost = createDaemonObservabilityReadHost({
      dataRoot: canonicalDataRoot,
    });
    const observabilityReads = createCoreObservabilityReadModule(
      observabilityReadHost,
    );
    const diagnosticsLog = createDiagnosticsLog({
      dataRoot: observabilityReadHost.dataRoot,
    });
    const observabilityDiagnostics = createDaemonObservabilityDiagnostics(
      observabilityReadHost,
      diagnosticsLog,
    );
    let hookSources: RuntimeModule | undefined;
    let hookConfig: RuntimeModule | undefined;
    let hookRuns: RuntimeModule | undefined;
    const annotationOwnership =
      options.annotations?.ownership ?? STORAGE_OWNERSHIP;
    const annotationWriter = isDaemonAnnotationsWriter(
      annotationOwnership,
      options.annotations?.os ?? os,
    );
    let annotationWritesOpen = false;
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
      bots: {
        home: (projectId) => daemonBotHome(canonicalDataRoot, projectId),
        olderAppWrites: async (): Promise<boolean> =>
          options.annotations?.botPeers
            ? (await options.annotations.botPeers()).length > 0
            : (
                await listW5RootPresencePeerRecords({
                  dataRoot: canonicalDataRoot,
                  inspect: (pid) =>
                    platform.supervision.inspectProcess({ pid }),
                })
              ).some(
                ({ hostKind, daemonBotAnnotationsOwner }) =>
                  hostKind !== 'daemon' && !daemonBotAnnotationsOwner,
              ),
      },
    });
    const annotationReads = createCoreAnnotationReadModule(annotationHost);
    const annotationWrites = annotationWriter
      ? createCoreAnnotationWriteModule(annotationHost)
      : undefined;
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
    let providerCarryoverCodex: DaemonProviderCarryoverCodex | undefined;
    const providerCarryover = createDaemonProviderCarryoverModule({
      dataRoot: canonicalDataRoot,
      ...(options.environment !== undefined && {
        environment: options.environment,
      }),
      codex: () => providerCarryoverCodex,
    });
    const curatedMcpCatalog = createDaemonCuratedMcpCatalog({
      dataRoot: canonicalDataRoot,
      cloud: options.cloudAccount?.cloud ?? null,
      ...(cloudAccount && {
        fetch: withCloudAccountRejection(cloudAccount.authority),
      }),
    });
    const mcpServerRepository = createDaemonMcpServerRepository(
      canonicalDataRoot,
      {
        secureFiles: platform.secureFiles,
        curatedCatalog: curatedMcpCatalog,
        ...(mcpServerSecrets && {
          secrets: mcpServerSecrets,
          strip: options.mcpServerSecretsStrip !== false,
        }),
      },
    );
    mcpOAuthLate.repository = mcpServerRepository;
    mcpOAuthLate.catalog = curatedMcpCatalog;
    const executionSecretsModule = createVaultExecutionReadModule({
      ...(options.vaultFamilyRows && { rows: options.vaultFamilyRows }),
      families: [
        linearExecutionSource,
        { row: jiraRow, authority: jiraCredentials },
      ],
      mcpOAuthAccess: mcpOAuth && {
        row: mcpOAuthRow,
        ...mcpOAuthAccessNotingRefusals(mcpOAuth.custody.access, {
          refused: (refusal) => toolSignInsRef.current?.mcpRefused(refusal),
          nameOf: async (serverId) =>
            (await mcpServerRepository.readServerRaw(serverId)).server
              .definition.name,
        }),
      },
      ...(mcpServerSecrets && {
        readers: [
          {
            row: mcpServerSecretsRow,
            reader: createDaemonExecutionSecretReader({
              mcpServers: mcpServerRepository,
            }),
          },
        ],
      }),
    });
    executionReadModule = executionSecretsModule;
    const workspaceContext = createCoreWorkspaceContextModule({
      dataRoot: canonicalDataRoot,
      os: platform.os,
    });
    const workspaceContextStore = workspaceContextStoreOf(workspaceContext);
    const mcpAccountServices = createDaemonMcpAccountServices({
      authority: cloudAccount?.authority,
      cloud: options.cloudAccount?.cloud ?? null,
      readDeviceServer: readDaemonMcpServerForCopy(mcpServerRepository),
      cloudDisplayName: `${brandDisplayName} Cloud`,
      ...(cloudAccount &&
        options.cloudAccount?.cloud && {
          proxy: createAccountMcpProxyTransport({
            authority: cloudAccount.authority,
          }),
        }),
    });
    mcpReauthMarksRef.current = mcpAccountServices.reauthMarks;
    const mcpServerStore = createDaemonMcpServers({
      dataRoot: canonicalDataRoot,
      repository: mcpServerRepository,
      userEnvironment,
      ...(workspaceContextStore && { workspaceContext: workspaceContextStore }),
      ...(w5 && { manifestCommits: w5.port }),
      ...(cloudAccount
        ? { findAccountConnection: cloudAccount.mcpConnections.find }
        : {}),
      ...(mcpAccountServices.probe
        ? { accountMcpProbe: mcpAccountServices.probe }
        : {}),
      ...(mcpOAuth && { oauth: mcpOAuth.probe }),
      ...(mcpOAuth && {
        signIns: mcpOAuthDeletedSignInClears(mcpOAuth.custody),
      }),
    });
    mcpOAuthLate.probes = mcpServerStore;
    mcpOAuth?.custody.onEvent(mcpServerStore.noteSignInChange);
    const mcpServers = mcpServerStore.module;
    const secretGuard = createDaemonSecretGuard(
      canonicalDataRoot,
      options.dataRoot,
    );
    const agentSecrets = createAgentSecretBroker(Date.now, secretGuard, () =>
      noChatSecretSaved(canonicalDataRoot),
    );
    let agentHost: DaemonAgentHost | undefined;
    let codexSettingsPeople: CodexSettingsPeople | undefined;
    const agentSettings = createDaemonAgentSettings({
      dataRoot: canonicalDataRoot,
      ownership: options.agentHost?.ownership ?? STORAGE_OWNERSHIP,
      inspectProcess: (request) => platform.supervision.inspectProcess(request),
      readBoot: readBootIdentity,
      people: () => codexSettingsPeople,
    });
    mcpOAuthLate.agentSettings = agentSettings.gate;
    let claudeSetupCheck: ClaudeSetupCheck | undefined;
    let trialMcpServers:
      | TurnMcpTrialCapabilities['trialMcpServers']
      | undefined;
    const discardBotQueue = createBotQueueDiscard({
      host: () => agentHost,
      ownership: options.agentHost?.ownership ?? STORAGE_OWNERSHIP,
    });
    let delegationRevocation: DaemonDelegationRevocation | undefined;
    const admitChatScopeWrite: NonNullable<
      DaemonAgentHost['admitScopeWrite']
    > = (scope, run) => {
      const admit = agentHost?.admitScopeWrite;
      if (!admit) throw daemonChatStandaloneUnavailable();
      return admit(scope, run);
    };
    const delegationWorkspaces = lazyDaemonDelegationWorkspaces({
      gitExecutable: () =>
        selectDelegationGitExecutable?.(new AbortController().signal) ??
        Promise.reject(new Error('No validated Git executable is composed.')),
      warn: (message, details) =>
        logSubagentAdmissionError(
          Object.assign(new Error(message), {
            code: `${String(details.step)}: ${String(details.outcome)}`,
          }),
          'delegated_checkout',
        ),
    });
    const delegationBrokers = createDaemonDelegationBrokerHost({
      dataRoot: canonicalDataRoot,
      agentHost: () => agentHost,
      hostPorts: {
        operatingSystem: hostOperatingSystem,
        toolsNamespace: options.toolsNamespace ?? options.brandId,
      },
      ...(options.delegationControl?.lifetimeCap !== undefined && {
        lifetimeCap: options.delegationControl.lifetimeCap,
      }),
      ownership: options.agentHost?.ownership ?? STORAGE_OWNERSHIP,
      workspaces: delegationWorkspaces,
    });
    let chatDelegationTurn: DaemonDelegationParents['chatTurn'] | undefined;
    let hostedDelegation: MainHostedDelegation | undefined;
    let hostedRuns: DaemonChatMainHosted | undefined;
    let turnWithoutDelegates:
      | Parameters<
          typeof createDaemonDelegationMessages
        >[0]['turnWithoutDelegates']
      | undefined;
    if (
      evaluateStorageWrite(
        'delegation_records',
        'daemon',
        options.agentHost?.ownership ?? STORAGE_OWNERSHIP,
      ).allowed
    )
      ledgerDelegates = createDaemonLedgerDelegates(delegationBrokers);
    const delegationControl = createDaemonDelegationControlModules({
      dataRoot: canonicalDataRoot,
      toolsNamespace: options.brandId,
      resolveScope,
      ...(options.agentHost?.ownership !== undefined && {
        ownership: options.agentHost.ownership,
      }),
      turnSpawn: async (params, context) =>
        (await hostedDelegation?.turnSpawn(params, context)) ?? null,
      localRuntime: {
        ...createDaemonDelegationStops(delegationBrokers),
        ...(evaluateStorageWrite(
          'delegation_records',
          'daemon',
          options.delegationControl?.ownership ??
            options.agentHost?.ownership ??
            STORAGE_OWNERSHIP,
        ).allowed &&
          createDaemonDelegationMessages({
            brokers: delegationBrokers,
            chatTurn: (target) => chatDelegationTurn?.(target),
            turnWithoutDelegates: (target) =>
              turnWithoutDelegates?.(target) === true,
          })),
      },
      ...options.delegationControl,
      scopeFence: (scope, chat) => delegationBrokers.holdScope(scope, chat),
    });
    const pipelineShared =
      cloudAccount && options.cloudAccount?.cloud
        ? createDaemonPipelineSharedModule(
            cloudAccount,
            options.cloudAccount.cloud,
            () => runtime.dispatcher,
          )
        : undefined;
    const shareTargetReads =
      cloudAccount && options.cloudAccount?.cloud
        ? createDaemonShareTargetReads(cloudAccount, options.cloudAccount.cloud)
        : undefined;
    const botModeSources = {
      workspace: workspaceContextStore,
      authority: cloudAccount?.authority,
      reads: shareTargetReads,
    };
    const pipelineShareTargets =
      cloudAccount && options.cloudAccount?.cloud && shareTargetReads
        ? createDaemonPipelineShareTargetsModule({
            reads: shareTargetReads,
            cloudRunsAvailable: createDaemonCloudRunsAvailability({
              cloud: options.cloudAccount.cloud,
              buildVersion: options.buildVersion,
              fetch: withCloudEnvelopeRejection(cloudAccount.authority),
              readCloudCredentials: readFencedCloudCredentials.bind(
                null,
                cloudAccount.authority,
              ),
            }),
          })
        : undefined;
    const automationShared =
      cloudAccount && options.cloudAccount?.cloud
        ? createDaemonAutomationSharedModule(
            cloudAccount,
            options.cloudAccount.cloud,
            {
              environment: options.environment,
              saveImpact: daemonSaveImpactPorts({
                dataRoot: canonicalDataRoot,
                cloudAccount,
                context: workspaceContextStore,
              }),
            },
          )
        : undefined;
    const pluginShared =
      cloudAccount && options.cloudAccount?.cloud
        ? createDaemonPluginSharedModule(cloudAccount, {
            cloud: options.cloudAccount.cloud,
          })
        : undefined;
    const publicationComments =
      cloudAccount && options.cloudAccount?.cloud
        ? createDaemonPublicationCommentsModule(
            cloudAccount,
            options.cloudAccount.cloud,
            canonicalDataRoot,
          )
        : undefined;
    const runShareSources: {
      telemetry?: DaemonTelemetrySyncModuleHandle['forShare'];
      git?: Pick<GitRepositoryReader, 'read'>;
    } = {};
    const prepareRunShare = (
      account: DaemonCloudAccountServices,
    ): ReturnType<typeof createDaemonRunSharePreparation> => {
      const roots = daemonChatFileRoots(resolveScope, { canonicalDataRoot });
      return async (params, attempt) => {
        const { telemetry, git } = runShareSources;
        if (!telemetry || !git)
          throw new CanopyOperationError({
            kind: 'unavailable',
            message: 'The background service is still starting. Try again.',
            retry: { kind: 'same_request' },
          });
        return createDaemonRunSharePreparation({
          dataRoot: canonicalDataRoot,
          cloudAccount: account,
          telemetry,
          git,
          checkout: sharedRunCheckouts({
            review: () => repoShadowHosts?.review,
            homeFolder: async (chat) => {
              const rootId = (await roots.voiceRoot?.(chat)) ?? null;
              return rootId === null
                ? null
                : roots.resolveFileRoot(chat, rootId);
            },
          }),
          viewSecrets: () =>
            secretGuard.viewSecrets(() => noChatSecretSaved(canonicalDataRoot)),
        })(params, attempt);
      };
    };
    const publicationCommentWatch =
      cloudAccount && options.cloudAccount?.cloud
        ? createDaemonPublicationCommentWatchModule({
            cloudAccount,
            cloud: options.cloudAccount.cloud,
            dataRoot: canonicalDataRoot,
            os: platform.os,
            diagnostics: diagnosticsLog,
            prepareShare: prepareRunShare(cloudAccount),
          })
        : undefined;
    const skillShared =
      cloudAccount && options.cloudAccount?.cloud
        ? createDaemonSkillSharedModule(
            cloudAccount,
            options.cloudAccount.cloud,
          )
        : undefined;
    const pluginReads = createDaemonPluginReads({
      dataRoot: canonicalDataRoot,
      canopyJson: desktopSharedCanopyJsonSource,
      platform: platform.os,
      brandId: options.brandId,
    });
    const collectionReceipts = new CollectionReceiptChannel(canonicalDataRoot);
    const collectionStore = createDaemonCollectionStore({
      dataRoot: canonicalDataRoot,
    });
    const catalogCollections = createDaemonCatalogCollections({
      dataRoot: canonicalDataRoot,
      store: collectionStore,
    });
    const collectionShared =
      cloudAccount && options.cloudAccount?.cloud
        ? createDaemonCollectionSharedModule(cloudAccount, {
            cloud: options.cloudAccount.cloud,
            links: collectionStore,
          })
        : undefined;
    const integrationSourceRepository = createDaemonSourceRepositoryStar({
      sourceRepositoryUrl: options.sourceRepositoryUrl,
      environment: options.environment,
      ...(options.starSourceRepository && {
        starRepository: options.starSourceRepository,
      }),
    });
    const integrationCredentialValidate =
      createDaemonIntegrationCredentialValidate({
        dataRoot: canonicalDataRoot,
        egressPolicy: createDaemonEgressPolicy(),
        cloud: options.cloudAccount?.cloud ?? null,
        cloudDisplayName: `${brandDisplayName} Cloud`,
        gateway: {
          secureDataRoot: options.secureDataRoot,
          readAccount: async () =>
            cloudAccount ? cloudAccount.authority.read() : { kind: 'inactive' },
          custody: {
            served: modelGatewayCustody.served,
            authorize: (input) => modelGatewayCustody.authorize(input),
            readDevice: () => modelGatewayCustody.readDevice(),
            probe: (params, context) => {
              const probe = modelGatewayCustodyModule?.validationProbe;
              if (!probe)
                return Promise.reject(
                  new CanopyOperationError({
                    kind: 'capability_unavailable',
                    code: MODEL_GATEWAY_CUSTODY_ERROR_CODES.notServed,
                    message: 'This core does not hold the AI gateway keys yet.',
                    retry: { kind: 'never' },
                  }),
                );
              return Promise.resolve(probe(params, context));
            },
          },
        },
        ...(options.validateLinearToken && {
          validateLinearToken: options.validateLinearToken,
        }),
      });
    const cloudAccountSignIn = createDaemonCloudAccountSignIn({
      cloud: options.cloudAccount?.cloud ?? null,
      dataRoot: canonicalDataRoot,
      egressPolicy: createDaemonEgressPolicy(),
    });
    const signInAccount = cloudAccountModule ? cloudAccount : undefined;
    cloudAccountDaemonSignIn = signInAccount
      ? createDaemonCloudAccountDaemonSignIn({
          transport: cloudSignInTransport,
          authority: signInAccount.authority,
          onCommitted: () => void signInAccount.start().catch(() => false),
          vaultProtection: () => daemonVaultProtectionState(ownedVault),
          client: {
            name: `${brandDisplayName} CLI`,
            deviceId: `core-daemon-${createHash('sha256').update(canonicalDataRoot).digest('hex').slice(0, 32)}`,
            version: options.buildVersion.slice(0, 128) || null,
            hostname: hostname().trim().slice(0, 255) || null,
          },
        })
      : undefined;
    const linearSearchOptions = createDaemonLinearIssuesSearchOptions({
      dataRoot: canonicalDataRoot,
      egressPolicy: createDaemonEgressPolicy(),
      linearCredentials,
      legacyGeneration: linearOwned
        ? null
        : (): Promise<string | null> => linearGeneration(credentialIdentity),
      needsApp: linearNeedsApp,
    });
    const linearPresenceSource = {
      linearCredentials,
      owned: linearOwned,
    };
    const readPreviewAccountId = async (): Promise<string> => {
      const current = await cloudAccount?.requests.current();
      return current?.kind === 'ready' ? (current.accountId ?? '') : '';
    };
    const linearReadSource: DaemonIntegrationLinearSource = {
      credentials: linearCredentials,
      legacyGeneration: linearOwned
        ? null
        : (): Promise<string | null> => linearGeneration(credentialIdentity),
      accountId: readPreviewAccountId,
      endpoint: resolveDaemonLinearSearchEndpoint(),
      ...daemonLinearEgressGuards(
        canonicalDataRoot,
        createDaemonEgressPolicy(),
      ),
    };
    const linearPreviewReader =
      createDaemonLinearPreviewReader(linearReadSource);
    const organizationIssueTrackers = hasIssueTrackerChoice()
      ? createDaemonOrganizationIssueTrackers({
          cloud: options.cloudAccount?.cloud ?? null,
          buildVersion: options.buildVersion,
          ...(cloudAccount && {
            fetch: withCloudAccountRejection(cloudAccount.authority),
            readCloudCredentials: readFencedCloudCredentials.bind(
              null,
              cloudAccount.authority,
            ),
            readSignedInAccountId: signedInAccountId.bind(
              null,
              cloudAccount.authority,
            ),
          }),
        })
      : undefined;
    const jira = createDaemonJira({
      dataRoot: canonicalDataRoot,
      egressPolicy: createDaemonEgressPolicy(),
      identity: credentialIdentity,
      authority: jiraCredentials,
      accountId: readPreviewAccountId,
    });
    const integrationIssueTracker = createDaemonIssueTracker({
      providers: [jira.provider],
      connections: [jira.connections],
      hasTrackerChoice: hasIssueTrackerChoice,
      linear: {
        search: linearSearchOptions,
        reader: linearPreviewReader,
        presence: linearPresenceSource,
        ...(linearCredentialSaver && {
          credentialSaver: linearCredentialSaver,
        }),
      },
      trackerInEffect: createDaemonIssueTrackerInEffect({
        dataRoot: canonicalDataRoot,
        ...(organizationIssueTrackers && {
          readOrganizationChoice: organizationIssueTrackers.read,
        }),
      }),
    });
    const mcpHarnessInstalls = createDaemonMcpHarnessInstalls({
      dataRoot: canonicalDataRoot,
      environment: options.environment,
    });
    const catalogBlueprints = createDaemonCatalogBlueprints({
      ...(cloudAccount && { requests: cloudAccount.requests }),
      dataRoot: canonicalDataRoot,
      cloud: options.cloudAccount?.cloud ?? null,
    });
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
    const skillContext = createDaemonSkillContext({
      dataRoot: canonicalDataRoot,
      authorityId,
      platform: platform.os,
      workspaceContext,
      ...(cloudAccount && { cloudAccount }),
      ...(skillShared && { skillShared }),
    });
    const skillCatalogList = createDaemonSkillCatalogList({
      dataRoot: canonicalDataRoot,
      context: skillContext,
      ...(options.bundledSkillsDir !== undefined && {
        bundledSkillsDir: options.bundledSkillsDir,
      }),
      cloud: options.cloudAccount?.cloud ?? null,
      readiness: {
        mcpRepository: mcpServerRepository,
        inventory: invocableInventory.module,
      },
    });
    const mcpProxyPort = createDaemonMcpProxyPort({
      preferences: () => preferenceDocument?.hostStore,
    });
    const providerAuthState = createProviderAuthStateMachine({
      epoch: randomUUID(),
    });
    const ownClaudeKey = createOwnClaudeKeyReader(
      () => options.environment,
      userEnvironmentVault.injector,
    );
    const claudeFolderSaved = createSettingsClaudeFolderReader(
      userEnvironmentVault.injector,
    );
    const signInTokenInSettings = createSettingsSignInTokenReader(
      userEnvironmentVault.injector,
    );
    const claudeAuthStatus =
      options.providerAuthClaudeStatus ??
      createDaemonClaudeAuthStatusPort({
        os: platform.os,
        brandEnvPrefixes: brandEnvPrefixesFor(options.brandId),
        userEnvironment,
        userEnvironmentInjector: userEnvironmentVault.injector,
      });
    const claudeFolders = createDaemonClaudeFolders({
      probe: (folder, signal) =>
        createDaemonClaudeAuthStatusPort({
          os: platform.os,
          brandEnvPrefixes: brandEnvPrefixesFor(options.brandId),
          userEnvironment,
          baseEnvironment: {
            ...process.env,
            ...claudePlaceEnvironment(folder),
          },
        }).probe({ ...(signal && { signal }) }),
    });
    const codexAuthStatus =
      options.providerAuthCodexStatus ??
      createDaemonCodexAuthStatusPort({
        os: platform.os,
        environment: options.environment,
        dataRoot: canonicalDataRoot,
        launcher: () => homeCodexLauncher,
        userEnvironmentInjector: userEnvironmentVault.injector,
      });
    const probeProviderAuth = (
      provider: 'claude' | 'codex',
    ): Promise<CoreProviderAuthStatus> =>
      (provider === 'claude' ? claudeAuthStatus : codexAuthStatus).probe();
    const usesCustomProfile = (provider: 'claude' | 'codex'): boolean =>
      provider === 'claude'
        ? setsProfileVariable(process.env, 'CLAUDE_CONFIG_DIR', platform.os)
        : checksOtherCodexHome(options.environment, process.env, platform.os);
    const providerAuth = createCoreProviderAuthModule({
      machine: providerAuthState,
      codexStatus: codexAuthStatus,
      claudeStatus: claudeAuthStatus,
    });
    const providerSignIn = createDaemonProviderSignIn({
      login: (signal) => {
        if (!homeCodexLauncher)
          return Promise.reject(new Error('Codex cannot run here.'));
        return startCodexDeviceLogin(
          {
            ...daemonCodexAccountReadOptions(
              {
                os: platform.os,
                environment: options.environment,
                dataRoot: canonicalDataRoot,
              },
              homeCodexLauncher,
            ),
            timeoutMs: PROVIDER_SIGN_IN_TTL_MS + 60_000,
          },
          signal,
        );
      },
      readAccount: () => codexAuthStatus.probe(),
      onVerified: (status) =>
        void providerAuthState.observe({
          provider: 'codex',
          kind: 'managed_commit',
          reason: 'cli-login',
          status,
          fingerprint: status.authFingerprint ?? null,
          forceInvalidation: false,
          explicitInvalidationApplied: true,
        }),
      desktopConnected: () =>
        remoteControlHostLeases.current?.some(
          ({ interfaceKind }) => interfaceKind === 'desktop',
        ) === true,
      credentialHome: () =>
        resolveCodexHomeFromEnvironment({
          environment: options.environment,
          os: platform.os,
        }),
    });
    endProviderSignIns = providerSignIn.leaseEnded;
    const runtimeStop = createDaemonRuntimeStop();
    const runtimeSetup = createDaemonRuntimeSetupModule({
      lifetime: daemonLifetimeMode(options),
      vault: ownedVault,
      legacySecrets: (vaultUsable) =>
        readLegacySecretReport(legacySecrets, vaultUsable),
      cloudAccount: () =>
        options.cloudAccount?.cloud ? cloudAccount?.authority : undefined,
      customProfiles: {
        claude: setsProfileVariable(
          process.env,
          'CLAUDE_CONFIG_DIR',
          platform.os,
        ),
        codex: setsProfileVariable(
          options.environment,
          'CODEX_HOME',
          platform.os,
        ),
      },
      providerStatus: (provider, signal, checkUserSupplied) =>
        providerAuth.readStatus(provider, signal, { checkUserSupplied }),
    });
    const packageAnalysis = createDaemonPackageAnalysisModule({
      subject: {
        dataRoot: canonicalDataRoot,
        platform: platform.os,
        inventory: invocableInventory.module,
        reference: {
          skillContext,
          readDisabledPolicy: invocableInventory.readDisabledPolicy,
          isOrganizationSkill: isOrganizationSkillSourceId,
          bundledSkillsDir: () =>
            resolveDaemonBundledSkillsDir({
              brandId: options.brandId,
              env: options.environment,
            }),
        },
      },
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
    const automationStore = new AutomationStore(
      canonicalDataRoot,
      flushDirectory,
      os === 'win32',
    );
    const automationStoreModule = (
      host?: AutomationSchedulerHost,
      manageHost?: AutomationManageHost,
      unattended?: AutomationUnattendedRunner,
      remote?: AutomationManageRemoteOptions,
      appSaves?: AutomationAppSaves,
    ): RuntimeModule =>
      createAutomationStoreModule(
        automationStore,
        host && {
          host,
          options: {
            warn: (message) =>
              DAEMON_PREFERENCE_LOG.warn(message, { consumer: 'automations' }),
            ...(unattended && { unattended }),
          },
        },
        manageHost,
        remote,
        appSaves,
      );
    const automationRuns = createDaemonAutomationRunsModule({
      dataRoot: canonicalDataRoot,
    });
    const modelHarnesses = createDaemonModelHarnesses({
      dataRoot: canonicalDataRoot,
    });
    const dictationProcesses = createExecutionProcessServices({
      os,
      ...(nativePath !== undefined && { nativePath }),
    });
    const speechModels = createDaemonSpeechModels({
      ...(options.terminals && {
        dictationWorker: {
          hosts: createDaemonExecutionHostPort({
            services: dictationProcesses,
            cwd: canonicalDataRoot,
            environment: () => options.environment,
            ...(options.terminals.shell && { shell: options.terminals.shell }),
          }),
          shutdown: (): Promise<void> => dictationProcesses.shutdown(),
        },
      }),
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
    const modelGatewayCatalog = createDaemonModelGatewayCatalog({
      dataRoot: canonicalDataRoot,
      cloud: options.cloudAccount?.cloud ?? null,
    }).module;
    const mcpAccountOps = mcpAccountServices.module;
    const accountMcpRefs: W5AccountMcpRefs | undefined = options.cloudAccount
      ?.cloud
      ? daemonAccountMcpRefs(
          createDaemonAccountMcpRefListReader(mcpAccountOps, authorityId),
        )
      : undefined;
    const organizationWorkspace =
      w5?.events &&
      createOrganizationWorkspaceReader(
        {
          host: w5.events.port(),
          getReceiptStore: w5.getReceiptStore,
          pathFlavor: platform.os === 'win32' ? 'win32' : 'posix',
        },
        accountMcpRefs,
      );
    const removalWaits = new AbortController();
    const approvalWaits = new AbortController();
    let mcpOAuthSweepHost: CoreMcpRemovalHost | undefined;
    const deferredMcpRemovalClear =
      mcpOAuth &&
      createDeferredMcpRemovalCredentialClear({
        clear: (serverId) =>
          mcpOAuth?.custody.clearServer(serverId) ?? Promise.resolve(),
        isUnavailable: (error) =>
          error instanceof McpOAuthTokenStoreUnavailableError,
        warn: (serverId) =>
          DAEMON_PREFERENCE_LOG.warn(
            'MCP server removed with its sign-ins left until the sign-in store opens',
            { serverId },
          ),
      });
    const catalogMcpCurated = createDaemonCatalogMcpCurated({
      dataRoot: canonicalDataRoot,
      secureFiles: platform.secureFiles,
      mcpServerRepository: mcpServerStore.repository,
      curatedCatalog: curatedMcpCatalog,
      ...(organizationIssueTrackers && {
        onOrganizationSetupWrite: organizationIssueTrackers.expire,
      }),
      installedItemPreferences: () => preferenceDocument?.readTyped(),
      installedItemIntent: () => preferenceDocument,
      ...(workspaceContextStore && { workspaceContext: workspaceContextStore }),
      removalPreferences: (): DaemonMcpRemovalPreferences | undefined => {
        const document = preferenceDocument;
        if (!document) return undefined;
        return {
          read: (): ReturnType<DaemonMcpRemovalPreferences['read']> =>
            readMcpRemovalPreferencesAuthority(document),
          update: (updater): Promise<unknown> =>
            document.hostStore.update(updater),
          admitWrite: (): void => document.writes.admit('client'),
          saves: {
            heldBy: () => document.savesHeldBy(),
            readStored: () => document.readTyped(),
            waitUntilOpen: async (signal) => {
              await document.waitForSavesOpen(
                AbortSignal.any([
                  removalWaits.signal,
                  AbortSignal.timeout(MCP_REMOVAL_SAVES_WAIT_MS),
                  ...(signal ? [signal] : []),
                ]),
              );
              return removalWaits.signal.aborted ? 'stopping' : 'settled';
            },
          },
        };
      },
      onMcpServerCustody: mcpServerStore.clearHealthForServer,
      ...(deferredMcpRemovalClear && {
        clearMcpServerCredentials: (serverId: string): Promise<void> =>
          deferredMcpRemovalClear.clear(serverId),
        onMcpRemovalHost: (host: CoreMcpRemovalHost): void => {
          mcpOAuthSweepHost = host;
        },
      }),
      cloud: options.cloudAccount?.cloud ?? null,
      buildVersion: options.buildVersion,
      ...(cloudAccount && {
        fetch: withCloudAccountRejection(cloudAccount.authority),
      }),
      readCloudCredentials: async () => {
        const authority = cloudAccount?.authority;
        if (!authority) return null;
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
      ...(organizationWorkspace && { organizationWorkspace }),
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
    if (mcpOAuth && deferredMcpRemovalClear) {
      const { custody } = mcpOAuth;
      let swept = false;
      let sweeping = false;
      custody.onEvent((event) => {
        const host = mcpOAuthSweepHost;
        if (event.kind !== 'resync' || sweeping) return;
        if (!host || !custody.gate.isOpen()) return;
        sweeping = true;
        void (async (): Promise<void> => {
          if (!swept)
            swept = await sweepMcpRemovalCredentialOrphans(
              mcpServerRepository,
              host,
            );
          await deferredMcpRemovalClear.replay(mcpServerRepository, host);
        })()
          .catch(() => undefined)
          .finally(() => {
            sweeping = false;
          });
      });
    }
    const mcpManagement =
      cloudAccount && mcpAccountManagementFor(cloudAccount.authority);
    const mcpServerManagement = createMcpServerManagement(
      canonicalDataRoot,
      desktopSharedWorkspaceConfigNormalizer,
      cloudAccount && mcpManagement
        ? {
            authority: cloudAccount.authority,
            requests: cloudAccount.requests,
            mcpConnections: cloudAccount.mcpConnections,
            ...mcpManagement,
          }
        : undefined,
    );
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
    const agentAccess: { checks?: StoredAgentAccess | undefined } = {};
    const agentDefinitionsHandle = createDaemonAgentDefinitions({
      dataRoot: canonicalDataRoot,
      os: platform.os,
      brandId: options.brandId,
      access: () => agentAccess.checks,
      onChange: () => void refreshTurnAgents(),
    });
    const agentDefinitions = agentDefinitionsHandle.module;
    const agentProjectLinks: { resolve?: PersonalOrgLinkResolver } = {};
    let modelGatewayDeviceUse: DaemonModelGatewayDeviceUse | undefined;
    const turnOwnerSources = {
      dataRoot: canonicalDataRoot,
      workspaceContext: (): typeof workspaceContextStore =>
        workspaceContextStore,
      personalOrgLink: (): PersonalOrgLinkResolver | undefined =>
        agentProjectLinks.resolve,
    };
    const gatewayModels = createDaemonGatewayModels({
      readIndex: async () =>
        (
          await readDaemonModelGatewayIndex({
            custody: modelGatewayCustody,
            ...(gatewayCloudAccount && { cloudAccount: gatewayCloudAccount }),
            ...(modelGatewayDeviceUse && { deviceUse: modelGatewayDeviceUse }),
          })
        )?.index,
      readCatalog: () =>
        readDaemonGatewayCatalog({
          dataRoot: canonicalDataRoot,
          cloud: options.cloudAccount?.cloud ?? null,
        }),
      readCodexAccountModels: createDaemonCodexAccountModels(),
      owner: createDaemonTurnWorkOwner(turnOwnerSources),
    });
    const turnAgents = createDaemonTurnAgents({
      store: () => agentDefinitionsHandle.store,
      access: () => agentAccess.checks,
      gatewayModels,
      organizationAllows: createOrganizationAgentCheck({
        dataRoot: canonicalDataRoot,
        workspace: () => organizationWorkspace,
        accountId: async () =>
          (await readLoggedInAccount(cloudAccount)).entry?.accountId ??
          undefined,
      }),
    });
    const refreshTurnAgents = (): Promise<void> =>
      turnAgents.refresh().catch((error: unknown): void =>
        DAEMON_PREFERENCE_LOG.warn('Agents could not be read', {
          error: error instanceof Error ? error.name : typeof error,
        }),
      );
    void refreshTurnAgents();
    undo.push(
      ...[
        gatewayCloudAccount?.onAccountChanged(() => void refreshTurnAgents()),
        modelGatewayCustody.onChange(() => void refreshTurnAgents()),
      ].flatMap((stop) =>
        stop ? [(): Promise<void> => Promise.resolve(stop())] : [],
      ),
    );
    const agentGuard = createDaemonAgentResourceContextGuard({
      workspaceContext,
      ...(cloudAccount && { cloudAccount }),
      dataRoot: canonicalDataRoot,
      personalOrgLink: (projectId, organizationId) =>
        agentProjectLinks.resolve?.(projectId, organizationId) ??
        Promise.resolve('unknown'),
    });
    const {
      module: agentSharing,
      hostBridge: sharingHost,
      storedAccess,
    } = createDaemonAgentSharingModule({
      store: agentDefinitionsHandle.store,
      ...(agentGuard && { guard: agentGuard }),
      ...(options.cloudAccount?.cloud?.apiNamespace
        ? { apiNamespace: options.cloudAccount.cloud.apiNamespace }
        : {}),
      ...(options.brandId ? { brandInternalName: options.brandId } : {}),
    });
    agentAccess.checks = storedAccess;
    const automationSchedules = createDaemonAutomationSchedulesModule({
      dataRoot: canonicalDataRoot,
      store: automationStore,
      workspaceContext: () => workspaceContextStore,
      account: () => readLoggedInAccount(cloudAccount),
      personalOrgLink: (projectId, organizationId, onReadFailure) =>
        agentProjectLinks.resolve?.(projectId, organizationId, onReadFailure) ??
        Promise.resolve('unknown'),
    });
    const agentProcessPids = createDaemonAgentProcessPids({
      dataRoot: canonicalDataRoot,
      platform: platform.os,
    });
    let claudeTerminalRuleSource: DaemonClaudeTerminalRuleSource | undefined;
    const claudeTerminalHooks = createClaudeTerminalHooks({
      owner: () => helperHost?.claudeTerminalOwner,
      rules: () => claudeTerminalRuleSource,
      approvalDefault: (scope) =>
        readDaemonApprovalDefault(runtime.dispatcher, hostCaller, scope),
      chatRepository: () => agentHost?.repository?.(),
      botHome: createClaudeTerminalBotHome(canonicalDataRoot),
      ...claudeTerminalLaunchEnvNames(),
      platform: process.platform,
      stopping: approvalWaits.signal,
    });
    const claudeTerminal = createClaudeTerminalModule({
      cancelApprovals: (sessionKey, scope) =>
        claudeTerminalHooks.cancelTurn(sessionKey, scope),
      chats: () => agentHost?.claudeTerminalInterrupts,
    });
    const approvalRulesWithClaudeTerminals = (
      runtime: ReturnType<typeof createDaemonApprovalRulesRuntime>,
    ): RuntimeModule => {
      claudeTerminalRuleSource = runtime.claudeTerminalRules;
      return runtime.module;
    };
    const githubRefreshLedger = createDaemonGitHubRefreshLedger({
      dataRoot: canonicalDataRoot,
      platform: platform.os,
    });
    const splitMapPassingHolds = new Set<'splitLock'>(['splitLock']);
    const githubSplitMap = createDaemonGitHubSplitMapModule({
      dataRoot: canonicalDataRoot,
      os: platform.os,
      admitWrite: async ({ projectId, worktreeId }) => {
        const key = await worktreeFenceKey(
          projectId,
          worktreeId,
          lookupWorktreeRoot,
        );
        return mutationFence.admit(
          key,
          undefined,
          'fence',
          splitMapPassingHolds,
        );
      },
      admitDelete: async ({ projectId, worktreeId }) => {
        try {
          mutationFence.assertHeld(
            worktreeDataFenceKey(projectId, worktreeId),
            'dataCleanup',
          );
          return (): void => undefined;
        } catch (error) {
          const details =
            error instanceof CanopyOperationError
              ? error.payload.details
              : undefined;
          const notHeld =
            typeof details === 'object' &&
            details !== null &&
            !Array.isArray(details) &&
            details.fence === 'notHeld';
          if (!notHeld) {
            throw error;
          }
        }
        const key = await worktreeFenceKey(
          projectId,
          worktreeId,
          lookupWorktreeRoot,
        );
        return mutationFence.admit(
          key,
          undefined,
          'fence',
          splitMapPassingHolds,
        );
      },
    });
    const githubSplitWorkflow = createDaemonGitHubSplitWorkflow({
      planInputs: (projectId, worktreeId, signal) =>
        prepareSplitInputs(
          {
            dataRoot: canonicalDataRoot,
            root: lookupWorktreeRoot,
            writes: () => directory?.writes,
            reader: () => pullRequestReads?.prTrackingReader,
            read: async (read, cwd, abort) => {
              if (!directory) throw new Error('Git is unavailable.');
              return directory.git.read(read, cwd, {
                signal: AbortSignal.any([
                  abort,
                  AbortSignal.timeout(GIT_PROBE_TIMEOUT_MS),
                ]),
                environment: undefined,
              });
            },
          },
          projectId,
          worktreeId,
          signal,
        ),
      dataRoot: canonicalDataRoot,
      resolveKey: (workspaceId, worktreeId) =>
        worktreeFenceKey(workspaceId, worktreeId, lookupWorktreeRoot),
      hostCoordination: createDaemonSplitWorkflowHostCoordination({
        authorityId,
        lookupWorktreeRoot,
        getChatScopes: () => agentHost?.activeChatScopes?.() ?? [],
        mutationFence,
        getPipelines: () => pipelines,
      }),
    }).module;
    let selectWorktreeDiscardGitExecutable:
      | ((signal: AbortSignal) => Promise<string>)
      | undefined;
    const inspectionOptions: DaemonWorktreeDiscardDescribeOptions = {
      ...options.worktreeDiscard?.describe,
      dataRoot: canonicalDataRoot,
      os: platform.os,
      removalSlots,
      canopyJson:
        options.worktreeDiscard?.describe?.canopyJson ??
        desktopSharedCanopyJsonSource,
      selectGitExecutable:
        options.worktreeDiscard?.describe?.selectGitExecutable ??
        ((signal): Promise<string> =>
          selectWorktreeDiscardGitExecutable
            ? selectWorktreeDiscardGitExecutable(signal)
            : Promise.reject(
                canopyCapabilityUnavailableError(
                  'Validated git executable is unavailable on this daemon composition.',
                ),
              )),
    };
    const worktreeDiscardDescribe =
      createDaemonWorktreeDiscardDescribeModule(inspectionOptions);
    const worktreeDiscardExecuteOwnership =
      options.worktreeDiscard?.execute?.ownership ?? STORAGE_OWNERSHIP;
    const worktreeDiscardExecute = isDaemonRemovalHostAdmitted(
      platform.os,
      worktreeDiscardExecuteOwnership,
    )
      ? createDaemonWorktreeDiscardExecuteModule({
          ...inspectionOptions,
          ...options.worktreeDiscard?.execute,
          ownership: worktreeDiscardExecuteOwnership,
        })
      : undefined;
    const accountProxySessionAccounts =
      createDaemonAccountProxySessionAccountsModule();
    const githubWorktreeReads: Pick<
      DaemonPrPollerHostOptions,
      'dataRoot' | 'normalizer' | 'listRepoEntries' | 'readGit'
    > = {
      dataRoot: canonicalDataRoot,
      normalizer: desktopSharedWorkspaceConfigNormalizer,
      listRepoEntries: createDaemonWorktreeRepoEntriesLister({
        dataRoot: canonicalDataRoot,
        normalizer: desktopSharedWorkspaceConfigNormalizer,
        isGitRepo: () => repoEntriesGitProbe,
      }),
      readGit: async (read, repoPath, signal) => {
        if (!directory) throw new Error('Git is unavailable.');
        return directory.git.read(read, repoPath, {
          signal: AbortSignal.any([
            signal,
            AbortSignal.timeout(GIT_PROBE_TIMEOUT_MS),
          ]),
          environment: undefined,
        });
      },
    };
    const githubWorktreeStatus = createDaemonGitHubWorktreeStatusModule({
      ...githubWorktreeReads,
      prTrackingReader: () => pullRequestReads?.prTrackingReader,
    });
    const worktreeRemovalAdmission = createDaemonWorktreeRemovalAdmissionModule(
      {
        dataRoot: canonicalDataRoot,
        gitReader: () => directory?.git,
        probeTimeoutMs: GIT_PROBE_TIMEOUT_MS,
        removalSlots,
      },
    );
    const externalProjectLedgerStore = createExternalProjectLedgerStore({
      dataRoot: canonicalDataRoot,
      platform: platform.os,
      lock: {
        ensurePrivateLockDirectory,
        withOwnerLockFile,
        flushDirectory: (directory) => flushDirectory(directory, { os }),
      },
    });
    const externalProjectLedger = createCoreExternalProjectLedgerModule(
      externalProjectLedgerStore,
    );
    const foreignActivityStore = createDaemonForeignActivityStore({
      dataRoot: canonicalDataRoot,
      os: platform.os,
      resolveWorkspace: async (
        workspaceId: string,
      ): Promise<DaemonForeignActivityWorkspaceResolution> => {
        const [config, entry] = await Promise.all([
          readWorkspaceConfigDetailedFromDataRoot(
            canonicalDataRoot,
            workspaceId,
          ),
          readWorkspaceIndexEntryFromDataRoot(
            canonicalDataRoot,
            workspaceId,
          ).catch((): null => null),
        ]);
        if (config.authority === 'unreadable') {
          return { status: 'unreadable' };
        }
        if (config.authority === 'missing' || config.ownerMalformed) {
          return { status: 'invalid' };
        }
        return {
          status: 'ok',
          context: config.owner
            ? {
                kind: 'organization',
                organizationId: config.owner.organizationId,
              }
            : { kind: 'personal' },
          name: entry?.name ?? 'Project',
        };
      },
    });
    undo.push(() => Promise.resolve(foreignActivityStore.dispose()));
    const foreignActivity =
      createCoreForeignActivityModule(foreignActivityStore);
    let prPollerRecords: DaemonPrPollerRecords | undefined;
    let prPollerWatchers: WatcherStore | undefined;
    const servePrPollerWatchers = (
      bundle: ReturnType<typeof createDaemonWatcherStoreModule>,
    ): RuntimeModule => {
      prPollerWatchers = bundle.store;
      return bundle.module;
    };
    let hookStarts: DaemonHookStarts | undefined;
    const prPollerHandover: DaemonPrPollerHandover = {
      hookFiring: () => {
        if (!hookStarts) throw new Error('core-daemon starts no hooks.');
        return hookStarts.firing;
      },
      ownsHookStarts: async () =>
        (await hookStarts?.ownsStarts()) === true &&
        (await userEnvironmentVault.injector.prime().then(
          () => true,
          () => false,
        )),
      armArchiveOnMerge: (input) =>
        workEntryAutoDeleteHost.armArchiveOnMerge(input),
    };
    const githubPrPoller = createDaemonGitHubPrPoller({
      host: createDaemonPrPollerHost({
        ...githubWorktreeReads,
        handover: prPollerHandover,
        platform: platform.os,
        ledger: githubRefreshLedger.store,
        fences: mutationFence,
        github: () => pullRequestReads?.pollerReads,
        cloudAccount: () => cloudAccount?.authority,
        records: () => prPollerRecords,
        watchers: () => prPollerWatchers,
        writeGit: () => directory?.writes,
        sourceHead: async (source, subject) => {
          if (!operationService)
            throw new Error('The operation ledger is unavailable.');
          return operationService.sourceHead(source, subject);
        },
        hookSources: createDaemonHookSourceHost({
          dataRoot: canonicalDataRoot,
          canopyJson: daemonHookCanopyJsonSource,
          normalizer: desktopSharedWorkspaceConfigNormalizer,
          normalizeHookInputMap: desktopSharedHookNormalizer,
          repoRoot: (path) =>
            directory
              ? gitReferenceRepoRoot(directory.git, GIT_PROBE_TIMEOUT_MS)(path)
              : Promise.resolve(path),
          settleManifestReads: true,
        }),
        normalizeHookInputMap: desktopSharedHookNormalizer,
        organizationProjectsAvailable: () =>
          workspaceContextStore?.organizationProjectsAvailable() === true,
        scriptTimeoutMinutes: async () => {
          const read = await preferenceDocument?.readTyped();
          if (!read || read.authority === 'unreadable')
            throw new Error('The preferences could not be read.');
          return read.preferences.scriptTimeoutMinutes;
        },
        ...options.githubPrPollerTesting,
        automaticPollAllowed: () =>
          createDaemonEgressPolicy().allowsAutomaticDaemonCall(
            'github.pr-poll',
          ),
        warn: (message, error) => {
          process.stderr.write(
            `${JSON.stringify({
              level: 'warn',
              message,
              ...(error instanceof Error && {
                details: { error: error.message },
              }),
            })}\n`,
          );
        },
      }),
      foregroundDataRoot: canonicalDataRoot,
    });
    undo.push(() => Promise.resolve(githubPrPoller.stop()));
    let disposePlanShare: (() => Promise<void>) | undefined;
    undo.push(() => disposePlanShare?.() ?? Promise.resolve());
    let turnToolReloads: DaemonTurnToolReloads | undefined;
    const worktreeReloads = createDaemonChatToolReloads();
    undo.push(() => Promise.resolve(worktreeReloads.close()));
    const agentDeferredTools = createDaemonAgentDeferredToolsModule({
      ownReload: (input, signal) => turnToolReloads?.ownReload(input, signal),
      ...(options.brandId ? { brandInternalName: options.brandId } : {}),
      turnHost: (recipient) => worktreeReloads.turnHost(recipient),
    });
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
      confinedReader: asyncW5ConfinedFileReader(
        windowsConfinedFs(
          platform.os,
          options.ownedChildAddon ?? daemonOwnedChildAddon(platform.os),
        ),
      ),
      getChatRepository: () => agentHost?.repository?.(),
      ownership: options.agentHost?.ownership ?? STORAGE_OWNERSHIP,
      admitScopeWrite: admitChatScopeWrite,
      turnReads: {
        models: async (params, context) =>
          (await hostedDelegation?.turnReads.models(params, context)) ?? null,
        output: async (params, context) =>
          (await hostedDelegation?.turnReads.output(params, context)) ?? null,
      },
      ...options.delegationReads,
    });
    const pluginWriteHost: Partial<CoreCatalogPluginWriteHost> = {};
    let canInstallBuiltInPlugin:
      | ((request: {
          readonly marketplaceId: string;
          readonly pluginName: string;
          readonly providers: readonly ('claude' | 'codex')[];
        }) => Promise<boolean>)
      | undefined;
    let pluginHarnessHost:
      | ReturnType<typeof createDaemonPluginHarnessInstallHost>
      | undefined;
    const marketplaceProgress = new MarketplaceProgressHub();
    const catalogInstallHost: DaemonCatalogInstallHost = {};
    const pluginMutation = new PluginMutationQueue();
    undo.push(() => Promise.resolve(pluginMutation.close()));
    const installedItemUninstall = createDaemonInstalledItemUninstall({
      channel: createInstalledItemHostChannel({ agentCustody: runCustody }),
      dataRoot: canonicalDataRoot,
      workspaceContext: () => workspaceContextStore,
      preferences: () => preferenceDocument,
      slot: createDaemonPluginMutationSlot(pluginMutation),
      harnessRecords: () => pluginHarnessHost,
      claudeLauncher: () => homeCodexLauncher,
      skillInstallState: () => skillWrites?.skillInstallState,
    });
    undo.push(() => Promise.resolve(installedItemUninstall.close()));
    const pluginWrites = createDaemonPluginWritesModule({
      productName: options.brandDisplayName,
      host: pluginWriteHost,
      progress: marketplaceProgress,
      ...options.pluginWrites,
    });
    const workspaceItems = createCoreWorkspaceItemsDaemonModule({
      dataRoot: canonicalDataRoot,
      platform: platform.os,
      coworkManagedDirName: options.coworkManagedDirName,
      customBotHome: (projectId) =>
        daemonBotStorageAuthority(canonicalDataRoot).gitHome(projectId),
      admitWorktreeImport: createAttachmentImportAdmission({
        fence: mutationFence,
        cleaned: cleanedWorktreeData,
        rootKey: ({ projectId, worktreeId }) =>
          worktreeFenceKey(projectId, worktreeId, lookupWorktreeRoot),
      }),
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
    let linkRevision = 0;
    let dismissals = 0;
    const orgProjectLinks =
      orgProjectCatalogOwner && workspaceContextStore
        ? createDaemonOrgProjectLinksModule({
            beginDismissal: () => {
              dismissals++;
              return (): void => {
                dismissals--;
                linkRevision++;
              };
            },
            catalog: orgProjectCatalogOwner.service,
            workspaceContext: workspaceContextStore,
            dataRoot: canonicalDataRoot,
            os: platform.os,
            git: () => directory?.git,
            gitTimeoutMs: GIT_PROBE_TIMEOUT_MS,
            canopyJson: desktopSharedCanopyJsonSource,
          })
        : undefined;
    if (orgProjectCatalogOwner && orgProjectLinks)
      agentProjectLinks.resolve = createDaemonPersonalOrgLinkResolver({
        catalog: orgProjectCatalogOwner.service,
        linksModule: orgProjectLinks,
      });
    const sharedMultiRepoCreations =
      cloudAccount && orgProjectCatalogOwner
        ? createDaemonSharedMultiRepoCreationsModule({
            dataRoot: canonicalDataRoot,
            cloudAccount,
            readDeviceId: () => orgProjectCatalogOwner.service.getInstallId(),
            trustedAuthorityId: authorityId,
          })
        : undefined;
    const sharedMultiRepoPrepare =
      orgProjectCatalogOwner && workspaceContextStore && cloudAccount
        ? createDaemonSharedMultiRepoPrepareModule({
            cloudAccount,
            catalog: orgProjectCatalogOwner.service,
            workspaceContext: workspaceContextStore,
            dataRoot: canonicalDataRoot,
            git: () => directory?.git,
            gitTimeoutMs: GIT_PROBE_TIMEOUT_MS,
            canopyJson: desktopSharedCanopyJsonSource,
          })
        : undefined;
    const multiRepoOwner =
      options.pipelines && !options.splitWorker
        ? createPipelineOwnerChannel()
        : undefined;
    const sharedMultiRepoCreateOwnership =
      options.sharedMultiRepoCreate?.ownership ?? STORAGE_OWNERSHIP;
    const sharedMultiRepoCreateOwner =
      (multiRepoOwner || options.sharedMultiRepoCreate?.setup) &&
      orgProjectCatalogOwner &&
      workspaceContextStore &&
      cloudAccount &&
      evaluateStorageWrite(
        'org_shared_multi_repo_creations',
        'daemon',
        sharedMultiRepoCreateOwnership,
      ).allowed
        ? createDaemonSharedMultiRepoCreateModule({
            readDeviceId: () => orgProjectCatalogOwner.service.getInstallId(),
            setup: sharedProjectSetup(multiRepoOwner),
            ...options.sharedMultiRepoCreate,
            cloudAccount,
            catalog: orgProjectCatalogOwner.service,
            workspaceContext: workspaceContextStore,
            dataRoot: canonicalDataRoot,
            os: platform.os,
            git: () => directory?.git,
            gitTimeoutMs: GIT_PROBE_TIMEOUT_MS,
            canopyJson: desktopSharedCanopyJsonSource,
            ownership: sharedMultiRepoCreateOwnership,
          })
        : undefined;
    const sharedMultiRepoCreate = sharedMultiRepoCreateOwner?.module;
    const orgMemberMultiRepoAccount = cloudAccount;
    const orgMemberMultiRepo =
      orgProjectCatalogOwner || options.orgMemberMultiRepo
        ? createDaemonOrgMemberMultiRepoModule({
            dataRoot: canonicalDataRoot,
            os: platform.os,
            ...(multiRepoOwner && { owner: multiRepoOwner }),
            organizationProjectsAvailable: () =>
              workspaceContextStore?.organizationProjectsAvailable() === true,
            selectedOrganizationId: async () => {
              const state = await workspaceContextStore?.get();
              return state?.context.kind === 'organization'
                ? state.context.organizationId
                : undefined;
            },
            ...(orgMemberMultiRepoAccount
              ? {
                  readAccount: (): ReturnType<
                    typeof orgMemberMultiRepoAccount.authority.read
                  > => orgMemberMultiRepoAccount.authority.read(),
                }
              : {}),
            ...(orgProjectCatalogOwner
              ? { catalog: orgProjectCatalogOwner.service }
              : {}),
            git: () => directory?.git,
            gitTimeoutMs: GIT_PROBE_TIMEOUT_MS,
            canopyJson: desktopSharedCanopyJsonSource,
            ...(options.orgMemberMultiRepo
              ? { overrides: options.orgMemberMultiRepo }
              : {}),
          })
        : undefined;
    const personalUpgradeOwnership =
      options.personalUpgradeConversion?.ownership ?? STORAGE_OWNERSHIP;
    const personalUpgradeDaemonAllowed = Boolean(
      orgProjectCatalogOwner &&
      workspaceContextStore &&
      cloudAccount &&
      options.cloudAccount?.cloud &&
      evaluateStorageWrite(
        'personal_organization_upgrade',
        'daemon',
        personalUpgradeOwnership,
      ).allowed,
    );
    const personalUpgradeHostChannel = personalUpgradeDaemonAllowed
      ? createPersonalUpgradeHostChannel({
          onResponderAttached: () => personalUpgradeResumeRef.trigger?.(),
        })
      : undefined;
    const personalUpgradeConversionOwner =
      personalUpgradeDaemonAllowed &&
      orgProjectCatalogOwner &&
      workspaceContextStore &&
      cloudAccount &&
      options.cloudAccount?.cloud &&
      personalUpgradeHostChannel
        ? createDaemonPersonalUpgradeConversionModule({
            ...options.personalUpgradeConversion,
            dataRoot: canonicalDataRoot,
            os: platform.os,
            apiNamespace: options.cloudAccount.cloud.apiNamespace,
            cloudAccount,
            workspaceContext: workspaceContextStore,
            catalog: orgProjectCatalogOwner.service,
            canopyJson: desktopSharedCanopyJsonSource,
            repoRoot: (path): Promise<string> =>
              directory
                ? gitReferenceRepoRoot(
                    directory.git,
                    GIT_PROBE_TIMEOUT_MS,
                  )(path)
                : Promise.resolve(path),
            materialization:
              options.personalUpgradeConversion?.materialization ??
              personalUpgradeHostChannel.materialization,
            onContextSwitched:
              options.personalUpgradeConversion?.onContextSwitched ??
              ((organizationId: string): Promise<void> =>
                personalUpgradeHostChannel.notifyContextSwitched(
                  organizationId,
                )),
            ownership: personalUpgradeOwnership,
          })
        : undefined;
    const personalUpgradeConversion = personalUpgradeConversionOwner?.module;
    const personalUpgradeHost = personalUpgradeHostChannel?.module;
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
      touchLease: slackInterestTouchLease,
      warn: (message): void =>
        DAEMON_PREFERENCE_LOG.warn(message, {
          consumer: 'slack_interest_block_list',
        }),
    });
    const appAdvisorWorkEntries = createW5WorkEntryHost({
      ...daemonWorkEntries(canonicalDataRoot),
      root: join(canonicalDataRoot, 'workspaces'),
      readManifest: () => Promise.resolve({ authority: 'absent' }),
      isIndexed: () => Promise.resolve(false),
      orderGroups: daemonSidebarGroups(canonicalDataRoot).orderGroups,
    });
    let appAdvisorFileIndexInputs: AppAdvisorFileIndexInputs | undefined;
    let advisorDiscovery:
      | ((
          signal: AbortSignal,
        ) => Promise<Pick<AdvisorViewInputs, 'discovery' | 'sources'>>)
      | undefined;
    let advisorUsage: () => AdvisorViewInputs['usage'] = () => null;
    const appAdvisorWorkspaceRuntime = createCoreAppAdvisorWorkspaceRuntime({
      viewInputs: async (signal) => {
        if (!advisorDiscovery || !preferenceDocument || !workspaceContextStore)
          throw advisorViewUnavailable();
        const before = await workspaceContextStore.get();
        const [{ discovery: discovered, sources }, stored] = await Promise.all([
          advisorDiscovery(signal),
          preferenceDocument.readTyped(),
        ]);
        if (stored.authority === 'unreadable') throw advisorViewUnavailable();
        const { discovery, agents } = await readAdvisorAgents(
          discovered,
          (listSignal, checkLimit) =>
            storedAccess?.list(listSignal, checkLimit) ??
            Promise.reject(advisorViewUnavailable()),
          signal,
        );
        const after = await workspaceContextStore.get();
        if (
          before.accountEpoch !== after.accountEpoch ||
          before.revision !== after.revision
        )
          throw advisorViewUnavailable();
        const labs = labsExperiments.service.getSnapshot();
        return {
          discovery,
          sources,
          preferences: stored.preferences,
          botsEnabled:
            labs.ready &&
            labs.experiments.some(
              (entry) => entry.id === 'bots' && entry.enabled,
            ),
          organizations: after.organizations,
          agents,
          auth: providerAuthState.snapshot(),
          usage: advisorUsage(),
          installedOllama: ollama?.installedModelIds(),
        };
      },
      fileIndexInputs: () => appAdvisorFileIndexInputs,
      expireArchives: createAdvisorArchiveExpiry({
        dataRoot: canonicalDataRoot,
        ownership: options.agentHost?.ownership ?? STORAGE_OWNERSHIP,
        readEntries: (workspaceId, signal) =>
          appAdvisorWorkEntries.readEntries(workspaceId, signal),
        getHost: () => agentHost,
      }),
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
    const appAdvisorWorkspace = appAdvisorWorkspaceRuntime.module;
    let workEntryAutoDeleteLeaseHolder: ((leaseId: string) => unknown) | null =
      null;
    const workEntryAutoDeleteHost = createDaemonWorkEntryAutoDelete({
      store: {
        dataRoot: canonicalDataRoot,
        canonicalDataRoot,
        platform: platform.os,
        guardBotStorage:
          options.workEntryAutoDeleteBotGuard ??
          daemonWorkEntryAutoDeleteBotGuard(canonicalDataRoot),
        ...(options.workEntryAutoDeleteConfinementLstat && {
          confinementLstat: options.workEntryAutoDeleteConfinementLstat,
        }),
        ...(options.workEntryAutoDeleteRenameFile && {
          renameFile: options.workEntryAutoDeleteRenameFile,
        }),
        touchLease: (leaseId): void => {
          workEntryAutoDeleteLeaseHolder?.(leaseId);
        },
        warn: (message): void =>
          DAEMON_PREFERENCE_LOG.warn(message, {
            consumer: 'work_entry_auto_delete',
          }),
      },
      merge: {
        dataRoot: canonicalDataRoot,
        readPreferences: () => preferenceDocument?.readTyped(),
        git: () => directory,
        automations: automationStore,
        isSplitLocked: async (workspaceId, worktreeId) =>
          mutationFence.workspaceHeld(workspaceId, 'splitLock') &&
          mutationFence.splitLockInstalled(
            await worktreeFenceKey(workspaceId, worktreeId, lookupWorktreeRoot),
          ),
        info: (message): void =>
          DAEMON_PREFERENCE_LOG.info(message, {
            consumer: 'work_entry_auto_delete',
          }),
        warn: (message, error): void =>
          DAEMON_PREFERENCE_LOG.warn(message, {
            consumer: 'work_entry_auto_delete',
            error: String(error),
          }),
      },
    });
    const workEntryAutoDelete = workEntryAutoDeleteHost.module;
    let transferEntries: W5WorkEntryHost | undefined;
    const chatTransferAuthority = cloudAccount?.authority;
    const chatTransferRefresher = cloudAccount?.refresher;
    const chatTransfer =
      cloudAccount &&
      chatTransferAuthority &&
      chatTransferRefresher &&
      options.cloudAccount?.cloud
        ? guardChatTransferPeer(
            createDaemonChatTransferModule({
              sessions: new DaemonSessionTransfers({
                dataRoot: canonicalDataRoot,
                version: options.buildVersion,
                environment: options.environment,
                directory: (): DaemonDirectoryInputs | undefined => directory,
                resolveScope,
                repository: (): ChatStateV2Repository | undefined =>
                  agentHost?.repository?.(),
                admitWrite: admitChatScopeWrite,
                plugins: sharingHost.port,
                entries: (): W5WorkEntryHost | undefined => transferEntries,
                hasLiveTerminals,
                query: (operation, params, context): Promise<unknown> =>
                  runtime.dispatcher.query(operation, params, {
                    caller: context.caller,
                  }),
                instruction: (operation, params, context): Promise<unknown> =>
                  runtime.dispatcher.instruction(operation, params, {
                    caller: context.caller,
                    metadata: context.metadata,
                  }),
              }),
              requests: cloudAccount.requests,
              access: readCloudAccountAccess.bind(null, cloudAccount.authority),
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
            }),
          )
        : undefined;
    const orgMemoryFeedback =
      cloudAccount && options.cloudAccount?.cloud
        ? createDaemonOrgMemoryFeedbackModule({
            cloudAccount,
            cloud: options.cloudAccount.cloud,
          })
        : undefined;
    const share =
      cloudAccount && options.cloudAccount?.cloud
        ? createDaemonShareModule({
            cloudAccount,
            cloud: options.cloudAccount.cloud,
            workspaceContext,
            dataRoot: canonicalDataRoot,
          })
        : undefined;
    let pipelines: RuntimeModule | undefined;
    let unattendedPipelines: DaemonUnattendedPipelinePort | undefined;
    let cancelPipelineRun: PairedRunStopOptions['cancel'] | undefined;
    const unattendedHolds = daemonUnattendedRunHolds({
      dataRoot: canonicalDataRoot,
      splitLocked: (workspaceId) =>
        mutationFence.workspaceHeld(workspaceId, 'splitLock'),
    });
    let noAppChildPorts: NoAppChildPorts | undefined;
    const obligations = createCanopyObligationRegistry();
    const replyHolds = createDaemonChatReplyHolds((reason) =>
      obligations.hold(reason),
    );
    const { serviceRestart } = options;
    const restartUnread = (message: string, error: unknown): void =>
      DAEMON_PREFERENCE_LOG.warn(message, {
        error: error instanceof Error ? error.name : typeof error,
      });
    const serviceRestarting: DaemonServiceRestarting | undefined =
      serviceRestart &&
      (async (held) => {
        try {
          if (!(await serviceRestart.isRestarting())) return false;
        } catch (error) {
          restartUnread(
            "Couldn't read whether the background service is restarting",
            error,
          );
          return false;
        }
        if (held)
          await serviceRestart
            .noteHeld(held)
            .catch((error: unknown) =>
              restartUnread(
                "Couldn't note a message held during a service update",
                error,
              ),
            );
        return true;
      });
    let readApprovalRuleTiers: DaemonStepApprovalRulesReader | undefined;
    const bindRuleTiers = (read: DaemonStepApprovalRulesReader): void => {
      readApprovalRuleTiers = read;
    };
    const readTurnRules: DaemonStepApprovalRulesReader = (workspaceId) =>
      readApprovalRuleTiers?.(workspaceId) ??
      Promise.reject(new Error('The approval rules are not composed.'));
    const createStepApprovals = (
      changes: Pick<
        DaemonStepApprovalPortOptions,
        'guardsWhatRunsLater' | 'neverHadApp'
      > = {},
    ): ReturnType<typeof createDaemonStepApprovalPort> =>
      createDaemonStepApprovalPort({
        ...changes,
        dataRoot: canonicalDataRoot,
        toolsNamespace:
          options.toolsNamespace ?? options.brandId.replace(/-/g, '_'),
        readRules: readTurnRules,
        readTopFolder: (folder, signal) =>
          readDaemonGitForHelpers({ kind: 'toplevel' }, folder, signal),
      });
    const daemonLifetimeReport: DaemonLifetimeReport = {};
    let execution: RuntimeModule | undefined;
    let operations: RuntimeModule | undefined;
    let skillWrites: DaemonSkillWriteBundle | undefined;
    let operationService: OperationServicePort | undefined;
    let hookQueue: RuntimeModule | undefined;
    let hookHostActions: DaemonHookHostActions | undefined;
    let hookQueueEntries: DaemonHookQueue | undefined;
    let hookStartsAppGone: (() => Promise<boolean>) | undefined;
    let serveHookPipelines: (() => () => void) | undefined;
    const queuedPipelineReason = (queueId: string): string | undefined =>
      hookQueueEntries?.pipelineWaitReason(queueId);
    const queuedPipelineWaiting = async (entry: {
      readonly queueId: string;
      readonly runOperationId: string;
      readonly actionIndex: number;
    }): Promise<boolean> =>
      hookQueue !== undefined &&
      operationService !== undefined &&
      isQueuedHookPipelineWaiting(operationService, entry);
    const waitingHookPipelines = (): ReturnType<
      typeof listWaitingHookPipelines
    > =>
      hookQueue !== undefined && operationService !== undefined
        ? listWaitingHookPipelines(operationService)
        : Promise.resolve([]);
    let pipelineDefinitions: RuntimeModule | undefined;
    let preferenceDocument: DaemonPreferenceDocument | undefined;
    const isPreferenceLoadFailed = (): boolean =>
      (preferenceDocument?.preferences.repository.peekLoadError() ?? null) !==
      null;
    let configUpdateModule: RuntimeModule | undefined;
    let telemetrySharingModule: RuntimeModule | undefined;
    let usageDataPolicyModule: RuntimeModule | undefined;
    let readUsageDataPolicy:
      | (() => Promise<UsageDataPolicySnapshot>)
      | undefined;
    let modelGatewayDeviceUseModule: RuntimeModule | undefined;
    let telemetrySyncModule: RuntimeModule | undefined;
    let telemetrySyncStart: (() => void) | undefined;
    let telemetrySyncSettle: (() => Promise<void>) | undefined;
    let telemetrySyncHandle: DaemonTelemetrySyncModuleHandle | undefined;
    let gitExecutableSelectModule: RuntimeModule | undefined;
    let environmentConfigSaveModule: RuntimeModule | undefined;
    let ollama: DaemonOllama | undefined;
    const ollamaTurns = createDaemonOllamaTurns({
      ollama: () => ollama,
      hiding: ({ workspaceId: projectId, worktreeId, chatId }) =>
        daemonSecretHiding(turnSecrets, { projectId, worktreeId, chatId }),
    });
    let cursorConnection: DaemonCursorConnection | undefined;
    let opencode: DaemonOpenCode | undefined;
    let terminalSettingsModule:
      | ReturnType<typeof createDaemonTerminalSettingsModule>
      | undefined;
    const featureFlags = createDaemonFeatureFlagModule({
      dataRoot: canonicalDataRoot,
      egress: createDaemonEgressPolicy(),
      ...(options.featureFlags?.startLaunchDarkly && {
        startLaunchDarkly: options.featureFlags.startLaunchDarkly,
      }),
    });
    const liveArtifacts = createDaemonLiveArtifacts({
      dataRoot: canonicalDataRoot,
      os,
      account: cloudAccount,
      cloud: options.cloudAccount?.cloud ?? null,
      flags: featureFlags.evaluator,
      log: (message, fields) =>
        DAEMON_PREFERENCE_LOG.warn(`[live-artifacts] ${message}`, fields),
    });
    const labsExperiments = createDaemonLabsExperimentsModule({
      dataRoot: canonicalDataRoot,
      evaluator: featureFlags.evaluator,
      ...(cloudAccount && { account: cloudAccount }),
      cloudBaseUrl: options.cloudAccount?.cloud?.baseUrl ?? null,
    });
    const notifications = createDaemonNotificationsModule({
      dataRoot: canonicalDataRoot,
      ...(cloudAccount && { account: cloudAccount }),
      cloud: options.cloudAccount?.cloud ?? null,
      localOnly: createDaemonEgressPolicy().profile === 'local-only',
    });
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
    const identity = {
      runtimeId: randomUUID(),
      hostId: 'local',
      authorityId,
      agentCustody: reportedCustody,
    } as const;
    const agentHostSelection = selectAgentHost(
      options,
      uninstallChatPorts !== undefined,
    );
    if (agentHostSelection)
      ownedChatRepository = (): ChatStateV2Repository | undefined =>
        agentHost?.repository?.();
    let agentWorker: DaemonAgentWorker | undefined;
    const worktreeFolder = createDaemonWorktreeFolders(canonicalDataRoot);
    let suspendDelegation: DaemonDelegationParents['suspend'] | undefined;
    let holdRunChildren: DaemonDelegationParents['holdRun'] | undefined;
    let holdMessageChildren: DaemonDelegationParents['holdMessage'] | undefined;
    let desktopAttempts: DaemonChatTurnAttempts | undefined;
    let chatForeground: DaemonChatForeground | undefined;
    let mainHostedLeases: MainHostedLeases | null = null;
    let desktopRepository:
      | (() => ChatStateV2Repository | undefined)
      | undefined;
    const chatTurnAudit = createDaemonChatTurnAudit({
      ...(workflowRecordSealer && { sealer: workflowRecordSealer }),
      dataRoot: canonicalDataRoot,
      ownership: options.agentHost?.ownership ?? STORAGE_OWNERSHIP,
      getRepository: () => agentHost?.repository?.(),
      journal: () => w5?.events?.journal,
      payerOf: (attemptRef) =>
        attemptPayer(helperHost?.turnCredentials, attemptRef),
      onError: (error, context): void => {
        process.stderr.write(
          `${context} (${error instanceof Error ? error.name : 'error'})\n`,
        );
      },
    });
    const chatToolsNamespace =
      options.toolsNamespace ?? options.brandId.replace(/-/g, '_');
    const workflowTurnFiles =
      workflowRecordSealer && workspaceContextStore
        ? createDaemonWorkflowTurnFiles({
            dataRoot: canonicalDataRoot,
            access: {
              sealer: workflowRecordSealer,
              workspaceContext: workspaceContextStore,
            },
            readToolName: WORKFLOW_FILE_READ_TOOL_NAME,
            getRepository: () => agentHost?.repository?.(),
          })
        : undefined;
    const storedApprovalModes = createDaemonStoredApprovalModes({
      getRepository: () => agentHost?.repository?.(),
      approvalDefault: (scope) =>
        readDaemonApprovalDefault(runtime.dispatcher, hostCaller, scope),
    });
    let botOwnToolGate: BotAppToolGate | undefined;
    const delegateSent: DelegateSent = (chat, id) =>
      agentHost?.delegationRoots?.carried(chat, id) === true;
    const outsideAgents = createDaemonOutsideAgents({
      owner: () => multiRepoOwner,
      getRepository: () => agentHost?.repository?.(),
      botModes: () => {
        const { status, initialized, values } =
          featureFlags.evaluator.getSnapshot();
        if (values[CLIENT_FEATURE_FLAGS.canopyDesktopBotModes.key]) return 'on';
        return initialized || status === 'not_configured' ? 'off' : 'unknown';
      },
      delegateSent: ({ workspaceId: projectId, worktreeId, chatId }, id) =>
        delegateSent({ projectId, worktreeId, chatId }, id),
      ...(remoteControlHost && {
        deviceProjects: (
          deviceId: string,
        ): ReturnType<typeof remoteDeviceProjects> =>
          remoteDeviceProjects(remoteControlHost.state.store, deviceId),
      }),
    });
    const storedTurnStarter = createDaemonTurnStarterReader(
      () => agentHost?.repository?.(),
      ({ workspaceId: projectId, worktreeId, chatId }, id) =>
        delegateSent({ projectId, worktreeId, chatId }, id),
      {
        botModesOn: () =>
          featureFlags.evaluator.isEnabled(
            CLIENT_FEATURE_FLAGS.canopyDesktopBotModes.key,
          ) &&
          featureFlags.evaluator.isEnabled(
            CLIENT_FEATURE_FLAGS.canopyDesktopBotModesShell.key,
          ),
        storedMode: storedApprovalModes,
      },
    );
    const turnStarterReader = outsideAgents.starter(storedTurnStarter);
    const turnStartedByReader = outsideAgents.startedBy(
      createDaemonTurnStartedByReader(() => agentHost?.repository?.()),
    );
    const askedByPerson = createDaemonAskedByPersonReader(
      () => agentHost?.repository?.(),
      ({ workspaceId: projectId, worktreeId, chatId }, id) =>
        delegateSent({ projectId, worktreeId, chatId }, id),
    );
    const notePluginRefusal = createPluginRefusalNote({
      warn: (message, details): void =>
        DAEMON_PREFERENCE_LOG.warn(message, details),
      repository: () => agentHost?.repository?.(),
      startedBy: turnStartedByReader,
    });
    const automationGrantsReader = createDaemonAutomationGrantsReader(() =>
      agentHost?.repository?.(),
    );
    const projectTurnTools = createDaemonProjectTurnTools({
      owner: () => multiRepoOwner,
      getRepository: () => agentHost?.repository?.(),
      turnStarter: turnStarterReader,
      toolsNamespace:
        options.toolsNamespace ?? options.brandId.replace(/-/g, '_'),
    });
    const ownedToolPorts: DaemonOwnedToolPorts = {
      dispatcher: () => runtime.dispatcher,
      turnStarter: projectTurnTools.unlimitedStarter,
      followUpBots: projectTurnTools.followUpBots,
      workflowHidden: createDaemonAgentWorkflowHiddenReader({
        dataRoot: canonicalDataRoot,
        readPreferences: async (): Promise<PreferencesData> => {
          const read = await preferenceDocument?.readTyped();
          if (!read || read.authority === 'unreadable')
            throw new Error('The preferences are unreadable.');
          return read.preferences;
        },
        account: () => readDaemonResourceContextAccount(cloudAccount),
      }),
    };
    let botCommandApprovals: DaemonChatTurnApprovalPort | undefined;
    const commandRoots = daemonChatFileRoots(resolveScope, {
      canonicalDataRoot,
    });
    const isBotWorkRolledOut = (): boolean =>
      featureFlags.evaluator.isEnabled(
        CLIENT_FEATURE_FLAGS.canopyDesktopBotWork.key,
      );
    const turnToolPorts: DaemonTurnToolPorts = {
      dataRoot: canonicalDataRoot,
      dispatcher: () => runtime.dispatcher,
      assertPreferencesReadable: async (): Promise<void> => {
        const read = await preferenceDocument?.readTyped();
        if (!read || read.authority === 'unreadable')
          throw new Error('The preferences are unreadable.');
      },
      annotationRoots: async (scope): Promise<readonly AnnotationFileRoot[]> =>
        (await annotationHost(scope)).roots(scope),
      fileCommentsChanged: (change): void =>
        helperHost?.fileCommentsChanged(change),
      planCommentsChanged: (change): void =>
        helperHost?.planCommentsChanged(change),
      announcesSharedPlans: (): boolean =>
        Boolean(cloudAccount && options.cloudAccount?.cloud),
      attachmentsRoot: async (scope): Promise<string | null> =>
        (await daemonChatFileRoots(resolveScope, {
          canonicalDataRoot,
        }).resolveAttachmentsRoot?.(scope)) ?? null,
      planFile: async (ref): Promise<string | null> =>
        (
          await planFileSync.service.materializePlanFile(ref, {
            flush: false,
          })
        )?.filePath ?? null,
      ledger: {
        onUnexpectedError: (errorName): void => {
          process.stderr.write(`A Feed tool failed (${errorName})\n`);
        },
        isFlagEnabled: (): boolean =>
          featureFlags.evaluator.isEnabled(
            CLIENT_FEATURE_FLAGS.canopyLedgerEnabled.key,
          ),
        isRecordingEnabled: async (): Promise<boolean> => {
          const document = preferenceDocument;
          const read = await document?.readTyped().catch((): null => null);
          return (
            !!document &&
            !!read &&
            read.authority !== 'unreadable' &&
            document.preferences.repository.peekLoadError() === null &&
            read.preferences.ledgerAgentRecordingEnabled !== false
          );
        },
        databaseMayExist: (): Promise<boolean> => ledgerHost.databaseMayExist(),
      },
    };
    const appChatTools: DaemonAppChatToolSets = {
      pipeline_editor: createWorkflowAssistantToolSet({
        toolsNamespace: chatToolsNamespace,
        files: () => workflowTurnFiles,
        editor: {
          runAppTool: (request, signal): Promise<WorkerAgentAppToolResult> =>
            helperHost
              ? helperHost.runAppTool(request, signal)
              : Promise.reject(new Error('The daemon is starting.')),
          startedByPerson: createDaemonTurnPersonReader(() =>
            agentHost?.repository?.(),
          ),
          turnStarter: turnStarterReader,
        },
        deferred: {
          dispatcher: () => runtime.dispatcher,
          caller: hostCaller,
          settings: createDaemonAppChatToolSettings(() =>
            agentHost?.repository?.(),
          ),
        },
      }),
      ...(agentCustody === 'desktop' && {
        app_advisor: createBotAppChatToolSet({
          toolsNamespace: chatToolsNamespace,
          ports: {
            own: {
              gate: (): BotAppToolGate | undefined => botOwnToolGate,
              tools: createDaemonBotOwnTools(
                {
                  appName: brandDisplayName,
                  turnTools: turnToolPorts,
                  dispatcher: () => runtime.dispatcher,
                  getRepository: () => agentHost?.repository?.(),
                  showFiles: (
                    request,
                    signal,
                  ): Promise<WorkerAgentShowFilesResult> =>
                    helperHost
                      ? helperHost.showFiles(request, signal)
                      : Promise.reject(new Error('The daemon is starting.')),
                  account: () => readDaemonResourceContextAccount(cloudAccount),
                  ownedTools: ownedToolPorts,
                  commandFolder: async ({
                    projectId,
                    worktreeId,
                  }): Promise<string | null> => {
                    const rootId =
                      (await commandRoots.voiceRoot?.({
                        projectId,
                        worktreeId,
                      })) ?? null;
                    return rootId === null
                      ? null
                      : daemonChatTurnCwd(commandRoots)(
                          { workspaceId: projectId, worktreeId },
                          rootId,
                        );
                  },
                  approveCommand: createDaemonBotCommandApproval({
                    dataRoot: canonicalDataRoot,
                    port: () => botCommandApprovals,
                    runsOllama: (turnRunId) =>
                      ollamaTurns.invocation(turnRunId) !== undefined,
                    hiding: (chat, cwd) =>
                      daemonSecretHiding(turnSecrets, chat, cwd),
                  }),
                  workChanged: (botId, change): void => {
                    void raiseBotOwnerRequest(
                      multiRepoOwner,
                      { action: 'owner.bots.workChanged', botId, change },
                      10_000,
                    ).catch(() => undefined);
                  },
                },
                {
                  clientInstanceId: 'core-daemon-canopy-tools',
                  authorityId,
                },
              ),
            },
            offered: (scope, messageId): readonly BotTurnToolDefinition[] =>
              botTurnPrompts.tools(scope, messageId),
            hide: (chat, cwd) => daemonSecretHiding(turnSecrets, chat, cwd),
            botTurn: (scope, messageId): Promise<DaemonBotTurn> =>
              botTurnReader(scope, messageId),
            startedByPerson: createDaemonTurnPersonReader(() =>
              agentHost?.repository?.(),
            ),
            runBotTool: (
              request: DaemonBotToolRunRequest,
              signal: AbortSignal,
            ): Promise<WorkerAgentAppToolResult> =>
              helperHost
                ? helperHost.runBotTool(request, signal)
                : Promise.reject(new Error('The daemon is starting.')),
          },
        }),
      }),
    };
    void removeRetiredSkillUsage(canonicalDataRoot).catch((error: unknown) => {
      DAEMON_PREFERENCE_LOG.error(
        'Could not remove skill sharing prompt data. The service will try again at next startup.',
        error,
      );
    });
    const skillSuggestions = daemonSkillSuggestions.create(canonicalDataRoot, {
      platform: platform.os,
    }).module;
    let turnMemoryReplicas:
      | Pick<DaemonMemoryToolsReplicas, 'resolveScope'>
      | undefined;
    const readTurnPreferences = (): Promise<PreferencesData> | undefined =>
      preferenceDocument?.readTyped().then(({ preferences, authority }) => {
        if (authority === 'unreadable')
          throw new Error('The preferences are unreadable.');
        return preferences;
      });
    const botTurnReader = createDaemonBotTurnReader(() =>
      agentHost?.repository?.(),
    );
    const reportTurnSetup = (error: unknown, context: string): void =>
      DAEMON_PREFERENCE_LOG.warn('Chat turn set-up', {
        context,
        error: error instanceof Error ? error.name : typeof error,
        ...(error instanceof CanopyOperationError &&
          error.payload.code !== undefined && { code: error.payload.code }),
      });
    const tellApp = (request: WorkerPipelineOwnerRequest): void =>
      void raiseBotOwnerRequest(multiRepoOwner, request, 10_000).catch(
        (error: unknown) => reportTurnSetup(error, request.action),
      );
    const botTurnPrompts = createDaemonBotTurnPrompt({
      owner: () => multiRepoOwner,
      botTurn: botTurnReader,
      getRepository: () => agentHost?.repository?.(),
      brandDisplayName: options.brandDisplayName,
      onError: reportTurnSetup,
    });
    let turnShell: DaemonTurnShell | undefined;
    const shellOfTurn = {
      shell: (turnRunId: string): ReturnType<DaemonTurnShell['of']> =>
        turnShell?.of(turnRunId),
      windows: platform.os === 'win32',
    };
    const turnSettingsSecrets = createDaemonTurnSettingsSecrets(
      userEnvironmentVault.injector,
    );
    const githubTokenInApp = (): Promise<LegacySecretState> =>
      homeGithubPatInApp?.() ?? Promise.resolve('unchecked');
    const turnSettings = {
      folders: {
        dataRoot: options.dataRoot,
        secureDataRoot: options.secureDataRoot,
      },
      injector: userEnvironmentVault.injector,
      githubToken: (): VaultFamilyAuthority | undefined =>
        homeGithubPatAuthority,
      githubTokenInApp,
      secrets: turnSettingsSecrets,
    };
    const turnSettingsValues = createDaemonTurnSettingsValues(
      createDaemonTurnEnvironmentReader({
        ...turnSettings,
        onUnreadable: () => undefined,
      }),
      turnSettingsSecrets,
      githubTokenInApp,
    );
    const turnEnvironments = createDaemonTurnEnvironments(
      createDaemonTurnEnvironmentReader({
        ...turnSettings,
        onUnreadable: (source): void =>
          DAEMON_PREFERENCE_LOG.warn(
            source === 'github-token'
              ? "The saved GitHub token couldn't be read. This turn will continue without it."
              : 'Turn environment',
            { source },
          ),
        ...shellOfTurn,
      }),
      shellOfTurn,
    );
    const turnEnvironment = turnEnvironments.read;
    const codexSettings = async (
      workspaceId: string,
    ): Promise<Readonly<Record<string, string>>> => {
      await userEnvironmentVault.injector.prime();
      return userEnvironmentVault.injector.inject({
        runtime: 'agent',
        workspaceId,
      });
    };
    const codexThreadForks = createDaemonCodexThreadForks({
      fileRoots: daemonChatFileRoots(resolveScope, { canonicalDataRoot }),
      worker: () => agentWorker?.codexThreads,
      getRepository: () => ownedChatRepository?.(),
      admitScopeWrite: admitChatScopeWrite,
      readPreferences: async () => {
        const read = await preferenceDocument?.readTyped();
        return read && read.authority !== 'unreadable'
          ? read.preferences
          : undefined;
      },
      environment: async (scope) =>
        codexProjectEnvironment(
          await turnEnvironment(
            { scope, turnRunId: `codex-thread-fork:${scope.chatId}` },
            AbortSignal.timeout(CODEX_FORK_ENVIRONMENT_TIMEOUT_MS),
          ),
        ),
      onError: (message, error): void =>
        DAEMON_PREFERENCE_LOG.warn(message, {
          error: error instanceof Error ? error.name : typeof error,
        }),
    });
    const readSignedInAccount = createSignedInAccountReader({
      probe: probeProviderAuth,
      customProfile: usesCustomProfile,
    });
    const toolSignIns = createDaemonToolSignIns({
      caller: {
        ...hostCaller,
        clientInstanceId: 'daemon-tool-sign-in',
        grants: ['core.chat.write'],
      },
      servers: (turnRunId) => toolSignInsRef.servers?.(turnRunId) ?? [],
      payer: (turnRunId, provider) => {
        const credentials = helperHost?.turnCredentials;
        return credentials?.servesBilling?.() === true
          ? toolSignInPayerOf(
              credentials.forRun(turnRunId),
              provider,
              readSignedInAccount,
            )
          : undefined;
      },
      recordedAccount: (provider) =>
        provider === 'claude' || provider === 'codex'
          ? signedInAccountOf(
              provider,
              providerAuthState.snapshot().providers[provider]
                .lastConfirmedStatus,
            )
          : undefined,
      mcpSignedIn: (serverId, configId) =>
        mcpOAuth
          ? mcpOAuthSignInWorks(
              mcpOAuth.custody,
              serverId,
              configId,
              Date.now(),
            )
          : Promise.resolve(false),
      onError: reportTurnSetup,
    });
    toolSignInsRef.current = toolSignIns;
    const copilotSignIn = (): ReturnType<typeof readCopilotSignInReason> =>
      readCopilotSignInReason(
        readTurnPreferences,
        copilotConnection !== undefined,
      );
    if (preferenceSelection) {
      const lent = createDaemonLentCopilotTurnSource({
        lender: deferredCopilotLender(() => helperHost?.copilotLender),
        runtime: copilotRuntime,
        policies: copilotPolicies,
        signIn: copilotSignIn,
        onTurnFailure: ({ stage, name, code }) =>
          DAEMON_PREFERENCE_LOG.warn(
            'A Copilot turn on the sign-in the app lent failed',
            { stage, name, code },
          ),
        rejected: (reason, field) =>
          DAEMON_PREFERENCE_LOG.warn(
            'A Copilot turn on the sign-in the app lent was refused',
            { reason, field },
          ),
      });
      copilotLent = lent;
      copilotTurnSource = daemonCopilotTurnSourceOf({
        signIn: copilotSignIn,
        lent,
        ...(copilotTurnSource && { vault: copilotTurnSource }),
      });
      if (!copilotImportComposition)
        void stat(daemonCopilotRuntimeReceiptsDir(canonicalDataRoot))
          .then(
            async () => (await copilotRuntime()).recoverRuntimeReceipts?.(),
            () => undefined,
          )
          .catch(() =>
            DAEMON_PREFERENCE_LOG.warn(
              'Copilot processes of an earlier run could not be ended',
              {},
            ),
          );
    }
    const copilotTurn = createDaemonCopilotTurnAvailability({
      readPreferences: readTurnPreferences,
      hasVault: () => copilotConnection !== undefined,
      vaultReason: async () => copilotTurnSource?.vaultReason(),
      lentReason: async () =>
        copilotLent ? copilotLent.reason() : 'sign_in_in_app',
      isInstalled: async () =>
        (await import('./copilot-runtime')).daemonCopilotInstalled(
          canonicalDataRoot,
          platform.os,
        ),
      log: (reasons): void =>
        DAEMON_PREFERENCE_LOG.info('A Copilot turn cannot run in core-daemon', {
          reasons: reasons.join(','),
        }),
    });
    const chatTurns = createDaemonChatTurnHandoffs({
      codexForkSettled: codexThreadForks.settled,
      activePlanInstruction: async (request) =>
        (await planFileSync.service.preparePlanFileSystemInstruction(request))
          .instruction,
      toolSignIns,
      ...(workflowTurnFiles && { workflowFiles: workflowTurnFiles }),
      turnAgents,
      wholeTurnLimit: projectTurnTools.wholeTurnLimit,
      outsideAgents,
      claudeSetup: createDaemonClaudeTurnSetup({
        personalOrgLink: (projectId, organizationId) =>
          agentProjectLinks.resolve?.(projectId, organizationId) ??
          Promise.resolve('unknown'),
        bot: async (turn) =>
          daemonRunsBotMessage(turn.scope.workspaceId, undefined, {
            executionHarness: turn.harness,
            model: turn.model,
          })
            ? botTurnPrompts.read(turn)
            : undefined,
        appChatPrompts: { pipeline_editor: getPipelineEditorSystemPrompt },
        dataRoot: canonicalDataRoot,
        getRepository: () => agentHost?.repository?.(),
        turnToolKeys: async (chat) =>
          (await composedCanopyToolServer?.turnToolKeys(chat)) ?? [],
        readPreferences: readTurnPreferences,
        repoRules: () => workspaceRepoRules?.compose,
        replicas: () => turnMemoryReplicas,
        ...(cloudAccount &&
          options.cloudAccount?.cloud && {
            cloud: {
              account: cloudAccount,
              endpoint: options.cloudAccount.cloud,
            },
          }),
        dispatcher: () => runtime.dispatcher,
        caller: hostCaller,
        ...(options.rootMigration && { rootMigration: options.rootMigration }),
        onError: reportTurnSetup,
      }),
      audit: chatTurnAudit.audit,
      revisions: chatApprovalRevisions,
      approvalDefault: (scope) =>
        readDaemonApprovalDefault(runtime.dispatcher, hostCaller, scope),
      readRules: readTurnRules,
      readCodexSignIn: async (workspaceId) =>
        readCodexSignIn(await codexSettings(workspaceId)),
      readPreferences: readTurnPreferences,
      chatStateRevision: ({
        workspaceId: projectId,
        worktreeId,
        chatId,
      }): number | null =>
        uninstallChatPorts === undefined
          ? null
          : chatApprovalRevisions.getChatApprovalStateRevision({
              projectId,
              worktreeId,
              chatId,
            }),
      ...(chatHostSelected && { voiceOnly: true }),
      toolsNamespace: chatToolsNamespace,
      fileRoots: daemonChatFileRoots(resolveScope, { canonicalDataRoot }),
      botTurnEnds: createDaemonBotTurnEnds({
        getRepository: () => agentHost?.repository?.(),
        toolsNamespace: chatToolsNamespace,
        checkInEnded: (botId, quiet) =>
          tellApp({
            action: 'owner.bots.workChanged',
            botId,
            change: { kind: 'checkIn.ended', quiet },
          }),
        session: (chat, providerSessionId) =>
          tellApp({
            action: 'owner.bots.turnSession',
            chat,
            providerSessionId,
          }),
        onError: reportTurnSetup,
      }),
      onFrameError: (error, context): void =>
        DAEMON_PREFERENCE_LOG.warn('Chat turn frames', {
          context,
          error: error instanceof Error ? error.name : typeof error,
        }),
      beginPlanTurn: (turnRunId, scope) =>
        planFileSync.service.beginTurn(`daemon-turn:${turnRunId}`, scope),
      turnDiffs: createDaemonChatTurnDiffs({
        authorityId,
        checkouts: snapshotCheckouts,
        rewrites: worktreeRewrites,
        dispatcher: () => (runtime ? runtime.dispatcher : undefined),
        onError: (error, context): void =>
          DAEMON_PREFERENCE_LOG.warn('Chat turn diffs', {
            context,
            error: error instanceof Error ? error.name : typeof error,
          }),
      }),
      worker: () =>
        agentWorker && helperHost
          ? withTurnModelGatewayCheck(
              ollamaTurns.wrap(
                helperHost.turnCredentials.wrap(agentWorker),
                agentWorker,
              ),
              helperHost.turnModelGateway,
            )
          : agentWorker,
      keepAlive: replyHolds.keepAlive,
      nameBranch: createDaemonChatTurnBranchNaming({
        authorityId,
        dispatcher: () => runtime.dispatcher,
        payer: createDaemonTurnPayer(turnOwnerSources),
        keepAlive: (reason) => obligations.hold(reason),
        onError: reportTurnSetup,
      }),
    });
    undo.push(() => Promise.resolve(chatTurns.releaseWakeHosts()));
    let agentTurns: RuntimeModule | undefined;
    let signInAttempts: DaemonSignInAttempts | undefined;
    let agentSessionEvents: AgentSessionEventHub | undefined;
    const retrySignalListeners = new Set<
      Parameters<NonNullable<DaemonChatHostSeams['retrySignals']>>[0]
    >();
    let helperHost: DaemonHelperHost | undefined;
    const turnSecrets: DaemonTurnSecrets | undefined =
      agentCustody === 'desktop'
        ? {
            guard: secretGuard,
            app: startingSecretApp(() => helperHost?.agentSecrets),
          }
        : undefined;
    const chatTurnSecretFacts = turnSecrets && {
      codexSecrets: (): boolean => turnSecrets.app.supportsCodex?.() === true,
      codexAmbient: (): boolean =>
        turnSecrets.app.supportsCodexAmbient?.() === true,
      acpSecrets: (): boolean => turnSecrets.app.supportsAcp?.() === true,
      copilotSecrets: (): boolean =>
        turnSecrets.app.supportsCopilot?.() === true,
      secretGuard,
      primeProjectEnvironment: (): Promise<void> =>
        userEnvironmentVault.injector.prime(),
    };
    let agentSelfCustody: DaemonSelfCustody | undefined;
    let runSelfCustody: DaemonSelfCustody | undefined;
    let agentAnswers: DaemonAgentAnswers | undefined;
    let chatAnswersWithoutApp: NoAppAnswerer | undefined;
    let agentStandIn: DaemonAgentStandIn | undefined;
    let standInSender: DaemonSavingSender | undefined;
    const savedWorkflows = daemonPipelineDefinitions({
      dataRoot: canonicalDataRoot,
      platform: os,
    });
    const scheduleSenders = createScheduleSenders({
      secureDataRoot: options.secureDataRoot,
      secureFiles: platform.secureFiles,
      workflow: (pipelineId) => {
        const read = savedWorkflows().getStoredPipelineBySource(
          'user',
          pipelineId,
        );
        return read.success ? read.data?.content : undefined;
      },
      signInAtSave: (projectId) =>
        standInSender?.signInAtSave(projectId) ?? Promise.resolve(undefined),
      onProblem: (reason): void => {
        process.stderr.write(
          `${JSON.stringify({ level: 'warn', message: 'The record of who saved a schedule could not be used.', reason })}\n`,
        );
      },
    });
    let scheduledSends: NoAppChatSend | undefined;
    const savedRunStatus = async (runId: string): Promise<string | undefined> =>
      (await unattendedPipelines?.state(runId))?.status;
    const scheduledStanding = createScheduledStanding({
      automations: automationStore,
      workflow: (pipelineId) => {
        const store = savedWorkflows();
        const read = store.getStoredPipelineBySource('user', pipelineId, true);
        if (read.success && read.data) return read.data.content;
        if (store.readStoredPipelinePresence(pipelineId) === 'absent')
          return 'gone';
        throw new Error('The saved workflow cannot be read.');
      },
      runStatus: async (runId) =>
        scheduledSends?.isCanceling(runId)
          ? 'cancelled'
          : savedRunStatus(runId),
    });
    const scheduledRunCanceled = createRunCanceledReader({
      automations: automationStore,
      runStatus: savedRunStatus,
    });
    const providerUsage = new ProviderUsageAuthority();
    let agentWorkOwnership: WorkOwnershipReader | undefined;
    let readWorkOwnership: WorkOwnershipReader | undefined;
    const readDaemonGitForHelpers = async (
      read: GitRepositoryRead,
      repoPath: string,
      signal: AbortSignal,
    ): Promise<string> => {
      if (!directory) throw new Error('Git is unavailable.');
      return directory.git.read(read, repoPath, {
        signal: AbortSignal.any([
          signal,
          AbortSignal.timeout(GIT_PROBE_TIMEOUT_MS),
        ]),
        environment: undefined,
      });
    };
    const resolveHelperServiceForHelpers = ():
      | StructuredHelperService
      | undefined =>
      options.commitMessagesAndBranchNamingTesting?.helperService
        ? options.commitMessagesAndBranchNamingTesting.helperService()
        : helperHost?.service;
    let guardedWorktreeBranchRenamer: GuardedWorktreeBranchRenamer | undefined;
    const githubCommitMessages = createDaemonGitHubCommitMessagesModule({
      dataRoot: canonicalDataRoot,
      normalizer: desktopSharedWorkspaceConfigNormalizer,
      listRepoEntries: createDaemonWorktreeRepoEntriesLister({
        dataRoot: canonicalDataRoot,
        normalizer: desktopSharedWorkspaceConfigNormalizer,
        isGitRepo: () => repoEntriesGitProbe,
      }),
      readGit: readDaemonGitForHelpers,
      writeGit: () => directory?.writes,
      helperService: resolveHelperServiceForHelpers,
    });
    const worktreeBranchNaming = createDaemonWorktreeBranchNamingModule({
      dataRoot: canonicalDataRoot,
      environment: options.environment,
      normalizer: desktopSharedWorkspaceConfigNormalizer,
      listRepoEntries: createDaemonWorktreeRepoEntriesLister({
        dataRoot: canonicalDataRoot,
        normalizer: desktopSharedWorkspaceConfigNormalizer,
        isGitRepo: () => repoEntriesGitProbe,
      }),
      readGit: readDaemonGitForHelpers,
      writeGit: () => directory?.writes,
      helperService: resolveHelperServiceForHelpers,
      guardedRename: () => guardedWorktreeBranchRenamer,
      hasPrBranchHistory:
        options.commitMessagesAndBranchNamingTesting?.hasPrBranchHistory ??
        ((repoPath, branchName, signal): Promise<boolean> =>
          pullRequestReads
            ? pullRequestReads.hasPrBranchHistory(repoPath, branchName, signal)
            : Promise.resolve(false)),
      ...(options.commitMessagesAndBranchNamingTesting?.readGitHubUsername && {
        readGitHubUsername:
          options.commitMessagesAndBranchNamingTesting.readGitHubUsername,
      }),
      readPreferences: async () => {
        const read = await preferenceDocument?.readTyped();
        return read && read.authority !== 'unreadable'
          ? read.preferences
          : undefined;
      },
    });
    const logChatHelperFailure = (message: string, error: unknown): void => {
      process.stderr.write(
        `${message} (${error instanceof Error ? error.name : 'error'})\n`,
      );
    };
    const chatHandoffSummary = createDaemonChatHandoffSummaryModule({
      dataRoot: canonicalDataRoot,
      readPreferences: async () => {
        const read = await preferenceDocument?.readTyped();
        return read && read.authority !== 'unreadable'
          ? read.preferences
          : undefined;
      },
      helperService: () =>
        options.chatHandoffSummaryTesting?.helperService
          ? options.chatHandoffSummaryTesting.helperService()
          : resolveHelperServiceForHelpers(),
      getChatRepository: () => ownedChatRepository?.(),
      onError: logChatHelperFailure,
      ...(options.chatHandoffSummaryTesting?.readTranscriptForHandoff && {
        readTranscriptForHandoff:
          options.chatHandoffSummaryTesting.readTranscriptForHandoff,
      }),
      ...(options.chatHandoffSummaryTesting?.admitScope && {
        admitScope: options.chatHandoffSummaryTesting.admitScope,
      }),
    });
    const planFileSync = createDaemonPlanFileSyncModule({
      dispatcher: () => runtime.dispatcher,
      caller: hostCaller,
      connectionForLease: (id): string | null => controlPlane.leases.holder(id),
      dataRoot: options.dataRoot,
      brandDisplayName,
      admitKey: (key) => mutationFence.admit(key),
      onError: logChatHelperFailure,
      ...(options.chatHandoffSummaryTesting?.refreshDebounceMs !==
        undefined && {
        refreshDebounceMs: options.chatHandoffSummaryTesting.refreshDebounceMs,
      }),
    });
    let agentHelpers: DaemonAgentHelperWorker | undefined;
    let readCodexAccountModels: DaemonAgentWorker['codexAccountModels'];
    const codexAccountModels = async (
      signal?: AbortSignal,
    ): Promise<ReadonlySet<string> | null> =>
      (await readCodexAccountModels?.(signal)) ?? null;
    let agentWorkerRuns:
      | Pick<DaemonAgentRunWorkers, 'turns' | 'subagents'>
      | undefined;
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
            appChatTools,
            turnTools: turnToolPorts,
            ownedTools: ownedToolPorts,
            turnCoreTools: {
              dispatcher: () => runtime.dispatcher,
              appName: brandDisplayName,
              memoryAccount: (scope): string | undefined =>
                turnMemoryReplicas?.resolveScope(scope)?.accountId,
              blocksArchive: (chat): boolean =>
                daemonClaudeKeptSessions()
                  .closeHolds(
                    (held) =>
                      held.projectId === chat.projectId &&
                      held.worktreeId === chat.worktreeId &&
                      held.chatId === chat.chatId,
                  )
                  .some(({ blocksClose }) => blocksClose),
              pullRequestStatus: () => pullRequestReads?.readPullRequestStatus,
            },
            ...(turnSecrets && { turnSecrets }),
            gitHubRefused: (...refusal) =>
              toolSignIns.gitHubRefused(...refusal),
            ...(agentCustody === 'desktop' && {
              turnDeferredTools: {
                dispatcher: (): CanopyDispatcher => runtime.dispatcher,
                reloads: worktreeReloads,
              },
              turnInterface: {
                showFiles: (
                  request: DaemonShowFilesRequest,
                  signal: AbortSignal,
                ): Promise<WorkerAgentShowFilesResult> =>
                  helperHost
                    ? helperHost.showFiles(request, signal)
                    : Promise.reject(new Error('The daemon is starting.')),
                startedByPerson: createDaemonTurnPersonReader(() =>
                  agentHost?.repository?.(),
                ),
              },
            }),
            turnVisuals: {
              canonicalDataRoot,
              dispatcher: () => runtime.dispatcher,
              enabled: (): boolean =>
                featureFlags.evaluator.isEnabled(
                  CLIENT_FEATURE_FLAGS.canopyDesktopChatVisuals.key,
                ),
              imageRoots: createDaemonVisualImageRoots(
                daemonChatFileRoots(resolveScope, { canonicalDataRoot }),
                () =>
                  resolveCodexHomeFromEnvironment({
                    environment: options.environment,
                    os: platform.os,
                  }),
              ),
              render: (page, signal): Promise<WorkerVisualPageResult> =>
                helperHost
                  ? helperHost.renderVisual(page, signal)
                  : Promise.reject(new Error('The daemon is starting.')),
            },
            turnAppTools: {
              custody: agentCustody,
              appName: brandDisplayName,
              appConnected: (): boolean =>
                helperHost?.ownerSubscribed() === true,
              onRunReadError: (errorName): void => {
                process.stderr.write(
                  `Reading a workflow run failed (${errorName})\n`,
                );
              },
              runAppTool: (
                request: DaemonAppToolRunRequest,
                signal: AbortSignal,
              ): Promise<WorkerAgentAppToolResult> =>
                helperHost
                  ? helperHost.runAppTool(request, signal)
                  : Promise.reject(new Error('The daemon is starting.')),
              appSetsBaseBranch: (): boolean =>
                helperHost?.appSetsBaseBranch() === true,
              automationGrants: automationGrantsReader,
              turnOrigins: projectTurnTools.origins,
              checkedOrigins: projectTurnTools.checkedOrigins,
              heldToItsBots: projectTurnTools.heldToItsBots,
              holdsScopedInput: projectTurnTools.holdsScopedInput,
              startedByPerson: createDaemonTurnPersonReader(() =>
                agentHost?.repository?.(),
              ),
              turnStarter: turnStarterReader,
            },
          })
        : undefined;
    const composedCanopyToolServer = eagerCanopyToolServer
      ? canopyToolServer
      : undefined;
    const services = [
      ...(options.services ?? []),
      daemonLifetimeService(
        daemonLifetimeMode(options),
        daemonLifetimeReport,
        obligations,
      ),
      ...(eagerCanopyToolServer && canopyToolServer
        ? [canopyToolServer.service]
        : []),
      ...(w5Unavailable ? [unavailableDaemonW5HostService(w5Unavailable)] : []),
      ...(uninstallChatPorts ? [] : [chatPortsInUseService()]),
      ...(agentHostSelection?.kind === 'not_composed'
        ? [unavailableDaemonAgentHostService(agentHostSelection.reason)]
        : []),
    ];
    let deferredSetups: DaemonDeferredSetups | undefined;
    if (options.splitWorker) {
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
      if (options.marketplaceProviderLauncher)
        homeCodexLauncher = options.marketplaceProviderLauncher;
      else if (DAEMON_MARKETPLACE_ADD_SELECTION[os]) {
        const launcher = createProviderCliLauncher({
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
        });
        homeCodexLauncher = launcher;
        stopMarketplaceLauncher = (): Promise<void> => launcher.shutdown();
      }
      const splitBotsBundle = createDaemonBotsCore({
        readMode: createDaemonBotModeReader({
          ...botModeSources,
          readPreferences: () => splitPreferences.readTyped(),
          isPreferenceLoadFailed,
        }),
        dataRoot: canonicalDataRoot,
        os,
        brandInternalName: options.brandId,
        noApp: {
          liveEnabled: () =>
            labsExperiments.service.isExperimentEnabled('bots'),
          instructions: appAdvisorWorkspaceRuntime.instructions,
        },
        ...(isAgentDaemonHostingRequired(options.agentHost?.ownership) && {
          getChatRepository: (): undefined => undefined,
        }),
      });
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
      const splitBotsWork = createDaemonBotsWork({
        dataRoot: canonicalDataRoot,
        rolloutEnabled: isBotWorkRolledOut,
        botsBundle: splitBotsBundle,
        brand: splitBotsBrand,
      });
      const splitBotsDecisions = createDaemonBotsDecisionsModule({
        dataRoot: canonicalDataRoot,
        os,
        botsBundle: splitBotsBundle,
        workStore: splitBotsWork.store,
        brand: splitBotsBrand,
        rolloutEnabled: () =>
          options.botsTesting?.decisionsRolloutEnabled?.() ??
          featureFlags.evaluator.isEnabled(
            CLIENT_FEATURE_FLAGS.canopyDesktopBotDecisions.key,
          ),
        ...(options.botsTesting?.decisionsDeliveryRetryMs !== undefined && {
          deliveryRetryBaseMs: options.botsTesting.decisionsDeliveryRetryMs,
        }),
      });
      const splitBotsSignIns = createDaemonBotsSignIns({
        dataRoot: canonicalDataRoot,
        botsBundle: splitBotsBundle,
      });
      const memorySync = createDaemonMemorySyncModule({
        dataRoot: options.dataRoot,
        authority: cloudAccount?.authority,
        cloud: options.cloudAccount?.cloud,
        normalizer: desktopSharedWorkspaceConfigNormalizer,
      });
      turnMemoryReplicas = memorySync.replicas;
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
        ...(copilotImport && { copilotImport: copilotImport.module }),
        ...(copilotConnection && {
          copilotConnection: copilotConnection.module,
        }),
        mutationFence: mutationFenceModule,
        destructiveJournal: destructiveJournalModule,
        windowAdmission: windowAdmission.module,
        instructionGuard,
        streamGuard,
        ...(remoteControlHost && {
          remoteControlHost: remoteControlHost.module,
          wrapWorkerQuery: remoteControlHost.remoteDevices.wrapWorkerQuery,
        }),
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
        approvalRules: approvalRulesWithClaudeTerminals(
          createDaemonApprovalRulesRuntime({
            bindRuleTiers,
            dataRoot: canonicalDataRoot,
            canopyJson: daemonApprovalCanopyJsonSource,
            syncDirectory: (folder) => flushDirectory(folder, { os }),
            platform: os,
            revisions: chatTurns.revisions,
          }),
        ),
        configReads: splitConfigReads.module,
        pipelineExecutionReads: createDaemonPipelineExecutionReadsModule({
          dataRoot: canonicalDataRoot,
          platform: os,
          canopyJson: desktopSharedCanopyJsonSource,
          queuedPipelineWaiting,
          queuedPipelineReason,
          waitingHookPipelines,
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
          chats: () => agentHost?.repository?.(),
          canWriteDeviceLocal: memorySync.canWriteDeviceLocal,
        }),
        memoryConsolidationRun:
          createDaemonMemoryConsolidationRunModuleForDaemon(
            options.dataRoot,
            undefined,
            undefined,
            memoryRuns,
          ),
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
          removeBotWork: async (botId) => {
            await splitBotsWork.store.remove(botId);
            await splitBotsDecisions.removeBot(botId);
            await splitBotsSignIns.forgetBot(botId);
          },
          discardQueuedMessages: discardBotQueue,
          ...(splitBotsShareWrites && {
            share: splitBotsShareWrites.handlers,
          }),
        }),
        botsLegacyMigration: createDaemonBotsLegacyMigrationModule({
          dataRoot: canonicalDataRoot,
          os,
          botsBundle: splitBotsBundle,
        }),
        botsApprovals: createDaemonBotsApprovalsModule({
          dataRoot: canonicalDataRoot,
          os,
          botsBundle: splitBotsBundle,
          brand: splitBotsBrand,
        }),
        botsWork: splitBotsWork.module,
        botsDecisions: splitBotsDecisions.module,
        botsSignIns: splitBotsSignIns.module,
        botsShare: createDaemonBotsShareModule({
          botsBundle: splitBotsBundle,
          noApp: {
            openReader: splitBotsShareWrites?.openUpdateReader,
            liveEnabled: () =>
              labsExperiments.service.isExperimentEnabled('bots'),
          },
        }),
        ...(splitBotsShareWrites && {
          botsShareWrites: splitBotsShareWrites.module,
        }),
        feedback: feedback.module,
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
        ...(archiveWrites && { archiveWrites }),
        archiveStorage,
        catalogSourceList,
        pipelineProjects,
        skillCatalogList,
        ...(skillWrites && {
          skillCatalogWrites: skillWrites.writeModule,
          skillHost: skillWrites.hostModule,
        }),
        mcpServers,
        mcpServerManagement,
        ...(pluginShared && { pluginShared }),
        ...(publicationComments && { publicationComments }),
        ...(publicationCommentWatch && { publicationCommentWatch }),
        mcpProxyPort: mcpProxyPort.module,
        liveArtifacts: liveArtifacts.module,
        ...(skillShared && { skillShared }),
        ...(orgProjectCatalog && { orgProjectCatalog }),
        ...(orgProjectLinks && { orgProjectLinks }),
        ...(orgMemberMultiRepo && { orgMemberMultiRepo }),
        ...(sharedMultiRepoCreations && { sharedMultiRepoCreations }),
        ...(sharedMultiRepoPrepare && { sharedMultiRepoPrepare }),
        ...(sharedMultiRepoCreate && { sharedMultiRepoCreate }),
        ...(personalUpgradeConversion && { personalUpgradeConversion }),
        ...(personalUpgradeHost && { personalUpgradeHost }),
        slackInterestBlockList,
        appAdvisorWorkspace,
        workEntryAutoDelete,
        ...(share && { share }),
        ...(chatTransfer && { chatTransfer }),
        ...(orgMemoryFeedback && { orgMemoryFeedback }),
        ...(pipelineShared && { pipelineShared }),
        ...(pipelineShareTargets && { pipelineShareTargets }),
        ...(automationShared && { automationShared }),
        slackInterestTerms: splitSlackInterestTerms.module,
        featureFlags: featureFlags.module,
        labsExperiments: labsExperiments.module,
        pluginReads,
        catalogMcpCurated,
        integrationSharedConnections,
        catalogBlueprints,
        agentDefinitions,
        pluginMutation: pluginMutation.module(),
        installedItemUninstall: installedItemUninstall.module,
        pluginWrites,
        mcpHarnessInstalls,
        invocableInventory: invocableInventory.module,
        packageAnalysis: packageAnalysis.module,
        catalogCollections,
        ...(collectionShared && { collectionShared }),
        integrationSourceRepository,
        integrationCredentialValidate,
        cloudAccountSignIn,
        ...(cloudAccountDaemonSignIn && {
          cloudAccountDaemonSignIn: cloudAccountDaemonSignIn.module,
        }),
        integrationLinearCredentialSave,
        integrationIssueTracker: integrationIssueTracker.queries,
        integrationIssueTrackerCredentialSave:
          integrationIssueTracker.credentialSave,
        integrationIssueTrackerConnections: integrationIssueTracker.connections,
        ...(modelGatewayCustodyModule && {
          integrationModelGatewayCustody: modelGatewayCustodyModule,
        }),
        ...(mcpOAuth && { integrationMcpOAuth: mcpOAuth.module }),
        providerAuth,
        providerSignIn: providerSignIn.module,
        runtimeSetup,
        runtimeStop: runtimeStop.module,
        automationStore: automationStoreModule(),
        watcherStore: createDaemonWatcherStoreModule({
          canonicalDataRoot,
          os,
          botsBundle: splitBotsBundle,
        }).module,
        chatPlugins: createDaemonChatPluginModule({ canonicalDataRoot, os }),
        automationRuns,
        automationSchedules,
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
        agentSecrets: agentSecrets.module,
        agentUsageLimitedChats:
          daemonUsageLimitedChats.create(canonicalDataRoot).module,
        agentProcessPids: agentProcessPids.module,
        claudeTerminal: claudeTerminal.module,
        codexSpeed: createDaemonCodexSpeed(),
        claudeTerminalHooks: claudeTerminalHooks.module,
        agentCodexSeeds: daemonCodexSeeds.create(canonicalDataRoot).module,
        agentClaudeWorkerRuntime:
          daemonClaudeWorkerRuntime.create(canonicalDataRoot).module,
        agentCommandSpools:
          daemonCommandSpools.create(canonicalDataRoot).module,
        skillSuggestions,
        githubRefreshLedger: githubRefreshLedger.module,
        githubSplitMap,
        githubCommitMessages,
        worktreeBranchNaming,
        chatHandoffSummary,
        chatCodexThreadForks: codexThreadForks.module,
        planFileSync: planFileSync.module,
        githubSplitWorkflow,
        worktreeDiscardDescribe,
        ...(worktreeDiscardExecute && { worktreeDiscardExecute }),
        accountProxySessionAccounts,
        accountProxyDesktop: createDaemonAccountProxyDesktop(
          splitConfigReads,
          canonicalDataRoot,
          platform.os,
        ),
        githubWorktreeStatus,
        worktreeRemovalAdmission,
        externalProjectLedger,
        foreignActivity,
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
      selectWorktreeDiscardGitExecutable = (signal): Promise<string> =>
        inputs.selectGitExecutable(signal);
      appAdvisorFileIndexInputs = (
        signal,
      ): ReturnType<AppAdvisorFileIndexInputs> =>
        inputs.directoryInputs.searchOptions(signal, 'mentions');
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
        modelGatewayDeviceUse = createDaemonModelGatewayDeviceUse({
          secureDataRoot: options.secureDataRoot,
          dataRoot: canonicalDataRoot,
          latch: preferenceDocument.writes,
          isStopped: () =>
            runtime ? runtime.health().state === 'stopping' : false,
          custody: modelGatewayCustody,
        });
        modelGatewayDeviceUseModule = modelGatewayDeviceUse.module;
        const usageDataEgressProfile = createDaemonEgressPolicy().profile;
        const usageDataCloudAccountAuthority = cloudAccount?.authority;
        const usageDataWorkspaceContextStore = workspaceContextStore;
        const usageDataPolicySources = {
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
        };
        readUsageDataPolicy = (): Promise<UsageDataPolicySnapshot> =>
          readUsageDataPolicySnapshot(usageDataPolicySources);
        usageDataPolicyModule = createDaemonUsageDataPolicyModule({
          ...usageDataPolicySources,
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
          readSharedRun: (chat) => committedSharedRun(canonicalDataRoot, chat),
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
        telemetrySyncHandle = telemetrySync;
        runShareSources.telemetry = telemetrySync.forShare;
        runShareSources.git = inputs.git;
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
        cursorConnection = createDaemonCursorConnection({
          preferences: preferenceDocument.hostStore,
          writes: preferenceDocument.writes,
          dataRoot: canonicalDataRoot,
          os,
          arch: process.arch,
          environment: options.environment,
          egressPolicy: createDaemonEgressPolicy(),
        });
        opencode = createDaemonOpenCode({
          preferences: preferenceDocument.hostStore,
          writes: preferenceDocument.writes,
          dataRoot: canonicalDataRoot,
          os,
          arch: process.arch,
          signIn: (names, signal) =>
            helperHost?.openCodeSignIn(names, signal) ??
            Promise.resolve(undefined),
          environment: options.environment,
          egressPolicy: createDaemonEgressPolicy(),
        });
        terminalSettingsModule = createDaemonTerminalSettingsModule(
          preferenceDocument.preferences,
          preferenceDocument.writes,
          preferenceDocument.notifyCommitted,
        );
        pluginWriteHost.setCodexCompatDisabled =
          createDaemonCodexCompatDisabledHost({
            dataRoot: canonicalDataRoot,
            preferences: preferenceDocument.hostStore,
            writes: preferenceDocument.writes,
          });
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
        options.terminals || options.scripts || options.pipelines
          ? createDaemonExecutionAccounting({
              supervision: platform.supervision,
              ...(wakeLock && { wakeLock }),
              onSampleFailure: sampleFailures.record,
            })
          : undefined;
      const chatTurnCount = createDaemonChatTurnCount();
      if (accounting)
        execution = createDaemonExecutionModule(accounting, {
          chatTurns: chatTurnCount,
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
          ...(options.executionHostsDirectory !== undefined && {
            hostsDirectory: options.executionHostsDirectory,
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
          launchEnvironment: (caller, create) =>
            claudeTerminalHooks.launchEnvironment(caller, create),
          botLaunchRoot: (scope) => claudeTerminalHooks.botLaunchRoot(scope),
          onInterrupted: claudeTerminal.interrupted,
          interruptPending: claudeTerminal.interruptPending,
        });
        terminals = terminalRuntime.module;
        managedTerminals = terminalRuntime.managed;
        liveTerminals = terminalRuntime.hasLiveTerminals;
        openedTerminals = terminalRuntime.opened;
      }
      terminalProfiles = createDaemonTerminalProfileModule({
        os,
        arch: process.arch,
        environment: options.environment,
        userEnvironment,
        selectGitExecutable: (signal) => inputs.selectGitExecutable(signal),
        ...options.terminalProfiles,
      });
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
          ...(multiRepoOwner && {
            ownerCancel: createDaemonOperationOwnerCancel({
              owner: multiRepoOwner,
            }),
          }),
          onDiagnostic: (diagnostic): void => {
            process.stderr.write(
              `${JSON.stringify({ level: 'warn', message: 'operation ledger diagnostic', details: diagnostic })}\n`,
            );
          },
        });
        operationService = service;
        hookQueueEntries = createDaemonHookQueueModule({
          canonicalDataRoot,
          operations: service,
        });
        ({ module: hookQueue, hostActions: hookHostActions } =
          hookQueueEntries);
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
        const connectorReadDecisions: DaemonConnectorReadDecisionDeps = {
          os: platform.os,
          cloudAccount: () => cloudAccount?.authority,
          readPreferences: async () => {
            if (!preferenceDocument) return undefined;
            const { preferences, authority } =
              await preferenceDocument.readTyped();
            if (authority === 'unreadable') return undefined;
            return preferences;
          },
          providerAuth: () => providerAuthState.snapshot(),
          environment: () => options.environment,
          dataRoot: canonicalDataRoot,
          secureDataRoot: options.secureDataRoot,
          deviceGatewayOnlyMode,
          resolveWorkspaceOwner: async (workspaceId) => {
            const resolved = await resolveWorkspaceOwnerBindingFromDataRoot(
              canonicalDataRoot,
              { projectId: workspaceId, worktreeId: '' },
            );
            if (resolved.kind === 'personal') return { kind: 'personal' };
            if (resolved.kind === 'organization') {
              return {
                kind: 'organization',
                organizationId: resolved.binding.organizationId,
              };
            }
            return undefined;
          },
        };
        readWorkOwnership = createDaemonWorkOwnershipReader({
          dataRoot: canonicalDataRoot,
          workspaceContext: () => workspaceContextStore,
          ...(orgProjectCatalogOwner &&
            orgProjectLinks && {
              resolvePersonalOrgLink: createDaemonPersonalOrgLinkResolver({
                catalog: orgProjectCatalogOwner.service,
                linksModule: orgProjectLinks,
              }),
            }),
        });
        const workOwnership = readWorkOwnership;
        const answersWithoutOwner =
          reportedCustody === 'shared'
            ? (): boolean => true
            : options.answersWithoutOwner;
        if (agentCustody === 'daemon' || answersWithoutOwner) {
          const signInStore = createDaemonClaudeSignInStore({
            os: platform.os,
            environment: () => options.environment,
            secureFiles: platform.secureFiles,
          });
          const custodyDeps: Parameters<typeof createDaemonSelfCustody>[0] = {
            ...connectorReadDecisions,
            ...(signInStore && { signInStore }),
            deviceGatewayOnlyMode,
            workOwnership,
            onWorkOwnerMayChange: (listener) =>
              workspaceContextStore?.subscribe(listener) ??
              ((): void => undefined),
            claudeStatus: claudeAuthStatus,
            userEnvironmentInjector: userEnvironmentVault.injector,
            turnRouting: {
              usage: providerUsage,
              flagEnabled: (key): boolean =>
                featureFlags.evaluator.isEnabled(key),
            },
            onRefused: (reason, message): void => {
              process.stderr.write(
                `${JSON.stringify({ level: 'warn', message: 'Claude login refused.', details: { reason, message } })}\n`,
              );
            },
          };
          const ownCustody = createDaemonSelfCustody(
            custodyDeps,
            {
              forRun: (id) => helperHost?.turnCredentials.forRun(id),
              isCoworkProject: async (workspaceId) =>
                !isBotProjectId(workspaceId) &&
                (await readDaemonTurnProject(canonicalDataRoot, workspaceId))
                  ?.type === 'cowork',
              readPreferences: async () => {
                const read = await preferenceDocument?.readTyped();
                return read && read.authority !== 'unreadable'
                  ? read.preferences
                  : undefined;
              },
            },
            {
              ...(wakeLock && { wakeLock }),
              ...(options.isPackaged !== undefined && {
                isPackaged: options.isPackaged,
              }),
            },
            createDaemonClaudeWorkerApprover({
              dataRoot: canonicalDataRoot,
              toolsNamespace:
                options.toolsNamespace ?? options.brandId.replace(/-/g, '_'),
              readRules: (workspaceId) =>
                readApprovalRuleTiers?.(workspaceId) ??
                Promise.reject(
                  new Error('The approval rules are not composed.'),
                ),
            }),
          );
          chatAnswersWithoutApp = ownCustody.noApp;
          if (ownCustody.noApp)
            agentAnswers = createDaemonAgentAnswers({
              custody: custodyDeps,
              noApp: ownCustody.noApp,
            });
          if (runCustody === 'daemon') {
            agentWorkOwnership = workOwnership;
            runSelfCustody = ownCustody;
          }
          if (agentCustody === 'daemon') agentSelfCustody = ownCustody;
          else if (answersWithoutOwner) {
            agentStandIn = {
              custody: ownCustody,
              active: (): boolean =>
                answersWithoutOwner() &&
                ownerIsGone(daemonLifetimeReport.current?.handover, {
                  neverHadOne:
                    reportedCustody === 'shared' &&
                    serviceLastOwner.kind === 'none',
                }),
              isStillSignedIn: async (signIn): Promise<boolean> =>
                (await standInSender?.isStillSender({
                  kind: 'personal',
                  signIn,
                })) === true,
            };
            standInSender = createDaemonStandInSender({
              active: () => helperHost?.standsIn() === true,
              enabled: answersWithoutOwner,
              workOwnership,
              account: () =>
                cloudAccount?.authority.read({ settleMutations: true }),
              login: (signal) =>
                claudeLoginDigest(
                  {
                    ...connectorReadDecisions,
                    ...(signInStore && { signInStore }),
                  },
                  signal,
                ),
              probeSignIn: (run) =>
                claudeAuthStatus.probeSignIn?.(run) ??
                Promise.resolve(undefined),
              signInKey: createDaemonStandInKey({
                secureDataRoot: options.secureDataRoot,
                secureFiles: platform.secureFiles,
                onUnavailable: (reason): void => {
                  process.stderr.write(
                    `${JSON.stringify({ level: 'warn', message: 'The sign-in key could not be used.', details: { reason } })}\n`,
                  );
                },
              }),
            });
          }
        }
        if (agentHostSelection?.kind === 'composed' && options.agentWorker) {
          const composed = createDaemonHelperHost({
            onOwnerSubscribed: () => agentHost?.ownerReady?.(),
            operations: service,
            ...(wakeLock && { wakeLock }),
            systemOwnerId: authorityId,
            helpers: () => agentHelpers,
            ...(options.brokeredHelpers && {
              brokered: {
                ...options.brokeredHelpers,
                dataRoot: canonicalDataRoot,
              },
            }),
            connectorRead: connectorReadDecisions,
            ...(agentSelfCustody && { selfCustody: agentSelfCustody }),
            ...(agentStandIn && { standIn: agentStandIn }),
            signedInAccount: readSignedInAccount,
            claudeFolders,
          });
          helperHost = composed;
          undo.push(() => composed.close());
        }
      }
      const definitions = selectPipelineDefinitions(options, os);
      const owner = multiRepoOwner;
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
      const workAccess: Parameters<typeof createDaemonDefinitionVisibility>[0] =
        {
          dataRoot: canonicalDataRoot,
          workspaceContext: () => workspaceContextStore,
          account: () => readDaemonResourceContextAccount(cloudAccount),
          ...(agentWorkOwnership && { workOwnership: agentWorkOwnership }),
        };
      if (definitions)
        pipelineDefinitions = createCorePipelineDefinitionModule(
          createDaemonPipelineDefinitionHost({
            dataRoot: canonicalDataRoot,
            authorityId,
            flushDirectory: (folder) => flushDirectory(folder, { os }),
            ...definitions,
            visibility: createDaemonDefinitionVisibility(workAccess),
            disabledDefinitionIds: async () => {
              const snapshot =
                await preferenceDocument?.preferences.repository.readEnablementSnapshot();
              if (!snapshot || snapshot.status === 'unreadable')
                throw new Error('Workflow enablement is unavailable.');
              return new Set(snapshot.disabledPipelineIds);
            },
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
        conditionWorker = scriptWorker;
        scripts = createDaemonScriptModule(scriptOptions, scriptWorker);
        const w5Port = w5?.port;
        const definitionsHost = createDaemonScriptDefinitionsHost({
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
        });
        scriptDefinitions = createCoreScriptDefinitionModule(definitionsHost, {
          writes: w5?.events !== undefined,
        });
        worktreeSetups =
          w5?.events &&
          operationService &&
          runCustody === 'daemon' &&
          agentWorkOwnership
            ? createDaemonWorktreeSetups({
                workOwnership: agentWorkOwnership,
                canAccess: (owner) => canAccessWorkOwner(workAccess, owner),
                modAdmissionEnabled: () =>
                  featureFlags.evaluator.isEnabled(
                    CLIENT_FEATURE_FLAGS.canopyDesktopClaudeModAdmission.key,
                  ),
                os,
                authorityId,
                dataRoot: canonicalDataRoot,
                envPrefixes: brandEnvPrefixesFor(options.brandId),
                environment: options.environment,
                worker: scriptWorker,
                definitions: definitionsHost,
                operations: operationService,
                dispatcher: () => (runtime ? runtime.dispatcher : undefined),
                resolveScope,
                userEnvironment,
                injector: userEnvironmentVault.injector,
                githubPat: () => homeGithubPatAuthority,
                scriptTimeoutMinutes: async () => {
                  const read = await preferenceDocument?.readTyped();
                  if (!read || read.authority === 'unreadable')
                    throw new Error('The preferences could not be read.');
                  return read.preferences.scriptTimeoutMinutes;
                },
              })
            : undefined;
        if (w5?.events)
          worktreeSetup = createDaemonWorktreeSetupModule(
            scriptWorker,
            worktreeSetups,
          );
        if (worktreeSetups && operationService)
          options.agentCustodyTesting?.worktreeSetups?.(
            worktreeSetups,
            operationService,
          );
      }
      const vaultProtection = (): Promise<string> =>
        daemonVaultProtectionState(ownedVault);
      pullRequestReads = createDaemonPullRequestReads({
        leases: githubLeases,
        githubCliLeases: createDaemonGitHubCliLeases({
          environment: options.environment,
          legacyGeneration: () => legacyGeneration(credentialIdentity),
          signal: ownedVault.signal,
        }),
        vaultProtection,
        needsApp: githubPatNeedsApp,
        dataRoot: canonicalDataRoot,
        credentialEpoch: githubCredentialEpoch.epoch,
        ...(cloudAccount && { cloudAccount: cloudAccount.requests }),
        readOriginUrl: async (repoPath) =>
          (
            await inputs.git.read({ kind: 'origin-url' }, repoPath, {
              signal: AbortSignal.timeout(GIT_PROBE_TIMEOUT_MS),
              environment: undefined,
            })
          ).trim(),
        ...(options.commitMessagesAndBranchNamingTesting?.pullRequestFetch && {
          fetch: options.commitMessagesAndBranchNamingTesting.pullRequestFetch,
        }),
        log: (message) => {
          process.stderr.write(
            `${JSON.stringify({ level: 'info', message })}\n`,
          );
        },
      });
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
      integrationConnections = createDaemonIntegrationConnections({
        authorityId,
        github: githubRepositories,
        observeGitHubCli: createDaemonGitHubCliObserver(options.environment),
        linear: createDaemonLinearReadPort(
          linearReadSource,
          linearPreviewReader,
        ),
      });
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
      if (w5?.events)
        workspaceRepoRules = createCoreWorkspaceRepoRulesHost({
          dataRoot: canonicalDataRoot,
          git: inputs.git,
          flush: (folder) => flushDirectory(folder, { os }),
          os,
        });
      if (w5?.events)
        externalProviderPresence = createDaemonExternalProviderPresenceModule({
          dataRoot: canonicalDataRoot,
          secureDataRoot: options.secureDataRoot,
          brandId: options.brandId,
          environment: options.environment,
          normalizer: desktopSharedWorkspaceConfigNormalizer,
        });
      if (w5?.events) {
        const contextStore = workspaceContextStore;
        const account = cloudAccount?.authority;
        prPollerRecords = createW5DaemonMetadataBinding({
          host: w5.events.port(),
          pathFlavor: os === 'win32' ? 'win32' : 'posix',
          readStoredHooks:
            desktopSharedWorkspaceConfigNormalizer.readStoredHooks,
        });
        const coworkRecords = createW5DaemonMetadataBinding({
          host: w5.events.port(),
          pathFlavor: os === 'win32' ? 'win32' : 'posix',
        });
        const rollbackWorkEntries =
          agentHostSelection?.kind === 'composed'
            ? createW5WorkEntryHost({
                ...daemonWorkEntries(canonicalDataRoot),
                root: join(canonicalDataRoot, 'workspaces'),
                readManifest: (workspaceId) =>
                  coworkRecords.readManifest(workspaceId),
                isIndexed: async (workspaceId) => {
                  const { entries, authority } =
                    await coworkRecords.index.read();
                  if (entries.some(({ id }) => id === workspaceId)) return true;
                  return authority === 'ok' || authority === 'absent'
                    ? false
                    : null;
                },
                orderGroups: daemonSidebarGroups(canonicalDataRoot).orderGroups,
              })
            : undefined;
        transferEntries = rollbackWorkEntries;
        coworkFolderCheck = createDaemonCoworkFolderCheckModule({
          dataRoot: canonicalDataRoot,
          records: coworkRecords,
          normalizer: desktopSharedWorkspaceConfigNormalizer,
          organizationProjectsAvailable: () =>
            contextStore?.organizationProjectsAvailable() ?? false,
          ...(account && {
            readAccount: (): ReturnType<typeof account.read> => account.read(),
          }),
          ...(rollbackWorkEntries && {
            rollback: {
              workEntries: rollbackWorkEntries,
              runWithScopeRollback<T>(
                scope: Parameters<
                  NonNullable<DaemonAgentHost['runWithScopeRollback']>
                >[0],
                operation: (
                  repository: Parameters<
                    Parameters<
                      NonNullable<DaemonAgentHost['runWithScopeRollback']>
                    >[1]
                  >[0],
                  pinned: Parameters<
                    Parameters<
                      NonNullable<DaemonAgentHost['runWithScopeRollback']>
                    >[1]
                  >[1],
                ) => Promise<T>,
              ): Promise<T> {
                if (!agentHost?.runWithScopeRollback) {
                  throw new CanopyOperationError({
                    kind: 'unavailable',
                    message: 'The daemon chat host is not running.',
                    retry: { kind: 'same_request' },
                  });
                }
                return agentHost.runWithScopeRollback(scope, operation);
              },
            },
          }),
        });
        coworkChatProject = createDaemonCoworkChatProjectModule({
          dataRoot: canonicalDataRoot,
          authorityId,
          ...(options.brandId !== undefined && { brandId: options.brandId }),
          w5Host: w5.events.port(),
          cloud: options.cloudAccount?.cloud ?? null,
          ...(cloudAccount && {
            requests: cloudAccount.requests,
            cloudAccount,
          }),
          organizationProjectsAvailable: () =>
            contextStore?.organizationProjectsAvailable() ?? false,
          ...(account && {
            readAccount: (): ReturnType<typeof account.read> => account.read(),
          }),
          collectionStore,
          mcpAccountOps,
          ...(skillShared && { skillShared }),
          ...(collectionShared && { collectionShared }),
          workspaceContext,
          platform: os,
        });
      }
      if (w5?.events)
        coworkDerivedDir = createDaemonCoworkDerivedDirModule({
          dataRoot: canonicalDataRoot,
        });
      workspaceInstructions = createCoreWorkspaceInstructionsModule(
        createDaemonWorkspaceInstructionsHost({
          dataRoot: canonicalDataRoot,
          repoRoot: gitReferenceRepoRoot(inputs.git, GIT_PROBE_TIMEOUT_MS),
          installLocalCopy: installWorkspaceClaudeMd,
          platform: os,
        }),
      );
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
      const hookRunner = createDaemonHookRuns({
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
        onStop: async (params) => hookStarts?.cancel(params),
        onShutdown: async () => hookStarts?.shutdown(),
      });
      hookRuns = hookRunner.module;
      if (operationService && hookQueueEntries && readWorkOwnership)
        hookStarts = createDaemonHookStartsHost({
          dataRoot: canonicalDataRoot,
          operations: operationService,
          runs: hookRunner.service,
          app: hookQueueEntries.hookStarts,
          appGone: () => hookStartsAppGone?.() ?? Promise.resolve(false),
          openPullRequestState: () => githubPrPoller.openState(),
          workspaceHeld: (workspaceId, hold) =>
            mutationFence.workspaceHeld(workspaceId, hold),
          hookSources: createDaemonHookSourceHost({
            dataRoot: canonicalDataRoot,
            canopyJson: daemonHookCanopyJsonSource,
            normalizer: desktopSharedWorkspaceConfigNormalizer,
            normalizeHookInputMap: desktopSharedHookNormalizer,
            repoRoot: gitReferenceRepoRoot(inputs.git, GIT_PROBE_TIMEOUT_MS),
          }),
          childEnvironment: createWorktreeChildEnvironment({
            os,
            workOwnership: readWorkOwnership,
            canAccess: (owner) => canAccessWorkOwner(workAccess, owner),
            modAdmissionEnabled: () =>
              featureFlags.evaluator.isEnabled(
                CLIENT_FEATURE_FLAGS.canopyDesktopClaudeModAdmission.key,
              ),
            dataRoot: canonicalDataRoot,
            envPrefixes: brandEnvPrefixesFor(options.brandId),
            environment: options.environment,
            userEnvironment,
            injector: userEnvironmentVault.injector,
            githubPat: () => homeGithubPatAuthority,
            shellVariables: async ({ projectId, worktreeId }, signal) =>
              (await hookStartsAppGone?.()) === true
                ? undefined
                : hookQueueEntries?.hookVariables(
                    { workspaceId: projectId, worktreeId },
                    signal,
                  ),
          }).childEnvironment,
          scriptTimeoutMinutes: async () => {
            const read = await preferenceDocument?.readTyped();
            if (!read || read.authority === 'unreadable')
              throw new Error('The preferences could not be read.');
            return read.preferences.scriptTimeoutMinutes;
          },
        });
      if (options.pipelines) {
        const processes = executionServices();
        const account = cloudAccountModule ? cloudAccount : undefined;
        const deviceUse = modelGatewayDeviceUse;
        const gatewayDeviceUse = deviceUse && {
          read: (): Promise<ReadonlySet<string>> => deviceUse.read(),
        };
        const gatewayRoutes = createDaemonGatewayRouteAuthority({
          cloudAccount: {
            read: () =>
              gatewayCloudAccount
                ? gatewayCloudAccount.read()
                : Promise.resolve({ kind: 'inactive' }),
          },
          custody: modelGatewayCustody,
          ...(gatewayDeviceUse && { deviceUse: gatewayDeviceUse }),
        });
        const gatewayBlockedByEgress = (baseUrl: string): Promise<boolean> =>
          gatewayRouteBlockedByEgress(baseUrl, {
            dataRoot: canonicalDataRoot,
            egressPolicy: gatewayEgress,
            serverBaseUrl: options.cloudAccount?.cloud?.baseUrl ?? null,
            allowance: async () => {
              const device = await modelGatewayCustody.readDevice();
              const read = gatewayCloudAccount
                ? await gatewayCloudAccount.read()
                : null;
              return {
                deviceHosts:
                  device.kind === 'ok' ? device.endpointHosts : device,
                accountBaseUrls:
                  read?.kind === 'ok' && read.record
                    ? accountModelGatewayBaseUrls(
                        modelGatewayOwnerFields(read.record),
                      )
                    : [],
              };
            },
          });
        const gatewayRequestOrigin = e2eModelGatewayRequestOrigin();
        const gatewayBroker = createDaemonGatewayModelBroker({
          proxy: new CodexGatewayProxyService(),
          custody: modelGatewayCustody,
          ...(gatewayCloudAccount && { cloudAccount: gatewayCloudAccount }),
          ...(deviceUse && {
            onDeviceUseChange: (listener: () => void): (() => void) =>
              deviceUse.onChange(listener),
          }),
          routes: gatewayRoutes,
          blockedByEgress: gatewayBlockedByEgress,
          bobUserAgent: ibmBobUserAgent(
            `${options.brandId || 'canopy'}-daemon/${credentialIdentity.build || 'dev'}`,
          ),
          ...(gatewayRequestOrigin && { requestOrigin: gatewayRequestOrigin }),
        });
        const projectOwners: PipelineProjectOwners = {
          organizationProjectsAvailable: () =>
            workspaceContextStore?.organizationProjectsAvailable() ?? true,
          isLinked: async (projectId, organizationId) =>
            (await agentProjectLinks.resolve?.(projectId, organizationId)) ===
            'linked',
        };
        scheduledSends =
          agentWorkOwnership &&
          createNoAppChatSend({
            dataRoot: canonicalDataRoot,
            automations: automationStore,
            senders: scheduleSenders,
            standing: scheduledStanding,
            sender: () => standInSender,
            workOwnership: agentWorkOwnership,
            chats: () => agentHost?.replySource?.(),
            chatSend: () => agentHost?.scheduledSend?.(),
            caller: { ...PIPELINE_NO_APP_CALLER, authorityId },
            onHeld: (automationId, reason): void => {
              process.stderr.write(
                `${JSON.stringify({ level: 'info', message: 'A scheduled chat message waits.', automationId, reason })}\n`,
              );
            },
            onUnread: (executionId, error): void => {
              process.stderr.write(
                `${JSON.stringify({ level: 'warn', message: 'The record of a canceled run could not be read. Its waiting message is still looked for.', executionId, error: String(error) })}\n`,
              );
            },
          });
        const publishReviews =
          cloudAccount && options.cloudAccount?.cloud
            ? createDaemonReviewPublisher({
                cloud: options.cloudAccount.cloud,
                buildVersion: options.buildVersion,
                fetch: withCloudAccountRejection(cloudAccount.authority),
                readCloudCredentials: readFencedCloudCredentials.bind(
                  null,
                  cloudAccount.authority,
                ),
              })
            : undefined;
        const composed = createDaemonPipelineModule({
          agentCustody: runCustody,
          ledger: {
            ledger: ledgerService.pipeline,
            recording: async () => {
              const read = await preferenceDocument?.readTyped();
              return (
                read !== undefined &&
                read.authority !== 'unreadable' &&
                read.preferences.ledgerAgentRecordingEnabled === true
              );
            },
            rules: (workspaceId) =>
              readApprovalRuleTiers?.(workspaceId) ??
              Promise.reject(new Error('The approval rules are not composed.')),
            account: async () => {
              const read = await account?.authority.read();
              if (read?.kind !== 'ok')
                throw new Error('The account is unavailable');
              if (!read.record) return null;
              const {
                accountId,
                organizationIds,
                organizationAccessLossState,
              } = read.record;
              if (!accountId) throw new Error('The account is unavailable');
              return {
                accountId,
                organizationIds:
                  read.record.entry.organizationsVerified === true
                    ? organizationIds.filter(
                        (id) =>
                          !organizationAccessLossState?.pending.some(
                            (loss) => loss.organizationId === id,
                          ),
                      )
                    : [],
              };
            },
          },
          accounting,
          ...(cloudAccount &&
            options.cloudAccount?.cloud && {
              confirmLivePackage: createLivePipelinePackageConfirmation(
                cloudAccount,
                options.cloudAccount.cloud,
              ),
            }),
          ...(publishReviews && { publishReviews }),
          ...(w5?.events && {
            moveToGroups: createDaemonGroupSteps({
              dataRoot: canonicalDataRoot,
              authorityId,
              dispatcher: () => {
                if (!runtime)
                  throw new Error('Daemon runtime is not initialized.');
                return runtime.dispatcher;
              },
              resolveScope,
              projectOwners,
              readAccount: () => readDaemonResourceContextAccount(cloudAccount),
            }),
          }),
          gateway: {
            custody: modelGatewayCustody,
            ...(gatewayCloudAccount && { cloudAccount: gatewayCloudAccount }),
            ...(gatewayDeviceUse && { deviceUse: gatewayDeviceUse }),
            routes: gatewayRoutes,
            broker: gatewayBroker,
            blockedByEgress: gatewayBlockedByEgress,
            policyScope: 'union',
          },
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
          ...(options.executionHostsDirectory !== undefined && {
            hostsDirectory: options.executionHostsDirectory,
          }),
          shutdown: async (): Promise<void> => {
            try {
              await processes.shutdown();
            } finally {
              await gatewayBroker.shutdown().catch(() => undefined);
            }
          },
          resolveScope,
          projectOwners,
          dataRoot: canonicalDataRoot,
          secureDataRoot: options.secureDataRoot,
          brandId: options.brandId,
          beginCancel: (executionId): ((canceled: boolean) => void) => {
            const over = scheduledSends?.beginCancel(executionId);
            return (canceled) =>
              void over?.(canceled).catch((error: unknown) => {
                process.stderr.write(
                  `${JSON.stringify({ level: 'warn', message: 'The waiting message of a canceled run could not be removed.', executionId, error: String(error) })}\n`,
                );
              });
          },
          ...(agentWorkOwnership && {
            noAppOwner: createDaemonPipelineNoAppOwner({
              guardAccess: createWorkAccessGuard({
                workspaceContext: workAccess.workspaceContext,
                authority: cloudAccount?.authority,
                catalog: orgProjectCatalogOwner?.service,
                events: w5?.events,
                linkRevision: () => (dismissals ? null : linkRevision),
              }),
              canAccess: (owner) => canAccessWorkOwner(workAccess, owner),
              dataRoot: canonicalDataRoot,
              authorityId,
              dispatcher: () => (runtime ? runtime.dispatcher : undefined),
              workOwnership: agentWorkOwnership,
              replySource: () => agentHost?.replySource?.(),
              ...(scheduledSends && { chatSend: scheduledSends }),
              eligibleOrganization: (id, cowork) =>
                daemonOrgProjectEligible(
                  {
                    organizationProjectsAvailable: () =>
                      workspaceContextStore?.organizationProjectsAvailable() ===
                      true,
                    ...(orgMemberMultiRepoAccount && {
                      readAccount: (): ReturnType<
                        typeof orgMemberMultiRepoAccount.authority.read
                      > => orgMemberMultiRepoAccount.authority.read(),
                    }),
                  },
                  id,
                  () => undefined,
                  cowork,
                ),
              resolveScope,
              admitsWorktreeCreate: () => mutationFence.allowInitialCreate,
              childPorts: () => noAppChildPorts,
              ...(worktreeSetups && {
                setup: {
                  runner: worktreeSetups,
                  assertAvailable: async (
                    workspaceId: string,
                    worktreeId: string,
                  ): Promise<void> => {
                    const key = await worktreeFenceKey(
                      workspaceId,
                      worktreeId,
                      lookupWorktreeRoot,
                    );
                    await removalSlots.settled();
                    if (
                      removalSlots.holds(workspaceId, worktreeId) ||
                      agentHost?.isScopeClosing?.({
                        projectId: workspaceId,
                        worktreeId,
                      })
                    )
                      throw worktreeRemovalHeldError();
                    mutationFence.admit(
                      key,
                      { workspaceId, worktreeId },
                      'fence',
                      undefined,
                      'worktreeCreate',
                    )();
                  },
                },
              }),
              pairedRefusal: pairedRunCheck(
                (executionId) =>
                  loadExecutionState(
                    executionId,
                    join(canonicalDataRoot, 'pipeline-executions'),
                  ),
                pairedDeviceProjects,
              ),
              ...(gatewayCloudAccount &&
                publishReviews && {
                  reviews: createDaemonNoAppReviews({
                    dataRoot: canonicalDataRoot,
                    readAccount: () =>
                      readDaemonReviewAccount(gatewayCloudAccount),
                    bind: publishReviews,
                  }),
                }),
              ...(agentAnswers &&
                runSelfCustody && {
                  agentRuns: createDaemonAgentRuns({
                    login: {
                      noApp: agentAnswers,
                      guard: runSelfCustody.login,
                    },
                    supply: {
                      os,
                      arch: process.arch,
                      dataRoot: canonicalDataRoot,
                      brandId: options.brandId,
                      bundledActionsDir: daemonBundledActionsDir(),
                      environment: options.environment ?? {},
                    },
                  }),
                  agentSteps: createDaemonAgentSteps({
                    approvals: createStepApprovals({
                      guardsWhatRunsLater: {
                        readHooksFolder: (folder, signal) =>
                          readDaemonGitForHelpers(
                            { kind: 'hooks-folder' },
                            folder,
                            signal,
                          ),
                      },
                      neverHadApp: () =>
                        serviceNeverHadApp({
                          dataRoot: canonicalDataRoot,
                          secureDataRoot: options.secureDataRoot,
                        }),
                    }),
                  }),
                }),
            }),
          }),
          environment: options.environment,
          codexMcpLauncher: daemonCodexMcpLauncher(options.pipelines.shell),
          agentSettings: agentSettings.answer,
          obligations: { current: obligations },
          ...(owner && { owner }),
          preferences: async () => {
            const read = await preferenceDocument?.readTyped();
            return read && read.authority !== 'unreadable'
              ? read.preferences
              : undefined;
          },
        });
        pipelines = composed.module;
        unattendedPipelines = composed.unattended;
        cancelPipelineRun = composed.cancelRun;
      }
      let checkBotTool: DaemonBotToolCheck | undefined;
      let readBotFacts: BotToolSources['readFacts'] | undefined;
      const botAdmission = createDaemonBotAdmission({
        readFacts: () => readBotFacts,
        getRepository: () => agentHost?.repository?.(),
        botTurn: botTurnReader,
        unchanged: (scope, messageId) =>
          botTurnPrompts.unchanged(scope, messageId),
        onError: reportTurnSetup,
      });
      const bundledBotsBundle = createDaemonBotsCore({
        readMode: createDaemonBotModeReader({
          ...botModeSources,
          readPreferences: () => bundledPreferences.readTyped(),
          isPreferenceLoadFailed,
        }),
        dataRoot: canonicalDataRoot,
        os,
        brandInternalName: options.brandId,
        noApp: {
          liveEnabled: () =>
            labsExperiments.service.isExperimentEnabled('bots'),
          instructions: appAdvisorWorkspaceRuntime.instructions,
          ...(workspaceContextStore && { context: workspaceContextStore }),
          ...(ownedChatRepository && {
            chatHost: (): DaemonAgentHost | undefined => agentHost,
          }),
        },
        ...(ownedChatRepository && {
          getChatRepository: ownedChatRepository,
          admitChatScopeWrite: <T>(
            scope: { readonly projectId: string; readonly worktreeId: string },
            run: () => Promise<T>,
          ): Promise<T> => {
            const admit = agentHost?.admitScopeWrite;
            if (!admit) throw daemonBotChatUnavailable();
            return admit(scope, run);
          },
          commitFirstTask: createCommitBotFirstTask(canonicalDataRoot, { os }),
        }),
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
        githubUsername: (): Promise<string | null> =>
          (
            options.commitMessagesAndBranchNamingTesting?.readGitHubUsername ??
            createGitHubUsernameReader(options.environment)
          )(AbortSignal.timeout(GITHUB_LOGIN_READ_TIMEOUT_MS)).catch(
            (): null => null,
          ),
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
      const liveShareComments = createLiveShareCommentStore({
        dataRoot: canonicalDataRoot,
      });
      const liveShareQuotes = createLiveShareQuotes(liveShareComments);
      if (agentHostSelection?.kind === 'composed') {
        if (!operationService)
          throw new Error(
            `Service ${DAEMON_AGENT_HOST_SERVICE} failed to start: the daemon holds no operation ledger.`,
          );
        const fileRoots = daemonChatFileRoots(resolveScope, {
          canonicalDataRoot,
        });
        const turnModelPolicy = createTurnModelPolicyCheck(
          () => helperHost?.ownerPorts,
        );
        const pairedCreateHooks = createDaemonPairedCreateHooks({ owner });
        const ownMemoryHold =
          options.heapGuard &&
          createDaemonOwnMemoryHold({
            guard: options.heapGuard,
            isEnabled: async () =>
              (await preferenceDocument?.hostStore.read())
                ?.memoryHoldEnabled !== false,
          });
        if (ownMemoryHold)
          undo.push(() => Promise.resolve(ownMemoryHold.dispose()));
        const modelChangeHooks = createDaemonChatModelChangeHooks({
          owner,
          onError: (message, error): void => {
            process.stderr.write(
              `${message} (${error instanceof Error ? error.name : 'error'})\n`,
            );
          },
        });
        const composedCloseHooks = createDaemonChatCloseHooks({
          owner,
          dataRoot: canonicalDataRoot,
          ...(runCustody === 'daemon' && {
            local: createDaemonChatCloseLocalSteps({
              brokers: delegationBrokers,
              claudeWorkers: () => claudeWorkerRunner,
              foregroundTurn: (key) => chatForeground?.blocker(key),
            }),
          }),
          onError: (message, error): void => {
            process.stderr.write(
              `${message} (${error instanceof Error ? error.name : 'error'})\n`,
            );
          },
        });
        chatCloseHooks = composedCloseHooks;
        undo.push(() => {
          composedCloseHooks.release();
          return Promise.resolve();
        });
        const chatAppWork = createDaemonChatAppWork({
          owner,
          connected: () =>
            agentCustody === 'desktop' &&
            helperHost?.ownerSubscribed() === true,
        });
        undo.push(() => {
          chatAppWork.close();
          return Promise.resolve();
        });
        const chatAgentSendCheck = createDaemonAgentSendCheck({
          owner,
          onError: (error): void => {
            process.stderr.write(
              `Couldn't check the sender of a waiting message (${error instanceof Error ? error.name : 'error'})\n`,
            );
          },
        });
        const memoryCustody = cloudAccount?.authority;
        const planApprovals = daemonChatPlanApprovals({
          dataRoot: options.dataRoot,
          dispatcher: () => runtime.dispatcher,
          caller: hostCaller,
        });
        const create =
          agentHostSelection.create ??
          createDaemonChatHostFactory({
            ...DAEMON_CHAT_HOST_SEAMS,
            holdQueuedReply: () => obligations.hold(CHAT_PREPARATION_HOLD),
            turnStarts: {
              countStart: replyHolds.countStart,
              ...(serviceRestarting && { serviceRestarting }),
            },
            removalSlots,
            isLiveClaudeTerminal: claudeTerminal.isLive,
            ...(memoryCustody && {
              readOrgMemoryCustody: (): ReturnType<ReadOrgMemoryCustody> =>
                memoryCustody.read(),
            }),
            voice: daemonVoiceServices({
              productName: brandDisplayName,
              profile: createDaemonEgressPolicy().profile,
              codexStatus: () =>
                providerAuthState.snapshot().providers.codex.cache?.status,
              workspaceContext: () =>
                selectedContext({
                  dataRoot: canonicalDataRoot,
                  workspaceContext: () => workspaceContextStore,
                }),
              ...(orgProjectCatalogOwner &&
                orgProjectLinks && {
                  resolvePersonalOrgLink: createDaemonPersonalOrgLinkResolver({
                    catalog: orgProjectCatalogOwner.service,
                    linksModule: orgProjectLinks,
                  }),
                }),
              dataRoot: canonicalDataRoot,
              bots: bundledBotsBundle,
              helpers: () => helperHost,
              preferences: async () => {
                const read = await preferenceDocument?.readTyped();
                return read && read.authority !== 'unreadable'
                  ? read.preferences
                  : undefined;
              },
            }),
            cliChatOwnership: (projectId) =>
              readWorkOwnership?.(projectId) ??
              Promise.resolve({ kind: 'unknown' }),
            cliChatAnswers: () => chatAnswersWithoutApp,
            voiceApprovalRevision: ({ projectId, worktreeId, chatId }) =>
              chatTurns.authority.revision({
                workspaceId: projectId,
                worktreeId,
                chatId,
              }),
            modelChangeHooks,
            onScopeRemoved: chatTurnAudit.scopeRemoved,
            pairedCreateHooks,
            pairedSettingsCheck: pairedCreateHooks,
            archive: composedCloseHooks.ports,
            fileRoots,
            ...(workflowRecordSealer &&
              workspaceContextStore && {
                workflowAttachments: {
                  sealer: workflowRecordSealer,
                  workspaceContext: workspaceContextStore,
                },
              }),
            onTurnsCutOff: (scope) => planFileSync.checkWorktree(scope),
            planInstruction: async (scope, planId) =>
              (
                await planFileSync.service.preparePlanFileSystemInstruction({
                  ...scope,
                  planId,
                  flush: false,
                  skipEdited: true,
                })
              ).instruction ?? null,
            autoRetryTransientErrors: async () =>
              (await preferenceDocument?.hostStore.read())
                ?.autoRetryTransientErrorsChats === true,
            toolSignIns,
            retrySignals: (listener) => {
              retrySignalListeners.add(listener);
              return (): void => {
                retrySignalListeners.delete(listener);
              };
            },
            isModelBlocked: toIsModelBlocked(turnModelPolicy),
            approvalRevision: (scope) => chatTurns.authority.revision(scope),
            suspendDelegation: (target) => suspendDelegation?.(target),
            liveApprovalMode: (turnRunId) =>
              agentWorker?.approvalMode(turnRunId),
            admitsBotSteer: (request, running) =>
              botAdmission.joins(request, running),
            billedRun: (turnRunId): boolean =>
              turnRunIsBilled(helperHost?.turnCredentials, turnRunId),
            approvalDefault: (scope) =>
              readDaemonApprovalDefault(runtime.dispatcher, hostCaller, scope),
            closeAgents: async (scope, options) => {
              const close = agentWorker?.closeWorktree;
              return close
                ? close({
                    ...options,
                    worktree: {
                      workspaceId: scope.projectId,
                      worktreeId: scope.worktreeId,
                      folder: await worktreeFolder(scope),
                    },
                  })
                : { state: 'closed', release: (): void => undefined };
            },
            ...(ownMemoryHold && { ownMemoryHold }),
            ...(preferenceDocument && {
              turnLimit: createDaemonChatTurnLimit(
                preferenceDocument,
                (count) => chatTurnCount.report(count),
              ),
            }),
            desktopOwner: {
              subscribed: () => helperHost?.ownerSubscribed() === true,
              ...(standInSender && { standsIn: standInSender.active }),
              onSubscribed: (listener) =>
                helperHost?.onOwnerSubscribed(listener) ??
                ((): void => undefined),
            },
            turnAttemptsFrom: ({
              agentRecovery,
              getRepository,
              ownership,
              getTurns,
              getLiveSessions,
              wakeQueue,
              holdForRestart,
              trackRun,
              botGate,
              admitScope,
              scopeClosing,
              scheduledStanding,
              chatScopeWithoutWorktreeRows,
              interruptedChats,
              onError,
            }): DaemonChatTurnAttempts => {
              desktopRepository = getRepository;
              chatForeground = chatTurns.foreground(ownership);
              const usageLimits =
                daemonUsageLimitedChats.store(canonicalDataRoot);
              const mainHosted = createDaemonChatMainHosted({
                ...(interruptedChats && { interruptedChats }),
                controls: {
                  getTurns,
                  raise: (request, signal) =>
                    helperHost?.raiseMainHosted(request, signal) ??
                    Promise.reject(new Error('The turn owner is unavailable.')),
                },
                ownership,
                getRepository,
                foreground: chatForeground,
                leaseActive: mainHostedLeaseActive(() => mainHostedLeases),
                whilePlanApproved: (plan, commit) =>
                  planApprovals.whileApproved(plan, commit),
                toolsNamespace: chatToolsNamespace,
                checkRemotePairing: (bridge) =>
                  checkRemotePairing(helperHost, bridge),
                pairingStatus: (bridge) =>
                  remotePairingStatus(helperHost, bridge),
                devicePaired: (bridge) =>
                  remoteDevicePaired(helperHost, bridge),
                fullWindowPaired: (bridge) =>
                  remoteFullWindow(helperHost, bridge),
                outsideAgentRefusal: outsideAgents.startRefusal,
                ...(remoteControlHost && {
                  deviceProjects: (
                    deviceId: string,
                  ): ReturnType<typeof remoteDeviceProjects> =>
                    remoteDeviceProjects(
                      remoteControlHost.state.store,
                      deviceId,
                    ),
                }),
                settleRun: (run, outcome, reason, restart) =>
                  hostAttempts.settleRun(run, outcome, reason, restart),
                onError: (error, context): void => {
                  process.stderr.write(
                    context +
                      ' (' +
                      (error instanceof Error ? error.name : 'error') +
                      ')\n',
                  );
                },
              });
              chatTurns.trackWriter?.(mainHosted.writer);
              hostedRuns = mainHosted;
              hostedDelegation?.attach(mainHosted);
              const hostAttempts = createDaemonChatTurnAttempts({
                codexOpening: chatTurns.codexOpening,
                delegateSent,
                outsideAgents,
                agentRecovery,
                getRepository,
                ...(botGate && { botGate }),
                admitScope,
                scopeClosing,
                scheduledStanding,
                chatScopeWithoutWorktreeRows,
                voiceOnly: true,
                appWork: chatAppWork.read,
                agentSendCheck: chatAgentSendCheck,
                ...(openedTerminals && {
                  terminals: { ...claudeTerminal, ...openedTerminals },
                }),
                ...(workflowTurnFiles && {
                  workflowOwner: (scopeId): Promise<string> =>
                    workflowTurnFiles.owner(scopeId),
                }),
                approvalRevision: ({ projectId, worktreeId, chatId }) =>
                  chatTurns.authority.revision({
                    workspaceId: projectId,
                    worktreeId,
                    chatId,
                  }),
                approvalDefault: (scope) =>
                  readDaemonApprovalDefault(
                    runtime.dispatcher,
                    hostCaller,
                    scope,
                  ),
                readRules: readTurnRules,
                fileRoots,
                liveShareQuotes,
                modelPolicy: turnModelPolicy,
                turnAgents,
                gatewayModels,
                preferredHarness: modelHarnesses.preferred,
                isolatedOwnerFromRecords: agentCustody === 'daemon',
                ...(standInSender && { standIn: standInSender }),
                ...(agentCustody === 'daemon' && {
                  runsBotTurns: false,
                }),
                ...(agentSelfCustody &&
                  agentWorkOwnership && {
                    workOwnership: agentWorkOwnership,
                    steerOwnerRevision: (
                      workspaceId: string,
                    ): Promise<string | undefined> =>
                      readSteerOwnerRevision(
                        canonicalDataRoot,
                        workspaceContextStore,
                        workspaceId,
                      ),
                  }),
                modelDefault: (request) =>
                  helperHost
                    ? helperHost.modelDefault(request)
                    : Promise.resolve(null),
                codexAccountModels,
                facts: createDaemonChatTurnFacts({
                  claudeFolders,
                  claudeFolderSaved,
                  dataRoot: canonicalDataRoot,
                  environment: () => options.environment,
                  getRepository,
                  preferences: async () => {
                    const read = await preferenceDocument?.readTyped();
                    return read && read.authority !== 'unreadable'
                      ? read.preferences
                      : undefined;
                  },
                  providerAuth: () => providerAuthState.snapshot(),
                  confirmSignIn: (provider, signal) =>
                    providerAuth.readStatus(provider, signal),
                  cliMissing: (provider) => providerAuth.cliMissing(provider),
                  onError: reportTurnSetup,
                  credentials: () => helperHost?.turnCredentials,
                  turnAgents,
                  gatewayModels,
                  ownClaudeKey,
                  claudeOwnKey: createDaemonClaudeOwnKeySource(
                    () => options.environment,
                    userEnvironmentVault.injector,
                  ),
                  codexSettings,
                  codexLogin: () =>
                    readCodexSavedAccount(resolveCodexHomeFromEnvironment()),
                  signInTokenInSettings,
                  usesOnlyItsOwnLogins: agentCustody === 'daemon',
                  marks: {
                    signedInAccount: readSignedInAccount,
                    folderAccount: createFolderAccountReader(claudeFolders),
                    canopyAccount: () =>
                      readCanopyAccount(workspaceContextStore),
                    ownKey: createOwnKeyMarkReader(
                      () => options.environment,
                      userEnvironmentVault.injector,
                    ),
                    workOwner: (chat) =>
                      (chat.scope.projectId === PIPELINE_EDITOR_PROJECT_ID
                        ? createDaemonTurnWorkOwner
                        : createDaemonTurnPayer)(turnOwnerSources)(chat),
                  },
                  ...chatTurnSecretFacts,
                }),
                toolsOnPorts: {
                  onRefused: notePluginRefusal,
                  claudeSetupNeedsMain: async (scope, turn) =>
                    (await claudeSetupCheck?.(scope, turn)) ?? true,
                  canCheckTools: projectTurnTools.canCheckTools,
                  canLimitWholeTurn: projectTurnTools.canLimitWholeTurn,
                  capabilities: (request, signal) =>
                    helperHost
                      ? helperHost.turnCapabilities(request, signal)
                      : Promise.reject(
                          new Error('The app requests are not composed.'),
                        ),
                  trialMcpServers: async (turn) => trialMcpServers?.(turn),
                  appConnected: () => helperHost?.ownerSubscribed() === true,
                  appMayConnect: () =>
                    options.ownerSecret !== undefined ||
                    appMayConnect(daemonLifetimeReport, {
                      neverHadOne: serviceLastOwner.kind === 'none',
                    }),
                  appServesCoworkCopilot: () =>
                    helperHost?.ownerServesCoworkCopilot() === true,
                  copilotTurn,
                  copilotSignInIsInApp: async () =>
                    helperHost?.ownerSubscribed() === true &&
                    !helperHost.copilotLender.lends() &&
                    (await copilotSignIn()) === 'sign_in_in_app',
                  copilotWaitsForApp: async () => {
                    if (
                      helperHost?.ownerSubscribed() === true ||
                      (await copilotSignIn()) !== 'sign_in_in_app'
                    )
                      return false;
                    DAEMON_PREFERENCE_LOG.info(
                      'A queued Copilot message waits for the app',
                      { reason: 'sign_in_in_app' },
                    );
                    return true;
                  },
                },
                mainHosted,
                onWatcherTurn: ({ target, messageId, startedAt }): void => {
                  void usageLimits
                    .clear(target, {
                      onlyIfDetectedBefore: startedAt,
                      notInterrupting: messageId,
                    })
                    .catch((error: unknown) =>
                      onError(error, 'watcher-turn:usage-limit'),
                    );
                },
                onError,
                holdForRestart,
                ...(serviceRestarting && { serviceRestarting }),
                ...daemonChatTurnParking(ownership),
                foregroundBlocker: chatForeground.blocker,
                wakeQueue,
                handoff: chatTurns.handoff({
                  getRepository,
                  ownership,
                  offersServed: mainHosted.offersServed,
                  recordCutOff: mainHosted.recordCutOff,
                  getTurns,
                  trackRun,
                  settleRun: (run, outcome) =>
                    hostAttempts.settleRun(run, outcome),
                  onReleased: (chat) => hostAttempts.foregroundReleased(chat),
                  wakeQueue,
                  onError,
                }),
                providerStop: {
                  held: (turnRunId): boolean => chatTurns.holdsRun(turnRunId),
                  unconfirmed: (turnRunId): boolean =>
                    chatTurns.holdsUnconfirmed(turnRunId),
                  underWay: (turnRunId): boolean =>
                    chatTurns.underWay(turnRunId),
                  spent: (turnRunId): boolean => chatTurns.spent(turnRunId),
                  finished: (turnRunId): boolean =>
                    chatTurns.finishRun(turnRunId),
                  ending: (turnRunId): boolean => chatTurns.isEnding(turnRunId),
                  holdChildren: (turnRunId): (() => void) =>
                    holdRunChildren?.(turnRunId) ?? ((): void => undefined),
                  holdMessage: ({ scope, chatId }, messageId): (() => void) =>
                    holdMessageChildren?.({ ...scope, chatId }, messageId) ??
                    ((): void => undefined),
                  revoke: (turnRunId, cause): void => {
                    chatTurns.stopRun(turnRunId, cause);
                  },
                  revokeChat: (chat): boolean => chatTurns.stopChat(chat),
                },
                confirmApproval: async (run) =>
                  getLiveSessions()?.confirmLaunchedApproval?.(run),
                endTurn: createDaemonChatTurnEnd(),
              });
              desktopAttempts = hostAttempts;
              return desktopAttempts;
            },
            liveShareQuotes,
            scheduledStanding,
            scheduledRunCanceled,
            savedSchedule: async (scheduleId, signal): Promise<unknown> => {
              const { state } = await automationStore.get(signal);
              return state?.activities.find(
                (activity) =>
                  Reflect.get(Object(activity), 'id') === scheduleId,
              );
            },
            planApprovals,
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
            copilotTurn,
            botArchiveState: createDaemonChatBotArchiveStates(
              bundledBotsBundle.core.store,
            ),
            resetCheckouts: snapshotCheckouts,
          });
        agentHost = create({
          canonicalDataRoot,
          ownership: agentHostSelection.ownership,
          operations: operationService,
          ...(options.toolsNamespace !== undefined && {
            toolsNamespace: options.toolsNamespace,
          }),
          inspectProcess: (pid) => platform.supervision.inspectProcess({ pid }),
          ...(composedCanopyToolServer &&
            agentHostSelection.create &&
            !options.agentWorker && {
              canopyTools: composedCanopyToolServer.routes,
            }),
        });
        agentHost = withDaemonDelegationBrokers(agentHost, delegationBrokers);
        agentHost = withDaemonDelegationRepair(agentHost, {
          dataRoot: canonicalDataRoot,
          ownership: options.agentHost?.ownership ?? STORAGE_OWNERSHIP,
          brokers: delegationBrokers,
        });
      }
      if (agentHostSelection && options.agentWorker) {
        agentSessionEvents = new AgentSessionEventHub({
          onTransientRetry: (event): void => {
            for (const listener of [...retrySignalListeners])
              listener.ingest(event);
          },
        });
        const processes = executionServices();
        const claudeTools = composedCanopyToolServer;
        const chatTurnApprovalPort = createDaemonChatTurnApprovalPort({
          caller: daemonChatTurnApprovalCaller(authorityId),
          chatRules: createDaemonChatTurnChatRules(() =>
            agentHost?.repository?.(),
          ),
          saveSafetyNotice: createDaemonSafetyNotices(
            () => agentHost?.repository?.(),
            (error) =>
              DAEMON_PREFERENCE_LOG.warn('A safety notice was not saved', {
                error: error instanceof Error ? error.name : 'unknown',
              }),
          ),
          startedByPerson: createDaemonTurnPersonReader(() =>
            agentHost?.repository?.(),
          ),
          runsSchedule: createDaemonScheduleTurnReader(() =>
            agentHost?.repository?.(),
          ),
          audit: chatTurnAudit.audit,
          settingsValues: turnSettingsValues,
          readRules: readTurnRules,
          dispatcher: () => ({
            instruction: (operation, params, context): Promise<unknown> =>
              runtime.dispatcher.instruction(operation, params, context),
            addRule: (params, context): Promise<unknown> =>
              runtime.dispatcher.instruction(
                'core.approval.rule.add',
                params,
                context,
              ),
          }),
        });
        botCommandApprovals = chatTurnApprovalPort;
        const gatewayRequired = createDaemonTurnGatewayRequirement({
          dataRoot: canonicalDataRoot,
          cloudAccount: () => cloudAccount?.authority,
          deviceGatewayOnlyMode,
        });
        turnShell =
          agentCustody === 'daemon'
            ? undefined
            : createDaemonTurnShell({
                ask: (...asked): ReturnType<DaemonTurnShellAsk> =>
                  helperHost?.turnShellVariables(...asked) ??
                  Promise.resolve('no_app'),
                startedBy: turnStartedByReader,
                ownSchedule: createDaemonOwnScheduleReader(() =>
                  agentHost?.repository?.(),
                ),
                appName: brandDisplayName,
                brandEnvPrefixes: brandEnvPrefixesFor(options.brandId),
                windows: platform.os === 'win32',
                readOwn: turnEnvironment,
                mcpServerNames: createDaemonHomeMcpNames({
                  environment: options.environment ?? {},
                  resolveCwd: (...asked) => resolveTurnCwd(...asked),
                  readPreferences: readTurnPreferences,
                }),
              });
        const vouchedWithoutApp = agentStandIn && {
          withoutApp: (turnRunId: string): boolean =>
            helperHost?.serviceLogin(turnRunId) !== undefined,
        };
        const turnCapabilities = createDaemonTurnCapabilities({
          onRefused: notePluginRefusal,
          ...vouchedWithoutApp,
          dataRoot: canonicalDataRoot,
          repository: () => agentHost?.repository?.(),
          store: () => bundledChatPlugins.store,
          modChoices: async () => {
            const preferences = await readTurnPreferences();
            return (
              preferences && {
                admissions: preferences.claudeModAdmissions,
                modsDisabled: preferences.claudeModsDisabled,
              }
            );
          },
          ...(agentCustody !== 'daemon' && {
            ask: (
              request: DaemonTurnCapabilitiesRequest,
              signal: AbortSignal,
            ): Promise<WorkerAgentTurnCapabilities> =>
              helperHost
                ? helperHost.turnCapabilities(request, signal)
                : Promise.reject(
                    new Error('The app requests are not composed.'),
                  ),
          }),
          askAgentItems: (request, signal) =>
            helperHost?.agentItems(request, signal) ??
            Promise.resolve(undefined),
          buildCodex: createCodexTurnBuilder(),
          automationGrants: automationGrantsReader,
          mcp: {
            leases: createDaemonTurnMcpLeases({
              release: (leaseId) => helperHost?.releaseTurnMcpServers(leaseId),
            }),
            resolveCwd: daemonChatTurnCwd(
              daemonChatFileRoots(resolveScope, { canonicalDataRoot }),
            ),
            turnStarter: turnStarterReader,
            turnStartedBy: turnStartedByReader,
            askedByPerson,
            runsAutomation: createDaemonTurnAutomationReader(() =>
              agentHost?.repository?.(),
            ),
            runsSchedule: createDaemonScheduleTurnReader(() =>
              agentHost?.repository?.(),
            ),
          },
          turnAgents,
          hide: ({ workspaceId: projectId, worktreeId, chatId }) =>
            daemonSecretHiding(turnSecrets, { projectId, worktreeId, chatId }),
          agentPlugins: {
            collections: collectionStore,
            readDisabledPolicy: () => invocableInventory.readDisabledPolicy(),
          },
          workflowDefaults: async () => {
            const document = preferenceDocument;
            const read = await document?.readTyped();
            if (
              !read ||
              read.authority === 'unreadable' ||
              document?.preferences.repository.peekLoadError() !== null
            )
              throw new Error('Preferences cannot be read.');
            return read.preferences.pipelineEditorPluginSelections;
          },
        });
        ({ trialMcpServers } = turnCapabilities);
        const delegateLedgers = createDaemonChatLedgers(turnToolPorts, {
          clientInstanceId: 'core-daemon-canopy-tools',
          authorityId,
        });
        toolSignInsRef.servers = (
          turnRunId,
        ): readonly WorkerAgentTurnMcpServer[] =>
          turnCapabilities.mcpServers(turnRunId)?.servers ?? [];
        const childStage = new DaemonChildStage();
        const resolveTurnCwd = daemonChatTurnCwd(
          daemonChatFileRoots(resolveScope, { canonicalDataRoot }),
        );
        claudeSetupCheck = createClaudeSetupCheck({
          resolveCwd: resolveTurnCwd,
          environment: options.environment ?? process.env,
          readPreferences: readTurnPreferences,
          capabilities: turnCapabilities,
          agentSettings: agentSettings.gate,
          appChecksOwnPlugins: () =>
            featureFlags.evaluator.isEnabled(
              CLIENT_FEATURE_FLAGS.canopyDesktopClaudeModAdmission.key,
            ),
          onError: (error) => reportTurnSetup(error, 'Claude setup check'),
        });
        const savedChildMode = daemonStoredApprovalMode(() =>
          agentHost?.repository?.(),
        );
        const hosted = createMainHostedDelegation({
          toolsNamespace:
            options.toolsNamespace ?? options.brandId.replace(/-/g, '_'),
          repository: () => agentHost?.repository?.(),
          parents: () => delegationParents,
          authority: () => chatTurns.authority,
          signIn: async (
            { workspaceId: projectId, worktreeId, chatId },
            provider,
            named,
            messageId,
          ): Promise<MainHostedParentSignIn> => {
            const scope = { projectId, worktreeId };
            const model = isAgentModelId(named)
              ? await turnAgents
                  .ofTurn({ scope, chatId, messageId }, named)
                  .then((agent) => agent?.model)
                  .catch(() => undefined)
              : named;
            if (model === undefined)
              return { pays: false, defaultProfile: false, unread: true };
            if (
              providerAuthState.snapshot().providers[provider]
                .confirmedFingerprint === null
            )
              await providerAuth
                .readStatus(provider, undefined, { checkUserSupplied: false })
                .catch(() => undefined);
            return ownSignInPaysTurn(
              { ...childSignInFacts, gatewayModels },
              { scope, chatId },
              provider,
              model,
            );
          },
          models: () => delegatedChildren.wide.models(),
          modelHarness: (modelId) => daemonChildModel(modelId)?.harness,
        });
        hostedDelegation = hosted;
        if (hostedRuns) hosted.attach(hostedRuns);
        const storedChildMode = async (
          scope: WorkerAgentTurnScope,
        ): Promise<unknown> =>
          (await hosted.planning(scope)) ? 'ask' : savedChildMode(scope);
        const runningChildMode = (turnRunId: string): unknown =>
          agentWorker?.childApprovalMode(turnRunId) ??
          hosted.runningMode(turnRunId);
        const childModelBlocked = toIsModelBlocked(
          createTurnModelPolicyCheck(() => helperHost?.ownerPorts),
        );
        const childSignInFacts: Parameters<typeof delegatePayerNow>[0] = {
          gatewayModels,
          dataRoot: canonicalDataRoot,
          environment: () => options.environment,
          getRepository: () => agentHost?.repository?.(),
          preferences: async () => {
            const read = await preferenceDocument?.readTyped();
            return read && read.authority !== 'unreadable'
              ? read.preferences
              : undefined;
          },
          providerAuth: () => providerAuthState.snapshot(),
          ownClaudeKey,
        };
        const childSignIn = createDaemonChildSignIn({
          recorded: (provider) =>
            providerAuthState.snapshot().providers[provider]
              .confirmedFingerprint,
          record: (provider) =>
            providerAuth.readStatus(provider, undefined, {
              checkUserSupplied: false,
            }),
          probe: probeProviderAuth,
          customProfile: usesCustomProfile,
          pays: ({ workspaceId: projectId, worktreeId, chatId }, provider) =>
            ownSignInPays(
              childSignInFacts,
              { scope: { projectId, worktreeId }, chatId },
              provider,
            ),
        });
        const childSecretHiding = (
          { workspaceId: projectId, worktreeId, chatId }: WorkerAgentTurnScope,
          cwd: string,
        ): ReturnType<typeof daemonSecretHiding> =>
          daemonSecretHiding(
            turnSecrets,
            { projectId, worktreeId, chatId },
            cwd,
          );
        const saveLeftOutNotice = createClaudeLeftOutNoticeSaver(
          () => agentHost?.repository?.(),
          (error) =>
            DAEMON_PREFERENCE_LOG.warn(
              'A notice about left-out parts was not saved',
              { error: error instanceof Error ? error.name : 'unknown' },
            ),
        );
        const startedByPerson = createDaemonTurnPersonReader(() =>
          agentHost?.repository?.(),
        );
        codexSettingsPeople = {
          isAppOpen: (): boolean => helperHost?.ownerSubscribed() === true,
          startedByPerson: async (
            { projectId: workspaceId, worktreeId, chatId },
            messageId,
          ): Promise<boolean> => {
            const scope = { workspaceId, worktreeId, chatId };
            const [isPerson, starter] = await Promise.all([
              startedByPerson(scope, messageId),
              turnStarterReader(scope, messageId),
            ]);
            return isPerson && starter === 'ordinary';
          },
          tellInChat: (
            { projectId: workspaceId, worktreeId, chatId },
            notice,
          ): void =>
            void saveLeftOutNotice({ workspaceId, worktreeId, chatId }, notice),
        };
        const delegatedChildren = daemonDelegatedChildren({
          dataRoot: canonicalDataRoot,
          stage: childStage,
          providerAuth: providerAuthState,
          delegationParents: () => delegationParents,
          starter: projectTurnTools.delegateStarter,
          limit: projectTurnTools.delegateLimit,
          bots: (scope, messageId) =>
            projectTurnTools.followUpBots(scope, [messageId]),
          storedMode: storedChildMode,
          secretsKept: ({ workspaceId: projectId, worktreeId, chatId }) =>
            daemonSecretsKept(secretGuard, canonicalDataRoot, {
              projectId,
              worktreeId,
              chatId,
            }),
          hiding: childSecretHiding,
          runningMode: runningChildMode,
          signIn: childSignIn,
          session: createDaemonChildSessions((turnRunId) =>
            childSessionEnvironment(
              options.environment,
              turnRunId === undefined
                ? undefined
                : helperHost?.turnCredentials.forRun(turnRunId),
            ),
          ),
          grant: (turnRunId) =>
            helperHost?.turnCredentials.forRun(turnRunId) ??
            hosted.grant(turnRunId),
          payerUnread: (turnRunId) => hosted.payerUnread(turnRunId),
          capabilities: (turnRunId) => turnCapabilities.forDelegates(turnRunId),
          agents: createDelegateAgents({
            access: () => agentAccess.checks,
            model: daemonChildModel,
            names: async (kind, signal) => {
              const caller = {
                ...hostCaller,
                grants: [CATALOG_GRANTS.read, CATALOG_COLLECTION_STORE_GRANT],
              };
              const rows =
                kind === 'collection'
                  ? CatalogCollectionStoreIndexGetResultSchema.parse(
                      await runtime.dispatcher.query(
                        'core.catalog.collection.index.get',
                        { view: 'all' },
                        { caller, signal },
                      ),
                    ).index.collections
                  : CatalogMcpServerIndexListResultSchema.parse(
                      await runtime.dispatcher.query(
                        'core.catalog.mcpServer.index.list',
                        {},
                        { caller, signal },
                      ),
                    ).servers;
              return new Map(rows.map(({ id, name }) => [id, name]));
            },
            defaultModel: async ({ workspaceId }, signal) => {
              const answer = normalizeTurnDefault(
                null,
                (await helperHost?.modelDefault({
                  workspaceId,
                  storedProvider: null,
                  signal,
                })) ?? null,
              );
              return answer.ok ? answer.model : undefined;
            },
            allowed: (scope, agentId) =>
              organizationAllowsAgent(agentId, {
                receipts: () => readOrganizationReceipts(canonicalDataRoot),
                scope: async () => {
                  if (!organizationWorkspace)
                    throw new Error('Projects cannot be read here.');
                  const id = await chatLayerWorkspaceId(
                    canonicalDataRoot,
                    scope,
                  );
                  return (await organizationWorkspace(id)).scope;
                },
                accountId: async () => {
                  const account = await readLoggedInAccount(cloudAccount);
                  if (account.status !== 'ok')
                    throw new Error('The account cannot be read.');
                  return account.entry?.accountId ?? null;
                },
              }),
          }),
          ...(composedCanopyToolServer && {
            toolRoutes: createDelegateToolRoutes(
              composedCanopyToolServer,
              async ({ turnRunId, ...turn }, call) =>
                projectTurnTools.delegateLimit(
                  {
                    ...turn,
                    approvalMode: daemonChildApprovalMode(
                      await storedChildMode(turn.scope).catch(() => undefined),
                      runningChildMode(turnRunId),
                    ),
                  },
                  call,
                  'web_or_canopy',
                ),
            ),
          }),
          feeds: createDelegateFeeds({
            open: () => delegateLedgers,
            reportError: (error) =>
              logSubagentAdmissionError(error, 'delegate_feed'),
          }),
          nested: {
            toolsNamespace:
              options.toolsNamespace ?? options.brandId.replace(/-/g, '_'),
            broker: async (scope) => {
              const actor = await delegationBrokers.existingActor(scope);
              return actor === 'closing' ? undefined : actor?.broker;
            },
            reportError: (error) =>
              logSubagentAdmissionError(error, 'nested_delegation'),
          },
          payments: createDaemonChildPayments({
            claudeFolders,
            credentials: () => helperHost?.turnCredentials,
            hosted: (turnRunId) => hosted.grant(turnRunId),
            payerNow: (
              { workspaceId: projectId, worktreeId, chatId },
              provider,
              model,
            ) =>
              delegatePayerNow(
                childSignInFacts,
                { scope: { projectId, worktreeId }, chatId },
                provider,
                model,
              ),
            runtimeModel: (id) => daemonChildModel(id)?.runtimeModelId,
          }),
          modelBlocked: async (
            { workspaceId },
            model,
            executionContext,
            signal,
          ): Promise<boolean> => {
            const owner =
              executionContext === null
                ? undefined
                : parseWorkspaceContext(executionContext);
            if (owner === null) throw new Error('Unknown work context.');
            return childModelBlocked(model, owner, {
              workspaceId,
              signal,
            });
          },
          revisionKey: (scope) => chatTurns.authority.revisionKey(scope),
          manageWorkspace: async (...command): Promise<void> => {
            const turns = delegatedChildren.parents;
            await delegationWorkspaces.manage(
              {
                port: chatTurnApprovalPort,
                dataRoot: canonicalDataRoot,
                live: (id) => turns.live(id),
                stopping: (id) => turns.stopping(id),
                planning: (id) => turns.planning(id),
                storedMode: storedChildMode,
                runningMode: (id) => turns.runningMode(id),
                starter: (scope, messageId, turnRunId) =>
                  projectTurnTools.delegateStarter(
                    scope,
                    messageId,
                    delegationParents.harness(turnRunId),
                  ),
                revisionKey: (scope) => chatTurns.authority.revisionKey(scope),
                hiding: childSecretHiding,
              },
              ...command,
            );
          },
          approve: async (
            params,
            call,
            signal,
          ): Promise<DaemonParentCallDecision> => {
            const cwd =
              params.launch &&
              (await resolveTurnCwd(params.scope, params.launch.cwdRootId));
            if (!cwd) return { allowed: false };
            const { approveDaemonParentCall } =
              await import('./agent-delegated-parent-approvals');
            return approveDaemonParentCall(
              {
                port: chatTurnApprovalPort,
                dataRoot: canonicalDataRoot,
                cwd,
                storedMode: storedChildMode,
                runningMode: runningChildMode,
                starter: (scope, messageId) =>
                  projectTurnTools.delegateStarter(scope, messageId),
                hide: childSecretHiding(params.scope, cwd),
              },
              params,
              call,
              signal,
            );
          },
          stopTurn: (turnRunId) =>
            void agentWorker?.turns
              .control(
                { turnRunId, control: { kind: 'interrupt' } },
                new AbortController().signal,
              )
              .catch((error: unknown) =>
                logSubagentAdmissionError(error, 'parent_delegation'),
              ),
        });
        const subagentAdmissions = new DaemonSubagentAdmissions(
          {
            ...daemonSubagentPorts({
              dataRoot: canonicalDataRoot,
              repository: () => agentHost?.repository?.(),
              holdsRun: (id) => chatTurns.holdsRun(id) || hosted.holdsRun(id),
              liveRun: (scope) =>
                agentWorker?.sessions.live(scope)?.turnRunId ??
                hosted.liveRun(scope),
              nativeTurn: (id) => delegationParents.nativeTurn(id),
              userTurn: (id) => delegationParents.userTurn(id),
              isBound: (id, nativeTurnId) =>
                delegationParents.isBound(id, nativeTurnId),
              stopping: (id) => delegationParents.stopping(id),
              admittedRevision: (id) =>
                chatTurns.admittedRevision(id) ?? hosted.admittedRevision(id),
              approvals: chatTurns.authority,
              onError: logSubagentAdmissionError,
            }),
            decide: delegatedChildren.decide,
          },
          {
            ...chatTurns.references,
            hasRoot: (cwdRootId): boolean =>
              chatTurns.references.hasRoot(cwdRootId) ||
              hosted.hasRoot(cwdRootId),
          },
        );
        const parentDelegationProbe = createDaemonToolDenyProbe({
          dataRoot: canonicalDataRoot,
          canopyJson: desktopSharedCanopyJsonSource,
          platform: platform.os,
        });
        chatTurns.authority.parentDelegation =
          createDaemonParentDelegationPolicy({
            dataRoot: canonicalDataRoot,
            probe: parentDelegationProbe,
            wide: agentCustody === 'daemon' ? ['codex'] : ['claude', 'codex'],
          });
        const delegationParents = createDaemonDelegationParents({
          brokers: delegationBrokers,
          roots: () => agentHost?.delegationRoots,
          toolsNamespace:
            options.toolsNamespace ?? options.brandId.replace(/-/g, '_'),
          resolveCwd: resolveTurnCwd,
          probe: parentDelegationProbe,
          sessionRules: daemonChatSessionRules(() => agentHost?.repository?.()),
          admitted: daemonParentDelegationAdmitted(chatTurns.references),
          wide: delegatedChildren.wide,
          reportError: (error) =>
            logSubagentAdmissionError(error, 'parent_delegation'),
        });
        chatDelegationTurn = delegationParents.chatTurn;
        turnWithoutDelegates = ({
          projectId: workspaceId,
          worktreeId,
          chatId,
        }): boolean => {
          const running = agentWorker?.sessions.live({
            workspaceId,
            worktreeId,
            chatId,
          });
          return (
            running !== undefined && !delegationParents.live(running.turnRunId)
          );
        };
        suspendDelegation = delegationParents.suspend;
        holdRunChildren = delegationParents.holdRun;
        holdMessageChildren = delegationParents.holdMessage;
        delegationRevocation = createDaemonDelegationRevocation({
          brokers: delegationBrokers,
          dataRoot: canonicalDataRoot,
          providerAuth: providerAuthState,
          harnesses: ['claude', 'codex'],
          onError: (error) =>
            logSubagentAdmissionError(error, 'delegation_revocation'),
        });
        delegationRevocation.start();
        const startedRevocation = delegationRevocation;
        undo.push(() => Promise.resolve(startedRevocation.stop()));
        const reloads = createDaemonTurnToolReloads({
          repository: () => agentHost?.repository?.(),
          capabilities: () => turnCapabilities,
          framesSaved: (limit) => chatTurns.framesSaved(limit),
          botGoesOn: (scope, messageId) =>
            botAdmission.goesOn(scope, messageId),
          botLoadsTools: (scope, messageId) =>
            botAdmission.loadsTools(scope, messageId),
          ...(agentCustody === 'desktop' && {
            serverRefusals: createDaemonMcpServerRefusals({
              dispatcher: () => runtime.dispatcher,
              host: {
                clientInstanceId: 'core-daemon-tool-reload',
                authorityId,
              },
            }),
          }),
        });
        turnToolReloads = reloads;
        const turnBotToolCheck: DaemonBotToolCheck = async (
          params,
          signal,
          turn,
        ) => {
          if (!checkBotTool) throw new Error('Bot gate unavailable.');
          return checkBotTool(params, signal, turn);
        };
        if (operationService && agentCustody === 'desktop')
          attachDaemonChatToolReloads(worktreeReloads, {
            operations: operationService,
            authorityId,
            dispatcher: () => runtime.dispatcher,
            repository: () => agentHost?.repository?.(),
            capabilities: turnCapabilities,
            onError: (error, context): void =>
              DAEMON_PREFERENCE_LOG.warn('Loading more tools', {
                context,
                error: error instanceof Error ? error.name : typeof error,
              }),
          });
        const turnPreparation = turnShell
          ? withTurnShell(turnCapabilities, turnShell)
          : turnCapabilities;
        const hideInNotice = ({
          workspaceId: projectId,
          worktreeId,
          chatId,
        }: WorkerAgentTurnScope): ReturnType<typeof daemonSecretHiding> =>
          daemonSecretHiding(turnSecrets, { projectId, worktreeId, chatId });
        const tellPicks = createTurnPickNotices(turnCapabilities, {
          hide: hideInNotice,
          save: saveLeftOutNotice,
        });
        const logLeftOut = createLeftOutLog({
          unready: (turnRunId) => turnCapabilities.unready(turnRunId),
          skipped: (turnRunId) => turnCapabilities.skipped(turnRunId),
          hide: hideInNotice,
          log: DAEMON_PREFERENCE_LOG,
        });
        const worker = createDaemonAgentWorker({
          onAccepted: (turn) => {
            tellPicks(turn);
            logLeftOut(turn);
          },
          capabilities: {
            prepare: async (params, signal, picks) => {
              await turnEnvironments.prepare(params, signal);
              await turnPreparation.prepare(params, signal, picks);
            },
            forget: (turnRunId) => {
              turnEnvironments.forget(turnRunId);
              turnPreparation.forget(turnRunId);
            },
          },
          sessionEvents: agentSessionEvents,
          ...(wakeLock && { wakeLock }),
          os: platform.os,
          environment: () => options.environment,
          hosts: createDaemonAgentHostPort({
            os: platform.os,
            services: processes,
            codexHistory: createDaemonCodexThreadHistory({
              dataRoot: canonicalDataRoot,
              getRepository: () => agentHost?.repository?.(),
            }),
            codex: {
              approvals: chatTurnApprovalPort,
              turnStarter: turnStarterReader,
              checkProjectTool: projectTurnTools.check,
              onToolCheckError: (error): void =>
                DAEMON_PREFERENCE_LOG.warn('Codex tool limits', {
                  error: error instanceof Error ? error.name : typeof error,
                }),
              leftWork: createDaemonCodexLeftWorkReader(() =>
                agentHost?.repository?.(),
              ),
              botTurn: botTurnReader,
              botGoesOn: (scope, messageId) =>
                botAdmission.goesOn(scope, messageId),
              onBotModeSaved: createDaemonBotModeNotices({
                bots: bundledBotsBundle.core,
                preferences: () => preferenceDocument?.commitEvents.journal,
              }),
              storedMode: storedApprovalModes,
              childFrames: (turn, payload) =>
                chatTurns.childFrame(turn, payload),
              childWatch: createDaemonCodexChildWatch({
                home: () => resolveCodexHomeFromEnvironment(),
                providerAuth: () => providerAuthState.snapshot(),
                readPreferences: readTurnPreferences,
                botGoesOn: (scope, messageId) =>
                  botAdmission.goesOn(scope, messageId),
              }),
              onChildrenEnded: noticeDaemonCodexChildren,
              proposePlan: createDaemonCodexPlanProposals({
                getRepository: () => agentHost?.repository?.(),
                planList: {
                  dispatcher: () => runtime.dispatcher,
                  caller: hostCaller,
                  instruction: async (scope, planId) =>
                    (
                      await planFileSync.service.preparePlanFileSystemInstruction(
                        { ...scope, planId, flush: false, skipEdited: true },
                      )
                    ).instruction ?? null,
                },
              }),
              ...(turnSecrets && { secrets: turnSecrets }),
              ...(claudeTools && {
                tools: createDaemonCodexTurnToolRoutes(
                  claudeTools,
                  turnSecrets,
                  {
                    turnStarter: turnStarterReader,
                    checkProjectTool: projectTurnTools.check,
                    heldToItsBots: projectTurnTools.heldToItsBots,
                  },
                ),
              }),
              lease: (turnRunId): DaemonCodexTurnLease | undefined => {
                const grant = helperHost?.turnCredentials.forRun(turnRunId);
                return grant?.leaseId === undefined || !grant.codexConfig
                  ? undefined
                  : {
                      leaseId: grant.leaseId,
                      codexConfig: grant.codexConfig,
                      ...(grant.codexProxyWindow && {
                        codexProxyWindow: grant.codexProxyWindow,
                      }),
                    };
              },
              holdLease: (turnRunId): DaemonTurnLeaseHold | undefined =>
                ollamaTurns.holdLease(turnRunId) ??
                helperHost?.turnCredentials.holdLease?.(turnRunId),
              localTurn: (turnRunId) => ollamaTurns.invocation(turnRunId),
              capabilityRoots: (turnRunId) =>
                turnCapabilities.codexRoots(turnRunId),
              mcpServers: (turnRunId) => turnCapabilities.mcpServers(turnRunId),
              leftOut: (turnRunId) =>
                turnCapabilities.leavesOutServers(turnRunId)
                  ? SCHEDULE_RAN_WITHOUT_SERVERS
                  : undefined,
              hostTools: createCodexAppChatTools(
                appChatTools,
                storedApprovalModes,
              ),
              projectEnvironment: async (params, signal) => {
                const environment = await turnEnvironment(params, signal);
                const grant = helperHost?.turnCredentials.forRun(
                  params.turnRunId,
                );
                return codexProjectEnvironment(
                  environment,
                  grant?.accountPinned,
                  grant?.hiddenVariables,
                );
              },
            },
            continuations: reloads,
            providers: {
              directCursorTurn: createDaemonTurnPersonReader(() =>
                agentHost?.repository?.(),
              ),
              cursorFeedback: (feedback, signal) =>
                helperHost?.cursorFeedback(feedback, signal) ??
                Promise.resolve(undefined),
              cursorFolders: (turnRunId) => turnCapabilities.cursor(turnRunId),
              cursorMcpServers: (turnRunId) =>
                turnCapabilities.mcpServers(turnRunId),
              gatewayRequired,
              turnEnvironment,
              approvals: chatTurnApprovalPort,
              turnStarter: turnStarterReader,
              checkProjectTool: projectTurnTools.check,
              ...(claudeTools && { routes: claudeTools.turns }),
              storedMode: storedApprovalModes,
              readPreferences: readTurnPreferences,
              getRepository: () => agentHost?.repository?.(),
              hasSettingsVariables: createDaemonSettingsVariables({
                dataRoot: canonicalDataRoot,
                secureDataRoot: options.secureDataRoot,
                injector: () => homeUserEnvInjector,
              }),
              unfilteredEnvironment: () => options.environment,
              ...(turnSecrets && { secrets: turnSecrets }),
              cursorBots: {
                toolsNamespace:
                  options.toolsNamespace ?? options.brandId.replace(/-/g, '_'),
                botTurn: botTurnReader,
                checkTool: turnBotToolCheck,
                sources: (turnRunId): OpenCodeTurnSources | undefined =>
                  turnCapabilities.cursor(turnRunId),
                turnEnvironment,
                homeEnvironment: () => options.environment,
              },
              antigravity: {
                chats: createDaemonAntigravityChats({
                  dataRoot: canonicalDataRoot,
                  getRepository: () => agentHost?.repository?.(),
                  roots: daemonChatFileRoots(resolveScope, {
                    canonicalDataRoot,
                  }),
                }),
                folders: (turnRunId) => turnCapabilities.antigravity(turnRunId),
                mcpServers: (turnRunId) =>
                  turnCapabilities.mcpServers(turnRunId),
                onError: logSubagentAdmissionError,
                gatewayRequired,
                proposePlan: createDaemonCodexPlanProposals({
                  getRepository: () => agentHost?.repository?.(),
                }),
              },
              ...(claudeTools &&
                copilotTurnSource && {
                  copilot: {
                    source: copilotTurnSource,
                    homeEnvironment: options.environment,
                    turnEnvironment,
                    routes: claudeTools.turns,
                    toolKeys: claudeTools.turnToolKeys,
                    capabilities: (
                      turnRunId,
                    ): OpenCodeTurnSources | undefined =>
                      turnCapabilities.copilot(turnRunId),
                    checkBotTool: turnBotToolCheck,
                    checkProjectTool: projectTurnTools.check,
                    mcpServers: (turnRunId): DaemonTurnMcp | undefined =>
                      turnCapabilities.mcpServers(turnRunId),
                    bots: {
                      toolsNamespace:
                        options.toolsNamespace ??
                        options.brandId.replace(/-/g, '_'),
                      botTurn: botTurnReader,
                    },
                    storedMode: storedApprovalModes,
                    readPreferences: readTurnPreferences,
                    getRepository: (): ChatStateV2Repository | undefined =>
                      agentHost?.repository?.(),
                  },
                }),
              ...(claudeTools &&
                opencode && {
                  opencode: {
                    homeEnvironment: options.environment,
                    connection: {
                      runs: opencode.runs,
                      arch: process.arch,
                      environment: options.environment,
                      egressPolicy: createDaemonEgressPolicy(),
                      turnEnvironment,
                      inferenceLease: (
                        turnRunId,
                      ): WorkerAgentOpenCodeRouteLease | undefined =>
                        helperHost?.turnCredentials.forRun(turnRunId)?.openCode,
                    },
                    routes: claudeTools.turns,
                    toolKeys: claudeTools.turnToolKeys,
                    capabilities: (
                      turnRunId,
                    ): OpenCodeTurnSources | undefined =>
                      turnCapabilities.opencode(turnRunId),
                    checkBotTool: turnBotToolCheck,
                    mcpServers: (turnRunId): DaemonTurnMcp | undefined =>
                      turnCapabilities.mcpServers(turnRunId),
                    bots: {
                      toolsNamespace:
                        options.toolsNamespace ??
                        options.brandId.replace(/-/g, '_'),
                      botTurn: botTurnReader,
                    },
                    storedMode: storedApprovalModes,
                    readPreferences: readTurnPreferences,
                    getRepository: (): ChatStateV2Repository | undefined =>
                      agentHost?.repository?.(),
                    fileRoots: daemonChatFileRoots(resolveScope, {
                      canonicalDataRoot,
                    }),
                    dispatcher: (): CanopyDispatcher => runtime.dispatcher,
                    caller: hostCaller,
                    planInstruction: async (
                      scope,
                      planId,
                    ): Promise<{ id: string; text: string } | null> =>
                      (
                        await planFileSync.service.preparePlanFileSystemInstruction(
                          { ...scope, planId },
                        )
                      ).instruction ?? null,
                    onError: (error, context): void =>
                      DAEMON_PREFERENCE_LOG.warn('OpenCode turn', {
                        context,
                        error:
                          error instanceof Error ? error.name : typeof error,
                      }),
                  },
                }),
            },
            cwd: canonicalDataRoot,
            secureDataRoot: options.secureDataRoot,
            agentCustody,
            resolveCwd: resolveTurnCwd,
            noteConfinedWrites: agentSettings.noteWrites,
            codexSettings: agentSettings.codex,
            ...(!options.agentWorker.references && {
              children: {
                agentSettings: agentSettings.gate,
                tellInChat: ({ parent, delegationId }, text): void =>
                  void saveLeftOutNotice(
                    {
                      workspaceId: parent.projectId,
                      worktreeId: parent.worktreeId,
                      chatId: parent.chatId,
                    },
                    { id: `${delegationId}:agent-settings`, text },
                  ),
                stage: childStage,
                toolsNamespace:
                  options.toolsNamespace ?? options.brandId.replace(/-/g, '_'),
                approvals: chatTurnApprovalPort,
                parents: delegatedChildren.parents,
                transcriptPort: (scope): DelegationTranscriptPort | undefined =>
                  agentHost?.delegationTranscriptPort?.(scope),
                gitExecutable: (): Promise<string> =>
                  selectDelegationGitExecutable?.(
                    new AbortController().signal,
                  ) ??
                  Promise.reject(
                    new Error('No validated Git executable is composed.'),
                  ),
                setupHint: createDaemonDelegatedSetupHint({
                  dataRoot: canonicalDataRoot,
                  canopyJson: desktopSharedCanopyJsonSource,
                }),
                ...(nativePath !== undefined && {
                  ownedChildAddon: nativePath,
                }),
                reportError: (error: unknown): void =>
                  logSubagentAdmissionError(error, 'delegated_child'),
              },
            }),
            ...(claudeTools && {
              ...(operationService &&
                agentCustody === 'desktop' && { toolReloads: worktreeReloads }),
              claudePlugins: createDaemonClaudePlugins({
                dataRoot: canonicalDataRoot,
                repository: () => agentHost?.repository?.(),
                store: () => bundledChatPlugins.store,
                ...(agentCustody !== 'daemon' && { turns: turnCapabilities }),
                ...vouchedWithoutApp,
                readDisabledPolicy: () =>
                  invocableInventory.readDisabledPolicy(),
                approvalDefault: (scope) =>
                  readDaemonApprovalDefault(
                    runtime.dispatcher,
                    hostCaller,
                    scope,
                  ),
              }),
              claude: {
                proposePlan: createDaemonClaudePlanProposals({
                  getRepository: () => agentHost?.repository?.(),
                  dispatcher: () => runtime.dispatcher,
                  caller: hostCaller,
                  instruction: async (scope, planId) =>
                    (
                      await planFileSync.service.preparePlanFileSystemInstruction(
                        { ...scope, planId, flush: false, skipEdited: true },
                      )
                    ).instruction ?? null,
                }),
                routes: claudeTools.turns,
                agentCustody,
                ...(agentStandIn && {
                  serviceLogin: (turnRunId: string): string | undefined =>
                    helperHost?.serviceLogin(turnRunId),
                }),
                ...(turnSecrets && {
                  secrets: turnSecrets,
                }),
                checkOwnBotTool: async (
                  ...call
                ): ReturnType<BotAppToolGate['check']> => {
                  if (!botOwnToolGate) throw new Error('Bot gate unavailable.');
                  return botOwnToolGate.check(...call);
                },
                checkBotTool: turnBotToolCheck,
                checkProjectTool: projectTurnTools.check,
                heldToItsBots: projectTurnTools.heldToItsBots,
                ...(nativePath !== undefined && {
                  ownedChildAddon: nativePath,
                }),
                publishClaudeModSurfacePush: (update): void =>
                  helperHost?.publishClaudeModSurfacePush(update),
                toolsNamespace:
                  options.toolsNamespace ?? options.brandId.replace(/-/g, '_'),
                routeEnv: (
                  turnRunId,
                ): Readonly<Record<string, string>> | undefined =>
                  helperHost?.turnCredentials.forRun(turnRunId)?.env,
                claudeFolder: (turnRunId): DaemonClaudeFolder | undefined =>
                  helperHost?.turnCredentials.forRun(turnRunId)?.claudeFolder,
                routeLease: (
                  turnRunId,
                ):
                  | { readonly leaseId: string; readonly sdkModel?: string }
                  | undefined => {
                  const grant = helperHost?.turnCredentials.forRun(turnRunId);
                  return grant?.leaseId === undefined
                    ? undefined
                    : {
                        leaseId: grant.leaseId,
                        ...(grant.sdkModel !== undefined && {
                          sdkModel: grant.sdkModel,
                        }),
                      };
                },
                holdLease: (turnRunId): DaemonTurnLeaseHold | undefined =>
                  ollamaTurns.holdLease(turnRunId) ??
                  helperHost?.turnCredentials.holdLease?.(turnRunId),
                ollamaTurn: (turnRunId): OllamaTurnInvocation | undefined =>
                  ollamaTurns.invocation(turnRunId),
                nativeModel: isNativeClaudeModel,
                turnStarter: turnStarterReader,
                botTurn: botTurnReader,
                startedByPerson: createDaemonTurnPersonReader(() =>
                  agentHost?.repository?.(),
                ),
                turnStartedBy: turnStartedByReader,
                saveLeftOutNotice,
                agentSettings: agentSettings.gate,
                followUpMayReturn: createDaemonFollowUpReturnReader(() =>
                  agentHost?.repository?.(),
                ),
                approvals: chatTurnApprovalPort,
                readPreferences: readTurnPreferences,
                turnEnvironment,
                storedMode: storedApprovalModes,
                records: {
                  audit: chatTurnAudit.audit,
                },
                readInventory: async (): Promise<{
                  readonly entries: CatalogInvocableInventoryLoadResult['entries'];
                } | null> => {
                  const inventory =
                    CatalogInvocableInventoryLoadResultSchema.parse(
                      await runtime.dispatcher.query(
                        'core.catalog.invocableInventory.load',
                        {
                          providerType: null,
                          allowBackgroundRebuild: false,
                          includeDisabled: true,
                        },
                        {
                          caller: {
                            ...hostCaller,
                            grants: [CORE_CATALOG_INVOCABLE_INVENTORY_GRANT],
                          },
                        },
                      ),
                    );
                  return inventory.builtAt === undefined ? null : inventory;
                },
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
          references:
            options.agentWorker.references ?? subagentAdmissions.references,
          claudeFacts: createDaemonHostedClaudeFacts({
            dataRoot: canonicalDataRoot,
            environment: () => options.environment,
            getRepository: () => agentHost?.repository?.(),
            preferences: () => preferenceDocument?.hostStore.read(),
            providerAuth: () => providerAuthState.snapshot(),
            nativeModel: isNativeClaudeModel,
            credentials: () => helperHost?.turnCredentials,
            gatewayModels,
            ownClaudeKey,
            signInTokenInSettings,
            ...chatTurnSecretFacts,
          }),
          ...(claudeTools && { claudeHarness: true }),
          delegationParents,
          ...(options.agentWorker.idleTimeoutMs !== undefined && {
            idleTimeoutMs: options.agentWorker.idleTimeoutMs,
          }),
          shutdown: () => processes.shutdown(),
        });
        agentWorker = worker;
        const subagents =
          options.agentWorker.references && agentCustody === 'desktop'
            ? worker.subagents
            : subagentAdmissions.worker(worker.subagents, agentCustody);
        if (!options.agentWorker.references)
          delegationBrokers.attachChildRuns(
            createDaemonDelegationChildRuns({
              agentCustody,
              dataRoot: canonicalDataRoot,
              subagents,
              repository: () => agentHost?.repository?.(),
              holdsRun: (id) => chatTurns.holdsRun(id) || hosted.holdsRun(id),
              nativeTurn: (id) => delegationParents.nativeTurn(id),
              userTurn: (id) => delegationParents.userTurn(id),
              providerAuth: providerAuthState,
              children: delegatedChildren.children,
              onError: logSubagentAdmissionError,
            }),
          );
        agentWorkerRuns = { turns: worker.turns, subagents };
        readCodexAccountModels = worker.codexAccountModels;
        agentHelpers = worker.helpers;
        agentTurns = createDaemonAgentTurnModule({
          turns: options.agentWorker.references
            ? worker.turns
            : createDesktopAgentTurns(
                worker,
                () => desktopAttempts,
                (scope) => chatTurns.authority.revision(scope),
                async ({ workspaceId: projectId, worktreeId, chatId }) => {
                  const repository = desktopRepository?.();
                  if (!repository) return null;
                  const tab = (
                    await repository.getState(
                      { projectId, worktreeId },
                      { chatIds: [chatId] },
                    )
                  ).tabsFile.tabs.find(({ id }) => id === chatId);
                  return tab && tab.kind !== 'file'
                    ? (tab.approvalMode ?? null)
                    : null;
                },
                (run, messageId, result) => {
                  for (const listener of retrySignalListeners)
                    listener.stopForwarded(run, messageId, result);
                },
              ),
          subagents,
          epoch: `agent:${randomUUID()}`,
        });
        signInAttempts = createDaemonSignInAttempts({ os: platform.os });
      }
      signInAttempts ??= createDaemonSignInAttempts({ os: platform.os });
      const onAgentHost = helperHost !== undefined;
      helperHost = composeDaemonHelperRequests({
        ...(options.brokeredHelpers && {
          brokered: { ...options.brokeredHelpers, dataRoot: canonicalDataRoot },
        }),
        helperHost,
        agentCustody,
        ...(agentSelfCustody && { selfCustody: agentSelfCustody }),
        ...(agentStandIn && { standIn: agentStandIn }),
        operations: operationService,
        systemOwnerId: authorityId,
        os: platform.os,
        environment: () => options.environment,
        dataRoot: canonicalDataRoot,
        secureDataRoot: options.secureDataRoot,
        executionServices,
        pidFiles: agentProcessPids.files,
        ownership: options.agentHost?.ownership ?? STORAGE_OWNERSHIP,
        connectorRead: {
          os: platform.os,
          cloudAccount: () => cloudAccount?.authority,
          readPreferences: async () => {
            if (!preferenceDocument) return undefined;
            const { preferences, authority } =
              await preferenceDocument.readTyped();
            if (authority === 'unreadable') return undefined;
            return preferences;
          },
          providerAuth: () => providerAuthState.snapshot(),
          environment: () => options.environment,
          dataRoot: canonicalDataRoot,
          secureDataRoot: options.secureDataRoot,
          deviceGatewayOnlyMode,
          resolveWorkspaceOwner: async (workspaceId) => {
            const resolved = await resolveWorkspaceOwnerBindingFromDataRoot(
              canonicalDataRoot,
              { projectId: workspaceId, worktreeId: '' },
            );
            if (resolved.kind === 'personal') return { kind: 'personal' };
            if (resolved.kind === 'organization') {
              return {
                kind: 'organization',
                organizationId: resolved.binding.organizationId,
              };
            }
            return undefined;
          },
        },
      });
      if (agentCustody === 'daemon') {
        if (helperHost?.agentCustody !== 'daemon')
          throw new Error('Daemon agent custody was not composed.');
        options.agentCustodyTesting?.composed?.({
          turnCredentials: helperHost.turnCredentials,
          agentWorker: onAgentHost,
        });
      }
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
            } catch {}
            return 5;
          },
        };
        const claudeWorkerTranscriptFs =
          options.claudeWorkerRunner?.transcriptFs ??
          loadClaudeWorkerTranscriptFs(platform.os, folderCommitAddonPath);
        const runModelPolicy = runSelfCustody?.handlers['helper.policy.check'];
        claudeWorkerRunner = createDaemonClaudeWorkerRunner({
          agentCustody: runCustody,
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
          networkEnvironment:
            runCustody === 'daemon'
              ? (): Promise<NodeJS.ProcessEnv> =>
                  Promise.resolve(options.environment ?? {})
              : createHelperNetworkEnvironment(helperHost.turnShellVariables),
          resolveScope,
          toolServer: canopyToolServer,
          stopToolServerOnClose: !eagerCanopyToolServer,
          approvals:
            runCustody === 'daemon'
              ? createStepApprovals()
              : helperHost.claudeWorkerApprovals,
          ownerPolicy: runModelPolicy
            ? createHelperPolicyPreflight(runModelPolicy)
            : helperHost.ownerPorts.policy,
          ...(runSelfCustody && { selfCustody: runSelfCustody }),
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
          ...(options.claudeWorkerRunner?.workspaceTrust && {
            workspaceTrust: options.claudeWorkerRunner.workspaceTrust,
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
          ...(claudeWorkerTranscriptFs !== undefined && {
            transcriptFs: claudeWorkerTranscriptFs,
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
      const externalProjectDiscovery = workspaceReads?.options.checkout
        ? createDaemonExternalProjectDiscoveryModule({
            dataRoot: canonicalDataRoot,
            secureDataRoot: options.secureDataRoot,
            brandId: options.brandId,
            environment: options.environment,
            productName: options.brandDisplayName ?? options.brandId,
            platform: os,
            git: inputs.git,
            gitTimeoutMs: GIT_PROBE_TIMEOUT_MS,
            normalizer: desktopSharedWorkspaceConfigNormalizer,
            checkout: workspaceReads.options.checkout,
            ledger: externalProjectLedgerStore,
          })
        : undefined;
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
      const bundledBotsWork = createDaemonBotsWork({
        dataRoot: canonicalDataRoot,
        rolloutEnabled: isBotWorkRolledOut,
        botsBundle: bundledBotsBundle,
        brand: bundledBotsBrand,
        ...(owner && { owner }),
      });
      const bundledBotsDecisions = createDaemonBotsDecisionsModule({
        dataRoot: canonicalDataRoot,
        os,
        botsBundle: bundledBotsBundle,
        workStore: bundledBotsWork.store,
        brand: bundledBotsBrand,
        rolloutEnabled: () =>
          options.botsTesting?.decisionsRolloutEnabled?.() ??
          featureFlags.evaluator.isEnabled(
            CLIENT_FEATURE_FLAGS.canopyDesktopBotDecisions.key,
          ),
        ...(options.botsTesting?.decisionsDeliveryRetryMs !== undefined && {
          deliveryRetryBaseMs: options.botsTesting.decisionsDeliveryRetryMs,
        }),
        ...(telemetrySyncHandle && {
          phoneAlerts: {
            telemetrySync: telemetrySyncHandle,
            isEnabled: (): boolean =>
              featureFlags.evaluator.isEnabled(
                CLIENT_FEATURE_FLAGS.canopyDesktopPhoneDecisions.key,
              ),
          },
        }),
        ...(owner && { owner }),
      });
      const bundledBotsSignIns = createDaemonBotsSignIns({
        dataRoot: canonicalDataRoot,
        botsBundle: bundledBotsBundle,
      });
      const daemonBranchRenameGit: W5BranchRenameGitHost | undefined =
        w5?.events
          ? {
              rename: async (scope, name, context, expectedBranch) => {
                if (!runtime)
                  throw new Error('Daemon runtime is not initialized.');
                const { traceparent, tracestate } = context.metadata;
                await runtime.dispatcher.instruction(
                  'worker.git.branch.rename',
                  {
                    scope,
                    name,
                    ...(expectedBranch !== undefined && {
                      expected: { branch: expectedBranch },
                    }),
                  },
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
      if (w5?.events && daemonBranchRenameGit) {
        const w5BranchRenameBinding = createW5DaemonMetadataBinding({
          host: w5.events.port(),
          getReceiptStore: w5.getReceiptStore,
          pathFlavor: os === 'win32' ? 'win32' : 'posix',
        });
        const branchRenameOptions = {
          guard: instructionGuard,
          branchRenameGit: daemonBranchRenameGit,
        };
        guardedWorktreeBranchRenamer = async (request): Promise<void> => {
          await runGuardedW5BranchRename(
            branchRenameOptions,
            w5BranchRenameBinding,
            {
              workspaceId: request.workspaceId,
              worktreeId: request.worktreeId,
              ...(request.repoId !== undefined && { repoId: request.repoId }),
              branchName: request.branchName,
              _meta: {
                idempotencyKey: `branch-naming:${randomUUID()}`,
              },
            },
            request.context,
            request.expectedBranch,
          );
        };
      }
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
      let sweepCopies: (() => Promise<void>) | undefined;
      const compatGc = createDaemonCodexCompatGc({
        sweep: () => sweepCopies?.() ?? Promise.resolve(),
        dataRoot: canonicalDataRoot,
        lock: marketplaceLock,
      });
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
        homeCodexLauncher = marketplaceLauncher;
        pluginMutation.attachCodex(
          createDaemonCodexPluginInstallHost({
            queue: pluginMutation,
            launcher: marketplaceLauncher,
            dataRoot: canonicalDataRoot,
            os,
            environment: options.environment,
          }),
        );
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
        mcpOAuthLate.plugins = {
          scanManagedMarketplace: marketplaces.scanManagedMarketplace,
          get installExternalPlugin():
            | CoreCatalogPluginWriteHost['installExternalPlugin']
            | undefined {
            return pluginWriteHost.installExternalPlugin;
          },
        };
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
        const git =
          marketplaceLauncher.git ??
          ((): Promise<never> =>
            Promise.reject(new Error('Git cannot run here.')));
        const preferences = preferenceDocument?.hostStore;
        if (preferences) {
          const {
            findPlugin,
            installPlugin,
            canInstallBuiltInPlugin: checkBuiltInInstall,
            ...installs
          } = createDaemonPluginInstallHost({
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
            pendingUninstalls: async () =>
              (
                (await preferences.read()).pendingInstalledItemUninstalls ?? []
              ).flatMap(({ target }) =>
                target.kind === 'plugin' ? [{ target }] : [],
              ),
            refresh: () => marketplaces.refreshMarketplaces({}),
            afterInstall: () => compatGc.afterWrite('catalog'),
            ...(options.pluginWrites?.dnsLookup && {
              dnsLookup: options.pluginWrites.dnsLookup,
            }),
          });
          canInstallBuiltInPlugin = checkBuiltInInstall;
          Object.assign(pluginWriteHost, installs);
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
          const externalInstall = pluginWriteHost.installExternalPlugin;
          if (w5?.events && skillWrites && externalInstall) {
            const skills = skillWrites.collectionPort;
            pluginWriteHost.applyRecommendedPlugins =
              createRecommendedPluginsApply({
                dataRoot: canonicalDataRoot,
                reads: {
                  platform: platform.os,
                  canopyJson: desktopSharedCanopyJsonSource,
                  brandDisplayName,
                  bundledSkillsDir:
                    options.bundledSkillsDir ??
                    resolveDaemonBundledSkillsDir({ brandId: options.brandId }),
                },
                plugins: {
                  ...installs,
                  installExternalPlugin: externalInstall,
                  addMarketplace: pluginWriteHost.addMarketplace,
                  refreshMarketplaces: pluginWriteHost.refreshMarketplaces,
                },
                installSkills: (source, names) =>
                  skills.installSkills(source, names),
                ...(options.pluginWrites?.dnsLookup && {
                  dnsLookup: options.pluginWrites.dnsLookup,
                }),
                workspace: createW5RecommendedPluginsPort({
                  host: w5.events.port(),
                  getReceiptStore: w5.getReceiptStore,
                  pathFlavor: platform.os === 'win32' ? 'win32' : 'posix',
                  normalizePluginSelections:
                    desktopSharedPluginSelectionsNormalizer,
                  ...(accountMcpRefs && { accountMcpRefs }),
                  guard: instructionGuard,
                }),
              });
          }
          Object.assign(catalogInstallHost, {
            findPlugin,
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
      turnMemoryReplicas = memorySync.replicas;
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
      const worktreeRemoval = createWorktreeRemovalCoordinator({
        platform: os,
        env: options.environment,
        envPrefixes: brandEnvPrefixesFor(options.brandId),
      });
      const cloneRegistry =
        options.cloneJobRegistry ?? new DaemonCloneJobRegistry();
      const recordedGitHosts = createRecordedWorkerGitHosts({
        worktreeRemoval,
        dataRoot: canonicalDataRoot,
        authorityId,
        recordsTargetId: CANOPY_IN_PROCESS_WORKER_TARGET_ID,
        os,
        arch: process.arch,
        git: inputs.git,
        writes: inputs.writes,
        files: daemonGitRecordFiles({ os, addonPath: folderCommitAddonPath }),
        remoteDefaultEffect: createRecordedDefaultBranchEffect({
          admitRepair: (scope, context) =>
            serializedGuard('worker.git.branch.list', { scope }, context),
          dataRoot: canonicalDataRoot,
          git: inputs.git,
          writes: inputs.writes,
        }),
        ...(activityWindowsFs && { windowsFs: activityWindowsFs }),
        repoShadowManager: createRepoShadowManager,
      });
      const gitHosts = withGitHomeCheckouts(recordedGitHosts, {
        dataRoot: canonicalDataRoot,
        resolveScope,
        coworkManagedDirName: options.coworkManagedDirName,
      });
      repoShadowHosts = gitHosts;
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
      const worktreeRepoMembership:
        | W5HostedWorktreeRepoMembershipReach
        | undefined = w5?.events
        ? createDaemonWorktreeRepoMembershipReach({
            platform: os,
            environment: options.environment,
            envPrefixes: brandEnvPrefixesFor(options.brandId),
            worktreeRemoval,
            git: inputs.git,
            writes: inputs.writes,
            serializedGuard,
            lookupWorktreeRoot,
            resolveReferenceRepoPath: daemonReferenceRepoPath(inputs.git),
            preferences: () => preferenceDocument,
            instruction: (operation, params, context) => {
              if (!runtime)
                throw new Error('Daemon runtime is not initialized.');
              return runtime.dispatcher.instruction(operation, params, context);
            },
          })
        : undefined;
      const sourceRepoInit: W5HostedSourceRepoInitReach | undefined = w5?.events
        ? createDaemonSourceRepoInitReach({
            dataRoot: canonicalDataRoot,
            platform: os,
            brandId: options.brandId,
            ...(options.brandDisplayName !== undefined
              ? { brandDisplayName: options.brandDisplayName }
              : {}),
            environment: options.environment,
            pipelineHookBindingsEnabled: () =>
              createDaemonEgressPolicy().profile !== 'local-only' &&
              (workspaceContextStore?.organizationProjectsAvailable() ?? true),
            git: inputs.git,
            writes: inputs.writes,
            selectGitExecutable: inputs.selectGitExecutable,
            lookupWorktreeRoot,
            onKeptRootFiles: ({ entries }) =>
              DAEMON_PREFERENCE_LOG.warn(
                'Kept files that differ from the ones in the project root',
                { count: entries.length },
              ),
            resolveReferenceRepoPath: daemonReferenceRepoPath(inputs.git),
          })
        : undefined;
      const createRecordFiles = {
        ...NODE_FILES,
        ...daemonGitRecordFiles({ os, addonPath: folderCommitAddonPath }),
      };
      deferredSetups =
        w5?.events && operationService
          ? createDaemonDeferredSetups({
              operations: operationService,
              warn: (message, details): void =>
                DAEMON_PREFERENCE_LOG.warn(message, {
                  consumer: 'worktree_create',
                  ...details,
                }),
            })
          : undefined;
      const worktreeCreate: DaemonWorktreeCreateReach | undefined = w5?.events
        ? createDaemonWorktreeCreateReach({
            deferredSetup: deferredSetups,
            dataRoot: canonicalDataRoot,
            platform: os,
            gitHosts: recordedGitHosts,
            createGitHosts:
              options.wrapWorktreeCreateGitHosts?.(recordedGitHosts) ??
              recordedGitHosts,
            writes: inputs.writes,
            gitReads: inputs.git,
            hasLiveTerminals,
            holdsChats: async (scope) => {
              const repository = agentHost?.repository?.();
              if (!repository) throw new Error('The chats cannot be read.');
              return scopeHoldsChats(repository, scope);
            },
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
        ...(agentHostSelection?.kind === 'composed' && {
          chats: createDaemonLiveShareChatSource({
            authorityId,
            dispatcher: () => {
              if (!runtime)
                throw new Error('Daemon runtime is not initialized.');
              return runtime.dispatcher;
            },
          }),
        }),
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
      reviewControl = owner
        ? createDaemonReviewControlModule(owner)
        : undefined;
      if (reviewControl) {
        const currentReviewControl = reviewControl;
        undo.push(() => Promise.resolve(currentReviewControl.dispose()));
      }
      const bundledChatPlugins = createDaemonChatPluginBundle({
        canonicalDataRoot,
        os,
      });
      let discoverySelections: DaemonDiscoverySelections | undefined;
      const homeEnvironmentDiscovery =
        createDaemonHomeEnvironmentDiscoveryPorts({
          dataRoot: canonicalDataRoot,
          agentSettings: agentSettings.gate,
          os,
          ...(options.brandId !== undefined && { brandId: options.brandId }),
          environment: options.environment,
          normalizer: desktopSharedWorkspaceConfigNormalizer,
          bots: () => bundledBotsBundle,
          scaffoldAppAdvisorHome: (checkNotEnded) =>
            appAdvisorWorkspaceRuntime.instructions.scaffold(checkNotEnded),
          preferences: () => preferenceDocument,
          discoverySelections: () => discoverySelections,
          readCollection: async (collectionId) => {
            const { read } = await collectionStore.readConfig(
              collectionId,
              false,
            );
            if (read.status !== 'found') return null;
            return {
              skillRefs: read.collection.skills,
              pluginRefs: read.collection.plugins,
              mcpServerRefs: read.collection.mcpServers,
            };
          },
          readDisabledPolicy: () => invocableInventory.readDisabledPolicy(),
          chatPluginStore: () => bundledChatPlugins.store,
          featureFlagEnabled: (key) => featureFlags.evaluator.isEnabled(key),
          userEnvironmentInjector: () => homeUserEnvInjector,
          githubPatAuthority: () => homeGithubPatAuthority,
          ollama: () => ollama,
          codexLauncher: () => homeCodexLauncher,
          w5Commits: () => w5?.events,
          egressPolicy: createDaemonEgressPolicy(),
          ...(options.homeEnvironmentDiscoveryTesting && {
            testing: options.homeEnvironmentDiscoveryTesting,
          }),
        });
      const daemonCustody = runCustody === 'daemon';
      const scheduleDefinitions = daemonPipelineDefinitions({
        dataRoot: canonicalDataRoot,
        platform: os,
      });
      const launchPorts = daemonUnattendedLaunchPorts({
        dataRoot: canonicalDataRoot,
        platform: os,
        definitions: scheduleDefinitions,
        resolveScope,
        environment: options.environment,
        userEnvironment: userEnvironmentVault.injector,
        ...(options.lifetime === 'service' && {
          loginEnvironment: userEnvironment,
        }),
        holds: unattendedHolds,
        workEntries: daemonWorkEntryList(canonicalDataRoot),
        schedulePeers,
        pairedRefusal: (activity, signal) => pairedRefusal(activity, signal),
        chatTurn: daemonScheduleChatTurns({
          attempts: () => desktopAttempts,
          repository: () => desktopRepository?.(),
        }),
      });
      noAppChildPorts = launchPorts;
      const pairedRefusal = noOwnerPairedRefusal(
        {
          launch: launchPorts,
          definitions: scheduleDefinitions,
          chats: () => desktopRepository?.(),
        },
        pairedDeviceProjects,
      );
      const scriptWorker = conditionWorker;
      const scheduleRunner =
        owner && unattendedPipelines
          ? createUnattendedScheduleRunner({
              ...(daemonCustody && {
                launcher: createUnattendedScheduleLauncher({
                  ...launchPorts,
                  ...(scriptWorker && {
                    conditionPlace: daemonConditionPlace({
                      dataRoot: canonicalDataRoot,
                      userEnvironment: userEnvironmentVault.injector,
                      githubTokenStored: async () =>
                        (await githubCredentials.presence()) !== 'absent' ||
                        (await legacyGeneration(credentialIdentity)) !== null,
                    }),
                  }),
                }),
              }),
              ...(scriptWorker && {
                conditions: {
                  process: (condition): RunIfCommandProcess =>
                    daemonConditionProcess(scriptWorker, condition),
                  envPrefixes: brandEnvPrefixesFor(options.brandId),
                  onPresenceChange: (listener): (() => void) =>
                    owner.onOwnerChange(() => listener()),
                },
              }),
              pipelines: unattendedPipelines,
              warn: (message) =>
                DAEMON_PREFERENCE_LOG.warn(message, {
                  consumer: 'automations',
                }),
            })
          : undefined;
      const launcherComposed = scheduleRunner !== undefined && daemonCustody;
      if (daemonCustody && owner && unattendedPipelines && hookQueueEntries) {
        const { servePipelines } = hookQueueEntries;
        const runner = createDaemonHookPipelineRunner({
          ports: launchPorts,
          pipelines: unattendedPipelines,
          git: inputs.git,
          ownerSubscribed: () => owner.ownerSubscribed(),
          hookSources: createDaemonHookSourceHost({
            dataRoot: canonicalDataRoot,
            canopyJson: daemonHookCanopyJsonSource,
            normalizer: desktopSharedWorkspaceConfigNormalizer,
            normalizeHookInputMap: desktopSharedHookNormalizer,
            repoRoot: gitReferenceRepoRoot(inputs.git, GIT_PROBE_TIMEOUT_MS),
          }),
          workspaceHeld: (workspaceId, hold) =>
            mutationFence.workspaceHeld(workspaceId, hold),
          platform: process.platform,
          envPrefixes: brandEnvPrefixesFor(options.brandId),
          projectConfigDirNames,
          runCause: async (runOperationId) =>
            operationService
              ? readHookRunCause(operationService, runOperationId)
              : null,
        });
        hookStartsAppGone = (): Promise<boolean> => runner.appGone();
        serveHookPipelines = (): (() => void) => servePipelines(runner);
      }
      const scheduleOwnership = createDaemonScheduleOwnership({
        dataRoot: canonicalDataRoot,
        workspaceContext: () => workspaceContextStore,
        account: () => readLoggedInAccount(cloudAccount),
        personalOrgLink: (projectId, organizationId, onReadFailure) =>
          agentProjectLinks.resolve?.(
            projectId,
            organizationId,
            onReadFailure,
          ) ?? Promise.resolve('unknown'),
      });
      const noOwnerPorts: Omit<NoOwnerManagePorts, 'manualStart'> = {
        launch: launchPorts,
        definitions: scheduleDefinitions,
        markWorkflowPage: daemonWorkflowPageMarker({
          dataRoot: canonicalDataRoot,
          definitions: scheduleDefinitions,
        }),
        chats: () => desktopRepository?.(),
        warn: (message) =>
          DAEMON_PREFERENCE_LOG.warn(message, {
            consumer: 'automations',
          }),
      };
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
        ...(copilotImport && { copilotImport: copilotImport.module }),
        ...(copilotConnection && {
          copilotConnection: copilotConnection.module,
        }),
        mutationFence: mutationFenceModule,
        destructiveJournal: destructiveJournalModule,
        windowAdmission: windowAdmission.module,
        instructionGuard,
        streamGuard,
        ...(cloudAccountModule && { cloudAccount: cloudAccountModule }),
        filesystem: {
          os,
          ...(platform.trash && { trash: platform.trash }),
          resolveScope,
          fileWriteLockDirectory: fileWriteLockDirectory(canonicalDataRoot),
          directoryInputs: inputs.directoryInputs,
          watch: options.filesystemWatch,
          bots: daemonBotWatchHomes(canonicalDataRoot, authorityId),
          services: inputs.services,
        },
        liveShareHost: liveShareModules.host,
        liveShareComment: liveShareModules.comments,
        ...(liveShareModules.transcript && {
          liveShareTranscript: liveShareModules.transcript,
        }),
        ...(remoteControlHost && {
          remoteControlHost: remoteControlHost.module,
          wrapWorkerQuery: remoteControlHost.remoteDevices.wrapWorkerQuery,
        }),
        git: gitHosts,
        gitCreation: createDaemonRepositoryCreationHost({
          os,
          brandId: options.brandId,
          displayName: brandDisplayName,
          selectGitExecutable: inputs.selectGitExecutable,
          supervision: platform.supervision,
          jobs: cloneRegistry,
        }),
        workspaceReferenceRepo: createCoreWorkspaceReferenceRepoModule({
          dataRoot: canonicalDataRoot,
          normalizer: desktopSharedWorkspaceConfigNormalizer,
          canopyJson: desktopSharedCanopyJsonSource,
          repoRoot: gitReferenceRepoRoot(inputs.git, GIT_PROBE_TIMEOUT_MS),
          productName: bundledBotsBrand.displayName,
          fileIndexInputs: inputs.directoryInputs,
          homeEnvironment: homeEnvironmentDiscovery,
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
                worktreeRepoMembership,
                sourceRepoInit,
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
        ...(scripts && { scripts }),
        ...(worktreeSetup && { worktreeSetup }),
        ...(hookRuns && { hookRuns }),
        ...(scriptDefinitions && { scriptDefinitions }),
        ...(pullRequestReads && { pullRequestReads: pullRequestReads.module }),
        ...(githubRepositories && {
          githubRepositories: githubRepositories.module,
        }),
        ...(integrationConnections && { integrationConnections }),
        ...(workspaceInstructions && { workspaceInstructions }),
        ...(workspaceRepoRules && {
          workspaceRepoRules: workspaceRepoRules.module,
        }),
        ...(externalProviderPresence && { externalProviderPresence }),
        ...(externalProjectDiscovery && { externalProjectDiscovery }),
        ...(coworkFolderCheck && { coworkFolderCheck }),
        ...(coworkDerivedDir && { coworkDerivedDir }),
        ...(coworkChatProject && { coworkChatProject }),
        ...(hookSources && { hookSources }),
        ...(hookConfig && { hookConfig }),
        annotationReads,
        ...(annotationWrites && { annotationWrites }),
        pipelinePackages,
        pipelinePreferences,
        archiveReads,
        archiveChatReads,
        archiveExecutionReads,
        ...(archiveWrites && { archiveWrites }),
        archiveStorage,
        ...(archiveDelete && { archiveDelete }),
        ...(workEntryLifecycleWrites && { workEntryLifecycleWrites }),
        ...(w5?.events &&
          desktopWorkEntryLifecycle && {
            workEntryLifecycleWrites: desktopWorkEntryLifecycle,
          }),
        worktreeRecovery: createDaemonWorktreeRecoveryModule(
          {
            ...options.worktreeRecovery,
            dataRoot: canonicalDataRoot,
            ownership: worktreeRecoveryOwnership,
            os: options.worktreeRecovery?.os ?? os,
            removalSlots,
          },
          owner,
        ),
        catalogSourceList,
        ...(configUpdateModule && { providerCarryover }),
        pipelineProjects,
        skillCatalogList,
        ...(skillWrites && {
          skillCatalogWrites: skillWrites.writeModule,
          skillHost: skillWrites.hostModule,
        }),
        mcpServers,
        mcpServerManagement,
        ...(pluginShared && { pluginShared }),
        ...(publicationComments && { publicationComments }),
        ...(publicationCommentWatch && { publicationCommentWatch }),
        mcpProxyPort: mcpProxyPort.module,
        liveArtifacts: liveArtifacts.module,
        ...(skillShared && { skillShared }),
        ...(orgProjectCatalog && { orgProjectCatalog }),
        ...(orgProjectLinks && { orgProjectLinks }),
        ...(orgMemberMultiRepo && { orgMemberMultiRepo }),
        ...(sharedMultiRepoCreations && { sharedMultiRepoCreations }),
        ...(sharedMultiRepoPrepare && { sharedMultiRepoPrepare }),
        ...(sharedMultiRepoCreate && { sharedMultiRepoCreate }),
        ...(personalUpgradeConversion && { personalUpgradeConversion }),
        ...(personalUpgradeHost && { personalUpgradeHost }),
        slackInterestBlockList,
        appAdvisorWorkspace,
        workEntryAutoDelete,
        ...(share && { share }),
        ...(chatTransfer && { chatTransfer }),
        ...(orgMemoryFeedback && { orgMemoryFeedback }),
        ...(pipelineShared && { pipelineShared }),
        ...(pipelineShareTargets && { pipelineShareTargets }),
        ...(automationShared && { automationShared }),
        slackInterestTerms: bundledSlackInterestTerms.module,
        pluginReads,
        catalogMcpCurated,
        ...(owner &&
          preferenceDocument &&
          operationService &&
          w5?.events && {
            catalogSelection: createDaemonCatalogSelection({
              attachAdvisorDiscovery: (read) => {
                advisorDiscovery = read;
              },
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
              ...(agentHostSelection && {
                chats: (): ChatStateV2Repository | undefined =>
                  agentHost?.repository?.(),
              }),
              collections: daemonCatalogCollections(collectionStore),
              installedItemPolicy: invocableInventory.readDisabledPolicy,
              attachChatList: (list, resolve) => {
                invocableChatList = list;
                invocableChatResolve = resolve;
              },
              attachDiscoverySelections: (resolve) => {
                discoverySelections = resolve;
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
        pluginMutation: pluginMutation.module(),
        installedItemUninstall: installedItemUninstall.module,
        pluginWrites,
        mcpHarnessInstalls,
        invocableInventory: invocableInventory.module,
        packageAnalysis: packageAnalysis.module,
        catalogCollections,
        ...(collectionShared && { collectionShared }),
        ...(operationService && {
          catalogPluginInstall: createDaemonCatalogPluginInstallAlias({
            host: catalogInstallHost,
            operations: operationService,
          }),
        }),
        ...(hookQueue && { hookQueue }),
        ...(operationService && {
          collectionReceipts: collectionReceipts.module(),
          catalogCollectionEntries: createDaemonCatalogCollectionEntries({
            receipts: collectionReceipts,
            store: collectionStore,
            operations: operationService,
            workspaceContext,
            ...(cloudAccount && { cloudAccount }),
            ...(options.cloudAccount?.cloud && {
              cloud: options.cloudAccount.cloud,
            }),
            dataRoot: canonicalDataRoot,
            pluginReads,
            mcpServerRepository,
            ...(skillWrites && { skillPort: skillWrites.collectionPort }),
            packageInstallWriter,
            pluginWriteHost,
            ...(canInstallBuiltInPlugin && { canInstallBuiltInPlugin }),
            environment: options.environment,
            githubToken: daemonSkillGitHubToken(
              options.environment,
              options.skillGitHubTokens,
            ),
          }),
        }),
        ...(operationService &&
          catalogSourceHost && {
            catalogSourceWrites: createDaemonCatalogSourceWrites({
              host: catalogSourceHost,
              operations: operationService,
            }),
          }),
        ...(operationService &&
          skillWrites && {
            catalogEntryUnpublish: createDaemonCatalogEntryUnpublish({
              dataRoot: canonicalDataRoot,
              operations: operationService,
              platform: os,
              ...(cloudAccount &&
                options.cloudAccount?.cloud && {
                  cloudAccount,
                  apiPrefix: `/api/v1/${options.cloudAccount.cloud.apiNamespace}`,
                }),
              workspaceContext,
              clearCloudCopyConsent: async (remoteId, context) => {
                const clear =
                  skillWrites?.writeModule.handlers.instructions[
                    'core.catalog.skill.cloudConsent.clear'
                  ];
                if (!clear)
                  throw new CanopyOperationError({
                    kind: 'unavailable',
                    message: 'The skill store writer is unavailable.',
                    retry: { kind: 'never' },
                  });
                const idempotencyKey = `entry-unpublish:consent:${randomUUID()}`;
                await clear(
                  { remoteId, _meta: { idempotencyKey } },
                  {
                    requestId: randomUUID(),
                    caller: context.caller,
                    metadata: { idempotencyKey },
                    signal: context.signal,
                  },
                );
              },
              clearSkillRemoteMetadata: async (remoteId, context) => {
                const clear =
                  skillWrites?.writeModule.handlers.instructions[
                    'core.catalog.skill.remoteMetadata.clear'
                  ];
                if (!clear)
                  throw new CanopyOperationError({
                    kind: 'unavailable',
                    message: 'The skill store writer is unavailable.',
                    retry: { kind: 'never' },
                  });
                const idempotencyKey = `entry-unpublish:link:${randomUUID()}`;
                await clear(
                  { remoteId, _meta: { idempotencyKey } },
                  {
                    requestId: randomUUID(),
                    caller: context.caller,
                    metadata: { idempotencyKey },
                    signal: context.signal,
                  },
                );
              },
            }),
          }),
        integrationSourceRepository,
        integrationCredentialValidate,
        cloudAccountSignIn,
        ...(cloudAccountDaemonSignIn && {
          cloudAccountDaemonSignIn: cloudAccountDaemonSignIn.module,
        }),
        integrationLinearCredentialSave,
        integrationIssueTracker: integrationIssueTracker.queries,
        integrationIssueTrackerCredentialSave:
          integrationIssueTracker.credentialSave,
        integrationIssueTrackerConnections: integrationIssueTracker.connections,
        ...(modelGatewayCustodyModule && {
          integrationModelGatewayCustody: modelGatewayCustodyModule,
        }),
        ...(mcpOAuth && { integrationMcpOAuth: mcpOAuth.module }),
        providerAuth,
        providerSignIn: providerSignIn.module,
        runtimeSetup,
        runtimeStop: runtimeStop.module,
        automationStore: automationStoreModule(
          owner && createAutomationSchedulerHost(owner),
          owner &&
            createAutomationManageHost(
              owner,
              {},
              launcherComposed ? schedulePeers : undefined,
            ),
          scheduleRunner,
          owner &&
            remoteControlHost && {
              remoteCaller: remoteControlHost.remoteDevices.remoteDeviceCaller,
              pairing: {
                access: remoteControlHost.remoteDevices.automationPairing,
                resolve: noOwnerPairingResolver(noOwnerPorts),
                picked: noOwnerPickedInputs(noOwnerPorts),
              },
              ownership: scheduleOwnership,
              ...(workspaceContextStore && {
                onSelectedContextChange:
                  workspaceContextStore.onSelectionChange,
              }),
              ...(launcherComposed &&
                unattendedPipelines && {
                  detached: createNoOwnerManage({
                    ...noOwnerPorts,
                    manualStart: daemonManualStartPort(unattendedPipelines),
                  }),
                }),
            },
          scheduleSenders,
        ),
        watcherStore: servePrPollerWatchers(
          createDaemonWatcherStoreModule({
            canonicalDataRoot,
            os,
            botsBundle: bundledBotsBundle,
            ...(owner && { owner }),
            ...(owner &&
              daemonCustody && {
                commandChecks: createUnattendedCommandChecks({
                  os,
                  launch: launchPorts,
                  resolveScope,
                  userEnvironment: userEnvironmentVault.injector,
                  loginEnvironment: userEnvironment,
                  hasGitHubToken: async () =>
                    (await githubCredentials.presence()) !== 'absent' ||
                    (await legacyGeneration(credentialIdentity)) !== null,
                  processes: executionServices(),
                }),
              }),
          }),
        ),
        chatPlugins: bundledChatPlugins.module,
        ...(reviewControl && { reviewControl: reviewControl.module }),
        automationRuns,
        automationSchedules,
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
        agentSecrets: agentSecrets.module,
        agentUsageLimitedChats:
          daemonUsageLimitedChats.create(canonicalDataRoot).module,
        agentProcessPids: agentProcessPids.module,
        claudeTerminal: claudeTerminal.module,
        codexSpeed: createDaemonCodexSpeed(),
        claudeTerminalHooks: claudeTerminalHooks.module,
        agentCodexSeeds: daemonCodexSeeds.create(canonicalDataRoot).module,
        agentClaudeWorkerRuntime:
          daemonClaudeWorkerRuntime.create(canonicalDataRoot).module,
        agentCommandSpools:
          daemonCommandSpools.create(canonicalDataRoot).module,
        skillSuggestions,
        githubRefreshLedger: githubRefreshLedger.module,
        githubSplitMap,
        githubCommitMessages,
        worktreeBranchNaming,
        chatHandoffSummary,
        chatCodexThreadForks: codexThreadForks.module,
        planFileSync: planFileSync.module,
        githubSplitWorkflow,
        worktreeDiscardDescribe,
        ...(worktreeDiscardExecute && { worktreeDiscardExecute }),
        accountProxySessionAccounts,
        accountProxyDesktop: createDaemonAccountProxyDesktop(
          bundledConfigReads,
          canonicalDataRoot,
          platform.os,
        ),
        githubWorktreeStatus,
        worktreeRemovalAdmission,
        externalProjectLedger,
        foreignActivity,
        githubPrPoller: githubPrPoller.module,
        mcpAccountOps,
        delegationControl: delegationControl.coreModule,
        delegationSubagentControl:
          delegationControl.workerSubagentControlModule,
        antigravityRuntime: createDaemonAntigravityRuntime(canonicalDataRoot, {
          readConnectionEnabled: async () => {
            const read = await (
              preferenceDocument ?? bundledConfigReads
            ).readTyped();
            if (read.authority === 'unreadable') return undefined;
            return read.preferences.googleSubscriptionDisconnected !== true;
          },
          executionProcesses: createExecutionProcessServices({
            os,
            ...(nativePath !== undefined && { nativePath }),
          }),
          killProcessTree: (request) =>
            platform.supervision.killProcessTree(request),
          onCleanupError: (error) => {
            process.emitWarning(
              error instanceof Error
                ? error.message
                : 'Failed to remove Antigravity model discovery profile.',
              { code: 'ANTIGRAVITY_DISCOVERY_PROFILE_CLEANUP_FAILED' },
            );
          },
          ...(options.antigravityModelsProbe
            ? { probeModels: options.antigravityModelsProbe }
            : {}),
          ...(options.antigravityModelsResolveExecutable
            ? { resolveExecutable: options.antigravityModelsResolveExecutable }
            : {}),
        }),
        agentProviders: createDaemonAgentProvidersModule({
          authorityId,
          os,
          arch: process.arch,
          ...options.agentProviders,
        }),
        agentProviderUsage: createDaemonAgentProviderUsage(),
        agentCopilotConnection: createDaemonAgentCopilotConnection(),
        agentUsageLock: providerUsage.module(),
        agentUsageLimits: createDaemonAgentUsageLimits({
          authorityId,
          attachSnapshot: (read) => {
            advisorUsage = read;
          },
        }),
        agentProviderRegistry: createDaemonAgentProviderRegistryModule({
          authorityId,
          os,
          arch: process.arch,
        }),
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
          assertDataCleanupHeld: (key) =>
            mutationFence.assertHeld(key, 'dataCleanup'),
        }),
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
          ...(owner && { diagramHost: createDaemonPlanDiagramHost(owner) }),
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
        cloneJobs: createDaemonCloneJobsModule({ registry: cloneRegistry }),
        panelLayout: createDaemonPanelLayoutModule({
          dataRoot: canonicalDataRoot,
          ...panelLayoutWorktreeAdmission,
        }),
        scriptActions: createDaemonScriptActionsModule({
          dataRoot: canonicalDataRoot,
          os,
          environment: options.environment,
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
        approvalRules: approvalRulesWithClaudeTerminals(
          createDaemonApprovalRulesRuntime({
            bindRuleTiers,
            dataRoot: canonicalDataRoot,
            canopyJson: daemonApprovalCanopyJsonSource,
            repoRoot: gitReferenceRepoRoot(inputs.git, GIT_PROBE_TIMEOUT_MS),
            syncDirectory: (folder) => flushDirectory(folder, { os }),
            platform: os,
            revisions: chatTurns.revisions,
            ...(preferenceDocument && {
              preferencesWritePath:
                daemonPreferencesWritePath(preferenceDocument),
            }),
          }),
        ),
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
          queuedPipelineWaiting,
          queuedPipelineReason,
          waitingHookPipelines,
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
          chats: () => agentHost?.repository?.(),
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
          ...(agentHostSelection && {
            chatHost: (): DaemonAgentHost | undefined => agentHost,
          }),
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
          removeBotWork: async (botId) => {
            await bundledBotsWork.store.remove(botId);
            await bundledBotsDecisions.removeBot(botId);
            await bundledBotsSignIns.forgetBot(botId);
          },
          discardQueuedMessages: discardBotQueue,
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
        botsGmail: createDaemonGmail({
          personalOnly: runCustody === 'daemon',
          dataRoot: canonicalDataRoot,
          os,
          bots: bundledBotsBundle,
          locked: () => providerUsage.locked('claude'),
          enabled: (key) => featureFlags.evaluator.isEnabled(key),
        }),
        botsApprovals: createDaemonBotsApprovalsModule({
          dataRoot: canonicalDataRoot,
          os,
          botsBundle: bundledBotsBundle,
          brand: bundledBotsBrand,
          hiding: (chat, cwd) => daemonSecretHiding(turnSecrets, chat, cwd),
          settingsValues: turnSettingsValues,
          bindBotTools: (check, ownTools, readFacts) => {
            checkBotTool = check;
            botOwnToolGate = ownTools;
            readBotFacts = readFacts;
          },
          ...(owner && { owner }),
        }),
        botsWork: bundledBotsWork.module,
        botsDecisions: bundledBotsDecisions.module,
        botsSignIns: bundledBotsSignIns.module,
        botsShare: createDaemonBotsShareModule({
          botsBundle: bundledBotsBundle,
          noApp: {
            openReader: bundledBotsShareWrites?.openUpdateReader,
            liveEnabled: () =>
              labsExperiments.service.isExperimentEnabled('bots'),
          },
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
            ...(agentHost &&
              agentWorker && {
                runSurfaceCommand: runDaemonClaudeModSurfaceCommand,
              }),
            dataRoot: canonicalDataRoot,
            preferences: preferenceDocument,
            botsBundle: bundledBotsBundle,
            agentSettings: agentSettings.question,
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
        ...(signInAttempts && {
          agentSignIn: {
            coreModule: signInAttempts.coreModule,
            workerModule: signInAttempts.workerModule,
          },
        }),
        ...(agentSessionEvents && { agentSessionEvents }),
        ...(helperHost && { agentHelpers: helperHost.module }),
        ...(claudeWorkerRunner && {
          claudeWorkerRunner:
            runCustody === 'daemon'
              ? refuseAppWorkerStarts(claudeWorkerRunner)
              : claudeWorkerRunner,
        }),
        ...(agentHost && {
          agentHost: {
            service: agentHost.service,
            modules: guardChatReadScope(
              [
                ...(agentHost.modules ?? []).map((module) =>
                  withChatStorageRefusals(module),
                ),
                createDaemonChatHistoryArchiveModule({
                  storage: createDaemonChatHistoryArchiveStorage({
                    dataRoot: canonicalDataRoot,
                    getRepository: () => agentHost?.repository?.(),
                    admitScopeWrite: admitChatScopeWrite,
                    ...(options.agentHost?.ownership && {
                      ownershipRows: options.agentHost.ownership,
                    }),
                  }),
                }),
                createDaemonChatHistoryRecordsModule(canonicalDataRoot),
                createDaemonChatHistoryWritesModule({
                  dataRoot: canonicalDataRoot,
                  admitScopeWrite: admitChatScopeWrite,
                  ownershipRows: options.agentHost?.ownership,
                }),
                createDaemonChatBundleModule({
                  dataRoot: canonicalDataRoot,
                  getRepository: () => agentHost?.repository?.(),
                  ...(options.agentHost?.ownership && {
                    ownershipRows: options.agentHost.ownership,
                  }),
                }),
                createDaemonChatStandaloneModule({
                  dataRoot: canonicalDataRoot,
                  getRepository: () => agentHost?.repository?.(),
                  admitScopeWrite: admitChatScopeWrite,
                  ...(options.agentHost?.ownership && {
                    ownershipRows: options.agentHost.ownership,
                  }),
                }),
                chatTurnAudit.module,
              ],
              authorityId,
            ),
          },
        }),
        approvalPending: createDaemonApprovalPendingModule({
          holdsWithoutClient: isDaemonChatTurnApprovalCaller,
          stopping: approvalWaits.signal,
        }),
      });
    }
    timing?.mark('graph_composed');
    undo.push(() => runtime.shutdown('startup failed'));
    saveUnfinished = async (): Promise<string> => {
      const chatsSaved = await Promise.all([
        closeSummaryWrites?.(),
        chatTurns.closeTurnDiffs(TURN_DIFF_STOP_WAIT_MS),
      ]).then(
        () => true,
        () => false,
      );
      const { message } = shutdownOutcome(
        await runtime.shutdown('startup stopped'),
      );
      return chatsSaved
        ? message
        : `Some chat data could not be saved. ${message}`;
    };
    checkStartup();
    await runtime.start(options.startupSignal);
    timing?.mark('services_started');
    if (remoteControlHost) {
      const lists = w5?.events;
      const turn = agentHost?.turnState;
      if (lists && turn && replacedValues)
        remoteDeviceChats = remoteControlHost.chats?.({
          dispatcher: runtime.dispatcher,
          authorityId,
          onProjectsChanged: (listener) => lists.observe(listener),
          replaced: replacedValues,
          turn,
          turnAttempts: async (scope) => {
            const repository = agentHost?.repository?.();
            if (!repository) throw stopUnconfirmed();
            return await repository.getTurnLaunchAttempts(scope);
          },
        });
      else if (remoteControlHost.chats)
        DAEMON_PREFERENCE_LOG.warn('Paired browsers get no chats', {
          hasProjectEvents: Boolean(lists),
          hasTurnState: Boolean(turn),
        });
      remoteControlHost.remoteDevices.bind({
        dispatcher: runtime.dispatcher,
        authorityId,
        chats: remoteDeviceChats,
      });
      options.remoteControlDevices?.composed?.(
        remoteControlHost.remoteDevices,
        remoteDeviceChats,
      );
      if (cancelPipelineRun)
        stopWatchingPairedRuns = watchPairedRuns({
          dataRoot: canonicalDataRoot,
          state: remoteControlHost.state,
          projects: pairedDeviceProjects,
          cancel: cancelPipelineRun,
          obligations,
        });
      void remoteControlHost.relay?.start();
    }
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
      ...(options.lifetime === 'service' && { lifetime: 'service' }),
    });
    timing?.mark('published');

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
    const settleMs =
      options.preferences?.stopSettleMs ?? PREFERENCE_STOP_SETTLE_MS;
    const preferencesSettled = async (): Promise<boolean> =>
      !preferenceDocument ||
      (await settlesWithin(preferenceDocument.quiesce(), settleMs));
    let annotationActivation: Promise<void> | undefined;
    let annotationRetriesStopped = false;
    let annotationRetryTimer: ReturnType<typeof setTimeout> | undefined;
    const stopAnnotationRetries = (): void => {
      annotationRetriesStopped = true;
      clearTimeout(annotationRetryTimer);
    };
    const refusedChatRetries = new AbortController();
    let refusedChatRetryTimer: ReturnType<typeof setTimeout> | undefined;
    let chatStart: Promise<void> | undefined;
    const stopRefusedChatRetries = (): void => {
      refusedChatRetries.abort();
      clearTimeout(refusedChatRetryTimer);
    };
    const hookPipelines: { stop?: () => void } = {};
    haltRetries = (): void => {
      stopAnnotationRetries();
      stopRefusedChatRetries();
      hookPipelines.stop?.();
    };
    const chatStartSettled = async (): Promise<boolean> => {
      stopRefusedChatRetries();
      return !chatStart || (await settlesWithin(chatStart, settleMs));
    };
    const annotationsSettled = async (): Promise<boolean> => {
      stopAnnotationRetries();
      return (
        !annotationActivation ||
        (await settlesWithin(annotationActivation, settleMs))
      );
    };
    const invocableInventorySettled = async (): Promise<boolean> =>
      settlesWithin(invocableInventory.drain(), settleMs);
    const labsSettled = (): Promise<boolean> =>
      settlesWithin(labsExperiments.settle(), settleMs);
    const telemetrySyncSettled = (): Promise<boolean> =>
      telemetrySyncSettle
        ? settlesWithin(telemetrySyncSettle(), settleMs)
        : Promise.resolve(true);
    let stopPersonalUpgradeRecovery: (() => void) | undefined;
    let personalUpgradeRecoverySettled: () => Promise<boolean> = () =>
      Promise.resolve(true);
    undo.push(async () => {
      if (
        !(await w5Exited(w5)) ||
        !(await preferencesSettled()) ||
        !(await annotationsSettled()) ||
        !(await chatStartSettled()) ||
        !(await invocableInventorySettled()) ||
        !(await labsSettled()) ||
        !(await telemetrySyncSettled()) ||
        !(await personalUpgradeRecoverySettled())
      )
        return;
      await closePublication();
    });
    labsExperiments.start();
    telemetrySyncStart?.();
    if (preferenceDocument)
      await withinReadiness(
        preferenceDocument.load(),
        options.startupSignal,
        PREFERENCE_ACTIVATION_READINESS_MS,
      );
    timing?.mark('preferences_ready');
    if (cloudAccount && preferenceDocument && readUsageDataPolicy)
      featureFlags.startAccountTargeting({
        clientSideId: options.featureFlags?.clientSideId ?? '',
        appVersion: options.buildVersion,
        operatingSystem: os,
        account: cloudAccount,
        readPolicy: readUsageDataPolicy,
        journal: preferenceDocument.commitEvents.journal,
        ...(options.featureFlags?.desktopGraceMs !== undefined && {
          desktopGraceMs: options.featureFlags.desktopGraceMs,
        }),
      });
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
    const chatsRefused = (): boolean =>
      agentHost?.service.health?.().reason === 'peer_chat_writer';
    const startRefusedChats = async (): Promise<void> => {
      const peers = await listW5RootPresencePeerRecords({
        dataRoot: canonicalDataRoot,
        inspect: (pid) => platform.supervision.inspectProcess({ pid }),
      });
      if (
        !rootPresence?.isHeld() ||
        peers.some(
          ({ hostKind, daemonChatsOwner }) =>
            hostKind === 'unknown' && !daemonChatsOwner,
        )
      )
        await rootPresence?.clearStalePeers();
      if (refusedChatRetries.signal.aborted) return;
      if (!rootPresence?.isHeld())
        throw new Error('The root presence lock is not held.');
      await agentHost?.service.start?.(refusedChatRetries.signal);
      if (!chatsRefused()) chatCloseHooks?.chatsStarted();
    };
    const retryRefusedChats = (): void => {
      if (refusedChatRetries.signal.aborted || !chatsRefused()) return;
      refusedChatRetryTimer = setTimeout(() => {
        chatStart = startRefusedChats()
          .catch((error: unknown) => {
            DAEMON_PREFERENCE_LOG.error(
              'The refused chat host could not be started again.',
              error,
            );
          })
          .finally(retryRefusedChats);
      }, REFUSED_CHATS_RETRY_MS);
      refusedChatRetryTimer.unref?.();
    };
    retryRefusedChats();
    checkStartup();
    let requestStop: (reason: string) => void = () => undefined;
    const idle = new Promise<string>((resolve) => {
      requestStop = resolve;
    });
    runtimeStop.bind(requestStop);
    const serviceLifetime = options.lifetime === 'service';
    const launchedUnowned =
      ownerless && !serviceLifetime && options.claimHandle !== undefined;
    const peerAddon =
      options.ownerProcess || ownerless
        ? loadDaemonSocketPeer(
            os,
            options.socketPeerAddon ?? daemonSocketPeerAddon(os),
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
    if (
      peerAddon &&
      'unavailable' in peerAddon &&
      (options.ownerProcess || serviceLifetime || launchedUnowned)
    )
      process.stderr.write(
        `${JSON.stringify({
          level: 'warn',
          message:
            'Owner handover unavailable: the socket peer addon did not load.',
          reason: peerAddon.unavailable,
        })}\n`,
      );
    const daemonUid = process.getuid?.();
    const livingSocketPeer = serviceLifetime
      ? loadDaemonLivingSocketPeer(
          os,
          options.socketPeerAddon ?? daemonSocketPeerAddon(os),
        )
      : undefined;
    const inCliLoginSession = createCliLoginSessionCheck({
      service: serviceLifetime,
      uid: daemonUid,
      ...(options.cliLoginReads && { reads: options.cliLoginReads }),
    });
    const claimant =
      socketPeer && daemonUid !== undefined
        ? { uid: daemonUid }
        : pipePeer
          ? { windowsPipe: true as const }
          : undefined;
    const handedOff =
      options.ownerSecret && options.ownerProcess
        ? { secret: options.ownerSecret, owner: options.ownerProcess }
        : undefined;
    let lastOwnerSaved: Promise<void> | undefined;
    undo.push(() => lastOwnerSaved ?? Promise.resolve());
    const ownerHandover =
      claimant && (handedOff || ownerless)
        ? createCanopyOwnerHandover({
            ...(handedOff ?? {
              vacant: true as const,
              ...(serviceLastOwner.kind === 'process' && {
                lastOwner: serviceLastOwner.process,
              }),
            }),
            dataRootHash: publication.auth.dataRootHash,
            ...claimant,
            ...(lastOwnerFile && {
              saveOwner: (owner: CanopyOwnerProcess): Promise<void> => {
                lastOwnerSaved = lastOwnerFile.save(owner);
                return lastOwnerSaved;
              },
            }),
            inspectProcess: async (pid) => {
              const observed = await platform.supervision.inspectProcess({
                pid,
              });
              return observed.state === 'unverifiable'
                ? { state: 'unknown' }
                : observed;
            },
            processPresent: (pid) => {
              try {
                process.kill(pid, 0);
                return true;
              } catch (error) {
                return !(
                  error instanceof Error &&
                  'code' in error &&
                  error.code === 'ESRCH'
                );
              }
            },
            leaseGraceMs: CANOPY_OWNER_LEASE_GRACE_MS,
          })
        : undefined;
    serviceAppOwner.handoverComposed(ownerHandover);
    appFree.handoverComposed(ownerHandover);
    undo.push(() => Promise.resolve(ownerHandover?.dispose()));
    const daemonOwnerProof = composeDaemonOwnerProof({
      secret: options.ownerSecret,
      dataRootHash: publication.auth.dataRootHash,
      handover: ownerHandover,
    });
    undo.push(() => Promise.resolve(daemonOwnerProof.dispose()));
    const ownerProof = daemonOwnerProof.verifier;
    const composedEpoch =
      windowsDeviceKeySeed || workflowVaultKeysSeed || copilotImportComposition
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
              ...(copilotImportComposition
                ? [COPILOT_SEALED_IMPORT_FAMILY]
                : []),
            ],
          })
        : undefined;
    spawnOwnerEpoch = composedEpoch;
    undo.push(() => Promise.resolve(composedEpoch?.dispose()));
    ownerHandover?.onSwap((ownerGeneration) =>
      process.stderr.write(
        `${JSON.stringify({ level: 'info', message: 'Owner handover accepted.', ownerGeneration })}\n`,
      ),
    );
    const cloudAccountGrants: CanopyCallerDescriptor['grants'] =
      cloudAccountModule
        ? [
            'core.integration.read',
            CLOUD_ACCOUNT_TRUSTED_CONNECTION_GRANT,
            CLOUD_ACCOUNT_SIGN_IN_GRANT,
          ]
        : [];
    assertWorktreeWritesAllowListed(runtime.operations);
    const controlPlane = serveCanopyDaemonControlPlane({
      binding: publication,
      dispatcher: runtime.dispatcher,
      operations: runtime.operations,
      callerFor: (identity) => {
        if (identity.owner)
          return ownerConnectionCaller(
            identity,
            authorityId,
            [
              ...(pipelines ? WORKER_PIPELINE_OWNER_GRANTS : []),
              ...(helperHost ? [WORKER_AGENT_GRANTS.host] : []),
              ...(agentTurns && !claudeWorkerRunner
                ? [WORKER_AGENT_GRANTS.execute]
                : []),
              ...(signInAttempts ? DAEMON_SIGN_IN_OWNER_GRANTS : []),
              ...(claudeWorkerRunner
                ? DAEMON_CLAUDE_WORKER_RUNNER_OWNER_GRANTS
                : []),
              ...(agentSessionEvents && identity.window === null
                ? ([SESSION_EVENTS_OWNER] as const)
                : []),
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
          scripts ? WORKER_SCRIPT_CALLER_GRANTS : [],
          pipelines ? WORKER_PIPELINE_CALLER_GRANTS : [],
          execution ? DAEMON_EXECUTION_CALLER_GRANTS : [],
          operations ? CORE_OPERATION_CALLER_GRANTS : [],
          pipelineDefinitions ? CORE_PIPELINE_DEFINITION_CALLER_GRANTS : [],
          cloudAccountGrants,
          preferenceDocument ? DAEMON_PREFERENCE_CALLER_GRANTS : [],
          w5?.events ||
            recoveryWrites ||
            options.pipelines ||
            preparedArchiveWrites
            ? DAEMON_HOOK_PAUSE_CALLER_GRANTS
            : [],
          w5?.events
            ? [
                ...DAEMON_HOOK_SETTINGS_CALLER_GRANTS,
                ...DAEMON_TYPE_CONVERT_CALLER_GRANTS,
                ...DAEMON_WORKSPACE_BOUND_CREATE_CALLER_GRANTS,
                ...DAEMON_SOURCE_REPO_INIT_CALLER_GRANTS,
                ...(workspaceRepoRules
                  ? DAEMON_WORKSPACE_REPO_RULES_PEER_GRANTS
                  : []),
              ]
            : [],
          annotationWrites ? CORE_ANNOTATION_WRITE_CALLER_GRANTS : [],
          agentHost?.modules?.length ? [DAEMON_CHAT_READ_GRANT] : [],
          chatHostSelected
            ? [
                ...DAEMON_CHAT_TURN_FRAME_CALLER_GRANTS,
                ...daemonChatTurnAudit.callerGrants,
              ]
            : [],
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
            ...(orgMemberMultiRepo
              ? [CORE_ORG_PROJECT_MEMBER_MULTI_REPO_GRANTS.write]
              : []),
            ...(sharedMultiRepoCreations
              ? (['core.workspace.read'] as const)
              : []),
            CORE_SLACK_INTEREST_BLOCK_LIST_GRANTS.read,
            CORE_SLACK_INTEREST_BLOCK_LIST_GRANTS.write,
            CORE_APP_ADVISOR_WORKSPACE_GRANTS.instructionsRead,
            CORE_APP_ADVISOR_WORKSPACE_GRANTS.instructionsWrite,
            CORE_APP_ADVISOR_WORKSPACE_GRANTS.settingsRead,
            CORE_APP_ADVISOR_WORKSPACE_GRANTS.settingsWrite,
            CORE_WORK_ENTRY_AUTO_DELETE_GRANTS.read,
            CORE_WORK_ENTRY_AUTO_DELETE_GRANTS.write,
            ...(coworkChatProject
              ? [
                  CORE_COWORK_CHAT_PROJECT_GRANTS.instructionsRead,
                  CORE_COWORK_CHAT_PROJECT_GRANTS.instructionsWrite,
                  CORE_COWORK_CHAT_PROJECT_GRANTS.templateShareRead,
                  CORE_COWORK_CHAT_PROJECT_GRANTS.templateShareWrite,
                  CORE_COWORK_CHAT_PROJECT_GRANTS.provisionWrite,
                ]
              : []),
            ...(share ? [CORE_SHARE_GRANTS.read] : []),
            ...(archiveWrites ? CORE_ARCHIVE_WRITE_CALLER_GRANTS : []),
            ...(archiveDelete ? CORE_ARCHIVE_DELETE_CALLER_GRANTS : []),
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
            ...(agentHost?.modules?.some(
              ({ name }) => name === DAEMON_CHAT_INGEST_MODULE,
            )
              ? DAEMON_CHAT_INGEST_PEER_GRANTS
              : []),
          ],
          w5?.events ? DAEMON_REPOSITORY_ADD_CALLER_GRANTS : [],
          w5?.events
            ? [
                ...DAEMON_COWORK_SETTINGS_CALLER_GRANTS,
                ...DAEMON_SIDEBAR_GROUP_CALLER_GRANTS,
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
          executionReadModule ? [VAULT_EXECUTION_READ_GRANT] : [],
          familySeedModule ? [VAULT_SEED_GRANT] : [],
          modelGatewayCustodyModule
            ? [CORE_INTEGRATION_MODEL_GATEWAY_CUSTODY_GRANT]
            : [],
          mcpOAuth ? [CORE_INTEGRATION_MCP_OAUTH_GRANT] : [],
          executionReadModule ? [VAULT_EXECUTION_READ_MCP_SERVER_GRANT] : [],
          copilotConnection ? [CORE_VAULT_COPILOT_CONNECTION_GRANT] : [],
          serviceLifetime ? [] : [CORE_RUNTIME_STOP_GRANT],
          claudeWorkerRunner ? DAEMON_CLAUDE_WORKER_READ_CALLER_GRANTS : [],
        );
        return identity.window
          ? windowConnectionCaller(caller, identity.window)
          : withCliChatGrants(caller, identity, inCliLoginSession);
      },
      operationsFor: (identity) =>
        identity.window ? WINDOW_OPERATIONS : undefined,
      windowTickets: windowAdmission.tickets,
      ...(livingSocketPeer && { livingSocketPeer }),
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
      errorReferences: true,
      leaseBoundOperations: runtime.operations
        .filter(isDaemonLeaseBoundOperation)
        .map(({ name }) => name),
      sameKeyFencedOperations: runtime.operations
        .filter(({ name }) => isDaemonSameKeyFencedOperation(name))
        .map(({ name }) => name),
      buildVersion: options.buildVersion,
      idleGrace: {
        graceMs: options.idleGraceMs,
        replaced:
          options.programReplaced ?? ((): boolean => ownProgramReplaced(os)),
      },
      obligations,
      onIdle: () => requestStop('idle'),
      onAcceptFailed: () => requestStop('accept loop failed'),
    });
    mainHostedLeases = controlPlane.leases;
    slackInterestLeaseHolder = (leaseId): unknown =>
      controlPlane.leases.holder(leaseId);
    const offPlanConnections = controlPlane.leases.onChange(
      planFileSync.reconcileConnections,
    );
    undo.push(() => Promise.resolve(offPlanConnections()));
    workEntryAutoDeleteLeaseHolder = (leaseId): unknown =>
      controlPlane.leases.holder(leaseId);
    timing?.mark('serving');
    remoteControlHostObligations.current = controlPlane.obligations;
    remoteControlHost?.relay?.obligationsBound();
    if (serviceLifetime) {
      const release = controlPlane.obligations.hold('service lifetime');
      undo.push(() => Promise.resolve(release()));
    }
    const backgroundLifetime =
      preferenceDocument && ownerHandover && !serviceLifetime
        ? startDaemonBackgroundLifetime({
            preferences: preferenceDocument,
            obligations: controlPlane.obligations,
            log: DAEMON_PREFERENCE_LOG,
          })
        : undefined;
    undo.push(() => Promise.resolve(backgroundLifetime?.close()));
    daemonLifetimeReport.current = {
      lifetime: daemonLifetimeMode(options),
      handover: ownerHandover,
      ...(backgroundLifetime && { background: backgroundLifetime }),
    };
    let migration: CanopyControlStreamSession | undefined;
    undo.push(() => controlPlane.close());
    const deferredWorktreeCleanup =
      coworkFolderEntryCommit &&
      startDeferredWorktreeCleanup({
        dataRoot: canonicalDataRoot,
        commit: coworkFolderEntryCommit,
        unlinkEntry: panelLayoutConfinedWrite?.unlinkEntry,
        lifecycle: retentionLifecycle.serializer,
        warn: (message, error) => DAEMON_PREFERENCE_LOG.warn(message, error),
      });
    undo.push(() => deferredWorktreeCleanup?.stop() ?? Promise.resolve());
    const accountProxyProcess =
      options.accountProxyProcess &&
      (await import('./account-proxy-process')).createDaemonAccountProxyProcess(
        {
          dataRoot: canonicalDataRoot,
          os,
          artifact: options.accountProxyProcess.artifact,
        },
      );
    undo.push(() => accountProxyProcess?.stop() ?? Promise.resolve());
    if (accountProxyProcess)
      options.accountProxyProcess?.composed(accountProxyProcess);
    remoteControlHostLeases.current = controlPlane.leases;
    const offFenceOwners = controlPlane.leases.onEnd((lease, reason) => {
      pluginMutation.leaseEnded(lease.leaseId);
      agentSecrets.leaseEnded(lease.leaseId);
      mutationFence.ownerLeaseEnded(lease.leaseId);
      claudeTerminal.leaseEnded(lease.leaseId, reason);
      claudeTerminalHooks.leaseEnded(lease.leaseId, reason);
      mcpProxyPort.channel.leaseEnded(lease.leaseId);
      liveArtifacts.channel.leaseEnded(lease.leaseId);
      collectionReceipts.leaseEnded(lease.leaseId);
      signInAttempts?.channel.leaseEnded(lease.leaseId);
      cloudAccountDaemonSignIn?.leaseEnded(lease.leaseId);
      endProviderSignIns?.(lease.leaseId);
      copilotConnection?.leaseEnded(lease.leaseId);
      windowAdmission.leaseEnded(lease.leaseId);
      deferredWorktreeCleanup?.clientLeft();
      agentHost?.clientLeaseEnded?.(lease.leaseId);
      skillWrites?.channel.leaseEnded(lease.leaseId);
      personalUpgradeHostChannel?.leaseEnded(lease.leaseId);
    });
    const offChatLeases = watchMainHostedLeases(
      controlPlane.leases,
      () => desktopAttempts?.mainHosted,
    );
    undo.push(() => Promise.resolve(offChatLeases()));
    const offChatOwner =
      helperHost &&
      watchMainHostedOwner(
        helperHost.mainHostedOwner,
        () => desktopAttempts?.mainHosted,
      );
    undo.push(() => Promise.resolve(offChatOwner?.()));
    undo.push(() => Promise.resolve(offFenceOwners()));
    const preferenceRetry = preferenceDocument;
    const offPreferenceRetry = preferenceRetry
      ? controlPlane.leases.onChange(() => preferenceRetry.retryActivation())
      : undefined;
    undo.push(() => Promise.resolve(offPreferenceRetry?.()));
    const offAnnotationRetry = annotationWriter
      ? controlPlane.leases.onChange(() => retryAnnotationFlip())
      : undefined;
    undo.push(() => Promise.resolve(offAnnotationRetry?.()));
    if (personalUpgradeConversionOwner && workspaceContextStore) {
      let recoveryStopped = false;
      let recoveryInFlight: Promise<void> | null = null;
      let recoveryRerun = false;
      const canResumePersonalUpgrade = (): boolean =>
        options.personalUpgradeConversion?.materialization !== undefined ||
        personalUpgradeHostChannel?.hasResponder() === true;
      const runPersonalUpgradeRecovery = (): void => {
        if (recoveryStopped) return;
        if (recoveryInFlight !== null) {
          recoveryRerun = true;
          return;
        }
        const attempt = (async (): Promise<void> => {
          do {
            recoveryRerun = false;
            try {
              await workspaceContextStore.get();
              if (recoveryStopped) return;
              if (!canResumePersonalUpgrade()) {
                await personalUpgradeConversionOwner.validateJournal();
                continue;
              }
              await personalUpgradeConversionOwner.service.resume();
            } catch (error: unknown) {
              try {
                options.personalUpgradeConversion?.onResumeFailure?.();
              } catch {}
              DAEMON_PREFERENCE_LOG.warn(
                `Personal upgrade startup recovery failed: ${error instanceof Error ? error.message : String(error)}`,
                { consumer: 'personal_upgrade_conversion' },
              );
            }
          } while (recoveryRerun && !recoveryStopped);
        })().finally(() => {
          if (recoveryInFlight === attempt) recoveryInFlight = null;
        });
        recoveryInFlight = attempt;
      };
      const offPersonalUpgradeContext = workspaceContextStore.subscribe(() => {
        if (!canResumePersonalUpgrade()) return;
        runPersonalUpgradeRecovery();
      });
      personalUpgradeResumeRef.trigger = runPersonalUpgradeRecovery;
      stopPersonalUpgradeRecovery = (): void => {
        recoveryStopped = true;
        personalUpgradeResumeRef.trigger = undefined;
        offPersonalUpgradeContext();
      };
      personalUpgradeRecoverySettled = (): Promise<boolean> =>
        recoveryInFlight
          ? settlesWithin(recoveryInFlight, settleMs)
          : Promise.resolve(true);
      undo.push(() => {
        stopPersonalUpgradeRecovery?.();
        return Promise.resolve();
      });
      runPersonalUpgradeRecovery();
    }
    if (options.migration) {
      migration = await options.migration({
        obligations: controlPlane.obligations,
        migrationSlot: (family) => ownedVault.migrationSlot(family),
        identity,
      });
      undo.push(() => migration?.close() ?? Promise.resolve());
    }
    hookPipelines.stop = serveHookPipelines?.();
    const recoverHookStarts = async (
      starts: DaemonHookStarts,
    ): Promise<void> => {
      if (await hasDaemonOperationLedger(canonicalDataRoot))
        await starts.recover();
    };
    if (hookStarts)
      void recoverHookStarts(hookStarts).catch((error: unknown) => {
        process.stderr.write(
          `${JSON.stringify({ level: 'warn', message: 'hook start recovery failed', error: error instanceof Error ? error.name : 'unknown' })}\n`,
        );
      });
    undo.push(() => Promise.resolve(hookPipelines.stop?.()));
    let stopping: Promise<ShutdownReport> | undefined;
    const stop = async (reason: string): Promise<ShutdownReport> => {
      worktreeSetups?.closeAdmission();
      let w5Cutoff = performance.now() + W5_STOP_CUTOFF_MS;
      backgroundLifetime?.close();
      githubPrPoller.stop();
      delegationRevocation?.stop();
      reviewControl?.dispose();
      removalWaits.abort();
      removalSlots.close();
      approvalWaits.abort();
      chatCloseHooks?.close();
      const deferredCleanupStopped = deferredWorktreeCleanup?.stop();
      mcpProxyPort.channel.close();
      liveArtifacts.close();
      collectionReceipts.close();
      signInAttempts?.close();
      userEnvironment.dispose?.();
      spawnOwnerEpoch?.dispose();
      haltRetries();
      remoteDevicesTeardown.dispose?.();
      copilotLent?.stop();
      copilotConnection?.stop();
      copilotPilotStopped = true;
      const copilotProbeSettled = copilotPilotHandle?.stop();
      const copilotDrained = copilotPilotHandle?.pilot.quiesce();
      stopPersonalUpgradeRecovery?.();
      personalUpgradeHostChannel?.close();
      skillWrites?.channel.close();
      await closeSummaryWrites?.().catch(() => undefined);
      native?.closeAdmission();
      const planShareDisposed = disposePlanShare?.();
      await migration?.close();
      if (deferredSetups) await settlesWithin(deferredSetups.drain(), settleMs);
      await copilotDrained;
      await deferredCleanupStopped;
      const storesFrom = performance.now();
      await chatStartSettled();
      await chatTurns.closeTurnDiffs(TURN_DIFF_STOP_WAIT_MS);
      w5Cutoff += performance.now() - storesFrom;
      const report = await runtime.shutdown(reason);
      chatTurns.releaseWakeHosts();
      unregisterSplitLock();
      await accountProxyProcess?.stop();
      await planShareDisposed;
      await disposePlanShare?.();
      costIndex.dispose();
      planFileSync.dispose();
      await ledgerLifecycle.close();
      ledgerService.close();
      await ledgerHost.close();
      await helperHost?.close();
      for (const unregister of unregisterHeapHooks) unregister();
      pullRequestReads?.shutdown();
      githubRepositories?.shutdown();
      await stopMarketplaceLauncher?.().catch(() => undefined);
      await shutdownSqliteStoreHosts().catch((error: unknown) => {
        DAEMON_PREFERENCE_LOG.error('SQLite store shutdown failed', error);
      });
      await controlPlane.close();
      const exitWaitMs =
        os === 'win32' ? WINDOWS_W5_FINAL_WAIT_MS : W5_FINAL_WAIT_MS;
      const exitDeadline = Math.min(w5Cutoff, performance.now() + exitWaitMs);
      if (w5 && (await w5.stop(exitDeadline)) !== 'stopped')
        throw new Error(
          'The W5 commit log worker has not exited within the shutdown deadline.',
        );
      if (!(await preferencesSettled()))
        throw new Error('The preferences activation has not settled.');
      if (!(await annotationsSettled()))
        throw new Error('The file annotations owner flip has not settled.');
      if (!(await chatStartSettled()))
        throw new Error('The chat host start has not settled.');
      if (!(await invocableInventorySettled()))
        throw new Error('The invocable inventory writer has not settled.');
      if (!(await labsSettled()))
        throw new Error('The Labs experiments writer has not settled.');
      if (!(await telemetrySyncSettled()))
        throw new Error('The telemetry sync writer has not settled.');
      if (!(await personalUpgradeRecoverySettled()))
        throw new Error('The personal upgrade recovery has not settled.');
      if (
        copilotProbeSettled &&
        !(await settlesWithin(copilotProbeSettled, settleMs))
      )
        throw new Error('The Copilot use probe has not settled.');
      if (
        !(await settlesWithin(
          delegationBrokers.close().catch(() => undefined),
          settleMs,
        ))
      )
        throw new Error('The delegation brokers have not closed.');
      chatCloseHooks?.release();
      await closePublication();
      uninstallRowSource();
      uninstallDetectedPlans();
      uninstallWorkflowChatSealing?.();
      unbindSettingsEnvironment();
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
          chatCloseHooks?.reportUnsaved();
          throw error;
        })),
      seal,
      gitSelections: () => directory?.gitSelections() ?? NO_GIT_SELECTIONS,
      delegationBrokers,
      ...(worker && { worker }),
    };
    checkStartup();
    startupComplete = true;
    timing?.mark('ready');
    startupQuiet();
    const account = cloudAccountModule ? cloudAccount : undefined;
    setImmediate(() => {
      void removalSlots.settled().catch((error: unknown) => {
        DAEMON_PREFERENCE_LOG.error(
          'Earlier worktree removals could not be checked',
          error,
        );
      });
    });
    if (account)
      setImmediate(() => {
        void account.start().catch(() => false);
      });
    if (linearMirror)
      setImmediate(() => {
        if (ownedVault.signal.aborted || stopping) return;
        void clearLinearMirrorAfterReady(linearMirror);
      });
    return running;
  } catch (error) {
    haltRetries();
    endpoint.withdrawn = true;
    startupFailed = true;
    startupQuiet();
    const confirmed = await seal();
    if (options.startupSignal?.aborted) await rollbackStartup();
    options.recordStartupSeal?.(confirmed);
    if (confirmed || !w5) rootPresence?.close();
    else if (rootPresence) uncertainRootPresence.add(rootPresence);
    throw error;
  }
}
