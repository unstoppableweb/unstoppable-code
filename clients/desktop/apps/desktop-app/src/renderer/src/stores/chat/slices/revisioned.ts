import { resolveSendIdentity } from '@/stores/workspaceContextStore';
import { ownsLocalSend } from '../local-send-owner';
import { resolveIpcOperationFailure } from '@/lib/ipc-operation-failure';
import { reportClientAppError } from '@canopy/desktop-instrumentation/client';
import { activeChatSelection } from '../active-chat-selection';
import {
  isPairedAccountUnconfirmed,
  pairedDeviceReadFence,
  pairedReadFence,
  subscribePairedAccountConfirmed,
  trackPairedRead,
} from '../paired-computer/account-generation';
import type { ChatTab } from '../types';
import {
  getWorktreeEntry,
  isCurrentWorktreeEntry,
} from '../attention-landing-intent';
import type { StateCreator } from 'zustand';
import type { Descendant } from 'slate';
import { readStoredTabDraft, removeChatDraft } from '@/lib/chatDraftStorage';
import { movePromptStash } from '@/lib/promptStashStorage';
import type {
  ChatCommand,
  ChatGetStateRequest,
  ChatStateChangedEvent,
  ChatStateScopesDeclaration,
  ChatStateSnapshot,
  PersistedChatTab,
  ChatCommandResult,
} from '@canopy/desktop-shared/types';
import {
  getProviderForModel,
  PIPELINE_EDITOR_PROJECT_ID,
} from '@canopy/desktop-shared/types';
import { MAX_DECLARED_CHAT_STATE_SCOPES } from '@canopy/desktop-shared/lib/chat-state-cadence';
import { chatStoreApi } from '../store-ref';
import { usesDesktopChatService } from '../surface';
import { isBotProjectId } from '@canopy/protocol/chat-targets';
import { splitWorktreeKey } from '../utils';
import { requestTabDiscovery } from '../discovery';
import { requestDiscoveryForCommittedPluginChanges } from '../committed-plugin-discovery';
import {
  recordStaleChatCatchUpChanges,
  invalidateStaleChatCatchUpScope,
} from '../stale-catch-up';
import {
  RevisionedChatSync,
  chatScopeKey,
  type ChatScopeSyncStatus,
} from '../revisioned-sync';
import {
  OptimisticCommandTracker,
  classifyChatCommandResult,
  createChatCommandEnvelope,
  type ChatCommandDisposition,
} from '../revisioned-commands';
import {
  chatStateNoticeShowsInChat,
  pruneClosedChatNotice,
  withCommandFailedNotice,
} from '../chat-state-notices';
import { canonicalTurnStateFor } from '../turn-confirmation';
import {
  CHAT_PLAN_APPROVE_FAILED_TITLE,
  CHAT_PLAN_START_FAILED_TITLE,
  CHAT_READ_STATE_FAILED_TITLE,
  chatCloseRecovery,
  chatCommandFailureMessage,
  CHAT_STATE_UNCONFIRMED_NOTICE,
  CHAT_STATE_CONFLICT_NOTICE,
} from '../revisioned-copy';
import { isUnknownWriteError } from '@canopy/app-state/core-cowork';
import { CORE_CHAT_EVENT_UNREAD_TAB_FIELDS_KEY } from '@canopy/protocol/canopy-core';
import {
  applyCanonicalChanges,
  preserveUnreadSnapshotTabFields,
  applyRuntimeStatusesToTabs,
  preserveRendererOnlyTabFields,
  type CanonicalScopeProjection,
} from '../canonical-changes';
import { desktopFileSessionController } from '@/lib/file-viewer/desktop-file-session-controller';
import { fromPersistedTabs, relabelFileTabs } from '../persisted-tabs';
import { withNewerStagedTime, withStagedTime } from '../staged-send-time';
import {
  attachHostQueueSummariesFromQueueSnapshots,
  attachHostQueueMirror,
  hostQueueViewsToQueuedMessages,
  preserveHostQueueSummaries,
} from '../queue-mirror';
import { hydratePendingQuestionsFromFile } from '../pending-questions';
import {
  hydratedKeys,
  pendingEagerChatCreation,
  revisionedSetupPendingKeys,
  speculativeHydrationKeys,
  emptyBadgeReads,
  pruneUnreadWorktreeKey,
  recordWorktreeChatTouch,
  scheduleIdleChatUnload,
} from '../hydration';
import {
  resolveBillingSeed,
  resolveDefaultChatInterfaceMode,
  resolveDeferredToolsAllowedDefault,
  resolveTabDefaults,
} from '../defaults';
import { getDefaultPlugins } from '../tab-utils';
import {
  beginTranscriptPerformanceStage,
  markTranscriptPerformanceCommitStart,
  recordTranscriptPerformanceCorrelation,
  recordTranscriptPerformanceCounter,
} from '@/lib/transcript-performance';
import { requestChatInterestRedeclare } from '@/lib/chat-interest/redeclare';
import { sanitizePluginSelectionsWithCachedSupport } from '../plugin-provider-support';
import type { PendingQuestion } from '../types';
import { dropNewChatCloses, isNewChatClosing } from '../closing-new-chats';
import type { ChatRevisionedSlice, ChatState, ChatStateNotice } from '../state';
import {
  forgetListedCreations,
  inFlightTabCreation,
  noteOwnSave,
  owedTabCreationState,
  pendingTabCreation,
} from '../pending-tab-creation';
import { recoverUntrackedPlanProposals } from '../plan-proposal-recovery';
import { trackChatCommand } from '../in-flight-chat-commands';
import {
  isTaskBeingCreated,
  taskCreationSettled,
} from '../web-core/task-creations';
import {
  isCloudChatDeleted,
  isCloudTaskDeleted,
  keptDeletedChatTabs,
} from '../web-core/task-deletions';
import { isWindowLocalCommand } from '../web-core/translate';
import {
  isPairedComputerId,
  parseAuthorityQualifiedId,
} from '@canopy/protocol/authority-qualified-id';
import { isWebCoreScope } from '@/lib/chat-authority';
import {
  confirmFirstChatMode,
  restoredFirstChatPick,
} from '../approval-defaults';
import { pendingApprovalModeTransitions } from './approvals';
import { useIngestionLagStore } from '@/stores/ingestionLagStore';
import { useCodexSpeedStore } from '@/stores/codexSpeedStore';
import { chatHasLiveDelegates } from '../../delegationActivityStore';
import { chatProviderBlocksClose } from '../../liveBackgroundTaskStore';
import { isWorktreeGone } from '../../projectsStore';
import { chatBackendFor, chatBackends, localChatBackend } from '../backend';

type RevisionedAvailability = 'unknown' | 'available' | 'unavailable';

let availability: RevisionedAvailability = 'unknown';
let controller: RevisionedChatSync | null = null;
const commandTracker = new OptimisticCommandTracker();
const pendingUnreadByScope = new Map<string, Map<string, boolean>>();
interface OptimisticActiveTabSelection {
  token: number;
  tabId: string;
  rollbackTabId: string;
  confirmedRevision?: number;
}
const optimisticActiveTabByScope = new Map<
  string,
  OptimisticActiveTabSelection
>();
const canonicalActiveTabByScope = new Map<string, string>();
let optimisticActiveTabToken = 0;
const workflowRestoreSelections = new Map<string, Map<string, number>>();
interface OptimisticClosedTab {
  token: number;
  confirmedRevision?: number;
}
const optimisticClosedTabsByScope = new Map<
  string,
  Map<string, OptimisticClosedTab>
>();
const optimisticTabCloseObservers = new Map<
  number,
  Array<(accepted: boolean) => void>
>();
const workflowCloseRestores = new Map<
  number,
  { scopeKey: string; revisions: Map<string, number | null> }
>();
let optimisticTabCloseToken = 0;
const initialHydrations = new Map<
  string,
  Promise<'installed' | 'unavailable' | 'failed'>
>();
export function chatHasCloseBlockingWork(
  projectId: string,
  worktreeId: string,
  chatId: string,
): boolean {
  return (
    chatHasLiveDelegates(projectId, worktreeId, chatId) ||
    chatProviderBlocksClose(projectId, worktreeId, chatId)
  );
}

export function isCanonicalActiveTab(key: string, tabId: string): boolean {
  return canonicalActiveTabByScope.get(key) === tabId;
}

export function beginOptimisticActiveTabSelection(
  projectId: string,
  worktreeId: string,
  tabId: string,
): number {
  const token = ++optimisticActiveTabToken;
  const key = chatScopeKey(projectId, worktreeId);
  const chatState = chatStoreApi().getState().worktreeChats[key];
  const canonicalActiveTabId = canonicalActiveTabByScope.get(key);
  optimisticActiveTabByScope.set(key, {
    token,
    tabId,
    rollbackTabId:
      (canonicalActiveTabId &&
      chatState?.tabs.some((tab) => tab.id === canonicalActiveTabId)
        ? canonicalActiveTabId
        : chatState?.activeTabId) ?? '',
  });
  return token;
}

export function trackWorkflowRestoreSelection(
  projectId: string,
  worktreeId: string,
  chatId: string,
): (committed: boolean) => void {
  const key = chatScopeKey(projectId, worktreeId);
  const token = ++optimisticActiveTabToken;
  const restores =
    workflowRestoreSelections.get(key) ?? new Map<string, number>();
  restores.set(chatId, token);
  workflowRestoreSelections.set(key, restores);
  return (committed): void => {
    if (workflowRestoreSelections.get(key)?.get(chatId) !== token) return;
    const retired = retireWorkflowRestoreSelection(key, chatId);
    if (committed && retired !== undefined) {
      finishOptimisticActiveTabSelection(key, retired);
    }
  };
}

function retireWorkflowRestoreSelection(
  key: string,
  chatId: string,
): number | undefined {
  const restores = workflowRestoreSelections.get(key);
  const token = restores?.get(chatId);
  restores?.delete(chatId);
  if (restores?.size === 0) workflowRestoreSelections.delete(key);
  const selection = optimisticActiveTabByScope.get(key);
  return token !== undefined && selection && selection.token < token
    ? selection.token
    : undefined;
}

export function confirmOptimisticActiveTabSelection(
  projectId: string,
  worktreeId: string,
  token: number,
  revision: number,
): void {
  const key = chatScopeKey(projectId, worktreeId);
  const selection = optimisticActiveTabByScope.get(key);
  if (!selection || selection.token !== token) return;
  selection.confirmedRevision = revision;
  const appliedRevision =
    chatStoreApi().getState().chatStateSync[key]?.revision;
  if (appliedRevision != null && appliedRevision >= revision) {
    settleConfirmedActiveTabSelection(projectId, key, token);
  }
}

function settleConfirmedActiveTabSelection(
  projectId: string,
  key: string,
  token: number,
): void {
  if (projectId === PIPELINE_EDITOR_PROJECT_ID) {
    finishOptimisticActiveTabSelection(key, token);
  } else {
    optimisticActiveTabByScope.delete(key);
  }
}

export function rollbackOptimisticActiveTabSelection(
  projectId: string,
  worktreeId: string,
  token: number,
): void {
  const key = chatScopeKey(projectId, worktreeId);
  finishOptimisticActiveTabSelection(key, token, true);
}

function finishOptimisticActiveTabSelection(
  key: string,
  token: number,
  useRollbackTab = false,
): void {
  const selection = optimisticActiveTabByScope.get(key);
  if (!selection || selection.token !== token) return;
  optimisticActiveTabByScope.delete(key);
  chatStoreApi().setState((state) => {
    const chatState = state.worktreeChats[key];
    const canonicalActiveTabId = canonicalActiveTabByScope.get(key);
    const nextTabId =
      canonicalActiveTabId &&
      chatState?.tabs.some((tab) => tab.id === canonicalActiveTabId)
        ? canonicalActiveTabId
        : useRollbackTab
          ? selection.rollbackTabId
          : undefined;
    if (
      !chatState ||
      !nextTabId ||
      chatState.activeTabId !== selection.tabId ||
      chatState.activeTabId === nextTabId ||
      !chatState.tabs.some((tab) => tab.id === nextTabId)
    ) {
      return {};
    }
    return {
      worktreeChats: {
        ...state.worktreeChats,
        [key]: { ...chatState, activeTabId: nextTabId },
      },
    };
  });
}

export function beginOptimisticTabClose(
  projectId: string,
  worktreeId: string,
  tabIds: readonly string[],
): number {
  const token = ++optimisticTabCloseToken;
  const key = chatScopeKey(projectId, worktreeId);
  const tabs =
    optimisticClosedTabsByScope.get(key) ??
    new Map<string, OptimisticClosedTab>();
  for (const tabId of tabIds) tabs.set(tabId, { token });
  optimisticClosedTabsByScope.set(key, tabs);
  if (projectId === PIPELINE_EDITOR_PROJECT_ID) {
    const revisions = new Map<string, number | null>();
    for (const tabId of tabIds) revisions.set(tabId, null);
    workflowCloseRestores.set(token, { scopeKey: key, revisions });
  }
  return token;
}

function recordWorkflowTabRestores(
  scopeKey: string,
  revision: number,
  tabIds: readonly string[],
): void {
  if (tabIds.length === 0) return;
  for (const close of workflowCloseRestores.values()) {
    if (close.scopeKey !== scopeKey) continue;
    for (const tabId of tabIds) {
      if (close.revisions.has(tabId)) close.revisions.set(tabId, revision);
    }
  }
}

export function workflowRestoreRevisionDuringClose(
  token: number,
  tabId: string,
): number | null | undefined {
  return workflowCloseRestores.get(token)?.revisions.get(tabId);
}

export function observeOptimisticTabClose(
  worktreeKey: string,
  tabId: string,
): Promise<boolean> | undefined {
  const close = optimisticClosedTabsByScope.get(worktreeKey)?.get(tabId);
  if (!close || close.confirmedRevision !== undefined) return undefined;
  return new Promise((resolve) => {
    const observers = optimisticTabCloseObservers.get(close.token) ?? [];
    observers.push(resolve);
    optimisticTabCloseObservers.set(close.token, observers);
  });
}

export function settleOptimisticTabClose(
  token: number,
  accepted: boolean,
): void {
  const observers = optimisticTabCloseObservers.get(token) ?? [];
  optimisticTabCloseObservers.delete(token);
  workflowCloseRestores.delete(token);
  for (const settle of observers) settle(accepted);
}

export function confirmOptimisticTabClose(
  projectId: string,
  worktreeId: string,
  token: number,
  revision: number,
): void {
  const key = chatScopeKey(projectId, worktreeId);
  const tabs = optimisticClosedTabsByScope.get(key);
  if (!tabs) return;
  const appliedRevision =
    chatStoreApi().getState().chatStateSync[key]?.revision;
  for (const [tabId, close] of Array.from(tabs.entries())) {
    if (close.token !== token) continue;
    if (
      appliedRevision !== null &&
      appliedRevision !== undefined &&
      appliedRevision >= revision
    ) {
      tabs.delete(tabId);
    } else {
      close.confirmedRevision = revision;
    }
  }
  if (tabs.size === 0) optimisticClosedTabsByScope.delete(key);
}

export function rollbackOptimisticTabClose(
  projectId: string,
  worktreeId: string,
  token: number,
): void {
  const key = chatScopeKey(projectId, worktreeId);
  const tabs = optimisticClosedTabsByScope.get(key);
  if (!tabs) return;
  let removed = false;
  for (const [tabId, close] of Array.from(tabs.entries())) {
    if (close.token === token) {
      tabs.delete(tabId);
      removed = true;
    }
  }
  if (tabs.size === 0) optimisticClosedTabsByScope.delete(key);
  if (removed) getController().forceRefresh(projectId, worktreeId);
}

function retireCloseRequests(
  closingTabs: ChatState['closingChatTabs'],
  key: string,
  removedIds: readonly string[],
): ChatState['closingChatTabs'] {
  const pending = closingTabs[key];
  if (!pending || !removedIds.some((id) => pending.has(id))) return closingTabs;
  const remaining = new Map(pending);
  for (const id of removedIds) remaining.delete(id);
  const next = { ...closingTabs };
  if (remaining.size > 0) next[key] = remaining;
  else delete next[key];
  return next;
}

function withoutApprovalNoticeOnTurn(
  notices: ChatState['chatStateNotices'],
  key: string,
  runtimes: ChatState['runtimeByChatId'],
): ChatState['chatStateNotices'] {
  const notice = notices[key];
  if (
    notice?.chatId === undefined ||
    (notice.title !== CHAT_PLAN_APPROVE_FAILED_TITLE &&
      notice.title !== CHAT_PLAN_START_FAILED_TITLE) ||
    canonicalTurnStateFor(runtimes[notice.chatId]) !== 'active'
  )
    return notices;
  const rest = { ...notices };
  delete rest[key];
  return rest;
}
function enqueuePendingUnread(
  projectId: string,
  worktreeId: string,
  chatId: string,
  manual: boolean,
): void {
  const key = chatScopeKey(projectId, worktreeId);
  const pending = pendingUnreadByScope.get(key) ?? new Map<string, boolean>();
  pending.set(chatId, manual);
  pendingUnreadByScope.set(key, pending);
}

export function dropPendingUnread(
  projectId: string,
  worktreeId: string,
  chatId: string,
): void {
  pendingUnreadByScope.get(chatScopeKey(projectId, worktreeId))?.delete(chatId);
}

function flushPendingUnread(projectId: string, worktreeId: string): void {
  const key = chatScopeKey(projectId, worktreeId);
  const pending = pendingUnreadByScope.get(key);
  if (!pending || pending.size === 0) return;
  pendingUnreadByScope.delete(key);
  pending.forEach((manual: boolean, chatId: string) => {
    void persistUnreadWhenScopeLive(
      projectId,
      worktreeId,
      chatId,
      manual ? { manual: true } : undefined,
    );
  });
}

export async function persistUnreadWhenScopeLive(
  projectId: string,
  worktreeId: string,
  chatId: string,
  options?: { manual?: true },
): Promise<void> {
  const key = chatScopeKey(projectId, worktreeId);
  const api = chatStoreApi();
  const manual = options?.manual === true;
  const phase = api.getState().chatStateSync[key]?.phase;
  if (phase === 'refreshing' || phase === 'refresh_error') {
    enqueuePendingUnread(projectId, worktreeId, chatId, manual);
    return;
  }
  const disposition = await api.getState().dispatchChatCommand(
    { projectId, worktreeId },
    manual
      ? { type: 'chat.mark_unread', chatId, manual: true }
      : { type: 'chat.mark_unread', chatId },
    manual
      ? {
          failureNotice: {
            title: CHAT_READ_STATE_FAILED_TITLE,
            scope: 'worktree',
          },
        }
      : undefined,
  );
  const latestPhase = api.getState().chatStateSync[key]?.phase;
  if (
    disposition === 'transport_failed' &&
    (latestPhase === 'refreshing' || latestPhase === 'refresh_error')
  ) {
    enqueuePendingUnread(projectId, worktreeId, chatId, manual);
  } else if (manual && disposition === 'rejected') {
    refreshChatScopeRevisioned(projectId, worktreeId);
  }
}

export function revisionedChatStateSupported(): boolean {
  return (
    availability !== 'unavailable' &&
    typeof localChatBackend().chat.getState === 'function'
  );
}

function isRevisionedUnavailableError(error: unknown): boolean {
  return (
    error instanceof Error && error.message.includes('No handler registered')
  );
}

function isUnavailableCommandError(error: unknown): error is Error {
  return (
    error instanceof Error &&
    'code' in error &&
    error.code === 'capability_unavailable'
  );
}

const UNAVAILABLE_NOTICE_MS = 8_000;

function showUnavailableNotice(key: string, message: string): void {
  const notice: ChatStateNotice = { kind: 'unavailable', message };
  chatStoreApi().setState((state) => ({
    chatStateNotices: { ...state.chatStateNotices, [key]: notice },
  }));
  setTimeout(() => {
    chatStoreApi().setState((state) => {
      if (state.chatStateNotices[key] !== notice) return state;
      const { [key]: cleared, ...rest } = state.chatStateNotices;
      return cleared === undefined ? state : { chatStateNotices: rest };
    });
  }, UNAVAILABLE_NOTICE_MS);
}

export function awaitingFirstDesktopChatList(
  key: string,
  status: ChatScopeSyncStatus | undefined,
): boolean {
  return (
    status?.revision == null &&
    (status !== undefined || initialHydrations.has(key)) &&
    revisionedChatStateSupported() &&
    usesDesktopChatService(splitWorktreeKey(key).projectId)
  );
}

const refreshesAtRecovery = new Set<string>();

interface RecoveredOrder {
  readonly shown: string[];
  readonly savedAt: Map<string, number>;
  unsure?: true;
}

const recoveredOrders = new Map<string, RecoveredOrder>();
const recoveryRuns = new Map<string, symbol>();

function forgetRecoveredOrder(key: string): void {
  recoveryRuns.delete(key);
  recoveredOrders.delete(key);
}

function noteUnsavedChats({
  projectId,
  worktreeId,
}: ChatGetStateRequest): RecoveredOrder | undefined {
  if (!usesDesktopChatService(projectId) || isBotProjectId(projectId))
    return undefined;
  const key = chatScopeKey(projectId, worktreeId);
  const tabs = chatStoreApi().getState().worktreeChats[key]?.tabs ?? [];
  const unsaved = tabs.flatMap(({ id, pendingInitialCreation }) =>
    pendingInitialCreation &&
    owedTabCreationState(projectId, worktreeId, id) !== undefined
      ? [id]
      : [],
  );
  const known = recoveredOrders.get(key);
  if (unsaved.length === 0) return known;
  const order = known ?? { shown: [], savedAt: new Map<string, number>() };
  for (const id of unsaved) if (!order.shown.includes(id)) order.shown.push(id);
  recoveredOrders.set(key, order);
  return order;
}

function noteRecoveredSave(
  scope: ChatGetStateRequest,
  tabId: string,
  { outcome, revision }: ChatCommandResult,
): void {
  if (outcome !== 'applied' && outcome !== 'already_applied') return;
  const order = noteUnsavedChats(scope);
  if (!order?.shown.includes(tabId)) return;
  order.savedAt.set(tabId, revision);
  if (outcome === 'already_applied') order.unsure = true;
  void restoreRecoveredOrder(scope);
}

async function restoreRecoveredOrder(
  scope: ChatGetStateRequest,
): Promise<void> {
  const { projectId, worktreeId } = scope;
  const key = chatScopeKey(projectId, worktreeId);
  if (recoveryRuns.has(key)) return;
  const order = noteUnsavedChats(scope);
  if (!order) return;
  const selected = chatStoreApi().getState().worktreeChats[key]?.activeTabId;
  const selectionToken = optimisticActiveTabToken;
  const run = Symbol(key);
  recoveryRuns.set(key, run);
  await Promise.resolve();
  for (;;) {
    const attempts = order.shown.flatMap(
      (id) => inFlightTabCreation(projectId, worktreeId, id) ?? [],
    );
    await Promise.allSettled(attempts);
    if (recoveryRuns.get(key) !== run) return;
    if (attempts.length === 0) break;
  }
  const current = (): boolean => recoveryRuns.get(key) === run;
  const sent = await sendWhenAllSaved(scope, order, current);
  if (current()) {
    recoveryRuns.delete(key);
    if (sent) recoveredOrders.delete(key);
  }
  if (!sent) return;
  const latest = chatStoreApi().getState();
  if (
    selected !== undefined &&
    order.shown.length > 1 &&
    order.shown.includes(selected) &&
    latest.worktreeChats[key]?.tabs.some(({ id }) => id === selected) &&
    selectionToken === optimisticActiveTabToken
  )
    latest.switchTab(selected, scope);
}

async function sendWhenAllSaved(
  scope: ChatGetStateRequest,
  order: RecoveredOrder,
  current: () => boolean,
): Promise<boolean> {
  const { projectId, worktreeId } = scope;
  const key = chatScopeKey(projectId, worktreeId);
  const state = chatStoreApi().getState();
  const sync = state.chatStateSync[key];
  const live = state.worktreeChats[key]?.tabs;
  if (sync?.phase !== 'live' || sync.revision === null || !live) return false;
  const ids = new Set<string>();
  for (const { id, pendingInitialCreation } of live) {
    if (
      ids.has(id) ||
      pendingInitialCreation ||
      owedTabCreationState(projectId, worktreeId, id) !== undefined ||
      inFlightTabCreation(projectId, worktreeId, id)
    )
      return false;
    ids.add(id);
  }
  return sendRecoveredOrder(scope, order, current);
}

const RECOVERED_ORDER_ATTEMPTS = 3;

async function sendRecoveredOrder(
  scope: ChatGetStateRequest,
  { shown, savedAt, unsure: retried }: RecoveredOrder,
  current: () => boolean,
): Promise<boolean> {
  const { projectId, worktreeId } = scope;
  const key = chatScopeKey(projectId, worktreeId);
  const revisionOf = (id: string): number => savedAt.get(id) ?? 0;
  const open = chatStoreApi().getState().worktreeChats[key]?.tabs ?? [];
  const wanted = shown.filter((id) => open.some((tab) => tab.id === id));
  const unsure = retried || wanted.some((id) => !savedAt.has(id));
  const saved = wanted.slice().sort((a, b) => revisionOf(a) - revisionOf(b));
  if (
    wanted.length < 2 ||
    (!unsure && saved.every((id, index) => id === wanted[index]))
  )
    return true;
  let minimumRevision = Math.max(...wanted.map(revisionOf));
  for (let attempt = 0; attempt < RECOVERED_ORDER_ATTEMPTS; attempt += 1) {
    if (
      !(await waitForChatScopeLive(projectId, worktreeId, {
        minimumRevision,
      })) ||
      !current()
    )
      return false;
    const state = chatStoreApi().getState();
    const live = state.worktreeChats[key]?.tabs ?? [];
    const revision = state.chatStateSync[key]?.revision;
    if (revision == null) return false;
    const recovered = live.flatMap(({ id }) =>
      wanted.includes(id) ? [id] : [],
    );
    const shows = (order: readonly string[]): boolean =>
      recovered.length === order.length &&
      recovered.every((id, index) => id === order[index]);
    if (!unsure && !shows(saved) && !shows(wanted)) return true;
    let next = 0;
    const tabIds = live.map(({ id }) =>
      wanted.includes(id) ? wanted[next++] : id,
    );
    const disposition = await state.dispatchChatCommand(
      scope,
      { type: 'chat.reorder_tabs', tabIds },
      { expectedRevision: revision, recoveryOrder: true },
    );
    if (disposition !== 'conflict') return disposition !== 'transport_failed';
    minimumRevision = revision + 1;
  }
  return true;
}

function retryOwedWrites(projectId: string, worktreeId: string): void {
  const key = chatScopeKey(projectId, worktreeId);
  const scope = chatStoreApi().getState().worktreeChats[key];
  for (const tab of scope?.tabs ?? []) {
    if (
      tab.pendingInitialCreation &&
      owedTabCreationState(projectId, worktreeId, tab.id) === 'owed'
    )
      void pendingTabCreation(projectId, worktreeId, tab.id);
  }
  void restoreRecoveredOrder({ projectId, worktreeId });
}

const LIST_RETRY_DELAYS_MS = [1_000, 2_000, 4_000, 8_000, 16_000];
const listRetries = new Map<string, ReturnType<typeof setTimeout>>();

function retryListUntilRead(key: string, attempt = 0): void {
  clearTimeout(listRetries.get(key));
  listRetries.delete(key);
  const delay = LIST_RETRY_DELAYS_MS[attempt];
  if (delay === undefined) return;
  listRetries.set(
    key,
    setTimeout(() => {
      listRetries.delete(key);
      const state = chatStoreApi().getState();
      const phase = state.chatStateSync[key]?.phase;
      if (phase === 'refresh_error') {
        const { projectId, worktreeId } = splitWorktreeKey(key);
        state.retryChatStateRefresh(projectId, worktreeId);
      } else if (phase !== 'refreshing' && !initialHydrations.has(key)) return;
      retryListUntilRead(key, attempt + 1);
    }, delay),
  );
}

function recoverDesktopChatLists(): void {
  const state = chatStoreApi().getState();
  const keys = new Set(Object.keys(state.chatStateSync));
  initialHydrations.forEach((_, key) => keys.add(key));
  for (const key of Array.from(keys)) {
    const { projectId, worktreeId } = splitWorktreeKey(key);
    if (!usesDesktopChatService(projectId)) continue;
    const status = state.chatStateSync[key];
    if (status?.phase !== 'live') retryListUntilRead(key);
    const firstRead = initialHydrations.get(key);
    if (firstRead && status?.revision == null) {
      void firstRead.then((result) => {
        const current = chatStoreApi().getState();
        if (
          result === 'failed' &&
          current.chatStateSync[key]?.phase === 'refresh_error'
        )
          current.retryChatStateRefresh(projectId, worktreeId);
      });
    } else if (status?.phase === 'refresh_error') {
      state.retryChatStateRefresh(projectId, worktreeId);
    } else if (status?.phase === 'refreshing') {
      refreshesAtRecovery.add(key);
    } else if (status?.phase === 'live') {
      retryOwedWrites(projectId, worktreeId);
    }
  }
}

function getController(): RevisionedChatSync {
  if (controller) return controller;
  controller = new RevisionedChatSync(
    {
      getState: (request): Promise<ChatStateSnapshot> => {
        const { chat } = chatBackendFor(request);
        if (typeof chat.getState !== 'function') {
          return Promise.reject(
            Object.assign(new Error('Revisioned chat state is unavailable.'), {
              code: 'unavailable',
            }),
          );
        }
        return chat.getState(request);
      },
    },
    {
      installSnapshot: (snapshot, context): void => {
        installSnapshotIntoStore(snapshot, context.reason);
      },
      applyCommittedEvent: (event): void => {
        applyCommittedEventToStore(event);
      },
      onStatusChanged: (projectId, worktreeId, status): void => {
        publishScopeStatus(projectId, worktreeId, status);
      },
      onTrackedScopesChanged: (scopes): void => {
        declareChatStateScopes(scopes);
      },
      canInstall: (projectId): boolean =>
        !(isPairedComputerId(projectId) && isPairedAccountUnconfirmed()),
    },
  );
  const created = controller;
  if (
    typeof window !== 'undefined' &&
    typeof window.api?.onWorktreesFileChanged === 'function'
  ) {
    window.api.onWorktreesFileChanged((event) => {
      if ('scope' in event && event.scope === 'all') recoverDesktopChatLists();
    });
  }
  subscribePairedAccountConfirmed(() => {
    created.resumeHeld();
  });
  declareChatStateScopes([]);
  return controller;
}

function declareChatStateScopes(scopes: ChatGetStateRequest[]): void {
  requestChatInterestRedeclare();
  for (const backend of chatBackends()) {
    const { chat } = backend;
    if (typeof chat.setStateScopes !== 'function') continue;
    const owned = scopes.filter((scope) => chatBackendFor(scope) === backend);
    const declaration: ChatStateScopesDeclaration =
      owned.length > MAX_DECLARED_CHAT_STATE_SCOPES
        ? { kind: 'all' }
        : { kind: 'scopes', scopes: owned };
    void Promise.resolve(chat.setStateScopes(declaration)).catch(
      (): void => {},
    );
  }
}

function bumpedDelegationHints(
  state: ChatState,
  key: string,
): ChatState['delegationStreamHints'] {
  return {
    ...state.delegationStreamHints,
    [key]: {
      epoch: (state.delegationStreamHints[key]?.epoch ?? 0) + 1,
      runs: {},
    },
  };
}

function publishScopeStatus(
  projectId: string,
  worktreeId: string,
  status: ChatScopeSyncStatus | null,
): void {
  const key = chatScopeKey(projectId, worktreeId);
  const wasLive =
    chatStoreApi().getState().chatStateSync[key]?.phase === 'live';
  if (status === null) forgetRecoveredOrder(key);
  else if (status.phase !== 'live') recoveryRuns.delete(key);
  chatStoreApi().setState((state) => {
    const next = { ...state.chatStateSync };
    if (status === null) delete next[key];
    else next[key] = status;
    const invalidates =
      status === null ||
      (status.phase === 'refreshing' &&
        state.chatStateSync[key]?.phase !== 'refreshing');
    return {
      chatStateSync: next,
      ...(invalidates
        ? { delegationStreamHints: bumpedDelegationHints(state, key) }
        : {}),
    };
  });
  forgetListedCreations(
    key,
    status === null ? Infinity : (status.revision ?? -1),
  );
  if (status === null) dropNewChatCloses(key);
  if (status?.phase !== 'refreshing' && refreshesAtRecovery.delete(key)) {
    if (status?.phase === 'refresh_error')
      chatStoreApi().getState().retryChatStateRefresh(projectId, worktreeId);
    else if (status?.phase === 'live') retryOwedWrites(projectId, worktreeId);
  }
  if (status?.phase === 'live') {
    if (!wasLive) void restoreRecoveredOrder({ projectId, worktreeId });
    const selection = optimisticActiveTabByScope.get(key);
    if (
      selection?.confirmedRevision !== undefined &&
      status.revision !== null &&
      status.revision >= selection.confirmedRevision
    ) {
      settleConfirmedActiveTabSelection(projectId, key, selection.token);
    }
    const closingTabs = optimisticClosedTabsByScope.get(key);
    if (closingTabs && status.revision !== null) {
      for (const [tabId, close] of Array.from(closingTabs.entries())) {
        if (
          close.confirmedRevision !== undefined &&
          status.revision >= close.confirmedRevision
        ) {
          closingTabs.delete(tabId);
        }
      }
      if (closingTabs.size === 0) optimisticClosedTabsByScope.delete(key);
    }
    flushPendingUnread(projectId, worktreeId);
    const api = chatStoreApi();
    const tabCount = api.getState().worktreeChats[key]?.tabs.length;
    if (tabCount && emptyBadgeReads.has(key)) emptyBadgeReads.set(key, true);
    if (
      !isPairedComputerId(projectId) &&
      tabCount === 0 &&
      (!speculativeHydrationKeys.has(key) || emptyBadgeReads.get(key) === true)
    ) {
      void api.getState().ensureWorktreeHasChatTab({ projectId, worktreeId });
    }
  }
}

function scopePendingQuestions(
  pendingQuestions: Record<string, PendingQuestion>,
  projectId: string,
  worktreeId: string,
): string[] {
  return Object.entries(pendingQuestions)
    .filter(
      ([, pending]) =>
        pending.projectId === projectId && pending.worktreeId === worktreeId,
    )
    .map(([requestId]) => requestId);
}

function savesCodexRouteSettings(command: ChatCommand): boolean {
  return (
    command.type === 'chat.patch_tab_settings' &&
    ('aiCreditsRouting' in command.patch ||
      'subscriptionBillingOverride' in command.patch ||
      'executionHarness' in command.patch ||
      'model' in command.patch)
  );
}

function commandChatIds(command: ChatCommand): string[] {
  if (command.type === 'chat.create_tab') return [];
  if (command.type === 'chat.close_tabs') {
    return command.targets.map((target) => target.tabId);
  }
  if (command.type === 'chat.reorder_tabs') return command.tabIds;
  if (command.type === 'chat.fork_tab') {
    return [command.sourceTabId, command.targetTabId];
  }
  if (command.type === 'chat.import_session') return [command.targetChatId];
  if (command.type === 'chat.restore_archive') {
    return command.targetTabId ? [command.targetTabId] : [];
  }
  if ('tabId' in command && typeof command.tabId === 'string') {
    return [command.tabId];
  }
  if ('chatId' in command && typeof command.chatId === 'string') {
    return [command.chatId];
  }
  return [];
}

function deletedTarget(
  scope: { projectId: string; worktreeId: string },
  command: ChatCommand,
): boolean {
  if (isWindowLocalCommand(command.type)) return false;
  return (
    isCloudTaskDeleted(scope) ||
    commandChatIds(command).some((chatId) => isCloudChatDeleted(scope, chatId))
  );
}

function reconcilePlanExitRequests(
  current: ChatState,
  projectId: string,
  worktreeId: string,
  tabs: readonly ChatTab[],
): ChatState['pendingPlanExits'] {
  let next = current.pendingPlanExits;
  for (const entry of Object.values(current.pendingPlanExits)) {
    if (entry.projectId !== projectId || entry.worktreeId !== worktreeId)
      continue;
    const tab = tabs.find((candidate) => candidate.id === entry.chatId);
    if (
      tab?.pendingPlanExit &&
      tab.pendingPlanExitRequestId === entry.requestId
    )
      continue;
    if (next === current.pendingPlanExits) next = { ...next };
    delete next[entry.requestId];
  }
  return next;
}

function rowsBehindBodylessSnapshot(
  previous: ChatTab | undefined,
  incoming: ChatTab,
): boolean {
  if (
    previous === undefined ||
    previous.transcriptLoaded === false ||
    incoming.transcriptLoaded !== false
  )
    return false;
  const rows =
    previous.transcriptWindow?.transcriptRevision ??
    previous.transcript?.transcriptRevision;
  const snapshot = incoming.transcript?.transcriptRevision;
  return rows !== undefined && snapshot !== undefined && rows < snapshot;
}

function restrictSavedChat(
  projectId: string,
  worktreeId: string,
  tab: ChatTab,
  repairs: string[],
): ChatTab {
  if (
    tab.kind === 'file' ||
    !tab.approvalMode ||
    tab.pendingInitialCreation ||
    isWebCoreScope(projectId) ||
    isPairedComputerId(projectId) ||
    projectId === PIPELINE_EDITOR_PROJECT_ID ||
    owedTabCreationState(projectId, worktreeId, tab.id) !== undefined ||
    !restoredFirstChatPick(
      chatScopeKey(projectId, worktreeId),
      tab.id,
      tab.approvalMode,
    )
  )
    return tab;
  repairs.push(tab.id);
  return { ...tab, approvalMode: 'ask' };
}

function repairSavedChats(
  projectId: string,
  worktreeId: string,
  repairs: string[],
): void {
  for (const chatId of repairs) {
    void chatStoreApi()
      .getState()
      .setTabApprovalMode({ projectId, worktreeId, chatId }, 'ask', 'restore')
      .catch((error: unknown) => {
        reportClientAppError(error, {
          source: 'chat_tabs.restore_first_chat_approval',
        });
      });
  }
}

export function mergeRereadTabOverOpenTab(
  open: ChatTab | undefined,
  reread: ChatTab,
  rawTab: PersistedChatTab | undefined,
): ChatTab {
  const next = preserveRendererOnlyTabFields(
    open,
    preserveUnreadSnapshotTabFields(
      open,
      reread,
      rawTab === undefined
        ? undefined
        : Reflect.get(rawTab, CORE_CHAT_EVENT_UNREAD_TAB_FIELDS_KEY),
      rawTab,
    ),
  );
  return rowsBehindBodylessSnapshot(open, reread)
    ? { ...next, transcriptStale: true as const }
    : next;
}

function installSnapshotIntoStore(
  snapshot: ChatStateSnapshot,
  reason: 'hydrate' | 'refresh',
): void {
  const api = chatStoreApi();
  const { projectId, worktreeId } = snapshot;
  invalidateStaleChatCatchUpScope(projectId, worktreeId);
  const key = chatScopeKey(projectId, worktreeId);
  const state = api.getState();
  canonicalActiveTabByScope.set(key, snapshot.tabsFile.activeTabId);

  const modelDefaults = state.modelDefaults;
  const resolvedDefaults = resolveTabDefaults(projectId, modelDefaults);
  const defaultProviderType = resolvedDefaults.model
    ? getProviderForModel(resolvedDefaults.model)
    : undefined;
  const defaultPluginSelections = sanitizePluginSelectionsWithCachedSupport(
    getDefaultPlugins(projectId, worktreeId, state.worktreeDefaultPlugins),
    defaultProviderType,
  );

  const chatState = fromPersistedTabs(
    snapshot.tabsFile,
    defaultPluginSelections,
    resolvedDefaults.model,
    resolvedDefaults.thinkingLevel,
    resolveDefaultChatInterfaceMode(projectId, modelDefaults),
    resolvedDefaults.modelConfig,
    resolveDeferredToolsAllowedDefault(
      projectId,
      worktreeId,
      state.deferredToolsDefaults,
    ),
    resolveBillingSeed(modelDefaults),
    defaultProviderType,
    false,
  );

  chatState.tabs = chatState.tabs.filter(
    (tab) => !isNewChatClosing(key, tab.id),
  );

  chatState.tabs = chatState.tabs.map((tab) =>
    withStagedTime(`${key}/${tab.id}`, tab, {
      revision: snapshot.revision,
      stored: snapshot.tabsFile.tabs.find(({ id }) => id === tab.id),
      shown: state.worktreeChats[key]?.tabs.find(({ id }) => id === tab.id),
    }),
  );

  chatState.tabs = applyRuntimeStatusesToTabs(
    chatState.tabs,
    snapshot.runtimeByChatId,
  );

  const previous = state.worktreeChats[key];
  if (
    projectId === PIPELINE_EDITOR_PROJECT_ID &&
    workflowCloseRestores.size > 0
  ) {
    const archivedIds = new Set(
      state.archivedChats[key]?.map((archive) => archive.chatId),
    );
    recordWorkflowTabRestores(
      key,
      snapshot.revision,
      snapshot.tabsFile.tabs
        .filter((tab) => archivedIds.has(tab.id))
        .map((tab) => tab.id),
    );
  }
  if (reason === 'refresh') {
    commandTracker.dropScope(projectId, worktreeId);
    const selection = optimisticActiveTabByScope.get(key);
    const restores = workflowRestoreSelections.get(key);
    let restoredToken = 0;
    let earliestPendingRestore = Infinity;
    if (restores) {
      for (const [chatId, token] of restores) {
        if (
          chatState.tabs.some((tab) => tab.id === chatId) &&
          !snapshot.archives.some((archive) => archive.chatId === chatId)
        ) {
          restoredToken = Math.max(restoredToken, token);
          retireWorkflowRestoreSelection(key, chatId);
        } else {
          earliestPendingRestore = Math.min(earliestPendingRestore, token);
        }
      }
    }
    const newerSelection =
      selection &&
      selection.token > (restoredToken || earliestPendingRestore) &&
      chatState.tabs.some((tab) => tab.id === selection.tabId)
        ? selection
        : undefined;
    if (newerSelection) chatState.activeTabId = newerSelection.tabId;
    else optimisticActiveTabByScope.delete(key);
    optimisticClosedTabsByScope.delete(key);
  }
  if (previous) {
    chatState.tabs = chatState.tabs.map((tab) =>
      mergeRereadTabOverOpenTab(
        previous.tabs.find((candidate) => candidate.id === tab.id),
        tab,
        snapshot.tabsFile.tabs.find((candidate) => candidate.id === tab.id),
      ),
    );
    chatState.tabs = applyRuntimeStatusesToTabs(
      chatState.tabs,
      snapshot.runtimeByChatId,
    );
  }

  if (previous) {
    const eagerTabs = previous.tabs.filter(
      (tab) =>
        (tab.pendingInitialCreation ||
          tab.queuedHookPlaceholder ||
          inFlightTabCreation(projectId, worktreeId, tab.id) !== undefined ||
          isCloudChatDeleted({ projectId, worktreeId }, tab.id)) &&
        !chatState.tabs.some((canonical) => canonical.id === tab.id),
    );
    chatState.tabs = [...chatState.tabs, ...eagerTabs];
    if (
      eagerTabs.some(
        (tab) => !tab.queuedHookPlaceholder || tab.id === previous.activeTabId,
      )
    ) {
      chatState.activeTabId = previous.activeTabId;
      chatState.lastActiveEditableChatId = previous.lastActiveEditableChatId;
    }
  }

  const unsavedFiles =
    previous?.tabs.filter(
      (tab) =>
        tab.kind === 'file' &&
        desktopFileSessionController.isDirty(tab.id) &&
        !chatState.tabs.some(({ id }) => id === tab.id),
    ) ?? [];
  if (previous && unsavedFiles.length > 0) {
    chatState.tabs = relabelFileTabs([
      ...chatState.tabs,
      ...unsavedFiles.map((tab) => ({ ...tab, unstoredFile: 'kept' as const })),
    ]);
    if (unsavedFiles.some(({ id }) => id === previous.activeTabId))
      chatState.activeTabId = previous.activeTabId;
  }

  const keptTabs = keptDeletedChatTabs({ projectId, worktreeId }).filter(
    (tab) => !chatState.tabs.some((canonical) => canonical.id === tab.id),
  );
  if (keptTabs.length > 0) chatState.tabs = [...chatState.tabs, ...keptTabs];

  const shown = chatState.tabs.find((tab) => tab.kind !== 'file');
  if (!chatState.tabs.some((tab) => tab.id === chatState.activeTabId)) {
    chatState.activeTabId = (shown ?? chatState.tabs[0])?.id ?? '';
    chatState.lastActiveEditableChatId = shown?.id;
  }

  const entry = getWorktreeEntry(key);
  if (
    reason === 'hydrate' &&
    entry?.explicitTabId !== undefined &&
    chatState.tabs.some((tab) => tab.id === entry.explicitTabId)
  ) {
    chatState.activeTabId = entry.explicitTabId;
  }
  if (reason === 'refresh' && previous && isPairedComputerId(projectId)) {
    if (chatState.tabs.some((tab) => tab.id === previous.activeTabId)) {
      chatState.activeTabId = previous.activeTabId;
    }
    if (
      previous.lastActiveEditableChatId !== undefined &&
      chatState.tabs.some((tab) => tab.id === previous.lastActiveEditableChatId)
    ) {
      chatState.lastActiveEditableChatId = previous.lastActiveEditableChatId;
    }
  }

  const queuedByChatId = new Map(
    snapshot.queue.map((entry) => [
      entry.chatId,
      hostQueueViewsToQueuedMessages(entry.queue),
    ]),
  );
  for (const tab of chatState.tabs)
    if (!queuedByChatId.has(tab.id)) queuedByChatId.set(tab.id, []);
  chatState.tabs = attachHostQueueMirror(chatState.tabs, queuedByChatId);
  chatState.tabs = attachHostQueueSummariesFromQueueSnapshots(
    chatState.tabs,
    snapshot.queue,
  );

  const hydratedPendingQuestions = hydratePendingQuestionsFromFile(
    snapshot.tabsFile,
    projectId,
    worktreeId,
    chatState,
  );

  const storedDrafts = new Map<string, Descendant[]>();
  const unreadableDraftIds: string[] = [];
  const draftsInMemory = api.getState().tabDrafts;
  for (const tab of chatState.tabs) {
    if (tab.id in draftsInMemory) continue;
    const stored = readStoredTabDraft(tab.id);
    if (stored.kind === 'draft') storedDrafts.set(tab.id, stored.content);
    else if (stored.kind === 'unreadable') unreadableDraftIds.push(tab.id);
  }
  for (const tabId of unreadableDraftIds) removeChatDraft(tabId);
  for (const { adhocMigrationSource: old, ...tab } of snapshot.tabsFile.tabs)
    if (old && Date.parse(tab.createdAt) < performance.timeOrigin)
      if (isWorktreeGone(old.projectId, old.worktreeId))
        movePromptStash(old.tabId, tab.id, key);

  const repairs: string[] = [];
  if (!snapshot.recoveryError)
    chatState.tabs = chatState.tabs.map((tab) =>
      restrictSavedChat(projectId, worktreeId, tab, repairs),
    );

  api.setState((current) => {
    let tabDrafts = current.tabDrafts;
    for (const [tabId, content] of storedDrafts) {
      if (!(tabId in tabDrafts)) tabDrafts = { ...tabDrafts, [tabId]: content };
    }
    let tabDraftRestoreFailures = current.tabDraftRestoreFailures;
    for (const tabId of unreadableDraftIds) {
      tabDraftRestoreFailures = { ...tabDraftRestoreFailures, [tabId]: true };
    }
    const pendingQuestions = { ...current.pendingQuestions };
    for (const requestId of scopePendingQuestions(
      pendingQuestions,
      projectId,
      worktreeId,
    )) {
      delete pendingQuestions[requestId];
    }
    Object.assign(pendingQuestions, hydratedPendingQuestions);

    const runtimeByChatId = { ...current.runtimeByChatId };
    for (const tab of current.worktreeChats[key]?.tabs ?? []) {
      delete runtimeByChatId[tab.id];
    }
    Object.assign(runtimeByChatId, snapshot.runtimeByChatId);

    const hasUnreadTab = chatState.tabs.some((tab) => tab.unread === true);
    const unreadWorktreeKeys = hasUnreadTab
      ? current.unreadWorktreeKeys.has(key)
        ? current.unreadWorktreeKeys
        : new Set(Array.from(current.unreadWorktreeKeys).concat(key))
      : pruneUnreadWorktreeKey(current.unreadWorktreeKeys, key, chatState.tabs);

    return {
      tabDrafts,
      tabDraftRestoreFailures,
      delegationStreamHints: bumpedDelegationHints(current, key),
      pendingPlanExits: reconcilePlanExitRequests(
        current,
        projectId,
        worktreeId,
        chatState.tabs,
      ),
      worktreeChats: { ...current.worktreeChats, [key]: chatState },
      closingChatTabs:
        projectId === PIPELINE_EDITOR_PROJECT_ID
          ? retireCloseRequests(
              current.closingChatTabs,
              key,
              Array.from(current.closingChatTabs[key]?.keys() ?? []).filter(
                (id) => !snapshot.tabsFile.tabs.some((tab) => tab.id === id),
              ),
            )
          : current.closingChatTabs,
      archivedChats: {
        ...current.archivedChats,
        [key]: snapshot.archives,
      },
      runtimeByChatId,
      pendingQuestions,
      unreadWorktreeKeys,
      chatStateNotices: snapshot.recoveryError
        ? {
            ...current.chatStateNotices,
            [key]: {
              kind: 'command_failed' as const,
              message: snapshot.recoveryError,
            },
          }
        : withoutApprovalNoticeOnTurn(
            pruneClosedChatNotice(
              current.chatStateNotices,
              key,
              chatState.tabs,
            ),
            key,
            runtimeByChatId,
          ),
    };
  });
  repairSavedChats(projectId, worktreeId, repairs);
  recoverUntrackedPlanProposals(projectId, worktreeId);
}

function applyCommittedEventToStore(event: ChatStateChangedEvent): void {
  const receiptStartedAt = performance.now();
  const finishReceiptStage = beginTranscriptPerformanceStage('event_receipt', {
    changes: event.changes.length,
  });
  const api = chatStoreApi();
  const stateBeforeEvent = api.getState();
  const { projectId, worktreeId } = event;
  const key = chatScopeKey(projectId, worktreeId);
  if (
    projectId === PIPELINE_EDITOR_PROJECT_ID &&
    workflowCloseRestores.size > 0
  ) {
    const removedArchiveIds = new Set(
      event.changes.flatMap((change) =>
        change.type === 'archive.removed' ? [change.chatId] : [],
      ),
    );
    recordWorkflowTabRestores(
      key,
      event.revision,
      event.changes.flatMap((change) =>
        change.type === 'tab.upserted' && removedArchiveIds.has(change.tab.id)
          ? [change.tab.id]
          : [],
      ),
    );
  }
  const correlationId = `${key}:${event.revision}`;
  recordTranscriptPerformanceCounter('canonical_revision_receipts');
  const commitChatIds = new Set<string>();
  for (const change of event.changes) {
    switch (change.type) {
      case 'delegation.card_state_updated':
      case 'messages.omitted':
      case 'transcript.updated':
      case 'message.upserted':
      case 'message.removed':
      case 'messages.replaced':
      case 'runtime.patched':
      case 'archive.removed':
      case 'archive.read_state_changed':
        commitChatIds.add(change.chatId);
        break;
      case 'tab.upserted':
        commitChatIds.add(change.tab.id);
        break;
      case 'tab.removed':
        commitChatIds.add(change.tabId);
        break;
      case 'tab.metadata_patched':
        commitChatIds.add(change.tabId);
        if ('pinned' in change.patch) forgetRecoveredOrder(key);
        break;
      case 'tab.active_changed':
        commitChatIds.add(change.activeTabId);
        break;
      case 'pending_question.upserted':
        commitChatIds.add(change.question.chatId);
        break;
      case 'pending_question.removed':
        commitChatIds.add(change.chatId);
        break;
      case 'archive.upserted':
        commitChatIds.add(change.archive.chatId);
        break;
      case 'tab.order_changed':
        if (change.tabIds.length > 0) forgetRecoveredOrder(key);
        break;
      case 'chat.initiated':
        break;
    }
  }
  const publicationStartedAt = performance.now();
  const finishPublicationStage = beginTranscriptPerformanceStage(
    'store_publication',
    { changes: event.changes.length },
  );
  commitChatIds.forEach((chatId) => {
    markTranscriptPerformanceCommitStart(chatId, correlationId, {
      changes: event.changes.length,
      revisionReceipts: 1,
    });
  });
  const repairs: string[] = [];
  const changedModes = new Set<string>();
  for (const change of event.changes) {
    if (change.type === 'tab.upserted') changedModes.add(change.tab.id);
    if (
      change.type === 'tab.metadata_patched' &&
      'approvalMode' in change.patch
    )
      changedModes.add(change.tabId);
  }
  api.setState((current) => {
    const chatState = current.worktreeChats[key];
    if (!chatState) return {};

    const projection: CanonicalScopeProjection = {
      chatState,
      archives: current.archivedChats[key] ?? [],
      runtimeByChatId: current.runtimeByChatId,
      pendingQuestions: current.pendingQuestions,
      delegationStreamHints: current.delegationStreamHints[key],
    };
    let next = applyCanonicalChanges(projection, event.changes, {
      projectId,
      worktreeId,
    });
    if (event.changes.some((change) => change.type === 'tab.upserted')) {
      next = {
        ...next,
        chatState: {
          ...next.chatState,
          tabs: preserveHostQueueSummaries(
            chatState.tabs,
            next.chatState.tabs,
          ).map((tab) =>
            withNewerStagedTime(`${key}/${tab.id}`, tab, event.revision),
          ),
        },
      };
    }
    for (const change of event.changes) {
      if (change.type === 'tab.active_changed') {
        canonicalActiveTabByScope.set(key, change.activeTabId);
      }
    }
    if (workflowRestoreSelections.has(key)) {
      const activeId = next.chatState.activeTabId;
      if (
        event.changes.some(
          (change) =>
            change.type === 'tab.active_changed' &&
            change.activeTabId === activeId,
        ) &&
        event.changes.some(
          (change) =>
            change.type === 'archive.removed' && change.chatId === activeId,
        ) &&
        retireWorkflowRestoreSelection(key, activeId) !== undefined
      ) {
        optimisticActiveTabByScope.delete(key);
      }
    }
    recordStaleChatCatchUpChanges(event);
    const optimisticallyClosedTabs = optimisticClosedTabsByScope.get(key);
    const removedWorkflowTabIds =
      projectId === PIPELINE_EDITOR_PROJECT_ID
        ? event.changes.flatMap((change) =>
            change.type === 'tab.removed' ? [change.tabId] : [],
          )
        : [];
    if (optimisticallyClosedTabs?.size) {
      for (const id of removedWorkflowTabIds)
        optimisticallyClosedTabs.delete(id);
      if (optimisticallyClosedTabs.size === 0) {
        optimisticClosedTabsByScope.delete(key);
      }
    }
    const tabs = next.chatState.tabs.filter(
      (tab) =>
        !optimisticallyClosedTabs?.has(tab.id) &&
        !isNewChatClosing(key, tab.id),
    );
    if (tabs.length !== next.chatState.tabs.length) {
      const activeTabId = tabs.some(
        (tab) => tab.id === next.chatState.activeTabId,
      )
        ? next.chatState.activeTabId
        : (tabs[0]?.id ?? '');
      next = {
        ...next,
        chatState: { ...next.chatState, tabs, activeTabId },
      };
    }
    const optimisticSelection = optimisticActiveTabByScope.get(key);
    if (
      optimisticSelection &&
      next.chatState.activeTabId !== optimisticSelection.tabId &&
      next.chatState.tabs.some((tab) => tab.id === optimisticSelection.tabId)
    ) {
      next = {
        ...next,
        chatState: {
          ...next.chatState,
          activeTabId: optimisticSelection.tabId,
        },
      };
    }

    if (changedModes.size) {
      next = {
        ...next,
        chatState: {
          ...next.chatState,
          tabs: next.chatState.tabs.map((tab) =>
            changedModes.has(tab.id)
              ? restrictSavedChat(projectId, worktreeId, tab, repairs)
              : tab,
          ),
        },
      };
    }
    const hasUnreadTab = next.chatState.tabs.some((tab) => tab.unread === true);
    const unreadWorktreeKeys = hasUnreadTab
      ? current.unreadWorktreeKeys.has(key)
        ? current.unreadWorktreeKeys
        : new Set(Array.from(current.unreadWorktreeKeys).concat(key))
      : pruneUnreadWorktreeKey(
          current.unreadWorktreeKeys,
          key,
          next.chatState.tabs,
        );

    return {
      pendingPlanExits: reconcilePlanExitRequests(
        current,
        event.projectId,
        event.worktreeId,
        next.chatState.tabs,
      ),
      worktreeChats: { ...current.worktreeChats, [key]: next.chatState },
      closingChatTabs: retireCloseRequests(
        current.closingChatTabs,
        key,
        removedWorkflowTabIds,
      ),
      archivedChats:
        current.archivedChats[key] === next.archives
          ? current.archivedChats
          : { ...current.archivedChats, [key]: next.archives },
      delegationStreamHints:
        next.delegationStreamHints === current.delegationStreamHints[key]
          ? current.delegationStreamHints
          : {
              ...current.delegationStreamHints,
              [key]: next.delegationStreamHints ?? { epoch: 0, runs: {} },
            },
      runtimeByChatId: next.runtimeByChatId,
      pendingQuestions: next.pendingQuestions,
      unreadWorktreeKeys,
      chatStateNotices: withoutApprovalNoticeOnTurn(
        pruneClosedChatNotice(
          current.chatStateNotices,
          key,
          next.chatState.tabs,
        ),
        key,
        next.runtimeByChatId,
      ),
    };
  });
  repairSavedChats(projectId, worktreeId, repairs);
  finishPublicationStage();
  finishReceiptStage();
  recordTranscriptPerformanceCorrelation(
    correlationId,
    'store_publication',
    performance.now() - publicationStartedAt,
    { changes: event.changes.length },
  );
  recordTranscriptPerformanceCorrelation(
    correlationId,
    'event_receipt',
    performance.now() - receiptStartedAt,
    { changes: event.changes.length },
  );
  requestDiscoveryForCommittedPluginChanges(
    event,
    stateBeforeEvent.worktreeChats[key]?.tabs ?? [],
    requestTabDiscovery,
  );
}

export const createRevisionedSlice: StateCreator<
  ChatState,
  [],
  [],
  ChatRevisionedSlice
> = (set, get) => ({
  delegationStreamHints: {},
  chatStateSync: {},
  runtimeByChatId: {},
  chatStateNotices: {},

  handleChatStateChanged: (event): void => {
    if (availability === 'unavailable') return;
    getController().handleEvent(event);
  },

  hydrateChatScopeRevisioned: async (
    projectId,
    worktreeId,
    options,
  ): Promise<'installed' | 'unavailable' | 'failed'> => {
    if (options?.stillCurrent?.() === false) return 'failed';
    if (availability === 'unavailable') return 'unavailable';
    if (isCloudTaskDeleted({ projectId, worktreeId }))
      return get().worktreeChats[chatScopeKey(projectId, worktreeId)]
        ? 'installed'
        : 'failed';
    if (typeof chatBackendFor({ projectId }).chat.getState !== 'function') {
      availability = 'unavailable';
      return 'unavailable';
    }
    const sync = getController();
    const key = chatScopeKey(projectId, worktreeId);
    const pendingHydration = initialHydrations.get(key);
    if (pendingHydration) {
      const result = await pendingHydration;
      if (result === 'failed' && options?.stillCurrent?.() === true) {
        return get().hydrateChatScopeRevisioned(projectId, worktreeId, options);
      }
      return result;
    }
    if (sync.getStatus(projectId, worktreeId)?.phase === 'live') {
      return 'installed';
    }
    if (options?.speculative) speculativeHydrationKeys.add(key);
    const paired = isPairedComputerId(projectId);
    const readFence = pairedReadFence();
    const authority = parseAuthorityQualifiedId(projectId)?.authority;
    const deviceId =
      authority?.kind === 'paired-computer' ? authority.deviceId : undefined;
    const deviceFence =
      deviceId === undefined ? 0 : pairedDeviceReadFence(deviceId);
    const fenced = (): boolean =>
      options?.stillCurrent?.() === false ||
      (paired &&
        (pairedReadFence() !== readFence ||
          (deviceId !== undefined &&
            pairedDeviceReadFence(deviceId) !== deviceFence)));

    const hydration = (async (): Promise<
      'installed' | 'unavailable' | 'failed'
    > => {
      try {
        try {
          await get().ensureModelDefaultsLoaded();
        } catch {}
        if (fenced()) return 'failed';
        const result = await sync.hydrate(projectId, worktreeId, {
          stillCurrent: () =>
            !fenced() && !(paired && isPairedAccountUnconfirmed()),
        });
        if (result === 'failed') return 'failed';
        if (fenced()) {
          get().releaseChatScopeRevisioned(projectId, worktreeId);
          get().dropWorktreeQueuedState(projectId, worktreeId);
          return 'failed';
        }
        availability = 'available';
        hydratedKeys.add(key);
        revisionedSetupPendingKeys.add(key);
        recordWorktreeChatTouch(key);
        scheduleIdleChatUnload();
        return 'installed';
      } catch (error) {
        if (fenced()) {
          get().releaseChatScopeRevisioned(projectId, worktreeId);
          get().dropWorktreeQueuedState(projectId, worktreeId);
          return 'failed';
        }
        if (
          availability !== 'available' &&
          isRevisionedUnavailableError(error)
        ) {
          availability = 'unavailable';
          return 'unavailable';
        }
        set((state) => ({
          chatStateSync: {
            ...state.chatStateSync,
            [key]: {
              phase: 'refresh_error',
              revision: null,
              ...(error instanceof Error && error.message.length > 0
                ? { reason: error.message }
                : {}),
            },
          },
        }));
        return 'failed';
      } finally {
        initialHydrations.delete(key);
      }
    })();
    initialHydrations.set(key, hydration);
    if (paired) trackPairedRead(key, hydration);
    return hydration;
  },

  recoverChatScopeAfterReconnect: (projectId, worktreeId): void => {
    if (isCloudTaskDeleted({ projectId, worktreeId })) return;
    const sync = getController();
    if (sync.isTracking(projectId, worktreeId)) {
      sync.reconnectRefresh(projectId, worktreeId);
      return;
    }
    get().retryChatStateRefresh(projectId, worktreeId);
  },

  retryChatStateRefresh: (projectId, worktreeId): void => {
    if (isCloudTaskDeleted({ projectId, worktreeId })) return;
    const sync = getController();
    if (sync.isTracking(projectId, worktreeId)) {
      sync.retry(projectId, worktreeId);
      return;
    }
    const key = chatScopeKey(projectId, worktreeId);
    set((state) => {
      const chatStateSync = { ...state.chatStateSync };
      delete chatStateSync[key];
      return { chatStateSync };
    });
    const entry = getWorktreeEntry(key);
    void get()
      .hydrateChatScopeRevisioned(projectId, worktreeId)
      .then((result) => {
        const selected = activeChatSelection(get());
        if (
          result === 'installed' &&
          (isCurrentWorktreeEntry(entry) ||
            get().pairedChatSelection !== null) &&
          selected?.projectId === projectId &&
          selected.worktreeId === worktreeId
        ) {
          return get().loadTabs();
        }
      });
  },

  refreshChatScopeRevisioned: (projectId, worktreeId): void => {
    controller?.forceRefresh(projectId, worktreeId);
  },

  releaseChatScopeRevisioned: (projectId, worktreeId): void => {
    const key = chatScopeKey(projectId, worktreeId);
    const epochBeforeRelease = get().delegationStreamHints[key]?.epoch ?? 0;
    controller?.release(projectId, worktreeId);
    commandTracker.dropScope(projectId, worktreeId);
    useIngestionLagStore.getState().clearForScope(projectId, worktreeId);
    pendingUnreadByScope.delete(key);
    optimisticActiveTabByScope.delete(key);
    canonicalActiveTabByScope.delete(key);
    workflowRestoreSelections.delete(key);
    optimisticClosedTabsByScope.delete(key);
    set((state) => {
      const chatStateSync = { ...state.chatStateSync };
      delete chatStateSync[key];
      const chatStateNotices = { ...state.chatStateNotices };
      delete chatStateNotices[key];
      const runtimeByChatId = { ...state.runtimeByChatId };
      for (const tab of state.worktreeChats[key]?.tabs ?? []) {
        delete runtimeByChatId[tab.id];
      }
      return {
        chatStateSync,
        chatStateNotices,
        runtimeByChatId,
        delegationStreamHints:
          (state.delegationStreamHints[key]?.epoch ?? 0) === epochBeforeRelease
            ? bumpedDelegationHints(state, key)
            : state.delegationStreamHints,
      };
    });
  },

  dismissChatStateNotice: (projectId, worktreeId, chatId, reason): void => {
    const key = chatScopeKey(projectId, worktreeId);
    set((state) => {
      const notice = state.chatStateNotices[key];
      if (notice === undefined) return {};
      if (reason === 'command_succeeded' && notice.failedCreateId !== undefined)
        return {};
      if (!chatStateNoticeShowsInChat(notice, chatId)) return {};
      const chatStateNotices = { ...state.chatStateNotices };
      delete chatStateNotices[key];
      return { chatStateNotices };
    });
  },

  dispatchChatCommand: async (
    scope,
    command,
    options,
  ): Promise<ChatCommandDisposition> => {
    if (deletedTarget(scope, command)) return 'rejected';
    const epoch = options?.localAccountEpoch;
    const generation =
      epoch === undefined ? undefined : await resolveSendIdentity(epoch);
    if (generation === null || !ownsLocalSend(epoch)) return 'rejected';
    if (
      command.type === 'chat.steer_queued_message' ||
      (command.type === 'chat.input_delivery_action' &&
        ['save', 'resend', 'resend-original'].includes(command.action))
    ) {
      await pendingApprovalModeTransitions(
        scope.projectId,
        scope.worktreeId,
        command.chatId,
      );
    }
    const key = chatScopeKey(scope.projectId, scope.worktreeId);
    const recoveryOrder =
      command.type === 'chat.reorder_tabs' && options?.recoveryOrder === true;
    if (
      (command.type === 'chat.reorder_tabs' && !recoveryOrder) ||
      (command.type === 'chat.patch_tab_settings' && 'pinned' in command.patch)
    )
      forgetRecoveredOrder(key);
    for (const chatId of commandChatIds(command)) {
      const eagerCreation = pendingEagerChatCreation({ ...scope, chatId });
      if (eagerCreation && !(await eagerCreation)) return 'transport_failed';
    }
    const pendingCreations = commandChatIds(command)
      .map((chatId) =>
        pendingTabCreation(scope.projectId, scope.worktreeId, chatId),
      )
      .filter(
        (creation): creation is Promise<ChatCommandDisposition> =>
          creation !== undefined,
      );
    for (const creation of Array.from(new Set(pendingCreations))) {
      const creationDisposition = await creation;
      if (creationDisposition !== 'accepted') return creationDisposition;
    }
    if (isWebCoreScope(scope.projectId) && isTaskBeingCreated(scope)) {
      const created = await taskCreationSettled(scope).then(
        () => true,
        () => false,
      );
      if (!created) return 'transport_failed';
      await waitForChatScopeLive(scope.projectId, scope.worktreeId);
    }
    const sync = get().chatStateSync[key];
    if (sync?.phase === 'refreshing' || sync?.phase === 'refresh_error') {
      return 'transport_failed';
    }

    if (!ownsLocalSend(epoch)) return 'rejected';
    const envelope = createChatCommandEnvelope(scope, command, {
      ...(options?.commandId ? { commandId: options.commandId } : {}),
      ...(options?.expectedRevision !== undefined
        ? { expectedRevision: options.expectedRevision }
        : {}),
    });
    const tracked = Boolean(options?.rollback || options?.reconcile);
    if (tracked) {
      commandTracker.register({
        commandId: envelope.commandId,
        projectId: scope.projectId,
        worktreeId: scope.worktreeId,
        rollback: options?.rollback ?? ((): void => undefined),
        ...(options?.reconcile ? { reconcile: options.reconcile } : {}),
      });
    }

    const setNotice = (
      kind: ChatStateNotice['kind'],
      message: string,
    ): void => {
      set((state) => ({
        chatStateNotices: {
          ...state.chatStateNotices,
          [key]: { kind, message },
        },
      }));
    };
    const reportFailure = (
      outcome: string,
      error?: unknown,
      recovery?: string,
    ): void => {
      if (options?.callerReportsFailure === true) return;
      const failureNotice = options?.failureNotice;
      if (failureNotice === undefined) {
        // eslint-disable-next-line no-console -- the record of a silent refusal
        console.warn('Background chat change not saved', {
          command: command.type,
          outcome,
        });
        return;
      }
      const { failedCreateId } = failureNotice;
      if (
        failedCreateId !== undefined &&
        !get().worktreeChats[key]?.tabs.some((tab) => tab.id === failedCreateId)
      )
        return;
      const chatIds = commandChatIds(command);
      const chatId =
        failureNotice.scope === 'chat' && chatIds.length === 1
          ? chatIds[0]
          : undefined;
      const recorded = withCommandFailedNotice(get().chatStateNotices, key, {
        kind: 'command_failed',
        message:
          recovery ??
          chatCommandFailureMessage(
            command.type,
            command.type === 'chat.steer_queued_message' && error !== undefined
              ? resolveIpcOperationFailure(error)
              : undefined,
          ),
        title: failureNotice.title,
        ...(failedCreateId !== undefined ? { failedCreateId } : {}),
        ...(chatId !== undefined ? { chatId } : {}),
      });
      if (!('chatStateNotices' in recorded)) {
        // eslint-disable-next-line no-console -- the record of a failure a view-wide notice kept off screen
        console.warn('Chat change not saved under a view-wide notice', {
          command: command.type,
          outcome,
          title: failureNotice.title,
        });
        return;
      }
      set(recorded);
    };

    try {
      const { chat } = chatBackendFor(envelope);
      if (typeof chat.command !== 'function') {
        throw Object.assign(new Error('Chat commands are unavailable.'), {
          code: 'unavailable',
        });
      }
      const recovered = options?.onSubmit?.(envelope);
      if (!ownsLocalSend(epoch)) return 'rejected';
      const request =
        generation === undefined
          ? envelope
          : { ...envelope, composerOwner: generation };
      const submitted = trackChatCommand(chat.command(request));
      const result = await (recovered
        ? Promise.race([submitted, recovered])
        : submitted);
      if (result.outcome === 'applied') noteOwnSave(key, result.revision);
      try {
        if (command.type === 'chat.create_tab')
          noteRecoveredSave(scope, command.tabId, result);
        if (
          command.type === 'chat.create_tab' &&
          result.outcome === 'applied'
        ) {
          confirmFirstChatMode(
            key,
            command.tabId,
            command.approvalMode,
            command.starter,
          );
        }
        options?.onResult?.(result);
      } catch {}
      const settled = tracked ? commandTracker.settleResult(result) : null;
      if (deletedTarget(scope, command)) return 'rejected';
      const disposition =
        options?.acceptNotFound === true && result.outcome === 'not_found'
          ? 'accepted'
          : (settled?.disposition ?? classifyChatCommandResult(result));
      if (disposition === 'accepted' && savesCodexRouteSettings(command))
        useCodexSpeedStore.getState().routeSettingsSaved();
      if (recoveryOrder) return disposition;
      if (disposition === 'conflict') {
        setNotice('conflict', CHAT_STATE_CONFLICT_NOTICE);
        getController().forceRefresh(scope.projectId, scope.worktreeId);
      } else if (disposition === 'rejected') {
        reportFailure(result.outcome);
      }
      return disposition;
    } catch (error) {
      if (tracked) commandTracker.settleTransportFailure(envelope.commandId);
      if (recoveryOrder) return 'transport_failed';
      if (
        command.type === 'chat.close_tab' ||
        command.type === 'chat.close_tabs' ||
        command.type === 'chat.archive_tab'
      ) {
        const recovery = chatCloseRecovery(error);
        if (recovery) {
          reportFailure('rejected', undefined, recovery);
          return 'rejected';
        }
      }
      if (isUnavailableCommandError(error)) {
        if (
          options?.callerReportsFailure !== true &&
          options?.quietIfUnavailable !== true
        )
          showUnavailableNotice(key, error.message);
        return 'rejected';
      }
      if (isUnknownWriteError(error)) {
        if (options?.callerReportsFailure !== true)
          setNotice('unconfirmed', CHAT_STATE_UNCONFIRMED_NOTICE);
        getController().forceRefresh(scope.projectId, scope.worktreeId);
        return 'transport_failed';
      }
      reportFailure('transport_failed', error);
      return 'transport_failed';
    }
  },
});

export function refreshChatScopeRevisioned(
  projectId: string,
  worktreeId: string,
): void {
  if (isCloudTaskDeleted({ projectId, worktreeId })) return;
  const sync = getController();
  if (sync.isTracking(projectId, worktreeId)) {
    sync.forceRefresh(projectId, worktreeId);
  } else {
    void chatStoreApi()
      .getState()
      .hydrateChatScopeRevisioned(projectId, worktreeId);
  }
}

export function isScopeRevisionedLive(
  state: Pick<ChatState, 'chatStateSync'>,
  projectId: string,
  worktreeId: string,
): boolean {
  const sync = state.chatStateSync[chatScopeKey(projectId, worktreeId)];
  return sync !== undefined && sync.phase !== 'hydrating';
}

export function waitForChatScopeLive(
  projectId: string,
  worktreeId: string,
  {
    minimumRevision,
    timeoutMs = 15_000,
  }: {
    minimumRevision?: number;
    timeoutMs?: number;
  } = {},
): Promise<boolean> {
  const api = chatStoreApi();
  const key = chatScopeKey(projectId, worktreeId);
  const ready = (
    state: Pick<ChatState, 'chatStateSync'>,
  ): boolean | undefined => {
    const sync = state.chatStateSync[key];
    if (sync?.phase === 'refreshing') return undefined;
    if (sync?.phase !== 'live') return false;
    if (
      minimumRevision !== undefined &&
      (sync.revision == null || sync.revision < minimumRevision)
    )
      return undefined;
    return true;
  };
  const initial = ready(api.getState());
  if (initial !== undefined) return Promise.resolve(initial);

  return new Promise((resolve) => {
    let settled = false;
    let unsubscribe = (): void => undefined;
    const finish = (live: boolean): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      unsubscribe();
      resolve(live);
    };
    const timer = setTimeout(() => finish(false), timeoutMs);
    const observe = (state: ChatState): void => {
      const result = ready(state);
      if (result !== undefined) finish(result);
    };
    unsubscribe = api.subscribe(observe);
    observe(api.getState());
  });
}

export function isChatScopeCommandBlocked(
  state: Pick<ChatState, 'chatStateSync'>,
  projectId: string,
  worktreeId: string,
): boolean {
  const phase = state.chatStateSync[chatScopeKey(projectId, worktreeId)]?.phase;
  return phase === 'refreshing' || phase === 'refresh_error';
}

export function selectDelegationStreamHint(
  scopeKey: string,
  chatId: string,
  delegationId: string,
  generation: number,
): (state: ChatState) => { epoch: number; streamRevision: number } | undefined {
  const runKey = `${chatId}:${delegationId}:${generation}`;
  let selected: { epoch: number; streamRevision: number } | undefined;
  return (state) => {
    const scope = state.delegationStreamHints[scopeKey];
    if (!scope) {
      selected = undefined;
      return selected;
    }
    const streamRevision = scope.runs[runKey]?.streamRevision ?? 0;
    if (
      selected?.epoch !== scope.epoch ||
      selected.streamRevision !== streamRevision
    ) {
      selected = { epoch: scope.epoch, streamRevision };
    }
    return selected;
  };
}
