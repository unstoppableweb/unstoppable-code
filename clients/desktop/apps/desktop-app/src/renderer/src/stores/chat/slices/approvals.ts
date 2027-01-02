import {
  canReceiveWorktreeChatActivity,
  isSyntheticChatTarget,
} from '../surface';
import {
  ensureHydratedAndReplayPendingEvents,
  hydratedKeys,
  recordWorktreeChatTouch,
  pendingEagerChatCreation,
} from '../hydration';
import { worktreeKey } from '../utils';
import { pauseOpenTurnTimer, resumePausedTurnTimer } from '../event-transforms';
import type { StateCreator } from 'zustand';
import type {
  ApprovalMode,
  ApprovalRequestEvent,
  ApprovalsApi,
  HookChatTabStartedEvent,
  HookChatQueuedMessage,
} from '@canopy/desktop-shared/types';
import type { ChatTab } from '../types';
import type { ChatState, ChatApprovalsSlice } from '../state';
import {
  approvalDefaultCacheKey,
  confirmFirstChatMode,
  getApprovalDefaultsGeneration,
  isNarrowerApprovalMode,
  recordPendingFirstChatPick,
  savedChatMode,
} from '../approval-defaults';
import {
  inFlightTabCreation,
  pendingTabCreation,
} from '../pending-tab-creation';
import { pendingQueuedHookEdits } from '../queued-hook-edits';
import {
  codexSpeedFields,
  hasPendingLocalCodexSpeedWrite,
  tabRequestedCodexSpeed,
} from '../codex-speed';
import { APPROVAL_MODES } from '@canopy/protocol/approval-policy';
import { isWebCoreScope } from '@/lib/chat-authority';
import { PIPELINE_EDITOR_PROJECT_ID } from '@canopy/desktop-shared/types';
import { isPairedComputerId } from '@canopy/protocol/authority-qualified-id';
import { reportClientAppError } from '@canopy/desktop-instrumentation/client';
import { trackProductEvent } from '@canopy/ui-app/product-events';
import {
  chatBackendFor,
  isCapabilityUnavailable,
  type ChatBackendScope,
} from '../backend';
import { dispatchPairedApprovalResponse } from '../paired-computer';
import type { PairedFenceToken } from '../paired-computer/account-generation';

function waitingForHook(tab: ChatTab): boolean {
  return tab.queuedHookPlaceholder === true && !tab.queuedHookChatCreated;
}

function mergeQueuedApproval(
  tab: ChatTab,
  status: Pick<HookChatQueuedMessage, 'queueId' | 'statusOrder' | 'reason'> & {
    approvalMode?: ApprovalMode;
  },
): ChatTab {
  if (
    !waitingForHook(tab) ||
    !tab.queuedMessages.some(
      (row) => row.queuedHookQueueId === status.queueId,
    ) ||
    (tab.queuedHookStatusOrder !== undefined &&
      (status.statusOrder === undefined ||
        status.statusOrder <= tab.queuedHookStatusOrder))
  )
    return tab;
  return {
    ...tab,
    queuedHookStatusOrder: status.statusOrder,
    approvalMode: status.approvalMode,
    queuedMessages: tab.queuedMessages.map((row) =>
      row.queuedHookQueueId === status.queueId
        ? { ...row, reason: status.reason }
        : row,
    ),
  };
}

export function refreshQueuedHookStatus(
  tab: ChatTab,
  event: HookChatTabStartedEvent,
  replay?: {
    snapshot: ChatTab;
    get: () => ChatState;
    pendingPlan: boolean;
    pendingModel?: boolean;
  },
): ChatTab {
  const message = event.queuedMessage;
  if (
    !message ||
    !waitingForHook(tab) ||
    tab.id !== event.chatId ||
    !tab.queuedMessages.some((row) => row.queuedHookQueueId === message.queueId)
  )
    return tab;
  const merged = mergeQueuedApproval(tab, {
    ...message,
    approvalMode: event.tab.approvalMode,
  });
  const refreshed =
    merged === tab
      ? tab
      : {
          ...merged,
          queuedMessages: merged.queuedMessages.map((row) =>
            row.queuedHookQueueId === message.queueId
              ? { ...row, forceLocked: message.forceLocked }
              : row,
          ),
        };
  if (!replay || event.queuedHookStatusOnly) return refreshed;
  const { snapshot, pendingModel } = replay;
  const pending = pendingQueuedHookEdits(
    replay.get,
    `${worktreeKey(event)}/${event.chatId}`,
  );
  const keepSpeed =
    pendingModel ||
    hasPendingLocalCodexSpeedWrite(
      event.projectId,
      event.worktreeId,
      event.chatId,
    );
  const keepThinking = pendingModel || pending?.thinkingLevel;
  const setup = pendingModel ? tab : snapshot;
  return {
    ...refreshed,
    planMode: replay.pendingPlan ? tab.planMode : snapshot.planMode,
    interfaceMode: pending?.interfaceMode
      ? tab.interfaceMode
      : setup.interfaceMode,
    model: setup.model,
    providerType: setup.providerType,
    executionHarness: setup.executionHarness,
    thinkingLevel: keepThinking ? tab.thinkingLevel : snapshot.thinkingLevel,
    thinkingLevelExplicit: keepThinking
      ? tab.thinkingLevelExplicit
      : snapshot.thinkingLevelExplicit,
    modelConfig: pendingModel
      ? tab.modelConfig
      : {
          ...snapshot.modelConfig,
          ...(keepThinking ? { thinkingLevel: tab.thinkingLevel } : {}),
          ...(keepSpeed ? codexSpeedFields(tabRequestedCodexSpeed(tab)) : {}),
        },
    fastModeExplicit: keepSpeed
      ? tab.fastModeExplicit
      : snapshot.fastModeExplicit,
    codexFastModeEnabled: keepSpeed
      ? tab.codexFastModeEnabled
      : snapshot.codexFastModeEnabled,
    pluginSelections: pending?.pluginSelections
      ? tab.pluginSelections
      : snapshot.pluginSelections,
    deferredToolsAllowed: pending?.deferredToolsAllowed
      ? tab.deferredToolsAllowed
      : snapshot.deferredToolsAllowed,
  };
}

function refreshedApproval(
  state: ChatState,
  live: ApprovalRequestEvent,
): Partial<ChatState> {
  const current = state.pendingApprovals[live.requestId];
  if (
    !current ||
    (current.policyRevision ?? -1) > (live.policyRevision ?? -1)
  ) {
    return {};
  }
  return {
    pendingApprovals: { ...state.pendingApprovals, [live.requestId]: live },
  };
}

async function liveApprovalEvent(
  scope: ChatBackendScope,
  requestId: string,
): Promise<ApprovalRequestEvent | 'unread' | undefined> {
  try {
    return (await chatBackendFor(scope).approvals.pendingRequests(scope)).find(
      (event) => event.requestId === requestId,
    );
  } catch (cause) {
    reportClientAppError(cause);
    return 'unread';
  }
}

interface InFlightApprovalDefaultFetch {
  generation: number;
  forceFresh: boolean;
  promise?: Promise<ApprovalMode>;
}

const inFlightApprovalDefaultFetches = new Map<
  string,
  InFlightApprovalDefaultFetch
>();
interface ApprovalModeChain {
  restoreReason?: () => void;
  mode: ApprovalMode;
  tail: Promise<void>;
  waiters: Array<(outcome: Promise<void>) => void>;
}
const approvalModeTransitions = new Map<string, ApprovalModeChain>();

function approvalModeTransitionKey(
  projectId: string,
  worktreeId: string,
  chatId: string,
): string {
  return `${projectId}/${worktreeId}/${chatId}`;
}

export function pendingApprovalModeTransitions(
  projectId: string,
  worktreeId: string,
  chatId: string,
): Promise<void> | undefined {
  const transitionKey = approvalModeTransitionKey(
    projectId,
    worktreeId,
    chatId,
  );
  const chain = approvalModeTransitions.get(transitionKey);
  if (!chain) return undefined;
  return new Promise<void>((resolve) => {
    chain.waiters.push(resolve);
  });
}

function approvalTimerOwnerId(pending: ApprovalRequestEvent): string {
  return pending.timerPauseOwnerId ?? `approval:${pending.requestId}`;
}

function resumeApprovalTurnTimer(
  state: ChatState,
  pending: ApprovalRequestEvent | undefined,
): ChatState['worktreeChats'] {
  if (!pending) return state.worktreeChats;
  const key = `${pending.projectId}/${pending.worktreeId}`;
  const wc = state.worktreeChats[key];
  if (!wc) return state.worktreeChats;

  const resumedAt = Date.now();
  let tabsChanged = false;
  const tabs = wc.tabs.map((tab) => {
    if (tab.id !== pending.chatId) return tab;
    const resumedMessages = resumePausedTurnTimer(
      tab.messages,
      resumedAt,
      approvalTimerOwnerId(pending),
    );
    if (resumedMessages === tab.messages) return tab;
    tabsChanged = true;
    return { ...tab, messages: resumedMessages };
  });
  if (!tabsChanged) return state.worktreeChats;
  return { ...state.worktreeChats, [key]: { ...wc, tabs } };
}

export const createApprovalsSlice: StateCreator<
  ChatState,
  [],
  [],
  ChatApprovalsSlice
> = (set, get) => ({
  pendingApprovals: {},
  approvalDefaultsCache: {},

  handleApprovalRequest: (event): void => {
    if (event.surface === 'non-chat') return;
    const key = `${event.projectId}/${event.worktreeId}`;
    if (!canReceiveWorktreeChatActivity(event.projectId, event.worktreeId)) {
      void chatBackendFor(event)
        .approvals.dismiss({
          requestId: event.requestId,
          projectId: event.projectId,
          worktreeId: event.worktreeId,
          chatId: event.chatId,
        })
        .catch(() => undefined);
      return;
    }

    recordWorktreeChatTouch(key);
    set((state) => {
      const currentWc = state.worktreeChats[key];
      let nextWorktreeChats = state.worktreeChats;

      if (currentWc) {
        const now = Date.now();
        let tabsChanged = false;
        const tabs = currentWc.tabs.map((tab) => {
          if (tab.id !== event.chatId) return tab;
          const pausedMessages = pauseOpenTurnTimer(
            tab.messages,
            now,
            approvalTimerOwnerId(event),
          );
          if (pausedMessages === tab.messages) return tab;
          tabsChanged = true;
          return { ...tab, messages: pausedMessages };
        });
        if (tabsChanged) {
          nextWorktreeChats = {
            ...state.worktreeChats,
            [key]: { ...currentWc, tabs },
          };
        }
      }

      return {
        worktreeChats: nextWorktreeChats,
        pendingApprovals: {
          ...state.pendingApprovals,
          [event.requestId]: event,
        },
      };
    });
    if (
      !hydratedKeys.has(key) &&
      !isSyntheticChatTarget(event.projectId, event.worktreeId) &&
      !isPairedComputerId(event.projectId)
    ) {
      ensureHydratedAndReplayPendingEvents(event.projectId, event.worktreeId);
    }
  },

  handleApprovalCancelled: (requestId): void => {
    const pending = get().pendingApprovals[requestId];
    if (!pending) {
      return;
    }
    set((state) => {
      const nextPendingApprovals = { ...state.pendingApprovals };
      delete nextPendingApprovals[requestId];
      return {
        pendingApprovals: nextPendingApprovals,
        worktreeChats: resumeApprovalTurnTimer(state, pending),
      };
    });
  },

  handleApprovalAutoResolved: (event): void => {
    const pending = get().pendingApprovals[event.requestId];
    set((state) => {
      const nextPendingApprovals = { ...state.pendingApprovals };
      delete nextPendingApprovals[event.requestId];

      let worktreeChats = resumeApprovalTurnTimer(state, pending);

      const message = event.resolutionMessage;
      if (message) {
        const key = `${event.projectId}/${event.worktreeId}`;
        const wc = worktreeChats[key];
        if (wc) {
          let tabsChanged = false;
          const tabs = wc.tabs.map((tab) => {
            if (tab.id !== event.chatId) return tab;
            if (tab.messages.some((existing) => existing.id === message.id)) {
              return tab;
            }
            tabsChanged = true;
            return { ...tab, messages: [...tab.messages, message] };
          });
          if (tabsChanged) {
            worktreeChats = { ...worktreeChats, [key]: { ...wc, tabs } };
          }
        }
      }

      return { pendingApprovals: nextPendingApprovals, worktreeChats };
    });
  },

  respondToApproval: async (
    requestId,
    decision,
    pairedFence,
  ): Promise<void> => {
    const pending = get().pendingApprovals[requestId];
    if (!pending) {
      return;
    }
    const paired = isPairedComputerId(pending.projectId);
    const fence: PairedFenceToken | undefined = paired
      ? pairedFence
      : undefined;
    if (
      paired &&
      (fence === undefined ||
        (decision.behavior === 'allow' &&
          (pending.secretInput !== undefined ||
            pending.details.kind === 'browser-file-request')))
    )
      return;
    const request = {
      requestId,
      projectId: pending.projectId,
      worktreeId: pending.worktreeId,
      chatId: pending.chatId,
      decision,
      ...(pending.policyRevision !== undefined
        ? { policyRevision: pending.policyRevision }
        : {}),
    };
    let resolved: boolean;
    try {
      resolved =
        fence !== undefined
          ? await dispatchPairedApprovalResponse(fence, request)
          : await chatBackendFor(pending).approvals.respond(request);
    } catch (error) {
      if (fence !== undefined)
        void import('../paired-call-timeout').then((timeouts) =>
          timeouts.isPairedCallTimeout(error)
            ? timeouts.showUnconfirmedPairedChange(fence, pending)
            : undefined,
        );
      return;
    }
    if (resolved)
      trackProductEvent('Tool request answered', {
        decision: decision.behavior,
        request_kind: pending.details.kind,
        secret_input: pending.secretInput !== undefined,
        paired_computer: paired,
      });
    if (!resolved) {
      const live = await liveApprovalEvent(pending, requestId);
      if (live === 'unread' && fence !== undefined) return;
      if (live !== undefined && live !== 'unread') {
        set((state) => refreshedApproval(state, live));
        return;
      }
    }
    set((state) => {
      const nextPendingApprovals = { ...state.pendingApprovals };
      delete nextPendingApprovals[requestId];
      return {
        pendingApprovals: nextPendingApprovals,
        worktreeChats: resolved
          ? resumeApprovalTurnTimer(state, pending)
          : state.worktreeChats,
      };
    });
  },

  respondToSecretApproval: async (
    requestId,
    bindingId,
    secret,
  ): Promise<void> => {
    const pending = get().pendingApprovals[requestId];
    if (!pending || pending.secretInput?.bindingId !== bindingId) return;
    let resolved: boolean;
    try {
      resolved = await chatBackendFor(pending).approvals.respondSecretInput({
        requestId,
        projectId: pending.projectId,
        worktreeId: pending.worktreeId,
        chatId: pending.chatId,
        bindingId,
        secret,
        ...(pending.policyRevision !== undefined
          ? { policyRevision: pending.policyRevision }
          : {}),
      });
    } catch (cause) {
      reportClientAppError(cause);
      return;
    }
    if (!resolved) return;
    trackProductEvent('Tool request answered', {
      decision: 'allow',
      request_kind: pending.details.kind,
      secret_input: true,
      paired_computer: false,
    });
    set((state) => {
      const nextPendingApprovals = { ...state.pendingApprovals };
      delete nextPendingApprovals[requestId];
      return {
        pendingApprovals: nextPendingApprovals,
        worktreeChats: resumeApprovalTurnTimer(state, pending),
      };
    });
  },

  dismissApproval: async (requestId): Promise<void> => {
    const pending = get().pendingApprovals[requestId];
    if (!pending) {
      return;
    }
    let resolved: boolean;
    try {
      resolved = await chatBackendFor(pending).approvals.dismiss({
        requestId,
        projectId: pending.projectId,
        worktreeId: pending.worktreeId,
        chatId: pending.chatId,
      });
    } catch {
      return;
    }
    if (!resolved) {
      const live = await liveApprovalEvent(pending, requestId);
      if (live !== undefined && live !== 'unread') {
        set((state) => refreshedApproval(state, live));
        return;
      }
    }
    set((state) => {
      const nextPendingApprovals = { ...state.pendingApprovals };
      delete nextPendingApprovals[requestId];
      return {
        pendingApprovals: nextPendingApprovals,
        worktreeChats: resolved
          ? resumeApprovalTurnTimer(state, pending)
          : state.worktreeChats,
      };
    });
  },

  handleApprovalRuleAdded: (event): void => {
    const key = `${event.projectId}/${event.worktreeId}`;
    set((state) => {
      const wc = state.worktreeChats[key];
      if (!wc) return state;
      const updatedTabs = wc.tabs.map((tab) =>
        tab.id === event.chatId
          ? tab.sessionApprovalRules?.some(
              (existingRule) => existingRule.id === event.rule.id,
            )
            ? tab
            : {
                ...tab,
                sessionApprovalRules: [
                  ...(tab.sessionApprovalRules ?? []),
                  event.rule,
                ],
              }
          : tab,
      );
      const updated = { ...wc, tabs: updatedTabs };
      return {
        worktreeChats: { ...state.worktreeChats, [key]: updated },
      };
    });
  },

  setTabApprovalMode: async (target, mode, source): Promise<void> => {
    const sel = target
      ? { projectId: target.projectId, worktreeId: target.worktreeId }
      : get().selectedWorktree;
    if (!sel) return;

    const key = worktreeKey(sel);
    const wc = get().worktreeChats[key];
    if (!wc) return;

    const chatId = target ? target.chatId : wc.activeTabId;
    const tab = wc.tabs.find((t) => t.id === chatId);
    if (!tab) return;
    if (tab.kind === 'file') return;

    const pendingPick =
      source !== 'restore' &&
      !isWebCoreScope(sel.projectId) &&
      sel.projectId !== PIPELINE_EDITOR_PROJECT_ID &&
      !isPairedComputerId(sel.projectId) &&
      recordPendingFirstChatPick(sel, chatId, mode, get());
    const shownBeforeSaving =
      pendingPick || tab.approvalModeProvisional === true;
    if (shownBeforeSaving) {
      set((state) => {
        const currentWc = state.worktreeChats[key];
        if (!currentWc) return state;
        return {
          worktreeChats: {
            ...state.worktreeChats,
            [key]: {
              ...currentWc,
              tabs: currentWc.tabs.map((entry) =>
                entry.id === chatId && entry.kind !== 'file'
                  ? {
                      ...entry,
                      approvalMode: mode,
                      approvalModeProvisional: undefined,
                    }
                  : entry,
              ),
            },
          },
        };
      });
    }

    const transitionKey = approvalModeTransitionKey(
      sel.projectId,
      sel.worktreeId,
      chatId,
    );
    const previous = approvalModeTransitions.get(transitionKey);
    if (source === 'restore' && previous) return;
    const waitingForCreation =
      pendingPick ||
      tab.pendingInitialCreation === true ||
      inFlightTabCreation(sel.projectId, sel.worktreeId, chatId) !== undefined;
    const orderedHook =
      waitingForHook(tab) && tab.queuedHookStatusOrder !== undefined;
    const chain: ApprovalModeChain =
      previous && !orderedHook
        ? previous
        : {
            mode,
            tail: Promise.resolve(),
            waiters: previous?.waiters ?? [],
            restoreReason: previous?.restoreReason,
          };
    const isCurrent = (): boolean =>
      approvalModeTransitions.get(transitionKey) === chain;
    const isLatest = (): boolean => isCurrent() && chain.tail === transition;
    const untilChatCreated = async (): Promise<void> => {
      const creation = pendingTabCreation(
        sel.projectId,
        sel.worktreeId,
        chatId,
      );
      if (creation && (await creation) !== 'accepted')
        throw new Error('Cannot update a chat that was not created.');
    };
    const transition: Promise<void> = chain.tail
      .catch(() => undefined)
      .then(async (): Promise<void> => {
        if (orderedHook) {
          const latest = approvalModeTransitions.get(transitionKey);
          if (
            !latest ||
            (latest !== chain &&
              APPROVAL_MODES.indexOf(mode) >=
                APPROVAL_MODES.indexOf(latest.mode))
          )
            return;
        } else {
          if (!isCurrent()) return;
          const eagerCreation = pendingEagerChatCreation({ ...sel, chatId });
          if (eagerCreation && !(await eagerCreation)) {
            throw new Error('Cannot update a chat that was not created.');
          }
          await untilChatCreated();
          if (!isCurrent()) return;
        }
        if (source === 'restore') mode = 'ask';
        if ((waitingForCreation || source === 'restore') && !isLatest()) return;
        const currentTab = get().worktreeChats[key]?.tabs.find(
          (entry) => entry.id === chatId,
        );
        if (!currentTab || currentTab.kind === 'file') return;
        const previousMode = currentTab.approvalMode;

        const updateTab = (update: (current: ChatTab) => ChatTab): void => {
          set((state) => {
            const currentWc = state.worktreeChats[key];
            if (!currentWc) return state;
            const latestTab = currentWc.tabs.find(
              (entry) => entry.id === chatId,
            );
            if (!latestTab || latestTab.kind === 'file') return state;
            const updated = update(latestTab);
            if (updated === latestTab) return state;
            const updatedTabs = currentWc.tabs.map((entry) =>
              entry === latestTab ? updated : entry,
            );
            const updatedWorktree = { ...currentWc, tabs: updatedTabs };
            return {
              worktreeChats: {
                ...state.worktreeChats,
                [key]: updatedWorktree,
              },
            };
          });
        };

        const waitingRow = orderedHook
          ? currentTab.queuedMessages.find((row) => row.queuedHookQueueId)
          : undefined;
        const timer = waitingRow
          ? setTimeout(() => {
              if (!isCurrent() || chain.restoreReason) return;
              const pending = {
                ...waitingRow,
                reason: 'Saving approval mode…',
              };
              const swap = (
                from: ChatTab['queuedMessages'][number],
                to: ChatTab['queuedMessages'][number],
              ): void =>
                updateTab((current) =>
                  current.queuedHookPlaceholder &&
                  current.queuedMessages.includes(from)
                    ? {
                        ...current,
                        queuedMessages: current.queuedMessages.map((row) =>
                          row === from ? to : row,
                        ),
                      }
                    : current,
                );
              chain.restoreReason = (): void => swap(pending, waitingRow);
              swap(waitingRow, pending);
            }, 500)
          : undefined;
        const saveMode = (): ReturnType<ApprovalsApi['setMode']> =>
          chatBackendFor(sel).approvals.setMode({
            projectId: sel.projectId,
            worktreeId: sel.worktreeId,
            chatId,
            mode,
            ...(previousMode ? { previousMode } : {}),
          });
        let hookCancelled = false;
        try {
          const reply = await saveMode();
          const committed = reply?.chatApprovalMode;
          if (committed && isCurrent()) {
            updateTab((current) =>
              waitingForHook(current)
                ? {
                    ...current,
                    queuedHookChatCreated: true,
                    approvalMode: committed,
                  }
                : current,
            );
            return;
          }
          const status = reply?.queuedHookStatus;
          if (status) {
            updateTab((current) => mergeQueuedApproval(current, status));
            return;
          }
          hookCancelled = reply !== undefined;
        } catch (error: unknown) {
          if (
            !isCurrent() ||
            (!waitingForHook(tab) && isCapabilityUnavailable(error))
          )
            return;
          const saved = savedChatMode(key, chatId);
          if (
            shownBeforeSaving &&
            isLatest() &&
            saved &&
            isNarrowerApprovalMode(saved, mode)
          )
            updateTab((current) =>
              current.approvalMode === mode
                ? { ...current, approvalMode: saved }
                : current,
            );
          throw error;
        } finally {
          if (timer !== undefined) clearTimeout(timer);
        }
        if (!isCurrent()) return;
        if (waitingForHook(tab)) {
          const latest = get().worktreeChats[key]?.tabs.find(
            (entry) => entry.id === chatId,
          );
          if (!latest) return;
          if (waitingForHook(latest)) {
            if (latest.queuedHookStatusOrder !== undefined) return;
          } else {
            if (!hookCancelled || latest.queuedHookChatCreated) return;
            await untilChatCreated();
            if (!isCurrent()) return;
            await saveMode();
            if (!isCurrent()) return;
          }
        }
        confirmFirstChatMode(key, chatId, mode);
        if ((!waitingForCreation && source !== 'restore') || isLatest())
          updateTab((current) => ({ ...current, approvalMode: mode }));
      });
    chain.tail = transition;
    approvalModeTransitions.set(transitionKey, chain);
    try {
      await transition;
    } finally {
      if (isLatest()) {
        approvalModeTransitions.delete(transitionKey);
        chain.restoreReason?.();
        for (const settle of chain.waiters.splice(0)) settle(transition);
      }
    }
  },

  fetchApprovalDefault: (
    projectId,
    worktreeId,
    options,
  ): Promise<ApprovalMode> => {
    const cacheKey = approvalDefaultCacheKey(projectId, worktreeId);
    const withFallback = async (
      result: Promise<ApprovalMode>,
    ): Promise<ApprovalMode> => {
      try {
        return await result;
      } catch {
        if (options?.rejectOnFailure) return result;
        return options?.forceFresh
          ? 'ask'
          : (get().approvalDefaultsCache[cacheKey] ?? 'ask');
      }
    };
    const generation = getApprovalDefaultsGeneration();
    const inFlight = inFlightApprovalDefaultFetches.get(cacheKey);
    if (
      options?.forceFresh !== true &&
      (inFlight?.forceFresh || inFlight?.generation === generation) &&
      inFlight.promise
    ) {
      return withFallback(inFlight.promise);
    }

    const request: InFlightApprovalDefaultFetch = {
      generation,
      forceFresh: options?.forceFresh === true,
    };
    inFlightApprovalDefaultFetches.set(cacheKey, request);

    const fetchPromise = (async (): Promise<ApprovalMode> => {
      try {
        const mode = await chatBackendFor({
          projectId,
        }).approvals.getResolvedDefault({
          projectId,
          ...(worktreeId ? { worktreeId } : {}),
        });
        const currentGeneration = getApprovalDefaultsGeneration();
        const latestRequest = inFlightApprovalDefaultFetches.get(cacheKey);
        if (generation !== currentGeneration || latestRequest !== request) {
          if (
            latestRequest !== request &&
            latestRequest?.forceFresh &&
            latestRequest.promise
          ) {
            return await latestRequest.promise;
          }
          if (options?.forceFresh === true) {
            return await get().fetchApprovalDefault(projectId, worktreeId, {
              forceFresh: true,
              rejectOnFailure: true,
            });
          }
          return get().approvalDefaultsCache[cacheKey] ?? 'ask';
        }
        set((state) => ({
          approvalDefaultsCache: {
            ...state.approvalDefaultsCache,
            [cacheKey]: mode,
          },
        }));
        return mode;
      } catch (error) {
        const currentGeneration = getApprovalDefaultsGeneration();
        const latestRequest = inFlightApprovalDefaultFetches.get(cacheKey);
        if (generation !== currentGeneration || latestRequest !== request) {
          if (
            latestRequest !== request &&
            latestRequest?.forceFresh &&
            latestRequest.promise
          ) {
            return await latestRequest.promise;
          }
          if (options?.forceFresh === true) {
            return await get().fetchApprovalDefault(projectId, worktreeId, {
              forceFresh: true,
              rejectOnFailure: true,
            });
          }
        }
        throw error;
      } finally {
        if (inFlightApprovalDefaultFetches.get(cacheKey) === request) {
          inFlightApprovalDefaultFetches.delete(cacheKey);
        }
      }
    })();

    request.promise = fetchPromise;
    return withFallback(fetchPromise);
  },
});
