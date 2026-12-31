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
  type ChatAttachmentPreviewScreen,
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
  type ChatLiveTurnRouteOptions,
  type CreditRefusalCheck,
} from './daemon-chat-live-turns-route';
import { daemonOnly } from './daemon-chat-session';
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
import { CoreSubagentRuns } from '@canopy/core-runtime/node/agent/turns/core-subagent-runs';
import { withoutDaemonChatHostClaims } from '@canopy/core-runtime/node/agent/turns/daemon-chat-host-claims';
import { isAgentDaemonHostingRequired } from '@canopy/core-runtime/node/agent/hosting';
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
  CORE_PULL_REQUEST_PICKER_QUERY_DEFINITIONS,
  CORE_PULL_REQUEST_REFERENCE_PREVIEW_QUERY_DEFINITIONS,
  WORKER_AGENT_HELPER_INSTRUCTION_DEFINITIONS,
  WORKER_AGENT_SIGN_IN_INSTRUCTION_DEFINITIONS,
  WORKER_AGENT_SUBAGENT_RUN_INSTRUCTION_DEFINITIONS,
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
import { withPrivateChatQuestions } from './main-held-questions';
import {
  readsDaemonQueueView,
  withDaemonQueueView,
} from './daemon-chat-queue-view';
import { readHostedTurnSettings } from './daemon-chat-hosted-turn-settings';
import {
  withWindowSettings,
  type ChatStateView,
} from './daemon-chat-window-plugins';
import {
  electronDataRootSpellings,
  withDisplayedFilePaths,
  withWindowFilePaths,
} from './daemon-chat-file-tabs';
import {
  transcriptPageForWindow,
  unwiredStoredAttachments,
} from './daemon-chat-stored-attachments';
import { isDaemonRoutableChatReader } from './daemon-routable-caller';
import { createDaemonChatStatePort } from './core-chat-state-adapter';
import {
  createCoreChatTurnAdapter,
  routeChatTurnCancel,
} from './core-chat-turn-adapter';
import { createCoreChatQuestionAdapter } from './core-chat-question-adapter';
import { stopSubagentNatively } from '../agent-runs/subagent-native-stop';
import { respondToChatQuestion } from '../chat-questions/respond';
import { getDesktopChatWaits } from '../chat-waits/desktop-chat-waits';
import { installApprovalTurnPauses } from '../approvals/approval-turn-pauses';
import type { TranscriptPage } from '@canopy/agent-transcript/transcript-storage';
import { createCoreChatEventsAdapter } from './core-chat-events-adapter';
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
import { answerPairedCreateOwnerRequest } from './paired-create-owner-responder';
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
import { onDaemonOwnerQuit } from './electron-daemon-owner';
import { registerWorktreeSetupScriptClaims } from '../lib/worktree-setup-script-claim';
import type { CoreReadSnapshotLimits } from '@canopy/core-runtime/node/workspace/core-workspace-read-snapshots';
import { createDesktopLedgerAdapter } from '../ledger/core-ledger-adapter';
import { createCoreCostAdapter } from './core-cost-adapter';
import {
  createCoreBotsAdapter,
  type DaemonBotsRouteLoader,
} from './core-bots-adapter';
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
import { mainSearchIndexRefusal } from './daemon-search-index-route';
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
import { createCoreAnnotationAdapter } from './core-annotation-adapter';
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
  listOpenHookChats,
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
} from './worker-filesystem-search-adapter';
import { createWorkerFilesystemWatchAdapter } from './worker-filesystem-watch-adapter';
import { desktopScreenAttachmentPreview } from './core-chat-read-adapter';
import { LOCAL_DESKTOP_AUTHORITY_ID } from './desktop-runtime-identity';
import { createDesktopSummaryScheduleHost } from './core-summary-schedule-host';
import {
  registerDaemonSummaryOwnerHandler,
  unregisterDaemonSummaryOwnerHandler,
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
import type {
  DaemonWatchRequest,
  DaemonWatchRoute,
  OpenedDaemonWatch,
} from './daemon-watch-route';
import { getDesktopDaemonWatchRoute } from './electron-daemon-files-routes';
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

installElectronAgentHostHooks();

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
        installDesktopClaudeSessionHost(createDesktopClaudeSessionHostPort);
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
      installAgentSessionPromise = undefined;
      throw error;
    });
  return installAgentSessionPromise;
}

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
  workspaceReadSnapshotLimits?: CoreReadSnapshotLimits;
  chatServices?: { screenAttachmentPreview?: ChatAttachmentPreviewScreen };
  chatCommandPort?: ChatStateCommandPort;
  chatStateReadRoute?: ChatStateReadRoute;
  chatEventsRoute?: ChatEventsRouteOptions;
  chatContentReadRoute?: ChatContentReadRoute;
  chatAttachmentPreviewRoute?: ChatAttachmentPreviewRoute;
  chatQueueRoute?: ChatQueueRouteOptions;
  chatQueueSnapshotRoute?: ChatLiveTurnRouteOptions;
  chatMessagingRoute?: ChatMessagingRouteOptions;
  chatArchiveEffects?: CoreChatArchiveEffects | null;
  chatLifecycleRoute?: ChatLifecycleRouteOptions;
  chatDirectoryHost?: CoreChatDirectoryHost;
  adapters?: DesktopDomainAdapter[];
  searchIndex?: () => Promise<CoreSearchIndex>;
  searchReadRoute?: CoreSearchReadRoute;
  localSandbox?: DesktopLocalSandboxInstallation;
  catalogHost?: CoreCatalogHost;
  archiveHost?: CoreArchiveHost;
  loadBotsRoute?: DaemonBotsRouteLoader;
  watcherHost?: CoreWatcherHost;
  sharedArtifactSourceHost?: WorkerSharedArtifactSourceHost;
  updateHost?: CoreUpdateHost;
  dictationHost?: CoreDictationHost;
  voiceHost?: CoreDictationHost;
  workspaceInstructionsHost?: CoreWorkspaceInstructionsHost;
  hookSourceHost?: CoreHookSourceHost<HookAction>;
  sharedMultiRepoHost?: SharedMultiRepoHost;
  scriptDefinitionsHost?: CoreScriptDefinitionsHost;
  workerScriptAdapter?: WorkerScriptAdapter;
  workerPipelineAdapter?: WorkerPipelineAdapter;
  reviewAdapter?: CoreReviewAdapter;
  featureFlagAdapter?: CoreFeatureFlagHandlers;
  feedbackAdapter?: DesktopDomainAdapter;
  operationAdapter?: CoreOperationAdapter;
  shutdownTimeoutMs?: number;
  daemonFilesRoute?: () => DaemonFilesRoute;
  daemonDocumentBytesRoute?: () => DaemonDocumentBytesRoute;
  daemonEntryRoute?: (
    host: DaemonEntryRouteOptions['host'],
    onFailure: NonNullable<DaemonEntryRouteOptions['onFailure']>,
  ) => CapableDaemonEntryRoute;
  daemonFilesRouteTarget?: (input: {
    readonly scope: CanopyWorkspaceScope;
    readonly caller: CanopyCallerDescriptor;
    readonly senderId: number | null;
  }) => boolean;
  daemonWatchRoute?: () => DaemonWatchRoute;
  deferredToolReloadHost?: DeferredToolReloadHost<DesktopDeferredToolReloadPayload>;
}

function defaultEntryMutationPlatform(): DesktopEntryMutationPlatform {
  return {
    os: hostOperatingSystem() ?? 'linux',
    trash: electronTrashServices,
    ...sharedFileWriteLock(),
  };
}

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

interface FileReadProjectionContext {
  route?: DaemonFilesRouteRequest;
  roots?: {
    projectId: string;
    worktreeId: string;
    value: Awaited<
      ReturnType<WorkerFilesystemReadServices['getFileBrowserRoots']>
    >;
  };
  read?: Parameters<typeof projectLegacyFileContent>[0];
  linkHostBase?: string;
  link?: FilesystemLinkResolved;
}

export interface DesktopLinkResolveRequest {
  scope: { workspaceId: string; worktreeId: string };
  mode: WorkerFilesystemLinkResolveMode;
  href: string;
  baseFilePath?: string;
}

type LinkBaseProjection =
  | { kind: 'root'; fileRootId: string; relativePath: string }
  | { kind: 'host'; absolutePath: string };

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

function isUnresolvedLink(error: unknown): boolean {
  return (
    error instanceof CanopyOperationError &&
    (error.payload.code?.startsWith('worker.filesystem.link.') === true ||
      (error.payload.code === undefined &&
        error.payload.kind === 'invalid_argument'))
  );
}

interface FileSearchProjectionContext {
  route?: { request: DaemonFilesRouteRequest; walk: DaemonFilesSearchWalk };
  projectId: string;
  worktreeId: string;
  root: FileBrowserRoot;
  fileIndexing: FileIndexingPreferences;
  page: FilesystemSearchPage | null;
}

export interface DesktopFileContentRequest {
  scope: { workspaceId: string; worktreeId: string };
  absolutePath?: string;
  file?: FileContentReadIdentity;
}

interface WatchProjectionContext {
  attached(): void;
  failed(error: unknown): void;
}

type FileTreeWatchHandle = CanopyStreamHandle<
  CanopyStreamItem<'worker.filesystem.watch'>,
  CanopyStreamEnd<'worker.filesystem.watch'>
>;

interface WorkspaceProjectionContext {
  completeWorktreeRead?: () => never;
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
  legacyResult?: ChatToolOutputResponse;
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
  takeChatEventForLegacyIpc(cursor: CanopyStreamCursor): ChatStateChangedEvent;
  closeChatEventsForLegacyIpc(): void;
  waitToReopenChatEventsForLegacyIpc(
    signal: AbortSignal,
    attempt: number,
  ): Promise<void>;
  readonly pipelineDefinitionReplays: CorePipelineDefinitionReplayControls;
  waitToReopenFileTreeWatch(
    signal: AbortSignal,
    attempt: number,
  ): Promise<void>;
  openFileTreeWatchForLegacyIpc(
    params: WorkerFilesystemWatchParams,
    options: CanopyStreamOptions<
      CanopyStreamFrame<
        CanopyStreamItem<'worker.filesystem.watch'>,
        CanopyStreamEnd<'worker.filesystem.watch'>
      >
    >,
    request: DaemonWatchRequest,
  ): Promise<OpenedDaemonWatch>;
  openGitHeadWatchForBranchObserver(
    params: Pick<WorkerFilesystemWatchParams, 'scope' | 'fileRootId'>,
    options: CanopyStreamOptions<
      CanopyStreamFrame<
        CanopyStreamItem<'worker.filesystem.watch'>,
        CanopyStreamEnd<'worker.filesystem.watch'>
      >
    >,
  ): Promise<{ handle: FileTreeWatchHandle; attached: Promise<void> }>;
  releaseSearchWalks(owner: string): void;
  queryChatStateForLegacyIpc(
    params: CanopyQueryParams<'core.chat.snapshot.get'>,
    options: CanopyQueryOptions,
    view?: ChatStateView,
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
  readonly localWorker: LocalWorkerExecution;
  readonly scriptRuns: CoreScriptRuns;
  readonly helperRuns: CoreHelperRuns;
  readonly structuredHelpers: StructuredHelperService;
  readonly signInRuns: CoreSignInRuns;
  readonly catalogMaterializations: CoreCatalogMaterializations;
  readonly appAdvisorActions: AdvisorActionRuns;
  waitForOperation(
    operationId: string,
    signal?: AbortSignal,
  ): Promise<OperationRecord>;
  readonly summarySchedule: CoreSummarySchedule;
  readonly deferredToolReloads: CoreDeferredToolReloads<DesktopDeferredToolReloadPayload>;
  readonly subagentRuns: CoreSubagentRuns;
  readonly interfaceTools: InterfaceToolRegistry;
  readonly initiatedWork: InitiatedWorkEngine;
  readonly pipelineTransientRetries: PipelineTransientRetries;
  readonly hookChatClaims: DesktopHookChatClaims;
  readonly hookQueue: DesktopHookQueue;
  readonly listOpenHookChats: () => ReturnType<typeof listOpenHookChats>;
  readonly pipelineRuns: CorePipelineRuns;
  readonly pipelineHostRequests: PipelineHostRequestBroker;
  queryWorkspaceListForLegacyIpc(
    params: CanopyQueryParams<'core.workspace.list'>,
    options: CanopyQueryOptions,
  ): Promise<{
    canonicalResult: CanopyQueryResult<'core.workspace.list'> | null;
    legacyResult: SidebarItemsFile;
    legacyAuthority?: CoreWorkspaceReadDetail;
  }>;
  queryWorkspaceGetForLegacyIpc(
    params: CanopyQueryParams<'core.workspace.get'>,
    options: CanopyQueryOptions,
  ): Promise<{
    canonicalResult: CanopyQueryResult<'core.workspace.get'> | null;
    legacyResult: WorkspaceConfigFile;
    legacyAuthority?: CoreWorkspaceReadDetail;
  }>;
  queryWorktreeListForLegacyIpc(
    params: CanopyQueryParams<'core.worktree.list'>,
    options: CanopyQueryOptions,
  ): Promise<{
    canonicalResult: CanopyQueryResult<'core.worktree.list'> | null;
    legacyResult: SidebarItemsFile | WorktreeData[];
    legacyAuthority?: CoreWorkspaceReadDetail;
  }>;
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
  queryFileContentForLegacyIpc(
    request: DesktopFileContentRequest,
    options: CanopyQueryOptions,
    route?: DaemonFilesRouteRequest,
  ): Promise<{
    canonicalResult: WorkerFilesystemFileReadResult | null;
    legacyResult: FileContentResponse;
  }>;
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
  queryDocumentBytesChunkForLegacyIpc(
    request: DocumentBytesChunkRequest,
    options: CanopyQueryOptions,
    route: DaemonFilesRouteRequest,
  ): Promise<DocumentBytesChunkOutcome>;
  queryFileIndexForLegacyIpc(
    request: FileIndexRequest,
    options: CanopyQueryOptions,
    route?: DaemonFilesRouteRequest,
    repoId?: string,
  ): Promise<FileIndexResponse>;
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
  deleteFileTreeEntryForLegacyIpc(
    request: Extract<FileTreeMutationRequest, { operation: 'delete' }>,
    options: { caller: CanopyCallerDescriptor },
    route?: DaemonEntryRouteRequest,
  ): Promise<FileTreeMutationResponse>;
  transferFileTreeEntryForLegacyIpc(
    request: Extract<FileTreeMutationRequest, { operation: 'copy' | 'move' }>,
    options: { caller: CanopyCallerDescriptor },
    route?: DaemonEntryRouteRequest,
  ): Promise<FileTreeMutationResponse>;
  createFileTreeEntryForLegacyIpc(
    request: Extract<
      FileTreeMutationRequest,
      { operation: 'create-file' | 'create-directory' }
    >,
    options: { caller: CanopyCallerDescriptor },
    route?: DaemonEntryRouteRequest,
  ): Promise<FileTreeMutationResponse>;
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
    holdsUnopenedTurn: async (target) => {
      const { holdsUnopenedMainHostedTurn } =
        await import('./daemon-chat-provider-event-route');
      return holdsUnopenedMainHostedTurn(target);
    },
    loadBookkeeping: () => import('../lib/chat-archive-bookkeeping'),
  });
  setDaemonPipelineOwnerScopeHandler('core:chat-close', (envelope, signal) =>
    answerChatCloseOwnerRequest(envelope, host, signal),
  );
}

export function createDesktopRuntime(
  options: CreateDesktopRuntimeOptions = {},
): DesktopCanopyDispatcher {
  const projectionContext = new AsyncLocalStorage<FileTreeProjectionContext>();
  const summaryProjectionContext = new AsyncLocalStorage<{
    legacyResult?: WorktreeSummaryData | null;
  }>();
  const chatLocateAdapter = createCoreChatLocateAdapter(
    createDesktopChatLocateHost(),
  );
  const chatStateReadRoute = resolveChatStateReadRoute(
    options.chatStateReadRoute,
  );
  const chatReadProjectionContext =
    new AsyncLocalStorage<ChatReadProjectionContext>();
  const captureToolOutput = (result: ChatToolOutputResponse): void => {
    const context = chatReadProjectionContext.getStore();
    if (context) context.legacyResult = result;
  };
  const storedAttachments =
    options.chatStateReadRoute?.storedAttachments ??
    (options.chatStateReadRoute?.daemon ? unwiredStoredAttachments : undefined);
  const chatStateAdapter = routeChatStateQueries(
    {},
    runWithWorkflowScopeAccess,
    options.chatStateReadRoute,
  );
  const workspaceProjectionContext =
    new AsyncLocalStorage<WorkspaceProjectionContext>();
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
      'core.chat.directory.list': (params, context) => {
        const { workspaceId, worktreeId } = params.scope;
        return runWithWorkflowScopeAccess(
          { projectId: workspaceId, worktreeId },
          () =>
            chatDirectoryAdapter['core.chat.directory.list'](params, context),
        );
      },
    },
    runWithWorkflowScopeAccess,
    options.chatContentReadRoute,
    { toolOutput: captureToolOutput },
  );
  const legacyEvents: Array<{
    event: ChatStateChangedEvent;
    cursor?: CanopyStreamCursor;
  }> = [];
  const chatEventsRoute = createChatEventsRoute(
    options.chatEventsRoute?.daemon
      ? options.chatEventsRoute
      : { dataRoots: electronDataRootSpellings, ...options.chatEventsRoute },
  );
  const chatEventsAdapter = createCoreChatEventsAdapter(
    chatEventsRoute,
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
  const fileReadServices = DEFAULT_FILE_READ_SERVICES;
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
  const fileSearchServices = DEFAULT_FILE_SEARCH_SERVICES;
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
    onAttached: (): void => watchProjectionContext.getStore()?.attached(),
    onAttachFailed: (_context, error): void =>
      watchProjectionContext.getStore()?.failed(error),
  });
  const entryMutationHost = createDesktopEntryMutationHost(
    defaultEntryMutationPlatform(),
  );
  const entryRouting = <Result>(
    direct: () => Promise<Result>,
  ): DaemonEntryRouting<Result> => ({
    entryRoute: options.daemonEntryRoute,
    routeTarget: options.daemonFilesRouteTarget,
    host: entryMutationHost,
    direct,
  });
  const mutationAdapter =
    createWorkerFilesystemMutationAdapter(entryMutationHost);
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
  const chatSessionOwners = routeChatSessionOperations();
  const builtInHandlers: Partial<CanopyQueryHandlerMap<CanopyHandlerContext>> =
    {
      ...chatStateAdapter,
      ...chatSessionOwners.queries,
      ...chatContentAdapter,
      'core.chat.attachmentPreview.read': routeChatAttachmentPreviewQuery(
        () => {
          throw daemonOnly('core.chat.attachmentPreview.read');
        },
        runWithWorkflowScopeAccess,
        options.chatServices?.screenAttachmentPreview ??
          desktopScreenAttachmentPreview,
        options.chatAttachmentPreviewRoute,
        ({ workspaceId, worktreeId }) =>
          isWorkflowChatScope(workspaceId, worktreeId),
      ),
      'core.chat.locate': chatLocateAdapter['core.chat.locate'],
      'core.chat.queue.snapshot.get': routeChatQueueSnapshotQuery(
        options.chatQueueSnapshotRoute,
      ),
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
  const chatCommandsWithEffects = withChatArchiveEffects(
    commandAdapter,
    getChatStateCommandPort,
    options.chatArchiveEffects === undefined
      ? createChatArchiveEffects({
          loadBookkeeping: async () => ({
            ...(await import('../lib/chat-archive-bookkeeping')),
            recordChatRestored: (): void => undefined,
          }),
          logError: logMainProcessError,
        })
      : options.chatArchiveEffects,
    {
      isWorkflowChatScope,
      revokeClosedChatSecrets,
      logError: logMainProcessError,
    },
  );
  const chatLifecycleRoute: ChatLifecycleRouteOptions = {
    chatState: () =>
      desktopDispatcher.daemonChatStatePort ?? getChatStateCommandPort(),
    ...options.chatLifecycleRoute,
    fingerprints: chatCommandKeys,
  };
  void import('../pipelines/daemon-pipeline-owner')
    .then(({ setDaemonPipelineOwnerScopeHandler }) => {
      setDaemonPipelineOwnerScopeHandler(
        'core:chat-model-change',
        answerElectronChatModelChangeOwnerRequest,
      );
      setDaemonPipelineOwnerScopeHandler(
        'core:chat-paired-create',
        answerPairedCreateOwnerRequest,
      );
    })
    .catch((error: unknown) =>
      logMainProcessError(
        '[chat-model-change-owner] failed to register scope handler',
        error,
      ),
    );
  setChatLifecycleDaemonProbe(chatLifecycleRoutesToDaemon(chatLifecycleRoute));
  void registerDaemonChatCloseOwnerHandler(options.getChatStatePort).catch(
    (error: unknown) =>
      logMainProcessError(
        '[chat-close-owner] failed to register scope handler',
        error,
      ),
  );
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
  const guardedChatPort = (): ChatStateCommandPort =>
    guardWorkflowChatStatePort(
      options.chatCommandPort ?? getChatStateService(),
    );
  const chatTransferAdapter = createCoreChatTransferAdapter();
  const creditRefusalOf: CreditRefusalCheck = async (press, chat) =>
    (await import('../agents/no-billing-source-refusal')).creditRefusalOf(
      press,
      chat,
    );
  const messageAdapter = wrapAdapterWithDaemonLiveTurnRoute(
    wrapChatMessageAdapterWithDaemonMessagingRoute(
      wrapChatMessageAdapterWithDaemonQueueRoute(
        createCoreChatMessageAdapter(guardedChatPort, chatCommandKeys),
        runWithWorkflowScopeAccess,
        options.chatQueueRoute,
      ),
      runWithWorkflowScopeAccess,
      {
        onLaunchPromptSaved: async ({ scope, chatId, messageId }) => {
          const { getClaudeTerminalSessionService } =
            await import('../integration/claude-terminal-session-service');
          getClaudeTerminalSessionService().noteLaunchPromptSaved(
            {
              projectId: scope.workspaceId,
              worktreeId: scope.worktreeId,
              chatId,
            },
            messageId,
          );
        },
        ...options.chatMessagingRoute,
      },
    ),
    runWithWorkflowScopeAccess,
    creditRefusalOf,
  );
  const inputDeliveryAdapter = wrapAdapterWithDaemonLiveTurnRoute(
    createCoreChatInputDeliveryAdapter(guardedChatPort, chatCommandKeys),
    runWithWorkflowScopeAccess,
    creditRefusalOf,
  );
  const ledgerAdapter: DesktopDomainAdapter = createDesktopLedgerAdapter();
  const costAdapter = createCoreCostAdapter(async (): Promise<CostService> =>
    (await import('../cost-index/service')).getDesktopCostService(),
  );
  const botsAdapter = createCoreBotsAdapter(options.loadBotsRoute);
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
  const summaryAdapter = withDaemonWorktreeSummaryRead(rawSummaryAdapter, {
    isPending: (scope) => summarySchedule.isPending(scope),
    inLegacyProjection: () => summaryProjectionContext.getStore() !== undefined,
  });
  const coreSearchAdapter = routeCoreSearchQueries(
    createCoreSearchAdapter(
      options.searchIndex ??
        ((): Promise<CoreSearchIndex> =>
          Promise.reject(mainSearchIndexRefusal())),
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
  const daemonDefinitionRoute = DAEMON_PIPELINE_DEFINITION_PLATFORMS[
    hostPlatformOperatingSystem()
  ]
    ? createDesktopDaemonPipelineDefinitionRoute()
    : null;
  setDefaultPipelineDefinitionRouteProvider(
    daemonDefinitionRoute ? getDesktopPipelineDefinitionRoute : null,
  );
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
  const structuredHelperHostRef: { current: StructuredHelperHost | null } = {
    current: null,
  };
  const workerAgentAdapter = createWorkerAgentAdapter({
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
  const lifecycleEffects: { dispatcher?: DesktopCanopyDispatcher } = {};
  const sourceCompositionAdapter = createCoreSourceCompositionAdapter(
    undefined,
    () => {
      if (!lifecycleEffects.dispatcher)
        throw new Error('Desktop Canopy runtime is unavailable.');
      return lifecycleEffects.dispatcher;
    },
  );
  const workerGitAdapter = createWorkerGitAdapter();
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
  const annotationAdapter = createCoreAnnotationAdapter({
    publish: publishFileAnnotationsUpdated,
  });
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
  const defaultChatScopesForChat = (
    chatId: string,
  ): Promise<ChatCancelRequest[]> => {
    const scopes = new Map(
      getChatTurnOwnership()
        .scopesForChat(chatId)
        .map((scope) => [`${scope.projectId}/${scope.worktreeId}`, scope]),
    );
    if (scopes.size === 0)
      return Promise.reject(
        new CanopyOperationError({
          kind: 'unavailable',
          message: 'The chat lookup is unavailable.',
          retry: { kind: 'same_request', delayMs: 1_000 },
        }),
      );
    return Promise.resolve([...scopes.values()]);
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
    instructions: {
      'core.chat.turn.cancel': routeChatTurnCancel(inProcessTurnCancel),
      'core.chat.turn.resume': routeChatTurnResumeInstruction(),
      ...chatSessionOwners.instructions,
      'core.chat.resetToPoint': routeChatResetToPoint(
        options.chatLifecycleRoute,
      ),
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
      creditRefusalOf,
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
  const daemonOnlyPullRequestRead = (): never => {
    throw new CanopyOperationError({
      kind: 'capability_unavailable',
      message: 'The background service serves this GitHub read.',
      retry: { kind: 'never' },
    });
  };
  const queries: Partial<CanopyDispatcherHandlerMap<DesktopQueryDefinitions>> =
    {
      ...builtInHandlers,
      ...workspaceAdapter,
      ...pipelineExecutionReadQueries,
      ...publicationComments.queries,
      'core.workspace.cowork.folder.check':
        coworkFolderAdapter['core.workspace.cowork.folder.check'],
      'core.pullRequest.picker.list': daemonOnlyPullRequestRead,
      'core.pullRequest.picker.resolve': daemonOnlyPullRequestRead,
      'core.pullRequest.referencePreview.scope': daemonOnlyPullRequestRead,
      'core.pullRequest.referencePreview.origin': daemonOnlyPullRequestRead,
      'core.pullRequest.referencePreview.read': daemonOnlyPullRequestRead,
    };
  const instructions: Partial<
    CanopyDispatcherInstructionHandlerMap<DesktopInstructionDefinitions>
  > = {
    ...publicationComments.instructions,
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

  const instructionDefinitions: CanopyInstructionDefinitionMap = {
    ...CANOPY_INSTRUCTION_DEFINITIONS,
    ...WORKER_AGENT_HELPER_INSTRUCTION_DEFINITIONS,
    ...WORKER_AGENT_SUBAGENT_RUN_INSTRUCTION_DEFINITIONS,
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
        'core.pullRequest.picker',
        CORE_PULL_REQUEST_PICKER_QUERY_DEFINITIONS,
      ),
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
    services: [],
    schemaRevisions: {
      'worker.git.worktree.add': WORKER_GIT_WORKTREE_ADD_SCHEMA_REVISION,
    },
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
        onShutdownAbandoned: (operations) => {
          input.onShutdownAbandoned(operations);
          logMainProcessError('Handlers outlived the runtime shutdown', {
            operations,
          });
        },
      }),
  });
  void runtime.start().catch(() => undefined);
  const dispatcher = runtime.dispatcher;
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
    registerDomain: !daemonOwnsSummarySchedule,
  });
  summarySchedule.registerHost(createDesktopSummaryScheduleHost());
  if (daemonOwnsSummarySchedule) {
    registerDaemonSummaryOwnerHandler();
    setLocalSummaryOperationCanceller((operationId) =>
      summarySchedule.cancelOwnedOperation(operationId),
    );
  }
  installApprovalTurnPauses((pause) =>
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
      onError: (error, context): void =>
        logMainProcessWarn(`[deferred-tools] ${context} failed`, error),
    });
  const initiatedWork = new InitiatedWorkEngine({
    operations: operationAdapter.service,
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
    hookAction: async (request) =>
      (await import('./daemon-hooks-route')).answerDaemonHookAction(request),
    terminal: async (request, signal, onLines) =>
      (await import('./daemon-hooks-route')).answerDaemonHookAction(request, {
        signal,
        onLines,
      }),
    hookRunStarted: async (run) =>
      (await import('./daemon-hooks-route')).followDaemonHookRun(run),
    hookVariables: async (all) =>
      (
        await import('./daemon-turn-shell-variables')
      ).shellVariablesForDaemonHook(all),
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
  const openGitHeadWatch = async (
    params: Pick<WorkerFilesystemWatchParams, 'scope' | 'fileRootId'>,
    streamOptions: Parameters<
      DesktopCanopyDispatcher['openGitHeadWatchForBranchObserver']
    >[1],
  ): Promise<{ handle: FileTreeWatchHandle; attached: Promise<void> }> => {
    let settle: { resolve(): void; reject(error: unknown): void } | null = null;
    const attached = new Promise<void>((resolve, reject) => {
      settle = { resolve, reject };
    });
    attached.catch(() => undefined);
    const finish = (error?: unknown): void => {
      const current = settle;
      settle = null;
      if (!current) return;
      if (error === undefined) current.resolve();
      else current.reject(error);
    };
    const opened: { handle?: FileTreeWatchHandle; ended: boolean } = {
      ended: false,
    };
    const onFrame = streamOptions.onFrame;
    const context: WatchProjectionContext = {
      attached: () => finish(),
      failed: (error) => finish(error),
    };
    const handle = await watchProjectionContext.run(context, () =>
      dispatcher.openStream(
        'worker.filesystem.watch',
        { ...params, subject: 'gitHead' },
        {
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
        },
      ),
    );
    opened.handle = handle;
    if (!opened.ended) legacyWatchHandles.add(handle);
    return { handle, attached };
  };
  const daemonWatchRoute = (): DaemonWatchRoute => {
    if (!resolveDaemonWatchRoute)
      throw new CanopyOperationError({
        kind: 'capability_unavailable',
        message: 'File watching is not served by the background service.',
        retry: { kind: 'never' },
      });
    return resolveDaemonWatchRoute();
  };
  const waitToReopenFileTreeWatch: DesktopCanopyDispatcher['waitToReopenFileTreeWatch'] =
    async (signal, attempt) => {
      await daemonWatchRoute().waitToReopen(signal, attempt);
    };
  const openFileTreeWatchForLegacyIpc: DesktopCanopyDispatcher['openFileTreeWatchForLegacyIpc'] =
    async (params, streamOptions, request) => {
      const tracked: { handle?: FileTreeWatchHandle; ended: boolean } = {
        ended: false,
      };
      const { onFrame } = streamOptions;
      const opened = await daemonWatchRoute().open(
        params,
        {
          ...streamOptions,
          onFrame: (frame): void => {
            if (frame.kind === 'end') {
              tracked.ended = true;
              if (tracked.handle) legacyWatchHandles.delete(tracked.handle);
            }
            onFrame?.(frame);
          },
        },
        request,
      );
      tracked.handle = opened.handle;
      if (!tracked.ended) legacyWatchHandles.add(opened.handle);
      return opened;
    };
  const closeFileTreeWatchesForLegacyIpc = (): void => {
    for (const handle of Array.from(legacyWatchHandles)) handle.close();
    legacyWatchHandles.clear();
  };
  const queryChatStateForLegacyIpc = async (
    params: CanopyQueryParams<'core.chat.snapshot.get'>,
    queryOptions: CanopyQueryOptions,
    view?: ChatStateView,
  ): Promise<{
    canonicalResult: CanopyQueryResult<'core.chat.snapshot.get'>;
    legacyResult: ChatStateSnapshot;
  }> => {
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
    const { daemon, storedSettings, dataRoots } =
      options.chatStateReadRoute ?? {};
    const snapshot = await withWindowFilePaths(
      withPrivateChatQuestions(
        daemonChatSnapshot(canonicalResult, { forWindow: true }),
        queryOptions.caller,
      ),
      canonicalResult,
      queryOptions.caller,
    );
    const readStored =
      storedSettings ?? (daemon ? undefined : readHostedTurnSettings);
    const settled = readStored
      ? await withWindowSettings(
          snapshot,
          queryOptions.caller,
          readStored,
          view,
        )
      : snapshot;
    const readRoots =
      dataRoots ?? (daemon ? undefined : electronDataRootSpellings);
    const state = readRoots
      ? await withDisplayedFilePaths(settled, readRoots)
      : settled;
    const { workspaceId, worktreeId } = params.scope;
    return {
      canonicalResult,
      legacyResult:
        !view?.tabsOnly && readsDaemonQueueView(queryOptions.caller)
          ? await withDaemonQueueView(state, () =>
              dispatcher.query(
                'core.chat.queue.snapshot.get',
                { scope: { workspaceId, worktreeId } },
                queryOptions,
              ),
            )
          : state,
    };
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
        absolutePath: join(
          resolved.rootAbsolutePath,
          ...canonicalResult.relativePath.split('/'),
        ),
        filename: canonicalResult.name,
        kind: canonicalResult.kind,
      },
    };
  };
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
  const refuseOnceShuttingDown =
    <Args extends unknown[], Result>(
      read: (...args: Args) => Promise<Result>,
    ): ((...args: Args) => Promise<Result>) =>
    (...args) =>
      shuttingDown ? Promise.reject(canopyUnavailableError()) : read(...args);
  const routedMutations = new Set<Promise<unknown>>();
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
  const unregisterWorktreeCreateRoute =
    registerDesktopDaemonWorktreeCreateRoute(trackRoutedSettingsSave);
  const unregisterSetupScriptClaims = registerWorktreeSetupScriptClaims(
    operationAdapter.service,
  );
  onDaemonOwnerQuit(unregisterSetupScriptClaims);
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
  const unregisterSourceRoute = registerDesktopDaemonSourceRepoInitRoute(
    trackRoutedMetadataSave,
  );
  const unregisterTypeConvertRoute =
    registerDesktopDaemonWorkspaceTypeConvertRoute(trackRoutedMetadataSave);
  const unregisterRepoRulesRoute = registerDesktopDaemonWorkspaceRepoRulesRoute(
    trackRoutedMetadataSave,
  );
  const unregisterScriptsRoute = registerDesktopDaemonWorkspaceScriptsRoute(
    trackRoutedMetadataSave,
  );
  const unregisterCompositionRoute =
    registerDesktopDaemonWorkspaceCompositionRoute();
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
    subagentRuns,
    interfaceTools,
    initiatedWork,
    hookChatClaims,
    hookQueue,
    listOpenHookChats: () => listOpenHookChats(operationAdapter.service),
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
      unregisterSetupScriptClaims();
      unregisterSettingsRoute();
      releaseLocalGitMutationDispatcher();
      deferredToolReloads.close();
      setDeferredToolReloads(null);
      if (activeDesktopRuntime === desktopDispatcher)
        activeDesktopRuntime = null;
      legacyEvents.length = 0;
      workspaceReadSnapshots.close();
      setSessionInterfaceToolRegistry(null);
      interfaceTools.close();
      closeFileTreeWatchesForLegacyIpc();
      (await stopSettlingHostRequests)?.();
      const unsettledCreates = await drainDaemonCoworkCreates();
      if (unsettledCreates > 0)
        logMainProcessWarn('[shutdown] Chat project creates unsettled', {
          count: unsettledCreates,
        });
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
      legacyEvents.length = 0;
    },
    waitToReopenChatEventsForLegacyIpc: refuseOnceShuttingDown(
      (signal: AbortSignal, attempt: number) =>
        chatEventsRoute.waitToReopen(signal, attempt),
    ),
    pipelineDefinitionReplays: pipelineDefinitionAdapter.replays,
    openFileTreeWatchForLegacyIpc: refuseOnceShuttingDown(
      openFileTreeWatchForLegacyIpc,
    ),
    waitToReopenFileTreeWatch: refuseOnceShuttingDown(
      waitToReopenFileTreeWatch,
    ),
    openGitHeadWatchForBranchObserver: refuseOnceShuttingDown(openGitHeadWatch),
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
        const page = daemonTranscriptPage(canonicalResult);
        const { workspaceId, worktreeId, chatId } = params.scope;
        return {
          canonicalResult,
          legacyResult: await transcriptPageForWindow(
            queryOptions.caller,
            {
              projectId: workspaceId,
              worktreeId,
              chatId,
              standaloneHistory: params.standaloneHistory,
            },
            page,
            storedAttachments,
          ),
        };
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
      },
    ),
    queryChatTranscriptSearchForLegacyIpc: refuseOnceShuttingDown(
      async (
        params: CoreChatTranscriptSearchParams,
        queryOptions: CanopyQueryOptions,
      ): Promise<{
        canonicalResult: CoreChatTranscriptSearchResult;
        legacyResult: ChatTranscriptSearchResult;
      }> => {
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
      },
    ),
    queryChatToolOutputForLegacyIpc: refuseOnceShuttingDown(
      async (
        params: CoreChatToolOutputReadParams,
        queryOptions: CanopyQueryOptions,
      ): Promise<{
        canonicalResult: CoreChatToolOutputReadResult;
        legacyResult: ChatToolOutputResponse;
      }> => {
        const context: ChatReadProjectionContext = {};
        const canonicalResult = await chatReadProjectionContext.run(
          context,
          () =>
            dispatcher.query('core.chat.toolOutput.read', params, queryOptions),
        );
        const { legacyResult } = context;
        if (!legacyResult)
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
