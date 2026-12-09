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

/**
 * Reads a paired scope again past any read already out, as a reconnect
 * does. Its loaded chats are marked stale once the read is under way, so a
 * body-less snapshot starts paged catch-up instead of skipping their
 * commits, and catch-up, which waits while the scope refreshes, can't run
 * first and clear the mark (CAN-8698).
 */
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
  // Clear prior failed catch-up entries for already-stale tabs so focused
  // chats retry transcript catch-up once the scope refresh settles.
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
    // Its live tasks, summary and plans too, for a push dropped while held, while it's
    // connected (CAN-7777).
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
  // A Mark as unread the dropped session lost waits for this resync.
  notePairedUnreadReconnect(deviceId);
}

/** A rehydrate skipped while the account was unconfirmed, owed on confirmation. */
let rehydrateDeferred = false;

function rehydrateTrackedPairedScopes(): void {
  const api = tryChatStoreApi();
  // Nothing paired is read while the signed-in account is unconfirmed; the
  // confirmation runs it instead.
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

// The chat store's share of a paired computer's content: its scopes, sends
// and pending requests, drafts, and per-chat notices, by computer rather than
// by the scopes loaded now (an approval or question can arrive for a
// declared scope before its first snapshot is in).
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
    // Kept edits too, loaded scope or not (CAN-8586).
    unsavedQueuedEdits: current.unsavedQueuedEdits.filter(
      (edit) => !drops(edit.worktreeKey),
    ),
    unreadWorktreeKeys: new Set(
      Array.from(current.unreadWorktreeKeys).filter((key) => !drops(key)),
    ),
    // An approval mode read under the earlier account never applies to a
    // send under the next one.
    approvalDefaultsCache: withoutChats(current.approvalDefaultsCache, drops),
  }));
});

/**
 * Closes the paired task open in this window (CAN-8042) and drops what this
 * window holds of `dropFrom`'s computers: every paired computer's after a
 * sign-out or another account's sign-in, an unpaired computer's after
 * unpairing. None of it is the person's to read any more, so every store
 * registered in the paired teardown forgets it, and nothing (Back included)
 * can show it again.
 */
function closeOpenPairedChat(
  dropFrom: 'none' | 'every-computer' | { readonly deviceId: string },
): void {
  const api = tryChatStoreApi();
  if (!api) return;
  if (dropFrom !== 'none') {
    // An unpaired computer's reads already on their way install nothing,
    // their failures included.
    if (typeof dropFrom !== 'string') {
      advancePairedDeviceReadFence(dropFrom.deviceId);
      core?.forgetDevice(dropFrom.deviceId);
    }
    if (dropFrom === 'every-computer') {
      // History, links and reads from the old account open and install
      // nothing (this advances the read fence too).
      advancePairedAccountGeneration();
      core?.closeAll();
    }
  }
  // The view closes first, so nothing re-creates what the stores drop below.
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

/**
 * Who this window last read as signed in: an identity key, `null` when
 * signed out, `undefined` until a conclusive read.
 */
let knownAccountIdentity: string | null | undefined;
let accountReads = 0;
/** The latest account read hasn't answered yet. */
let accountReadPending = false;
/**
 * An unexplained notice fenced reads: the open paired chat is read again
 * once the same account is confirmed, by whichever check confirms it.
 */
let recoveryPending = false;

/**
 * Who is signed in now, or `undefined` when the read proves nothing: an
 * inconclusive or failed read, which the callers treat as a change.
 */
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

/**
 * The one rule for an account nobody has confirmed (CAN-8042), run after
 * every account-state transition: while the account is unconfirmed and no
 * read is left to confirm it, reads that started meanwhile install nothing
 * and the paired view is closed. Paired opens stay refused until a later
 * read confirms the account. Drafts stay; only a confirmed switch drops
 * them.
 */
function enforceAccountInvariant(): void {
  if (!isPairedAccountUnconfirmed() || accountReadPending) return;
  advancePairedReadFence();
  closeOpenPairedChat('none');
}

/** Records a conclusive read: another account drops everything first. */
function adoptAccountIdentity(after: string | null): void {
  const before = knownAccountIdentity;
  knownAccountIdentity = after;
  if (before !== undefined && after !== before) {
    recoveryPending = false;
    closeOpenPairedChat('every-computer');
  }
  setPairedAccountUnconfirmed(false);
}

/**
 * After the same account is confirmed, the open chat's first read may have
 * been fenced: once that chat's loads that started before the answer settle,
 * it is read again, if it is still open and the account still confirmed. A
 * later check that supersedes `read` carries the recovery instead.
 */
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
  // Only this chat's loads: another task's slow read doesn't hold it up.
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

/**
 * Reads who is signed in after an account notice (CAN-8042) and compares
 * it with the last account this window confirmed. Every conclusive read
 * compares, whatever the notice said; with no account confirmed yet (at
 * startup, or right after a confirmed switch dropped everything), the
 * read is simply adopted.
 *
 * - Another account, or a sign-out: this window's paired chats and their
 *   drafts are dropped before anything paired opens again.
 * - The same account: nothing is dropped, and an open paired chat whose
 *   read was fenced is read again.
 * - No conclusive answer: `enforceAccountInvariant` decides, from state
 *   alone, whatever notice started the read.
 *
 * A notice that doesn't say why (`unexplained`) may come from a switch
 * or, far more often, from the same account. It leaves the account
 * unconfirmed: no paired task opens and no paired read installs until a
 * conclusive read, including one that starts while the account is read.
 */
function checkAccount(unexplained: boolean): void {
  if (unexplained) {
    advancePairedReadFence();
    recoveryPending = true;
    // Its task catalogs are read again once the account is confirmed.
    forgetPairedTaskCatalogs();
  }
  // With no account confirmed yet (at startup, or after a confirmed switch
  // dropped everything) there is nothing to compare a later read with, so
  // paired chats wait for this one.
  if (unexplained || knownAccountIdentity === undefined)
    setPairedAccountUnconfirmed(true);
  const read = ++accountReads;
  accountReadPending = true;
  enforceAccountInvariant();
  void readAccountIdentity().then((after) => {
    // A superseded read changes nothing: the newer one answers instead.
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

/** Runs `handler` each time One Window turns off (CAN-8586). */
export function onPairedOneWindowOff(handler: () => void): void {
  oneWindowOffHandlers.push(handler);
}

function ensureLifecycleSubscriptions(): void {
  if (lifecycleSubscribed) return;
  lifecycleSubscribed = true;
  // The same account confirmed: pushes held meanwhile replay in order.
  subscribePairedAccountConfirmed(() => {
    core?.releaseHeldUpdates();
    // A Mark as unread whose read waited out the account check (CAN-8662).
    for (const scope of takePairedUnreadAwaitingAccount())
      recoverPairedChatScope(scope.projectId, scope.worktreeId);
    // One Window came back on while the account was being checked.
    if (rehydrateDeferred && isOneWindowEnabled())
      rehydrateTrackedPairedScopes();
  });
  subscribeOneWindowEnabled((enabled, previous) => {
    if (previous && !enabled) {
      // A send pressed before this, still waiting, never goes out later.
      retirePairedActions();
      core?.closeAll();
      // Nothing serves its chat any more: the window shows no task.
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
    // Unpairing a computer closes its open task and drops its chats here.
    for (const host of prev.state.hosts) {
      if (!next.state.hosts.some((each) => each.deviceId === host.deviceId))
        closeOpenPairedChat({ deviceId: host.deviceId });
    }
  });
  // Another account can sign in with this computer's sign-in and device
  // unchanged; the cloud account notice says so.
  if (typeof window !== 'undefined') {
    checkAccount(false);
    window.addEventListener(CANOPY_CLOUD_ACCOUNT_CHANGED_EVENT, (event) => {
      const reason = readCanopyCloudAccountChangeReason(event);
      if (reason === 'identity') {
        // A confirmed switch drops everything now; the next conclusive read
        // becomes the account this window compares against.
        closeOpenPairedChat('every-computer');
        knownAccountIdentity = undefined;
        checkAccount(false);
      } else if (reason === 'unknown') {
        checkAccount(true);
      } else if (reason === 'same-account-refresh') {
        checkAccount(false);
      }
    });
    // An App Advisor key save or the shared browser sign-in changes the
    // account in main without a renderer notice (CAN-8160). Main pushes
    // only a new sign-in session, which may be another account, so the open
    // paired view closes before the read rather than after it; drafts and
    // cached chats stay for the same account. The push doesn't say whose
    // account it is, so it reads as unexplained.
    subscribeMainProcessAccountChanges(() => {
      closeOpenPairedChat('none');
      checkAccount(true);
    });
  }
}

/**
 * A paired scope whose first load failed is retried on reconnect until its
 * view closes: closing drops its sync status from the store, in any phase, and
 * the backend then forgets it (CAN-7949). The one exception is the failed
 * first load itself, which drops a hydrating status just before the store
 * marks the scope refresh_error.
 */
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
  // A paired task's live background tasks come from its own computer
  // (CAN-7777); pushes join this computer's mirror.
  const created = core;
  setPairedLiveTaskSource((scope) => created.readLiveBackgroundTasks(scope));
  created.onLiveTasksPush(deliverLiveBackgroundTaskPush);
  // Its summary and plans too, read-only (CAN-7777).
  setPairedActivitySources({
    summary: (scope) => created.readWorktreeSummary(scope),
    plans: (scope) => created.readTrackedPlans(scope),
    refreshSummary: (scope) => created.refreshWorktreeSummary(scope),
  });
  // A paired chat's workflow runs, read there by ids (CAN-8572).
  setPairedWorkflowRunSource((chat, runId) =>
    created.readChatWorkflowRun(chat, runId),
  );
  // And its agents' transcripts (CAN-9219).
  setPairedWorkflowAgentTranscriptSource((chat, runId, agentId) =>
    created.readChatWorkflowAgentTranscript(chat, runId, agentId),
  );
  // Its background tasks' output, read there by ids (CAN-8752).
  setPairedBackgroundOutputSource((chat, taskId) =>
    created.readTaskOutput(chat, taskId),
  );
  // Its delegated agents' child transcripts (CAN-9185).
  setPairedDelegationPageReads(created.delegationPageReads);
  // A paired tool result's full output, read there by ids (CAN-9186).
  // A paired chat's saved image, read there by ids (CAN-9186).
  setPairedImageSource((chat, messageId, blockOrdinal) =>
    created.readImageBlock(chat, messageId, blockOrdinal),
  );
  setPairedToolOutputSource({
    read: (chat, request) => created.readToolOutput(chat, request),
    cancel: (chat, requestId) => created.cancelToolOutput(chat, requestId),
    readVisual: (chat, request) => created.readVisual(chat, request),
  });
  created.onSummaryPush(deliverPairedSummaryPush);
  // Its pull request, looked up there with that computer's credentials,
  // read-only (CAN-7778).
  setPairedPullRequestRefresher((scope, refresh) =>
    created.refreshPullRequest(scope, refresh),
  );
  created.onPrStatusPush(deliverPairedPrStatusPush);
  created.onPlansPush(deliverPairedPlansPush);
  // And its terminals (CAN-7779).
  setPairedTerminalTransport(created.invokeTerminal);
  return core;
}

/**
 * How long a paired send waits for an unconfirmed account to settle before
 * it is dropped (CAN-8042). An account read normally answers at once; a
 * failed one leaves the account unconfirmed until a later notice.
 */
const PAIRED_ACCOUNT_SETTLE_TIMEOUT_MS = 10_000;

export {
  PairedAccountCheckTimeoutError,
  PairedQuestionAnswerRefusedError,
  PairedSendStoppedError,
} from './paired-computer-chat-backend';

/**
 * Sends to a paired computer's chat (CAN-8042). `fence` is the token minted
 * when the person pressed Send; without one nothing reaches the computer.
 */
export function dispatchPairedSend(
  fence: PairedFenceToken,
  req: ChatSendMessageRequest,
): Promise<ChatSendMessageResult> {
  return getCore().dispatch.sendMessage(fence, req);
}

/**
 * Acknowledges a paired chat's read or attention marker (CAN-7866), under
 * the fence of the view that saw it.
 */
export function dispatchPairedReadState(
  fence: PairedFenceToken,
  req: PairedReadStateRequest,
): Promise<PairedReadStateOutcome> {
  return getCore().dispatch.acknowledgeReadState(fence, req);
}

/** Marks a paired chat unread there, under the fence of the click (CAN-8515). */
export function dispatchPairedMarkUnread(
  fence: PairedFenceToken,
  req: PairedMarkUnreadRequest,
): Promise<PairedReadStateResult> {
  return getCore().dispatch.markUnread(fence, req);
}

/**
 * Answers a paired computer's tool approval (CAN-8566), under the fence of
 * the person's press. Resolves whether that computer settled it.
 */
export function dispatchPairedApprovalResponse(
  fence: PairedFenceToken,
  req: PairedApprovalResponse,
): Promise<boolean> {
  return getCore().dispatch.respondApproval(fence, req);
}

/**
 * Answers a paired computer's question (CAN-8566), under the fence of the
 * person's press. Rejects with that computer's reason when it refuses.
 */
export function dispatchPairedQuestionAnswer(
  fence: PairedFenceToken,
  req: PairedQuestionAnswer,
): Promise<void> {
  return getCore().dispatch.answerQuestion(fence, req);
}

/**
 * Cancels, steers or moves a paired computer's queued row (CAN-8532), under
 * the fence of the person's press. Rejects with that computer's reason when
 * it refuses.
 */
export function dispatchPairedQueueAction(
  fence: PairedFenceToken,
  req: PairedQueueActionRequest,
): Promise<void> {
  return getCore().dispatch.queueAction(fence, req);
}

/** Stops a paired computer's turn, under the fence of the Stop press. */
export function dispatchPairedStop(
  fence: PairedFenceToken,
  req: ChatBackendCancelRequest,
): Promise<ChatBackendCancelResult> {
  return getCore().dispatch.cancel(fence, req);
}

/**
 * Changes a paired computer's chat model (CAN-8345), under the fence of the
 * person's pick. Resolves whether the paired computer took it.
 */
export function changePairedComputerChatModel(
  fence: PairedFenceToken,
  req: PairedChatModelChange,
): Promise<boolean> {
  return getCore().dispatch.changeModel(fence, req);
}

/** Turns a paired computer's chat Auto on or off (CAN-8345). */
export function setPairedComputerChatModelSelectionMode(
  fence: PairedFenceToken,
  req: PairedChatModelSelectionMode,
): Promise<ChatCommandResult> {
  return getCore().dispatch.setModelSelectionMode(fence, req);
}

/**
 * Sets one thinking level or speed on a paired computer's chat (CAN-8142),
 * under the fence of the person's pick.
 */
export function setPairedComputerChatMode(
  fence: PairedFenceToken,
  req: PairedChatModeChange,
): Promise<ChatCommandResult> {
  return getCore().dispatch.setMode(fence, req);
}

/**
 * Saves a paired computer's chat plugin selections from that computer's
 * catalog (CAN-8379), under the fence of the person's Save.
 */
export function setPairedComputerChatPluginSelections(
  fence: PairedFenceToken,
  req: PairedChatPluginSelectionsChange,
): Promise<ChatCommandResult> {
  return getCore().dispatch.setPluginSelections(fence, req);
}

/**
 * Approves a paired chat's waiting plan on that computer (CAN-8569), every
 * step under the fence of the person's click.
 */
export function resolvePairedComputerPlanExit(
  fence: PairedFenceToken,
  req: PairedPlanApproval,
): Promise<ChatResolvePlanExitResult> {
  return getCore().dispatch.resolvePlanExit(fence, req);
}

/**
 * A paired chat's plugin selections as that computer saved them (CAN-8379),
 * for the plugin picker's draft only.
 */
export function readPairedComputerChatPluginSelections(target: {
  readonly projectId: string;
  readonly worktreeId: string;
  readonly chatId: string;
}): Promise<RemoteControlChatTabPluginSelections> {
  return getCore().readPluginSelections(target);
}

/** A paired computer's plugin catalog for one of its projects (CAN-8379). */
export function readPairedComputerPluginCatalog(
  projectId: string,
): Promise<RemoteControlPluginCatalog> {
  return getCore().readPluginCatalog(projectId);
}

/**
 * Starts a new chat on a paired computer (CAN-8567), under the fence of the
 * person's New chat.
 */
export function createPairedComputerChat(
  fence: PairedFenceToken,
  req: PairedChatCreate,
): Promise<ChatCommandResult> {
  return getCore().dispatch.createChat(fence, req);
}

/**
 * Waits, while this window is confirming the signed-in account, until the
 * check settles (CAN-8345); `false` if it doesn't within the bound.
 */
export function waitForPairedAccountConfirmation(): Promise<boolean> {
  return waitForPairedAccountSettled(PAIRED_ACCOUNT_SETTLE_TIMEOUT_MS);
}

/** The singleton paired-computer chat backend for the main renderer window. */
export function pairedComputerChatBackend(): ChatBackend {
  return getCore().backend;
}

/** Whether that computer's host ended this window's session (CAN-8711). */
export function isPairedSessionEnded(deviceId: string): boolean {
  return core?.isDeviceEnded(deviceId) === true;
}

/** Only the person's open or Retry calls this, never a background read. */
export function reopenPairedSession(projectId: string): void {
  const deviceId = pairedComputerAddress(projectId)?.deviceId;
  if (deviceId !== undefined) core?.reopenEndedDevice(deviceId);
}

/** Declares focused/warm chat interest for paired computers (one-window mode). */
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

/** Releases every paired-computer chat hold and clears cached state. */
export function closePairedComputerChats(): void {
  core?.closeAll();
}
