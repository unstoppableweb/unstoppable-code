import type {
  ApprovalRequestEvent,
  ChatGetStateRequest,
  ChatCommandResult,
  ChatInterestDeclaration,
  ChatSendMessageRequest,
  ChatSendMessageResult,
  RemoteControlState,
} from '@canopy/desktop-shared/types';
import { requestChatInterestRedeclare } from '@/lib/chat-interest/redeclare';
import {
  notePairedUnreadReconnect,
  takePairedUnreadAwaitingAccount,
} from '../paired-unread-holds';
import {
  getPairedComputersApi,
  isOneWindowEnabled,
  subscribeOneWindowEnabled,
} from '@/stores/oneWindowStore';
import {
  pairedComputerAddress,
  useRemoteControlStore,
} from '@/stores/remoteControlStore';
import type {
  ChatBackend,
  ChatBackendCancelRequest,
  ChatBackendCancelResult,
} from '../backend';
import { chatScopeKey } from '../revisioned-sync';
import { clearFailedStaleChatCatchUpForScope } from '../stale-catch-up-reset';
import {
  advancePairedAccountGeneration,
  advancePairedDeviceReadFence,
  retirePairedActions,
  advancePairedReadFence,
  type PairedFenceToken,
  isPairedAccountUnconfirmed,
  pairedReadsSettled,
  setPairedAccountUnconfirmed,
  subscribePairedAccountConfirmed,
  trackPairedRead,
  waitForPairedAccountSettled,
} from './account-generation';
import { CANOPY_CLOUD_ACCOUNT_CHANGED_EVENT } from '@canopy/desktop-shared/constants/canopy-cloud';
import {
  readCanopyCloudAccountChangeReason,
  subscribeMainProcessAccountChanges,
} from '@/lib/canopyCloudAccountChange';
import {
  canopyCloudAccountIdentity,
  isConclusiveAccountRead,
} from '@canopy/desktop-shared/lib/canopy-cloud-account-read';
import { tryChatStoreApi } from '../store-ref';
import {
  clearPairedComputers,
  registerPairedTeardown,
} from '@/lib/paired-teardown';
import {
  bumpPairedComputerConnectionEpoch,
  clearPairedComputerConnectionState,
  publishPairedComputerConnectionState,
  usePairedComputerConnectionStore,
} from './connection-store';
import {
  clearPairedComputerModelCatalog,
  forgetPairedTaskCatalogs,
} from './model-catalog';
import {
  createPairedComputerChatBackendCore,
  type PairedApprovalResponse,
  type PairedQuestionAnswer,
  type PairedQueueActionRequest,
  type PairedChatCreate,
  type PairedChatModelChange,
  type PairedChatModelSelectionMode,
  type PairedChatModeChange,
  type PairedPlanApproval,
  type PairedChatPluginSelectionsChange,
  type PairedComputerChatBackendCore,
  type PairedReadStateOutcome,
  type PairedReadStateRequest,
  type PairedMarkUnreadRequest,
  type PairedReadStateResult,
} from './paired-computer-chat-backend';
import { setPairedTerminalTransport } from '@/client/paired-terminal-client';
import {
  deliverLiveBackgroundTaskPush,
  setPairedLiveTaskSource,
  useLiveBackgroundTaskStore,
} from '@/stores/liveBackgroundTaskStore';
import {
  deliverPairedPlansPush,
  deliverPairedSummaryPush,
  rereadPairedActivity,
  setPairedActivitySources,
} from './activity-seam';
import {
  setPairedWorkflowAgentTranscriptSource,
  setPairedWorkflowRunSource,
} from './workflow-run-seam';
import { setPairedToolOutputSource } from './tool-output-seam';
import { setPairedBackgroundOutputSource } from './background-output-seam';
import { setPairedImageSource } from './image-seam';
import { setPairedDelegationPageReads } from './delegation-page-seam';
import {
  deliverPairedPrStatusPush,
  setPairedPullRequestRefresher,
} from './pull-request-seam';
import type { ChatResolvePlanExitResult } from '@canopy/app-core';
import type {
  RemoteControlChatTabPluginSelections,
  RemoteControlPluginCatalog,
} from '@canopy/protocol/remote-control/shell';

let core: PairedComputerChatBackendCore | null = null;
let lifecycleSubscribed = false;
let failedScopePrunerSubscribed = false;

function isRemoteControlRunning(state: RemoteControlState): boolean {
  return (
    state.available &&
    state.signedIn &&
    state.relayStatus !== 'stopped' &&
    state.relayStatus !== 'unavailable'
  );
}

function clearDeviceApprovalDefaultsCache(deviceId?: string): void {
  const api = tryChatStoreApi();
  if (!api) return;
  api.setState((state) => {
    let changed = false;
    const next = { ...state.approvalDefaultsCache };
    for (const key of Object.keys(state.approvalDefaultsCache)) {
      const slash = key.indexOf('/');
      const projectId = slash >= 0 ? key.slice(0, slash) : key;
      const parsed = pairedComputerAddress(projectId);
      if (parsed === null) continue;
      if (deviceId === undefined || parsed.deviceId === deviceId) {
        delete next[key];
        changed = true;
      }
    }
    return changed ? { approvalDefaultsCache: next } : state;
  });
}

function reconcileDevicePendingApprovals(
  deviceId: string,
  incoming: readonly ApprovalRequestEvent[],
): void {
  const api = tryChatStoreApi();
  if (!api) return;
  const incomingById = new Map(
    incoming.map((event) => [event.requestId, event] as const),
  );
  api.setState((state) => {
    const next = { ...state.pendingApprovals };
    let changed = false;
    for (const [requestId, existing] of Object.entries(
      state.pendingApprovals,
    )) {
      const parsed = pairedComputerAddress(existing.projectId);
      if (parsed === null || parsed.deviceId !== deviceId) continue;
      if (!incomingById.has(requestId)) {
        delete next[requestId];
        changed = true;
      }
    }
    for (const [requestId, event] of incomingById) {
      if (next[requestId] !== event) {
        next[requestId] = event;
        changed = true;
      }
    }
    return changed ? { pendingApprovals: next } : state;
  });
}

export function recoverPairedChatScope(
  projectId: string,
  worktreeId: string,
): void {
  const api = tryChatStoreApi();
  if (!api) return;
  const key = chatScopeKey(projectId, worktreeId);
  api.getState().recoverChatScopeAfterReconnect(projectId, worktreeId);
  api.setState((state) => {
    const wc = state.worktreeChats[key];
    if (!wc) return state;
    let tabsChanged = false;
    const tabs = wc.tabs.map((tab) => {
      if (tab.transcriptLoaded === false || tab.transcriptStale === true) {
        return tab;
      }
      tabsChanged = true;
      return { ...tab, transcriptStale: true as const };
    });
    if (!tabsChanged) return state;
    return {
      worktreeChats: { ...state.worktreeChats, [key]: { ...wc, tabs } },
    };
  });
  clearFailedStaleChatCatchUpForScope(projectId, worktreeId);
}

function handleDeviceReconnectedInStore(
  deviceId: string,
  scopes: readonly ChatGetStateRequest[],
): void {
  clearDeviceApprovalDefaultsCache(deviceId);
  if (!tryChatStoreApi()) return;
  for (const scope of scopes) {
    const parsed = pairedComputerAddress(scope.projectId);
    if (parsed === null || parsed.deviceId !== deviceId) continue;
    recoverPairedChatScope(scope.projectId, scope.worktreeId);
    if (
      usePairedComputerConnectionStore.getState().byDevice[deviceId]?.state
        .status === 'connected'
    ) {
      void useLiveBackgroundTaskStore
        .getState()
        .refreshWorktree(scope.projectId, scope.worktreeId);
      rereadPairedActivity(deviceId, `${scope.projectId}/${scope.worktreeId}`);
    }
  }
  notePairedUnreadReconnect(deviceId);
}

let rehydrateDeferred = false;

function rehydrateTrackedPairedScopes(): void {
  const api = tryChatStoreApi();
  if (isPairedAccountUnconfirmed()) {
    rehydrateDeferred = true;
    return;
  }
  rehydrateDeferred = false;
  if (!api || !core) return;
  const state = api.getState();
  const scopesByDevice = new Map<string, ChatGetStateRequest[]>();
  const allPairedScopes: ChatGetStateRequest[] = [];
  for (const key of Object.keys(state.chatStateSync)) {
    const slash = key.indexOf('/');
    if (slash <= 0) continue;
    const projectId = key.slice(0, slash);
    const worktreeId = key.slice(slash + 1);
    const parsed = pairedComputerAddress(projectId);
    if (parsed === null) continue;
    const scope: ChatGetStateRequest = { projectId, worktreeId };
    allPairedScopes.push(scope);
    const list = scopesByDevice.get(parsed.deviceId) ?? [];
    list.push(scope);
    scopesByDevice.set(parsed.deviceId, list);
  }
  if (allPairedScopes.length === 0) return;
  void core.backend.chat.setStateScopes({
    kind: 'scopes',
    scopes: allPairedScopes,
  });
  requestChatInterestRedeclare();
  for (const [deviceId, scopes] of scopesByDevice) {
    handleDeviceReconnectedInStore(deviceId, scopes);
  }
}

function withoutEntries<T>(
  byId: Record<string, T>,
  drops: (value: T) => boolean,
): Record<string, T> {
  return Object.fromEntries(
    Object.entries(byId).filter(([, value]) => !drops(value)),
  );
}

function withoutChats<T>(
  byChat: Record<string, T>,
  drops: (chatId: string) => boolean,
): Record<string, T> {
  return Object.fromEntries(
    Object.entries(byChat).filter(([chatId]) => !drops(chatId)),
  );
}

registerPairedTeardown('chat store', (drops) => {
  const api = tryChatStoreApi();
  if (!api) return;
  const state = api.getState();
  const keys = new Set([
    ...Object.keys(state.worktreeChats),
    ...Object.keys(state.chatStateSync),
  ]);
  for (const key of keys) {
    const slash = key.indexOf('/');
    if (slash <= 0 || !drops(key)) continue;
    const projectId = key.slice(0, slash);
    const worktreeId = key.slice(slash + 1);
    api.getState().releaseChatScopeRevisioned(projectId, worktreeId);
    api.getState().dropWorktreeQueuedState(projectId, worktreeId);
  }
  api.setState((current) => ({
    tabDrafts: withoutChats(current.tabDrafts, drops),
    tabDraftRestoreFailures: withoutChats(
      current.tabDraftRestoreFailures,
      drops,
    ),
    pendingApprovals: withoutEntries(current.pendingApprovals, (pending) =>
      drops(pending.projectId),
    ),
    pendingQuestions: withoutEntries(current.pendingQuestions, (pending) =>
      drops(pending.projectId),
    ),
    pendingPlanExits: withoutEntries(current.pendingPlanExits, (pending) =>
      drops(pending.projectId),
    ),
    runtimeByChatId: withoutChats(current.runtimeByChatId, drops),
    chatStateNotices: withoutChats(current.chatStateNotices, drops),
    unsavedQueuedEdits: current.unsavedQueuedEdits.filter(
      (edit) => !drops(edit.worktreeKey),
    ),
    unreadWorktreeKeys: new Set(
      Array.from(current.unreadWorktreeKeys).filter((key) => !drops(key)),
    ),
    approvalDefaultsCache: withoutChats(current.approvalDefaultsCache, drops),
  }));
});

function closeOpenPairedChat(
  dropFrom: 'none' | 'every-computer' | { readonly deviceId: string },
): void {
  const api = tryChatStoreApi();
  if (!api) return;
  if (dropFrom !== 'none') {
    if (typeof dropFrom !== 'string') {
      advancePairedDeviceReadFence(dropFrom.deviceId);
      core?.forgetDevice(dropFrom.deviceId);
    }
    if (dropFrom === 'every-computer') {
      advancePairedAccountGeneration();
      core?.closeAll();
    }
  }
  const open = api.getState().pairedChatSelection;
  if (
    open !== null &&
    (typeof dropFrom === 'string' ||
      pairedComputerAddress(open.projectId)?.deviceId === dropFrom.deviceId)
  )
    api.setState({ pairedChatSelection: null });
  if (dropFrom !== 'none')
    clearPairedComputers(
      dropFrom === 'every-computer'
        ? dropFrom
        : { deviceIds: new Set([dropFrom.deviceId]) },
    );
}

let knownAccountIdentity: string | null | undefined;
let accountReads = 0;
let accountReadPending = false;
let recoveryPending = false;

function readAccountIdentity(): Promise<string | null | undefined> {
  return Promise.resolve()
    .then(() => window.api.loadCanopyCloudAccount())
    .then((account) =>
      isConclusiveAccountRead(account)
        ? canopyCloudAccountIdentity(account)
        : undefined,
    )
    .then(
      (identity) => identity,
      () => undefined,
    );
}

function enforceAccountInvariant(): void {
  if (!isPairedAccountUnconfirmed() || accountReadPending) return;
  advancePairedReadFence();
  closeOpenPairedChat('none');
}

function adoptAccountIdentity(after: string | null): void {
  const before = knownAccountIdentity;
  knownAccountIdentity = after;
  if (before !== undefined && after !== before) {
    recoveryPending = false;
    closeOpenPairedChat('every-computer');
  }
  setPairedAccountUnconfirmed(false);
}

async function recoverOpenPairedChat(read: number): Promise<void> {
  if (!recoveryPending) return;
  const api = tryChatStoreApi();
  const open = api?.getState().pairedChatSelection ?? null;
  const key =
    open === null ? null : chatScopeKey(open.projectId, open.worktreeId);
  if (api === undefined || open === null || key === null) {
    recoveryPending = false;
    return;
  }
  await pairedReadsSettled(key);
  if (read !== accountReads) return;
  recoveryPending = false;
  const now = api.getState().pairedChatSelection;
  if (
    isPairedAccountUnconfirmed() ||
    now?.projectId !== open.projectId ||
    now.worktreeId !== open.worktreeId ||
    api.getState().worktreeChats[key] !== undefined
  )
    return;
  trackPairedRead(key, api.getState().loadTabs());
}

function checkAccount(unexplained: boolean): void {
  if (unexplained) {
    advancePairedReadFence();
    recoveryPending = true;
    forgetPairedTaskCatalogs();
  }
  if (unexplained || knownAccountIdentity === undefined)
    setPairedAccountUnconfirmed(true);
  const read = ++accountReads;
  accountReadPending = true;
  enforceAccountInvariant();
  void readAccountIdentity().then((after) => {
    const latest = read === accountReads;
    if (latest) {
      accountReadPending = false;
      if (after !== undefined) adoptAccountIdentity(after);
    }
    enforceAccountInvariant();
    if (latest && after !== undefined) void recoverOpenPairedChat(read);
  });
}

const oneWindowOffHandlers: Array<() => void> = [];

export function onPairedOneWindowOff(handler: () => void): void {
  oneWindowOffHandlers.push(handler);
}

function ensureLifecycleSubscriptions(): void {
  if (lifecycleSubscribed) return;
  lifecycleSubscribed = true;
  subscribePairedAccountConfirmed(() => {
    core?.releaseHeldUpdates();
    for (const scope of takePairedUnreadAwaitingAccount())
      recoverPairedChatScope(scope.projectId, scope.worktreeId);
    if (rehydrateDeferred && isOneWindowEnabled())
      rehydrateTrackedPairedScopes();
  });
  subscribeOneWindowEnabled((enabled, previous) => {
    if (previous && !enabled) {
      retirePairedActions();
      core?.closeAll();
      closeOpenPairedChat('none');
      for (const handler of oneWindowOffHandlers) handler();
      return;
    }
    if (!previous && enabled) {
      rehydrateTrackedPairedScopes();
    }
  });
  useRemoteControlStore.subscribe((next, prev) => {
    const nextRunning = isRemoteControlRunning(next.state);
    const prevRunning = isRemoteControlRunning(prev.state);
    const relayConnected =
      nextRunning &&
      next.state.relayStatus === 'connected' &&
      prev.state.relayStatus !== 'connected';
    if ((nextRunning && !prevRunning) || relayConnected) {
      core?.reacquireRemoteControlOffDevices();
    }
    const nextDevice = next.state.thisDevice?.deviceId;
    const prevDevice = prev.state.thisDevice?.deviceId;
    if (
      (prev.state.signedIn && !next.state.signedIn) ||
      (nextDevice !== undefined &&
        prevDevice !== undefined &&
        nextDevice !== prevDevice)
    ) {
      closeOpenPairedChat('every-computer');
      return;
    }
    for (const host of prev.state.hosts) {
      if (!next.state.hosts.some((each) => each.deviceId === host.deviceId))
        closeOpenPairedChat({ deviceId: host.deviceId });
    }
  });
  if (typeof window !== 'undefined') {
    checkAccount(false);
    window.addEventListener(CANOPY_CLOUD_ACCOUNT_CHANGED_EVENT, (event) => {
      const reason = readCanopyCloudAccountChangeReason(event);
      if (reason === 'identity') {
        closeOpenPairedChat('every-computer');
        knownAccountIdentity = undefined;
        checkAccount(false);
      } else if (reason === 'unknown') {
        checkAccount(true);
      } else if (reason === 'same-account-refresh') {
        checkAccount(false);
      }
    });
    subscribeMainProcessAccountChanges(() => {
      closeOpenPairedChat('none');
      checkAccount(true);
    });
  }
}

function ensureFailedScopePruner(): void {
  if (failedScopePrunerSubscribed) return;
  const api = tryChatStoreApi();
  if (!api) return;
  failedScopePrunerSubscribed = true;
  api.subscribe((state, previous) => {
    if (state.chatStateSync === previous.chatStateSync) return;
    for (const [key, sync] of Object.entries(previous.chatStateSync)) {
      if (sync.phase === 'hydrating' || key in state.chatStateSync) continue;
      const slash = key.indexOf('/');
      if (slash <= 0) continue;
      const projectId = key.slice(0, slash);
      if (pairedComputerAddress(projectId) === null) continue;
      core?.forgetFailedOpenScope({
        projectId,
        worktreeId: key.slice(slash + 1),
      });
    }
  });
}

function getCore(): PairedComputerChatBackendCore {
  ensureFailedScopePruner();
  if (core !== null) return core;
  ensureLifecycleSubscriptions();
  core = createPairedComputerChatBackendCore({
    getApi: getPairedComputersApi,
    onConnectionState: publishPairedComputerConnectionState,
    onDeviceReconnectEpoch: bumpPairedComputerConnectionEpoch,
    onConnectionCleared: (deviceId) => {
      clearPairedComputerConnectionState(deviceId);
      clearDeviceApprovalDefaultsCache(deviceId);
    },
    onModelCatalogCleared: clearPairedComputerModelCatalog,
    onDeviceReconnected: handleDeviceReconnectedInStore,
    onPendingApprovalsSnapshot: reconcileDevicePendingApprovals,
    getRevisionedRuntime: ({ chatId }) =>
      tryChatStoreApi()?.getState().runtimeByChatId[chatId],
    isAccountUnconfirmed: isPairedAccountUnconfirmed,
    waitForAccountSettled: () =>
      waitForPairedAccountSettled(PAIRED_ACCOUNT_SETTLE_TIMEOUT_MS),
    isScopeLoading: (scope) =>
      tryChatStoreApi()?.getState().chatStateSync[
        chatScopeKey(scope.projectId, scope.worktreeId)
      ]?.phase === 'hydrating',
  });
  const created = core;
  setPairedLiveTaskSource((scope) => created.readLiveBackgroundTasks(scope));
  created.onLiveTasksPush(deliverLiveBackgroundTaskPush);
  setPairedActivitySources({
    summary: (scope) => created.readWorktreeSummary(scope),
    plans: (scope) => created.readTrackedPlans(scope),
    refreshSummary: (scope) => created.refreshWorktreeSummary(scope),
  });
  setPairedWorkflowRunSource((chat, runId) =>
    created.readChatWorkflowRun(chat, runId),
  );
  setPairedWorkflowAgentTranscriptSource((chat, runId, agentId) =>
    created.readChatWorkflowAgentTranscript(chat, runId, agentId),
  );
  setPairedBackgroundOutputSource((chat, taskId) =>
    created.readTaskOutput(chat, taskId),
  );
  setPairedDelegationPageReads(created.delegationPageReads);
  setPairedImageSource((chat, messageId, blockOrdinal) =>
    created.readImageBlock(chat, messageId, blockOrdinal),
  );
  setPairedToolOutputSource({
    read: (chat, request) => created.readToolOutput(chat, request),
    cancel: (chat, requestId) => created.cancelToolOutput(chat, requestId),
    readVisual: (chat, request) => created.readVisual(chat, request),
  });
  created.onSummaryPush(deliverPairedSummaryPush);
  setPairedPullRequestRefresher((scope, refresh) =>
    created.refreshPullRequest(scope, refresh),
  );
  created.onPrStatusPush(deliverPairedPrStatusPush);
  created.onPlansPush(deliverPairedPlansPush);
  setPairedTerminalTransport(created.invokeTerminal);
  return core;
}

const PAIRED_ACCOUNT_SETTLE_TIMEOUT_MS = 10_000;

export {
  PairedAccountCheckTimeoutError,
  PairedQuestionAnswerRefusedError,
  PairedSendStoppedError,
} from './paired-computer-chat-backend';

export function dispatchPairedSend(
  fence: PairedFenceToken,
  req: ChatSendMessageRequest,
): Promise<ChatSendMessageResult> {
  return getCore().dispatch.sendMessage(fence, req);
}

export function dispatchPairedReadState(
  fence: PairedFenceToken,
  req: PairedReadStateRequest,
): Promise<PairedReadStateOutcome> {
  return getCore().dispatch.acknowledgeReadState(fence, req);
}

export function dispatchPairedMarkUnread(
  fence: PairedFenceToken,
  req: PairedMarkUnreadRequest,
): Promise<PairedReadStateResult> {
  return getCore().dispatch.markUnread(fence, req);
}

export function dispatchPairedApprovalResponse(
  fence: PairedFenceToken,
  req: PairedApprovalResponse,
): Promise<boolean> {
  return getCore().dispatch.respondApproval(fence, req);
}

export function dispatchPairedQuestionAnswer(
  fence: PairedFenceToken,
  req: PairedQuestionAnswer,
): Promise<void> {
  return getCore().dispatch.answerQuestion(fence, req);
}

export function dispatchPairedQueueAction(
  fence: PairedFenceToken,
  req: PairedQueueActionRequest,
): Promise<void> {
  return getCore().dispatch.queueAction(fence, req);
}

export function dispatchPairedStop(
  fence: PairedFenceToken,
  req: ChatBackendCancelRequest,
): Promise<ChatBackendCancelResult> {
  return getCore().dispatch.cancel(fence, req);
}

export function changePairedComputerChatModel(
  fence: PairedFenceToken,
  req: PairedChatModelChange,
): Promise<boolean> {
  return getCore().dispatch.changeModel(fence, req);
}

export function setPairedComputerChatModelSelectionMode(
  fence: PairedFenceToken,
  req: PairedChatModelSelectionMode,
): Promise<ChatCommandResult> {
  return getCore().dispatch.setModelSelectionMode(fence, req);
}

export function setPairedComputerChatMode(
  fence: PairedFenceToken,
  req: PairedChatModeChange,
): Promise<ChatCommandResult> {
  return getCore().dispatch.setMode(fence, req);
}

export function setPairedComputerChatPluginSelections(
  fence: PairedFenceToken,
  req: PairedChatPluginSelectionsChange,
): Promise<ChatCommandResult> {
  return getCore().dispatch.setPluginSelections(fence, req);
}

export function resolvePairedComputerPlanExit(
  fence: PairedFenceToken,
  req: PairedPlanApproval,
): Promise<ChatResolvePlanExitResult> {
  return getCore().dispatch.resolvePlanExit(fence, req);
}

export function readPairedComputerChatPluginSelections(target: {
  readonly projectId: string;
  readonly worktreeId: string;
  readonly chatId: string;
}): Promise<RemoteControlChatTabPluginSelections> {
  return getCore().readPluginSelections(target);
}

export function readPairedComputerPluginCatalog(
  projectId: string,
): Promise<RemoteControlPluginCatalog> {
  return getCore().readPluginCatalog(projectId);
}

export function createPairedComputerChat(
  fence: PairedFenceToken,
  req: PairedChatCreate,
): Promise<ChatCommandResult> {
  return getCore().dispatch.createChat(fence, req);
}

export function waitForPairedAccountConfirmation(): Promise<boolean> {
  return waitForPairedAccountSettled(PAIRED_ACCOUNT_SETTLE_TIMEOUT_MS);
}

export function pairedComputerChatBackend(): ChatBackend {
  return getCore().backend;
}

export function isPairedSessionEnded(deviceId: string): boolean {
  return core?.isDeviceEnded(deviceId) === true;
}

export function reopenPairedSession(projectId: string): void {
  const deviceId = pairedComputerAddress(projectId)?.deviceId;
  if (deviceId !== undefined) core?.reopenEndedDevice(deviceId);
}

export function declarePairedComputerChatInterest(
  declaration: ChatInterestDeclaration,
): Promise<void> {
  if (getPairedComputersApi() === null) {
    core?.closeAll();
    return Promise.resolve();
  }
  if (
    core === null &&
    declaration.focused.length === 0 &&
    declaration.warm.length === 0
  ) {
    return Promise.resolve();
  }
  return getCore().setInterest(declaration);
}

export function closePairedComputerChats(): void {
  core?.closeAll();
}
