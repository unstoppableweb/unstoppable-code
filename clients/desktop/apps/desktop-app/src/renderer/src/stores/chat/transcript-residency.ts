import { loadedSubagentSummary } from '@canopy/agent-transcript/lib/subagent-tree/native-inputs';
import {
  collectWorkflowRunLocations,
  hasWorkflowLaunches,
} from '@/components/subagents/workflow-run-launches';
import type { ChatInterestChatRef } from '@canopy/desktop-shared/types';
import { chatsOwnLatestRuns } from '@/cloud-chats/cloud-delegation-cards';
import { isUnrefableTimeout, loadingKeys } from './hydration';
import { hasPendingTrackedPlanReview } from './plan-utils';
import { chatScopeKey } from './revisioned-sync';
import { isStaleChatCatchUpRunning } from './stale-catch-up';
import { tryChatStoreApi } from './store-ref';
import type { ChatState } from './state';
import type { ChatTab, WorktreeChatState } from './types';

export type EvictedSubagentRoot = NonNullable<ChatTab['evictedSubagentRoot']>;

export const CHAT_TRANSCRIPT_HIDDEN_TAB_ALLOWANCE = 4;

export const CHAT_TRANSCRIPT_RESIDENCY_SWEEP_DELAY_MS = 500;

export type ChatTranscriptViewRef = ChatInterestChatRef;

export interface ChatTranscriptResidencyInterest {
  readonly focused: readonly ChatInterestChatRef[];
  readonly warm: readonly ChatInterestChatRef[];
}

export interface ChatTranscriptResidencyHost {
  currentInterest(): ChatTranscriptResidencyInterest | null;
  subscribeInterest(listener: () => void): () => void;
  now(): number;
}

export type ChatTranscriptResidencyState = Pick<
  ChatState,
  | 'selectedWorktree'
  | 'worktreeChats'
  | 'chatStateSync'
  | 'pendingQuestions'
  | 'pendingApprovals'
  | 'pendingPlanExits'
>;

function viewKey(ref: ChatTranscriptViewRef): string {
  return `${ref.projectId}/${ref.worktreeId}\u0000${ref.chatId}`;
}

const retainedViews = new Map<string, number>();
const recentChatsByScope = new Map<string, Map<string, number>>();

let currentNow: () => number = () => Date.now();
let activeHost: ChatTranscriptResidencyHost | undefined;
let runningReferences = 0;
let runningGeneration = 0;
let pendingSweepTimer: ReturnType<typeof setTimeout> | null = null;
let applyingEviction = false;
let unsubscribeStore: (() => void) | undefined;
let unsubscribeInterest: (() => void) | undefined;

interface ResidentCandidate {
  chatId: string;
  tabIndex: number;
  lastShownAt: number;
}

function touch(ref: ChatTranscriptViewRef, at = currentNow()): void {
  const scopeKey = chatScopeKey(ref.projectId, ref.worktreeId);
  const scopeRecency =
    recentChatsByScope.get(scopeKey) ?? new Map<string, number>();
  scopeRecency.set(ref.chatId, at);
  recentChatsByScope.set(scopeKey, scopeRecency);
}

function scopeParts(scopeKey: string):
  | {
      projectId: string;
      worktreeId: string;
    }
  | undefined {
  const separator = scopeKey.indexOf('/');
  if (separator < 0) return undefined;
  return {
    projectId: scopeKey.slice(0, separator),
    worktreeId: scopeKey.slice(separator + 1),
  };
}

function staleCatchUpTarget(
  state: ChatTranscriptResidencyState,
  scopeKey: string,
  chatId: string,
): ChatInterestChatRef | undefined {
  const selected = state.selectedWorktree;
  if (
    selected &&
    chatScopeKey(selected.projectId, selected.worktreeId) === scopeKey
  ) {
    return { ...selected, chatId };
  }
  const parts = scopeParts(scopeKey);
  return parts ? { ...parts, chatId } : undefined;
}

function isResident(tab: ChatTab): boolean {
  return tab.kind !== 'file' && tab.messages.length > 0;
}

function visibleChatIds(
  scopeKey: string,
  scope: WorktreeChatState,
  currentInterest: ChatTranscriptResidencyInterest | null,
): Set<string> {
  const visible = new Set<string>();
  if (scope.activeTabId) visible.add(scope.activeTabId);
  for (const ref of [
    ...(currentInterest?.focused ?? []),
    ...(currentInterest?.warm ?? []),
  ]) {
    if (chatScopeKey(ref.projectId, ref.worktreeId) === scopeKey) {
      visible.add(ref.chatId);
    }
  }
  for (const tab of scope.tabs) {
    if ((retainedViews.get(`${scopeKey}\u0000${tab.id}`) ?? 0) > 0)
      visible.add(tab.id);
  }
  return visible;
}

function pruneRecency(worktreeChats: ChatState['worktreeChats']): void {
  Array.from(recentChatsByScope.entries()).forEach(
    ([scopeKey, scopeRecency]) => {
      const scope = worktreeChats[scopeKey];
      if (!scope) {
        recentChatsByScope.delete(scopeKey);
        return;
      }
      const currentIds = new Set(scope.tabs.map((tab) => tab.id));
      Array.from(scopeRecency.keys()).forEach((chatId) => {
        if (!currentIds.has(chatId)) scopeRecency.delete(chatId);
      });
      if (scopeRecency.size === 0) recentChatsByScope.delete(scopeKey);
    },
  );
}

function touchFocusedRefs(host: ChatTranscriptResidencyHost): void {
  const focused = host.currentInterest()?.focused ?? [];
  const at = host.now();
  currentNow = (): number => host.now();
  for (const ref of focused) touch(ref, at);
}

function touchSelectedActiveTab(
  state: ChatTranscriptResidencyState,
  host: ChatTranscriptResidencyHost,
): void {
  const selected = state.selectedWorktree;
  if (!selected) return;
  const scopeKey = chatScopeKey(selected.projectId, selected.worktreeId);
  const activeTabId = state.worktreeChats[scopeKey]?.activeTabId;
  if (!activeTabId) return;
  currentNow = (): number => host.now();
  touch({ ...selected, chatId: activeTabId }, host.now());
}

function clearPendingSweep(): void {
  if (pendingSweepTimer === null) return;
  clearTimeout(pendingSweepTimer);
  pendingSweepTimer = null;
}

function stopResidency(): void {
  clearPendingSweep();
  unsubscribeStore?.();
  unsubscribeInterest?.();
  unsubscribeStore = undefined;
  unsubscribeInterest = undefined;
  activeHost = undefined;
}

function scheduleSweep(): void {
  if (activeHost === undefined || pendingSweepTimer !== null) return;
  pendingSweepTimer = setTimeout(() => {
    pendingSweepTimer = null;
    const host = activeHost;
    if (host !== undefined) sweepChatTranscriptResidency(host);
  }, CHAT_TRANSCRIPT_RESIDENCY_SWEEP_DELAY_MS);
  if (isUnrefableTimeout(pendingSweepTimer)) pendingSweepTimer.unref();
}

export function retainChatTranscriptView(
  ref: ChatTranscriptViewRef,
): () => void {
  const key = viewKey(ref);
  retainedViews.set(key, (retainedViews.get(key) ?? 0) + 1);
  touch(ref);
  let released = false;
  return (): void => {
    if (released) return;
    released = true;
    touch(ref);
    const count = (retainedViews.get(key) ?? 0) - 1;
    if (count > 0) retainedViews.set(key, count);
    else retainedViews.delete(key);
  };
}

export function isChatTranscriptViewRetained(
  ref: ChatTranscriptViewRef,
): boolean {
  return (retainedViews.get(viewKey(ref)) ?? 0) > 0;
}

export function isChatTranscriptPinnedByState(
  state: ChatTranscriptResidencyState,
  scopeKey: string,
  tab: ChatTab,
): boolean {
  if (
    tab.kind === 'file' ||
    tab.status === 'streaming' ||
    loadedSubagentSummary(tab.messages).live > 0 ||
    tab.claudeTerminal?.turnState === 'running' ||
    tab.pendingTurn !== undefined ||
    (tab.pendingUserMessages?.length ?? 0) > 0 ||
    tab.pendingQueueDispatch !== undefined ||
    (tab.pendingQueueMessages?.length ?? 0) > 0 ||
    tab.queuedMessages.length > 0 ||
    tab.editingQueuedMessageIndex !== undefined ||
    tab.pendingQueuedMessageEditId !== undefined ||
    tab.queuedHookPlaceholder === true ||
    tab.pendingPlanExit !== undefined ||
    hasPendingTrackedPlanReview(tab) ||
    tab.unread === true ||
    tab.pendingInitialCreation === true ||
    tab.provisionalFirstSend !== undefined ||
    tab.sendingLease !== undefined ||
    tab.cancelRequestedByUser === true ||
    tab.forceQueuedMessageCancelPending === true ||
    tab.stoppedTurnResume !== undefined
  ) {
    return true;
  }

  const pendingQuestion = Object.values(state.pendingQuestions).some(
    (question) =>
      question.answeredAt === undefined &&
      question.chatId === tab.id &&
      chatScopeKey(question.projectId, question.worktreeId) === scopeKey,
  );
  if (pendingQuestion) return true;

  const pendingApproval = Object.values(state.pendingApprovals).some(
    (approval) =>
      approval.chatId === tab.id &&
      chatScopeKey(approval.projectId, approval.worktreeId) === scopeKey,
  );
  if (pendingApproval) return true;

  const pendingPlanExit = Object.values(state.pendingPlanExits).some(
    (exit) =>
      exit.chatId === tab.id &&
      chatScopeKey(exit.projectId, exit.worktreeId) === scopeKey,
  );
  if (pendingPlanExit) return true;

  const catchUpTarget = staleCatchUpTarget(state, scopeKey, tab.id);
  return (
    catchUpTarget !== undefined && isStaleChatCatchUpRunning(catchUpTarget)
  );
}

export function ownDelegationRunsOf(
  tab: ChatTab,
): Readonly<Record<string, number>> {
  const loaded = chatsOwnLatestRuns(tab.messages);
  const saved =
    tab.transcriptLoaded === false
      ? tab.evictedSubagentRoot?.ownDelegationRuns
      : undefined;
  if (saved === undefined) return loaded;
  const merged: Record<string, number> = { ...saved };
  for (const [id, run] of Object.entries(loaded))
    merged[id] = Math.max(merged[id] ?? 0, run);
  return merged;
}

export function subagentRootSummary(
  tab: ChatTab,
  backgroundStatusFor?: Parameters<typeof loadedSubagentSummary>[1],
): EvictedSubagentRoot {
  const native = loadedSubagentSummary(tab.messages, backgroundStatusFor);
  const launches = hasWorkflowLaunches(tab.messages);
  const locations = launches ? collectWorkflowRunLocations(tab.messages) : [];
  const saved =
    tab.transcriptLoaded === false ? tab.evictedSubagentRoot : undefined;
  if (!saved) {
    return {
      native,
      hasWorkflowLaunches: launches,
      workflowLocations: locations,
    };
  }
  const savedRunIds = new Set(saved.workflowLocations.map((run) => run.runId));
  const times = [saved.native.lastActivityAt, native.lastActivityAt].filter(
    (time): time is number => time !== undefined,
  );
  return {
    native: {
      hasNativeAgentBlocks:
        saved.native.hasNativeAgentBlocks || native.hasNativeAgentBlocks,
      total: saved.native.total + native.total,
      live: saved.native.live + native.live,
      ...(times.length > 0 ? { lastActivityAt: Math.max(...times) } : {}),
    },
    hasWorkflowLaunches: saved.hasWorkflowLaunches || launches,
    workflowLocations: [
      ...saved.workflowLocations,
      ...locations.filter((run) => !savedRunIds.has(run.runId)),
    ],
  };
}

export function evictChatTabTranscript(tab: ChatTab): ChatTab {
  const evicted: ChatTab = {
    ...tab,
    messages: [],
    transcriptLoaded: false,
  };
  delete evicted.transcriptWindow;
  if (tab.transcript !== undefined) {
    evicted.currentTodos = tab.transcript.todos;
    evicted.currentTaskTodos = tab.transcript.taskTodos;
  } else {
    delete evicted.currentTodos;
    delete evicted.currentTaskTodos;
  }
  delete evicted.evictedSubagentRoot;
  const summary = subagentRootSummary(tab);
  const ownDelegationRuns = ownDelegationRunsOf(tab);
  const hasOwnDelegates = Object.keys(ownDelegationRuns).length > 0;
  if (
    summary.native.hasNativeAgentBlocks ||
    summary.hasWorkflowLaunches ||
    hasOwnDelegates
  ) {
    evicted.evictedSubagentRoot = {
      ...summary,
      ...(hasOwnDelegates ? { ownDelegationRuns } : {}),
    };
  }
  return evicted;
}

export function sweepChatTranscriptResidency(
  host?: ChatTranscriptResidencyHost,
): string[] {
  const api = tryChatStoreApi();
  if (!api) return [];
  const state = api.getState();
  pruneRecency(state.worktreeChats);

  const selected = state.selectedWorktree;
  if (!selected) {
    return [];
  }
  const scopeKey = chatScopeKey(selected.projectId, selected.worktreeId);
  const scope = state.worktreeChats[scopeKey];
  if (
    !scope ||
    state.chatStateSync[scopeKey]?.phase !== 'live' ||
    loadingKeys.has(scopeKey)
  ) {
    return [];
  }

  const effectiveHost = host ?? activeHost;
  const at = effectiveHost?.now() ?? Date.now();
  if (effectiveHost !== undefined)
    currentNow = (): number => effectiveHost.now();
  const currentInterest = effectiveHost?.currentInterest() ?? null;
  const visible = visibleChatIds(scopeKey, scope, currentInterest);
  const scopeRecency =
    recentChatsByScope.get(scopeKey) ?? new Map<string, number>();
  recentChatsByScope.set(scopeKey, scopeRecency);
  for (const tab of scope.tabs) {
    if (visible.has(tab.id)) {
      touch({ ...selected, chatId: tab.id }, at);
    }
  }

  const candidates: ResidentCandidate[] = [];
  scope.tabs.forEach((tab, tabIndex) => {
    if (
      isResident(tab) &&
      !visible.has(tab.id) &&
      !isChatTranscriptPinnedByState(state, scopeKey, tab)
    ) {
      candidates.push({
        chatId: tab.id,
        tabIndex,
        lastShownAt: scopeRecency.get(tab.id) ?? 0,
      });
    }
  });
  candidates.sort(
    (left, right) =>
      right.lastShownAt - left.lastShownAt || right.tabIndex - left.tabIndex,
  );
  const toEvict = new Set(
    candidates
      .slice(CHAT_TRANSCRIPT_HIDDEN_TAB_ALLOWANCE)
      .map((candidate) => candidate.chatId),
  );

  const evictedIds: string[] = [];
  applyingEviction = true;
  try {
    api.setState((currentState) => {
      const currentSelected = currentState.selectedWorktree;
      const currentScope = currentState.worktreeChats[scopeKey];
      if (
        !currentSelected ||
        chatScopeKey(currentSelected.projectId, currentSelected.worktreeId) !==
          scopeKey ||
        currentScope !== scope
      ) {
        return currentState;
      }
      const visibleNow = visibleChatIds(
        scopeKey,
        currentScope,
        effectiveHost?.currentInterest() ?? null,
      );
      const nextTabs = currentScope.tabs.map((tab) => {
        if (
          !toEvict.has(tab.id) ||
          !isResident(tab) ||
          visibleNow.has(tab.id) ||
          isChatTranscriptPinnedByState(currentState, scopeKey, tab)
        ) {
          return tab;
        }
        evictedIds.push(tab.id);
        return evictChatTabTranscript(tab);
      });
      if (evictedIds.length === 0) return currentState;
      return {
        worktreeChats: {
          ...currentState.worktreeChats,
          [scopeKey]: { ...currentScope, tabs: nextTabs },
        },
      };
    });
  } finally {
    applyingEviction = false;
  }

  for (const chatId of evictedIds) scopeRecency.delete(chatId);
  if (scopeRecency.size === 0) recentChatsByScope.delete(scopeKey);
  return evictedIds;
}

export function startChatTranscriptResidency(
  host: ChatTranscriptResidencyHost,
): () => void {
  const api = tryChatStoreApi();
  if (!api) return (): void => undefined;
  runningReferences += 1;
  if (runningReferences === 1) {
    runningGeneration += 1;
    const generation = runningGeneration;
    activeHost = host;
    currentNow = (): number => host.now();
    unsubscribeStore = api.subscribe((state, previous) => {
      if (generation !== runningGeneration || applyingEviction) return;
      const selectedWorktreeChanged =
        state.selectedWorktree !== previous.selectedWorktree;
      const selected = state.selectedWorktree;
      const previousSelected = previous.selectedWorktree;
      const selectedScopeKey = selected
        ? chatScopeKey(selected.projectId, selected.worktreeId)
        : undefined;
      const previousSelectedScopeKey = previousSelected
        ? chatScopeKey(previousSelected.projectId, previousSelected.worktreeId)
        : undefined;
      const selectedScope = selectedScopeKey
        ? state.worktreeChats[selectedScopeKey]
        : undefined;
      const previousSelectedScope = previousSelectedScopeKey
        ? previous.worktreeChats[previousSelectedScopeKey]
        : undefined;
      const selectedScopeChanged =
        selectedScopeKey !== previousSelectedScopeKey ||
        selectedScope !== previousSelectedScope;
      const pendingRecordsChanged =
        state.pendingQuestions !== previous.pendingQuestions ||
        state.pendingApprovals !== previous.pendingApprovals ||
        state.pendingPlanExits !== previous.pendingPlanExits;

      if (
        selectedWorktreeChanged ||
        selectedScopeChanged ||
        pendingRecordsChanged
      ) {
        if (
          selectedWorktreeChanged ||
          selectedScope?.activeTabId !== previousSelectedScope?.activeTabId
        ) {
          touchSelectedActiveTab(state, host);
        }
        scheduleSweep();
      }
    });
    unsubscribeInterest = host.subscribeInterest(() => {
      if (generation !== runningGeneration) return;
      touchFocusedRefs(host);
      scheduleSweep();
    });
    scheduleSweep();
  }

  const generation = runningGeneration;
  let disposed = false;
  return (): void => {
    if (disposed) return;
    disposed = true;
    if (generation !== runningGeneration) return;
    runningReferences = Math.max(0, runningReferences - 1);
    if (runningReferences === 0) stopResidency();
  };
}
