import {
  resolveSendIdentity,
  useWorkspaceContextStore,
} from '@/stores/workspaceContextStore';
import { newComposerMessageId } from '../ids';
import { localSendOwner, ownsLocalSend } from '../local-send-owner';
import { isScopeRevisionedLive } from './revisioned';
import { withCommandFailedNotice } from '../chat-state-notices';
import { canonicalTurnStateFor } from '../turn-confirmation';
import {
  CHAT_PLAN_APPROVE_FAILED_TITLE,
  CHAT_PLAN_SAVE_FAILED_TITLE,
  CHAT_PLAN_SEND_FAILED_TITLE,
  CHAT_PLAN_START_FAILED_TITLE,
  CHAT_STATE_COMMAND_FAILED_NOTICE,
} from '../revisioned-copy';
import { PlanApprovalOutcomeError } from '@canopy/app-core';
import { reportClientAppError } from '@canopy/desktop-instrumentation/client';
import { trackProductEvent } from '@canopy/ui-app/product-events';
import { mintFenceTokenFor } from '../paired-computer/dispatch-fence';
import type { PairedFenceToken } from '../paired-computer/account-generation';
import { resolvePairedComputerPlanExit } from '../paired-computer';
import {
  isPlanProposal,
  PLAN_EXIT_APPROVAL_MESSAGE,
  PLAN_PROPOSAL_APPROVAL_MESSAGE,
} from '@canopy/desktop-shared/plan-review';
import { isCoworkChatTarget } from '@/lib/cowork';
import { worktreeKey } from '../utils';
import {
  applyApprovedTrackedPlanToTab,
  beginPlanDispatch,
  applyDismissedTrackedPlanToTab,
  applyExecutedTrackedPlanToTab,
  applyPlanExitTabReviewState,
  applyPlanExitToTab,
  applyProposalTrackedPlanToTab,
  createTrackedPlanImplementation,
  findPendingPlanExitRequestIdForChat,
  getPendingPlanExitSource,
  getPlanExitTarget,
  hasPendingTrackedPlanReview,
  notifyPlanModeDisabled,
  updateTrackedPlanReview,
  type PlanExitTarget,
} from '../plan-utils';
import { restartClaudeTerminalForSettingsChange } from '../claudeTerminalPrompt';
import { canReceiveWorktreeChatActivity } from '../surface';
import { chatFailurePlace, raiseActionFailure } from '../../actionFailureStore';
import {
  recordWorktreeChatTouch,
  scheduleIdleChatUnload,
  pendingEagerChatCreation,
} from '../hydration';
import {
  fireChatActivityNotification,
  getVisibleWorktreeKey,
  showUnreadChatToast,
  type UnreadChatToastOptions,
} from '../notifications';
import { useActivityStore } from '../../activityStore';
import { reconcileExecutedPlan } from '@/lib/plans/reconcile-tracked-plans';
import {
  getActiveWorktreeChatContext,
  updateCapturedChatTab,
} from '../context';
import { activeChatSelection } from '../active-chat-selection';
import {
  recordCodeReviewOrigin,
  setCodeReviewChatVisibility,
} from '../code-review-registry';
import {
  type TrackedPlanData,
  type TrackedPlanSource,
} from '@canopy/desktop-shared/types';
import type { StateCreator } from 'zustand';
import type { ChatState, ChatPlanSlice } from '../state';
import { chatBackendFor } from '../backend';
import { trackChatCommand } from '../in-flight-chat-commands';
import {
  createTrackedPlan,
  updateTrackedPlan,
} from '@/client/desktop-plan-client';

const pendingPlanMutationsByStore = new WeakMap<
  () => ChatState,
  Map<string, symbol>
>();

export function hasPendingPlanMutation(
  get: () => ChatState,
  key: string,
): boolean {
  return pendingPlanMutationsByStore.get(get)?.has(key) ?? false;
}

const pendingCursorPlanRequests = new Map<
  string,
  Promise<TrackedPlanData | null>
>();

function commitPlanExitResolution(
  getState: () => ChatState,
  target: Pick<PlanExitTarget, 'projectId' | 'worktreeId' | 'targetChatId'> & {
    expectedPendingPlanExitRequestId?: string;
    implementationText?: string;
    expectedTrackedPlanRevision?: { planId: string; revisionNumber: number };
  },
  keepPlanMode = false,
  reviewStatus?: 'approved' | 'dismissed',
): Promise<boolean> {
  const localAccountEpoch = localSendOwner(target.projectId);
  return trackChatCommand(
    chatBackendFor(target).chat.command({
      schemaVersion: 1,
      ...(target.implementationText &&
        localAccountEpoch !== undefined && {
          composerOwner: useWorkspaceContextStore.getState().identityGeneration,
        }),
      commandId: `renderer-plan-resolution-${crypto.randomUUID()}`,
      projectId: target.projectId,
      worktreeId: target.worktreeId,
      command: {
        type: 'chat.patch_tab_settings',
        tabId: target.targetChatId,
        ...(target.implementationText &&
          localAccountEpoch !== undefined &&
          reviewStatus === undefined && { startsUntrackedPlan: true as const }),
        patch: {
          pendingPlanExit: null,
          pendingPlanExitRequestId: null,
          planMode: keepPlanMode,
          proposalMode: 'optional',
          ...(reviewStatus
            ? {
                trackedPlanReviewStatus: reviewStatus,
                hasOutstandingProposal: false,
              }
            : {}),
        },
        ...(target.expectedPendingPlanExitRequestId
          ? {
              expectedPendingPlanExitRequestId:
                target.expectedPendingPlanExitRequestId,
            }
          : {}),
        ...(target.expectedTrackedPlanRevision
          ? { expectedTrackedPlanRevision: target.expectedTrackedPlanRevision }
          : {}),
      },
    }),
  )
    .then(async (response) => {
      if (!ownsLocalSend(localAccountEpoch)) return false;
      if (response.outcome === 'applied') {
        const {
          implementationText,
          expectedPendingPlanExitRequestId: requestId,
          expectedTrackedPlanRevision: reviewed,
        } = target;
        if (!response.messageId || !implementationText) return true;
        if (requestId && reviewed) {
          const userMessageId = response.messageId;
          await getState().dispatchChatCommand(
            { projectId: target.projectId, worktreeId: target.worktreeId },
            {
              type: 'chat.send_message',
              chatId: target.targetChatId,
              userMessageId,
              text: implementationText,
              planReviewApproval: { ...reviewed, requestId },
              trackedPlanImplementation: {
                ...reviewed,
                userMessageId,
                startedAt: new Date().toISOString(),
              },
            },
            {
              localAccountEpoch,
              failureNotice: {
                title: CHAT_PLAN_SEND_FAILED_TITLE,
                scope: 'chat',
              },
            },
          );
        }
        return false;
      }
      getState().releaseChatScopeRevisioned(
        target.projectId,
        target.worktreeId,
      );
      await getState().hydrateChatScopeRevisioned(
        target.projectId,
        target.worktreeId,
      );
      return false;
    })
    .catch(async () => {
      getState().releaseChatScopeRevisioned(
        target.projectId,
        target.worktreeId,
      );
      await getState().hydrateChatScopeRevisioned(
        target.projectId,
        target.worktreeId,
      );
      return false;
    });
}

const planApprovalsInFlight = new Map<string, Promise<void>>();
const latestPairedApproval = new Map<string, symbol>();

const TRACKED_PLAN_SOURCES: ReadonlySet<unknown> = new Set<TrackedPlanSource>([
  'antigravity',
  'claude',
  'codex',
  'copilot',
  'cursor',
  'detected',
  'imported',
  'ollama',
  'opencode',
  'pipeline',
]);

function trackPlanApproved(details: {
  readonly source: unknown;
  readonly proposal: boolean;
  readonly tracked: boolean;
  readonly paired: boolean;
}): void {
  trackProductEvent('Plan approved', {
    plan_source:
      typeof details.source === 'string' &&
      TRACKED_PLAN_SOURCES.has(details.source)
        ? details.source
        : 'unknown',
    plan_proposal: details.proposal,
    tracked_plan: details.tracked,
    paired_computer: details.paired,
  });
}

async function approvePairedPlanExit(
  fence: PairedFenceToken,
  target: PlanExitTarget,
  set: (fn: (state: ChatState) => Partial<ChatState>) => void,
): Promise<void> {
  const requestId =
    target.pending?.requestId ?? target.tab.pendingPlanExitRequestId;
  const planId = target.tab.trackedPlanId;
  const revisionNumber = target.tab.latestRevisionNumber;
  const chatKey = `${target.key}/${target.targetChatId}`;
  const attempt = Symbol(chatKey);
  latestPairedApproval.set(chatKey, attempt);
  set((state) => {
    const shown = state.chatStateNotices[target.key];
    if (
      shown?.chatId !== target.targetChatId ||
      (shown.title !== CHAT_PLAN_APPROVE_FAILED_TITLE &&
        shown.title !== CHAT_PLAN_START_FAILED_TITLE)
    )
      return {};
    const chatStateNotices = { ...state.chatStateNotices };
    delete chatStateNotices[target.key];
    return { chatStateNotices };
  });
  let error: PlanApprovalOutcomeError | null = null;
  if (!requestId || !planId || revisionNumber === undefined) {
    error = new PlanApprovalOutcomeError('rejected');
  } else {
    try {
      const { outcome } = await resolvePairedComputerPlanExit(fence, {
        projectId: target.projectId,
        worktreeId: target.worktreeId,
        chatId: target.targetChatId,
        approval: { requestId, planId, revisionNumber },
      });
      if (outcome !== 'started') error = new PlanApprovalOutcomeError(outcome);
      else {
        const source =
          target.pending?.source ??
          target.tab.pendingPlanExit?.source ??
          target.tab.trackedPlanSource ??
          'claude';
        trackPlanApproved({
          source,
          proposal: isPlanProposal({
            reviewMode: (
              target.pending?.toolInput ?? target.tab.pendingPlanExit
            )?.reviewMode,
            source,
          }),
          tracked: true,
          paired: true,
        });
      }
    } catch (caught: unknown) {
      reportClientAppError(caught, { source: 'chat_plan.paired_approve' });
      error = new PlanApprovalOutcomeError('disconnected');
    }
  }
  if (latestPairedApproval.get(chatKey) !== attempt) return;
  latestPairedApproval.delete(chatKey);
  if (error === null || !fence.isCurrent()) return;
  const notice = {
    kind: 'command_failed' as const,
    title: error.persistsAfterReview
      ? CHAT_PLAN_START_FAILED_TITLE
      : CHAT_PLAN_APPROVE_FAILED_TITLE,
    message: error.message,
    chatId: target.targetChatId,
  };
  set((state) =>
    canonicalTurnStateFor(state.runtimeByChatId[target.targetChatId]) ===
    'active'
      ? {}
      : withCommandFailedNotice(state.chatStateNotices, target.key, notice),
  );
}

async function approveResolvedPlanExit(
  target: PlanExitTarget,
  get: () => ChatState,
  set: (fn: (state: ChatState) => Partial<ChatState>) => void,
): Promise<void> {
  const source =
    target.pending?.source ??
    target.tab.pendingPlanExit?.source ??
    target.tab.trackedPlanSource ??
    'claude';
  if (source === 'cursor') return;

  if (
    target.tab.trackedPlanId &&
    target.tab.latestRevisionNumber === undefined
  ) {
    raiseActionFailure(
      chatFailurePlace({
        projectId: target.projectId,
        worktreeId: target.worktreeId,
        chatId: target.targetChatId,
      }),
      {
        source: 'chat-plan-revision',
        message:
          "Couldn't tell which version of the plan you reviewed. Open the plan to implement it.",
      },
    );
    return;
  }

  const localAccountEpoch = localSendOwner(target.projectId);
  if (localAccountEpoch !== undefined) {
    const stamp = await resolveSendIdentity(localAccountEpoch);
    if (!ownsLocalSend(localAccountEpoch)) return;
    if (stamp === null) {
      set((state) =>
        withCommandFailedNotice(state.chatStateNotices, target.key, {
          kind: 'command_failed',
          title: CHAT_PLAN_APPROVE_FAILED_TITLE,
          message: CHAT_STATE_COMMAND_FAILED_NOTICE,
          chatId: target.targetChatId,
        }),
      );
      return;
    }
  }
  if (source === 'opencode') {
    const requestId =
      target.pending?.requestId ?? target.tab.pendingPlanExitRequestId;
    const planId = target.tab.trackedPlanId;
    const revisionNumber = target.tab.latestRevisionNumber;
    if (!requestId || !planId || revisionNumber === undefined) return;
    const implementation = createTrackedPlanImplementation(
      planId,
      revisionNumber,
    );
    const disposition = await get().dispatchChatCommand(
      { projectId: target.projectId, worktreeId: target.worktreeId },
      {
        type: 'chat.send_message',
        chatId: target.targetChatId,
        userMessageId: implementation.userMessageId,
        text: PLAN_PROPOSAL_APPROVAL_MESSAGE,
        planReviewApproval: { requestId, planId, revisionNumber },
        trackedPlanImplementation: implementation,
      },
      {
        localAccountEpoch,
        failureNotice: { title: CHAT_PLAN_SEND_FAILED_TITLE, scope: 'chat' },
      },
    );
    if (disposition !== 'accepted') return;
    trackPlanApproved({
      source,
      proposal: true,
      tracked: true,
      paired: false,
    });
    set((state) => {
      const pendingPlanExits = { ...state.pendingPlanExits };
      delete pendingPlanExits[requestId];
      return { pendingPlanExits };
    });
    await reconcileExecutedPlan(
      {
        projectId: target.projectId,
        worktreeId: target.worktreeId,
        chatId: target.targetChatId,
      },
      planId,
    );
    return;
  }
  const proposal = isPlanProposal({
    reviewMode: (target.pending?.toolInput ?? target.tab.pendingPlanExit)
      ?.reviewMode,
    source,
  });
  const reviewedPlanId = target.tab.trackedPlanId;
  const reviewedRevision = target.tab.latestRevisionNumber;
  const text = proposal
    ? PLAN_PROPOSAL_APPROVAL_MESSAGE
    : PLAN_EXIT_APPROVAL_MESSAGE;
  const applied = await commitPlanExitResolution(
    get,
    {
      ...target,
      implementationText: text,
      expectedPendingPlanExitRequestId:
        target.pending?.requestId ?? target.tab.pendingPlanExitRequestId,
      ...(reviewedPlanId && reviewedRevision !== undefined
        ? {
            expectedTrackedPlanRevision: {
              planId: reviewedPlanId,
              revisionNumber: reviewedRevision,
            },
          }
        : {}),
    },
    false,
    target.tab.trackedPlanId ? 'approved' : undefined,
  );
  if (!applied || !ownsLocalSend(localAccountEpoch)) return;
  const reviewSync = updateTrackedPlanReview(
    {
      ...target,
      tab: {
        trackedPlanId: reviewedPlanId,
        latestRevisionNumber: reviewedRevision,
        trackedPlanReviewStatus: target.tab.trackedPlanReviewStatus,
      },
    },
    'approved',
  );

  set((state) =>
    applyPlanExitTabReviewState(state, target, applyApprovedTrackedPlanToTab),
  );
  scheduleIdleChatUnload();

  const planId = target.tab.trackedPlanId;
  const revisionNumber = target.tab.latestRevisionNumber;
  const sendUntracked = (onDispatchAccepted: () => void): void => {
    if (!ownsLocalSend(localAccountEpoch)) return;
    void get().sendMessage(
      text,
      undefined,
      {
        projectId: target.projectId,
        worktreeId: target.worktreeId,
        chatId: target.targetChatId,
      },
      undefined,
      {
        localAccountEpoch,
        personalPrompt: true,
        userMessageId: newComposerMessageId(crypto.randomUUID()),
        onDispatchAccepted,
      },
    );
  };
  if (!planId || revisionNumber === undefined) {
    await reviewSync;
    sendUntracked(() =>
      trackPlanApproved({ source, proposal, tracked: false, paired: false }),
    );
    return;
  }
  const implementation = createTrackedPlanImplementation(
    planId,
    revisionNumber,
  );
  const synced = await reviewSync;
  if (!ownsLocalSend(localAccountEpoch)) return;
  if (synced === 'update-failed' || synced === 'skipped') {
    get().releaseChatScopeRevisioned(target.projectId, target.worktreeId);
    await get().hydrateChatScopeRevisioned(target.projectId, target.worktreeId);
    return;
  }
  const disposition = await get().dispatchChatCommand(
    { projectId: target.projectId, worktreeId: target.worktreeId },
    {
      type: 'chat.send_message',
      chatId: target.targetChatId,
      userMessageId: implementation.userMessageId,
      text,
      trackedPlanImplementation: implementation,
    },
    {
      localAccountEpoch,
      failureNotice: { title: CHAT_PLAN_SEND_FAILED_TITLE, scope: 'chat' },
    },
  );
  if (disposition === 'accepted')
    trackPlanApproved({ source, proposal, tracked: true, paired: false });
}

export const createPlanSlice: StateCreator<ChatState, [], [], ChatPlanSlice> = (
  set,
  get,
) => ({
  pendingPlanExits: {},

  togglePlanMode: (target, onActivated): void => {
    const sel = target
      ? { projectId: target.projectId, worktreeId: target.worktreeId }
      : get().selectedWorktree;
    if (!sel) {
      onActivated?.(false);
      return;
    }
    if (isCoworkChatTarget(sel.projectId)) {
      onActivated?.(false);
      return;
    }

    const key = worktreeKey(sel);
    const wc = get().worktreeChats[key];
    if (!wc) {
      onActivated?.(false);
      return;
    }

    const chatId = target ? target.chatId : wc.activeTabId;
    const tab = wc.tabs.find((t) => t.id === chatId);
    if (!tab) {
      onActivated?.(false);
      return;
    }
    if (tab.kind === 'file') {
      onActivated?.(false);
      return;
    }

    if (onActivated && tab.planMode) {
      onActivated(true);
      return;
    }
    const capturedTarget = { ...sel, chatId };
    const eagerCreation = pendingEagerChatCreation(capturedTarget);
    if (eagerCreation) {
      void eagerCreation.then((ready) => {
        if (ready) get().togglePlanMode(capturedTarget, onActivated);
        else onActivated?.(false);
      });
      return;
    }
    const enabled = !tab.planMode;
    let pendingPlanMutations = pendingPlanMutationsByStore.get(get);
    if (!pendingPlanMutations) {
      pendingPlanMutations = new Map();
      pendingPlanMutationsByStore.set(get, pendingPlanMutations);
    }
    const mutations = pendingPlanMutations;
    const mutationKey = `${key}/${chatId}`;
    const mutation = Symbol();
    mutations.set(mutationKey, mutation);

    if (!enabled && (tab.pendingPlanExit || hasPendingTrackedPlanReview(tab))) {
      const requestId = findPendingPlanExitRequestIdForChat(
        get().pendingPlanExits,
        sel.projectId,
        sel.worktreeId,
        chatId,
      );
      void get().denyPlanExit(requestId ?? '');
    } else {
      set((state) => {
        const currentWc = state.worktreeChats[key];
        if (!currentWc) return state;
        const updatedTabs = currentWc.tabs.map((t) =>
          t.id === chatId ? { ...t, planMode: enabled } : t,
        );
        const updated = { ...currentWc, tabs: updatedTabs };
        return {
          worktreeChats: { ...state.worktreeChats, [key]: updated },
        };
      });
    }

    void chatBackendFor(sel)
      .chat.togglePlanMode({
        projectId: sel.projectId,
        worktreeId: sel.worktreeId,
        chatId,
        enabled,
      })
      .then(
        () => onActivated?.(enabled),
        () => {
          if (onActivated) {
            set((state) => {
              const current = state.worktreeChats[key];
              if (!current || mutations.get(mutationKey) !== mutation)
                return state;
              return {
                worktreeChats: {
                  ...state.worktreeChats,
                  [key]: {
                    ...current,
                    tabs: current.tabs.map((candidate) =>
                      candidate.id === chatId
                        ? { ...candidate, planMode: tab.planMode }
                        : candidate,
                    ),
                  },
                },
              };
            });
            onActivated(false);
          }
        },
      )
      .finally(() => {
        if (mutations.get(mutationKey) === mutation)
          mutations.delete(mutationKey);
      });
    void restartClaudeTerminalForSettingsChange(sel, chatId).catch(
      () => undefined,
    );
  },

  handlePlanExitRequest: (event, mode): void => {
    const recovering = mode === 'recover';
    event = {
      ...event,
      toolInput: {
        ...event.toolInput,
        ...(event.source ? { source: event.source } : {}),
        ...(event.reviewMode ? { reviewMode: event.reviewMode } : {}),
      },
    };
    const key = `${event.projectId}/${event.worktreeId}`;
    if (!canReceiveWorktreeChatActivity(event.projectId, event.worktreeId)) {
      return;
    }

    if (isScopeRevisionedLive(get(), event.projectId, event.worktreeId)) {
      const tab = get().worktreeChats[key]?.tabs.find(
        (entry) => entry.id === event.chatId,
      );
      if (
        !tab?.pendingPlanExit ||
        tab.pendingPlanExitRequestId !== event.requestId
      )
        return;
    }

    if (!recovering) recordWorktreeChatTouch(key);
    const source = event.source ?? getPendingPlanExitSource(event.toolInput);
    const priorReviewStatus = get().worktreeChats[key]?.tabs.find(
      (tab) => tab.id === event.chatId,
    )?.trackedPlanReviewStatus;
    let unreadToast: UnreadChatToastOptions | null = null;
    let osPlanPing: UnreadChatToastOptions | null = null;

    set((state) => {
      const visibleKey = getVisibleWorktreeKey(activeChatSelection(state));
      const entersUnread =
        !recovering && key !== visibleKey && !state.unreadWorktreeKeys.has(key);
      const nextUnread =
        !recovering && key !== visibleKey
          ? new Set(Array.from(state.unreadWorktreeKeys).concat(key))
          : state.unreadWorktreeKeys;

      const wc = state.worktreeChats[key];
      let nextChats = state.worktreeChats;
      if (wc) {
        const updatedTabs = wc.tabs.map((t) =>
          t.id === event.chatId
            ? recovering
              ? { ...t, trackedPlanReviewStatus: 'pending' as const }
              : applyPlanExitToTab(t, event)
            : t,
        );
        const updated = { ...wc, tabs: updatedTabs };
        nextChats = { ...state.worktreeChats, [key]: updated };
      }
      const tab = wc?.tabs.find((entry) => entry.id === event.chatId);
      if (entersUnread) {
        unreadToast = {
          projectId: event.projectId,
          worktreeId: event.worktreeId,
          chatId: event.chatId,
          chatTitle: tab?.title,
          reason: 'plan',
        };
      }
      if (!recovering && !entersUnread) {
        osPlanPing = {
          projectId: event.projectId,
          worktreeId: event.worktreeId,
          chatId: event.chatId,
          chatTitle: tab?.title,
          reason: 'plan',
        };
      }

      return {
        pendingPlanExits: {
          ...state.pendingPlanExits,
          [event.requestId]: {
            requestId: event.requestId,
            projectId: event.projectId,
            worktreeId: event.worktreeId,
            chatId: event.chatId,
            source,
            toolInput: event.toolInput,
          },
        },
        unreadWorktreeKeys: nextUnread,
        worktreeChats: nextChats,
      };
    });

    if (unreadToast) {
      showUnreadChatToast(unreadToast);
    }
    if (osPlanPing) {
      fireChatActivityNotification(osPlanPing);
    }

    if (
      (source === 'claude' || source === 'ollama' || source === 'opencode') &&
      event.planId &&
      !isCoworkChatTarget(event.projectId)
    ) {
      void useActivityStore
        .getState()
        .loadTrackedPlans(event.projectId, event.worktreeId);
      return;
    }

    const proposalSource =
      source === 'codex' || source === 'cursor' || source === 'antigravity'
        ? source
        : undefined;
    if (
      proposalSource &&
      isPlanProposal({
        reviewMode: event.reviewMode ?? event.toolInput.reviewMode,
        source,
      })
    ) {
      const pendingPlanText =
        typeof event.toolInput.plan === 'string'
          ? event.toolInput.plan
          : JSON.stringify(event.toolInput, null, 2);
      const existingTab = get().worktreeChats[key]?.tabs.find(
        (tab) => tab.id === event.chatId,
      );
      const reuseReviewStatus =
        proposalSource === 'antigravity'
          ? priorReviewStatus
          : existingTab?.trackedPlanReviewStatus;
      const existingPlanId =
        existingTab?.trackedPlanSource === proposalSource &&
        reuseReviewStatus !== 'dismissed'
          ? existingTab.trackedPlanId
          : undefined;

      const saveTrackedPlan = (
        planId: string | undefined,
      ): Promise<TrackedPlanData | null> =>
        planId
          ? updateTrackedPlan({
              proposalRequestId: event.requestId,
              projectId: event.projectId,
              worktreeId: event.worktreeId,
              planId,
              content: pendingPlanText,
              source: proposalSource,
              reviewStatus: 'pending',
              approvedAt: null,
              dismissedAt: null,
              chatId: event.chatId,
              initiationSource: 'user',
            })
          : createTrackedPlan({
              proposalRequestId: event.requestId,
              projectId: event.projectId,
              worktreeId: event.worktreeId,
              source: proposalSource,
              content: pendingPlanText,
              reviewStatus: 'pending',
              chatId: event.chatId,
              initiationSource: 'user',
            });

      const projectionKey = `${key}/${event.chatId}`;
      const pendingCursorPlan =
        proposalSource === 'cursor'
          ? pendingCursorPlanRequests.get(projectionKey)
          : undefined;
      const trackedPlanRequest = pendingCursorPlan
        ? pendingCursorPlan.then((plan) => {
            if (!plan) throw new Error('Tracked Cursor plan unavailable');
            return saveTrackedPlan(plan.id);
          })
        : saveTrackedPlan(existingPlanId);
      if (proposalSource === 'cursor') {
        pendingCursorPlanRequests.set(projectionKey, trackedPlanRequest);
      }

      void trackedPlanRequest
        .then(async (trackedPlan) => {
          if (!trackedPlan) {
            return;
          }
          const preparedInstruction = await chatBackendFor(event)
            .chat.preparePlanFileSystemInstruction({
              projectId: event.projectId,
              worktreeId: event.worktreeId,
              planId: trackedPlan.id,
            })
            .then((response) => response.instruction)
            .catch(() => undefined);

          const currentTab = get().worktreeChats[key]?.tabs.find(
            (tab) => tab.id === event.chatId,
          );
          if (
            !currentTab ||
            currentTab.pendingPlanExitRequestId !== event.requestId ||
            !isPlanProposal(currentTab.pendingPlanExit) ||
            currentTab.trackedPlanReviewStatus !== 'pending'
          ) {
            return;
          }
          const pendingInstructions = recovering
            ? [...(currentTab.pendingSystemInstructions ?? [])]
            : [];
          if (preparedInstruction) {
            const index = pendingInstructions.findIndex(
              (entry) => entry.id === preparedInstruction.id,
            );
            if (index === -1) pendingInstructions.push(preparedInstruction);
            else pendingInstructions[index] = preparedInstruction;
          }
          const projectedTab = applyProposalTrackedPlanToTab(
            currentTab,
            proposalSource,
            trackedPlan.id,
            trackedPlan.latestRevisionNumber,
            pendingInstructions,
          );
          const persistedTab = recovering
            ? {
                ...projectedTab,
                attentionDismissedAt: currentTab.attentionDismissedAt,
              }
            : projectedTab;
          set((state) => {
            const currentWc = state.worktreeChats[key];
            if (!currentWc) {
              return state;
            }
            const latestTab = currentWc.tabs.find(
              (tab) => tab.id === event.chatId,
            );
            if (
              !latestTab ||
              latestTab.pendingPlanExitRequestId !== event.requestId ||
              !isPlanProposal(latestTab.pendingPlanExit) ||
              latestTab.trackedPlanReviewStatus !== 'pending'
            ) {
              return state;
            }

            const updatedTabs = currentWc.tabs.map((tab) =>
              tab.id === event.chatId ? persistedTab : tab,
            );
            const updated = { ...currentWc, tabs: updatedTabs };
            return {
              worktreeChats: { ...state.worktreeChats, [key]: updated },
            };
          });
          void trackChatCommand(
            chatBackendFor(event).chat.command({
              schemaVersion: 1,
              commandId: `renderer-${proposalSource}-plan-${trackedPlan.id}-${trackedPlan.latestRevisionNumber}`,
              projectId: event.projectId,
              worktreeId: event.worktreeId,
              command: {
                type: 'chat.patch_tab_settings',
                tabId: event.chatId,
                expectedPendingPlanExitRequestId: event.requestId,
                patch: {
                  trackedPlanId: persistedTab.trackedPlanId,
                  trackedPlanSource: persistedTab.trackedPlanSource,
                  trackedPlanReviewStatus: persistedTab.trackedPlanReviewStatus,
                  hasOutstandingProposal: persistedTab.hasOutstandingProposal,
                  latestRevisionNumber: persistedTab.latestRevisionNumber,
                  pendingSystemInstructions:
                    persistedTab.pendingSystemInstructions ?? null,
                  ...(!recovering ? { attentionDismissedAt: null } : {}),
                },
              },
            }),
          ).catch(() => undefined);
          void useActivityStore
            .getState()
            .loadTrackedPlans(event.projectId, event.worktreeId);
        })
        .catch(() => {
          set((state) => {
            const tab = state.worktreeChats[key]?.tabs.find(
              (entry) => entry.id === event.chatId,
            );
            if (tab?.pendingPlanExitRequestId !== event.requestId) return state;
            return withCommandFailedNotice(state.chatStateNotices, key, {
              kind: 'command_failed',
              title: CHAT_PLAN_SAVE_FAILED_TITLE,
              message: CHAT_STATE_COMMAND_FAILED_NOTICE,
              chatId: event.chatId,
            });
          });
        })
        .finally(() => {
          if (
            pendingCursorPlanRequests.get(projectionKey) === trackedPlanRequest
          ) {
            pendingCursorPlanRequests.delete(projectionKey);
          }
        });
    }
  },

  approvePlanExit: (requestId, expected): Promise<void> => {
    const target = getPlanExitTarget(requestId, get(), expected);
    if (!target) return Promise.resolve();
    if (
      !target.pending &&
      !target.tab.pendingPlanExit &&
      !hasPendingTrackedPlanReview(target.tab)
    ) {
      return Promise.resolve();
    }

    const approvalId =
      target.pending?.requestId ??
      target.tab.pendingPlanExitRequestId ??
      `${target.tab.trackedPlanId ?? ''}/${target.tab.latestRevisionNumber ?? ''}`;
    const inFlightKey = `${target.key}/${target.targetChatId}/${approvalId}`;
    const inFlight = planApprovalsInFlight.get(inFlightKey);
    if (inFlight) return inFlight;

    const pairedFence = mintFenceTokenFor(target.projectId);
    if (pairedFence !== undefined) {
      const paired = approvePairedPlanExit(pairedFence, target, set).finally(
        () => planApprovalsInFlight.delete(inFlightKey),
      );
      planApprovalsInFlight.set(inFlightKey, paired);
      return paired;
    }

    const release =
      target.tab.trackedPlanId && target.tab.latestRevisionNumber !== undefined
        ? beginPlanDispatch({
            projectId: target.projectId,
            worktreeId: target.worktreeId,
            id: target.tab.trackedPlanId,
            latestRevisionNumber: target.tab.latestRevisionNumber,
          })
        : undefined;
    if (
      target.tab.trackedPlanId &&
      target.tab.latestRevisionNumber !== undefined &&
      !release
    )
      return Promise.resolve();

    const approval = approveResolvedPlanExit(target, get, set).finally(() => {
      planApprovalsInFlight.delete(inFlightKey);
      release?.();
    });
    planApprovalsInFlight.set(inFlightKey, approval);
    return approval;
  },

  denyPlanExit: async (requestId): Promise<void> => {
    const target = getPlanExitTarget(requestId, get());
    if (!target) return;

    const applied = await commitPlanExitResolution(
      get,
      {
        ...target,
        expectedPendingPlanExitRequestId:
          target.pending?.requestId ?? target.tab.pendingPlanExitRequestId,
      },
      false,
      target.tab.trackedPlanId ? 'dismissed' : undefined,
    );
    if (!applied) return;

    const reviewSync = target.tab.trackedPlanId
      ? updateTrackedPlanReview(target, 'dismissed')
      : undefined;

    set((state) =>
      applyPlanExitTabReviewState(
        state,
        target,
        applyDismissedTrackedPlanToTab,
      ),
    );
    scheduleIdleChatUnload();
    await reviewSync;
  },

  dismissPlanForPipeline: async (requestId): Promise<void> => {
    const target = getPlanExitTarget(requestId, get());
    if (!target) return;

    const applied = await commitPlanExitResolution(
      get,
      {
        ...target,
        expectedPendingPlanExitRequestId:
          target.pending?.requestId ?? target.tab.pendingPlanExitRequestId,
      },
      false,
      target.tab.trackedPlanId ? 'approved' : undefined,
    );
    if (!applied) return;

    set((state) =>
      applyPlanExitTabReviewState(state, target, applyApprovedTrackedPlanToTab),
    );
    notifyPlanModeDisabled(
      target.projectId,
      target.worktreeId,
      target.targetChatId,
    );
    scheduleIdleChatUnload();
    if (target.tab.trackedPlanId) {
      await reconcileExecutedPlan(
        {
          projectId: target.projectId,
          worktreeId: target.worktreeId,
          chatId: target.targetChatId,
        },
        target.tab.trackedPlanId,
      );
    }
  },

  markTrackedPlanExecuted: ({ projectId, worktreeId, planId }): void => {
    const key = `${projectId}/${worktreeId}`;
    const currentWc = get().worktreeChats[key];
    if (!currentWc) return;
    const executedTabs = currentWc.tabs.filter(
      (tab) => tab.trackedPlanId === planId,
    );
    if (executedTabs.length === 0) return;

    void (async (): Promise<void> => {
      const results = await Promise.all(
        executedTabs.map(async (tab) => ({
          tab,
          applied: await commitPlanExitResolution(
            get,
            {
              projectId,
              worktreeId,
              targetChatId: tab.id,
              expectedPendingPlanExitRequestId: tab.pendingPlanExitRequestId,
            },
            false,
            'approved',
          ),
        })),
      );
      const appliedChatIds = new Set(
        results.filter(({ applied }) => applied).map(({ tab }) => tab.id),
      );
      if (appliedChatIds.size === 0) return;

      set((state) => {
        const latestWc = state.worktreeChats[key];
        if (!latestWc) return state;
        const updatedTabs = latestWc.tabs.map((tab) =>
          appliedChatIds.has(tab.id) && tab.trackedPlanId === planId
            ? applyExecutedTrackedPlanToTab(tab)
            : tab,
        );
        const nextPending = { ...state.pendingPlanExits };
        for (const [requestId, pending] of Object.entries(nextPending)) {
          if (
            pending.projectId === projectId &&
            pending.worktreeId === worktreeId &&
            appliedChatIds.has(pending.chatId)
          ) {
            delete nextPending[requestId];
          }
        }
        return {
          pendingPlanExits: nextPending,
          worktreeChats: {
            ...state.worktreeChats,
            [key]: { ...latestWc, tabs: updatedTabs },
          },
        };
      });
      for (const { tab } of results) {
        if (appliedChatIds.has(tab.id) && tab.planMode) {
          notifyPlanModeDisabled(projectId, worktreeId, tab.id);
        }
      }
      scheduleIdleChatUnload();
    })();
  },

  dismissRestoredPlanExit: (options): void => {
    const context = getActiveWorktreeChatContext(get());
    if (!context) return;
    const { activeTab: tab } = context;
    if (tab?.trackedPlanId) {
      void get().denyPlanExit('');
      return;
    }

    void (async (): Promise<void> => {
      const applied = await commitPlanExitResolution(
        get,
        {
          projectId: context.selection.projectId,
          worktreeId: context.selection.worktreeId,
          targetChatId: context.chatId,
          expectedPendingPlanExitRequestId: tab?.pendingPlanExitRequestId,
        },
        options?.keepPlanMode === true,
      );
      if (!applied) return;

      set((state) =>
        updateCapturedChatTab(state, context, (t) => ({
          ...t,
          pendingPlanExit: undefined,
          pendingPlanExitRequestId: undefined,
          planMode: options?.keepPlanMode === true ? t.planMode : false,
        })),
      );
      scheduleIdleChatUnload();
    })();
  },

  setCodeReviewChatVisible: (scopeKey, visible): void => {
    setCodeReviewChatVisibility(scopeKey, visible);
  },

  registerCodeReviewOrigin: (scopeKey, projectId, worktreeId): void => {
    recordCodeReviewOrigin(scopeKey, { projectId, worktreeId });
  },
});
