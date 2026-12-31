import { returnRefusedText, tellReturnedSend } from '@/lib/chatDraftInbox';
import {
  resolveSendIdentity,
  useWorkspaceContextStore,
} from '@/stores/workspaceContextStore';
import { newComposerMessageId } from '../ids';
import { followsLocalSend } from '../local-refusal';
import { localSendOwner, ownsLocalSend } from '../local-send-owner';
import { activeChatSelection } from '../active-chat-selection';
import { isBotProjectId } from '@canopy/protocol/chat-targets';
import { isBotChatSeen } from '@/lib/bots/bot-chat-seen';
import { canReceiveWorktreeChatActivity } from '../surface';
import {
  ensureHydratedAndReplayPendingEvents,
  pruneUnreadWorktreeKey,
  queuePendingHydrationEvent,
  recordWorktreeChatTouch,
  scheduleIdleChatUnload,
} from '../hydration';
import { hasPendingQuestionForChat } from '../pending-questions';
import { isScopeRevisionedLive } from './revisioned';
import { tagStatusWrite } from '../runtime-divergence';
import {
  fireChatActivityNotification,
  getVisibleWorktreeKey,
  showUnreadChatToast,
  type UnreadChatToastOptions,
} from '../notifications';
import {
  closeOpenTurnTimers,
  pauseOpenTurnTimer,
  resumePausedTurnTimer,
} from '../event-transforms';
import { redactMcpAnswersForDisplay } from '../messages';
import { formatAskUserAnswers } from '@canopy/desktop-shared/lib/ask-user-answers';
import type { McpQuestionAnswer } from '@canopy/desktop-shared/types';
import type { StateCreator } from 'zustand';
import type { ChatState, ChatQuestionsSlice } from '../state';
import type { PendingQuestion } from '../types';
import { localChatBackend } from '../backend';
import { CHAT_QUESTION_DISMISS_FAILED_TITLE } from '../revisioned-copy';
import { isPairedComputerId } from '@canopy/protocol/authority-qualified-id';
import { isWebCoreScope } from '@/lib/chat-authority';
import { dispatchPairedQuestionAnswer } from '../paired-computer';
import type { PairedFenceToken } from '../paired-computer/account-generation';

interface WorktreeTarget {
  projectId: string;
  worktreeId: string;
}

function settleQuestionRaisedUnread(
  worktreeChats: ChatState['worktreeChats'],
  unreadWorktreeKeys: Set<string>,
  pq: PendingQuestion,
  pendingQuestionsAfter: Record<string, PendingQuestion>,
  clearUnread: boolean,
): {
  worktreeChats: ChatState['worktreeChats'];
  unreadWorktreeKeys: Set<string>;
  clearedChatId: string | undefined;
} {
  const unchanged = {
    worktreeChats,
    unreadWorktreeKeys,
    clearedChatId: undefined,
  };
  const key = `${pq.projectId}/${pq.worktreeId}`;
  const wc = worktreeChats[key];
  const tab = wc?.tabs.find((candidate) => candidate.id === pq.chatId);
  if (!wc || !tab || tab.unreadRaisedByQuestion !== true) {
    return unchanged;
  }
  if (
    clearUnread &&
    hasPendingQuestionForChat(
      pendingQuestionsAfter,
      pq.projectId,
      pq.worktreeId,
      pq.chatId,
    )
  ) {
    return unchanged;
  }
  const shouldClear = clearUnread && tab.unread === true;
  const tabs = wc.tabs.map((candidate) => {
    if (candidate.id !== pq.chatId) return candidate;
    const next = { ...candidate };
    delete next.unreadRaisedByQuestion;
    return shouldClear ? { ...next, unread: false } : next;
  });
  return {
    worktreeChats: { ...worktreeChats, [key]: { ...wc, tabs } },
    unreadWorktreeKeys: shouldClear
      ? pruneUnreadWorktreeKey(unreadWorktreeKeys, key, tabs)
      : unreadWorktreeKeys,
    clearedChatId: shouldClear ? pq.chatId : undefined,
  };
}

export class QuestionAnswerRefusedError extends Error {
  constructor(readonly reason: string | undefined) {
    super('Question answer was not accepted');
    this.name = 'QuestionAnswerRefusedError';
  }
}

function answersByCommand(pending: PendingQuestion): boolean {
  return (
    pending.delivery === 'async' ||
    isWebCoreScope(pending.projectId) ||
    isPairedComputerId(pending.projectId)
  );
}

function returnAnswer(pq: PendingQuestion, answers: McpQuestionAnswer[]): void {
  returnRefusedText(
    pq.chatId,
    formatAskUserAnswers(redactMcpAnswersForDisplay(pq.questions, answers)),
    useWorkspaceContextStore.getState().accountEpoch,
    undefined,
    undefined,
    newComposerMessageId(crypto.randomUUID()),
  );
  tellReturnedSend(
    pq,
    "Your answer came too late, so it wasn't sent. It's in the message box.",
  );
}

export const createQuestionsSlice: StateCreator<
  ChatState,
  [],
  [],
  ChatQuestionsSlice
> = (set, get) => {
  const applyAnswer = async (
    requestId: string,
    answers: McpQuestionAnswer[],
    pairedFence?: PairedFenceToken,
  ): Promise<WorktreeTarget | undefined> => {
    const pending = get().pendingQuestions[requestId];
    if (pending !== undefined && isPairedComputerId(pending.projectId)) {
      if (
        pairedFence === undefined ||
        pending.questions.some(
          (question) =>
            question.secret === true || question.secretRequest !== undefined,
        )
      )
        throw new Error('Question answer was not accepted');
      try {
        await dispatchPairedQuestionAnswer(pairedFence, {
          projectId: pending.projectId,
          worktreeId: pending.worktreeId,
          chatId: pending.chatId,
          questionId: requestId,
          answers,
        });
      } catch (error) {
        void import('../paired-call-timeout').then((timeouts) =>
          timeouts.isPairedCallTimeout(error)
            ? timeouts.showUnconfirmedPairedChange(pairedFence, pending)
            : undefined,
        );
        throw error;
      }
      return { projectId: pending.projectId, worktreeId: pending.worktreeId };
    }
    const localAccountEpoch = localSendOwner(pending?.projectId ?? '');
    if (pending && answersByCommand(pending)) {
      const target = {
        projectId: pending.projectId,
        worktreeId: pending.worktreeId,
      };
      let reason: string | undefined;
      const result = await get().dispatchChatCommand(
        target,
        {
          type: 'chat.answer_question',
          chatId: pending.chatId,
          questionId: requestId,
          answers,
        },
        {
          callerReportsFailure: true,
          onResult: (answer) => {
            reason = answer.reason;
          },
        },
      );
      if (result !== 'accepted') throw new QuestionAnswerRefusedError(reason);
      return target;
    }
    if (
      localAccountEpoch !== undefined &&
      pending &&
      ((await resolveSendIdentity(localAccountEpoch)) === null ||
        !ownsLocalSend(localAccountEpoch))
    )
      throw new Error('Question answer was not accepted');
    const response = await localChatBackend().chat.answerMcpQuestion({
      requestId,
      answers,
    });
    if (!response.accepted) {
      if (!pending || !followsLocalSend(localAccountEpoch)) return undefined;
      const { projectId, worktreeId, chatId } = pending;
      if (get().pendingQuestions[requestId]?.answeredAt === undefined) {
        get().expireMcpQuestion(requestId);
        const scope = get().worktreeChats[`${projectId}/${worktreeId}`];
        if (!scope || scope.tabs.some(({ id }) => id === chatId))
          returnAnswer(pending, answers);
      }
      return { projectId, worktreeId };
    }
    if (!ownsLocalSend(localAccountEpoch)) return undefined;
    let target: WorktreeTarget | undefined;
    let clearedUnreadChatId: string | undefined;
    set((state) => {
      const pq = state.pendingQuestions[requestId];
      if (!pq) return state;
      target = { projectId: pq.projectId, worktreeId: pq.worktreeId };
      const canonicalScope = isScopeRevisionedLive(
        state,
        pq.projectId,
        pq.worktreeId,
      );
      const canonicalAnswer = canonicalScope && pq.answeredAt !== undefined;
      const answeredAt = Date.now();
      const displayAnswers = redactMcpAnswersForDisplay(pq.questions, answers);
      const key = `${pq.projectId}/${pq.worktreeId}`;
      const wc = state.worktreeChats[key];
      let nextWorktreeChats = state.worktreeChats;
      let nextPendingQuestions = state.pendingQuestions;
      const sentAsMessage = response.sentAsMessage === true;
      if (wc && !canonicalAnswer) {
        if (sentAsMessage) {
          if (!canonicalScope) {
            let tabsChanged = false;
            const tabs = wc.tabs.map((tab) => {
              if (tab.id !== pq.chatId) return tab;
              const messages = closeOpenTurnTimers(tab.messages, {
                closePaused: true,
              });
              if (messages === tab.messages) return tab;
              tabsChanged = true;
              return { ...tab, messages, lastEventAt: answeredAt };
            });
            if (tabsChanged) {
              nextWorktreeChats = {
                ...state.worktreeChats,
                [key]: { ...wc, tabs },
              };
            }
          }
        } else {
          let tabsChanged = false;
          const tabs = wc.tabs.map((tab) => {
            if (tab.id !== pq.chatId) {
              return tab;
            }
            const resumedMessages = resumePausedTurnTimer(
              tab.messages,
              answeredAt,
              `question:${requestId}`,
            );
            const shouldStream =
              !canonicalScope &&
              resumedMessages !== tab.messages &&
              tab.status !== 'streaming';
            if (shouldStream) tagStatusWrite(tab.id, 'question-answer');
            if (resumedMessages === tab.messages && !shouldStream) {
              return tab;
            }
            tabsChanged = true;
            return {
              ...tab,
              status: shouldStream ? ('streaming' as const) : tab.status,
              messages: resumedMessages,
              lastEventAt: answeredAt,
            };
          });
          if (tabsChanged) {
            const updated = { ...wc, tabs };
            nextWorktreeChats = {
              ...state.worktreeChats,
              [key]: updated,
            };
          }
        }
      }
      if (!canonicalAnswer) {
        nextPendingQuestions = {
          ...state.pendingQuestions,
          [requestId]: {
            ...pq,
            answers: displayAnswers,
            answeredAt,
          },
        };
      }
      const settled = settleQuestionRaisedUnread(
        nextWorktreeChats,
        state.unreadWorktreeKeys,
        pq,
        nextPendingQuestions,
        true,
      );
      clearedUnreadChatId = settled.clearedChatId;
      return {
        worktreeChats: settled.worktreeChats,
        pendingQuestions: nextPendingQuestions,
        ...(settled.unreadWorktreeKeys !== state.unreadWorktreeKeys
          ? { unreadWorktreeKeys: settled.unreadWorktreeKeys }
          : {}),
      };
    });
    if (
      target &&
      clearedUnreadChatId &&
      isScopeRevisionedLive(get(), target.projectId, target.worktreeId)
    ) {
      void get().dispatchChatCommand(target, {
        type: 'chat.mark_read',
        chatId: clearedUnreadChatId,
      });
    }
    return target;
  };

  const applyDismiss = async (
    requestId: string,
  ): Promise<WorktreeTarget | undefined> => {
    const pending = get().pendingQuestions[requestId];
    if (pending && answersByCommand(pending)) {
      const target = {
        projectId: pending.projectId,
        worktreeId: pending.worktreeId,
      };
      const result = await get().dispatchChatCommand(
        target,
        {
          type: 'chat.dismiss_question',
          chatId: pending.chatId,
          questionId: requestId,
        },
        {
          failureNotice: {
            title: CHAT_QUESTION_DISMISS_FAILED_TITLE,
            scope: 'chat',
          },
        },
      );
      if (result !== 'accepted')
        throw new Error('Question dismissal was not accepted');
      return target;
    }
    await localChatBackend().chat.dismissMcpQuestion({ requestId });
    let target: WorktreeTarget | undefined;
    set((state) => {
      const pq = state.pendingQuestions[requestId];
      if (!pq) return state;
      target = { projectId: pq.projectId, worktreeId: pq.worktreeId };
      if (
        pq.answeredAt !== undefined &&
        isScopeRevisionedLive(state, pq.projectId, pq.worktreeId)
      )
        return state;
      const next = { ...state.pendingQuestions };
      delete next[requestId];
      const settled = settleQuestionRaisedUnread(
        state.worktreeChats,
        state.unreadWorktreeKeys,
        pq,
        next,
        false,
      );
      return { pendingQuestions: next, worktreeChats: settled.worktreeChats };
    });
    return target;
  };

  return {
    pendingQuestions: {},

    handleMcpAskUser: (event): void => {
      const key = `${event.projectId}/${event.worktreeId}`;
      if (!canReceiveWorktreeChatActivity(event.projectId, event.worktreeId)) {
        return;
      }

      recordWorktreeChatTouch(key);
      let unreadToast: UnreadChatToastOptions | null = null;
      let osQuestionPing: UnreadChatToastOptions | null = null;

      set((state) => {
        const currentWc = state.worktreeChats[key];
        let nextWorktreeChats = state.worktreeChats;
        let nextUnread = state.unreadWorktreeKeys;
        const visibleKey = getVisibleWorktreeKey(activeChatSelection(state));
        const isBotTarget = isBotProjectId(event.projectId);
        const shouldMarkUnread = isBotTarget
          ? !isBotChatSeen(event.projectId, event.worktreeId, {
              chatId: event.chatId,
              scope: currentWc,
            })
          : currentWc === undefined ||
            currentWc.activeTabId !== event.chatId ||
            state.hiddenChatTabIds.has(event.chatId) ||
            key !== visibleKey;
        const existingPending =
          state.pendingQuestions[event.requestId] !== undefined;
        const alreadyUnread = currentWc?.tabs.some(
          (tab) => tab.id === event.chatId && tab.unread === true,
        );
        const tabTitle = currentWc?.tabs.find(
          (tab) => tab.id === event.chatId,
        )?.title;

        if (currentWc) {
          let tabsChanged = false;
          const now = Date.now();
          const tabs = currentWc.tabs.map((tab) => {
            if (tab.id !== event.chatId) return tab;
            const pausedMessages = pauseOpenTurnTimer(
              tab.messages,
              now,
              `question:${event.requestId}`,
            );
            const shouldUpdateUnread = shouldMarkUnread && tab.unread !== true;
            const nextTab =
              pausedMessages !== tab.messages ||
              tab.status === 'streaming' ||
              shouldUpdateUnread
                ? {
                    ...tab,
                    status: 'idle' as const,
                    messages: pausedMessages,
                    lastEventAt: now,
                    ...(shouldMarkUnread
                      ? { unread: true, attentionDismissedAt: undefined }
                      : {}),
                    ...(shouldUpdateUnread
                      ? {
                          unreadRaisedByQuestion: true,
                          unreadMarkedManually: undefined,
                        }
                      : {}),
                  }
                : tab;
            if (nextTab !== tab) {
              tabsChanged = true;
            }
            return nextTab;
          });

          if (tabsChanged) {
            const updated = { ...currentWc, tabs };
            nextWorktreeChats = {
              ...state.worktreeChats,
              [key]: updated,
            };
          }
        }

        if (shouldMarkUnread && !state.unreadWorktreeKeys.has(key)) {
          nextUnread = new Set(state.unreadWorktreeKeys);
          nextUnread.add(key);
        }

        if (shouldMarkUnread && !alreadyUnread && !existingPending) {
          unreadToast = {
            projectId: event.projectId,
            worktreeId: event.worktreeId,
            chatId: event.chatId,
            chatTitle: tabTitle,
            reason: 'question',
          };
        } else if (!shouldMarkUnread && !existingPending) {
          osQuestionPing = {
            projectId: event.projectId,
            worktreeId: event.worktreeId,
            chatId: event.chatId,
            chatTitle: tabTitle,
            reason: 'question',
          };
        }

        return {
          worktreeChats: nextWorktreeChats,
          unreadWorktreeKeys: nextUnread,
          pendingQuestions: {
            ...state.pendingQuestions,
            [event.requestId]: {
              requestId: event.requestId,
              projectId: event.projectId,
              worktreeId: event.worktreeId,
              chatId: event.chatId,
              questions: event.questions,
              ...(event.toolUseId ? { toolUseId: event.toolUseId } : {}),
            },
          },
        };
      });

      if (!get().worktreeChats[key]) {
        queuePendingHydrationEvent(key, { kind: 'ask-user', event });
        ensureHydratedAndReplayPendingEvents(event.projectId, event.worktreeId);
      }

      if (unreadToast) {
        showUnreadChatToast(unreadToast);
      }
      if (osQuestionPing) {
        fireChatActivityNotification(osQuestionPing);
      }
    },

    answerMcpQuestion: (requestId, answers): void => {
      void applyAnswer(requestId, answers).then(
        () => {
          scheduleIdleChatUnload();
        },
        () => {},
      );
    },

    answerMcpQuestionAndWait: async (
      requestId,
      answers,
      pairedFence,
    ): Promise<void> => {
      const existing = get().pendingQuestions[requestId];
      if (existing?.answeredAt !== undefined) {
        return;
      }
      await applyAnswer(requestId, answers, pairedFence);
      scheduleIdleChatUnload();
    },

    dismissMcpQuestion: (requestId): void => {
      void applyDismiss(requestId).then(
        () => {
          scheduleIdleChatUnload();
        },
        () => {},
      );
    },

    dismissMcpQuestionAndWait: async (requestId): Promise<void> => {
      const existing = get().pendingQuestions[requestId];
      if (!existing || existing.answeredAt !== undefined) {
        return;
      }
      await applyDismiss(requestId);
      scheduleIdleChatUnload();
    },

    expireMcpQuestion: (requestId): void => {
      set((state) => {
        const pq = state.pendingQuestions[requestId];
        if (!pq) {
          return {};
        }
        const next = { ...state.pendingQuestions };
        delete next[requestId];
        const settled = settleQuestionRaisedUnread(
          state.worktreeChats,
          state.unreadWorktreeKeys,
          pq,
          next,
          false,
        );
        return { pendingQuestions: next, worktreeChats: settled.worktreeChats };
      });
      scheduleIdleChatUnload();
    },
  };
};
