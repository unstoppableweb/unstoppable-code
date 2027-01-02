import type {
  ChatBackend,
  ChatBackendApprovalsApi,
  ChatBackendChatApi,
  ChatBackendSecretRequestApi,
} from '../backend';
import { createRelayCoreCoworkInvoker } from '@/cloud-chats/relay-invoker';
import {
  createWebCoreChatBackendCore,
  webCoreUnavailable,
  type CloudForkOutcome,
  type CloudSendReceiptOutcome,
  type CloudSendSupersedeOutcome,
  type CloudChatSecret,
  type CloudTabModel,
  type WebCoreAttachmentFile,
  type WebCoreChatBackendCore,
  type WebCoreReadAhead,
} from './web-core-chat-backend';
import type { LiveChat } from './live-follower';
import { clearTaskCreations } from './task-creations';
import { clearCloudTaskDeletions } from './task-deletions';
import { useWebCoreLiveReplyStore } from './live-replies';
import { useCloudSandboxStateStore } from './sandbox-states';
import {
  subscribeWebCoreDescription,
  webCoreAdvertises,
} from './web-core-description';
import {
  CORE_CATALOG_SNAPSHOT_GET_PROVIDER_KEY_REVISION,
  CORE_CHAT_EVENTS_SANDBOX_REVISION,
} from '@canopy/protocol/canopy-core';
import { useWebCoreStartingTurnStore } from './starting-turns';
import { tryChatStoreApi } from '../store-ref';
import { runtimeRunsTurn } from '../runtime-runs-turn';
import { cloudChatBackgroundProcesses } from './agent-task-processes';
import { cloudWorkspaceFilesChanged } from '@/cloud-chats/cloud-workspace-file-list';
import { webCoreLocalId } from '@/lib/chat-authority';
import { cloudChatAttachmentAdded } from '@/cloud-chats/cloud-chat-attachment-list';
import type { CoreCoworkInvoker } from '@canopy/app-state/core-cowork';
import type { BackgroundProcess } from '@canopy/desktop-shared/types';
import { CANOPY_CLOUD_ACCOUNT_CHANGED_EVENT } from '@canopy/desktop-shared/constants/canopy-cloud';
import { readCanopyCloudAccountChangeReason } from '@/lib/canopyCloudAccountChange';
import {
  clearWebCoreModelCatalog,
  loadWebCoreModelCatalog,
  reloadAllWebCoreModelCatalogs,
  reloadLockedWebCoreModelCatalogs,
  reloadWebCoreModelCatalog,
  retryWebCoreModelCatalog,
  useWebCoreModelCatalogStore,
  webCoreModelOption,
} from './model-catalog';

const refuse = (member: string) => (): Promise<never> =>
  Promise.reject(webCoreUnavailable(member));

const noSubscription = (): (() => void) => () => undefined;

export function createWebCoreChatBackend(
  core: WebCoreChatBackendCore,
): ChatBackend {
  const chat: ChatBackendChatApi = {
    getState: core.getState,
    setStateScopes: core.setStateScopes,
    onStateChanged: core.onStateChanged,
    getTranscriptPage: core.getTranscriptPage,
    searchTranscript: core.searchTranscript,
    cancelTranscriptSearch: () => Promise.resolve(),
    command: core.command,
    sendMessage: core.sendMessage,
    cancel: core.cancel,
    loadTabs: async (req) => (await core.getState(req)).tabsFile,
    loadArchives: core.loadArchives,
    archiveTab: core.archiveTab,
    restoreArchive: core.restoreArchive,
    getChatQueueSnapshot: core.getQueue,
    flushScope: () => Promise.resolve(),
    onChatEvent: noSubscription,
    onChatQueueUpdated: core.onQueueUpdated,
    onTabDescriptionUpdated: noSubscription,
    activeSessions: refuse('Active sessions'),
    cancelDeferredToolsReload: refuse('Deferred tool reloads'),
    cancelQueuedMessage: core.cancelQueued,
    changeModel: refuse('Changing the model'),
    editQueuedMessage: core.editQueued,
    forceQueuedMessage: core.forceQueued,
    forkCodexThread: refuse('Codex thread forks'),
    forkOpenWorktreeTabs: refuse('Forking open tabs'),
    generateHandoffSummary: refuse('Handoff summaries'),
    markAllArchivesRead: refuse('Archive read state'),
    markArchiveRead: refuse('Archive read state'),
    preparePlanFileSystemInstruction: refuse('Plan files'),
    readArchive: refuse('Reading archived chats'),
    resetToPoint: refuse('Reset to point'),
    resumeStoppedTurn: refuse('Resuming a stopped turn'),
    setQueuedHookChatInterfaceMode: refuse('Hook chats'),
    setQueuedMessageEditLock: core.setQueuedEditLock,
    toggleCodexFastMode: core.toggleCodexFastMode,
    togglePlanMode: refuse('Plan mode'),
    toggleThinkingLevel: core.toggleThinkingLevel,
    updatePlugins: refuse('Plugin selections'),
  };
  const approvals: ChatBackendApprovalsApi = {
    pendingRequests: core.approvals.pendingRequests,
    onRequest: core.approvals.onRequest,
    onCancelled: core.approvals.onCancelled,
    onAutoResolved: noSubscription,
    respond: core.approvals.respond,
    respondSecretInput: refuse('Secret input approvals'),
    dismiss: core.approvals.dismiss,
    getResolvedDefault: refuse('Approvals'),
    setMode: refuse('Approval mode'),
  };
  const secretRequests: ChatBackendSecretRequestApi = {
    submit: ({ chatId, requestId, values }) =>
      core.answerSecretRequest({
        chatId,
        requestId,
        action: 'provide',
        values,
      }),
    decline: ({ chatId, requestId }) =>
      core.answerSecretRequest({ chatId, requestId, action: 'decline' }),
  };
  return { chat, approvals, secretRequests };
}

const relayInvoker = (): CoreCoworkInvoker | null =>
  typeof window !== 'undefined' && window.canopyCore
    ? createRelayCoreCoworkInvoker(window.canopyCore)
    : null;

export interface WebCoreAgentTasksPublisher {
  publish(
    scope: { readonly projectId: string; readonly worktreeId: string },
    chatId: string,
    processes: readonly BackgroundProcess[],
  ): void;
}

let agentTasksPublisher: WebCoreAgentTasksPublisher | null = null;

export function setWebCoreAgentTasksPublisher(
  publisher: WebCoreAgentTasksPublisher | null,
): void {
  agentTasksPublisher = publisher;
}

let taskDeletionHandler:
  | ((scope: {
      readonly projectId: string;
      readonly worktreeId: string;
    }) => void)
  | null = null;

let unsentWorkCheck:
  | ((
      scope: { readonly projectId: string; readonly worktreeId: string },
      chatId: string,
    ) => boolean)
  | null = null;

export function setWebCoreUnsentWorkCheck(check: typeof unsentWorkCheck): void {
  unsentWorkCheck = check;
}

export function webCoreTaskRestored(scope: {
  readonly projectId: string;
  readonly worktreeId: string;
}): void {
  core?.taskRestored(scope);
}

export function setWebCoreTaskDeletionHandler(
  handler: typeof taskDeletionHandler,
): void {
  taskDeletionHandler = handler;
}

let backend: ChatBackend | null = null;
let core: WebCoreChatBackendCore | null = null;
let followingStoreRuntimes = false;

function followStoreRuntimes(): void {
  if (followingStoreRuntimes) return;
  const api = tryChatStoreApi();
  if (api === undefined) return;
  followingStoreRuntimes = true;
  api.subscribe((state, previous) => {
    if (state.runtimeByChatId !== previous.runtimeByChatId)
      core?.storeRuntimesChanged();
  });
}

function sandboxStatesServed(): boolean {
  return webCoreAdvertises(
    'core.chat.events',
    CORE_CHAT_EVENTS_SANDBOX_REVISION,
  );
}

let followingSandboxStates = false;

function followSandboxStates(): void {
  if (followingSandboxStates) return;
  followingSandboxStates = true;
  let served = sandboxStatesServed();
  subscribeWebCoreDescription(() => {
    const now = sandboxStatesServed();
    if (now === served) return;
    served = now;
    if (now) core?.releaseSandboxStates();
    else useCloudSandboxStateStore.getState().clear();
  });
}

export function webCoreChatBackend(): ChatBackend {
  if (backend !== null) return backend;
  followSandboxStates();
  core = createWebCoreChatBackendCore({
    invoker: relayInvoker,
    publishLive: (key, chat) =>
      useWebCoreLiveReplyStore.getState().set(key, chat),
    publishTurnStarting: (key, starting) =>
      useWebCoreStartingTurnStore.getState().set(key, starting),
    publishSandbox: (key, sandbox, revision) =>
      useCloudSandboxStateStore.getState().set(key, sandbox.state, revision),
    sandboxStatesServed,
    storeRunsTurn: (target) => {
      followStoreRuntimes();
      return runtimeRunsTurn(
        tryChatStoreApi()?.getState().runtimeByChatId[target.chatId],
      );
    },
    modelOption: (projectId, model) =>
      webCoreModelOption(
        useWebCoreModelCatalogStore.getState(),
        projectId,
        model,
      ),
    uploadAttachment: (target, file) =>
      window.api.cloudChats.uploadAttachment(target, file),
    onWorkspaceFilesChanged: (scope) => {
      const workspaceId = webCoreLocalId(scope.projectId);
      if (workspaceId !== null)
        cloudWorkspaceFilesChanged(window.canopyCore, workspaceId);
    },
    onTaskDeleted: (scope) => taskDeletionHandler?.(scope),
    holdsUnsentWork: (scope, chatId) =>
      unsentWorkCheck?.(scope, chatId) ?? false,
    publishAgentTasks: (scope, chatId, tasks) => {
      if (agentTasksPublisher === null) {
        // eslint-disable-next-line no-console
        console.debug(
          'Dropped web core agent tasks: no publisher is installed',
          chatId,
        );
        return;
      }
      agentTasksPublisher.publish(
        scope,
        chatId,
        cloudChatBackgroundProcesses(chatId, tasks),
      );
    },
  });
  backend = createWebCoreChatBackend(core);
  followStoreRuntimes();
  return backend;
}

export function readAheadWebCoreScope(scope: {
  readonly projectId: string;
  readonly worktreeId: string;
}): WebCoreReadAhead | null {
  webCoreChatBackend();
  return core?.readAhead(scope) ?? null;
}

export function listWebCoreChatSecrets(
  chatId: string,
): Promise<CloudChatSecret[]> {
  webCoreChatBackend();
  return core?.listChatSecrets(chatId) ?? Promise.resolve([]);
}

export function revokeWebCoreChatSecret(
  chatId: string,
  name: string,
): Promise<boolean> {
  webCoreChatBackend();
  return core?.revokeChatSecret(chatId, name) ?? Promise.resolve(false);
}

export function uploadWebCoreChatAttachment(
  target: { projectId: string; worktreeId: string; chatId: string },
  file: WebCoreAttachmentFile,
): ReturnType<WebCoreChatBackendCore['uploadAttachment']> {
  webCoreChatBackend();
  const backendCore = core;
  if (backendCore === null)
    return Promise.resolve({ ok: false, reason: 'disabled' });
  return backendCore.uploadAttachment(target, file).then((result) => {
    const chatId = backendCore.webCoreChatId(target.chatId);
    if (result.ok && chatId !== null)
      cloudChatAttachmentAdded(window.canopyCore, chatId);
    return result;
  });
}

export function readWebCoreSendReceipt(
  target: { projectId: string; worktreeId: string; chatId: string },
  commandId: string,
): Promise<CloudSendReceiptOutcome> {
  webCoreChatBackend();
  return core?.readSendReceipt(target, commandId) ?? Promise.resolve('unknown');
}

export function supersedeWebCoreSend(
  target: { projectId: string; worktreeId: string; chatId: string },
  commandId: string,
): Promise<CloudSendSupersedeOutcome> {
  webCoreChatBackend();
  return core?.supersedeSend(target, commandId) ?? Promise.resolve('unknown');
}

export function forkWebCoreChat(
  target: { projectId: string; worktreeId: string; chatId: string },
  claimId: string,
): Promise<CloudForkOutcome> {
  webCoreChatBackend();
  return (
    core?.forkChat(target, claimId) ??
    Promise.resolve({ kind: 'refused', reason: 'unavailable' })
  );
}

export function closeWebCoreChatBackend(): void {
  core?.closeAll();
  clearTaskCreations();
  clearCloudTaskDeletions();
  useWebCoreLiveReplyStore.getState().clear();
  useWebCoreStartingTurnStore.getState().clear();
  useCloudSandboxStateStore.getState().clear();
  clearWebCoreModelCatalog();
}

export function followWebCoreLiveChats(chats: readonly LiveChat[]): void {
  webCoreChatBackend();
  core?.setLiveChats(chats);
}

export function webCoreChatId(chatId: string): string | null {
  webCoreChatBackend();
  return core?.webCoreChatId(chatId) ?? null;
}

export function webCoreTabModel(target: {
  readonly projectId: string;
  readonly worktreeId: string;
  readonly chatId: string;
}): CloudTabModel | undefined {
  webCoreChatBackend();
  return core?.webCoreTabModel(target);
}

export function pickWebCoreTabModel(
  target: {
    readonly projectId: string;
    readonly worktreeId: string;
    readonly chatId: string;
  },
  choice: CloudTabModel | null,
): void {
  webCoreChatBackend();
  core?.pickWebCoreTabModel(target, choice);
}

let followingAccountChanges = false;

function followAccountChanges(): void {
  if (followingAccountChanges) return;
  followingAccountChanges = true;
  window.addEventListener(CANOPY_CLOUD_ACCOUNT_CHANGED_EVENT, (event) => {
    if (readCanopyCloudAccountChangeReason(event) !== 'refresh-failed')
      void reloadLockedWebCoreModelCatalogs(relayInvoker);
  });
}

const providerKeyModelsServed = (): boolean =>
  webCoreAdvertises(
    'core.catalog.snapshot.get',
    CORE_CATALOG_SNAPSHOT_GET_PROVIDER_KEY_REVISION,
  );

let followingProviderKeyModels = false;

function followProviderKeyModels(): void {
  if (followingProviderKeyModels) return;
  followingProviderKeyModels = true;
  let served = providerKeyModelsServed();
  subscribeWebCoreDescription(() => {
    const now = providerKeyModelsServed();
    if (now === served) return;
    served = now;
    void reloadAllWebCoreModelCatalogs(relayInvoker);
  });
}

export function loadWebCoreModels(projectId: string): Promise<void> {
  followAccountChanges();
  followProviderKeyModels();
  return loadWebCoreModelCatalog(projectId, relayInvoker);
}

export function reloadWebCoreModels(projectId: string): Promise<void> {
  return reloadWebCoreModelCatalog(projectId, relayInvoker);
}

export function reloadAllWebCoreModels(): Promise<void> {
  return reloadAllWebCoreModelCatalogs(relayInvoker);
}

export function retryWebCoreModels(projectId: string): Promise<void> {
  return retryWebCoreModelCatalog(projectId, relayInvoker);
}
