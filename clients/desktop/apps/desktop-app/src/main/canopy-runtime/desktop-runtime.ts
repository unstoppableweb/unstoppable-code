import {
  configureCodexProviderHostPort,
  configureCodexProviderRuntime,
  hasCodexProviderHostPort,
  hasCodexProviderRuntime,
} from '@canopy/core-runtime/node/agent/providers/codex';
import { createCoreWorktreeRecoveryAdapter } from './core-worktree-recovery-adapter';
import {
  guardWorkflowChatStatePort,
  isWorkflowChatScope,
  runWithWorkflowScopeAccess,
} from '../pipeline-editor/workflow-scope-access';
import { createCoreWorktreeSetupAdapter } from './core-worktree-setup-adapter';
import { routeChatArchiveGetQuery } from './daemon-chat-archive-route';
import {
  resolveChatStateReadRoute,
  routeChatAttachmentPreviewQuery,
  routeChatStateQueries,
  routeChatContentQueries,
  type ChatAttachmentPreviewRoute,
  type ChatStateReadRoute,
  type ChatContentReadRoute,
} from './daemon-chat-route';
import {
  wrapChatMessageAdapterWithDaemonQueueRoute,
  type ChatQueueRouteOptions,
} from './daemon-chat-queue-route';
import {
  wrapChatMessageAdapterWithDaemonMessagingRoute,
  type ChatMessagingRouteOptions,
} from './daemon-chat-messaging-route';
import {
  routeChatQueueSnapshotQuery,
  routeChatTurnResumeInstruction,
  wrapAdapterWithDaemonLiveTurnRoute,
} from './daemon-chat-live-turns-route';
import { routeChatSessionOperations } from './daemon-chat-sessions-route';
import { publishCodexReconstructionSeedInDaemon } from './daemon-codex-seed-route';
import { createCoreMemoryChatsAdapter } from './core-memory-chats-adapter';
import { createCoworkFolderAdapter } from './cowork-folder-adapter';
import { createDesktopWorktreeGitAdapter } from './worker-git-worktree-adapter';
import {
  CoreHelperRuns,
  type HelperExecutionWorker,
  type StructuredHelperService,
} from '@canopy/core-runtime/node/agent/helpers';
import {
  createStructuredHelperHost,
  type StructuredHelperHost,
} from '@canopy/desktop-shared/node/agent/helpers/structured-helper-host';
import { createDesktopStructuredHelperPorts } from '../helper-runs/structured-helper-ports';
import { CoreSignInRuns } from '@canopy/core-runtime/node/agent/sign-in';
import { AdvisorActionRuns } from '@canopy/core-runtime/node/agent/advisor';
import { InterfaceToolRegistry } from '@canopy/core-runtime/node/client';
import { setSessionInterfaceToolRegistry } from '@canopy/desktop-shared/node/agent/interface-tool-binding';
import { CoreChatTurnRuns } from '@canopy/core-runtime/node/agent/turns/core-chat-turn-runs';
import { CoreSubagentRuns } from '@canopy/core-runtime/node/agent/turns/core-subagent-runs';
import { withoutDaemonChatHostClaims } from '@canopy/core-runtime/node/agent/turns/daemon-chat-host-claims';
import { isAgentDaemonHostingRequired } from '@canopy/core-runtime/node/agent/hosting';
import { type CoreChatTurnApprovalAuthority } from '@canopy/core-runtime/node/agent/turns';
import {
  CoreDeferredToolReloads,
  type DeferredToolReloadHost,
} from '@canopy/core-runtime/node/agent/deferred-tools';
import { createWorkerAgentAdapter } from './worker-agent-adapter';
import { stopChatTurnExactly } from './chat-turn-stop';
import { desktopDispatchTagsForPrincipal } from './desktop-dispatch-tag-bounds';
import { CoreSummarySchedule } from '@canopy/core-runtime/node/summary/core-summary-schedule';
import { RemoteOperationService } from '@canopy/core-runtime/node/operations/remote';
import { AsyncLocalStorage } from 'node:async_hooks';
import { basename, join, sep } from 'node:path';
import {
  CANOPY_QUERY_DEFINITIONS,
  CANOPY_INSTRUCTION_DEFINITIONS,
  CORE_WORKSPACE_REPO_RULES_QUERIES,
  CORE_PULL_REQUEST_REFERENCE_PREVIEW_QUERY_DEFINITIONS,
  CORE_WORKSPACE_REPO_RULES_INSTRUCTIONS,
  WORKER_AGENT_HELPER_INSTRUCTION_DEFINITIONS,
  WORKER_AGENT_RUN_INSTRUCTION_DEFINITIONS,
  WORKER_AGENT_SIGN_IN_INSTRUCTION_DEFINITIONS,
  WORKER_AGENT_TURN_CONTROL_INSTRUCTION_DEFINITIONS,
  WORKER_CATALOG_INSTRUCTION_DEFINITIONS,
  type CanopyStreamCursor,
  type OperationRecord,
  type CanopyInstructionDefinitionMap,
  type CanopyQueryHandlerMap,
  type CanopyQueryParams,
  type CanopyQueryResult,
  type CanopyStreamHandlerMap,
  type CanopyStreamItem,
  type CanopyStreamParams,
  type CanopyStreamEnd,
  type WorkerFilesystemDirectoryListParams,
  type WorkerFilesystemDirectoryListResult,
  type WorkerFilesystemDocumentBytesQueryParams,
  type WorkerFilesystemFileReadResult,
  type WorkerFilesystemLinkResolveMode,
  type WorkerFilesystemLinkResolveResult,
  type WorkerFilesystemRootsListParams,
  type WorkerFilesystemRootsListResult,
  type WorkerFilesystemSearchResult,
  type WorkerFilesystemWatchParams,
  type CoreChatTranscriptBlocksPageParams,
  type CoreChatTranscriptBlocksPageResult,
  type CoreChatTranscriptPageParams,
  type CoreChatTranscriptPageResult,
  type CoreChatTranscriptSearchParams,
  type CoreChatTranscriptSearchResult,
  type CoreChatToolOutputReadParams,
  type CoreChatToolOutputReadResult,
  INITIATED_WORK_PIPELINE_TRANSIENT_RETRY_SOURCE,
  WORKER_FILESYSTEM_SEARCH_MAX_LIMIT,
  WORKER_GIT_COMMAND_ONLY_GRANTS,
  WORKER_GIT_WORKTREE_ADD_SCHEMA_REVISION,
} from '@canopy/protocol/canopy-core';
import {
  createFilesystemSearchEngine,
  fileWriteLockDirectory,
  readFilesystemDocumentBytesChunk,
  type FilesystemSearchPage,
} from '@canopy/core-runtime/node';
import { getDataDir } from '../lib/paths';
import type { FileIndexingPreferences } from '@canopy/protocol/file-indexing';
import {
  CANOPY_DEFAULT_SHUTDOWN_TIMEOUT_MS,
  createCanopyDispatcher,
} from '@canopy/core-runtime/runtime/dispatcher';
import {
  CanopyOperationError,
  canopyCancelledError,
  canopyDeadlineExceededError,
  canopyUnavailableError,
} from '@canopy/core-runtime/runtime/errors';
import { createCanopyRuntime } from '@canopy/core-runtime/kernel/canopy-runtime';
import { createDirectLocalWorkerTransport } from '@canopy/core-runtime/runtime/local-worker-transport';
import { createWorkerExecutorReceipts } from '@canopy/core-runtime/runtime/worker-executor-receipts';
import { scopeForwardedDispatchTags } from '@canopy/core-runtime/runtime/dispatch-tag-scope';
import {
  type CanopyDispatcher,
  type CanopyDispatcherStreamHandlerMap,
  type CanopyDispatcherHandlerMap,
  type CanopyDispatcherInstructionHandlerMap,
  type CanopyRuntimeQueries,
  type CanopyRuntimeStreams,
  type CanopyHandlerContext,
  type CanopyQueryOptions,
  type CanopyStreamFrame,
  type CanopyStreamHandle,
  type CanopyStreamOptions,
} from '@canopy/core-runtime';
import type {
  ChatCancelRequest,
  ChatStateCommandPort,
  ChatStateSnapshot,
  ChatStateChangedEvent,
  FileContentReadIdentity,
  FileContentResponse,
  FileIndexEntry,
  FileIndexRequest,
  FileIndexResponse,
  RepoFileIndex,
  FileReferenceResolveResponse,
  FileTreeDirectoryResponse,
  FileTreeRootsResponse,
  SidebarItemsFile,
  WorktreeData,
  WorkspaceConfigFile,
  ChatTranscriptBlocksPage,
  ChatTranscriptSearchResult,
  ChatToolOutputResponse,
  WorktreeSummaryData,
} from '@canopy/desktop-shared/types';
import {
  daemonChatSnapshot,
  daemonTranscriptPage,
  daemonTranscriptBlocks,
} from './daemon-chat-view';
import { isDaemonRoutableChatReader } from './daemon-routable-caller';
import {
  createCoreChatStateAdapter,
  createDaemonChatStatePort,
} from './core-chat-state-adapter';
import {
  createCoreChatTurnAdapter,
  routeChatTurnCancel,
} from './core-chat-turn-adapter';
import { createCoreChatQuestionAdapter } from './core-chat-question-adapter';
import { stopSubagentNatively } from '../agent-runs/subagent-native-stop';
import {
  createChatTurnApprovalAuthority,
  type ChatTurnAdmittedRules,
} from '../agent-runs/turn-approval-revision';
import { respondToChatQuestion } from '../chat-questions/respond';
import { getDesktopChatWaits } from '../chat-waits/desktop-chat-waits';
import { installQuestionTurnWaits } from '../chat-questions/question-turn-waits';
import { installApprovalTurnWaits } from '../approvals/approval-turn-waits';
import type { TranscriptPage } from '@canopy/agent-transcript/transcript-storage';
import { createCoreChatEventsAdapter } from './core-chat-events-adapter';
import { createChatEventReplayLog } from '@canopy/core-runtime/node/chat/state/services/chat-event-replay-log';
import {
  createChatEventsRoute,
  type ChatEventsRouteOptions,
} from './daemon-chat-events-route';
import { legacyChatStateEvent } from '@canopy/core-runtime/node/chat/state/services/chat-event-projection';
import {
  coalesceFileIndexBuild,
  fileIndexEntriesPerRoot,
  listFileTreeDirectory,
  listFileTreeRoots,
} from '../services/files-service';
import type { FileBrowserRoot } from '../lib/file-browser-roots';
import { validateId } from '../lib/validation';
import { logMainProcessError } from '../lib/main-process-logging';
import { drainDaemonCoworkCreates } from '../lib/daemon-worktree-settings-route';
import { getChatStateCommandPort } from '../ipc/chat-state';
import {
  createCoreChatCommandAdapter,
  setChatLifecycleDaemonProbe,
} from './core-chat-command-adapter';
import {
  chatLifecycleRoutesToDaemon,
  type ChatLifecycleRouteOptions,
} from './daemon-chat-lifecycle-route';
import {
  routeChatLifecycleInstructions,
  routeChatResetToPoint,
} from './daemon-chat-lifecycle-instructions-route';
import { routeChatBotDecisionOverride } from './daemon-chat-bot-decision-route';
import { commitChatTurnPause } from './daemon-chat-ingest-route';
import { assertAutoArchivePatchOnly } from './auto-archive-principal-guard';
import {
  createChatArchiveEffects,
  withChatArchiveEffects,
  type CoreChatArchiveEffects,
} from '@canopy/core-runtime/node/chat/archive-effects';
import { revokeClosedChatSecrets } from '../agent-secrets/lifecycle';
import {
  answerChatCloseOwnerRequest,
  createElectronChatCloseOwnerHost,
  type ChatCloseTeardownPort,
} from './chat-close-owner-responder';
import { answerElectronChatModelChangeOwnerRequest } from './chat-model-change-owner-responder';
import { ChatCommandKeyFingerprints } from './chat-command-key-fingerprints';
import {
  createCoreChatLocateAdapter,
  createDesktopChatLocateHost,
} from './core-chat-locate-adapter';
import {
  createCoreChatDirectoryAdapter,
  type CoreChatDirectoryHost,
} from './core-chat-directory-adapter';
import { createCoreChatTransferAdapter } from './core-chat-transfer-adapter';
import { getChatStateService } from '../services/chat-state-service';
import { getChatTurnOwnership } from '../services/chat-turn-ownership';
import { createCoreChatMessageAdapter } from './core-chat-message-command-adapter';
import { createCoreChatInputDeliveryAdapter } from './core-chat-input-delivery-adapter';
import {
  createCoreWorkspaceAdapter,
  createCoreWorkspaceReadSnapshots,
  type CoreWorkspaceReadDetail,
  type CoreWorkspaceReadServices,
} from './core-workspace-adapter';
import { daemonWorkspaceReads } from '../lib/daemon-workspace-read-route';
import {
  daemonWorktreeReads,
  withDaemonWorktreeSummaryRead,
} from './daemon-worktree-read-route';
import { daemonOperationReads } from '../lib/daemon-operation-read-route';
import { daemonOperationCancel } from '../lib/daemon-operation-cancel-route';
import { registerDesktopDaemonWorktreeRepairRoute } from './electron-daemon-worktree-repair-access';
import { registerDesktopDaemonWorktreeRepoMembershipRoute } from './electron-daemon-worktree-repo-membership-access';
import { registerDesktopDaemonWorkspaceMetadataRoute } from './electron-daemon-workspace-metadata-access';
import { registerDesktopDaemonWorkspaceScriptsRoute } from './electron-daemon-workspace-scripts-access';
import { registerDesktopDaemonSourceRepoInitRoute } from './electron-daemon-source-repo-init-access';
import { registerDesktopDaemonWorkspaceTypeConvertRoute } from './electron-daemon-workspace-type-convert-access';
import { registerDesktopDaemonWorkspaceRepoRulesRoute } from './electron-daemon-repo-rules-access';
import { registerDesktopDaemonWorkspaceCompositionRoute } from './electron-daemon-workspace-composition-access';
import { registerDesktopDaemonWorkspaceImportRoute } from './electron-daemon-workspace-import-access';
import { registerDesktopDaemonWorktreeSettingsRoute } from './electron-daemon-worktree-settings-access';
import { registerDesktopDaemonWorktreeCreateRoute } from './electron-daemon-worktree-create-access';
import type { CoreReadSnapshotLimits } from '@canopy/core-runtime/node/workspace/core-workspace-read-snapshots';
import { createDesktopLedgerAdapter } from '../ledger/core-ledger-adapter';
import { createCoreCostAdapter } from './core-cost-adapter';
import { createCoreLiveShareTranscriptAdapter } from './core-live-share-transcript-adapter';
import { getDesktopCanopyRuntime } from './desktop-runtime-access';
import { createCoreBotsAdapter, type CoreBotsHost } from './core-bots-adapter';
import { createCoreWorkEntryAdapter } from './core-work-entry-adapter';
import { createCoreSidebarGroupAdapter } from './core-sidebar-group-adapter';
import { createCoreUpdateAdapter } from './core-update-adapter';
import type { CoreFeatureFlagHandlers } from '@canopy/core-runtime/feature-flag';
import { createCoreFeatureFlagAdapter } from './core-feature-flag-adapter';
import { createCoreFeedbackAdapter } from './core-feedback-adapter';
import {
  DESKTOP_STREAM_DEFINITIONS,
  type DesktopStreamDefinitions,
} from './desktop-stream-definitions';
import { createCoreDictationAdapter } from './core-dictation-adapter';
import { createCoreVoiceAdapter } from './core-voice-adapter';
import type { CoreDictationHost } from '@canopy/core-runtime/dictation';
import type { CoreUpdateHost } from '@canopy/core-runtime/update';
import {
  createCoreSearchAdapter,
  type CoreSearchIndex,
} from './core-search-adapter';
import {
  routeCoreSearchQueries,
  type CoreSearchReadRoute,
} from './daemon-search-route';
import { createCoreWorkspaceInstructionsAdapter } from './core-workspace-instructions-adapter';
import { createCoreWorkspaceItemsAdapter } from './core-workspace-items-adapter';
import { createDesktopWorkspaceTextItemProviders } from './core-workspace-note-items-host';
import { createCoreInitiatedWorkSourceAdapter } from './core-initiated-work-source-adapter';
import { createCoreInitiatedWorkHookRunAdapter } from './core-initiated-work-hook-run-adapter';
import { createCoreExecutionAdapter } from './core-execution-adapter';
import { createCoreTerminalSettingsAdapter } from './core-terminal-settings-adapter';
import {
  createCoreLocalSandboxAdapter,
  type DesktopLocalSandboxInstallation,
} from './core-local-sandbox-adapter';
import { createCoreConfigAdapter } from './core-config-adapter';
import { createCoreMemoryAdapter } from './core-memory-adapter';
import { createCoreMemoryMaintenanceAdapter } from './core-memory-maintenance-adapter';
import {
  createCoreArchiveAdapter,
  type CoreArchiveHost,
} from './core-archive-adapter';
import {
  createCoreWatcherAdapter,
  type CoreWatcherHost,
} from './core-watcher-adapter';
import { createCoreManagedDelegationAdapter } from './core-managed-delegation-adapter';
import { createCoreDeferredToolsAdapter } from './core-deferred-tools-adapter';
import { createCoreChatVisualStageAdapter } from './core-chat-visual-stage-adapter';
import { createCoreCatalogAdapter } from './core-catalog-adapter';
import { createCoreMcpAccountAdapter } from './core-mcp-account-adapter';
import { createCoreSuggestedBotsAdapter } from './core-suggested-bots-adapter';
import { accountMcpConnectionsAvailable } from '../mcp/account-catalog';
import { workerOperationReceiptAdapter } from './worker-operation-receipt-adapter';
import { createWorkerCatalogAdapter } from './worker-catalog-adapter';
import { createWorkerVisualAdapter } from './worker-visual-adapter';
import {
  createWorkerSharedArtifactAdapter,
  type WorkerSharedArtifactSourceHost,
} from './worker-shared-artifact-adapter';
import { createDesktopMaterializationResolver } from './catalog-materialization-host';
import {
  DESKTOP_QUERY_DEFINITIONS,
  type DesktopQueryDefinitions,
} from './desktop-query-definitions';
import {
  CoreCatalogMaterializations,
  type CoreCatalogHost,
} from '@canopy/core-runtime/node/catalog';
import { createCoreObservabilityAdapter } from './core-observability-adapter';
import type { CoreHookSourceHost } from '@canopy/core-runtime/node/initiated-work/hook-sources';
import type { HookAction } from '@canopy/desktop-shared/hooks';
import type { CoreWorkspaceInstructionsHost } from '@canopy/core-runtime/node/workspace/workspace-instructions';
import type { CoreWorkspaceItemHandlerOptions } from '@canopy/core-runtime/node/workspace/workspace-items';
import {
  createCoreSharedMultiRepoHandlers,
  type SharedMultiRepoHost,
  type SharedMultiRepoCoordinator,
} from '@canopy/core-runtime/node/workspace/org-shared-multi-repo';
import { createRoutedCorePipelineDefinitionAdapter } from './core-pipeline-definition-adapter';
import { localPipelineDefinitionAdapter } from './local-pipeline-definition-adapter';
import {
  createDesktopDaemonPipelineDefinitionRoute,
  getDesktopPipelineDefinitionRoute,
} from './daemon-pipeline-definition-route';
import { setDefaultPipelineDefinitionRouteProvider } from './pipeline-definition-dispatch';
import { pipelineExecutionReadQueries } from '../lib/daemon-pipeline-execution-route';
import { createCoreScriptDefinitionsAdapter } from './core-script-definitions-adapter';
import { createCoreWorkspaceMetadataAdapter } from './core-workspace-metadata-adapter';
import { createCoreWorkspaceLifecycleAdapter } from './core-workspace-lifecycle-adapter';
import { createCoreWorkspaceGuardedAdapter } from './core-workspace-guarded-adapter';
import { createCoreSourceCompositionAdapter } from './core-source-composition-adapter';
import { createCoreIntegrationAdapter } from './core-integration-adapter';
import { createCorePullRequestAdapter } from './core-pull-request-adapter';
import {
  routePullRequestLifecycleWritesToDaemon,
  routePullRequestReadsToDaemon,
} from './core-pull-request-route-adapter';
import {
  createWorkerScriptAdapter,
  type WorkerScriptAdapter,
} from './worker-script-adapter';
import {
  createWorkerPipelineAdapter,
  type WorkerPipelineAdapter,
} from './worker-pipeline-adapter';
import { createWorkerCodeGraphAdapter } from './worker-code-graph-adapter';
import { createWorkerCodeGraphReadAdapter } from './worker-code-graph-read-adapter';
import { createWorkerGitAdapter } from './worker-git-adapter';
import { createWorkerGitCommitPushAdapter } from './worker-git-commit-push-adapter';
import { createWorkerGitSyncWriteAdapter } from './worker-git-sync-adapter';
import { createWorkerGitRepositoryCreationAdapter } from './worker-git-repository-creation-adapter';
import { registerLocalGitMutationDispatcher } from './worker-git-local-mutations-dispatch';
import { createWorkerGitMergeAdapter } from './worker-git-merge-adapter';
import type {
  WorkerGitBranchListHost,
  WorkerGitBranchWriteHost,
  WorkerGitFactsHost,
} from '@canopy/core-runtime/node/git';
import { localRepoRulesHandler } from '../lib/daemon-workspace-repo-rules-route';
import type { WorkerPipelineExecution } from '@canopy/protocol/canopy-core';
import {
  CorePipelineRuns,
  type PipelineHostRequestBroker,
  pipelineHostCoreCaller,
  settlePipelineHostRequests,
  type CorePipelineDefinitionReplayControls,
  DAEMON_PIPELINE_DEFINITION_PLATFORMS,
} from '@canopy/core-runtime/node/pipeline';
import type { CoreScriptDefinitionsHost } from '@canopy/core-runtime/node/script/core-script-definitions';
import {
  createCoreAnnotationAdapter,
  type CoreAnnotationAdapter,
} from './core-annotation-adapter';
import { publishFileAnnotationsUpdated } from './annotation-update-publisher';
import { createCorePlanAdapter } from './core-plan-adapter';
import {
  createCoreReviewAdapter,
  type CoreReviewAdapter,
} from './core-review-adapter';
import { createDaemonPublicationCommentHandlers } from '../lib/daemon-publication-comment-route';
import {
  setLocalSummaryOperationCanceller,
  cancelLocalSummaryOperation,
  type CoreOperationAdapter,
} from './core-operation-adapter';
import { LocalWorkerExecution } from '@canopy/core-runtime/node/operations/local-worker';
import { requireDaemonOperationAdapter } from './daemon-operations-cutover';
import './daemon-code-graph-reads-cutover';
import './daemon-terminal-reads-cutover';
import './daemon-integration-credential-cutover';
import './daemon-catalog-reads-cutover';
import './daemon-cloud-account-cutover';
import './daemon-pipeline-reads-cutover';
import './daemon-pipelines-cutover';
import { CoreScriptRuns } from '@canopy/core-runtime/node/script/execution';
import { InitiatedWorkEngine } from '@canopy/core-runtime/node/initiated-work/engine';
import {
  createDaemonHookQueueRoute,
  type DesktopHookChatClaims,
  type DesktopHookQueue,
} from './daemon-hook-queue-route';
import {
  logMainProcessDebug,
  logMainProcessWarn,
} from '../lib/main-process-logging';
import {
  createDesktopDeferredToolReloadHost,
  type DesktopDeferredToolReloadPayload,
} from '../deferred-tools/reload-host';
import { setDeferredToolReloads } from '../deferred-tools/reload-coordinator';
import { emitChatTurnWait } from '../agent-runs/turn-runs';
import { PipelineTransientRetries } from '../pipelines/transient-error-retry-scheduler';
import type { CostService } from '../cost-index/service';
import {
  createWorkerFilesystemAdapter,
  WorkerFilesystemAdapterError,
  type WorkerFilesystemServices,
} from './worker-filesystem-adapter';
import { isSafePortableRelativePath } from '@canopy/protocol/safe-relative-path';
import type { FilesystemLinkResolved } from '@canopy/core-runtime/node';
import type { FileBrowserRootsResult } from '../lib/file-browser-roots';
import {
  missingFileContent,
  projectLegacyFileContent,
} from '@canopy/desktop-shared/file-content-projection';
import {
  createWorkerFilesystemReadAdapter,
  DEFAULT_FILE_READ_SERVICES,
  LEGACY_FILE_CONTENT_MAX_BYTES,
  resolveLegacyFileReadIdentity,
  type WorkerFilesystemReadServices,
} from './worker-filesystem-read-adapter';
import {
  createWorkerFilesystemSearchAdapter,
  DEFAULT_FILE_SEARCH_SERVICES,
  type WorkerFilesystemSearchServices,
} from './worker-filesystem-search-adapter';
import {
  createWorkerFilesystemWatchAdapter,
  type WorkerFilesystemWatchAdapterOptions,
} from './worker-filesystem-watch-adapter';
import {
  createCoreChatReadAdapter,
  desktopScreenAttachmentPreview,
  type CoreChatReadServices,
} from './core-chat-read-adapter';
import { LOCAL_DESKTOP_AUTHORITY_ID } from './desktop-runtime-identity';
import { createDesktopSummaryScheduleHost } from './core-summary-schedule-host';
import {
  registerDaemonSummaryOwnerHandler,
  unregisterDaemonSummaryOwnerHandler,
  withDaemonSummaryRegenerate,
} from './daemon-summary-route';
import {
  createCoreSummaryAdapter,
  DESKTOP_SUMMARY_ADAPTER_HOST,
} from './core-summary-adapter';
import type {
  DaemonFilesRoute,
  DaemonFilesRouteRequest,
  DaemonFilesSearchWalk,
} from './daemon-files-route';
import {
  getDesktopDaemonDocumentBytesRoute,
  readDocumentBytesChunkOutcome,
  readDocumentBytesWithChunks,
  resolveDocumentBytesIdentity,
  type DaemonDocumentBytesRoute,
  type DocumentBytesChunkOutcome,
  type DocumentBytesChunkRequest,
  type DocumentBytesReadOutcome,
} from './daemon-document-bytes-route';
import type { DaemonEntryRouteOptions } from './daemon-entry-route';
import {
  routedEntryMutation,
  routedTextSave,
  type CapableDaemonEntryRoute,
  type DaemonEntryRouteRequest,
  type DaemonEntryRouting,
} from './daemon-entry-selection';
import {
  isDaemonWatchSelected,
  type DaemonWatchRoute,
} from './daemon-watch-route';
import { getDesktopDaemonWatchRoute } from './electron-daemon-files-routes';
import type {
  FilesystemEntryDeleteIo,
  FilesystemEntryTransferIo,
  FilesystemFileWriteIo,
} from '@canopy/core-runtime/node';
import { hostOperatingSystem } from '@canopy/core-platform/host-platform';
import { hostPlatformOperatingSystem } from '@canopy/core-platform';
import type {
  FileTreeMutationRequest,
  FileTreeMutationResponse,
} from '@canopy/desktop-shared/types';
import type { CanopyCallerDescriptor } from '@canopy/protocol/canopy-core';
import type { CanopyWorkspaceScope } from '@canopy/protocol/canopy-core';
import { electronTrashServices } from './electron-trash-services';
import {
  DESKTOP_INSTRUCTION_DEFINITIONS,
  type DesktopInstructionDefinitions,
} from './desktop-instruction-definitions';
import {
  createDesktopEntryMutationHost,
  createFileTreeEntryForLegacyIpc,
  createWorkerFilesystemMutationAdapter,
  deleteFileTreeEntryForLegacyIpc,
  saveTextFileForLegacyIpc,
  settleUncertainTextSave,
  transferFileTreeEntryForLegacyIpc,
  type DesktopEntryMutationPlatform,
  type LegacyTextFileSave,
  type LegacyTextFileSaveResult,
} from './worker-filesystem-mutation-adapter';
import {
  createInterfaceToolProvenance,
  type InterfaceToolProvenanceIngest,
} from './interface-tools/interface-tool-provenance';
import { installElectronAgentHostHooks } from '../agent-host-adapters/electron-agent-host';
import { desktopChatTurnFrameSink } from '../lib/chat-host-ports/turn-frames';
import {
  configureAgentSessionHostPort,
  configureAgentSessionRuntime,
  hasAgentSessionHostPort,
  hasAgentSessionRuntime,
  installDelegationLifecycle,
} from '@canopy/core-runtime/node/agent/session';
import {
  configureClaudeRuntime,
  configureClaudeRuntimeHostPort,
  hasClaudeRuntime,
  hasClaudeRuntimeHostPort,
} from '@canopy/core-runtime/node/agent/providers/claude';
import {
  createDesktopClaudeRuntimeHostPort,
  hasDesktopClaudeSessionHost,
  installDesktopClaudeSessionHost,
} from '../agent-host-adapters/desktop-claude-runtime-host';
import {
  configureAntigravityHostPort,
  configureAntigravityRuntime,
  hasAntigravityHostPort,
  hasAntigravityRuntime,
} from '@canopy/core-runtime/node/agent/providers/antigravity';
import {
  configureCopilotHostPort,
  configureCopilotRuntime,
  hasCopilotHostPort,
  hasCopilotRuntime,
} from '@canopy/core-runtime/node/agent/providers/copilot';
import {
  configureCursorHostPort,
  configureCursorRuntime,
  hasCursorHostPort,
  hasCursorRuntime,
} from '@canopy/core-runtime/node/agent/providers/cursor';
import {
  configureOpenCodeHostPort,
  configureOpenCodeRuntime,
  hasOpenCodeHostPort,
  hasOpenCodeRuntime,
} from '@canopy/core-runtime/node/agent/providers/opencode';

/*
 * Electron main composes its agent host here (CAN-9909): `main/index.ts`
 * loads this module before any agent session runs, so the sessions' host
 * hooks answer from Electron's power blocker and windows.
 */
installElectronAgentHostHooks();

// The shared Claude launch helpers answer from main's services (PR 4a).
// Configured at module load so non-session launch callers can read the host
// port before `installDesktopAgentSessionRuntime()` resolves; its members are
// arrow-wrapped so no imported function is captured during module evaluation.
if (!hasClaudeRuntimeHostPort()) {
  configureClaudeRuntimeHostPort(createDesktopClaudeRuntimeHostPort());
}

let installAgentSessionPromise: Promise<void> | undefined;

function allDesktopAgentRuntimesInstalled(): boolean {
  return (
    hasAgentSessionHostPort() &&
    hasAgentSessionRuntime() &&
    hasClaudeRuntimeHostPort() &&
    hasDesktopClaudeSessionHost() &&
    hasClaudeRuntime() &&
    hasAntigravityHostPort() &&
    hasAntigravityRuntime() &&
    hasCopilotHostPort() &&
    hasCopilotRuntime() &&
    hasCursorHostPort() &&
    hasCursorRuntime() &&
    hasOpenCodeHostPort() &&
    hasOpenCodeRuntime() &&
    hasCodexProviderHostPort() &&
    hasCodexProviderRuntime()
  );
}

/**
 * Install Electron main's `AgentSessionHostPort`, `AgentSessionRuntimePort`,
 * Claude runtime, and provider host/runtime ports, including Codex, which is
 * composed only in Electron main.
 * Loaded lazily from `main/index.ts` at startup so non-session importers of
 * `desktop-runtime` (and isolated route tests) do not pull the full agent SDK
 * and session graph at module evaluation time.
 */
export function installDesktopAgentSessionRuntime(): Promise<void> {
  if (allDesktopAgentRuntimesInstalled()) {
    return Promise.resolve();
  }
  installAgentSessionPromise ??= Promise.all([
    import('../agent-host-adapters/desktop-agent-session-host'),
    import('@canopy/desktop-shared/node/agent/session/runtime'),
    import('@canopy/desktop-shared/node/agent/providers/claude/runtime'),
    import('../agents/delegation/lifecycle'),
    import('../agent-host-adapters/desktop-agent-providers-host'),
    import('@canopy/desktop-shared/node/agent/providers/antigravity/runtime'),
    import('@canopy/desktop-shared/node/agent/providers/copilot/runtime'),
    import('@canopy/desktop-shared/node/agent/providers/cursor/runtime'),
    import('@canopy/desktop-shared/node/agent/providers/opencode/runtime'),
    import('../agent-host-adapters/desktop-codex-provider-host'),
    import('@canopy/desktop-shared/node/agent/providers/codex/runtime'),
    import('../agent-host-adapters/desktop-claude-session-host'),
  ])
    .then(
      ([
        { createDesktopAgentSessionHostPort },
        { createAgentSessionRuntime },
        { createClaudeRuntime },
        { desktopDelegationLifecycle },
        { createDesktopAgentProviderHostPorts },
        { createAntigravityProviderRuntime },
        { createCopilotProviderRuntime },
        { createCursorProviderRuntime },
        { createOpenCodeProviderRuntime },
        { createDesktopCodexProviderHostPort },
        { createCodexProviderRuntime },
        { createDesktopClaudeSessionHostPort },
      ]) => {
        // The session port's delegation calls reach main's lifecycle, which
        // routes to core-daemon delegation control when it is selected.
        installDelegationLifecycle(desktopDelegationLifecycle);
        if (!hasAgentSessionHostPort()) {
          configureAgentSessionHostPort(
            createDesktopAgentSessionHostPort({
              turnFrames: {
                ingestProviderEventWithResult: (frame) =>
                  desktopChatTurnFrameSink(
                    getChatStateService(),
                  ).ingestProviderEventWithResult(frame),
              },
            }),
          );
        }
        if (!hasAgentSessionRuntime()) {
          configureAgentSessionRuntime(createAgentSessionRuntime());
        }
        // The moved Claude session reaches main's services through these (PR 4b).
        installDesktopClaudeSessionHost(createDesktopClaudeSessionHostPort);
        // The Claude runtime answers main's IPC and chat services (PR 4a).
        if (!hasClaudeRuntime()) {
          configureClaudeRuntime(createClaudeRuntime());
        }
        const providerHostPorts = createDesktopAgentProviderHostPorts();
        if (!hasAntigravityHostPort()) {
          configureAntigravityHostPort(providerHostPorts.antigravity);
        }
        if (!hasAntigravityRuntime()) {
          configureAntigravityRuntime(createAntigravityProviderRuntime());
        }
        if (!hasCopilotHostPort()) {
          configureCopilotHostPort(providerHostPorts.copilot);
        }
        if (!hasCopilotRuntime()) {
          configureCopilotRuntime(createCopilotProviderRuntime());
        }
        if (!hasCursorHostPort()) {
          configureCursorHostPort(providerHostPorts.cursor);
        }
        if (!hasCursorRuntime()) {
          configureCursorRuntime(createCursorProviderRuntime());
        }
        if (!hasOpenCodeHostPort()) {
          configureOpenCodeHostPort(providerHostPorts.opencode);
        }
        if (!hasOpenCodeRuntime()) {
          configureOpenCodeRuntime(createOpenCodeProviderRuntime());
        }
        if (!hasCodexProviderHostPort()) {
          configureCodexProviderHostPort(createDesktopCodexProviderHostPort());
        }
        if (!hasCodexProviderRuntime()) {
          configureCodexProviderRuntime(
            createCodexProviderRuntime(publishCodexReconstructionSeedInDaemon),
          );
        }
      },
    )
    .catch((error: unknown) => {
      // Do not cache a failed install: a later call retries the imports, and
      // the has*() guards skip whatever was already configured.
      installAgentSessionPromise = undefined;
      throw error;
    });
  return installAgentSessionPromise;
}

/** Deferred: observability loads after the runtime it records. */
const loadInterfaceToolProvenanceIngest =
  async (): Promise<InterfaceToolProvenanceIngest> => {
    const { getExecutionObservabilityIngest } =
      await import('../observability/ingest');
    return {
      noteInterfaceToolCallDelivered: (...args): void =>
        getExecutionObservabilityIngest().noteInterfaceToolCallDelivered(
          ...args,
        ),
      recordInterfaceToolCall: (...args): void =>
        getExecutionObservabilityIngest().recordInterfaceToolCall(...args),
    };
  };

export interface CreateDesktopRuntimeOptions {
  services?: WorkerFilesystemServices;
  getChatStatePort?: () =>
    | (ChatStateCommandPort & Partial<ChatCloseTeardownPort>)
    | null;
  workspaceServices?: CoreWorkspaceReadServices;
  /** Retention bounds for list continuation; defaults otherwise. */
  workspaceReadSnapshotLimits?: CoreReadSnapshotLimits;
  chatServices?: CoreChatReadServices;
  chatCommandPort?: ChatStateCommandPort;
  /** Where the chat state reads run (CAN-6995 S7b-1); the compiled agent host route by default. */
  chatStateReadRoute?: ChatStateReadRoute;
  /** Where `core.chat.events` runs (CAN-9199 S26); the compiled agent host route by default. */
  chatEventsRoute?: ChatEventsRouteOptions;
  /** Where the chat content, receipt and directory reads run (CAN-9913 7.3b); the compiled agent host route by default. */
  chatContentReadRoute?: ChatContentReadRoute;
  /** Where Remote Control attachment previews read (CAN-9199); the compiled agent host route by default. */
  chatAttachmentPreviewRoute?: ChatAttachmentPreviewRoute;
  /** Where chat queue cancel and update run (CAN-9199 S29a); the compiled agent host route by default. */
  chatQueueRoute?: ChatQueueRouteOptions;
  /** Where terminal prompt commits run (CAN-9199 S31a); the compiled agent host route by default. */
  chatMessagingRoute?: ChatMessagingRouteOptions;
  /** Bookkeeping after core archives and restores; null disables it; tests may inject one. */
  chatArchiveEffects?: CoreChatArchiveEffects | null;
  /** Where chat create and update run (CAN-9199 S28); the compiled agent host route by default. */
  chatLifecycleRoute?: ChatLifecycleRouteOptions;
  /** Chat reads behind `core.chat.directory.list`; tests may inject one. */
  chatDirectoryHost?: CoreChatDirectoryHost;
  adapters?: DesktopDomainAdapter[];
  /** Index behind `core.search.query`; defaults to the chat search service. */
  searchIndex?: () => Promise<CoreSearchIndex>;
  /** Where `core.search.query` runs (CAN-9913 7.9h); the compiled agent host route by default. */
  searchReadRoute?: CoreSearchReadRoute;
  localSandbox?: DesktopLocalSandboxInstallation;
  /** Host behind `core.catalog.*`; tests may inject one. */
  catalogHost?: CoreCatalogHost;
  /** Archived containers behind the `core.archive` reads and lock; tests may inject one. */
  archiveHost?: CoreArchiveHost;
  /** Store and visibility behind `core.bots.*`; tests may inject them. */
  botsHost?: CoreBotsHost;
  /** Watcher service behind `core.initiatedWork.watcher.*`; tests may inject one. */
  watcherHost?: CoreWatcherHost;
  /** Shared artifact source reads behind `worker.sharedArtifact.source.*`; tests may inject them. */
  sharedArtifactSourceHost?: WorkerSharedArtifactSourceHost;
  /** Installer behind `core.update.*`; defaults to this process's updater. */
  updateHost?: CoreUpdateHost;
  /** Speech model store behind `core.dictation.*`; defaults to this process's. */
  dictationHost?: CoreDictationHost;
  /** The voices' store behind `core.voice.*`; defaults to this process's. */
  voiceHost?: CoreDictationHost;
  /** Host port for `core.workspace.instructions.*`; defaults to the desktop files. */
  workspaceInstructionsHost?: CoreWorkspaceInstructionsHost;
  /** Hosts and providers for `core.workspace.item.*`; default to the desktop stores. */
  workspaceItems?: Partial<CoreWorkspaceItemHandlerOptions>;
  /** Host port for `core.initiatedWork.source.*`; defaults to the desktop hook files. */
  hookSourceHost?: CoreHookSourceHost<HookAction>;
  sharedMultiRepoHost?: SharedMultiRepoHost;
  /** Host port for `core.script.definition.*`; defaults to the desktop sources. */
  scriptDefinitionsHost?: CoreScriptDefinitionsHost;
  /** `worker.script.*` over this process's local worker (CAN-4143). */
  workerScriptAdapter?: WorkerScriptAdapter;
  /** `worker.pipeline.execution.*`; defaults to the desktop pipeline worker. */
  workerPipelineAdapter?: WorkerPipelineAdapter;
  /** Host port for `worker.git.branch.list`; defaults to the desktop checkouts. */
  workerGitHost?: WorkerGitBranchListHost<string>;
  /** Host port for the CAN-6803 Git facts; defaults to the desktop checkouts. */
  workerGitFactsHost?: WorkerGitFactsHost<string>;
  /**
   * Host port for `worker.git.checkout` and `worker.git.branch.create`;
   * defaults to the desktop checkouts.
   */
  workerGitBranchWriteHost?: WorkerGitBranchWriteHost<string>;
  /** Handler logic for `core.annotation.*`; tests may inject an isolated adapter. */
  annotationAdapter?: CoreAnnotationAdapter;
  /** Handler logic for `core.review.*`; tests may inject an isolated adapter. */
  reviewAdapter?: CoreReviewAdapter;
  /** Handler logic for `core.featureFlag.*`; tests may inject an isolated adapter. */
  featureFlagAdapter?: CoreFeatureFlagHandlers;
  /** Handler logic for `core.feedback.*`; tests may inject an isolated adapter. */
  feedbackAdapter?: DesktopDomainAdapter;
  /**
   * The operation service behind `core.operation.*`; tests may inject one
   * over an isolated ledger. The runtime closes it at shutdown.
   */
  operationAdapter?: CoreOperationAdapter;
  shutdownTimeoutMs?: number;
  /**
   * The opt-in daemon route for file-tree IPC reads. Resolved per routable
   * request; absent keeps every read on the direct reader.
   */
  daemonFilesRoute?: () => DaemonFilesRoute;
  /**
   * Test seam for the document bytes route. `file:read-range` always uses it
   * (the production singleton when absent), whatever `daemonFilesRoute` is.
   * `file:read-document-bytes` uses it when this seam or `daemonFilesRoute`
   * is set, and otherwise reads directly.
   */
  daemonDocumentBytesRoute?: () => DaemonDocumentBytesRoute;
  /**
   * The daemon route for file-tree mutations and text saves,
   * used only for an operation its production selection selects, built per
   * mutation with that mutation's failure callback. It checks the runtime's
   * own mutation host before any daemon contact, and a request its capability
   * check finds the connected daemon can't serve runs in process instead.
   */
  daemonEntryRoute?: (
    host: DaemonEntryRouteOptions['host'],
    onFailure: NonNullable<DaemonEntryRouteOptions['onFailure']>,
  ) => CapableDaemonEntryRoute;
  /**
   * Whether a window's file-tree mutation or text save may use the daemon
   * entry route: its trusted local caller and sender, and a registered,
   * routed worktree. Any other request stays in process, as the route would
   * refuse it. Without it, no request is routed. App Advisor's writes have no
   * sender (`null`, CAN-9912): only their worktree is checked.
   */
  daemonFilesRouteTarget?: (input: {
    readonly scope: CanopyWorkspaceScope;
    readonly caller: CanopyCallerDescriptor;
    readonly senderId: number | null;
  }) => boolean;
  /**
   * The opt-in daemon route for file-tree IPC watches (CAN-3166). Defaults to
   * the production watch route when `daemonEntryRoute` is wired (production
   * main), and stays absent in harnesses that supply neither.
   */
  daemonWatchRoute?: () => DaemonWatchRoute;
  /**
   * Whether this host routes file-tree watches to the daemon; the host's
   * DAEMON_WATCH_PLATFORMS selection by default. Unselected hosts never
   * resolve the route, so building it cannot turn on the Files consumer.
   */
  daemonWatchSelected?: () => boolean;
  /**
   * Native watch and resolution dependencies for `worker.filesystem.watch`,
   * used for in-process watches and when the daemon watch route falls back.
   */
  filesystemWatch?: Omit<
    WorkerFilesystemWatchAdapterOptions,
    'onAttached' | 'onAttachFailed'
  >;
  /** Roots source for `worker.filesystem.file.read`; tests inject one. */
  fileReadServices?: WorkerFilesystemReadServices;
  /** Roots, preferences and Git for `worker.filesystem.search`. */
  fileSearchServices?: WorkerFilesystemSearchServices;
  /**
   * The `PlatformServices` members `worker.filesystem.entry.*` uses. Defaults
   * to this host's OS and the Electron Trash adapter; a value without
   * `trash` makes every Trash request fail before any effect.
   */
  platform?: DesktopEntryMutationPlatform;
  /** Test seams around `worker.filesystem.entry.delete`'s effect. */
  entryDeleteIo?: FilesystemEntryDeleteIo;
  /** Test seams around `worker.filesystem.entry.copy` and `.move` effects. */
  entryTransferIo?: FilesystemEntryTransferIo;
  /** Test seams around `worker.filesystem.file.write` and `.directory.create`. */
  fileWriteIo?: FilesystemFileWriteIo;
  /** Host behind deferred-tool reloads (CAN-4127); tests may inject it. */
  deferredToolReloadHost?: DeferredToolReloadHost<DesktopDeferredToolReloadPayload>;
}

function defaultEntryMutationPlatform(): DesktopEntryMutationPlatform {
  // Only win32 changes the path rules; any other host keeps POSIX's. Text
  // saves lock under the data root that core-daemon shares.
  return {
    os: hostOperatingSystem() ?? 'linux',
    trash: electronTrashServices,
    ...sharedFileWriteLock(),
  };
}

/** No resolvable data dir keeps a replace serialized in this process only. */
function sharedFileWriteLock(): { fileWriteLockDirectory?: string } {
  try {
    return { fileWriteLockDirectory: fileWriteLockDirectory(getDataDir()) };
  } catch {
    return {};
  }
}

export interface DesktopDomainAdapter {
  queries?: Partial<CanopyDispatcherHandlerMap<DesktopQueryDefinitions>>;
  instructions?: Partial<
    CanopyDispatcherInstructionHandlerMap<DesktopInstructionDefinitions>
  >;
  streams?: Partial<CanopyStreamHandlerMap<CanopyHandlerContext>>;
}

interface RootsProjectionContext {
  kind: 'roots';
  /** Set only by the file-tree IPC handlers; other callers stay direct. */
  route?: DaemonFilesRouteRequest;
  legacyResult?: FileTreeRootsResponse;
}

interface DirectoryProjectionContext {
  kind: 'directory';
  route?: DaemonFilesRouteRequest;
  legacyResult?: FileTreeDirectoryResponse;
}

type FileTreeProjectionContext =
  | RootsProjectionContext
  | DirectoryProjectionContext;

/** One scoped `file:read-content` request's projection state. */
interface FileReadProjectionContext {
  /** Set only by the `file:read-content` IPC handler; other callers stay direct. */
  route?: DaemonFilesRouteRequest;
  roots?: {
    projectId: string;
    worktreeId: string;
    value: Awaited<
      ReturnType<WorkerFilesystemReadServices['getFileBrowserRoots']>
    >;
  };
  read?: Parameters<typeof projectLegacyFileContent>[0];
  /** A markdown base outside every root, as the renderer spelled it. */
  linkHostBase?: string;
  link?: FilesystemLinkResolved;
}

/** A `file-reference:resolve` request, addressed as the renderer sent it. */
export interface DesktopLinkResolveRequest {
  scope: { workspaceId: string; worktreeId: string };
  mode: WorkerFilesystemLinkResolveMode;
  href: string;
  /** Markdown mode: the host path of the file the link is relative to. */
  baseFilePath?: string;
}

type LinkBaseProjection =
  | { kind: 'root'; fileRootId: string; relativePath: string }
  | { kind: 'host'; absolutePath: string };

/**
 * Projects a markdown base path onto the deepest root whose spelling
 * contains it. Lexical on purpose: URL resolution uses the base's spelling,
 * and `<root>/<relativePath>` rebuilds that spelling exactly. A base no root
 * spells, or one that is not a safe root-relative file path (a root itself,
 * a trailing separator, `.` or `..` segments), stays a host path.
 */
function projectLinkBase(
  roots: FileBrowserRootsResult,
  baseFilePath: string,
): LinkBaseProjection {
  let owner: {
    fileRootId: string;
    relativePath: string;
    depth: number;
  } | null = null;
  for (const root of roots.roots) {
    const trimmed = root.absolutePath.replace(/[\\/]+$/, '');
    const prefix = trimmed === '' ? root.absolutePath : trimmed;
    if (!baseFilePath.startsWith(prefix)) continue;
    const rest = baseFilePath.slice(prefix.length);
    // A backslash is a file name character on POSIX, a separator on Windows.
    if (!(sep === '\\' ? /^[\\/]/ : /^\//).test(rest)) continue;
    const relativePath =
      sep === '\\' ? rest.slice(1).replace(/\\/g, '/') : rest.slice(1);
    if (!isSafePortableRelativePath(relativePath)) continue;
    if (owner && owner.depth >= prefix.length) continue;
    owner = { fileRootId: root.repoId, relativePath, depth: prefix.length };
  }
  return owner
    ? {
        kind: 'root',
        fileRootId: owner.fileRootId,
        relativePath: owner.relativePath,
      }
    : { kind: 'host', absolutePath: baseFilePath };
}

/**
 * Link failures the legacy projections answer as `null`: every typed
 * `worker.filesystem.link.*` failure, and a request the operation's schema
 * refuses (an over-long link).
 */
function isUnresolvedLink(error: unknown): boolean {
  return (
    error instanceof CanopyOperationError &&
    (error.payload.code?.startsWith('worker.filesystem.link.') === true ||
      (error.payload.code === undefined &&
        error.payload.kind === 'invalid_argument'))
  );
}

/** One root's pages of a `file-index:get` projection. */
interface FileSearchProjectionContext {
  /** Set only by the `file-index:get` IPC handler; other callers stay direct. */
  route?: { request: DaemonFilesRouteRequest; walk: DaemonFilesSearchWalk };
  projectId: string;
  worktreeId: string;
  root: FileBrowserRoot;
  fileIndexing: FileIndexingPreferences;
  page: FilesystemSearchPage | null;
}

/** A scoped `file:read-content` request, addressed as the renderer sent it. */
export interface DesktopFileContentRequest {
  scope: { workspaceId: string; worktreeId: string };
  /** Absent when a browser names only `file` (CAN-8398 R-a). */
  absolutePath?: string;
  /** When set, read as addressed instead of mapping `absolutePath`. */
  file?: FileContentReadIdentity;
}

/** The legacy file-tree projection's view of one watch stream's attachment. */
interface WatchProjectionContext {
  attached(): void;
  failed(error: unknown): void;
}

type FileTreeWatchHandle = CanopyStreamHandle<
  CanopyStreamItem<'worker.filesystem.watch'>,
  CanopyStreamEnd<'worker.filesystem.watch'>
>;

/**
 * A relay hand-off's in-process handle whose close also takes it out of
 * `tracked` explicitly, rather than relying on its stream emitting `end` on
 * close (CAN-3166). Everything else reads through to the inner handle.
 */
export function untrackOnClose<
  T extends CanopyStreamHandle<
    CanopyStreamItem<'worker.filesystem.watch'>,
    CanopyStreamEnd<'worker.filesystem.watch'>
  >,
>(tracked: Set<T>, inner: T): FileTreeWatchHandle {
  return {
    get requestId() {
      return inner.requestId;
    },
    get openResult() {
      return inner.openResult;
    },
    frames: inner.frames,
    onFrame: (next) => inner.onFrame(next),
    close: (): void => {
      tracked.delete(inner);
      inner.close();
    },
  };
}

interface WorkspaceProjectionContext {
  /** Trusted scoped legacy read: finish before projecting or pinning a page. */
  completeWorktreeRead?: () => never;
  /** Unpaged legacy list read: finish before projecting or pinning pages. */
  completeListing?: () => never;
  sidebar?: SidebarItemsFile;
  sidebarDetail?: CoreWorkspaceReadDetail;
  config?: WorkspaceConfigFile;
  configDetail?: CoreWorkspaceReadDetail;
  worktrees?: WorktreeData[];
  worktreesDetail?: CoreWorkspaceReadDetail;
  worktree?: WorktreeData;
  worktreeDetail?: CoreWorkspaceReadDetail;
}

interface ChatReadProjectionContext {
  requestId?: string;
  toolOutputRead?: Promise<ChatToolOutputResponse>;
  legacyResult?:
    | TranscriptPage
    | ChatTranscriptSearchResult
    | ChatToolOutputResponse
    | ChatTranscriptBlocksPage;
}

export interface DesktopCanopyDispatcher extends CanopyDispatcher<
  DesktopQueryDefinitions & CanopyRuntimeQueries,
  DesktopInstructionDefinitions,
  DesktopStreamDefinitions & CanopyRuntimeStreams
> {
  daemonChatStatePort?: ChatStateCommandPort;
  openChatEventsForLegacyIpc(
    params: CanopyStreamParams<'core.chat.events'>,
    options: CanopyStreamOptions<
      CanopyStreamFrame<
        CanopyStreamItem<'core.chat.events'>,
        CanopyStreamEnd<'core.chat.events'>
      >
    >,
  ): Promise<{
    handle: CanopyStreamHandle<
      CanopyStreamItem<'core.chat.events'>,
      CanopyStreamEnd<'core.chat.events'>
    >;
    takeLegacyEvent: (cursor: CanopyStreamCursor) => ChatStateChangedEvent;
  }>;
  /** Resolves the original event for a legacy-push frame, including from `onFrame`. */
  takeChatEventForLegacyIpc(cursor: CanopyStreamCursor): ChatStateChangedEvent;
  closeChatEventsForLegacyIpc(): void;
  /** Serialized replay controls for core pipeline definition recovery (CAN-8244). */
  readonly pipelineDefinitionReplays: CorePipelineDefinitionReplayControls;
  /**
   * Whether file-tree watches go through the daemon watch route on this
   * host: the one selection both the watch and its roots lookup follow.
   */
  isFileTreeWatchDaemonRouted?(): boolean;
  /**
   * Opens a `worker.filesystem.watch` stream for the file-tree IPC, routed
   * through the daemon watch route when selected and eligible, or in process
   * otherwise. `attached` settles once attached, or rejects with the original
   * failure when the stream ends first.
   */
  openFileTreeWatchForLegacyIpc(
    params: WorkerFilesystemWatchParams,
    options: CanopyStreamOptions<
      CanopyStreamFrame<
        CanopyStreamItem<'worker.filesystem.watch'>,
        CanopyStreamEnd<'worker.filesystem.watch'>
      >
    >,
    route?: DaemonFilesRouteRequest,
  ): Promise<{
    handle: FileTreeWatchHandle;
    attached: Promise<void>;
    /** Per-root route state, including open-time fallback and later hand-off. */
    isDaemonRouted?: () => boolean;
  }>;
  /**
   * Opens an in-process `gitHead` watch stream for main's branch observer,
   * with the same `attached` contract as the file-tree projection.
   */
  openGitHeadWatchForBranchObserver(
    params: Pick<WorkerFilesystemWatchParams, 'scope' | 'fileRootId'>,
    options: CanopyStreamOptions<
      CanopyStreamFrame<
        CanopyStreamItem<'worker.filesystem.watch'>,
        CanopyStreamEnd<'worker.filesystem.watch'>
      >
    >,
  ): Promise<{ handle: FileTreeWatchHandle; attached: Promise<void> }>;
  /** Closes every in-process watch stream; runs before runtime shutdown. */
  closeFileTreeWatchesForLegacyIpc(): void;
  /** Ends the paused search walks of a caller that is gone. */
  releaseSearchWalks(owner: string): void;
  queryChatStateForLegacyIpc(
    params: CanopyQueryParams<'core.chat.snapshot.get'>,
    options: CanopyQueryOptions,
  ): Promise<{
    canonicalResult: CanopyQueryResult<'core.chat.snapshot.get'>;
    legacyResult: ChatStateSnapshot;
  }>;
  querySummaryForLegacyIpc(
    params: CanopyQueryParams<'core.summary.get'>,
    options: CanopyQueryOptions,
  ): Promise<{
    canonicalResult: CanopyQueryResult<'core.summary.get'>;
    legacyResult: WorktreeSummaryData | null;
  }>;
  isShuttingDown(): boolean;
  /**
   * Dispatch and placement records for work on the builtin local worker
   * (CAN-4132): each worker instruction a core domain sends becomes a child
   * of its parent operation, recorded before it starts.
   */
  readonly localWorker: LocalWorkerExecution;
  /**
   * Script runs (CAN-4143): each a `core.script.run` operation whose
   * `worker.script.execute` dispatch runs on the local worker.
   */
  readonly scriptRuns: CoreScriptRuns;
  /** Helper model calls (CAN-4122): each a core.helper.run operation whose worker.agent.helper.run dispatch runs on the local worker. */
  readonly helperRuns: CoreHelperRuns;
  /** Structured helper model calls (CAN-9909): policy pre-flight, routing and audit, then a core.helper.run whose worker runs the staged request. */
  readonly structuredHelpers: StructuredHelperService;
  /** Provider sign-in attempts (CAN-5070): each a core.signIn.run operation whose worker.agent.signIn.run dispatch runs on the local worker. */
  readonly signInRuns: CoreSignInRuns;
  /** Catalog materialization (CAN-4123): the core resolves a chat's selection and the daemon worker materializes it under an immutable id (CAN-9911). */
  readonly catalogMaterializations: CoreCatalogMaterializations;
  /** App Advisor writes as keyed operations (CAN-4133). */
  readonly appAdvisorActions: AdvisorActionRuns;
  /**
   * In process: the operation once it ends, or a rejection when the signal
   * stops the wait. App Advisor's marketplace refresh waits on it (CAN-6002).
   */
  waitForOperation(
    operationId: string,
    signal?: AbortSignal,
  ): Promise<OperationRecord>;
  /** Worktree summary generations (CAN-4114): each a core.summary.regenerate operation that survives restart. */
  readonly summarySchedule: CoreSummarySchedule;
  /** Deferred-tool reloads (CAN-4127): the core drives search/load reloads and their resume. */
  readonly deferredToolReloads: CoreDeferredToolReloads<DesktopDeferredToolReloadPayload>;
  /** Chat turns (CAN-4115): each a core.chat.turn.run operation whose worker.agent.turn.run dispatch runs on the local worker. */
  readonly chatTurnRuns: CoreChatTurnRuns<ChatTurnAdmittedRules>;
  /** The approval authority chat turn launches are admitted against (CAN-6995). */
  readonly chatTurnApprovals: CoreChatTurnApprovalAuthority<ChatTurnAdmittedRules>;
  /** Managed subagent runs (CAN-4115). */
  readonly subagentRuns: CoreSubagentRuns;
  /** Lease-bound interface agent tools (CAN-4131). In memory; leases are opened by the renderer relay host. */
  readonly interfaceTools: InterfaceToolRegistry;
  /**
   * Initiated work (CAN-4144): each hook firing is a `core.initiatedWork.run`
   * operation with its gates, target queue and cancellation.
   */
  readonly initiatedWork: InitiatedWorkEngine;
  /** A pipeline's automatic transient retries (CAN-4175), started from main. */
  readonly pipelineTransientRetries: PipelineTransientRetries;
  /** Hook chat start claims, on core-daemon (CAN-9909 H2 A). */
  readonly hookChatClaims: DesktopHookChatClaims;
  /** Queued hook chats and pipelines (CAN-5081), on core-daemon (H2 A). */
  readonly hookQueue: DesktopHookQueue;
  /**
   * Pipeline runs (CAN-4140): each run is a core operation whose start and
   * cancel are dispatched to the local worker.
   */
  readonly pipelineRuns: CorePipelineRuns;
  /** The local worker's host step requests, which core settles. */
  readonly pipelineHostRequests: PipelineHostRequestBroker;
  /**
   * Without `pageSize` or `cursor`, a listing that spans pages ends at its
   * legacy capture: `canonicalResult` is null and no continuation is pinned
   * (CAN-7181). Callers that page pass `pageSize`.
   */
  queryWorkspaceListForLegacyIpc(
    params: CanopyQueryParams<'core.workspace.list'>,
    options: CanopyQueryOptions,
  ): Promise<{
    canonicalResult: CanopyQueryResult<'core.workspace.list'> | null;
    legacyResult: SidebarItemsFile;
    /** Authority of the read that produced `legacyResult`, when known. */
    legacyAuthority?: CoreWorkspaceReadDetail;
  }>;
  queryWorkspaceGetForLegacyIpc(
    params: CanopyQueryParams<'core.workspace.get'>,
    options: CanopyQueryOptions,
  ): Promise<{
    canonicalResult: CanopyQueryResult<'core.workspace.get'> | null;
    legacyResult: WorkspaceConfigFile;
    /** Authority of the read that produced `legacyResult`, when known. */
    legacyAuthority?: CoreWorkspaceReadDetail;
  }>;
  /**
   * Without `pageSize` or `cursor`, a listing that spans pages ends at its
   * legacy capture: `canonicalResult` is null and no continuation is pinned
   * (CAN-7181). Callers that page pass `pageSize`.
   */
  queryWorktreeListForLegacyIpc(
    params: CanopyQueryParams<'core.worktree.list'>,
    options: CanopyQueryOptions,
  ): Promise<{
    canonicalResult: CanopyQueryResult<'core.worktree.list'> | null;
    legacyResult: SidebarItemsFile | WorktreeData[];
    /** Authority of the read that produced `legacyResult`, when known. */
    legacyAuthority?: CoreWorkspaceReadDetail;
  }>;
  /** Full trusted legacy read; never exposes a canonical page or continuation. */
  readWorktreeListForLegacy(
    workspaceId: string,
    options: CanopyQueryOptions,
  ): Promise<{
    legacyResult: WorktreeData[];
    legacyAuthority?: CoreWorkspaceReadDetail;
  }>;
  queryWorktreeGetForLegacyIpc(
    params: CanopyQueryParams<'core.worktree.get'>,
    options: CanopyQueryOptions,
  ): Promise<{
    canonicalResult: CanopyQueryResult<'core.worktree.get'> | null;
    legacyResult: WorktreeData;
    /** Authority of the read that produced `legacyResult`, when known. */
    legacyAuthority?: CoreWorkspaceReadDetail;
  }>;
  queryFileTreeRootsForLegacyIpc(
    params: WorkerFilesystemRootsListParams,
    options: CanopyQueryOptions,
    route?: DaemonFilesRouteRequest,
  ): Promise<{
    canonicalResult: WorkerFilesystemRootsListResult;
    legacyResult: FileTreeRootsResponse;
  }>;
  queryFileTreeDirectoryForLegacyIpc(
    params: WorkerFilesystemDirectoryListParams,
    options: CanopyQueryOptions,
    route?: DaemonFilesRouteRequest,
  ): Promise<{
    canonicalResult: WorkerFilesystemDirectoryListResult;
    legacyResult: FileTreeDirectoryResponse;
  }>;
  /**
   * Scoped `file:read-content` over `worker.filesystem.file.read`. A path
   * that does not exist answers `missing` with no canonical result, as the
   * legacy reader did.
   */
  queryFileContentForLegacyIpc(
    request: DesktopFileContentRequest,
    options: CanopyQueryOptions,
    route?: DaemonFilesRouteRequest,
  ): Promise<{
    canonicalResult: WorkerFilesystemFileReadResult | null;
    legacyResult: FileContentResponse;
  }>;
  /**
   * Scoped `file:read-document-bytes` over `worker.filesystem.documentBytes.read`
   * (CAN-9912 L6).
   */
  queryDocumentBytesForLegacyIpc(
    request: {
      readonly scope: {
        readonly workspaceId: string;
        readonly worktreeId: string;
      };
      readonly absolutePath: string;
      readonly maxFileBytes: number;
    },
    options: CanopyQueryOptions,
    route?: DaemonFilesRouteRequest,
  ): Promise<DocumentBytesReadOutcome>;
  /**
   * Scoped `file:read-range` over `worker.filesystem.documentBytes.read`:
   * one chunk of a paired phone's download.
   */
  queryDocumentBytesChunkForLegacyIpc(
    request: DocumentBytesChunkRequest,
    options: CanopyQueryOptions,
    route: DaemonFilesRouteRequest,
  ): Promise<DocumentBytesChunkOutcome>;
  /**
   * `file-index:get` over `worker.filesystem.search`: one search per root,
   * paged, inside the shared index coalescer. The response is the legacy
   * index; local paths come from the walk.
   */
  queryFileIndexForLegacyIpc(
    request: FileIndexRequest,
    options: CanopyQueryOptions,
    route?: DaemonFilesRouteRequest,
    /** Home's child repo scope: only that root, capped as the only one. */
    repoId?: string,
  ): Promise<FileIndexResponse>;
  /**
   * `file-reference:resolve` over `worker.filesystem.link.resolve`. Every
   * link failure answers `null`, as the legacy resolvers did; a roots read
   * failure still throws.
   */
  queryLinkResolveForLegacyIpc(
    request: DesktopLinkResolveRequest,
    options: CanopyQueryOptions,
    route?: DaemonFilesRouteRequest,
  ): Promise<{
    canonicalResult: WorkerFilesystemLinkResolveResult | null;
    legacyResult: FileReferenceResolveResponse;
  }>;
  queryChatTranscriptPageForLegacyIpc(
    params: CoreChatTranscriptPageParams,
    options: CanopyQueryOptions,
  ): Promise<{
    canonicalResult: CoreChatTranscriptPageResult;
    legacyResult: TranscriptPage;
  }>;
  /** A blocks page read as the caller, with its stored host paths kept. */
  queryChatTranscriptBlocksForLegacyIpc(
    params: CoreChatTranscriptBlocksPageParams,
    options: CanopyQueryOptions,
  ): Promise<{
    canonicalResult: CoreChatTranscriptBlocksPageResult;
    legacyResult: ChatTranscriptBlocksPage;
  }>;
  queryChatTranscriptSearchForLegacyIpc(
    params: CoreChatTranscriptSearchParams,
    options: CanopyQueryOptions,
    requestId?: string,
  ): Promise<{
    canonicalResult: CoreChatTranscriptSearchResult;
    legacyResult: ChatTranscriptSearchResult;
  }>;
  queryChatToolOutputForLegacyIpc(
    params: CoreChatToolOutputReadParams,
    options: CanopyQueryOptions,
    requestId?: string,
  ): Promise<{
    canonicalResult: CoreChatToolOutputReadResult;
    legacyResult: ChatToolOutputResponse;
  }>;
  /**
   * A `file-tree:mutate` delete over `worker.filesystem.entry.delete`,
   * answered and failing as `mutateFileTree` did.
   */
  deleteFileTreeEntryForLegacyIpc(
    request: Extract<FileTreeMutationRequest, { operation: 'delete' }>,
    options: { caller: CanopyCallerDescriptor },
    route?: DaemonEntryRouteRequest,
  ): Promise<FileTreeMutationResponse>;
  /**
   * A `file-tree:mutate` copy or move over `worker.filesystem.entry.copy` or
   * `.move`, answered and failing as `mutateFileTree` did.
   */
  transferFileTreeEntryForLegacyIpc(
    request: Extract<FileTreeMutationRequest, { operation: 'copy' | 'move' }>,
    options: { caller: CanopyCallerDescriptor },
    route?: DaemonEntryRouteRequest,
  ): Promise<FileTreeMutationResponse>;
  /**
   * A `file-tree:mutate` create over `worker.filesystem.directory.create` and
   * `.file.write`, answered and failing as `mutateFileTree` did.
   */
  createFileTreeEntryForLegacyIpc(
    request: Extract<
      FileTreeMutationRequest,
      { operation: 'create-file' | 'create-directory' }
    >,
    options: { caller: CanopyCallerDescriptor },
    route?: DaemonEntryRouteRequest,
  ): Promise<FileTreeMutationResponse>;
  /**
   * A `file:save-content` text save over `worker.filesystem.file.write`;
   * `unrouted` leaves a save-only root to the caller's direct write.
   */
  saveTextFileForLegacyIpc(
    save: LegacyTextFileSave,
    options: { caller: CanopyCallerDescriptor },
    route?: DaemonFilesRouteRequest,
  ): Promise<LegacyTextFileSaveResult>;
}

let activeDesktopRuntime: DesktopCanopyDispatcher | null = null;

export function getActiveDesktopRuntime(): DesktopCanopyDispatcher {
  if (activeDesktopRuntime?.state !== 'accepting')
    throw new Error('Desktop Canopy runtime is unavailable.');
  return activeDesktopRuntime;
}

export function getActiveDesktopRuntimeIfAccepting(): DesktopCanopyDispatcher | null {
  return activeDesktopRuntime?.state === 'accepting'
    ? activeDesktopRuntime
    : null;
}

/**
 * Once the legacy read was captured, a canonical projection, validation or
 * list-retention failure must not replace it: legacy callers get
 * `canonicalResult: null`. A refused list cursor is never captured.
 */
function recoverLegacyWorkspaceRead(error: unknown, captured: unknown): null {
  if (
    captured !== undefined &&
    error instanceof CanopyOperationError &&
    (error.payload.kind === 'invalid_argument' ||
      error.payload.kind === 'internal' ||
      error.payload.kind === 'resource_exhausted')
  ) {
    return null;
  }
  throw error;
}

let closeOwnerRegistered = false;

/** Bind main's live services once, keeping the responder independent of desktop storage. */
async function registerDaemonChatCloseOwnerHandler(
  getPort: CreateDesktopRuntimeOptions['getChatStatePort'],
): Promise<void> {
  if (closeOwnerRegistered) return;
  closeOwnerRegistered = true;
  const { setDaemonPipelineOwnerScopeHandler } =
    await import('../pipelines/daemon-pipeline-owner');
  const host = createElectronChatCloseOwnerHost({
    getPort,
    hasTerminalTurn: async (target) => {
      const { getClaudeTerminalSessionService } =
        await import('../integration/claude-terminal-session-service');
      return getClaudeTerminalSessionService().runningAutomationTurn(target);
    },
    loadBookkeeping: () => import('../lib/chat-archive-bookkeeping'),
  });
  setDaemonPipelineOwnerScopeHandler('core:chat-close', (envelope) =>
    answerChatCloseOwnerRequest(envelope, host),
  );
}

/** Rows of one chat id the search index can hold: live, archived, plan. */
const CHAT_SCOPE_LOOKUP_LIMIT = 20;

export function createDesktopRuntime(
  options: CreateDesktopRuntimeOptions = {},
): DesktopCanopyDispatcher {
  const projectionContext = new AsyncLocalStorage<FileTreeProjectionContext>();
  const chatProjectionContext = new AsyncLocalStorage<{
    legacyResult?: ChatStateSnapshot;
  }>();
  const summaryProjectionContext = new AsyncLocalStorage<{
    legacyResult?: WorktreeSummaryData | null;
  }>();
  const chatLocateAdapter = createCoreChatLocateAdapter(
    createDesktopChatLocateHost(),
  );
  const chatEventReplay = createChatEventReplayLog(
    options.getChatStatePort ?? ((): ChatStateCommandPort | null => null),
  );
  // CAN-8244 phase 01f1: snapshot and list reads are guarded per workflow
  // assistant scope. The event replay and events stream stay unguarded
  // until phase 01f2 filters outbound events.
  const getGuardedChatStatePort = (): ChatStateCommandPort | null => {
    const port = options.getChatStatePort?.() ?? null;
    return port && guardWorkflowChatStatePort(port);
  };
  const chatStateReadRoute = resolveChatStateReadRoute(
    options.chatStateReadRoute,
  );
  // Created before chatStateAdapter so transcript in-process handlers can be
  // passed to routeChatStateQueries without a lazy reference.
  const chatReadProjectionContext =
    new AsyncLocalStorage<ChatReadProjectionContext>();
  const captureToolOutput = (result: ChatToolOutputResponse): void => {
    const context = chatReadProjectionContext.getStore();
    if (context) context.legacyResult = result;
  };
  const chatAdapter = createCoreChatReadAdapter(options.chatServices, {
    requestId: (): string | undefined =>
      chatReadProjectionContext.getStore()?.requestId,
    page: (result): void => {
      const context = chatReadProjectionContext.getStore();
      if (context) context.legacyResult = result;
    },
    search: (result): void => {
      const context = chatReadProjectionContext.getStore();
      if (context) context.legacyResult = result;
    },
    toolOutput: captureToolOutput,
    toolOutputPending: (read): void => {
      const context = chatReadProjectionContext.getStore();
      if (context) context.toolOutputRead = read;
    },
    blocks: (result): void => {
      const context = chatReadProjectionContext.getStore();
      if (context) context.legacyResult = result;
    },
  });
  const chatStateAdapter = routeChatStateQueries(
    {
      ...createCoreChatStateAdapter(
        getGuardedChatStatePort,
        {
          captureState: (result): void => {
            const context = chatProjectionContext.getStore();
            if (context) context.legacyResult = result;
          },
        },
        chatEventReplay,
      ),
      'core.chat.transcript.search': chatAdapter['core.chat.transcript.search'],
      'core.chat.transcript.page': chatAdapter['core.chat.transcript.page'],
      'core.chat.transcript.blocks.page':
        chatAdapter['core.chat.transcript.blocks.page'],
    },
    runWithWorkflowScopeAccess,
    options.chatStateReadRoute,
  );
  const workspaceProjectionContext =
    new AsyncLocalStorage<WorkspaceProjectionContext>();
  // List continuation lives and ends with this runtime.
  const workspaceReadSnapshots = createCoreWorkspaceReadSnapshots(
    options.workspaceReadSnapshotLimits,
  );
  const workspaceAdapter = createCoreWorkspaceAdapter(
    options.workspaceServices,
    {
      captureSidebar: (result, detail): void => {
        const context = workspaceProjectionContext.getStore();
        if (!context) return;
        context.sidebar = result;
        context.sidebarDetail = detail;
      },
      captureConfig: (result, detail): void => {
        const context = workspaceProjectionContext.getStore();
        if (!context) return;
        context.config = result;
        context.configDetail = detail;
      },
      captureWorktrees: (result, detail): void => {
        const context = workspaceProjectionContext.getStore();
        if (!context) return;
        context.worktrees = result;
        context.worktreesDetail = detail;
        context.completeWorktreeRead?.();
      },
      captureWorktree: (result, detail): void => {
        const context = workspaceProjectionContext.getStore();
        if (!context) return;
        context.worktree = result;
        context.worktreeDetail = detail;
      },
      listingSpansPages: (): void => {
        workspaceProjectionContext.getStore()?.completeListing?.();
      },
    },
    workspaceReadSnapshots,
  );
  // CAN-8809: canonical list and get read from the daemon where selected; a
  // legacy projection reads in process, where its captures are made.
  // CAN-9912: canonical worktree list and get follow the same daemon route.
  Object.assign(
    workspaceAdapter,
    daemonWorkspaceReads(
      workspaceAdapter,
      () => workspaceProjectionContext.getStore() !== undefined,
    ),
    daemonWorktreeReads(
      workspaceAdapter,
      () => workspaceProjectionContext.getStore() !== undefined,
    ),
  );
  const chatDirectoryAdapter = createCoreChatDirectoryAdapter(
    options.chatDirectoryHost,
  );
  const chatContentAdapter = routeChatContentQueries(
    {
      'core.chat.content.read': chatAdapter['core.chat.content.read'],
      'core.chat.toolOutput.read': chatAdapter['core.chat.toolOutput.read'],
      'core.chat.visual.read': chatAdapter['core.chat.visual.read'],
      'core.chat.directory.list': (params, context) => {
        // CAN-8244 phase 01f1: checked before the read and again before its
        // result is returned, like every guarded chat read.
        const { workspaceId, worktreeId } = params.scope;
        return runWithWorkflowScopeAccess(
          { projectId: workspaceId, worktreeId },
          () =>
            chatDirectoryAdapter['core.chat.directory.list'](params, context),
        );
      },
      'core.chat.send.receipt': chatAdapter['core.chat.send.receipt'],
    },
    runWithWorkflowScopeAccess,
    options.chatContentReadRoute,
    { toolOutput: captureToolOutput },
  );
  // Frames reach the legacy consumer in emit order, so captures form a FIFO.
  const legacyEvents: Array<{
    event: ChatStateChangedEvent;
    cursor?: CanopyStreamCursor;
  }> = [];
  const chatEventsAdapter = createCoreChatEventsAdapter(
    options.getChatStatePort ?? ((): ChatStateCommandPort | null => null),
    (event, context) => {
      if (context.caller.clientInstanceId !== 'electron-main-chat-push') return;
      const entry: (typeof legacyEvents)[number] = {
        event: legacyChatStateEvent(event),
      };
      legacyEvents.push(entry);
      return (cursor): void => {
        if (cursor) entry.cursor = cursor;
        else {
          const index = legacyEvents.indexOf(entry);
          if (index >= 0) legacyEvents.splice(index, 1);
        }
      };
    },
    chatEventReplay,
    createChatEventsRoute(options.chatEventsRoute),
  );
  const adapter = createWorkerFilesystemAdapter(
    options.services ?? { listFileTreeRoots, listFileTreeDirectory },
    {
      captureRoots: (result): void => {
        const context = projectionContext.getStore();
        if (context?.kind === 'roots') context.legacyResult = result;
      },
      captureDirectory: (result): void => {
        const context = projectionContext.getStore();
        if (context?.kind === 'directory') context.legacyResult = result;
      },
    },
  );
  const fileReadProjectionContext =
    new AsyncLocalStorage<FileReadProjectionContext>();
  const fileReadServices: WorkerFilesystemReadServices =
    options.fileReadServices ?? DEFAULT_FILE_READ_SERVICES;
  const readAdapter = createWorkerFilesystemReadAdapter({
    services: fileReadServices,
    projection: {
      roots: (projectId, worktreeId) => {
        const roots = fileReadProjectionContext.getStore()?.roots;
        return roots?.projectId === projectId && roots.worktreeId === worktreeId
          ? roots.value
          : null;
      },
      capture: (read): void => {
        const context = fileReadProjectionContext.getStore();
        if (context) context.read = read;
      },
      linkHostBase: () =>
        fileReadProjectionContext.getStore()?.linkHostBase ?? null,
      captureLink: (resolved): void => {
        const context = fileReadProjectionContext.getStore();
        if (context) context.link = resolved;
      },
    },
  });
  const fileSearchProjectionContext =
    new AsyncLocalStorage<FileSearchProjectionContext>();
  const fileSearchServices: WorkerFilesystemSearchServices =
    options.fileSearchServices ?? DEFAULT_FILE_SEARCH_SERVICES;
  // Paused walks behind this dispatcher's `worker.filesystem.search` cursors.
  const searchEngine = createFilesystemSearchEngine({});
  const searchAdapter = createWorkerFilesystemSearchAdapter({
    engine: searchEngine,
    services: fileSearchServices,
    projection: {
      root: (projectId, worktreeId, fileRootId) => {
        const context = fileSearchProjectionContext.getStore();
        return context?.projectId === projectId &&
          context.worktreeId === worktreeId &&
          context.root.repoId === fileRootId
          ? { root: context.root, fileIndexing: context.fileIndexing }
          : null;
      },
      capture: (page): void => {
        const context = fileSearchProjectionContext.getStore();
        if (context) context.page = page;
      },
    },
  });
  const watchProjectionContext =
    new AsyncLocalStorage<WatchProjectionContext>();
  const watchAdapter = createWorkerFilesystemWatchAdapter({
    ...options.filesystemWatch,
    onAttached: (): void => watchProjectionContext.getStore()?.attached(),
    onAttachFailed: (_context, error): void =>
      watchProjectionContext.getStore()?.failed(error),
  });
  const entryMutationHost = createDesktopEntryMutationHost(
    options.platform ?? defaultEntryMutationPlatform(),
  );
  const entryRouting = <Result>(
    direct: () => Promise<Result>,
  ): DaemonEntryRouting<Result> => ({
    entryRoute: options.daemonEntryRoute,
    routeTarget: options.daemonFilesRouteTarget,
    host: entryMutationHost,
    direct,
  });
  const mutationAdapter = createWorkerFilesystemMutationAdapter(
    entryMutationHost,
    options.entryDeleteIo,
    options.entryTransferIo,
    options.fileWriteIo,
  );
  const translateAdapterCall = async <Result>(
    call: () => Result | Promise<Result>,
  ): Promise<Result> => {
    try {
      return await call();
    } catch (error) {
      if (error instanceof WorkerFilesystemAdapterError) {
        throw new CanopyOperationError(error.payload, error.runtimeCause);
      }
      throw error;
    }
  };
  // CAN-9199 B2-B: served by the daemon chat host only.
  const chatSessionOwners = routeChatSessionOperations();
  const builtInHandlers: Partial<CanopyQueryHandlerMap<CanopyHandlerContext>> =
    {
      ...chatStateAdapter,
      ...chatSessionOwners.queries,
      ...chatContentAdapter,
      'core.chat.attachmentPreview.read': routeChatAttachmentPreviewQuery(
        chatAdapter['core.chat.attachmentPreview.read'],
        runWithWorkflowScopeAccess,
        options.chatServices?.screenAttachmentPreview ??
          desktopScreenAttachmentPreview,
        options.chatAttachmentPreviewRoute,
        // CAN-9199: sealed workflow attachments stay with main's store.
        ({ workspaceId, worktreeId }) =>
          isWorkflowChatScope(workspaceId, worktreeId),
      ),
      'core.chat.locate': chatLocateAdapter['core.chat.locate'],
      // CAN-9199 S39: served by the daemon chat host only.
      // CAN-9199 B2-A: served by the daemon chat host only.
      'core.chat.queue.snapshot.get': routeChatQueueSnapshotQuery(),
      'core.chat.archive.get': routeChatArchiveGetQuery(
        options.chatStateReadRoute,
      ),
      'worker.filesystem.roots.list': (params, context) => {
        const direct = (): Promise<WorkerFilesystemRootsListResult> =>
          translateAdapterCall(() =>
            adapter['worker.filesystem.roots.list'](params, context),
          );
        const store = projectionContext.getStore();
        if (
          store?.kind !== 'roots' ||
          !store.route ||
          !options.daemonFilesRoute
        )
          return direct();
        return options.daemonFilesRoute().roots(params, context, store.route, {
          direct,
          capture: (legacy): void => {
            store.legacyResult = legacy;
          },
        });
      },
      'worker.filesystem.directory.list': (params, context) => {
        const direct = (): Promise<WorkerFilesystemDirectoryListResult> =>
          translateAdapterCall(() =>
            adapter['worker.filesystem.directory.list'](params, context),
          );
        const store = projectionContext.getStore();
        if (
          store?.kind !== 'directory' ||
          !store.route ||
          !options.daemonFilesRoute
        )
          return direct();
        return options
          .daemonFilesRoute()
          .directory(params, context, store.route, {
            direct,
            capture: (legacy): void => {
              store.legacyResult = legacy;
            },
          });
      },
      'worker.filesystem.file.read': (params, context) => {
        const direct = async (): Promise<WorkerFilesystemFileReadResult> =>
          readAdapter['worker.filesystem.file.read'](params, context);
        const store = fileReadProjectionContext.getStore();
        if (!store?.route || !options.daemonFilesRoute) return direct();
        return options.daemonFilesRoute().file(params, context, store.route, {
          direct,
          capture: (read): void => {
            store.read = read;
          },
        });
      },
      'worker.filesystem.search': (params, context) => {
        const direct = async (): Promise<WorkerFilesystemSearchResult> =>
          searchAdapter['worker.filesystem.search'](params, context);
        const store = fileSearchProjectionContext.getStore();
        if (!store?.route || !options.daemonFilesRoute) return direct();
        return options
          .daemonFilesRoute()
          .search(params, context, store.route.request, {
            direct,
            walk: store.route.walk,
            capture: (page): void => {
              store.page = page;
            },
          });
      },
      'worker.filesystem.link.resolve': (params, context) => {
        const direct = async (): Promise<WorkerFilesystemLinkResolveResult> =>
          readAdapter['worker.filesystem.link.resolve'](params, context);
        const store = fileReadProjectionContext.getStore();
        if (!store?.route || !options.daemonFilesRoute) return direct();
        return options.daemonFilesRoute().link(params, context, store.route, {
          direct,
          hostBase: store.linkHostBase !== undefined,
          capture: (resolved): void => {
            store.link = resolved;
          },
        });
      },
    };

  const chatCommandKeys = new ChatCommandKeyFingerprints();
  const commandAdapter = createCoreChatCommandAdapter(
    getChatStateCommandPort,
    undefined,
    chatCommandKeys,
  );
  // Archive bookkeeping (CAN-4113 D4) runs in core-runtime over the desktop's
  // steps, loaded on first use, its workflow scope check, agent-secret vault
  // and main log.
  const chatCommandsWithEffects = withChatArchiveEffects(
    commandAdapter,
    getChatStateCommandPort,
    options.chatArchiveEffects === undefined
      ? createChatArchiveEffects({
          loadBookkeeping: () => import('../lib/chat-archive-bookkeeping'),
          logError: logMainProcessError,
        })
      : options.chatArchiveEffects,
    {
      isWorkflowChatScope,
      revokeClosedChatSecrets,
      logError: logMainProcessError,
    },
  );
  // CAN-9199 S28: create and update follow the daemon chat lifecycle route
  // for the commands the daemon serves whole; the rest stay in process. Both
  // sides bind the same command keys, and a daemon-routed legacy command is
  // never committed through the in-process port.
  const chatLifecycleRoute: ChatLifecycleRouteOptions = {
    ...options.chatLifecycleRoute,
    fingerprints: chatCommandKeys,
  };
  void import('../pipelines/daemon-pipeline-owner')
    .then(({ setDaemonPipelineOwnerScopeHandler }) => {
      setDaemonPipelineOwnerScopeHandler(
        'core:chat-model-change',
        answerElectronChatModelChangeOwnerRequest,
      );
    })
    .catch((error: unknown) =>
      logMainProcessError(
        '[chat-model-change-owner] failed to register scope handler',
        error,
      ),
    );
  setChatLifecycleDaemonProbe(chatLifecycleRoutesToDaemon(chatLifecycleRoute));
  // CAN-9908: core-daemon commits routed closes for every client and asks
  // main for the close hooks only main holds (secrets, close-block work,
  // provider sessions).
  void registerDaemonChatCloseOwnerHandler(options.getChatStatePort);
  const chatLifecycle = routeChatLifecycleInstructions(
    {
      'core.chat.archive': (params) =>
        chatCommandsWithEffects.instructions['core.chat.archive'](params),
      'core.chat.delete': (params) =>
        chatCommandsWithEffects.instructions['core.chat.delete'](params),
      'core.chat.fork': (params) =>
        chatCommandsWithEffects.instructions['core.chat.fork'](params),
      'core.chat.create': (params) =>
        chatCommandsWithEffects.instructions['core.chat.create'](params),
      'core.chat.update': (params) =>
        chatCommandsWithEffects.instructions['core.chat.update'](params),
    },
    runWithWorkflowScopeAccess,
    chatLifecycleRoute,
  );
  const chatCommandsAdapter = {
    instructions: {
      ...chatCommandsWithEffects.instructions,
      'core.chat.archive': chatLifecycle['core.chat.archive'],
      'core.chat.delete': chatLifecycle['core.chat.delete'],
      'core.chat.fork': chatLifecycle['core.chat.fork'],
      'core.chat.create': chatLifecycle['core.chat.create'],
      'core.chat.update': (
        params: unknown,
        context: CanopyHandlerContext,
      ): ReturnType<(typeof chatLifecycle)['core.chat.update']> => {
        assertAutoArchivePatchOnly(context.caller, params);
        return chatLifecycle['core.chat.update'](params, context);
      },
    },
  };
  // CAN-8244 phase 01f1: every core.chat.* adapter reaches chat state through
  // the port guarded per workflow assistant scope.
  const guardedChatPort = (): ChatStateCommandPort =>
    guardWorkflowChatStatePort(
      options.chatCommandPort ?? getChatStateService(),
    );
  const chatTransferAdapter = createCoreChatTransferAdapter();
  // CAN-9199 B2-A: Run now, input delivery and question answers follow the
  // agent host route too.
  const messageAdapter = wrapAdapterWithDaemonLiveTurnRoute(
    wrapChatMessageAdapterWithDaemonMessagingRoute(
      wrapChatMessageAdapterWithDaemonQueueRoute(
        createCoreChatMessageAdapter(guardedChatPort, chatCommandKeys),
        runWithWorkflowScopeAccess,
        options.chatQueueRoute,
      ),
      runWithWorkflowScopeAccess,
      options.chatMessagingRoute,
    ),
    runWithWorkflowScopeAccess,
  );
  const inputDeliveryAdapter = wrapAdapterWithDaemonLiveTurnRoute(
    createCoreChatInputDeliveryAdapter(guardedChatPort, chatCommandKeys),
    runWithWorkflowScopeAccess,
  );
  // CAN-9905 LG-3a: the Ledger service runs on core-daemon.
  const ledgerAdapter: DesktopDomainAdapter = createDesktopLedgerAdapter();
  // CAN-10120: live-share viewers' chat reads (main-op ratchet exception).
  const liveShareTranscriptAdapter = createCoreLiveShareTranscriptAdapter(
    getDesktopCanopyRuntime,
  );
  const costAdapter = createCoreCostAdapter(
    async (): Promise<CostService> =>
      (await import('../cost-index/service')).getDesktopCostService(),
  );
  const botsAdapter = createCoreBotsAdapter(options.botsHost, [
    async (bot): Promise<void> => {
      const { provisionBotPrimary } =
        await import('../bots/primary-provisioning');
      await provisionBotPrimary(bot.botId);
    },
    // Writes the default instructions with the name and role the Bot was
    // created with (BOTS-05). Best effort: the Bot exists either way, and its
    // first read or turn scaffolds the same home.
    async (bot): Promise<void> => {
      const { scaffoldNewBotHome } = await import('../bots/bot-home');
      await scaffoldNewBotHome(bot.botId);
    },
  ]);
  const workEntryAdapter = createCoreWorkEntryAdapter();
  const sidebarGroupAdapter = createCoreSidebarGroupAdapter();
  const rawSummaryAdapter = createCoreSummaryAdapter(
    DESKTOP_SUMMARY_ADAPTER_HOST,
    {
      schedule: () => summarySchedule,
      captureLegacy: (summary): void => {
        const context = summaryProjectionContext.getStore();
        if (context) context.legacyResult = summary;
      },
    },
  );
  // CAN-9912 / CAN-9910: canonical core.summary.get and core.summary.regenerate
  // route to core-daemon where selected.
  const summaryAdapter = withDaemonSummaryRegenerate(
    withDaemonWorktreeSummaryRead(rawSummaryAdapter, {
      isPending: (scope) => summarySchedule.isPending(scope),
      inLegacyProjection: () =>
        summaryProjectionContext.getStore() !== undefined,
    }),
  );
  const coreSearchAdapter = routeCoreSearchQueries(
    createCoreSearchAdapter(
      options.searchIndex ??
        (async (): Promise<CoreSearchIndex> => {
          const { getChatSearchService } =
            await import('../chat-search/service');
          const service = getChatSearchService();
          // Not awaited, as the palette catalog does: a query reads the current
          // index while the scan fills it, and indexRevision advances with it.
          service.ensureInitialScan();
          return service;
        }),
    ),
    options.searchReadRoute,
  );
  const injectedUpdateHost = options.updateHost;
  const updateAdapter = createCoreUpdateAdapter(
    injectedUpdateHost
      ? (): Promise<CoreUpdateHost> => Promise.resolve(injectedUpdateHost)
      : undefined,
  );
  const injectedDictationHost = options.dictationHost;
  const dictationAdapter = createCoreDictationAdapter(
    injectedDictationHost
      ? (): Promise<CoreDictationHost> => Promise.resolve(injectedDictationHost)
      : undefined,
  );
  const injectedVoiceHost = options.voiceHost;
  const voiceAdapter = createCoreVoiceAdapter(
    injectedVoiceHost
      ? (): Promise<CoreDictationHost> => Promise.resolve(injectedVoiceHost)
      : undefined,
  );
  const workspaceInstructionsAdapter = createCoreWorkspaceInstructionsAdapter(
    options.workspaceInstructionsHost,
  );
  const workspaceItemsAdapter = createCoreWorkspaceItemsAdapter({
    providers: createDesktopWorkspaceTextItemProviders(),
    ...options.workspaceItems,
  });
  const initiatedWorkSourceAdapter = createCoreInitiatedWorkSourceAdapter(
    options.hookSourceHost,
  );
  const initiatedWorkHookRunAdapter = createCoreInitiatedWorkHookRunAdapter();
  const executionAdapter = createCoreExecutionAdapter();
  const terminalSettingsAdapter = createCoreTerminalSettingsAdapter();
  const localSandboxAdapter = createCoreLocalSandboxAdapter(
    hostOperatingSystem(),
    options.localSandbox,
  );
  const configAdapter = createCoreConfigAdapter();
  const memoryStoreAdapter = createCoreMemoryAdapter();
  const memoryChatsAdapter = createCoreMemoryChatsAdapter();
  const memoryAdapter: DesktopDomainAdapter = {
    ...memoryStoreAdapter,
    queries: { ...memoryStoreAdapter.queries, ...memoryChatsAdapter.queries },
  };
  const memoryMaintenanceAdapter = createCoreMemoryMaintenanceAdapter();
  const archiveAdapter = createCoreArchiveAdapter(options.archiveHost);
  const worktreeRecoveryAdapter = createCoreWorktreeRecoveryAdapter();
  const worktreeSetupAdapter = createCoreWorktreeSetupAdapter();
  const watcherAdapter = createCoreWatcherAdapter(options.watcherHost);
  const managedDelegationAdapter = createCoreManagedDelegationAdapter();
  const deferredToolsAdapter = createCoreDeferredToolsAdapter();
  const visualStageAdapter = createCoreChatVisualStageAdapter();
  const visualRenderAdapter = createWorkerVisualAdapter();
  const sharedArtifactSourceAdapter = createWorkerSharedArtifactAdapter(
    options.sharedArtifactSourceHost,
  );
  const observabilityAdapter = createCoreObservabilityAdapter();
  const sharedMultiRepoAdapter = createCoreSharedMultiRepoHandlers(
    options.sharedMultiRepoHost ?? {
      load: async (): Promise<SharedMultiRepoCoordinator> =>
        (await import('./shared-multi-repo-client')).sharedMultiRepoClient,
    },
  );
  // The daemon holds the definitions on macOS, Linux and Windows (CAN-9910),
  // so every shipped host routes them there with no in-process fallback. Only
  // a test setup that switches the route off serves the in-process adapter.
  const daemonDefinitionRoute = DAEMON_PIPELINE_DEFINITION_PLATFORMS[
    hostPlatformOperatingSystem()
  ]
    ? createDesktopDaemonPipelineDefinitionRoute()
    : null;
  setDefaultPipelineDefinitionRouteProvider(
    daemonDefinitionRoute ? getDesktopPipelineDefinitionRoute : null,
  );
  // Main reads the sources only it can (curated, shared, project) and
  // prepares remote imports; the daemon makes every write.
  const pipelineDefinitionAdapter =
    (daemonDefinitionRoute ? null : localPipelineDefinitionAdapter()) ??
    createRoutedCorePipelineDefinitionAdapter({
      route:
        daemonDefinitionRoute ?? createDesktopDaemonPipelineDefinitionRoute(),
      writeRoute: getDesktopPipelineDefinitionRoute,
    });
  const workerPipelineAdapter =
    options.workerPipelineAdapter ?? createWorkerPipelineAdapter();
  const pipelineHostRequests = workerPipelineAdapter.hostRequests;
  const workerCodeGraphAdapter = createWorkerCodeGraphAdapter();
  const workerCodeGraphReadAdapter = createWorkerCodeGraphReadAdapter();
  const scriptDefinitionsAdapter = createCoreScriptDefinitionsAdapter(
    options.scriptDefinitionsHost,
  );
  const workerScriptAdapter =
    options.workerScriptAdapter ?? createWorkerScriptAdapter();
  const chatTurnRunsRef: {
    current: CoreChatTurnRuns<ChatTurnAdmittedRules> | null;
  } = {
    current: null,
  };
  // Composed with helperRuns below; the worker reads it at dispatch.
  const structuredHelperHostRef: { current: StructuredHelperHost | null } = {
    current: null,
  };
  const workerAgentAdapter = createWorkerAgentAdapter({
    sinkFor: (id) => chatTurnRunsRef.current?.sinkFor(id) ?? null,
    loadHelpers: async (): Promise<HelperExecutionWorker> => {
      const host = structuredHelperHostRef.current;
      if (host) return host.worker;
      return (await import('../helper-runs/helper-worker-host'))
        .desktopHelperWorker;
    },
  });
  const workerCatalogAdapter = createWorkerCatalogAdapter();
  const workerScriptHandlers: DesktopDomainAdapter = {
    queries: workerScriptAdapter.queries,
    instructions: workerScriptAdapter.instructions,
  };
  const workspaceMetadataAdapter = createCoreWorkspaceMetadataAdapter();
  const workspaceLifecycleAdapter = createCoreWorkspaceLifecycleAdapter();
  const workspaceGuardedAdapter = createCoreWorkspaceGuardedAdapter();
  // A wire lifecycle's Git effect dispatches on this runtime, once built.
  const lifecycleEffects: { dispatcher?: DesktopCanopyDispatcher } = {};
  const sourceCompositionAdapter = createCoreSourceCompositionAdapter(
    undefined,
    () => {
      if (!lifecycleEffects.dispatcher)
        throw new Error('Desktop Canopy runtime is unavailable.');
      return lifecycleEffects.dispatcher;
    },
  );
  const workerGitAdapter = createWorkerGitAdapter(
    options.workerGitHost,
    undefined,
    undefined,
    undefined,
    undefined,
    options.workerGitBranchWriteHost,
    options.workerGitFactsHost,
  );
  const workerGitLocalMutationAdapter: DesktopDomainAdapter = {
    instructions: {
      ...createWorkerGitRepositoryCreationAdapter(),
      ...createDesktopWorktreeGitAdapter(),
    },
  };
  const workerGitMergeAdapter: DesktopDomainAdapter = {
    instructions: createWorkerGitMergeAdapter(),
  };
  const workerGitSyncAdapter: DesktopDomainAdapter = {
    instructions: {
      ...createWorkerGitSyncWriteAdapter(),
      ...createWorkerGitCommitPushAdapter(),
    },
  };
  const integrationAdapter = createCoreIntegrationAdapter();
  const mcpAccountAdapter = createCoreMcpAccountAdapter({
    accountEnabled: accountMcpConnectionsAvailable,
  });
  const suggestedBotsAdapter = createCoreSuggestedBotsAdapter();
  const pullRequestAdapter = routePullRequestLifecycleWritesToDaemon(
    routePullRequestReadsToDaemon(createCorePullRequestAdapter()),
  );
  const annotationAdapter =
    options.annotationAdapter ??
    createCoreAnnotationAdapter({ publish: publishFileAnnotationsUpdated });
  const planAdapter = createCorePlanAdapter();
  const reviewAdapter = options.reviewAdapter ?? createCoreReviewAdapter();
  const publicationComments = createDaemonPublicationCommentHandlers();
  const featureFlagAdapter =
    options.featureFlagAdapter ?? createCoreFeatureFlagAdapter();
  const feedbackAdapter =
    options.feedbackAdapter ?? createCoreFeedbackAdapter();
  const operationAdapter =
    options.operationAdapter ?? requireDaemonOperationAdapter();
  const catalogAdapter = createCoreCatalogAdapter({
    operations: operationAdapter.service,
    host: options.catalogHost,
  });
  const routedOperationReads = options.operationAdapter
    ? null
    : daemonOperationReads({
        get: operationAdapter.queries['core.operation.get'],
        events: operationAdapter.streams['core.operation.events'],
      });
  const operationQueries = routedOperationReads
    ? {
        ...operationAdapter.queries,
        'core.operation.get': routedOperationReads.get,
      }
    : operationAdapter.queries;
  const operationStreams = routedOperationReads
    ? {
        ...operationAdapter.streams,
        'core.operation.events': routedOperationReads.events,
      }
    : operationAdapter.streams;
  // CAN-9907: the desktop cancel goes to core-daemon, which owns admission.
  const routedOperationCancel = options.operationAdapter
    ? null
    : daemonOperationCancel(
        operationAdapter.service,
        operationAdapter.instructions['core.operation.cancel'],
        { localFirst: cancelLocalSummaryOperation },
      );
  const operationQueriesAndInstructions: DesktopDomainAdapter = {
    queries: operationQueries,
    instructions: routedOperationCancel
      ? {
          ...operationAdapter.instructions,
          'core.operation.cancel': routedOperationCancel.cancel,
        }
      : operationAdapter.instructions,
  };
  const defaultChatScopesForChat = async (
    chatId: string,
  ): Promise<ChatCancelRequest[]> => {
    const scopes = new Map(
      getChatTurnOwnership()
        .scopesForChat(chatId)
        .map((scope) => [`${scope.projectId}/${scope.worktreeId}`, scope]),
    );
    try {
      const { getChatSearchService } = await import('../chat-search/service');
      // The index lists every live and archived chat by id, one query.
      for (const row of getChatSearchService().getCatalog(
        CHAT_SCOPE_LOOKUP_LIMIT,
        [chatId],
      ))
        scopes.set(`${row.projectId}/${row.worktreeId}`, {
          projectId: row.projectId,
          worktreeId: row.worktreeId,
          chatId,
        });
    } catch (error) {
      // Without the index an untracked chat is unknown, not missing.
      if (scopes.size === 0)
        throw new CanopyOperationError(
          {
            kind: 'unavailable',
            message: 'The chat lookup is unavailable.',
            retry: { kind: 'same_request', delayMs: 1_000 },
          },
          error,
        );
      logMainProcessError('Chat search scope lookup failed', error);
    }
    return [...scopes.values()];
  };
  const defaultChatState = (
    scope: ChatCancelRequest,
  ): Promise<ChatStateSnapshot> => guardedChatPort().getState(scope);
  const inProcessTurnCancel = createCoreChatTurnAdapter({
    scopesForChat: defaultChatScopesForChat,
    getState: defaultChatState,
    stop: stopChatTurnExactly,
  })['core.chat.turn.cancel'];
  const turnAdapter: DesktopDomainAdapter = {
    // CAN-9199 S32a: an idle or archived chat's Stop follows the agent host
    // route; a Stop of a turn main runs stays in process.
    instructions: {
      'core.chat.turn.cancel': routeChatTurnCancel(inProcessTurnCancel),
      // CAN-9199 B2-A: served by the daemon chat host only.
      'core.chat.turn.resume': routeChatTurnResumeInstruction(),
      // CAN-9199 B2-B: served by the daemon chat host only.
      ...chatSessionOwners.instructions,
      // CAN-9199 B3-E: served by the daemon chat host only.
      'core.chat.resetToPoint': routeChatResetToPoint(
        options.chatLifecycleRoute,
      ),
      // CAN-9199 L2-2: served by the daemon chat host only.
      'core.chat.botDecision.override': routeChatBotDecisionOverride(
        options.chatLifecycleRoute,
      ),
    },
  };
  const questionAdapter: DesktopDomainAdapter =
    wrapAdapterWithDaemonLiveTurnRoute(
      {
        instructions: createCoreChatQuestionAdapter({
          scopesForChat: defaultChatScopesForChat,
          getState: defaultChatState,
          liveScope: (questionId) => {
            const live = getDesktopChatWaits().scopeOf(questionId);
            return live
              ? {
                  projectId: live.workspaceId,
                  worktreeId: live.worktreeId,
                  chatId: live.chatId,
                }
              : null;
          },
          respond: (request) =>
            respondToChatQuestion({
              ...request,
              port: guardedChatPort(),
            }),
        }),
      },
      runWithWorkflowScopeAccess,
    );
  const adapters: DesktopDomainAdapter[] = [
    chatCommandsAdapter,
    turnAdapter,
    questionAdapter,
    messageAdapter,
    inputDeliveryAdapter,
    chatTransferAdapter,
    ledgerAdapter,
    costAdapter,
    botsAdapter,
    workEntryAdapter,
    sidebarGroupAdapter,
    {
      queries: updateAdapter.queries,
      instructions: updateAdapter.instructions,
    },
    { queries: featureFlagAdapter.queries },
    feedbackAdapter,
    dictationAdapter,
    voiceAdapter,
    summaryAdapter,
    coreSearchAdapter,
    terminalSettingsAdapter,
    localSandboxAdapter,
    configAdapter,
    memoryAdapter,
    memoryMaintenanceAdapter,
    archiveAdapter,
    worktreeRecoveryAdapter,
    worktreeSetupAdapter,
    watcherAdapter,
    managedDelegationAdapter,
    deferredToolsAdapter,
    visualStageAdapter,
    visualRenderAdapter,
    sharedArtifactSourceAdapter,
    catalogAdapter,
    workspaceInstructionsAdapter,
    workspaceItemsAdapter,
    initiatedWorkSourceAdapter,
    {
      queries: initiatedWorkHookRunAdapter.queries,
      instructions: initiatedWorkHookRunAdapter.instructions,
    },
    { queries: executionAdapter.queries },
    { queries: observabilityAdapter.queries },
    pipelineDefinitionAdapter,
    sharedMultiRepoAdapter,
    scriptDefinitionsAdapter,
    workerScriptHandlers,
    workerAgentAdapter,
    workerCatalogAdapter,
    workerGitAdapter,
    workerGitSyncAdapter,
    workerGitMergeAdapter,
    workerGitLocalMutationAdapter,
    integrationAdapter,
    mcpAccountAdapter,
    suggestedBotsAdapter,
    pullRequestAdapter,
    workerPipelineAdapter,
    workerCodeGraphAdapter,
    workerCodeGraphReadAdapter,
    annotationAdapter,
    planAdapter,
    reviewAdapter,
    operationQueriesAndInstructions,
    ...(options.adapters ?? []),
  ];
  const coworkFolderAdapter = createCoworkFolderAdapter();
  const daemonOnlyReferencePreview = (): never => {
    throw new CanopyOperationError({
      kind: 'capability_unavailable',
      message:
        'GitHub reference previews are served by the background service.',
      retry: { kind: 'never' },
    });
  };
  const queries: Partial<CanopyDispatcherHandlerMap<DesktopQueryDefinitions>> =
    {
      ...builtInHandlers,
      ...workspaceAdapter,
      ...pipelineExecutionReadQueries,
      ...publicationComments.queries,
      'core.workspace.repoRules.scan': localRepoRulesHandler((r) => r.scan),
      'core.workspace.repoRules.preview': localRepoRulesHandler(
        (r) => r.preview,
      ),
      'core.workspace.repoRules.status': localRepoRulesHandler((r) => r.status),
      'core.workspace.repoRules.check': localRepoRulesHandler((r) => r.check),
      'core.workspace.repoRules.compose': localRepoRulesHandler(
        (r) => r.compose,
      ),
      'core.workspace.repoRules.presence': localRepoRulesHandler(
        (r) => r.presence,
      ),
      'core.workspace.cowork.folder.check':
        coworkFolderAdapter['core.workspace.cowork.folder.check'],
      ...liveShareTranscriptAdapter.queries,
      // CAN-9912: GitHub reference previews are the daemon's alone; Electron
      // main forwards reference-preview:* to it and reads none in process.
      'core.pullRequest.referencePreview.scope': daemonOnlyReferencePreview,
      'core.pullRequest.referencePreview.origin': daemonOnlyReferencePreview,
      'core.pullRequest.referencePreview.read': daemonOnlyReferencePreview,
    };
  const instructions: Partial<
    CanopyDispatcherInstructionHandlerMap<DesktopInstructionDefinitions>
  > = {
    ...publicationComments.instructions,
    'core.workspace.repoRules.apply': localRepoRulesHandler((r) => r.apply),
    'core.workspace.cowork.send.rollback':
      coworkFolderAdapter['core.workspace.cowork.send.rollback'],
  };
  const streams: Partial<
    CanopyDispatcherStreamHandlerMap<DesktopStreamDefinitions>
  > = {
    ...chatEventsAdapter.handlers,
    ...watchAdapter.handlers,
    ...operationStreams,
    ...executionAdapter.streams,
    ...observabilityAdapter.streams,
    ...updateAdapter.streams,
    ...featureFlagAdapter.streams,
    ...initiatedWorkHookRunAdapter.streams,
    ...liveShareTranscriptAdapter.streams,
  };
  for (const entry of adapters) {
    for (const name of Object.keys(entry.queries ?? {}))
      if (Object.prototype.hasOwnProperty.call(queries, name))
        throw new Error(`Duplicate Canopy query handler: ${name}`);
    for (const name of Object.keys(entry.instructions ?? {}))
      if (Object.prototype.hasOwnProperty.call(instructions, name))
        throw new Error(`Duplicate Canopy instruction handler: ${name}`);
    for (const name of Object.keys(entry.streams ?? {}))
      if (Object.prototype.hasOwnProperty.call(streams, name))
        throw new Error(`Duplicate Canopy stream handler: ${name}`);
    Object.assign(queries, entry.queries);
    Object.assign(instructions, entry.instructions);
    Object.assign(streams, entry.streams);
  }

  // Worker-plane instructions run on this dispatcher; their receipts let
  // the local worker execution resolve an unknown reply (CAN-4132). Only the
  // composed registry's worker instructions are wrapped: the git branch
  // writes (CAN-4108), the entry instructions (CAN-5502) and the git fetch
  // and pull (CAN-5517), which the transport carries. Create/save are now
  // composed (CAN-5518), but stay outside this transport until CAN-4730.
  const instructionDefinitions: CanopyInstructionDefinitionMap = {
    ...CANOPY_INSTRUCTION_DEFINITIONS,
    ...WORKER_AGENT_HELPER_INSTRUCTION_DEFINITIONS,
    ...WORKER_AGENT_RUN_INSTRUCTION_DEFINITIONS,
    ...WORKER_AGENT_TURN_CONTROL_INSTRUCTION_DEFINITIONS,
    ...WORKER_AGENT_SIGN_IN_INSTRUCTION_DEFINITIONS,
    ...WORKER_CATALOG_INSTRUCTION_DEFINITIONS,
  };
  const workerInstructions: CanopyInstructionDefinitionMap = Object.fromEntries(
    Object.entries(instructionDefinitions).filter(
      ([name, definition]) =>
        definition.plane === 'worker' &&
        name !== 'worker.filesystem.file.write' &&
        name !== 'worker.filesystem.directory.create',
    ),
  );
  const workerReceipts = createWorkerExecutorReceipts(workerInstructions, {
    maxDispatchTagsForPrincipal: desktopDispatchTagsForPrincipal,
  });
  const receiptHandlers = workerReceipts.wrap(
    Object.fromEntries(
      Object.entries({ ...instructions, ...mutationAdapter }).flatMap(
        ([name, handler]) =>
          Object.prototype.hasOwnProperty.call(workerInstructions, name)
            ? [[name, handler]]
            : [],
      ),
    ),
  );
  // The desktop dispatcher is its in-process worker's core: it scopes each
  // dispatch tag to the interface caller, as the daemon core does (CAN-4733).
  const workerHandlers = scopeForwardedDispatchTags(receiptHandlers);
  const owned = (
    name: string,
    ...maps: Array<object | undefined>
  ): { name: string; operations: string[] } => ({
    name,
    operations: maps.flatMap((map) => Object.keys(map ?? {})),
  });
  const ownedAdapter = (
    name: string,
    entry: DesktopDomainAdapter,
  ): { name: string; operations: string[] } =>
    owned(name, entry.queries, entry.instructions, entry.streams);
  const shutdownTimeoutMs =
    options.shutdownTimeoutMs ?? CANOPY_DEFAULT_SHUTDOWN_TIMEOUT_MS;
  // The vault SQLite connection is daemon-exclusive, including in-process hosts.
  if (
    [
      CANOPY_QUERY_DEFINITIONS,
      DESKTOP_INSTRUCTION_DEFINITIONS,
      DESKTOP_STREAM_DEFINITIONS,
    ].some((definitions) =>
      Object.keys(definitions).some((name) => name.startsWith('core.vault.')),
    )
  )
    throw new Error(
      'The in-process desktop runtime must not register core.vault.',
    );
  const runtime = createCanopyRuntime({
    profile: 'core+worker',
    // Trusted-host placeholders until the daemon descriptor lands (C5).
    identity: {
      runtimeId: LOCAL_DESKTOP_AUTHORITY_ID,
      hostId: LOCAL_DESKTOP_AUTHORITY_ID,
      authorityId: LOCAL_DESKTOP_AUTHORITY_ID,
    },
    definitions: {
      queries: DESKTOP_QUERY_DEFINITIONS,
      instructions: DESKTOP_INSTRUCTION_DEFINITIONS,
      streams: DESKTOP_STREAM_DEFINITIONS,
    },
    owners: [
      owned('core.chat.state', {
        'core.chat.snapshot.get': chatStateAdapter['core.chat.snapshot.get'],
        'core.chat.list': chatStateAdapter['core.chat.list'],
      }),
      {
        name: 'core.chat.read',
        operations: [
          'core.chat.send.receipt',
          'core.chat.transcript.page',
          'core.chat.transcript.search',
          'core.chat.toolOutput.read',
          'core.chat.content.read',
          'core.chat.transcript.blocks.page',
          'core.chat.visual.read',
          'core.chat.attachmentPreview.read',
          'core.chat.locate',
          'core.chat.directory.list',
          'core.chat.archive.get',
          'core.chat.queue.snapshot.get',
          'core.chat.sessions.active.list',
          'core.chat.session.contextUsage.get',
          'core.chat.transientRetry.snapshot.get',
        ],
      },
      owned(
        'worker.filesystem',
        adapter,
        readAdapter,
        searchAdapter,
        watchAdapter.handlers,
        mutationAdapter,
      ),
      owned('core.workspace', workspaceAdapter, coworkFolderAdapter),
      owned('core.chat.events', chatEventsAdapter.handlers),
      ownedAdapter('core.chat.turn', turnAdapter),
      ownedAdapter('core.chat.question', questionAdapter),
      ownedAdapter('core.chat.commands', chatCommandsAdapter),
      ownedAdapter('core.chat.messages', messageAdapter),
      ownedAdapter('core.chat.inputDelivery', inputDeliveryAdapter),
      ownedAdapter('core.chat.transfer', chatTransferAdapter),
      ownedAdapter('core.ledger', ledgerAdapter),
      ownedAdapter('core.cost', costAdapter),
      owned(
        'core.liveShareTranscript',
        liveShareTranscriptAdapter.queries,
        liveShareTranscriptAdapter.streams,
      ),
      ownedAdapter('core.bots', botsAdapter),
      ownedAdapter('core.workEntry', workEntryAdapter),
      ownedAdapter('core.sidebar', sidebarGroupAdapter),
      owned(
        'core.update',
        updateAdapter.queries,
        updateAdapter.instructions,
        updateAdapter.streams,
      ),
      owned(
        'core.featureFlag',
        featureFlagAdapter.queries,
        featureFlagAdapter.streams,
      ),
      ownedAdapter('core.feedback', feedbackAdapter),
      ownedAdapter('core.dictation', dictationAdapter),
      ownedAdapter('core.voice', voiceAdapter),
      ownedAdapter('core.summary', summaryAdapter),
      ownedAdapter('core.search', coreSearchAdapter),
      ownedAdapter('core.terminal.settings', terminalSettingsAdapter),
      ownedAdapter('core.localSandbox', localSandboxAdapter),
      ownedAdapter('core.config', configAdapter),
      ownedAdapter('core.memory', memoryAdapter),
      ownedAdapter('core.memory.maintenance', memoryMaintenanceAdapter),
      ownedAdapter('core.archive', archiveAdapter),
      ownedAdapter('core.worktree.recovery', worktreeRecoveryAdapter),
      ownedAdapter('core.worktree.setup', worktreeSetupAdapter),
      ownedAdapter('core.initiatedWork.watcher', watcherAdapter),
      ownedAdapter('core.managedDelegation', managedDelegationAdapter),
      ownedAdapter('core.agent.deferredTools', deferredToolsAdapter),
      ownedAdapter('core.chat.visual.stage', visualStageAdapter),
      ownedAdapter('worker.visual', visualRenderAdapter),
      ownedAdapter('worker.sharedArtifact', sharedArtifactSourceAdapter),
      {
        name: 'worker.operation.receipts',
        operations: [
          'worker.operation.receipt.get',
          'worker.operation.receipt.seal',
        ],
      },
      ownedAdapter('core.catalog', catalogAdapter),
      ownedAdapter('worker.catalog', workerCatalogAdapter),
      ownedAdapter('core.workspace.instructions', workspaceInstructionsAdapter),
      ownedAdapter('core.workspace.item', workspaceItemsAdapter),
      ownedAdapter('core.initiatedWork.source', initiatedWorkSourceAdapter),
      owned(
        'core.initiatedWork.hookRuns',
        initiatedWorkHookRunAdapter.queries,
        initiatedWorkHookRunAdapter.instructions,
        initiatedWorkHookRunAdapter.streams,
      ),
      owned(
        'core.execution',
        executionAdapter.queries,
        executionAdapter.streams,
      ),
      owned(
        'core.observability',
        observabilityAdapter.queries,
        observabilityAdapter.streams,
      ),
      owned(
        'core.workspace.repoRules',
        CORE_WORKSPACE_REPO_RULES_QUERIES,
        CORE_WORKSPACE_REPO_RULES_INSTRUCTIONS,
      ),
      // Served by the daemon only (CAN-9912): GitHub reference previews.
      owned(
        'core.pullRequest.referencePreview',
        CORE_PULL_REQUEST_REFERENCE_PREVIEW_QUERY_DEFINITIONS,
      ),
      ownedAdapter('core.pipeline', pipelineDefinitionAdapter),
      owned('core.pipeline.execution.reads', pipelineExecutionReadQueries),
      ownedAdapter('core.workspace.sharedMultiRepo', sharedMultiRepoAdapter),
      ownedAdapter('core.script.definition', scriptDefinitionsAdapter),
      ownedAdapter('worker.script', workerScriptHandlers),
      ownedAdapter('worker.agent', workerAgentAdapter),
      owned('core.workspace.metadata', workspaceMetadataAdapter.instructions),
      owned('core.workspace.lifecycle', workspaceLifecycleAdapter.instructions),
      owned('core.workspace.guarded', workspaceGuardedAdapter.instructions),
      owned(
        'core.workspace.lifecycle.sourceComposition',
        sourceCompositionAdapter.instructions,
      ),
      owned(
        'worker.git',
        workerGitAdapter.queries,
        workerGitAdapter.instructions,
        workerGitSyncAdapter.instructions,
        workerGitMergeAdapter.instructions,
        workerGitLocalMutationAdapter.instructions,
      ),
      ownedAdapter('core.integration', integrationAdapter),
      ownedAdapter('core.integration.mcpAccount', mcpAccountAdapter),
      ownedAdapter('core.catalog.suggestedBots', suggestedBotsAdapter),
      ownedAdapter('core.pullRequest', pullRequestAdapter),
      ownedAdapter('worker.pipeline', workerPipelineAdapter),
      owned(
        'worker.codeGraph',
        workerCodeGraphAdapter.queries,
        workerCodeGraphAdapter.instructions,
        workerCodeGraphReadAdapter.queries,
        workerCodeGraphReadAdapter.instructions,
      ),
      ownedAdapter('core.annotation', annotationAdapter),
      ownedAdapter('core.plan', planAdapter),
      ownedAdapter('core.review', reviewAdapter),
      owned(
        'core.publication',
        publicationComments.queries,
        publicationComments.instructions,
      ),
      owned(
        'core.operation',
        operationAdapter.queries,
        operationAdapter.instructions,
        operationAdapter.streams,
      ),
      ...(options.adapters ?? []).map((entry, index) =>
        ownedAdapter(`desktop.adapter.${index}`, entry),
      ),
    ],
    // Writer ownership stays with the existing desktop services for now.
    services: [],
    // CAN-4097 L5-1: the add's create modes; the daemon does not serve them.
    schemaRevisions: {
      'worker.git.worktree.add': WORKER_GIT_WORKTREE_ADD_SCHEMA_REVISION,
    },
    // Phase 3 outlasts the dispatcher's own drain-then-abort window.
    phaseDeadlineMs: shutdownTimeoutMs + 250,
    createDispatcher: (input) =>
      createCanopyDispatcher({
        profile: input.profile,
        definitions: input.definitions,
        handlers: {
          queries: {
            ...queries,
            ...input.runtimeHandlers.queries,
            ...workerOperationReceiptAdapter.queries,
          },
          // The filesystem write and entry instructions are keyed with no
          // retained outcome by decision (Mike, q-14 D3, 2026-10-31) until
          // CAN-4733, so a reused key re-executes: file.write and
          // directory.create bypass the receipts, and the entry receipts never
          // replay. The explorer and text save mint one per call; relay and
          // preload rewrite same-key retries to `never`.
          instructions: {
            ...instructions,
            ...mutationAdapter,
            ...workspaceMetadataAdapter.instructions,
            ...workspaceLifecycleAdapter.instructions,
            ...workspaceGuardedAdapter.instructions,
            ...sourceCompositionAdapter.instructions,
            ...workerHandlers,
            ...workerOperationReceiptAdapter.instructions,
          },
          streams: { ...streams, ...input.runtimeHandlers.streams },
        },
        shutdownTimeoutMs,
        // CAN-9910: a handler still running at the deadline fails phase 3
        // and is logged.
        onShutdownAbandoned: (operations) => {
          input.onShutdownAbandoned(operations);
          logMainProcessError('Handlers outlived the runtime shutdown', {
            operations,
          });
        },
      }),
  });
  // Startup failure is reported through runtime health.
  void runtime.start().catch(() => undefined);
  const dispatcher = runtime.dispatcher;
  // CAN-6995: one claimant per kind. When the compiled rows hand chats to
  // core-daemon, its chat host alone claims the chat turn and subagent runs
  // and their worker.agent.* children; main claims none of them.
  const agentRunOperations = isAgentDaemonHostingRequired()
    ? withoutDaemonChatHostClaims(operationAdapter.service)
    : operationAdapter.service;
  const localWorker = new LocalWorkerExecution({
    operations: agentRunOperations,
    transport: createDirectLocalWorkerTransport({
      dispatcher,
      instructions: workerInstructions,
      caller: {
        principalId: 'core',
        clientInstanceId: 'desktop-core',
        authorityId: LOCAL_DESKTOP_AUTHORITY_ID,
        interfaceKind: 'desktop',
        grants: Array.from(
          new Set(
            Object.values(workerInstructions).flatMap(
              ({ requiredGrants }) => requiredGrants,
            ),
          ),
        ).filter((grant) => !WORKER_GIT_COMMAND_ONLY_GRANTS.has(grant)),
      },
      receipts: workerReceipts,
    }),
  });
  const scriptRuns = new CoreScriptRuns({
    operations: operationAdapter.service,
    localWorker,
    observe: (executionId, observer): Promise<() => void> =>
      workerScriptAdapter.observe(executionId, observer),
  });
  const helperRuns = new CoreHelperRuns({
    operations: operationAdapter.service,
    localWorker,
  });
  const structuredHelperHost = createStructuredHelperHost({
    helperRuns: () => helperRuns,
    ...createDesktopStructuredHelperPorts(),
    systemOwnerId: LOCAL_DESKTOP_AUTHORITY_ID,
    cancelledBy: 'local-desktop-user',
    // Closure-staged helper kinds still run on main's staged launches.
    fallback: {
      run: async (params, signal) =>
        (
          await import('../helper-runs/helper-worker-host')
        ).desktopHelperWorker.run(params, signal),
    },
    warn: (message, details) => logMainProcessWarn(message, details),
  });
  structuredHelperHostRef.current = structuredHelperHost;
  const signInRuns = new CoreSignInRuns({
    operations: operationAdapter.service,
    localWorker,
  });
  // CAN-9911: core-daemon owns worker.catalog.materialize grant staging and
  // in-process MCP secret redemption; main never stages materialization secrets.
  const catalogMaterializations = new CoreCatalogMaterializations({
    operations: operationAdapter.service,
    localWorker,
    resolver: createDesktopMaterializationResolver(),
    secrets: {
      stage: (): { revoke: () => void } => ({
        revoke: (): void => undefined,
      }),
    },
  });
  const appAdvisorActions = new AdvisorActionRuns({
    operations: operationAdapter.service,
    onError: (error, context): void =>
      logMainProcessWarn(`[app-advisor-actions] ${context} failed`, error),
  });
  const daemonOwnsSummarySchedule =
    operationAdapter.service instanceof RemoteOperationService;
  const summarySchedule = new CoreSummarySchedule({
    operations: operationAdapter.service,
    ownerId: LOCAL_DESKTOP_AUTHORITY_ID,
    // CAN-9910: core-daemon registers core.summary on its operation ledger;
    // avoid double-claiming the kind over RemoteOperationService.
    registerDomain: !daemonOwnsSummarySchedule,
  });
  summarySchedule.registerHost(createDesktopSummaryScheduleHost());
  if (daemonOwnsSummarySchedule) {
    registerDaemonSummaryOwnerHandler();
    setLocalSummaryOperationCanceller((operationId) =>
      summarySchedule.cancelOwnedOperation(operationId),
    );
  }
  const chatTurnApprovals = createChatTurnApprovalAuthority();
  const chatTurnRuns = new CoreChatTurnRuns({
    operations: agentRunOperations,
    localWorker,
    approvals: chatTurnApprovals,
    onError: (error, context): void =>
      logMainProcessWarn(`[chat-turn-runs] ${context} failed`, error),
  });
  chatTurnRunsRef.current = chatTurnRuns;
  installQuestionTurnWaits(getDesktopChatWaits());
  // CAN-9909 Z-ING-b: under the daemon route the daemon chat host commits it.
  installApprovalTurnWaits(getDesktopChatWaits(), (pause) =>
    commitChatTurnPause(pause, (inProcess) =>
      getChatStateService().commitTurnPause(inProcess),
    ),
  );
  const subagentRuns = new CoreSubagentRuns({
    operations: agentRunOperations,
    localWorker,
    onError: (error, context): void =>
      logMainProcessWarn(`[subagent-runs] ${context} failed`, error),
    stopNative: stopSubagentNatively,
  });
  // CAN-5828: the turn's audit entry records which lease answered.
  const provenance = createInterfaceToolProvenance({
    load: loadInterfaceToolProvenanceIngest,
    onError: (error, context): void =>
      logMainProcessWarn(`[interface-tools] ${context} failed`, error),
  });
  const interfaceTools = new InterfaceToolRegistry({
    onError: (error, context): void =>
      logMainProcessWarn(`[interface-tools] ${context} failed`, error),
    onDelivered: (event): void => {
      logMainProcessDebug('[interface-tools] delivered', event);
      provenance.onDelivered(event);
    },
    onSettled: (event): void => provenance.onSettled(event),
  });
  setSessionInterfaceToolRegistry(interfaceTools);
  const deferredToolReloads =
    new CoreDeferredToolReloads<DesktopDeferredToolReloadPayload>({
      operations: operationAdapter.service,
      host:
        options.deferredToolReloadHost ?? createDesktopDeferredToolReloadHost(),
      display: null,
      materializations: catalogMaterializations,
      waits: {
        opened: (scope, waitId): void => {
          emitChatTurnWait(scope, {
            kind: 'wait_opened',
            waitId,
            waitKind: 'deferred_tools',
          });
        },
        resolved: (scope, waitId, resolution): void => {
          emitChatTurnWait(scope, {
            kind: 'wait_resolved',
            waitId,
            resolution,
          });
        },
      },
      onError: (error, context): void =>
        logMainProcessWarn(`[deferred-tools] ${context} failed`, error),
    });
  const initiatedWork = new InitiatedWorkEngine({
    operations: operationAdapter.service,
    // Hook runs a restart interrupted resume through the hook source
    // (CAN-4145); it registers once the poller starts. A pipeline's automatic
    // transient retries resume through their scheduler (CAN-4175); other
    // system sources keep ending as interrupted.
    recoverableOrigins: [
      'hook',
      {
        kind: 'system',
        sourceId: INITIATED_WORK_PIPELINE_TRANSIENT_RETRY_SOURCE,
      },
    ],
    onError: (error, context): void => {
      logMainProcessWarn(`[initiated-work] ${context} failed`, error);
    },
  });
  const pipelineTransientRetries = new PipelineTransientRetries(initiatedWork);
  // The daemon owns the queue files and the three child kinds; main keeps
  // the launch of queued work. The owner modules import desktop runtime
  // services, so they load on first use.
  const hookQueueRoute = createDaemonHookQueueRoute({
    client: async () =>
      (await import('./electron-daemon-owner')).getDaemonPipelineOwnerClient(),
    base: async (projectId, worktreeId) =>
      (await import('../lib/resolve-worktree')).resolveWorktreeCwd(
        projectId,
        worktreeId,
      ),
    getOperation: (operationId) => operationAdapter.service.get(operationId),
    cancelQueuedPipeline: async (operationId, queueId): Promise<boolean> =>
      (
        await import('../pipelines/daemon-pipeline-owner')
      ).cancelQueuedPipelineInDaemon(operationId, queueId),
    // CAN-9913 H1: a daemon-run firing's chats and workflows launch here.
    hookAction: async (request) =>
      (await import('./daemon-hooks-route')).answerDaemonHookAction(request),
    // CAN-9913 H2b: and its interactive terminals, until they exit.
    terminal: async (request, signal, onLines) =>
      (await import('./daemon-hooks-route')).answerDaemonHookAction(request, {
        signal,
        onLines,
      }),
    onError: (error, context): void => {
      logMainProcessWarn(`[hook-queue] ${context} failed`, error);
    },
  });
  const hookChatClaims = hookQueueRoute.claims;
  const hookQueue = hookQueueRoute.queue;
  const pipelineRuns = new CorePipelineRuns({
    operations: operationAdapter.service,
    localWorker,
    worker: {
      get: (executionId): Promise<WorkerPipelineExecution | null> =>
        workerPipelineAdapter.loaded()?.get(executionId) ??
        Promise.resolve(null),
      observe: (executionId, observer): (() => void) | null =>
        workerPipelineAdapter.loaded()?.observe(executionId, observer) ?? null,
    },
  });
  // Core settles the local worker's host step requests; the desktop host
  // loads on the first request.
  const stopSettlingHostRequests = settlePipelineHostRequests({
    dispatcher,
    caller: pipelineHostCoreCaller(LOCAL_DESKTOP_AUTHORITY_ID),
    apply: async (request, signal) =>
      (
        await import('../pipelines/pipeline-host-requests')
      ).applyPipelineHostRequest(request, signal),
    onError: (error) => logMainProcessError('Pipeline host step failed', error),
  }).catch((error: unknown) => {
    logMainProcessError('Pipeline host requests are unavailable', error);
    return null;
  });
  const takeChatEventForLegacyIpc = (
    cursor: CanopyStreamCursor,
  ): ChatStateChangedEvent => {
    const entry = legacyEvents[0];
    // An entry without a cursor is the emit in progress (synchronous delivery).
    if (
      !entry ||
      (entry.cursor &&
        (entry.cursor.daemonEpoch !== cursor.daemonEpoch ||
          entry.cursor.sequence !== cursor.sequence))
    )
      throw new Error('Chat event projection was not captured.');
    legacyEvents.shift();
    return entry.event;
  };
  const openChatEventsForLegacyIpc: DesktopCanopyDispatcher['openChatEventsForLegacyIpc'] =
    async (params, streamOptions) => ({
      handle: await dispatcher.openStream(
        'core.chat.events',
        params,
        streamOptions,
      ),
      takeLegacyEvent: takeChatEventForLegacyIpc,
    });
  const legacyWatchHandles = new Set<FileTreeWatchHandle>();
  const resolveDaemonWatchRoute =
    options.daemonWatchRoute ??
    (options.daemonEntryRoute ? getDesktopDaemonWatchRoute : undefined);
  const openInProcessWatch = async (
    params: WorkerFilesystemWatchParams,
    streamOptions: Parameters<
      DesktopCanopyDispatcher['openFileTreeWatchForLegacyIpc']
    >[1],
  ): Promise<{ handle: FileTreeWatchHandle; attached: Promise<void> }> => {
    let settle: { resolve(): void; reject(error: unknown): void } | null = null;
    const attached = new Promise<void>((resolve, reject) => {
      settle = { resolve, reject };
    });
    // A projection that closes before attaching never awaits this promise.
    attached.catch(() => undefined);
    const finish = (error?: unknown): void => {
      const current = settle;
      settle = null;
      if (!current) return;
      if (error === undefined) current.resolve();
      else current.reject(error);
    };
    // The end frame can arrive before openStream resolves.
    const opened: { handle?: FileTreeWatchHandle; ended: boolean } = {
      ended: false,
    };
    const onFrame = streamOptions.onFrame;
    const context: WatchProjectionContext = {
      attached: () => finish(),
      failed: (error) => finish(error),
    };
    const handle = await watchProjectionContext.run(context, () =>
      dispatcher.openStream('worker.filesystem.watch', params, {
        ...streamOptions,
        onFrame: (frame): void => {
          if (frame.kind === 'end') {
            opened.ended = true;
            if (opened.handle) legacyWatchHandles.delete(opened.handle);
            finish(
              new CanopyOperationError(
                frame.error ?? {
                  kind: 'cancelled',
                  message: 'The filesystem watch ended before attaching.',
                  retry: { kind: 'never' },
                },
              ),
            );
          }
          onFrame?.(frame);
        },
      }),
    );
    opened.handle = handle;
    if (!opened.ended) legacyWatchHandles.add(handle);
    return { handle, attached };
  };
  const isFileTreeWatchDaemonRouted = (): boolean =>
    resolveDaemonWatchRoute !== undefined &&
    (options.daemonWatchSelected ?? isDaemonWatchSelected)();
  const openFileTreeWatchForLegacyIpc: DesktopCanopyDispatcher['openFileTreeWatchForLegacyIpc'] =
    async (params, streamOptions, route) => {
      if (
        !route ||
        !resolveDaemonWatchRoute ||
        params.subject === 'gitHead' ||
        !isFileTreeWatchDaemonRouted()
      )
        return {
          ...(await openInProcessWatch(params, streamOptions)),
          isDaemonRouted: () => false,
        };
      const opened: { handle?: FileTreeWatchHandle; ended: boolean } = {
        ended: false,
      };
      let usedDirect = false;
      let handedOff = false;
      const onFrame = streamOptions.onFrame;
      const result = await resolveDaemonWatchRoute().open(
        params,
        {
          ...streamOptions,
          onFrame: (frame): void => {
            if (frame.kind === 'end') {
              opened.ended = true;
              if (opened.handle) legacyWatchHandles.delete(opened.handle);
            }
            onFrame?.(frame);
          },
        },
        route,
        {
          direct: (mode) => {
            // A mid-stream hand-off relays through the route's handle, which
            // already feeds `onFrame`; giving it here too would double-deliver.
            if (mode?.relay)
              return openInProcessWatch(params, {
                ...streamOptions,
                onFrame: mode.relay,
              }).then((relayed) => {
                // A failed attach still belongs to daemon recovery. Only a
                // live in-process delegate takes over its normal end policy.
                void relayed.attached.then(
                  () => {
                    handedOff = true;
                  },
                  () => undefined,
                );
                return {
                  ...relayed,
                  handle: untrackOnClose(legacyWatchHandles, relayed.handle),
                };
              });
            usedDirect = true;
            return openInProcessWatch(params, streamOptions);
          },
        },
      );
      if (!usedDirect) {
        opened.handle = result.handle;
        if (!opened.ended) legacyWatchHandles.add(result.handle);
      }
      return { ...result, isDaemonRouted: () => !usedDirect && !handedOff };
    };
  const closeFileTreeWatchesForLegacyIpc = (): void => {
    for (const handle of Array.from(legacyWatchHandles)) handle.close();
    legacyWatchHandles.clear();
  };
  const queryChatStateForLegacyIpc = async (
    params: CanopyQueryParams<'core.chat.snapshot.get'>,
    queryOptions: CanopyQueryOptions,
  ): Promise<{
    canonicalResult: CanopyQueryResult<'core.chat.snapshot.get'>;
    legacyResult: ChatStateSnapshot;
  }> => {
    if (chatStateReadRoute() === 'daemon') {
      if (
        !isDaemonRoutableChatReader(
          'core.chat.snapshot.get',
          queryOptions.caller,
        ) ||
        params.chatId !== undefined
      )
        throw new CanopyOperationError({
          kind: 'capability_unavailable',
          message:
            'This chat state view is not served by the background service.',
          retry: { kind: 'never' },
        });
      const canonicalResult = await dispatcher.query(
        'core.chat.snapshot.get',
        params,
        queryOptions,
      );
      return {
        canonicalResult,
        legacyResult: daemonChatSnapshot(canonicalResult),
      };
    }
    const context: { legacyResult?: ChatStateSnapshot } = {};
    const canonicalResult = await chatProjectionContext.run(context, () =>
      dispatcher.query('core.chat.snapshot.get', params, queryOptions),
    );
    if (!context.legacyResult)
      throw new Error('Chat state projection was not captured.');
    return { canonicalResult, legacyResult: context.legacyResult };
  };
  const querySummaryForLegacyIpc = async (
    params: CanopyQueryParams<'core.summary.get'>,
    queryOptions: CanopyQueryOptions,
  ): Promise<{
    canonicalResult: CanopyQueryResult<'core.summary.get'>;
    legacyResult: WorktreeSummaryData | null;
  }> => {
    const context: { legacyResult?: WorktreeSummaryData | null } = {};
    const canonicalResult = await summaryProjectionContext.run(context, () =>
      dispatcher.query('core.summary.get', params, queryOptions),
    );
    if (context.legacyResult === undefined)
      throw new Error('Summary projection was not captured.');
    return { canonicalResult, legacyResult: context.legacyResult };
  };
  const queryFileTreeRootsForLegacyIpc = async (
    params: WorkerFilesystemRootsListParams,
    queryOptions: CanopyQueryOptions,
    route?: DaemonFilesRouteRequest,
  ): Promise<{
    canonicalResult: WorkerFilesystemRootsListResult;
    legacyResult: FileTreeRootsResponse;
  }> => {
    const context: RootsProjectionContext = {
      kind: 'roots',
      ...(route && { route }),
    };
    const canonicalResult = await projectionContext.run(context, () =>
      dispatcher.query('worker.filesystem.roots.list', params, queryOptions),
    );
    if (context.legacyResult === undefined) {
      throw new Error('Filesystem roots projection was not captured.');
    }
    return { canonicalResult, legacyResult: context.legacyResult };
  };
  const queryFileTreeDirectoryForLegacyIpc = async (
    params: WorkerFilesystemDirectoryListParams,
    queryOptions: CanopyQueryOptions,
    route?: DaemonFilesRouteRequest,
  ): Promise<{
    canonicalResult: WorkerFilesystemDirectoryListResult;
    legacyResult: FileTreeDirectoryResponse;
  }> => {
    const context: DirectoryProjectionContext = {
      kind: 'directory',
      ...(route && { route }),
    };
    const canonicalResult = await projectionContext.run(context, () =>
      dispatcher.query(
        'worker.filesystem.directory.list',
        params,
        queryOptions,
      ),
    );
    if (context.legacyResult === undefined) {
      throw new Error('Filesystem directory projection was not captured.');
    }
    return { canonicalResult, legacyResult: context.legacyResult };
  };
  const queryFileContentForLegacyIpc = async (
    request: DesktopFileContentRequest,
    queryOptions: CanopyQueryOptions,
    route?: DaemonFilesRouteRequest,
  ): Promise<{
    canonicalResult: WorkerFilesystemFileReadResult | null;
    legacyResult: FileContentResponse;
  }> => {
    const { workspaceId: projectId, worktreeId } = request.scope;
    const missing = (): {
      canonicalResult: null;
      legacyResult: FileContentResponse;
    } => ({
      canonicalResult: null,
      legacyResult: missingFileContent(
        basename(request.absolutePath ?? request.file?.relativePath ?? ''),
      ),
    });
    const roots = await fileReadServices.getFileBrowserRoots(
      projectId,
      worktreeId,
    );
    const identity =
      request.file ??
      (request.absolutePath === undefined
        ? null
        : await resolveLegacyFileReadIdentity(roots, request.absolutePath));
    if (identity === null) return missing();
    const context: FileReadProjectionContext = {
      roots: { projectId, worktreeId, value: roots },
      ...(route && { route }),
    };
    let canonicalResult: WorkerFilesystemFileReadResult;
    try {
      canonicalResult = await fileReadProjectionContext.run(context, () =>
        dispatcher.query(
          'worker.filesystem.file.read',
          {
            scope: request.scope,
            fileRootId: identity.fileRootId,
            relativePath: identity.relativePath,
            maxBytes: LEGACY_FILE_CONTENT_MAX_BYTES,
          },
          queryOptions,
        ),
      );
    } catch (error) {
      if (
        error instanceof CanopyOperationError &&
        error.payload.code === 'worker.filesystem.file.notFound'
      )
        return missing();
      throw error;
    }
    if (!context.read)
      throw new Error('File read projection was not captured.');
    return {
      canonicalResult,
      legacyResult: projectLegacyFileContent(context.read),
    };
  };
  const queryDocumentBytesForLegacyIpc = async (
    request: {
      readonly scope: {
        readonly workspaceId: string;
        readonly worktreeId: string;
      };
      readonly absolutePath: string;
      readonly maxFileBytes: number;
    },
    queryOptions: CanopyQueryOptions,
    route?: DaemonFilesRouteRequest,
  ): Promise<DocumentBytesReadOutcome> => {
    const { workspaceId: projectId, worktreeId } = request.scope;
    const roots = await fileReadServices.getFileBrowserRoots(
      projectId,
      worktreeId,
    );
    const identity = await resolveDocumentBytesIdentity(
      roots,
      request.absolutePath,
    );
    if (identity.kind === 'outside-missing') {
      return { status: 'missing' };
    }
    const direct = (): Promise<DocumentBytesReadOutcome> =>
      readDocumentBytesWithChunks(
        {
          scope: request.scope,
          fileRootId: identity.fileRootId,
          relativePath: identity.relativePath,
          maxFileBytes: request.maxFileBytes,
          ...(identity.kind === 'found' && {
            canonicalPath: identity.canonicalPath,
          }),
        },
        (chunkParams) =>
          readFilesystemDocumentBytesChunk({
            roots: roots.roots.map((root) => ({
              id: root.repoId,
              absolutePath: root.absolutePath,
            })),
            fileRootId: chunkParams.fileRootId,
            relativePath: chunkParams.relativePath,
            offset: chunkParams.offset,
            maxChunkBytes: chunkParams.maxChunkBytes,
            maxFileBytes: chunkParams.maxFileBytes,
            ...(chunkParams.expectedVersion !== undefined && {
              expectedVersion: chunkParams.expectedVersion,
            }),
          }),
      );
    const daemonRouteFactory =
      options.daemonDocumentBytesRoute ??
      (options.daemonFilesRoute
        ? getDesktopDaemonDocumentBytesRoute
        : undefined);
    if (!route || !daemonRouteFactory) {
      return direct();
    }
    return daemonRouteFactory().readDocumentBytes(
      {
        operation: 'worker.filesystem.documentBytes.read',
        scope: request.scope,
        fileRootId: identity.fileRootId,
        relativePath: identity.relativePath,
        maxFileBytes: request.maxFileBytes,
        ...(identity.kind === 'found' && {
          canonicalPath: identity.canonicalPath,
        }),
      },
      {
        caller: queryOptions.caller,
        signal: queryOptions.signal ?? new AbortController().signal,
      },
      route,
      direct,
    );
  };
  const queryDocumentBytesChunkForLegacyIpc = async (
    request: DocumentBytesChunkRequest,
    queryOptions: CanopyQueryOptions,
    route: DaemonFilesRouteRequest,
  ): Promise<DocumentBytesChunkOutcome> => {
    const { workspaceId: projectId, worktreeId } = request.scope;
    const roots = await fileReadServices.getFileBrowserRoots(
      projectId,
      worktreeId,
    );
    const identity = await resolveDocumentBytesIdentity(
      roots,
      request.absolutePath,
    );
    if (identity.kind === 'outside-missing') return { status: 'missing' };
    const chunk = {
      scope: request.scope,
      fileRootId: identity.fileRootId,
      relativePath: identity.relativePath,
      offset: request.offset,
      maxChunkBytes: request.maxChunkBytes,
      maxFileBytes: request.maxFileBytes,
      ...(request.expectedVersion !== undefined && {
        expectedVersion: request.expectedVersion,
      }),
    } satisfies WorkerFilesystemDocumentBytesQueryParams<'worker.filesystem.documentBytes.read'>;
    const daemonRouteFactory =
      options.daemonDocumentBytesRoute ?? getDesktopDaemonDocumentBytesRoute;
    return readDocumentBytesChunkOutcome(
      () =>
        daemonRouteFactory().readDocumentBytesChunk(
          chunk,
          {
            caller: queryOptions.caller,
            signal: queryOptions.signal ?? new AbortController().signal,
          },
          route,
          // Only for an admitted Bot or excluded scope the daemon cannot
          // resolve yet; the route refuses every other non-daemon read.
          async () =>
            (
              await readFilesystemDocumentBytesChunk({
                ...chunk,
                roots: roots.roots.map((root) => ({
                  id: root.repoId,
                  absolutePath: root.absolutePath,
                })),
              })
            ).result,
        ),
      request.maxFileBytes,
      identity.kind === 'found' ? identity.canonicalPath : undefined,
    );
  };
  /**
   * One root of `file-index:get`: pages at the largest limit until the walk
   * ends or the root's share of its purpose's entry cap is reached, then
   * releases the rest of the walk.
   */
  const indexRootForLegacyIpc = async (
    request: FileIndexRequest,
    root: FileBrowserRoot,
    fileIndexing: FileIndexingPreferences,
    cap: number,
    queryOptions: CanopyQueryOptions,
    route: FileSearchProjectionContext['route'],
  ): Promise<RepoFileIndex> => {
    const explorer = request.purpose === 'file-explorer';
    const context: FileSearchProjectionContext = {
      ...(route && { route }),
      projectId: request.projectId,
      worktreeId: request.worktreeId,
      root,
      fileIndexing,
      page: null,
    };
    const files: FileIndexEntry[] = [];
    let cursor: string | undefined;
    let truncated = false;
    for (;;) {
      const result = await fileSearchProjectionContext.run(context, () =>
        dispatcher.query(
          'worker.filesystem.search',
          {
            scope: {
              workspaceId: request.projectId,
              worktreeId: request.worktreeId,
            },
            fileRootId: root.repoId,
            query: '',
            mode: 'name',
            purpose: explorer ? 'file-explorer' : 'mentions',
            limit: Math.min(
              WORKER_FILESYSTEM_SEARCH_MAX_LIMIT,
              cap - files.length,
            ),
            ...(cursor !== undefined && { cursor }),
          },
          queryOptions,
        ),
      );
      const page = context.page;
      context.page = null;
      if (page?.files.length !== result.matches.length)
        throw new Error('File search projection was not captured.');
      result.matches.forEach((match, index) => {
        const walked = page.files[index];
        if (walked?.relativePath !== match.path)
          throw new Error('File search projection does not match its page.');
        files.push({
          relativePath: match.path,
          filename: match.name,
          absolutePath: walked.absolutePath,
          isIgnored: match.isIgnored,
        });
      });
      truncated = result.truncated;
      if (result.nextCursor === null) break;
      if (files.length >= cap) {
        // A daemon cursor is not this engine's; its walk idles out there.
        if (route?.walk.backend !== 'daemon')
          searchEngine.release(result.nextCursor);
        break;
      }
      cursor = result.nextCursor;
    }
    return {
      repoId: root.repoId,
      repoName: root.repoName,
      absolutePath: root.absolutePath,
      rootKind: root.rootKind,
      files,
      truncated,
    };
  };
  const indexForLegacyIpc = async (
    request: FileIndexRequest,
    queryOptions: CanopyQueryOptions,
    route: FileSearchProjectionContext['route'],
    repoId: string | undefined,
  ): Promise<FileIndexResponse> => {
    const [{ roots: allRoots }, fileIndexing] = await Promise.all([
      fileSearchServices.getFileBrowserRoots(
        request.projectId,
        request.worktreeId,
      ),
      fileSearchServices.readFileIndexingPreferences(),
    ]);
    const roots = repoId
      ? allRoots.filter((root) => root.repoId === repoId)
      : allRoots;
    const cap = fileIndexEntriesPerRoot(request.purpose, roots.length);
    return {
      repos: await Promise.all(
        roots.map((root) =>
          indexRootForLegacyIpc(
            request,
            root,
            fileIndexing,
            cap,
            queryOptions,
            route,
          ),
        ),
      ),
    };
  };
  const queryFileIndexForLegacyIpc = async (
    request: FileIndexRequest,
    queryOptions: CanopyQueryOptions,
    route?: DaemonFilesRouteRequest,
    repoId?: string,
  ): Promise<FileIndexResponse> => {
    validateId(request.projectId, 'projectId');
    validateId(request.worktreeId, 'worktreeId');
    // Decided once per index, before its first page: every root and cursor
    // stays on this backend, in the walk's own coalescing lane.
    const scope = {
      workspaceId: request.projectId,
      worktreeId: request.worktreeId,
    };
    const walk =
      route && options.daemonFilesRoute
        ? {
            request: route,
            walk: options
              .daemonFilesRoute()
              .searchWalk(scope, queryOptions.caller, route),
          }
        : undefined;
    const build = (): Promise<FileIndexResponse> =>
      indexForLegacyIpc(request, queryOptions, walk, repoId).catch(
        (error: unknown) => {
          // Retained direct callers can join this walk, so it fails with the
          // walk's own error, as their direct walk would.
          throw error instanceof CanopyOperationError &&
            error.runtimeCause instanceof Error
            ? error.runtimeCause
            : error;
        },
      );
    return coalesceFileIndexBuild(
      request,
      repoId,
      build,
      walk?.walk.lane ?? undefined,
    );
  };
  const queryLinkResolveForLegacyIpc = async (
    request: DesktopLinkResolveRequest,
    queryOptions: CanopyQueryOptions,
    route?: DaemonFilesRouteRequest,
  ): Promise<{
    canonicalResult: WorkerFilesystemLinkResolveResult | null;
    legacyResult: FileReferenceResolveResponse;
  }> => {
    const { workspaceId: projectId, worktreeId } = request.scope;
    const roots = await fileReadServices.getFileBrowserRoots(
      projectId,
      worktreeId,
    );
    const base =
      request.mode === 'markdown' && request.baseFilePath !== undefined
        ? projectLinkBase(roots, request.baseFilePath)
        : null;
    const context: FileReadProjectionContext = {
      roots: { projectId, worktreeId, value: roots },
      ...(route && { route }),
      ...(base?.kind === 'host' && { linkHostBase: base.absolutePath }),
    };
    let canonicalResult: WorkerFilesystemLinkResolveResult;
    try {
      canonicalResult = await fileReadProjectionContext.run(context, () =>
        dispatcher.query(
          'worker.filesystem.link.resolve',
          {
            scope: request.scope,
            mode: request.mode,
            href: request.href,
            ...(base?.kind === 'root' && {
              base: {
                fileRootId: base.fileRootId,
                relativePath: base.relativePath,
              },
            }),
          },
          queryOptions,
        ),
      );
    } catch (error) {
      if (isUnresolvedLink(error))
        return { canonicalResult: null, legacyResult: null };
      throw error;
    }
    const resolved = context.link;
    if (!resolved)
      throw new Error('Link resolution projection was not captured.');
    return {
      canonicalResult,
      legacyResult: {
        // Authorized by real paths, addressed through the root's spelling.
        absolutePath: join(
          resolved.rootAbsolutePath,
          ...canonicalResult.relativePath.split('/'),
        ),
        filename: canonicalResult.name,
        kind: canonicalResult.kind,
      },
    };
  };
  /**
   * Dispatches a legacy workspace read whose `context` may end it at the
   * legacy capture by throwing `completion`, and resolves null when it did.
   * The dispatcher preserves this request-local identity in runtimeCause;
   * neither it nor the W5 read view logs or counts that rejection as a read
   * failure. Completion bypasses the dispatcher's post-handler deadline
   * check, so this rechecks shutdown, cancellation and the deadline after
   * the read view has closed, including its deferred cleanup.
   */
  const queryEndingAtCapture = async <Result>(
    context: WorkspaceProjectionContext,
    completion: Error,
    queryOptions: CanopyQueryOptions,
    query: () => Promise<Result>,
  ): Promise<Result | null> => {
    const signal = queryOptions.signal;
    const deadlineAt = queryOptions.metadata?.deadlineAt
      ? Date.parse(queryOptions.metadata.deadlineAt)
      : undefined;
    try {
      return await workspaceProjectionContext.run(context, query);
    } catch (error) {
      if (
        !(error instanceof CanopyOperationError) ||
        error.runtimeCause !== completion
      )
        throw error;
      if (shuttingDown) throw canopyUnavailableError();
      if (signal?.aborted) throw canopyCancelledError();
      if (deadlineAt !== undefined && deadlineAt <= Date.now())
        throw canopyDeadlineExceededError();
      return null;
    }
  };
  /**
   * A legacy list read with neither page size nor cursor pages nothing, so
   * a listing that spans pages ends at its capture (CAN-7181): projecting
   * and pinning rows only its caller could page would be discarded.
   */
  const legacyListContext = (
    params: { pageSize?: number; cursor?: string },
    completion: Error,
  ): WorkspaceProjectionContext =>
    params.pageSize === undefined && params.cursor === undefined
      ? {
          completeListing: (): never => {
            throw completion;
          },
        }
      : {};
  const queryWorkspaceListForLegacyIpc = async (
    params: CanopyQueryParams<'core.workspace.list'>,
    queryOptions: CanopyQueryOptions,
  ): Promise<{
    canonicalResult: CanopyQueryResult<'core.workspace.list'> | null;
    legacyResult: SidebarItemsFile;
    legacyAuthority?: CoreWorkspaceReadDetail;
  }> => {
    const completion = new Error('Unpaged legacy workspace list completed.');
    const context = legacyListContext(params, completion);
    const canonicalResult = await queryEndingAtCapture(
      context,
      completion,
      queryOptions,
      () => dispatcher.query('core.workspace.list', params, queryOptions),
    ).catch((error: unknown) =>
      recoverLegacyWorkspaceRead(error, context.sidebar),
    );
    if (!context.sidebar)
      throw new Error('Workspace list projection was not captured.');
    return {
      canonicalResult,
      legacyResult: context.sidebar,
      ...(context.sidebarDetail
        ? { legacyAuthority: context.sidebarDetail }
        : {}),
    };
  };
  const queryWorkspaceGetForLegacyIpc = async (
    params: CanopyQueryParams<'core.workspace.get'>,
    queryOptions: CanopyQueryOptions,
  ): Promise<{
    canonicalResult: CanopyQueryResult<'core.workspace.get'> | null;
    legacyResult: WorkspaceConfigFile;
    legacyAuthority?: CoreWorkspaceReadDetail;
  }> => {
    const context: WorkspaceProjectionContext = {};
    const canonicalResult = await workspaceProjectionContext
      .run(context, () =>
        dispatcher.query('core.workspace.get', params, queryOptions),
      )
      .catch((error: unknown) =>
        recoverLegacyWorkspaceRead(error, context.config),
      );
    if (!context.config)
      throw new Error('Workspace projection was not captured.');
    return {
      canonicalResult,
      legacyResult: context.config,
      ...(context.configDetail
        ? { legacyAuthority: context.configDetail }
        : {}),
    };
  };
  const queryWorktreeListForLegacyIpc = async (
    params: CanopyQueryParams<'core.worktree.list'>,
    queryOptions: CanopyQueryOptions,
  ): Promise<{
    canonicalResult: CanopyQueryResult<'core.worktree.list'> | null;
    legacyResult: SidebarItemsFile | WorktreeData[];
    legacyAuthority?: CoreWorkspaceReadDetail;
  }> => {
    const completion = new Error('Unpaged legacy worktree list completed.');
    const context = legacyListContext(params, completion);
    const canonicalResult = await queryEndingAtCapture(
      context,
      completion,
      queryOptions,
      () => dispatcher.query('core.worktree.list', params, queryOptions),
    ).catch((error: unknown) =>
      recoverLegacyWorkspaceRead(error, context.worktrees ?? context.sidebar),
    );
    const legacyResult = context.worktrees ?? context.sidebar;
    if (!legacyResult)
      throw new Error('Worktree list projection was not captured.');
    const legacyAuthority = context.worktrees
      ? context.worktreesDetail
      : context.sidebarDetail;
    return {
      canonicalResult,
      legacyResult,
      ...(legacyAuthority ? { legacyAuthority } : {}),
    };
  };
  const readWorktreeListForLegacy = async (
    workspaceId: string,
    queryOptions: CanopyQueryOptions,
  ): Promise<{
    legacyResult: WorktreeData[];
    legacyAuthority?: CoreWorkspaceReadDetail;
  }> => {
    // The dispatcher still validates the request, grants and scope. Its
    // handler publishes the full legacy read before canonical projection.
    // End only this request there, rather than invent a truncated canonical
    // result or allocate a continuation the caller cannot consume.
    const completion = new Error('Scoped legacy worktree read completed.');
    const context: WorkspaceProjectionContext = {
      completeWorktreeRead: (): never => {
        throw completion;
      },
    };
    await queryEndingAtCapture(context, completion, queryOptions, () =>
      dispatcher.query(
        'core.worktree.list',
        { scope: { workspaceId } },
        queryOptions,
      ),
    );
    if (!context.worktrees)
      throw new Error('Worktree list projection was not captured.');
    return {
      legacyResult: context.worktrees,
      ...(context.worktreesDetail
        ? { legacyAuthority: context.worktreesDetail }
        : {}),
    };
  };
  const queryWorktreeGetForLegacyIpc = async (
    params: CanopyQueryParams<'core.worktree.get'>,
    queryOptions: CanopyQueryOptions,
  ): Promise<{
    canonicalResult: CanopyQueryResult<'core.worktree.get'> | null;
    legacyResult: WorktreeData;
    legacyAuthority?: CoreWorkspaceReadDetail;
  }> => {
    const context: WorkspaceProjectionContext = {};
    const canonicalResult = await workspaceProjectionContext
      .run(context, () =>
        dispatcher.query('core.worktree.get', params, queryOptions),
      )
      .catch((error: unknown) =>
        recoverLegacyWorkspaceRead(error, context.worktree),
      );
    if (!context.worktree)
      throw new Error('Worktree projection was not captured.');
    return {
      canonicalResult,
      legacyResult: context.worktree,
      ...(context.worktreeDetail
        ? { legacyAuthority: context.worktreeDetail }
        : {}),
    };
  };
  let shuttingDown = false;
  // The kernel admits queries until its final phase; legacy IPC stops at shutdown.
  const refuseOnceShuttingDown =
    <Args extends unknown[], Result>(
      read: (...args: Args) => Promise<Result>,
    ): ((...args: Args) => Promise<Result>) =>
    (...args) =>
      shuttingDown ? Promise.reject(canopyUnavailableError()) : read(...args);
  // Daemon-routed file mutations are not dispatcher calls, so the
  // dispatcher's drain never sees them; shutdown waits them out itself.
  const routedMutations = new Set<Promise<unknown>>();
  // A routed save the daemon may have applied is settled in main (CAN-9912).
  const settledRoutedTextSave = (
    pending: Promise<LegacyTextFileSaveResult> | undefined,
    save: LegacyTextFileSave,
  ): Promise<LegacyTextFileSaveResult> | undefined =>
    pending && settleUncertainTextSave(pending, save, entryMutationHost);
  const trackRoutedMutation = <Result>(
    pending: Promise<Result> | undefined,
  ): Promise<Result> | undefined => {
    if (!pending) return undefined;
    routedMutations.add(pending);
    const forget = (): void => {
      routedMutations.delete(pending);
    };
    pending.then(forget, forget);
    return pending;
  };
  // CAN-9912: the local window's own worktree update and move and retention
  // saves are decided by the daemon where selected; shutdown waits them out
  // with the file mutations.
  const routedSettingsSaves = new Set<Promise<unknown>>();
  const trackRoutedSettingsSave = (pending: Promise<unknown>): void => {
    routedSettingsSaves.add(pending);
    const forget = (): void => {
      routedSettingsSaves.delete(pending);
    };
    pending.then(forget, forget);
  };
  const unregisterSettingsRoute = registerDesktopDaemonWorktreeSettingsRoute(
    trackRoutedSettingsSave,
  );
  // Registered here, not inside the settings route: modules that import the
  // settings access for `afterSave` must not load the worktree create graph.
  const unregisterWorktreeCreateRoute =
    registerDesktopDaemonWorktreeCreateRoute(trackRoutedSettingsSave);
  // CAN-9912: the local window's own W5 metadata saves are decided by the
  // daemon where selected; shutdown waits them out with the file mutations.
  const routedMetadataSaves = new Set<Promise<unknown>>();
  const trackRoutedMetadataSave = (pending: Promise<unknown>): void => {
    routedMetadataSaves.add(pending);
    const forget = (): void => {
      routedMetadataSaves.delete(pending);
    };
    pending.then(forget, forget);
  };
  const unregisterRepairRoute = registerDesktopDaemonWorktreeRepairRoute(
    trackRoutedMetadataSave,
  );
  const unregisterMembershipRoute =
    registerDesktopDaemonWorktreeRepoMembershipRoute(trackRoutedMetadataSave);
  const unregisterMetadataRoute = registerDesktopDaemonWorkspaceMetadataRoute(
    trackRoutedMetadataSave,
  );
  // CAN-9912: drain source writes and single-repo conversions with metadata.
  const unregisterSourceRoute = registerDesktopDaemonSourceRepoInitRoute(
    trackRoutedMetadataSave,
  );
  const unregisterTypeConvertRoute =
    registerDesktopDaemonWorkspaceTypeConvertRoute(trackRoutedMetadataSave);
  // CAN-9912: repository rules, whose policy and reviews the daemon owns.
  const unregisterRepoRulesRoute = registerDesktopDaemonWorkspaceRepoRulesRoute(
    trackRoutedMetadataSave,
  );
  // CAN-9912: the local window's own script saves, decided by the daemon's
  // hosted metadata module; shutdown waits them out with the metadata saves.
  const unregisterScriptsRoute = registerDesktopDaemonWorkspaceScriptsRoute(
    trackRoutedMetadataSave,
  );
  // CAN-9912: combine, retry and split, which the daemon refuses as main did.
  const unregisterCompositionRoute =
    registerDesktopDaemonWorkspaceCompositionRoute();
  // CAN-9912: non-projected core.workspace.import wire calls, refused on core-daemon.
  const unregisterWorkspaceImportRoute =
    registerDesktopDaemonWorkspaceImportRoute();
  const desktopDispatcher: DesktopCanopyDispatcher = Object.assign(dispatcher, {
    isShuttingDown: (): boolean => shuttingDown,
    localWorker,
    scriptRuns,
    helperRuns,
    structuredHelpers: structuredHelperHost.service,
    signInRuns,
    catalogMaterializations,
    appAdvisorActions,
    waitForOperation: (operationId: string, signal?: AbortSignal) =>
      operationAdapter.service.waitForTerminal(operationId, signal),
    summarySchedule,
    deferredToolReloads,
    chatTurnRuns,
    chatTurnApprovals,
    subagentRuns,
    interfaceTools,
    initiatedWork,
    hookChatClaims,
    hookQueue,
    pipelineRuns,
    pipelineTransientRetries,
    pipelineHostRequests,
    queryWorkspaceListForLegacyIpc: refuseOnceShuttingDown(
      queryWorkspaceListForLegacyIpc,
    ),
    queryWorkspaceGetForLegacyIpc: refuseOnceShuttingDown(
      queryWorkspaceGetForLegacyIpc,
    ),
    shutdown: async (): Promise<void> => {
      shuttingDown = true;
      // A save after this runs in process, where the draining dispatcher
      // refuses it; one already routed settles in the drain below. Both
      // commit through the daemon's record port, whose fingerprints fence
      // them, so neither can overwrite the other.
      unregisterRepairRoute();
      unregisterMembershipRoute();
      unregisterMetadataRoute();
      unregisterSourceRoute();
      unregisterTypeConvertRoute();
      unregisterRepoRulesRoute();
      unregisterScriptsRoute();
      unregisterCompositionRoute();
      unregisterWorkspaceImportRoute();
      unregisterWorktreeCreateRoute();
      unregisterSettingsRoute();
      releaseLocalGitMutationDispatcher();
      deferredToolReloads.close();
      setDeferredToolReloads(null);
      if (activeDesktopRuntime === desktopDispatcher)
        activeDesktopRuntime = null;
      chatEventsAdapter.closeLegacy();
      chatEventReplay.dispose();
      legacyEvents.length = 0;
      workspaceReadSnapshots.close();
      setSessionInterfaceToolRegistry(null);
      interfaceTools.close();
      // An open stream is an active call that shutdown would wait out.
      closeFileTreeWatchesForLegacyIpc();
      (await stopSettlingHostRequests)?.();
      // CAN-9912 L6 S2: admitted chat project creates first, under their
      // own bound, while the daemon sessions their effects need are open.
      const unsettledCreates = await drainDaemonCoworkCreates();
      if (unsettledCreates > 0)
        logMainProcessWarn('[shutdown] Chat project creates unsettled', {
          count: unsettledCreates,
        });
      // A timed-out markSeen and the daemon-routed file mutations, which the
      // dispatcher does not track, bounded as the dispatcher's own drain is
      // and finished before the daemon sessions close.
      let closeTimer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([
        Promise.all([
          publicationComments.close(),
          Promise.allSettled([...routedMutations]),
          Promise.allSettled([...routedMetadataSaves]),
          Promise.allSettled([...routedSettingsSaves]),
        ]),
        new Promise<void>((resolve) => {
          closeTimer = setTimeout(resolve, shutdownTimeoutMs);
          closeTimer.unref?.();
        }),
      ]);
      clearTimeout(closeTimer);
      await runtime.shutdown('desktop');
      // Unfinished work stays recorded; the next launch reconciles it.
      if (daemonOwnsSummarySchedule) {
        setLocalSummaryOperationCanceller(null);
        unregisterDaemonSummaryOwnerHandler();
      }
      await summarySchedule.close();
      hookQueueRoute.close();
      routedOperationCancel?.close();
      operationAdapter.close();
    },
    queryChatStateForLegacyIpc: refuseOnceShuttingDown(
      queryChatStateForLegacyIpc,
    ),
    querySummaryForLegacyIpc: refuseOnceShuttingDown(querySummaryForLegacyIpc),
    queryWorktreeListForLegacyIpc: refuseOnceShuttingDown(
      queryWorktreeListForLegacyIpc,
    ),
    readWorktreeListForLegacy: refuseOnceShuttingDown(
      readWorktreeListForLegacy,
    ),
    queryWorktreeGetForLegacyIpc: refuseOnceShuttingDown(
      queryWorktreeGetForLegacyIpc,
    ),
    openChatEventsForLegacyIpc: refuseOnceShuttingDown(
      openChatEventsForLegacyIpc,
    ),
    takeChatEventForLegacyIpc,
    closeChatEventsForLegacyIpc: (): void => {
      chatEventsAdapter.closeLegacy();
      legacyEvents.length = 0;
    },
    pipelineDefinitionReplays: pipelineDefinitionAdapter.replays,
    openFileTreeWatchForLegacyIpc: refuseOnceShuttingDown(
      openFileTreeWatchForLegacyIpc,
    ),
    isFileTreeWatchDaemonRouted,
    openGitHeadWatchForBranchObserver: refuseOnceShuttingDown(
      (
        params: Pick<WorkerFilesystemWatchParams, 'scope' | 'fileRootId'>,
        streamOptions: Parameters<
          DesktopCanopyDispatcher['openGitHeadWatchForBranchObserver']
        >[1],
      ) =>
        openFileTreeWatchForLegacyIpc(
          { ...params, subject: 'gitHead' },
          streamOptions,
        ),
    ),
    closeFileTreeWatchesForLegacyIpc,
    releaseSearchWalks: (owner: string): void =>
      searchEngine.releaseOwner(owner),
    queryFileTreeRootsForLegacyIpc: refuseOnceShuttingDown(
      queryFileTreeRootsForLegacyIpc,
    ),
    queryFileTreeDirectoryForLegacyIpc: refuseOnceShuttingDown(
      queryFileTreeDirectoryForLegacyIpc,
    ),
    queryFileContentForLegacyIpc: refuseOnceShuttingDown(
      queryFileContentForLegacyIpc,
    ),
    queryDocumentBytesForLegacyIpc: refuseOnceShuttingDown(
      queryDocumentBytesForLegacyIpc,
    ),
    queryDocumentBytesChunkForLegacyIpc: refuseOnceShuttingDown(
      queryDocumentBytesChunkForLegacyIpc,
    ),
    queryFileIndexForLegacyIpc: refuseOnceShuttingDown(
      queryFileIndexForLegacyIpc,
    ),
    queryLinkResolveForLegacyIpc: refuseOnceShuttingDown(
      queryLinkResolveForLegacyIpc,
    ),
    deleteFileTreeEntryForLegacyIpc: refuseOnceShuttingDown(
      (
        request: Extract<FileTreeMutationRequest, { operation: 'delete' }>,
        deleteOptions: { caller: CanopyCallerDescriptor },
        route?: DaemonEntryRouteRequest,
      ) =>
        trackRoutedMutation(
          routedEntryMutation(
            entryRouting(() =>
              desktopDispatcher.deleteFileTreeEntryForLegacyIpc(
                request,
                deleteOptions,
              ),
            ),
            request,
            deleteOptions.caller,
            route,
          ),
        ) ??
        deleteFileTreeEntryForLegacyIpc(
          (params, instructionOptions) =>
            dispatcher.instruction(
              'worker.filesystem.entry.delete',
              params,
              instructionOptions,
            ),
          entryMutationHost,
          request,
          deleteOptions,
        ),
    ),
    transferFileTreeEntryForLegacyIpc: refuseOnceShuttingDown(
      (
        request: Extract<
          FileTreeMutationRequest,
          { operation: 'copy' | 'move' }
        >,
        transferOptions: { caller: CanopyCallerDescriptor },
        route?: DaemonEntryRouteRequest,
      ) =>
        trackRoutedMutation(
          routedEntryMutation(
            entryRouting(() =>
              desktopDispatcher.transferFileTreeEntryForLegacyIpc(
                request,
                transferOptions,
              ),
            ),
            request,
            transferOptions.caller,
            route,
          ),
        ) ??
        transferFileTreeEntryForLegacyIpc(
          {
            copy: (params, instructionOptions) =>
              dispatcher.instruction(
                'worker.filesystem.entry.copy',
                params,
                instructionOptions,
              ),
            move: (params, instructionOptions) =>
              dispatcher.instruction(
                'worker.filesystem.entry.move',
                params,
                instructionOptions,
              ),
          },
          entryMutationHost,
          request,
          transferOptions,
        ),
    ),
    createFileTreeEntryForLegacyIpc: refuseOnceShuttingDown(
      (
        request: Extract<
          FileTreeMutationRequest,
          { operation: 'create-file' | 'create-directory' }
        >,
        createOptions: { caller: CanopyCallerDescriptor },
        route?: DaemonEntryRouteRequest,
      ) =>
        trackRoutedMutation(
          routedEntryMutation(
            entryRouting(() =>
              desktopDispatcher.createFileTreeEntryForLegacyIpc(
                request,
                createOptions,
              ),
            ),
            request,
            createOptions.caller,
            route,
          ),
        ) ??
        createFileTreeEntryForLegacyIpc(
          {
            file: (params, instructionOptions) =>
              dispatcher.instruction(
                'worker.filesystem.file.write',
                params,
                instructionOptions,
              ),
            directory: (params, instructionOptions) =>
              dispatcher.instruction(
                'worker.filesystem.directory.create',
                params,
                instructionOptions,
              ),
          },
          entryMutationHost,
          request,
          createOptions,
        ),
    ),
    saveTextFileForLegacyIpc: refuseOnceShuttingDown(
      (
        save: LegacyTextFileSave,
        saveOptions: { caller: CanopyCallerDescriptor },
        route?: DaemonFilesRouteRequest,
      ) =>
        trackRoutedMutation(
          settledRoutedTextSave(
            routedTextSave(
              entryRouting(() =>
                desktopDispatcher.saveTextFileForLegacyIpc(save, saveOptions),
              ),
              save,
              saveOptions.caller,
              route,
            ),
            save,
          ),
        ) ??
        saveTextFileForLegacyIpc(
          (params, instructionOptions) =>
            dispatcher.instruction(
              'worker.filesystem.file.write',
              params,
              instructionOptions,
            ),
          entryMutationHost,
          save,
          saveOptions,
        ),
    ),
    queryChatTranscriptPageForLegacyIpc: refuseOnceShuttingDown(
      async (
        params: CoreChatTranscriptPageParams,
        queryOptions: CanopyQueryOptions,
      ): Promise<{
        canonicalResult: CoreChatTranscriptPageResult;
        legacyResult: TranscriptPage;
      }> => {
        if (chatStateReadRoute() === 'daemon') {
          if (
            !isDaemonRoutableChatReader(
              'core.chat.transcript.page',
              queryOptions.caller,
            )
          )
            throw new CanopyOperationError({
              kind: 'capability_unavailable',
              message:
                'Chat transcript reads are not served by the background service.',
              retry: { kind: 'never' },
            });
          const canonicalResult = await dispatcher.query(
            'core.chat.transcript.page',
            params,
            queryOptions,
          );
          return {
            canonicalResult,
            legacyResult: daemonTranscriptPage(canonicalResult),
          };
        }
        const context: ChatReadProjectionContext = {};
        const canonicalResult = await chatReadProjectionContext.run(
          context,
          () =>
            dispatcher.query('core.chat.transcript.page', params, queryOptions),
        );
        const legacyResult = context.legacyResult;
        if (!legacyResult || !('messages' in legacyResult))
          throw new Error('Chat transcript page projection was not captured.');
        return { canonicalResult, legacyResult };
      },
    ),
    queryChatTranscriptBlocksForLegacyIpc: refuseOnceShuttingDown(
      async (
        params: CoreChatTranscriptBlocksPageParams,
        queryOptions: CanopyQueryOptions,
      ): Promise<{
        canonicalResult: CoreChatTranscriptBlocksPageResult;
        legacyResult: ChatTranscriptBlocksPage;
      }> => {
        if (chatStateReadRoute() === 'daemon') {
          if (
            !isDaemonRoutableChatReader(
              'core.chat.transcript.blocks.page',
              queryOptions.caller,
            )
          )
            throw new CanopyOperationError({
              kind: 'capability_unavailable',
              message:
                'Chat transcript reads are not served by the background service.',
              retry: { kind: 'never' },
            });
          const canonicalResult = await dispatcher.query(
            'core.chat.transcript.blocks.page',
            params,
            queryOptions,
          );
          return {
            canonicalResult,
            legacyResult: daemonTranscriptBlocks(canonicalResult),
          };
        }
        const context: ChatReadProjectionContext = {};
        const canonicalResult = await chatReadProjectionContext.run(
          context,
          () =>
            dispatcher.query(
              'core.chat.transcript.blocks.page',
              params,
              queryOptions,
            ),
        );
        const legacyResult = context.legacyResult;
        if (!legacyResult || !('blocks' in legacyResult))
          throw new Error(
            'Chat transcript blocks projection was not captured.',
          );
        return { canonicalResult, legacyResult };
      },
    ),
    queryChatTranscriptSearchForLegacyIpc: refuseOnceShuttingDown(
      async (
        params: CoreChatTranscriptSearchParams,
        queryOptions: CanopyQueryOptions,
        requestId?: string,
      ): Promise<{
        canonicalResult: CoreChatTranscriptSearchResult;
        legacyResult: ChatTranscriptSearchResult;
      }> => {
        if (chatStateReadRoute() === 'daemon') {
          if (
            !isDaemonRoutableChatReader(
              'core.chat.transcript.search',
              queryOptions.caller,
            )
          )
            throw new CanopyOperationError({
              kind: 'capability_unavailable',
              message:
                'Chat transcript reads are not served by the background service.',
              retry: { kind: 'never' },
            });
          const canonicalResult = await dispatcher.query(
            'core.chat.transcript.search',
            params,
            queryOptions,
          );
          return { canonicalResult, legacyResult: canonicalResult };
        }
        const context: ChatReadProjectionContext = { requestId };
        const canonicalResult = await chatReadProjectionContext.run(
          context,
          () =>
            dispatcher.query(
              'core.chat.transcript.search',
              params,
              queryOptions,
            ),
        );
        const legacyResult = context.legacyResult;
        if (!legacyResult || !('matches' in legacyResult))
          throw new Error(
            'Chat transcript search projection was not captured.',
          );
        return { canonicalResult, legacyResult };
      },
    ),
    queryChatToolOutputForLegacyIpc: refuseOnceShuttingDown(
      async (
        params: CoreChatToolOutputReadParams,
        queryOptions: CanopyQueryOptions,
        requestId?: string,
      ): Promise<{
        canonicalResult: CoreChatToolOutputReadResult;
        legacyResult: ChatToolOutputResponse;
      }> => {
        const context: ChatReadProjectionContext = { requestId };
        let canonicalResult: CoreChatToolOutputReadResult;
        try {
          canonicalResult = await chatReadProjectionContext.run(context, () =>
            dispatcher.query('core.chat.toolOutput.read', params, queryOptions),
          );
        } catch (error) {
          if (context.toolOutputRead) {
            const legacyResult = await context.toolOutputRead;
            return { canonicalResult: legacyResult, legacyResult };
          }
          throw error;
        }
        const legacyResult = context.legacyResult;
        if (!legacyResult || !('text' in legacyResult))
          throw new Error('Chat tool output projection was not captured.');
        return { canonicalResult, legacyResult };
      },
    ),
  });
  if (chatStateReadRoute() === 'daemon') {
    desktopDispatcher.daemonChatStatePort = guardWorkflowChatStatePort(
      createDaemonChatStatePort(desktopDispatcher),
    );
  }
  setDeferredToolReloads(deferredToolReloads);
  lifecycleEffects.dispatcher = desktopDispatcher;
  activeDesktopRuntime = desktopDispatcher;
  const releaseLocalGitMutationDispatcher =
    registerLocalGitMutationDispatcher(desktopDispatcher);
  return desktopDispatcher;
}
