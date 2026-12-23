import { createDaemonChatBundleModule } from './chat-host-bundle';
import {
  createDaemonChatHistoryArchiveModule,
  createDaemonChatHistoryArchiveStorage,
} from './chat-host-history-archive';
import { prepareSplitInputs } from '@canopy/core-runtime/node/github/split-workflow';
import {
  CANOPY_DAEMON_LEASED_PRINCIPAL_ID,
  CODEX_SPEED_HOST_GRANT,
  CatalogPluginCodexCompatResultSchema,
} from '@canopy/protocol/canopy-core';
import { CLIENT_FEATURE_FLAGS } from '@canopy/protocol/feature-flags';
import { createGitHubCredentialLeasePort } from '@canopy/core-runtime/node/git/github-credential-lease';
import type { ChatStateV2Repository } from '@canopy/core-runtime/node/chat/state/services/chat-state-v2-repository';
import { assertDerivedChatStorageConfined } from './chat-host-reads';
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
  type CopilotSealedImportModule,
  createLegacyPatGenerationReader,
  createLegacyCredentialDeletion,
  createOwnedLinearCredentialModule,
  createIntegrationCredentialFamiliesModule,
  createDaemonExecutionSecretReader,
  createMcpServerSecretsVault,
  createVaultExecutionReadModule,
  createVaultFamilyAuthority,
  createVaultFamilySeedModule,
  daemonVaultFamilyRow,
  MCP_SERVER_SECRETS_FAMILY_ROW,
  type McpServerSecretsStore,
  createUserEnvironmentVault,
  createModelGatewayCustody,
  createModelGatewayCustodyFamily,
  type ModelGatewayCustodyFamily,
  LOCAL_MODEL_GATEWAY_FAMILY_ROW,
  MODEL_GATEWAY_FAMILY_ROW,
  createRemoteControlDeviceKeyMirrorFamily,
  daemonVaultFamilyRowForKind,
  GITHUB_PAT_FAMILY_ROW,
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
  CodexGatewayProxyService,
  createDaemonGatewayModelBroker,
  createDaemonGatewayRouteAuthority,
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
  assertCanopyDaemonEndpointFree,
  publishCanopyDaemon,
  readNativeRootIdentity,
  readRecordedWorktreeIds,
  serveCanopyDaemonControlPlane,
  type CanopyControlConnectionIdentity,
  type CanopyControlStreamSession,
  type CanopyLeaseRegistry,
  type CanopyObligationRegistry,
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
} from '@canopy/core-runtime/node/app-advisor';
import { APP_ADVISOR_PROJECT_ID } from '@canopy/protocol/chat-targets';
import {
  createCoreWorkEntryAutoDeleteModule,
  type WorkEntryAutoDeleteStoreDeps,
} from '@canopy/core-runtime/node/work-entries/auto-delete-store';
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
  WORKER_SHARED_ARTIFACT_GRANTS,
  WORKER_AGENT_GRANTS,
  WORKER_GIT_GRANTS,
  CoreWorktreeRepoAddParamsSchema,
  type CanopyCallerDescriptor,
  type CanopyRuntimeDescriptor,
  MUTATION_FENCE_GRANTS,
  MODEL_GATEWAY_CUSTODY_ERROR_CODES,
  REPO_SHADOW_PIN_GRANTS,
} from '@canopy/protocol/canopy-core';
import {
  isLegacyWorkflowArchiveScopeId,
  isWorkflowAssistantScopeId,
  PIPELINE_EDITOR_PROJECT_ID,
} from '@canopy/protocol/chat-targets';
import {
  agentCustodyMode,
  type CanopyDaemonArguments,
  daemonLifetimeMode,
} from './arguments';
import {
  type DaemonLifetimeReport,
  daemonLifetimeService,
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
import type { DaemonBotToolCheck } from './agent-claude-bot-tools';
import { createDaemonBotsApprovalsModule } from './bots-approvals';
import { createDaemonBotsWork } from './bots-work';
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
  VAULT_EXECUTION_READ_MCP_SERVER_GRANT,
  VAULT_SEED_GRANT,
  INSTALLED_ITEM_HOST_GRANT,
} from '@canopy/protocol/canopy-core';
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
import {
  createDaemonApprovalRulesRuntime,
  type DaemonApprovalRuleTiersReader,
  type DaemonClaudeTerminalRuleSource,
} from './approvals';
import {
  createDaemonChatTurnApprovalPort,
  daemonChatTurnApprovalCaller,
  isDaemonChatTurnApprovalCaller,
} from './agent-claude-turn-approval-port';
import { createDaemonTurnStarterReader } from './chat-turn-starter';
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
import type { DaemonHookHostActions } from '@canopy/core-runtime/node/initiated-work/daemon-hook-queue';
import { isQueuedHookPipelineWaiting } from '@canopy/core-runtime/node/initiated-work';
import { CORE_HOOK_QUEUE_GRANTS } from '@canopy/protocol/canopy-core';
import { brandEnvPrefixesFor, createDaemonHookRunsModule } from './hook-runs';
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
  createOrganizationWorkspaceReader,
  daemonAccountMcpRefs,
  daemonCatalogCollections,
  type DaemonDiscoverySelections,
  type InvocableChatList,
  type InvocableChatResolve,
} from './catalog-selection';
import { installWorkspaceClaudeMd } from '@canopy/core-platform/workspace-claude-md-install';
import { createDaemonMcpAccountServices } from './mcp-account-ops';
import { createAccountMcpProxyTransport } from './mcp-account-proxy';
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
import { createDaemonPipelineSharedModule } from './pipeline-shared';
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
  createDaemonPublicationCommentsModule,
  createDaemonPublicationCommentWatchModule,
} from './publication-comments';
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
import { createDaemonChatTransferModule } from './chat-transfer-cloud';
import { createDaemonOrgMemoryFeedbackModule } from './org-memory-feedback';
import { createDaemonExternalProviderPresenceModule } from './external-provider-presence';
import { createDaemonCoworkFolderCheckModule } from './cowork-folder-check';
import { createDaemonCoworkDerivedDirModule } from './cowork-derived-dir';
import { createDaemonCoworkChatProjectModule } from './cowork-chat-project';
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
  CORE_INTEGRATION_MODEL_GATEWAY_CUSTODY_GRANT,
} from '@canopy/protocol/canopy-core';
import { ibmBobUserAgent } from '@canopy/protocol/model-gateway/ibm-bob';
import { createDaemonSourceRepositoryStar } from './integration-source-repository';
import { createDaemonIntegrationCredentialValidate } from './integration-credential-validate';
import { createDaemonModelGatewayCustodyModule } from './integration-model-gateway-custody';
import {
  e2eModelGatewayRequestOrigin,
  gatewayEgressDecision,
  gatewayRouteBlockedByEgress,
} from './model-gateway-egress';
import {
  createModelGatewayProbe,
  type ModelGatewayProbe,
} from './model-gateway-probe';
import { createDaemonCloudAccountSignIn } from './cloud-account-sign-in';
import {
  createDaemonLinearCredentialPresence,
  createDaemonLinearIssuesSearch,
  daemonLinearEgressGuards,
  resolveDaemonLinearSearchEndpoint,
} from './integration-linear-issues-search';
import { createDaemonGitHubCliLeases } from './github-cli-credential';
import { createDaemonGitHubRepositoriesModule } from './integration-github-repositories';
import {
  createDaemonGitHubCliObserver,
  createDaemonIntegrationConnections,
  createDaemonLinearReadPort,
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
import type { DaemonTurnCredentials } from './chat-turn-credentials';
import {
  createDaemonSelfCustody,
  type DaemonSelfCustody,
} from './agent-self-custody';
import type { WorkOwnershipReader } from '@canopy/core-runtime/node/agent/host-requests';
import {
  createDaemonWorkOwnershipReader,
  readSteerOwnerRevision,
} from './daemon-work-ownership';
import { createDaemonClaudeAuthStatusPort } from './provider-auth-claude-status';
import {
  createDaemonRuntimeSetupModule,
  setsProfileVariable,
} from './runtime-setup';
import {
  createAutomationStoreModule,
  type AutomationManageHost,
  type AutomationSchedulerHost,
} from '@canopy/core-runtime/node/automation/module';
import { createAutomationSchedulerHost } from './automation-scheduler-host';
import { createAutomationManageHost } from './automation-manage-host';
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
} from './copilot-pilot';
import { createDaemonGmail } from './bots-gmail';
import { ProviderUsageAuthority } from '@canopy/core-runtime/node/agent/providers';
import { createDaemonAgentUsageLimits } from './agent-usage-limits';
import {
  createDaemonAgentProviderRegistryModule,
  WORKER_AGENT_PROVIDER_REGISTRY_PUBLISHER_GRANTS,
} from './agent-provider-registry';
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
  createDaemonModelGatewayDeviceUse,
  DAEMON_MODEL_GATEWAY_DEVICE_USE_CALLER_GRANTS,
  type DaemonModelGatewayDeviceUse,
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
import { createDaemonSharedMultiRepoCreationsModule } from './shared-multi-repo-creations';
import {
  CORE_WORKSPACE_SPLIT_TEMPORARY_APPROVAL_CALLER_GRANTS,
  createDaemonSplitTemporaryPreviewModule,
} from './split-temporary-preview';
import { createDaemonExistingWorktreeJoinOptionsModule } from './existing-worktree-join-options';
import {
  createDaemonOrgMemberMultiRepoModule,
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
import { createAgentSecretBroker } from './agent-secret-requests';
import { AGENT_SECRET_HOST_GRANT } from '@canopy/protocol/canopy-core';
import { daemonUsageLimitedChats } from './agent-usage-limited-chats';
import {
  CLAUDE_TERMINAL_CALLER_GRANTS,
  createClaudeTerminalModule,
} from './claude-terminal';
import { createDaemonCodexSpeed } from './codex-speed';
import { daemonCodexSeeds } from './agent-codex-reconstruction-seeds';
import { daemonClaudeWorkerRuntime } from './agent-claude-worker-runtime';
import { daemonCommandSpools } from './agent-command-spools';
import {
  createDaemonClaudeWorkerRunner,
  DAEMON_CLAUDE_WORKER_RUNNER_OWNER_GRANTS,
  type DaemonClaudeWorkerRunnerOverrides,
} from './agent-claude-worker-runner';
import { loadClaudeWorkerTranscriptFs } from './claude-worker-transcript-fs';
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
  CORE_PULL_REQUEST_COMMIT_MESSAGES_CALLER_GRANTS,
  createDaemonGitHubCommitMessagesModule,
} from './github-commit-messages';
import type { StructuredHelperService } from '@canopy/core-runtime/node/agent/helpers';
import type { GitRepositoryRead } from '@canopy/core-runtime/node/git/repository-reads';
import {
  CORE_WORKTREE_BRANCH_NAMING_CALLER_GRANTS,
  createDaemonWorktreeBranchNamingModule,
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
  ensurePrivateLockDirectory,
  withOwnerLockFile,
} from '@canopy/core-platform/owner-lock-file';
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
import type { DaemonConnectorReadDecisionDeps } from './connector-read-helper-policy';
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
import { createDaemonRepositoryCreationHost } from './git-repository-creation';
import { createDaemonCloneJobsModule } from './clone-jobs';
import { createDaemonWorktreeActivityModule } from './worktree-activity';
import { createDaemonWorktreeRepoEntriesLister } from './worktree-repo-entries';
import { createDaemonChatResetCheckouts } from './chat-reset-checkouts';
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
import { createDaemonChatModelChangeHooks } from './chat-host-model-change-hooks';
import { createDaemonChatCloseHooks } from './chat-host-close-hooks';
import {
  DAEMON_CHAT_HOST_SEAMS,
  type DaemonChatHostSeams,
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
  DAEMON_CHAT_INGEST_MODULE,
  DAEMON_CHAT_INGEST_PEER_GRANTS,
} from './chat-host-ingest';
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
} from './daemon-parent-delegation';
import { createDaemonDelegationStops } from './daemon-delegation-stop';
import {
  createDaemonDelegationRevocation,
  type DaemonDelegationRevocation,
} from './daemon-delegation-revocation';
import { daemonSubagentPorts } from './subagent-delegations';
import { createDaemonDelegationChildRuns } from './delegation-child-runs';
import { createDaemonAgentTurnModule } from './agent-turn-runs';
import { createDesktopAgentTurns } from './desktop-agent-turns';
import { createApprovalRuleRevisions } from '@canopy/core-runtime/node/agent/approvals';
import {
  createDaemonSignInAttempts,
  DAEMON_SIGN_IN_OWNER_GRANTS,
  type DaemonSignInAttempts,
} from './sign-in-attempts';
import { createDaemonCanopyToolServer } from './canopy-tool-server';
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
} from '@canopy/protocol/canopy-core';
import { createDaemonLiveShareHostModules } from './live-share-host';
import { createDaemonRemoteControlHostModule } from './remote-control-host';
import { createDaemonLiveShareChatSource } from './live-share-transcript-chats';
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
// CAN-9907 L0: core.integration.get/list/resource.list/resource.get, widened likewise.
const INTEGRATION_CONNECTIONS_PEER_GRANTS: Readonly<
  CanopyCallerDescriptor['grants']
> = [CORE_INTEGRATION_CONNECTIONS_PEER_GRANT];
// CAN-9913: widen the session relay grant for the same inference limit.
const SESSION_SNAPSHOT_PEER_GRANTS: Readonly<CanopyCallerDescriptor['grants']> =
  [SESSION_SNAPSHOT_GRANT];
// CAN-9909: widen the speed grant for the same inference limit.
const CODEX_SPEED_PEER_GRANTS: Readonly<CanopyCallerDescriptor['grants']> = [
  CODEX_SPEED_HOST_GRANT,
];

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

const ACCOUNT_PROXY_PEER_GRANTS: Readonly<CanopyCallerDescriptor['grants']> = [
  ...CORE_INTEGRATION_ACCOUNT_PROXY_SESSION_ACCOUNTS_CALLER_GRANTS,
  ACCOUNT_PROXY_DESKTOP_GRANT,
];

/** The grants in first-seen order, each once. */
function uniqueGrants(
  grants: readonly CanopyCallerDescriptor['grants'][number][],
): CanopyCallerDescriptor['grants'] {
  return [...new Set(grants)];
}

/**
 * CAN-10811 security read, the one place the sign-in grant is decided:
 * whether a connection may log the daemon's own Cloud account in and out
 * (`connectWithKey`, `disconnect`, `status.get`). Every same-user token
 * holder that is not a window may: the CLI and any other same-user peer,
 * which the daemon cannot tell apart (interfaceKind is never trust). Mike
 * accepted same-user trust for provisioning and clearing the daemon's
 * credential (q-43 B), for every caller with daemon-controlled access
 * (core-daemon q-73/q-75). Another local user cannot connect (the 0600
 * token), and a held account is replaced only on request. That includes a
 * process in a paired task terminal and whatever it starts: it runs as this
 * user, like any local shell or agent, so it may log in and out. This is the
 * accepted trust model, which the security review (Mike, Nick and Val)
 * confirms before merge, not a Remote Control path.
 *
 * Remote Control stays out (Mike, q-14): today it reaches this computer only
 * through the desktop's tunneled IPC channels and `REMOTE_CORE_OPERATIONS`
 * on the desktop's own dispatcher, and the desktop's daemon client defines
 * none of these operations; none is on a Remote Control allowlist. Open
 * (Val's D1): if an out-of-process Remote Control host, or any forwarder of
 * remote input such as the CAN-10761 relay host, comes to hold an ordinary
 * daemon token, its connection must be excluded here before it connects:
 * its forwarded calls would arrive as its own.
 */
function receivesCloudAccountSignIn({
  window,
}: Pick<CanopyControlConnectionIdentity, 'window'>): boolean {
  return window === null;
}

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
   * desktop's proven peer (CAN-6997), the sign-in one every caller but a
   * window (CAN-10811). Never inferred from interfaceKind.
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
  /**
   * CAN-10597: the AI gateway key custody's peer-only grant, where this
   * daemon composes it. Its lease and reject take the execution read grant.
   */
  modelGatewayCustodyGrants: Readonly<CanopyCallerDescriptor['grants']> = [],
  /**
   * CAN-10813: MCP OAuth sign-in's peer-only grant, where this daemon
   * composes it (S2-3); nothing passes it yet.
   */
  mcpOAuthGrants: Readonly<CanopyCallerDescriptor['grants']> = [],
  /**
   * CAN-10901: `core.vault.executionRead.mcpServer`, where this daemon
   * composes the execution read module; every non-window caller gets it.
   * The owner-proof session (`ownerConnectionCaller`) never does.
   */
  mcpServerExecutionReadGrants: Readonly<CanopyCallerDescriptor['grants']> = [],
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
    // Informational only; an unleased connection has not declared its kind.
    interfaceKind: lease?.interfaceKind ?? 'daemon',
    // Each grant once: several module lists name the same grant, and the
    // caller descriptor holds at most CANOPY_CALLER_MAX_GRANTS
    // (CanopyCallerDescriptorSchema), so
    // duplicates must not crowd out the proven peer's real grants.
    grants: uniqueGrants([
      'core.runtime.read',
      'core.client.manage',
      CORE_CLIENT_WINDOW_GRANTS.issue,
      // D-V6-3: every token holder gets metadata reads, never vault writes.
      'core.vault.read',
      // q-20: every daemon token holder may save integration credentials.
      'core.integration.write',
      // CAN-9913: only the proven, windowless peer supplies live session facts.
      ...(peer && window === null ? SESSION_SNAPSHOT_PEER_GRANTS : []),
      // CAN-9905: Linear issue search for the launching desktop's proven peer.
      ...(peer && window === null
        ? ([
            CORE_INTEGRATION_LINEAR_ISSUES_SEARCH_GRANT,
            LINEAR_CREDENTIAL_WRITE_GRANT,
          ] as const)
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
      // peer. Cleanup also needs the source change's host binding.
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
      // CAN-9907 L0: the four core.integration.* connection/resource reads
      // (GitHub PAT/gh listing, gh auth status, Linear key/previews), only
      // for the launching desktop's proven peer; windows, the CLI, the bridge
      // and other peers never get it even while holding core.integration.read.
      ...(peer && window === null ? INTEGRATION_CONNECTIONS_PEER_GRANTS : []),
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
      // Archive reads and prepared writes require the launching desktop's
      // proven peer. Other peers, windows included, are refused.
      ...archivePeerGrants,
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
      // CAN-9911 L5: the installed-item uninstall and its host channel, the
      // same way: only the launching desktop's proven peer, which answers
      // the host requests. Windows, the relay and Remote Control never.
      ...(peer && window === null
        ? ([INSTALLED_ITEM_HOST_GRANT] as const)
        : []),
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
      // CAN-9910: code-review manual generation and view-open poll scheduling,
      // granted only to the launching desktop's proven peer, never windows.
      ...(peer && window === null ? CORE_REVIEW_WRITE_CALLER_GRANTS : []),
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
      // CAN-10172: a viewer's chats, for the same proven peer's relay
      // transport adapter only.
      ...(peer && window === null
        ? [LIVE_SHARE_TRANSCRIPT_GRANTS.transport]
        : []),
      // CAN-10761: Remote Control set up on a computer without the desktop
      // app, for a caller that is neither a window nor the launching
      // desktop's proven peer: the CLI. The desktop keeps its own Remote
      // Control host in Electron main and never gets it. The owner has its own
      // caller, and every call is lease-bound (route-registry/remote-control).
      ...(!peer && window === null
        ? [CORE_REMOTE_CONTROL_HOST_GRANTS.setup]
        : []),
      // CAN-3166 S14: provider connector reads run on macOS, Linux and Windows
      // for non-window same-user peers; windows never get it. CAN-4706: the
      // saved model harness overrides read the same way, so the desktop CLI
      // reads them through the daemon (one spread, grant union limit).
      // CAN-10901 (q-15, widening q-10 (a)): standalone MCP server values for
      // a CLI Codex or OpenCode step, the same way: every leased non-window
      // connection (the CLI, the bridge, Portal, any token holder), never a
      // window or the owner-proof session, which only settles host requests.
      // Not core.vault.executionRead, which also leases gateway keys.
      ...(window === null
        ? [
            MCP_PROVIDER_CONNECTOR_READ_GRANT,
            CORE_MODEL_HARNESS_ASSIGNMENTS_READ_GRANT,
            ...mcpServerExecutionReadGrants,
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
      // CAN-10597: the gateway custody's reads and writes name every account's
      // gateways, so only the launching desktop's proven peer gets them.
      ...(peer && window === null ? modelGatewayCustodyGrants : []),
      // CAN-10813: MCP OAuth sign-in carries declared secrets and callback
      // codes, so only the launching desktop's proven peer gets it.
      ...(peer && window === null ? mcpOAuthGrants : []),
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
      // CAN-9909: answering secret requests and restarting managed
      // launches, main's peer only.
      ...(peer && window === null ? [AGENT_SECRET_HOST_GRANT] : []),
      // CAN-9909: the usage-limited chats registry, main's peer only.
      ...(peer && window === null ? daemonUsageLimitedChats.callerGrants : []),
      // CAN-9909: Electron main's Claude CLI and Codex app-server PID
      // records; windows, the bridge and other peers never receive it.
      ...(peer && window === null ? CORE_AGENT_PROCESS_PIDS_CALLER_GRANTS : []),
      ...(peer && window === null ? CLAUDE_TERMINAL_CALLER_GRANTS : []),
      ...(peer && window === null ? CODEX_SPEED_PEER_GRANTS : []),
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
      // CAN-9912 L6: commit message generation & task branch naming, proven peer only.
      ...(peer && window === null
        ? CORE_PULL_REQUEST_COMMIT_MESSAGES_CALLER_GRANTS
        : []),
      ...(peer && window === null
        ? CORE_WORKTREE_BRANCH_NAMING_CALLER_GRANTS
        : []),
      // CAN-9912 L6: PR split workflow lock & lifecycle ops, its proven peer only.
      ...(peer && window === null
        ? CORE_PULL_REQUEST_SPLIT_WORKFLOW_CALLER_GRANTS
        : []),
      // CAN-9912 L6: user-only worktree discard describe/execute and project
      // deletion discard describe, launching desktop proven peer only.
      ...(peer && window === null
        ? [
            ...CORE_WORKTREE_DISCARD_DESCRIBE_CALLER_GRANTS,
            ...CORE_WORKTREE_DISCARD_EXECUTE_CALLER_GRANTS,
          ]
        : []),
      // Account proxy session attribution and settings are desktop-peer only.
      ...(peer && window === null ? ACCOUNT_PROXY_PEER_GRANTS : []),
      // CAN-9912 L6: user-only temporary-workspace split destructive approval
      // mint & consume, launching desktop proven peer only.
      ...(peer && window === null
        ? CORE_WORKSPACE_SPLIT_TEMPORARY_APPROVAL_CALLER_GRANTS
        : []),
      // CAN-9912 row 16: live read-only worktree PR status, its proven peer only.
      ...(peer && window === null
        ? CORE_PULL_REQUEST_WORKTREE_STATUS_CALLER_GRANTS
        : []),
      // CAN-9912 L6 row 67: read-only worktree removal source admission, its proven peer only.
      ...(peer && window === null
        ? CORE_WORKTREE_REMOVAL_ADMISSION_CALLER_GRANTS
        : []),
      // CAN-9912: Electron main's external project ledger, its proven peer only.
      ...(peer && window === null
        ? [CORE_WORKSPACE_EXTERNAL_PROJECT_LEDGER_GRANTS.host]
        : []),
      // CAN-9912 L6: Electron main's foreign activity carryover ledger, its proven peer only.
      ...(peer && window === null
        ? [CORE_WORKSPACE_FOREIGN_ACTIVITY_GRANTS.host]
        : []),
      // CAN-9912 L6: personal-to-organization project conversion & status, proven peer only.
      ...(peer && window === null
        ? CORE_WORKSPACE_PERSONAL_UPGRADE_CONVERSION_CALLER_GRANTS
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
      // CAN-9909: the Copilot connection's attempt admission, only for the
      // launching desktop's proven peer, which holds the Copilot credential.
      ...(peer && window === null
        ? [WORKER_AGENT_COPILOT_CONNECTION_GRANT]
        : []),
      // CAN-9909: the provider facts behind worker.agent.provider.list,
      // published only by the launching desktop's proven peer.
      ...(peer && window === null
        ? WORKER_AGENT_PROVIDER_REGISTRY_PUBLISHER_GRANTS
        : []),
      // CAN-9909: the passive usage-limits snapshot behind
      // provider-usage:limits-get, published and read only by the launching
      // desktop's proven peer.
      ...(peer && window === null
        ? [
            WORKER_AGENT_GRANTS.usageRead,
            BOT_GMAIL_GRANT,
            WORKER_AGENT_USAGE_LOCK_GRANT,
            WORKER_AGENT_USAGE_LIMITS_PUBLISH_GRANT,
          ]
        : []),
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
      // CAN-6997: only the launching desktop's proven peer seeds or reads
      // the daemon's Cloud account custody; windows and other peers never do.
      // CAN-10811: the sign-in grant, see receivesCloudAccountSignIn.
      ...cloudAccountGrants.filter((grant) =>
        grant === CLOUD_ACCOUNT_TRUSTED_CONNECTION_GRANT
          ? peer && window === null
          : grant === CLOUD_ACCOUNT_SIGN_IN_GRANT
            ? receivesCloudAccountSignIn({ window })
            : true,
      ),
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
/**
 * CAN-9908 / CAN-9199 L2 T1: the chat transfer list and delete read and
 * delete the account's Cloud session exports, so only the launching
 * desktop's proven peer may call them. Their `core.chat.read` and
 * `core.chat.write` grants alone no longer say so once a composed agent
 * host gives every connection the chat reads (CAN-6995 S7b-1), so each
 * handler also requires the peer-only Cloud account marker (CAN-6997).
 */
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
                  : // An unscoped retry snapshot reads every scope: only the
                    // proven desktop peer's all-scope marker admits it.
                    name === 'core.chat.transientRetry.snapshot.get' &&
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
                        // Workspace-only reads: their schemas take no worktree.
                        name === 'core.chat.locate' ||
                          name === 'core.chat.history.archive.get',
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

/** Why a subagent admission was refused: the error's kind only, never its text. */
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

/**
 * The daemon owner's caller (CAN-5771): only a connection that proved the
 * owner secret its launcher handed this daemon on stdin. It settles host
 * requests and nothing else, so it holds only runtime reads, its own lease
 * and, where the daemon serves workflows, `worker.pipeline.host`.
 */
export function ownerConnectionCaller(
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
      // A Bot's work record: the owner sets who made each change.
      ...CORE_BOTS_WORK_OWNER_GRANTS,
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
  // CAN-9912: multi-repo worktree repo membership add/remove, peer only.
  ...W5_HOSTED_WORKTREE_REPO_MEMBERSHIP_OPERATIONS,
  // CAN-10304: worktree create, the peer only.
  ...W5_HOSTED_WORKTREE_CREATE_OPERATIONS,
  // Publication of a retained worktree under the desktop's removal lock.
  'core.worktree.archive',
  'core.worktree.delete',
  ...DAEMON_WORKTREE_SETUP_OPERATIONS,
  // CAN-9912 D3-3a: owner only, under its own grant core.worktree.write lacks.
  ...destructiveJournal.W5_DESTRUCTIVE_JOURNAL_WRITE_OPERATIONS,
  // CAN-9910: worktree summary refresh, schedule, and cancel, proven desktop peer only.
  'core.worktree.summary.refresh',
  'core.worktree.summary.schedule',
  'core.worktree.summary.cancel',
  // CAN-9912 L6: user-only worktree discard describe and execute (own grants,
  // proven desktop peer only; execute needs a leased W5 effect session).
  'core.worktree.discard.describe',
  'core.worktree.discard',
  // CAN-9912 L6: automatic task branch naming, proven desktop peer only (guarded via core.worktree.branch.rename).
  'core.worktree.branchNaming.run',
  // CAN-9912: reviewed worktree archive recovery, proven desktop peer only.
  ...CORE_WORKTREE_RECOVERY_INSTRUCTION_OPERATIONS,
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

// Select only the admission policy. The serialized guard still queues and
// dispatches the original operation, probing this fence before and after the
// wait. A rollback names the add's own checkout and passes exactly the same
// sibling holds (CAN-10194). Prune, like branch deletion, touches shared Git
// state without naming a checkout and must pass every fence.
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

// A bare worktree grant cannot clean up a checkout. Only a source change
// with its own repository projection sends these writes.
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
  /** The daemon's reach for worktree repo membership add/remove (CAN-9912). */
  worktreeRepoMembership?: W5HostedWorktreeRepoMembershipReach,
  /** The daemon's reach for workspace source repository initialization (CAN-9912). */
  sourceRepoInit?: W5HostedSourceRepoInitReach,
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
          // CAN-9907 L0 D1: the organization project setup's bound
          // single-repo and multi-repo creates, for the desktop peer.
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
          // CAN-9912: the worktree update and move, retention and Cowork
          // settings saves, past the same fence.
          createW5HostedWorktreeSettingsModule({
            temporaryProjects: daemonRepositorySelectionOptions({
              dataRoot,
              os,
              normalizer: desktopSharedWorkspaceConfigNormalizer,
              git,
              gitProbeTimeoutMs: GIT_PROBE_TIMEOUT_MS,
            }),
            sidebarGroupHost: daemonSidebarGroups(dataRoot),
            // CAN-9912 L6 W5: the Work Entry list, reorder and update.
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
          // CAN-9912: temporary workspace split preview, read-only.
          createDaemonSplitTemporaryPreviewModule({
            dataRoot,
            os,
            normalizer: desktopSharedWorkspaceConfigNormalizer,
            git,
            gitProbeTimeoutMs: GIT_PROBE_TIMEOUT_MS,
          }),
          // CAN-9912: existing worktree join options, read-only.
          createDaemonExistingWorktreeJoinOptionsModule({
            dataRoot,
            os,
            normalizer: desktopSharedWorkspaceConfigNormalizer,
            git,
            gitProbeTimeoutMs: GIT_PROBE_TIMEOUT_MS,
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

/**
 * CAN-4513 P9-S1b: what trusted composition supplies for the sealed Copilot
 * import and its vault pilot (CAN-10637). Never an RPC grant, environment
 * variable or runtime flag. The selection receipt and the pilot journal's
 * initialization are the daemon's own (q-4 b): the receipt writes the
 * daemon's preferences document, and the daemon reads main's handoff fence.
 */
export interface DaemonCopilotSealedImportComposition {
  /** Main's build identity; `build` is provenance only, never admission. */
  readonly identity: Parameters<
    typeof createCopilotSealedImport
  >[0]['identity'];
  /** The pilot's provider side (P9-C2 supplies the production sources). */
  readonly runtime: DaemonCopilotPilotRuntime;
  /** Observes the published grant head, after the pilot reopens. */
  readonly published?: (head: CopilotGrantHead) => void;
  /** Observes the pilot's recipient admission closing while an import publishes. */
  readonly closeAdmission?: () => void;
  /** Receives the composed pilot once, when the first request opens it. */
  readonly pilot?: (handle: DaemonCopilotPilotHandle) => void;
}

/** The compiled per-OS table's shape (`@canopy/core-platform`). */
export type CopilotSealedImportSwitchTable = Readonly<
  Partial<Record<NodeJS.Platform, boolean>>
>;

/**
 * CAN-4513 P9-S1b: whether this daemon composes the sealed Copilot import:
 * only with trusted composition, and only where the table's entry for this
 * OS is literally `true`. The table is the compiled one unless a test
 * replaces it.
 */
export function copilotSealedImportComposed(
  os: NodeJS.Platform,
  composition: DaemonCopilotSealedImportComposition | undefined,
  table: CopilotSealedImportSwitchTable = COPILOT_SEALED_IMPORT_SWITCH,
): composition is DaemonCopilotSealedImportComposition {
  if (!composition) return false;
  return Object.prototype.hasOwnProperty.call(table, os) && table[os] === true;
}

export interface StartCanopyDaemonOptions extends CanopyDaemonArguments {
  /** Injected only when this daemon can authorize brokered model calls. */
  readonly brokeredHelpers?: Omit<BrokeredHelperBinding, 'dataRoot'>;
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
  /** Optional test seams for framed daemon tests of commit-messages and branch-naming (CAN-9912). */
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
  /** Optional test seams for Home and Worktree environment discovery (CAN-9912). */
  readonly homeEnvironmentDiscoveryTesting?: DaemonHomeEnvironmentDiscoveryTesting;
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
  /**
   * CAN-10597: main's AI gateway key file in its read order,
   * `<secure>/model-gateway-credentials.json` then
   * `<dataRoot>/model-gateway-credentials.json`, and the device gateway's
   * `<secure>/local-model-gateway.json`: the seed generations' sources.
   */
  readonly legacyModelGatewayPaths?: readonly string[];
  readonly legacyLocalModelGatewayPaths?: readonly string[];
  /** Test seam (CAN-10597): the gateway key probe the save sends. */
  readonly modelGatewayProbe?: ModelGatewayProbe;
  /** Test seam: custom Bot storage guard for work entry auto-delete (CAN-9905). */
  readonly workEntryAutoDeleteBotGuard?: (
    workspaceId: string,
    targets: readonly string[],
  ) => Promise<void>;
  /** Test seam: wraps `lstat` during work entry auto-delete confinement checks (CAN-9905). */
  readonly workEntryAutoDeleteConfinementLstat?: WorkEntryAutoDeleteStoreDeps['confinementLstat'];
  /** Test seam: wraps `rename` during work entry auto-delete atomic install (CAN-9905). */
  readonly workEntryAutoDeleteRenameFile?: WorkEntryAutoDeleteStoreDeps['renameFile'];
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
  /** Test seam (CAN-10760): what `daemon` custody composed. */
  readonly agentCustodyTesting?: {
    readonly composed?: (composed: {
      readonly turnCredentials: DaemonTurnCredentials;
      /** Whether the agent worker's own host holds it, not the fallback. */
      readonly agentWorker: boolean;
    }) => void;
  };
  /** Test seam: deterministic Claude auth prober for `core.providerAuth.claude.status`. */
  readonly providerAuthClaudeStatus?: CoreProviderAuthClaudeStatusPort;
  readonly providerAuthCodexStatus?: CoreProviderAuthStatusPort;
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
  /** Test seam (CAN-10304): wraps the recorded Git hosts worktree create reads. */
  readonly wrapWorktreeCreateGitHosts?: (
    hosts: DaemonWorktreeCreateReach['git'],
  ) => DaemonWorktreeCreateReach['git'];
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
   * Trusted composition only (CAN-10581 M-1b): composes the `mcp-server`
   * vault family, so the MCP server repository keeps its document and the
   * wire execution read serves `stored-secret` `mcp.server` from it. Scoped
   * to that family. Defaults on; tests turn it off.
   */
  readonly mcpServerSecrets?: boolean;
  /**
   * Trusted composition only (CAN-10761): composes the
   * `remote-control-host-key` vault family and `core.remoteControl.host.*`,
   * Remote Control set up through the CLI. Scoped to that family. Defaults
   * on; tests turn it off.
   */
  readonly remoteControlHost?: boolean;
  /**
   * Trusted composition only (CAN-4513 P9-S1b, CAN-10637): the sealed
   * Copilot import and its vault pilot. Both are composed only when this is
   * supplied and the compiled `COPILOT_SEALED_IMPORT_SWITCH` entry for this
   * OS is on (every entry ships off); without it nothing Copilot is composed.
   */
  readonly copilotSealedImport?: DaemonCopilotSealedImportComposition;
  /**
   * Trusted test composition only (CAN-4513 P9-S1b): replaces the compiled
   * per-OS table, so goldens can compose the import on a switched-off build.
   * Main never supplies it; production reads only the compiled table that
   * `qualify:copilot-vault-pilot` checks.
   */
  readonly copilotSealedImportTestSwitch?: CopilotSealedImportSwitchTable;
  /**
   * Trusted test composition only (CAN-10637): the Copilot authority's
   * `processLifetime`, a token standing for a new process. Stop quiesces the
   * pilot's vault family for this whole process, so a golden restarting the
   * daemon in one Jest process needs it. Main never supplies it.
   */
  readonly copilotPilotTestProcess?: object;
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
  /**
   * Trusted test composition only (CAN-9912 L6): ownership rows and host ports
   * for `core.workspace.personalUpgrade.{status,convert}`. Production reads
   * compiled `STORAGE_OWNERSHIP`, which assigns `personal_organization_upgrade`
   * to `daemon`.
   */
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
  /**
   * Trusted test composition only (CAN-9912): ownership rows and cleanup ports
   * for `core.archive.container.delete`. Production reads compiled
   * `STORAGE_OWNERSHIP`, which keeps `archived_containers` legacy until the
   * owner flip, `#14621`, and `#12932` land.
   */
  readonly archiveDelete?: Omit<
    DaemonArchiveDeleteOptions,
    'dataRoot' | 'authorityId'
  >;
  /**
   * Trusted test composition only (CAN-9912 L6): ownership rows and host ports
   * for `core.workspace.sharedMultiRepo.create`. Production uses compiled ownership.
   */
  readonly sharedMultiRepoCreate?: Partial<
    Pick<
      DaemonSharedMultiRepoCreateOptions,
      'ownership' | 'readDeviceId' | 'setup' | 'now' | 'reportError'
    >
  >;
  /**
   * Trusted test composition only (CAN-9912 L6): optional overrides for
   * `core.worktree.discard.describe`, `core.workspace.delete.discard.describe`,
   * and ownership-gated `core.worktree.discard`. Production reads compiled
   * `STORAGE_OWNERSHIP`. A leased W5 effect session is required for removal.
   */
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
  /**
   * Trusted test composition only (CAN-9912): ownership rows and effect ports
   * for `core.worktree.recovery.{list,resolve,finish,setAside}`. Production
   * reads compiled `STORAGE_OWNERSHIP`, which keeps `archive_recovery_receipts`
   * and `w5_quarantined_lifecycles` legacy until ownership flips.
   */
  readonly worktreeRecovery?: Omit<DaemonWorktreeRecoveryOptions, 'dataRoot'>;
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
   * Trusted test composition only (CAN-9912): ownership rows and restore ports
   * for `core.archive.container.{update,restore}`. Production reads compiled
   * `STORAGE_OWNERSHIP`, which keeps `archived_containers` legacy until the
   * owner flip lands.
   */
  readonly archiveWrites?: {
    readonly ownership?: readonly StorageOwnershipRow[];
    readonly now?: () => number;
    readonly restoreEffects?: DaemonArchiveRestoreEffectPort;
    readonly readWorktreeListRevision?: (
      workspaceId: string,
    ) => Promise<number | null>;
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
  readonly antigravityModelsProbe?: DaemonAntigravityRuntimeOptions['probeModels'];
  readonly antigravityModelsResolveExecutable?: DaemonAntigravityRuntimeOptions['resolveExecutable'];
  readonly orgMemberMultiRepo?: DaemonOrgMemberMultiRepoHostOverrides;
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

/** Seal's bound on a revoked Copilot use probe, as stop's settle wait. */
const COPILOT_PROBE_SETTLE_MS = PREFERENCE_STOP_SETTLE_MS;

/**
 * How long a forced MCP removal waits for preference saves to open (CAN-9911).
 * The start already gave them PREFERENCE_ACTIVATION_READINESS_MS (1 s), and
 * they normally take under 0.1 s; the slowest start seen took 1.5 s. 5 s
 * covers a slow disk several times over. Longer would not help a deferred
 * takeover, which is retried at most every 10 s, and the person watches a
 * busy dialog meanwhile.
 */
const MCP_REMOVAL_SAVES_WAIT_MS = 5_000;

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
  // CAN-10787: a service daemon starts vacant, so any later desktop can claim
  // it; a handed-off owner would hold it. Refused before anything is written.
  if (
    options.lifetime === 'service' &&
    (options.ownerSecret || options.ownerProcess)
  )
    throw new Error('A service daemon starts without an owner handoff.');
  const agentCustody = agentCustodyMode(options);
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
  // CAN-10760: `daemon` custody is for a start with no app. One that holds an
  // owner secret has an app to ask. It starts on every OS; off Linux each
  // Claude turn is refused instead (`requireLiveLoginFile`).
  if (agentCustody === 'daemon') {
    if (options.ownerSecret)
      throw new Error('Daemon agent custody takes no app as its owner.');
    if (options.splitWorker)
      throw new Error('Daemon agent custody takes no split worker.');
  }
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
  let reviewControl:
    | ReturnType<typeof createDaemonReviewControlModule>
    | undefined;
  let homeUserEnvInjector: UserEnvironmentInjectorPort | undefined;
  let homeGithubPatAuthority: VaultFamilyAuthority | undefined;
  let homeCodexLauncher: ProviderLaunchPort | undefined;
  // CAN-5865 L10: gated on platform, not flavor: CI and the runner build dev.
  const windowsDeviceKeySeed =
    os === 'win32' || options.windowsDeviceKeySeed === true;
  const workflowVaultKeysSeed = options.workflowVaultKeysSeed !== false;
  const mcpServerSecretsSelected = options.mcpServerSecrets !== false;
  const remoteControlHostSelected = options.remoteControlHost !== false;
  const preferenceSelection = selectPreferences(options);
  // CAN-4513 P9-S1b: off on every OS until its P9-E switch PR. Without the
  // daemon's preferences document (split worker) the selection receipt has
  // no writer, so nothing Copilot is offered.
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
  // CAN-10637: the one pilot over the one pilot state the vault issues.
  let copilotPilot:
    | Promise<{
        readonly state: CopilotPilotState;
        readonly handle: DaemonCopilotPilotHandle;
      }>
    | undefined;
  let copilotPilotHandle: DaemonCopilotPilotHandle | undefined;
  let copilotPilotStopped = false;
  let executionReadModule: RuntimeModule | undefined;
  // CAN-10597: the gateway key custody's operations, peer-only but the save.
  let modelGatewayCustodyModule: RuntimeModule | undefined;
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
    copilotImport?.stop();
    copilotPilotStopped = true;
    const copilotProbeSettled = copilotPilotHandle?.stop();
    // Quiesce before close, as main's shutdown does: it drains a refresh in
    // flight (at most 2 s), whose successor GitHub can't issue again, into
    // the vault.
    const copilotDrained = copilotPilotHandle?.pilot.quiesce();
    copilotPilotHandle?.pilot.close();
    native?.closeAdmission();
    // Runtime shutdown drains account refresh in phase 4 and releases broker
    // routes in phase 6; this covers a startup that never reached them.
    // Disposal is idempotent.
    const accountDisposal = cloudAccount?.dispose();
    // The use probe and a refresh write into the vault, so both settle first,
    // each bounded; neither waits for the startup's quiet.
    const copilotSettled =
      copilotDrained &&
      Promise.all([
        copilotProbeSettled &&
          settlesWithin(copilotProbeSettled, COPILOT_PROBE_SETTLE_MS),
        copilotDrained,
      ]);
    // Abort opening at once (synchronously without a pilot); disposal keeps
    // submitted initialization alive.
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
      else if (cancellingStartup) await stopAfterStartup?.();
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
    const revisions = createApprovalRuleRevisions();
    let uninstallChatPorts: (() => void) | undefined;
    try {
      uninstallChatPorts = installDaemonChatHostPorts({
        markChatApprovalStateChanged: revisions.markChatApprovalStateChanged,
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
        // No workspace exists yet. The owner must be ready and each write
        // serializes on its reserved directory. The worker verifies emptiness.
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
      if (operation === 'core.worktree.repo.add') {
        // Hold the add's fence from placeholder cleanup through the W5 row
        // update or rollback. The nested Git instruction takes the repository
        // queue itself, so taking the queue here would deadlock.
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
        // CAN-10637: only where the compiled per-OS Copilot switch is on.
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
    // CAN-4109: daemon credential writes, like desktop saves, end the
    // daemon's cached pull request reads.
    homeGithubPatAuthority = githubCredentials;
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
    const personalUpgradeResumeRef: { trigger?: () => void } = {};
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
      // Independent client sign-in stays local; only selected composition
      // constructs daemon custody and serves the account operations.
      cloudAccountModule = composed.module;
    }
    const linearGeneration = createLegacyPatGenerationReader({
      identity: credentialIdentity,
      paths: options.legacyLinearPaths ?? [],
    });
    // Every Linear consumer below composes the active family's authority.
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
    // CAN-10736: the owned row never reads an older build's mirror copy, so
    // clear it once per start, after readiness, in the mirror's queue. A
    // vault that didn't open, an unbound identity or a stop stays quiet (the
    // next start retries); a custody or storage failure still warns.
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
      } catch {
        // A reporting failure never reaches the daemon.
      }
    };
    const integrationLinearCredentialSave = linearMirror
      ? createOwnedLinearCredentialModule({
          identity: credentialIdentity,
          authority: linearCredentials,
          mirror: linearMirror,
          deletion: linearDeletion,
          // Content-free: the save already landed; cleanup retries itself.
          onCleanupIncomplete: (step, outcome) =>
            DAEMON_PREFERENCE_LOG.warn('Linear credential cleanup', {
              step,
              outcome,
            }),
        })
      : undefined;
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
    let uninstallWorkflowChatSealing: (() => void) | undefined;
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
      const workflowSealer = createDaemonWorkflowRecordSealer({
        authority: workflowKeysAuthority,
        conflicts,
      });
      // CAN-6995: the first daemon workflow writer, the workflow Library
      // archive (core.chat.scope.workflowArchive), seals and opens workflow
      // assistant chat records with this vault copy. The keys never cross the
      // wire; only the daemon that holds the chat ports installs it.
      if (uninstallChatPorts) {
        uninstallWorkflowChatSealing =
          installDaemonWorkflowChatSealing(workflowSealer);
        undo.push(() => Promise.resolve(uninstallWorkflowChatSealing?.()));
      }
      options.workflowVaultKeys?.composed?.(workflowSealer);
    }
    // Lane 4 (CAN-9910) wires these into its launches and execution reader.
    homeUserEnvInjector = userEnvironmentVault.injector;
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
          // Off the seed's reply, after `committed` or `unchanged`: main
          // seeds on every attach, so a failed deletion retries there. Only
          // the held copy of this exact import authorizes deleting its file.
          async afterImport(generation): Promise<void> {
            if (!linearMirror) return;
            if (!(await linearCredentials.importedFrom(generation))) return;
            const warn = (step: 'mirror' | 'legacy', outcome: string): void =>
              DAEMON_PREFERENCE_LOG.warn('Linear credential cleanup', {
                step,
                outcome,
              });
            // Same order as a save: the mirror copy first, then the file it
            // was fenced to. A mirror failure leaves both for the next seed.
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
    // CAN-10581 M-1b: the MCP server secrets document, kept by the MCP
    // server repository below, only where the daemon's flag selects it.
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
    // CAN-10761: Remote Control set up through the CLI, its key in the
    // owned `remote-control-host-key` family, only where composition
    // selects it.
    const remoteControlHostRow =
      daemonVaultFamilyRow(
        REMOTE_CONTROL_HOST_KEY_FAMILY_ROW.family,
        options.vaultFamilyRows,
      ) ?? REMOTE_CONTROL_HOST_KEY_FAMILY_ROW;
    // A pending pairing keeps the daemon up; bound once the control plane serves.
    const remoteControlHostObligations: {
      current?: Pick<CanopyObligationRegistry, 'hold'>;
    } = {};
    // Bound below once the control plane serves; until then no lease is
    // current, so the module refuses any change.
    const remoteControlHostLeases: {
      current?: Pick<CanopyLeaseRegistry, 'holder'>;
    } = {};
    const remoteControlHostModule = remoteControlHostSelected
      ? createDaemonRemoteControlHostModule({
          dataRoot: canonicalDataRoot,
          secureFiles: platform.secureFiles,
          os: platform.os,
          leases: remoteControlHostLeases,
          obligations: remoteControlHostObligations,
          row: remoteControlHostRow,
          identity: credentialIdentity,
          repository: () => ownedVault.repository(),
          probeKeyIfDue: () => ownedVault.probeKeyIfDue(),
          writer: () => ownedVault.writer(remoteControlHostRow.family),
          journal: () => ownedVault.familyJournal(remoteControlHostRow.family),
        })
      : undefined;
    // CAN-10597 (G-1): the AI gateway key custody over its two owned
    // families, one queue for both and their seeds. Composed in production
    // but inert: both rows are reserved, so every operation answers
    // notServed and the seed module skips both families, until G-2.
    const gatewayRow = (family: string): DaemonVaultFamilyRow | undefined =>
      options.vaultFamilyRows?.find((row) => row.family === family);
    // Each family's authority and custody put share its one writer and journal.
    const gatewayFamily = (
      row: DaemonVaultFamilyRow,
      paths: readonly string[],
    ): ModelGatewayCustodyFamily =>
      createModelGatewayCustodyFamily({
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
    const gatewayCloudAccount = cloudAccount?.authority;
    const modelGatewayCustody = createModelGatewayCustody({
      account: gatewayFamily(
        gatewayRow(MODEL_GATEWAY_FAMILY_ROW.family) ?? MODEL_GATEWAY_FAMILY_ROW,
        options.legacyModelGatewayPaths ?? [],
      ),
      device: gatewayFamily(
        gatewayRow(LOCAL_MODEL_GATEWAY_FAMILY_ROW.family) ??
          LOCAL_MODEL_GATEWAY_FAMILY_ROW,
        options.legacyLocalModelGatewayPaths ?? [],
      ),
      // Read-only: the custody never writes the cloud-account family. A
      // daemon without its own account reads as signed out.
      cloudAccount: {
        read: () =>
          gatewayCloudAccount
            ? gatewayCloudAccount.read()
            : Promise.resolve({ kind: 'inactive' }),
      },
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
      // CAN-10598 (G-2a): main's gateway egress sources.
      blockedByEgress: (baseUrl) =>
        gatewayEgressDecision(baseUrl, {
          dataRoot: canonicalDataRoot,
          egressPolicy: gatewayEgress,
          serverBaseUrl: options.cloudAccount?.cloud?.baseUrl ?? null,
        }),
    });
    // CAN-10293: the generic family seed. A family joins with its active
    // `wire.op: 'family'` row, authority and legacy generation: the
    // environments (CAN-10295) and, on Windows, the device key (CAN-5865).
    // CAN-10597's two gateway families join through their custody's queue.
    const familySeed = createVaultFamilySeedModule({
      identity: credentialIdentity,
      families: [
        userEnvironmentVault.family,
        ...(deviceKeyMirror ? [deviceKeyMirror] : []),
        ...(workflowVaultKeys ? [workflowVaultKeys] : []),
        ...modelGatewayCustody.seedFamilies(),
      ],
    });
    familySeedModule = familySeed;
    // CAN-4513 P9-S1b: the sealed Copilot import, only where the switch is
    // on. It reads main's legacy file's generation itself, and only a live
    // spawn epoch opens the seal. CAN-10637: the vault pilot composes over
    // the same pilot state, and the daemon's preferences document holds the
    // selection receipt (q-4 b).
    if (copilotImportComposition) {
      const composition = copilotImportComposition;
      const selection = createCopilotSelectionReceipt(
        daemonCopilotSelectionRepository(() => preferenceDocument),
      );
      const initialization = daemonCopilotPilotInitialization(
        canonicalDataRoot,
        platform.secureFiles,
      );
      let imported: ReturnType<typeof createCopilotSealedImport> | undefined;
      const pilotFor = (): NonNullable<typeof copilotPilot> =>
        (copilotPilot ??= (async () => {
          const state = await ownedVault.copilotPilotState(
            await initialization(),
          );
          // No await between: a journal composes into one pilot only.
          const handle = composeDaemonCopilotPilot({
            state,
            repository: () => ownedVault.repository(),
            probeKeyIfDue: () => ownedVault.probeKeyIfDue(),
            selection,
            ...(options.copilotPilotTestProcess && {
              processLifetime: options.copilotPilotTestProcess,
            }),
            runtime: composition.runtime,
            current: () => imported?.current() === true,
          });
          copilotPilotHandle = handle;
          // Composed after stop or seal began: it never opens.
          if (copilotPilotStopped) void handle.stop();
          // The vault issues its pilot state once: an observer's failure
          // must not reach the catch below and drop the composed pilot.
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
      copilotImport = createCopilotSealedImportModule({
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
              // The use probe runs behind the reply; a later recover retries it.
              handle.published();
              composition.published?.(head);
            },
            closeAdmission: () => {
              handle.pilot.revoke();
              composition.closeAdmission?.();
            },
          });
          return imported;
        },
      });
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
      // CAN-8679: no PostHog in the daemon; the reclaim shows in its log.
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
      // CAN-10762: a live daemon released its claim, so this start can hold
      // it. Refused here, not only at publication, or this daemon's services
      // would first act on the live daemon's chats.
      await assertCanopyDaemonEndpointFree({
        dataRoot: canonicalDataRoot,
        platform,
        claims,
        claimHandle: claim.current,
        recoveredEndpointBind: claim.recovered?.endpointBound === true,
        signal: options.startupSignal,
      });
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
    // CAN-9907 L0: the core.integration connection and resource reads.
    let integrationConnections: RuntimeModule | undefined;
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
    const packageInstallWriter =
      createDaemonPipelinePackageInstallWriter(canonicalDataRoot);
    const pipelinePackages = createDaemonPipelinePackagesModule({
      dataRoot: canonicalDataRoot,
      environment: options.environment,
      installWriter: packageInstallWriter,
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
    // CAN-9912 L6: a Cowork workspace's derived folder, the workspace_derived writer.
    let coworkDerivedDir: RuntimeModule | undefined;
    let coworkChatProject: RuntimeModule | undefined;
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
    // Prepared commands share the storage lock and revision checks with
    // retention and discard. A fully activated host instead supplies the
    // lifecycle ports below. Never expose an unprepared production delete.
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
    // CAN-9910 s20v2: an archived container's pipeline executions,
    // read-only over main's archive, on the list's core.archive.read grant.
    const archiveExecutionReads = createDaemonArchiveExecutionReadsModule({
      dataRoot: canonicalDataRoot,
      windowsFs: os === 'win32' ? windowsConfinedFs(os, nativePath) : undefined,
    });
    // The standalone restore and update host needs full writer ownership.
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
    // CAN-9912: archived container permanent deletion; composed only once
    // compiled ownership (or test injection) assigns archived_containers to
    // daemon AND both the deleteEffects cleanup/ledger port and the
    // isRestoreInProgress exclusion port are attached, so flipping ownership
    // alone can never delete containers without legacy cleanup/fencing.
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
    // A v2 desktop owner can recover a lost lifecycle session. The desktop
    // holds browser/chat retirement, while the daemon commits the registry.
    // A service daemon's claimant is that owner; core.workEntry.write stays
    // peer-only, so a vacant daemon serves it to nobody.
    const desktopWorkEntryLifecycle =
      ((options.ownerProcess && options.ownerSecret) ||
        options.lifetime === 'service') &&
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
    // CAN-6995: the agent host's repository once the selection hands chats
    // to this daemon; unset while Electron main owns them.
    let ownedChatRepository:
      | (() => ChatStateV2Repository | undefined)
      | undefined;
    // CAN-9905 LG-3b1/LG-3b2: the Ledger lifecycle, session-end sweep and
    // sync run here too, sync over the daemon's own cloud custody (R4);
    // main's participants and sync controls arrive as operations.
    const ledgerLifecycle = createDaemonLedgerLifecycle(ledgerHost, {
      ask: ledgerService.ask,
      // CAN-6995: set below once the agent host selection hands chats here.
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
          const { tabsFile } = await repository.getState({
            projectId,
            worktreeId,
          });
          // The fields the Ledger's actor directory reads, as main's answer.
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
      {
        secureFiles: platform.secureFiles,
        curatedCatalog: curatedMcpCatalog,
        ...(mcpServerSecrets && { secrets: mcpServerSecrets }),
      },
    );
    // CAN-10238 CF-0r: lease-bound; answers custodyLegacy until a row is
    // owned. CAN-9905: the owned Linear row is active and served.
    // CAN-10581 M-1b: `stored-secret` `mcp.server` reads the server files
    // merged with the `mcp-server` document; the client secret never.
    const executionSecretsModule = createVaultExecutionReadModule({
      ...(options.vaultFamilyRows && { rows: options.vaultFamilyRows }),
      families: [linearExecutionSource],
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
    // CAN-9912: workspace navigation context. CAN-10242: an MCP delete
    // re-checks its caller's scope against it at its commit.
    const workspaceContext = createCoreWorkspaceContextModule({
      dataRoot: canonicalDataRoot,
      os: platform.os,
    });
    const workspaceContextStore = workspaceContextStoreOf(workspaceContext);
    // CAN-10372: account-handler probes, status and tools discovery reach
    // the Cloud MCP proxy on the daemon's own credential, reading connections
    // through the mcpAccount module (status from its cache, probes fresh).
    // A proxy 401 never evicts the
    // credential (D-custody exception to CAN-6997). Local-only builds have
    // no Cloud, so no transport or port is composed.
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
    });
    const mcpServers = mcpServerStore.module;
    // CAN-9909: managed delegation control & proven-owner reverse host-request channel.
    // CAN-6995 S6c: only where the rows hand the daemon every agent namespace.
    const agentSecrets = createAgentSecretBroker();
    let agentHost: DaemonAgentHost | undefined;
    // CAN-9909 B5a: the live-child revocation watcher; stop() ends it.
    let delegationRevocation: DaemonDelegationRevocation | undefined;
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
      ...(options.agentHost?.ownership !== undefined && {
        ownership: options.agentHost.ownership,
      }),
      // CAN-9909: a user's Stop reaches the daemon's own children; any other
      // delegate still goes to the connected desktop owner.
      localRuntime: createDaemonDelegationStops(delegationBrokers),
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
    // CAN-9910: the share pickers' organization and team lists and the
    // cloud runs availability, on the same Cloud custody.
    const pipelineShareTargets =
      cloudAccount && options.cloudAccount?.cloud
        ? createDaemonPipelineShareTargetsModule({
            // The reads record their own 401s, against the leased generation.
            reads: createDaemonShareTargetReads(
              cloudAccount,
              options.cloudAccount.cloud,
            ),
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
              // CAN-9910 W623: `pipelines:shared-update-impact`.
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
    const collectionReceipts = new CollectionReceiptChannel(canonicalDataRoot);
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
    // CAN-9905: candidate Linear token, Cloud and gateway key probes. Store nothing.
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
          // CAN-10598 (G-2c, KB #8225): re-pointed at the custody, which
          // answers only once its rows are served.
          custody: {
            served: modelGatewayCustody.served,
            authorize: (input) => modelGatewayCustody.authorize(input),
            readDevice: () => modelGatewayCustody.readDevice(),
            probe: (params, context) => {
              const probe =
                modelGatewayCustodyModule?.handlers.instructions[
                  'core.integration.modelGateway.credential.probe'
                ];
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
    // CAN-9905: every Cloud request of the desktop's sign-in.
    const cloudAccountSignIn = createDaemonCloudAccountSignIn({
      cloud: options.cloudAccount?.cloud ?? null,
      dataRoot: canonicalDataRoot,
      egressPolicy: createDaemonEgressPolicy(),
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
    // CAN-10760: `daemon` custody checks the Claude login with this read too.
    const claudeAuthStatus =
      options.providerAuthClaudeStatus ??
      createDaemonClaudeAuthStatusPort({
        os: platform.os,
        brandEnvPrefixes: brandEnvPrefixesFor(options.brandId),
        userEnvironment,
        userEnvironmentInjector: userEnvironmentVault.injector,
      });
    const providerAuth = createCoreProviderAuthModule({
      machine: providerAuthState,
      codexStatus:
        options.providerAuthCodexStatus ??
        createDaemonCodexAuthStatusPort({
          os: platform.os,
          environment: options.environment,
          dataRoot: canonicalDataRoot,
          launcher: () => homeCodexLauncher,
          userEnvironmentInjector: userEnvironmentVault.injector,
        }),
      claudeStatus: claudeAuthStatus,
    });
    // CAN-10778: what `daemon status` reports this daemon still needs.
    const runtimeSetup = createDaemonRuntimeSetupModule({
      vault: ownedVault,
      // A build with no Cloud (local-only) holds no account to log in to.
      cloudAccount: () =>
        options.cloudAccount?.cloud ? cloudAccount?.authority : undefined,
      // Each from the environment its status port's probe runs under.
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
    // CAN-9911: sole-owner capability & pipeline package analysis registry and
    // Cloud upload commit under the daemon's own Cloud account authority.
    const packageAnalysis = createDaemonPackageAnalysisModule({
      // CAN-9911: Collection and shared plugin reference analysis over the
      // daemon's own inventory, plugins cache and dismissals store.
      subject: {
        dataRoot: canonicalDataRoot,
        platform: platform.os,
        inventory: invocableInventory.module,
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
    // daemon registers, in either worker layout. CAN-10372: the same
    // instance backs the account probe port above.
    const mcpAccountOps = mcpAccountServices.module;
    // CAN-10590: legacy `account:` refs in W5 plugins and Cowork saves,
    // resolved from that cache for the account the caller names. None
    // without a cloud: the build has no account connections.
    const accountMcpRefs: W5AccountMcpRefs | undefined = options.cloudAccount
      ?.cloud
      ? daemonAccountMcpRefs(
          createDaemonAccountMcpRefListReader(mcpAccountOps, authorityId),
        )
      : undefined;
    // CAN-9911: a removal waiting for preference saves ends as the daemon stops.
    const removalWaits = new AbortController();
    // CAN-3166 S11b: MCP curated catalog, remote images, read-only removal
    // candidates and inspection, and recommended connectors.
    const catalogMcpCurated = createDaemonCatalogMcpCurated({
      dataRoot: canonicalDataRoot,
      secureFiles: platform.secureFiles,
      // CAN-10223: one locked repository for removal and server writes; the
      // preference document is composed later, so it is read per call.
      mcpServerRepository: mcpServerStore.repository,
      curatedCatalog: curatedMcpCatalog,
      installedItemPreferences: () => preferenceDocument?.readTyped(),
      installedItemIntent: () => preferenceDocument,
      ...(workspaceContextStore && { workspaceContext: workspaceContextStore }),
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
        organizationWorkspace: createOrganizationWorkspaceReader(
          {
            host: w5.events.port(),
            getReceiptStore: w5.getReceiptStore,
            pathFlavor: platform.os === 'win32' ? 'win32' : 'posix',
          },
          accountMcpRefs,
        ),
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
    const claudeTerminal = createClaudeTerminalModule();
    // CAN-9905: daemon-owned interactive Claude terminal sessions. Main's
    // loopback listener forwards their hooks here; the route token reaches
    // the CLI's environment at its terminal create, never a file.
    let claudeTerminalRuleSource: DaemonClaudeTerminalRuleSource | undefined;
    const claudeTerminalHooks = createClaudeTerminalHooks({
      owner: () => helperHost?.claudeTerminalOwner,
      rules: () => claudeTerminalRuleSource,
      chatRepository: () => agentHost?.repository?.(),
      ...claudeTerminalLaunchEnvNames(),
      platform: process.platform,
    });
    const approvalRulesWithClaudeTerminals = (
      runtime: ReturnType<typeof createDaemonApprovalRulesRuntime>,
    ): RuntimeModule => {
      claudeTerminalRuleSource = runtime.claudeTerminalRules;
      return runtime.module;
    };
    // CAN-9912: the only reader and writer of the PR watcher refresh ledger.
    const githubRefreshLedger = createDaemonGitHubRefreshLedgerModule({
      dataRoot: canonicalDataRoot,
      platform: platform.os,
    });
    // CAN-9912 L6: core-daemon is the sole reader and writer of workspace_split_maps.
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
    // CAN-9912 L6: PR split workflow lock & lifecycle coordinator with live
    // mutation-fence and pipeline-host coordination.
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
        mutationFence,
        getPipelines: () => pipelines,
      }),
    }).module;
    // CAN-9912 L6: read-only worktree discard and project deletion discard
    // describe (proven desktop peer only), plus ownership-gated discard execute.
    let selectWorktreeDiscardGitExecutable:
      | ((signal: AbortSignal) => Promise<string>)
      | undefined;
    const inspectionOptions: DaemonWorktreeDiscardDescribeOptions = {
      ...options.worktreeDiscard?.describe,
      dataRoot: canonicalDataRoot,
      os: platform.os,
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
    // CAN-9912 row 33: in-memory LRU account proxy session attribution store.
    const accountProxySessionAccounts =
      createDaemonAccountProxySessionAccountsModule();
    // CAN-9912 row 16: live read-only worktree PR status (github:get-pr-state).
    const githubWorktreeStatus = createDaemonGitHubWorktreeStatusModule({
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
      prTrackingReader: () => pullRequestReads?.prTrackingReader,
    });
    // CAN-9912 L6 row 67: read-only worktree removal source admission.
    const worktreeRemovalAdmission = createDaemonWorktreeRemovalAdmissionModule(
      {
        dataRoot: canonicalDataRoot,
        gitReader: () => directory?.git,
        probeTimeoutMs: GIT_PROBE_TIMEOUT_MS,
      },
    );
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
    // CAN-9912 L6: the single writer of foreign_activity_ledger.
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
    // Foreground cadence needs only the canonical worktree list. The sweep
    // and github_pr_state writer still await the full poller host.
    const githubPrPoller = createDaemonGitHubPrPoller({
      host: null,
      foregroundDataRoot: canonicalDataRoot,
    });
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
    // CAN-9911 L5: read-only preflight for built-in plugin installs on this daemon.
    let canInstallBuiltInPlugin:
      | ((request: {
          readonly marketplaceId: string;
          readonly pluginName: string;
          readonly providers: readonly ('claude' | 'codex')[];
        }) => Promise<boolean>)
      | undefined;
    // CAN-9911: the one writer of the plugin install records, once attached.
    let pluginHarnessHost:
      | ReturnType<typeof createDaemonPluginHarnessInstallHost>
      | undefined;
    // CAN-9911 S1b: add and refresh frames, keyed by the write's key, for main.
    const marketplaceProgress = new MarketplaceProgressHub();
    // CAN-9911 I3: the catalog alias's host, attached with I1/I2's below.
    const catalogInstallHost: DaemonCatalogInstallHost = {};
    const pluginMutation = new PluginMutationQueue();
    undo.push(() => Promise.resolve(pluginMutation.close()));
    // CAN-9911 L5: installed-item uninstall, in the plugin change queue,
    // over this daemon's workspace context and preferences document. Main
    // answers its host requests for what only main holds.
    const installedItemUninstall = createDaemonInstalledItemUninstall({
      dataRoot: canonicalDataRoot,
      workspaceContext: () => workspaceContextStore,
      preferences: () => preferenceDocument,
      slot: createDaemonPluginMutationSlot(pluginMutation),
      harnessRecords: () => pluginHarnessHost,
      claudeLauncher: () => homeCodexLauncher,
    });
    undo.push(() => Promise.resolve(installedItemUninstall.close()));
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
    // CAN-9912: read-only shared multi-repo creation journal queries.
    const sharedMultiRepoCreations =
      cloudAccount && orgProjectCatalogOwner
        ? createDaemonSharedMultiRepoCreationsModule({
            dataRoot: canonicalDataRoot,
            cloudAccount,
            readDeviceId: () => orgProjectCatalogOwner.service.getInstallId(),
            trustedAuthorityId: authorityId,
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
            canopyJson: desktopSharedCanopyJsonSource,
          })
        : undefined;
    // The setup owner shares the one bundled host-request subscription.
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
    // CAN-9912: the member workflow is served only with its host effects.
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
    // CAN-9912 L6: personal-to-organization project conversion & status;
    // composed whenever compiled ownership (or test injection) assigns
    // personal_organization_upgrade to daemon.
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
    // CAN-9909: the Orchestrator home's file index walks with the directory
    // search inputs, composed below with the bundled graph.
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
        const [{ discovery, sources }, stored] = await Promise.all([
          advisorDiscovery(signal),
          preferenceDocument.readTyped(),
        ]);
        if (stored.authority === 'unreadable') throw advisorViewUnavailable();
        const agents = discovery.agents.length
          ? await agentDefinitionsHandle.store.list({
              resourceContextEnabled: discovery.resourceContextEnabled,
            })
          : [];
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
    // CAN-9905: the one writer of `work-entry-auto-delete.json` and
    // `archive-on-merge.json`, served to the launching desktop's proven peer.
    let workEntryAutoDeleteLeaseHolder: ((leaseId: string) => unknown) | null =
      null;
    const workEntryAutoDelete = createCoreWorkEntryAutoDeleteModule({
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
        ? guardChatTransferPeer(
            createDaemonChatTransferModule({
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
            }),
          )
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
    // CAN-10760 R7a: the approval rules module's own in-process reader.
    let readApprovalRuleTiers: DaemonApprovalRuleTiersReader | undefined;
    const bindRuleTiers = (read: DaemonApprovalRuleTiersReader): void => {
      readApprovalRuleTiers = read;
    };
    // CAN-10787: filled once the owner handover exists, after the services.
    const daemonLifetimeReport: DaemonLifetimeReport = {};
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
    // CAN-9910 W623: the queued workflow list asks the hook queue's ledger
    // which saved files are still waiting; without a ledger nothing is.
    const queuedPipelineWaiting = async (entry: {
      readonly queueId: string;
      readonly runOperationId: string;
      readonly actionIndex: number;
    }): Promise<boolean> =>
      hookQueue !== undefined &&
      operationService !== undefined &&
      isQueuedHookPipelineWaiting(operationService, entry);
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
    let modelGatewayDeviceUse: DaemonModelGatewayDeviceUse | undefined;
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
    const identity = {
      runtimeId: randomUUID(),
      hostId: 'local',
      authorityId,
      // CAN-10760: fixed for this daemon's life; only a start may choose it.
      agentCustody,
    } as const;
    const agentHostSelection = selectAgentHost(
      options,
      uninstallChatPorts !== undefined,
    );
    if (agentHostSelection)
      ownedChatRepository = (): ChatStateV2Repository | undefined =>
        agentHost?.repository?.();
    // CAN-6995 S5b: the same selection, composed only through its trusted seam.
    let agentWorker: DaemonAgentWorker | undefined;
    let suspendDelegation: DaemonDelegationParents['suspend'] | undefined;
    // CAN-9909 AQ-5b2: chat turns hand off to that worker, once composed.
    let desktopAttempts: DaemonChatTurnAttempts | undefined;
    let desktopRepository:
      | (() => ChatStateV2Repository | undefined)
      | undefined;
    const chatTurns = createDaemonChatTurnHandoffs({
      revisions,
      chatStateRevision: ({ workspaceId: projectId, worktreeId, chatId }) =>
        revisions.getChatApprovalStateRevision({
          projectId,
          worktreeId,
          chatId,
        }),
      worker: () =>
        agentWorker && helperHost
          ? helperHost.turnCredentials.wrap(agentWorker)
          : agentWorker,
      // CAN-10760 R7a: a running turn outlives its last client.
      keepAlive: () =>
        pipelineObligations.current?.hold('chat turn') ??
        ((): void => undefined),
    });
    let agentTurns: RuntimeModule | undefined;
    // CAN-9909: provider sign-in attempts, composed with the agent worker.
    let signInAttempts: DaemonSignInAttempts | undefined;
    let agentSessionEvents: AgentSessionEventHub | undefined;
    // CAN-9908: the chat host's own retries read the hub's retry signals.
    const retrySignalListeners = new Set<
      Parameters<NonNullable<DaemonChatHostSeams['retrySignals']>>[0]
    >();
    // CAN-9909 B1: helper composition and its owner channel, with the ledger
    // and behind the agent host gate.
    let helperHost: DaemonHelperHost | undefined;
    // CAN-10760: `daemon` custody's own answers; `desktop` never has any.
    let agentSelfCustody: DaemonSelfCustody | undefined;
    let agentWorkOwnership: WorkOwnershipReader | undefined;
    // CAN-9912 L6: commit message generation (github:generate-commit-messages).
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
    // CAN-9912 L6: automatic task branch naming (worktree:schedule-task-branch-naming).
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
      daemonLifetimeService(daemonLifetimeMode(options), daemonLifetimeReport),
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
      // CAN-10778: the Codex login check reads the account through the
      // provider CLI, as in the bundled graph; nothing here runs Git with it.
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
        dataRoot: canonicalDataRoot,
        os,
        brandInternalName: options.brandId,
        // Split mode has no chat host. A flipped build must refuse the
        // tab write here instead of acknowledging a registry-only commit.
        ...(isAgentDaemonHostingRequired(options.agentHost?.ownership) && {
          getChatRepository: (): undefined => undefined,
        }),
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
      // No owner channel here, so no check-ins are delivered under
      // --split-worker, as monitor and approval notices are not.
      const splitBotsWork = createDaemonBotsWork({
        dataRoot: canonicalDataRoot,
        rolloutEnabled: () =>
          featureFlags.evaluator.isEnabled(
            CLIENT_FEATURE_FLAGS.canopyDesktopBotWork.key,
          ),
        botsBundle: splitBotsBundle,
        brand: splitBotsBrand,
      });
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
        ...(copilotImport && { copilotImport: copilotImport.module }),
        mutationFence: mutationFenceModule,
        destructiveJournal: destructiveJournalModule,
        windowAdmission: windowAdmission.module,
        instructionGuard,
        streamGuard: windowAdmission.streamGuard,
        ...(remoteControlHostModule && {
          remoteControlHost: remoteControlHostModule,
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
        approvalRules: approvalRulesWithClaudeTerminals(
          createDaemonApprovalRulesRuntime({
            bindRuleTiers,
            dataRoot: canonicalDataRoot,
            canopyJson: daemonApprovalCanopyJsonSource,
            syncDirectory: (folder) => flushDirectory(folder, { os }),
            platform: os,
          }),
        ),
        configReads: splitConfigReads.module,
        pipelineExecutionReads: createDaemonPipelineExecutionReadsModule({
          dataRoot: canonicalDataRoot,
          platform: os,
          canopyJson: desktopSharedCanopyJsonSource,
          queuedPipelineWaiting,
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
          removeBotWork: (botId) => splitBotsWork.store.remove(botId),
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
          os,
          botsBundle: splitBotsBundle,
          brand: splitBotsBrand,
        }),
        botsWork: splitBotsWork.module,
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
        ...(archiveWrites && { archiveWrites }),
        archiveStorage,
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
        mcpServerManagement,
        ...(pluginShared && { pluginShared }),
        ...(publicationComments && { publicationComments }),
        ...(publicationCommentWatch && { publicationCommentWatch }),
        mcpProxyPort: mcpProxyPort.module,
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
        integrationLinearIssuesSearch,
        integrationLinearCredentialPresence,
        integrationLinearCredentialSave,
        ...(modelGatewayCustodyModule && {
          integrationModelGatewayCustody: modelGatewayCustodyModule,
        }),
        providerAuth,
        runtimeSetup,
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
        ...createDaemonSkillNudgeModules(canonicalDataRoot, platform.os),
        githubRefreshLedger,
        githubSplitMap,
        githubCommitMessages,
        worktreeBranchNaming,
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
        // CAN-10602: the same module, plus its reader and change events for
        // the gateway route authority and broker below.
        modelGatewayDeviceUse = createDaemonModelGatewayDeviceUse({
          secureDataRoot: options.secureDataRoot,
          dataRoot: canonicalDataRoot,
          latch: preferenceDocument.writes,
          isStopped: () =>
            runtime ? runtime.health().state === 'stopping' : false,
        });
        modelGatewayDeviceUseModule = modelGatewayDeviceUse.module;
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
        // this document with client-level write admission, and `models.list`
        // discovers models and accounts from the pinned OpenCode runtime.
        opencode = createDaemonOpenCode({
          preferences: preferenceDocument.hostStore,
          writes: preferenceDocument.writes,
          dataRoot: canonicalDataRoot,
          os,
          arch: process.arch,
          environment: options.environment,
          egressPolicy: createDaemonEgressPolicy(),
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
          launchEnvironment: (caller, create) =>
            claudeTerminalHooks.launchEnvironment(caller, create),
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
          // CAN-9907: kinds main's domains run are cancelled there, over the
          // one owner subscription, as one typed fail-closed owner request.
          ...(multiRepoOwner && {
            ownerCancel: createDaemonOperationOwnerCancel({
              owner: multiRepoOwner,
            }),
          }),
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
        // Daemon-local policy and native-Claude route decisions for
        // connector-read helper kinds (`gmail_trigger_poll`, CAN-9909): zero
        // reverse callbacks to Electron main and no owner stream required.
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
        if (identity.agentCustody === 'daemon') {
          // Not the connector reads' owner, which is the saved one alone: a
          // workspace linked to the selected organization is its work.
          agentWorkOwnership = createDaemonWorkOwnershipReader({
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
          agentSelfCustody = createDaemonSelfCustody(
            {
              ...connectorReadDecisions,
              workOwnership: agentWorkOwnership,
              claudeStatus: claudeAuthStatus,
              userEnvironmentInjector: userEnvironmentVault.injector,
              // The turn's own refusal says only `native_auth`.
              onRefused: (reason, message): void => {
                process.stderr.write(
                  `${JSON.stringify({ level: 'warn', message: 'Claude login refused.', details: { reason, message } })}\n`,
                );
              },
            },
            {
              readPreferences: async () => {
                const read = await preferenceDocument?.readTyped();
                return read && read.authority !== 'unreadable'
                  ? read.preferences
                  : undefined;
              },
            },
          );
        }
        // Behind the agent host gate, as the turn runs are: the helper
        // runner arrives with the agent host (CAN-9909 B2). Without an agent
        // worker the gated host would have no runner, so the helpers-only
        // host below (CAN-9909 H) serves the listed kinds instead.
        if (agentHostSelection?.kind === 'composed' && options.agentWorker) {
          const composed = createDaemonHelperHost({
            operations: service,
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
          });
          helperHost = composed;
          undo.push(() => composed.close());
        }
      }
      const definitions = selectPipelineDefinitions(options, os);
      // The daemon keeps one owner subscription: where pipelines compose,
      // definitions and bots share its channel (CAN-7522, CAN-9910).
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
        ...(options.commitMessagesAndBranchNamingTesting?.pullRequestFetch && {
          fetch: options.commitMessagesAndBranchNamingTesting.pullRequestFetch,
        }),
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
      // CAN-9907 L0: core.integration.get, list, resource.list and
      // resource.get over this listing, the bundled gh and the Linear family.
      const linearEgress = daemonLinearEgressGuards(
        canonicalDataRoot,
        createDaemonEgressPolicy(),
      );
      const accountRequests = cloudAccount?.requests;
      integrationConnections = createDaemonIntegrationConnections({
        authorityId,
        github: githubRepositories,
        observeGitHubCli: createDaemonGitHubCliObserver(options.environment),
        linear: createDaemonLinearReadPort({
          credentials: linearCredentials,
          legacyGeneration: linearOwned
            ? null
            : (): Promise<string | null> =>
                linearGeneration(credentialIdentity),
          accountId: async () => {
            const current = await accountRequests?.current();
            return current?.kind === 'ready' ? (current.accountId ?? '') : '';
          },
          endpoint: resolveDaemonLinearSearchEndpoint(),
          ...linearEgress,
        }),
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
      // When the daemon composes the chat host, the same module also serves
      // `core.workspace.cowork.send.rollback` for the launching desktop peer.
      if (w5?.events) {
        const contextStore = workspaceContextStore;
        const account = cloudAccount?.authority;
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
      // CAN-9912 L6: the Cowork scaffold's derived folder, under this data
      // root. core.workspace.write exists only with W5 events, so it does too.
      if (w5?.events)
        coworkDerivedDir = createDaemonCoworkDerivedDirModule({
          dataRoot: canonicalDataRoot,
        });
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
        // CAN-10602 (G-4b-1): AI gateway survival of workflow runs, over the
        // gateway custody, this computer's opt-outs and the daemon's own
        // gateway index. Composed with or without a Cloud account: signed
        // out, only the device gateway routes. Inert until G-3: custody
        // answers notServed, so every gateway launch pauses, as before.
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
          // Absent in a daemon without the opt-outs: an unenforced account
          // Personal gateway then refuses.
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
          // Its own proxy: the Cloud broker's routes stay on the Cloud's.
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
        pipelines = createDaemonPipelineModule({
          agentCustody,
          accounting,
          gateway: {
            custody: modelGatewayCustody,
            ...(gatewayCloudAccount && { cloudAccount: gatewayCloudAccount }),
            ...(gatewayDeviceUse && { deviceUse: gatewayDeviceUse }),
            routes: gatewayRoutes,
            broker: gatewayBroker,
            blockedByEgress: gatewayBlockedByEgress,
            policyScope: 'union',
          },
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
          // The gateway routes serve only these hosts' runs: closed after them.
          shutdown: async (): Promise<void> => {
            try {
              await processes.shutdown();
            } finally {
              await gatewayBroker.shutdown().catch(() => undefined);
            }
          },
          resolveScope,
          dataRoot: canonicalDataRoot,
          // CAN-10781: the host's key-folder deny names this exact root.
          secureDataRoot: options.secureDataRoot,
          brandId: options.brandId,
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
      const providerUsage = new ProviderUsageAuthority();
      let checkBotTool: DaemonBotToolCheck | undefined;
      const bundledBotsBundle = createDaemonBotsCore({
        dataRoot: canonicalDataRoot,
        os,
        brandInternalName: options.brandId,
        ...(ownedChatRepository && { getChatRepository: ownedChatRepository }),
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
        const modelChangeHooks = createDaemonChatModelChangeHooks({
          owner,
          onError: (message, error): void => {
            process.stderr.write(
              `${message} (${error instanceof Error ? error.name : 'error'})\n`,
            );
          },
        });
        // CAN-9908: the close hooks Electron main holds (secrets, close-block
        // work, provider sessions), over the owner channel; without an owner
        // that serves them every close refuses.
        const chatCloseHooks = createDaemonChatCloseHooks({
          owner,
          dataRoot: canonicalDataRoot,
          onError: (message, error): void => {
            process.stderr.write(
              `${message} (${error instanceof Error ? error.name : 'error'})\n`,
            );
          },
        });
        undo.push(() => {
          chatCloseHooks.close();
          return Promise.resolve();
        });
        const create =
          agentHostSelection.create ??
          createDaemonChatHostFactory({
            ...DAEMON_CHAT_HOST_SEAMS,
            modelChangeHooks,
            archive: chatCloseHooks.ports,
            fileRoots,
            // CAN-9908: the daemon schedules its own turns' retries.
            autoRetryTransientErrors: async () =>
              (await preferenceDocument?.hostStore.read())
                ?.autoRetryTransientErrorsChats === true,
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
            // CAN-9909 8-C D5a (Ruling 16:34): the turn attempts, composed
            // only here, behind every agent namespace row.
            // D3 wiring: a claim parks behind the host's own waking turn.
            turnAttemptsFrom: ({
              getRepository,
              ownership,
              getTurns,
              getLiveSessions,
              onError,
            }): DaemonChatTurnAttempts => {
              desktopRepository = getRepository;
              desktopAttempts = createDaemonChatTurnAttempts({
                getRepository,
                // One revision source: the tracker the launch check reads.
                approvalRevision: ({ projectId, worktreeId, chatId }) =>
                  chatTurns.authority.revision({
                    workspaceId: projectId,
                    worktreeId,
                    chatId,
                  }),
                fileRoots,
                liveShareQuotes,
                modelPolicy: turnModelPolicy,
                // CAN-10760: no window to be isolated from in this custody.
                isolatedOwnerFromRecords: identity.agentCustody === 'daemon',
                ...(agentWorkOwnership && {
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
                // CAN-6995 G2-b: main's default for a launch naming no model.
                modelDefault: (request) =>
                  helperHost
                    ? helperHost.modelDefault(request)
                    : Promise.resolve(null),
                // CAN-9909 G0-1: gates 5-7 from the daemon's own reads.
                facts: createDaemonChatTurnFacts({
                  dataRoot: canonicalDataRoot,
                  environment: () => options.environment,
                  getRepository,
                  preferences: () => preferenceDocument?.hostStore.read(),
                  providerAuth: () => providerAuthState.snapshot(),
                  // Option A: main vouches per launch attempt.
                  credentials: () => helperHost?.turnCredentials,
                }),
                ...daemonChatTurnParking(ownership),
                foregroundBlocker: chatTurns.foreground(ownership).blocker,
                handoff: chatTurns.handoff({
                  getRepository,
                  ownership,
                  getTurns,
                  onError,
                }),
                // CAN-9199 L2-1': an accepted run's Stop reaches its provider.
                providerStop: {
                  held: (turnRunId): boolean => chatTurns.holdsRun(turnRunId),
                  underWay: (turnRunId): boolean =>
                    chatTurns.underWay(turnRunId),
                  revoke: (turnRunId): void => {
                    chatTurns.stopRun(turnRunId);
                  },
                  revokeChat: (chat): boolean => chatTurns.stopChat(chat),
                },
                confirmApproval: async (run) =>
                  getLiveSessions()?.confirmLaunchedApproval?.(run),
                endTurn: createDaemonChatTurnEnd(),
              });
              return desktopAttempts;
            },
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
        agentSessionEvents = new AgentSessionEventHub({
          onTransientRetry: (event): void => {
            for (const listener of [...retrySignalListeners])
              listener.ingest(event);
          },
        });
        const processes = executionServices();
        // Windows runs no Claude turn here until its owned-tree adapter
        // lands (G0-3b-2b): the hosted gate refuses before any host starts.
        const claudeTools =
          platform.os === 'win32' ? undefined : composedCanopyToolServer;
        const subagentAdmissions = new DaemonSubagentAdmissions(
          daemonSubagentPorts({
            dataRoot: canonicalDataRoot,
            repository: () => agentHost?.repository?.(),
            holdsRun: (id) => chatTurns.holdsRun(id),
            liveRun: (scope) => agentWorker?.sessions.live(scope)?.turnRunId,
            nativeTurn: (id) => delegationParents.nativeTurn(id),
            admittedRevision: (id) => chatTurns.admittedRevision(id),
            approvals: chatTurns.authority,
            onError: logSubagentAdmissionError,
          }),
          chatTurns.references,
        );
        // CAN-9909 B5a: Codex parent turns delegate through the broker
        // actors (the only writer), on the daemon's own policy and rules.
        const parentDelegationProbe = createDaemonToolDenyProbe({
          dataRoot: canonicalDataRoot,
          canopyJson: desktopSharedCanopyJsonSource,
          platform: platform.os,
        });
        chatTurns.authority.parentDelegation =
          createDaemonParentDelegationPolicy({
            dataRoot: canonicalDataRoot,
            probe: parentDelegationProbe,
          });
        const delegationParents = createDaemonDelegationParents({
          brokers: delegationBrokers,
          roots: () => agentHost?.delegationRoots,
          toolsNamespace:
            options.toolsNamespace ?? options.brandId.replace(/-/g, '_'),
          resolveCwd: daemonChatTurnCwd(daemonChatFileRoots(resolveScope)),
          probe: parentDelegationProbe,
          sessionRules: daemonChatSessionRules(() => agentHost?.repository?.()),
          admitted: daemonParentDelegationAdmitted(chatTurns.references),
          reportError: (error) =>
            logSubagentAdmissionError(error, 'parent_delegation'),
        });
        suspendDelegation = delegationParents.suspend;
        // CAN-9909 B5a (#15223 I2): a live child ends with the sign-in, the
        // Subagents setting and the model policy it was admitted under.
        delegationRevocation = createDaemonDelegationRevocation({
          brokers: delegationBrokers,
          dataRoot: canonicalDataRoot,
          providerAuth: providerAuthState,
          onError: (error) =>
            logSubagentAdmissionError(error, 'delegation_revocation'),
        });
        delegationRevocation.start();
        const startedRevocation = delegationRevocation;
        undo.push(() => Promise.resolve(startedRevocation.stop()));
        const worker = createDaemonAgentWorker({
          sessionEvents: agentSessionEvents,
          os: platform.os,
          environment: () => options.environment,
          hosts: createDaemonAgentHostPort({
            os: platform.os,
            services: processes,
            cwd: canonicalDataRoot,
            secureDataRoot: options.secureDataRoot,
            agentCustody,
            // CAN-9909 G0-3a: Codex turns re-bind the launch's worker root.
            resolveCwd: daemonChatTurnCwd(daemonChatFileRoots(resolveScope)),
            // CAN-9909 G0-3b-2: Claude turns get only toolless routes.
            ...(claudeTools && {
              claude: {
                routes: claudeTools.toolless,
                agentCustody,
                checkBotTool: async (
                  params,
                  signal,
                ): ReturnType<DaemonBotToolCheck> => {
                  if (!checkBotTool) throw new Error('Bot gate unavailable.');
                  return checkBotTool(params, signal);
                },
                toolsNamespace:
                  options.toolsNamespace ?? options.brandId.replace(/-/g, '_'),
                // Option A: main's turn-scoped lease env, spawn only.
                routeEnv: (
                  turnRunId,
                ): Readonly<Record<string, string>> | undefined =>
                  helperHost?.turnCredentials.forRun(turnRunId)?.env,
                // CAN-10760 R7a: who started an ordinary chat's turn.
                turnStarter: createDaemonTurnStarterReader(() =>
                  agentHost?.repository?.(),
                ),
                // CAN-10760 R7a: tool checks go to the daemon's approval
                // rules and pending broker, never a blanket deny or main.
                approvals: createDaemonChatTurnApprovalPort({
                  caller: daemonChatTurnApprovalCaller(authorityId),
                  readRules: (workspaceId) =>
                    readApprovalRuleTiers?.(workspaceId) ??
                    Promise.reject(
                      new Error('The approval rules are not composed.'),
                    ),
                  dispatcher: () => ({
                    instruction: (
                      operation,
                      params,
                      context,
                    ): Promise<unknown> =>
                      runtime.dispatcher.instruction(
                        operation,
                        params,
                        context,
                      ),
                    addRule: (params, context): Promise<unknown> =>
                      runtime.dispatcher.instruction(
                        'core.approval.rule.add',
                        params,
                        context,
                      ),
                  }),
                }),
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
          references:
            options.agentWorker.references ?? subagentAdmissions.references,
          // CAN-9909 G0-3b: the hosted Claude gate's facts, per run.
          claudeFacts: createDaemonHostedClaudeFacts({
            dataRoot: canonicalDataRoot,
            environment: () => options.environment,
            getRepository: () => agentHost?.repository?.(),
            preferences: () => preferenceDocument?.hostStore.read(),
            providerAuth: () => providerAuthState.snapshot(),
            nativeModel: isNativeClaudeModel,
            credentials: () => helperHost?.turnCredentials,
          }),
          // CAN-9909 G0-3b-2: the host composes the Claude turn harness.
          ...(claudeTools && { claudeHarness: true }),
          // CAN-9909 B5a: Codex parents' delegation tool requests.
          delegationParents,
          ...(options.agentWorker.idleTimeoutMs !== undefined && {
            idleTimeoutMs: options.agentWorker.idleTimeoutMs,
          }),
          shutdown: () => processes.shutdown(),
        });
        agentWorker = worker;
        // An explicitly injected qualification port already owns its test admissions.
        const subagents =
          options.agentWorker.references && agentCustody === 'desktop'
            ? worker.subagents
            : subagentAdmissions.worker(worker.subagents, agentCustody);
        // CAN-9909 B4: broker-admitted children of daemon-hosted chats start
        // through that same admission; an injected qualification port gets none.
        if (!options.agentWorker.references)
          delegationBrokers.attachChildRuns(
            createDaemonDelegationChildRuns({
              agentCustody,
              dataRoot: canonicalDataRoot,
              subagents,
              repository: () => agentHost?.repository?.(),
              holdsRun: (id) => chatTurns.holdsRun(id),
              nativeTurn: (id) => delegationParents.nativeTurn(id),
              providerAuth: providerAuthState,
              onError: logSubagentAdmissionError,
            }),
          );
        agentWorkerRuns = { turns: worker.turns, subagents };
        agentHelpers = worker.helpers;
        agentTurns = createDaemonAgentTurnModule({
          // A test may inject its own trusted launch authority. Production
          // can spend only a send admitted by this daemon's chat host.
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
          // Wrapped once above: both paths share one admission.
          subagents,
          epoch: `agent:${randomUUID()}`,
        });
        signInAttempts = createDaemonSignInAttempts({ os: platform.os });
      }
      // CAN-9909 codex-login flip: sign-in attempts need only the host OS,
      // and desktop's Codex sign-in routes here, so they are served without
      // the agent host gate.
      signInAttempts ??= createDaemonSignInAttempts({ os: platform.os });
      const onAgentHost = helperHost !== undefined;
      // CAN-9909 H (Ruling 19:45): HELPER_DAEMON_KINDS run here, except on an
      // account proxy, model gateway or AI Credits route, which main runs.
      // Brokered helpers (`worker.agent.helper.run`) are registered, and so
      // advertised to main, only with daemon credential custody
      // (`brokeredHelpers`), which the shipped launch does not supply yet.
      // Connector-read kinds (`gmail_trigger_poll`) decide policy and native
      // routing locally on core-daemon with zero callbacks to main.
      helperHost = composeDaemonHelperRequests({
        ...(options.brokeredHelpers && {
          brokered: { ...options.brokeredHelpers, dataRoot: canonicalDataRoot },
        }),
        helperHost,
        agentCustody,
        ...(agentSelfCustody && { selfCustody: agentSelfCustody }),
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
      // CAN-10760: a start that asked for `daemon` custody never runs with a
      // channel that would take an owner instead.
      if (identity.agentCustody === 'daemon') {
        if (helperHost?.agentCustody !== 'daemon')
          throw new Error('Daemon agent custody was not composed.');
        options.agentCustodyTesting?.composed?.({
          turnCredentials: helperHost.turnCredentials,
          agentWorker: onAgentHost,
        });
      }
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
        const claudeWorkerTranscriptFs =
          options.claudeWorkerRunner?.transcriptFs ??
          loadClaudeWorkerTranscriptFs(platform.os, folderCommitAddonPath);
        claudeWorkerRunner = createDaemonClaudeWorkerRunner({
          agentCustody,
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
          // CAN-10760: `daemon` custody checks the login live, not the cache.
          ...(agentSelfCustody && { selfCustody: agentSelfCustody }),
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
          // CAN-9909: native handle-relative transcript ports from the
          // owned-child addon; without them the reader fails closed.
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
      const bundledBotsWork = createDaemonBotsWork({
        dataRoot: canonicalDataRoot,
        rolloutEnabled: () =>
          featureFlags.evaluator.isEnabled(
            CLIENT_FEATURE_FLAGS.canopyDesktopBotWork.key,
          ),
        botsBundle: bundledBotsBundle,
        brand: bundledBotsBrand,
        ...(owner && { owner }),
      });
      const daemonBranchRenameGit: W5BranchRenameGitHost | undefined =
        w5?.events
          ? {
              rename: async (scope, name, context, expectedBranch) => {
                if (!runtime)
                  throw new Error('Daemon runtime is not initialized.');
                // A started branch rename is never aborted: omit caller signal
                // and deadlineAt so disconnect/timeout cannot strand worktrees.json
                // after git branch -m, and never escalate grants beyond what the
                // caller already holds.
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
            // T08 checks plugin targets only.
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
          // Keep the decorated external install (including companion release)
          // and the sole skill writer inside the same recommendation apply.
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
            envPrefixes: brandEnvPrefixesFor(options.brandId),
            worktreeRemoval,
            pipelineHookBindingsEnabled: () =>
              createDaemonEgressPolicy().profile !== 'local-only' &&
              (workspaceContextStore?.organizationProjectsAvailable() ?? true),
            git: inputs.git,
            writes: inputs.writes,
            selectGitExecutable: inputs.selectGitExecutable,
            lookupWorktreeRoot,
            resolveReferenceRepoPath: daemonReferenceRepoPath(inputs.git),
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
            createGitHosts:
              options.wrapWorktreeCreateGitHosts?.(recordedGitHosts) ??
              recordedGitHosts,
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
        // CAN-10172: a viewer's chats, where this daemon hosts the chat
        // storage they are read from (the agent-host rows, CAN-6995).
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
          os,
          ...(options.brandId !== undefined && { brandId: options.brandId }),
          environment: options.environment,
          normalizer: desktopSharedWorkspaceConfigNormalizer,
          bots: () => bundledBotsBundle,
          // The App Advisor instructions store, the home's single writer,
          // under the admitted discovery request (no minted caller).
          scaffoldAppAdvisorHome: (checkNotEnded) =>
            appAdvisorWorkspaceRuntime.instructions.scaffold(checkNotEnded),
          preferences: () => preferenceDocument,
          // The chat selection layers the catalog selection reads; attached
          // when it composes below.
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
              // CAN-9909: the advisor reports these as unavailable.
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
          // Each W5 commit rechecks a running worktree discovery's row.
          w5Commits: () => w5?.events,
          egressPolicy: createDaemonEgressPolicy(),
          ...(options.homeEnvironmentDiscoveryTesting && {
            testing: options.homeEnvironmentDiscoveryTesting,
          }),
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
        ...(copilotImport && { copilotImport: copilotImport.module }),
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
        ...(liveShareModules.transcript && {
          liveShareTranscript: liveShareModules.transcript,
        }),
        // CAN-10761: Remote Control set up through the CLI.
        ...(remoteControlHostModule && {
          remoteControlHost: remoteControlHostModule,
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
        ...(codeGraph && { codeGraph }),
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
        ...(workspaceRepoRules && { workspaceRepoRules }),
        ...(externalProviderPresence && { externalProviderPresence }),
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
          },
          owner,
        ),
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
        mcpServerManagement,
        ...(pluginShared && { pluginShared }),
        ...(publicationComments && { publicationComments }),
        ...(publicationCommentWatch && { publicationCommentWatch }),
        mcpProxyPort: mcpProxyPort.module,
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
        // CAN-9911 T05: the catalog snapshot and selections, where main's
        // owner channel, the preferences writer, the operation ledger and
        // the W5 host are all here.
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
        pluginMutation: pluginMutation.module(),
        installedItemUninstall: installedItemUninstall.module,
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
        // CAN-9911 L5: source upsert and delete over the marketplace host.
        ...(operationService &&
          catalogSourceHost && {
            catalogSourceWrites: createDaemonCatalogSourceWrites({
              host: catalogSourceHost,
              operations: operationService,
            }),
          }),
        // CAN-9911: core.catalog.entry.unpublish over CAN-6997 custody and
        // the daemon's sole `<data>/skills` writer.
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
        integrationLinearIssuesSearch,
        integrationLinearCredentialPresence,
        integrationLinearCredentialSave,
        ...(modelGatewayCustodyModule && {
          integrationModelGatewayCustody: modelGatewayCustodyModule,
        }),
        providerAuth,
        runtimeSetup,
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
        chatPlugins: bundledChatPlugins.module,
        ...(reviewControl && { reviewControl: reviewControl.module }),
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
        ...createDaemonSkillNudgeModules(canonicalDataRoot, platform.os),
        githubRefreshLedger,
        githubSplitMap,
        githubCommitMessages,
        worktreeBranchNaming,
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
          // CAN-9910: plan diagram generation dispatches to the launching
          // desktop's plan diagram scheduler over core:plan.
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
          queuedPipelineWaiting,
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
          removeBotWork: (botId) => bundledBotsWork.store.remove(botId),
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
          personalOnly: identity.agentCustody === 'daemon',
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
          bindBotTools: (check) => {
            checkBotTool = check;
          },
          ...(owner && { owner }),
        }),
        botsWork: bundledBotsWork.module,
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
        ...(signInAttempts && {
          agentSignIn: {
            coreModule: signInAttempts.coreModule,
            workerModule: signInAttempts.workerModule,
          },
        }),
        ...(agentSessionEvents && { agentSessionEvents }),
        ...(helperHost && { agentHelpers: helperHost.module }),
        ...(claudeWorkerRunner && { claudeWorkerRunner }),
        ...(agentHost && {
          agentHost: {
            service: agentHost.service,
            modules: guardChatReadScope(
              [
                ...(agentHost.modules ?? []),
                // CAN-6995 (ruling 2b): legacy standalone archives, migrated
                // by the daemon on first read.
                createDaemonChatHistoryArchiveModule({
                  storage: createDaemonChatHistoryArchiveStorage({
                    dataRoot: canonicalDataRoot,
                    getRepository: () => agentHost?.repository?.(),
                    ...(options.agentHost?.ownership && {
                      ownershipRows: options.agentHost.ownership,
                    }),
                  }),
                }),
                // CAN-6995 (rulings 2a-1..3): a project bundle's chats.
                createDaemonChatBundleModule({
                  dataRoot: canonicalDataRoot,
                  getRepository: () => agentHost?.repository?.(),
                  ...(options.agentHost?.ownership && {
                    ownershipRows: options.agentHost.ownership,
                  }),
                }),
                // CAN-6995: Claude Code terminal transcript imports compose
                // inside the chat host (chat-host.ts), behind its scope
                // deletion admission.
              ],
              authorityId,
            ),
          },
        }),
        // CAN-6995 S4: approval-pending broker served by the daemon.
        // CAN-10760 R7a: only the daemon's own chat turns are held for a
        // client that attaches later.
        approvalPending: createDaemonApprovalPendingModule({
          holdsWithoutClient: isDaemonChatTurnApprovalCaller,
        }),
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
      ...(options.lifetime === 'service' && { lifetime: 'service' }),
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
    // CAN-9912 L6: Personal-upgrade startup recovery settles before the endpoint goes.
    let stopPersonalUpgradeRecovery: (() => void) | undefined;
    let personalUpgradeRecoverySettled: () => Promise<boolean> = () =>
      Promise.resolve(true);
    // Past a bound the endpoint stays: a failed start exits like a crash.
    undo.push(async () => {
      if (
        !(await w5Exited(w5)) ||
        !(await preferencesSettled()) ||
        !(await annotationsSettled()) ||
        !(await invocableInventorySettled()) ||
        !(await labsSettled()) ||
        !(await telemetrySyncSettled()) ||
        !(await personalUpgradeRecoverySettled())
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
    // credentials on POSIX, the pipe client's token on Windows (PR5). A
    // service daemon starts vacant, so it reads claimants with no handoff.
    const serviceLifetime = options.lifetime === 'service';
    const peerAddon =
      options.ownerProcess || serviceLifetime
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
    const handedOff =
      options.ownerSecret && options.ownerProcess
        ? { secret: options.ownerSecret, owner: options.ownerProcess }
        : undefined;
    const ownerHandover =
      claimant && (handedOff || serviceLifetime)
        ? createCanopyOwnerHandover({
            ...(handedOff ?? { vacant: true as const }),
            dataRootHash: publication.auth.dataRootHash,
            ...claimant,
            inspectProcess: async (pid) => {
              const observed = await platform.supervision.inspectProcess({
                pid,
              });
              return observed.state === 'unverifiable'
                ? { state: 'unknown' }
                : observed;
            },
            // inspectProcess's own presence probe, so health and claim
            // admission see a reaped owner alike (CAN-10787).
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
              // CAN-4513 P9-S1b: only where the sealed import is composed.
              ...(copilotImportComposition
                ? [COPILOT_SEALED_IMPORT_FAMILY]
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
    // CAN-10811: the sign-in grant goes to every caller but a window.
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
              ...(agentTurns && !claudeWorkerRunner
                ? [WORKER_AGENT_GRANTS.execute]
                : []),
              // CAN-9909: the owner answers sign-in host requests and retries
              // a failed account check.
              ...(signInAttempts ? DAEMON_SIGN_IN_OWNER_GRANTS : []),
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
          w5?.events ||
            recoveryWrites ||
            options.pipelines ||
            preparedArchiveWrites
            ? DAEMON_HOOK_PAUSE_CALLER_GRANTS
            : [],
          // The peer-only W5 markers: hook settings (CAN-4413), the
          // conversion to single-repo and repository rules (CAN-9912).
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
            // CAN-9909 Z-ING-a2: core.chat.ingest, for Electron main's chat
            // writes; connectionCaller never gives it to windows.
            ...(agentHost?.modules?.some(
              ({ name }) => name === DAEMON_CHAT_INGEST_MODULE,
            )
              ? DAEMON_CHAT_INGEST_PEER_GRANTS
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
          modelGatewayCustodyModule
            ? [CORE_INTEGRATION_MODEL_GATEWAY_CUSTODY_GRANT]
            : [],
          // CAN-10813: MCP OAuth sign-in's grant; nothing composes it yet.
          [],
          // CAN-10901: the MCP-server-only read, lease-bound like the above.
          executionReadModule ? [VAULT_EXECUTION_READ_MCP_SERVER_GRANT] : [],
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
    workEntryAutoDeleteLeaseHolder = (leaseId): unknown =>
      controlPlane.leases.holder(leaseId);
    timing?.mark('serving');
    pipelineObligations.current = controlPlane.obligations;
    remoteControlHostObligations.current = controlPlane.obligations;
    // Held in the turn the plane armed its idle timer, so it never fires.
    if (serviceLifetime) {
      const release = controlPlane.obligations.hold('service lifetime');
      undo.push(() => Promise.resolve(release()));
    }
    daemonLifetimeReport.current = {
      lifetime: daemonLifetimeMode(options),
      handover: ownerHandover,
    };
    let migration: CanopyControlStreamSession | undefined;
    undo.push(() => controlPlane.close());
    // An ended owner lease keeps its fences until a live owner publishes;
    // only the lease that published a set ends it.
    remoteControlHostLeases.current = controlPlane.leases;
    const offFenceOwners = controlPlane.leases.onEnd((lease, reason) => {
      pluginMutation.leaseEnded(lease.leaseId);
      agentSecrets.leaseEnded(lease.leaseId);
      mutationFence.ownerLeaseEnded(lease.leaseId);
      claudeTerminal.leaseEnded(lease.leaseId, reason);
      claudeTerminalHooks.leaseEnded(lease.leaseId, reason);
      // CAN-9912: a pin on an ended lease keeps its exclusion until it
      // expires, but can no longer be renewed or released.
      repoShadowHosts?.repoShadow.manager?.transportLeaseEnded(lease.leaseId);
      // CAN-9911: an MCP proxy host responder bound under it detaches.
      mcpProxyPort.channel.leaseEnded(lease.leaseId);
      collectionReceipts.leaseEnded(lease.leaseId);
      // CAN-9909: so does a sign-in host responder.
      signInAttempts?.channel.leaseEnded(lease.leaseId);
      // CAN-8039: a lease's tickets and the windows it issued end with it.
      windowAdmission.leaseEnded(lease.leaseId);
      // CAN-9199 S27a: so do the unclaimed chat scope fences begun under it.
      agentHost?.clientLeaseEnded?.(lease.leaseId);
      // CAN-9911: a skillHost responder bound under an ended lease detaches.
      skillWrites?.channel.leaseEnded(lease.leaseId);
      // CAN-9912: a personal-upgrade host responder bound under an ended lease detaches.
      personalUpgradeHostChannel?.leaseEnded(lease.leaseId);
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
    // CAN-9912 L6: once the control plane serves and personal_organization_upgrade
    // is daemon-owned, run startup recovery after workspace context is idle and
    // re-trigger on workspace-context or cloud-account changes (matching desktop's
    // `whenIdle` + `subscribe` recovery hook).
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
              // Keep startup corruption reporting, but leave pending work
              // untouched until onResponderAttached triggers recovery.
              if (!canResumePersonalUpgrade()) {
                await personalUpgradeConversionOwner.validateJournal();
                continue;
              }
              await personalUpgradeConversionOwner.service.resume();
            } catch (error: unknown) {
              try {
                options.personalUpgradeConversion?.onResumeFailure?.();
              } catch {
                /* Recovery observer failures never crash daemon startup. */
              }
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
    let stopping: Promise<ShutdownReport> | undefined;
    const stop = async (reason: string): Promise<ShutdownReport> => {
      githubPrPoller.stop();
      // Before any await: no revocation tick reads or revokes once stopping.
      delegationRevocation?.stop();
      reviewControl?.dispose();
      // Before any await: a removal waiting for saves would hold the drain.
      removalWaits.abort();
      // CAN-9911: pending MCP proxy host requests fail fast.
      mcpProxyPort.channel.close();
      collectionReceipts.close();
      // CAN-9909: open sign-in attempts end and their host requests fail.
      signInAttempts?.close();
      userEnvironment.dispose?.();
      // Before any await: no seed opens and no server proof goes out once
      // the daemon stops.
      spawnOwnerEpoch?.dispose();
      // Before any await: no annotation flip starts while the daemon stops.
      stopAnnotationRetries();
      // Before any await: the Copilot pilot admits no recipient, and its use
      // probe is cancelled. It is quiesced, as seal would, so a refresh in
      // flight saves its successor (which GitHub won't issue again) before
      // phase 7 closes the vault. That closes its vault family for this
      // process; only a new process composes it again.
      copilotPilotStopped = true;
      const copilotProbeSettled = copilotPilotHandle?.stop();
      const copilotDrained = copilotPilotHandle?.pilot.quiesce();
      // Before any await: no personal-upgrade recovery starts while the daemon stops.
      stopPersonalUpgradeRecovery?.();
      // CAN-9912: close personal-upgrade host channel so pending callbacks fail fast.
      personalUpgradeHostChannel?.close();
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
      // At most 2 s, the authority's own bound, as main's Copilot shutdown.
      await copilotDrained;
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
      await shutdownSqliteStoreHosts().catch((error: unknown) => {
        DAEMON_PREFERENCE_LOG.error('SQLite store shutdown failed', error);
      });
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
      if (!(await personalUpgradeRecoverySettled()))
        throw new Error('The personal upgrade recovery has not settled.');
      if (
        copilotProbeSettled &&
        !(await settlesWithin(copilotProbeSettled, settleMs))
      )
        throw new Error('The Copilot use probe has not settled.');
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
      uninstallWorkflowChatSealing?.();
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
    // CAN-10736: the delete commits and checkpoints synchronously, so it
    // starts only once the daemon reports ready.
    if (linearMirror)
      setImmediate(() => {
        if (ownedVault.signal.aborted || stopping) return;
        void clearLinearMirrorAfterReady(linearMirror);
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
