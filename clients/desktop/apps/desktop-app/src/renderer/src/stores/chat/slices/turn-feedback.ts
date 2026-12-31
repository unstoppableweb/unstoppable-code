import type { StateCreator } from 'zustand';
import type {
  TurnFeedbackEntry,
  TurnFeedbackListResponseIpc,
} from '@canopy/desktop-shared/types';
import { PIPELINE_EDITOR_PROJECT_ID } from '@canopy/desktop-shared/types';
import { isBotProjectId } from '@canopy/protocol/chat-targets';
import { CANOPY_CLOUD_ACCOUNT_CHANGED_EVENT } from '@canopy/desktop-shared/constants/canopy-cloud';
import type {
  TurnFeedbackReason,
  TurnFeedbackSummary,
} from '@canopy/protocol/turn-feedback';
import { isCoworkChatTarget } from '@/lib/cowork';
import { getWorktreeChatContext, updateCapturedChatTab } from '../context';
import type { ChatState, ChatTurnFeedbackSlice } from '../state';
import type { ChatTab } from '../types';

function eventTypeForTarget(projectId: string): string {
  if (isBotProjectId(projectId)) return 'app_advisor';
  if (projectId === PIPELINE_EDITOR_PROJECT_ID) return 'pipeline_editor';
  return isCoworkChatTarget(projectId) ? 'standalone_chat' : 'worktree_chat';
}

function chatModeForTab(tab: ChatTab): string {
  return tab.interfaceMode === 'claude-code' ? 'terminal' : 'canopy';
}

function hasTurnFeedbackApi(): boolean {
  return typeof window.api?.rateTurnFeedback === 'function';
}

const hydratedFeedbackChats = new Set<string>();

export function resetTurnFeedbackHydration(): void {
  hydratedFeedbackChats.clear();
}

if (
  typeof window !== 'undefined' &&
  typeof window.addEventListener === 'function'
) {
  window.addEventListener(
    CANOPY_CLOUD_ACCOUNT_CHANGED_EVENT,
    resetTurnFeedbackHydration,
  );
}

function writeTurnFeedback(
  tab: ChatTab,
  userMessageId: string,
  entry: TurnFeedbackEntry | null,
): ChatTab {
  const next: Record<string, TurnFeedbackEntry> = { ...tab.turnFeedback };
  if (entry === null) {
    delete next[userMessageId];
  } else {
    next[userMessageId] = entry;
  }
  if (Object.keys(next).length === 0) {
    const rest = { ...tab };
    delete rest.turnFeedback;
    return rest;
  }
  return { ...tab, turnFeedback: next };
}

export const createTurnFeedbackSlice: StateCreator<
  ChatState,
  [],
  [],
  ChatTurnFeedbackSlice
> = (set, get) => ({
  setTurnFeedback: async (userMessageId, rating, target): Promise<void> => {
    const context = getWorktreeChatContext(get(), target);
    if (!context || !context.activeTab) return;
    const tab = context.activeTab;

    if (rating === null) {
      const existing = tab.turnFeedback?.[userMessageId];
      set((state) =>
        updateCapturedChatTab(state, context, (candidate) =>
          writeTurnFeedback(candidate, userMessageId, null),
        ),
      );
      if (typeof window.api?.clearTurnFeedback === 'function') {
        await window.api.clearTurnFeedback({
          clientUserMessageId: userMessageId,
          ...(existing?.feedbackId ? { feedbackId: existing.feedbackId } : {}),
        });
      }
      return;
    }

    const optimistic: TurnFeedbackEntry = {
      rating,
      syncState: 'pending',
      ratedAt: Date.now(),
    };
    set((state) =>
      updateCapturedChatTab(state, context, (candidate) =>
        writeTurnFeedback(candidate, userMessageId, optimistic),
      ),
    );

    if (!hasTurnFeedbackApi()) return;

    const response = await window.api.rateTurnFeedback({
      clientUserMessageId: userMessageId,
      clientChatId: context.chatId,
      projectId: context.selection.projectId,
      worktreeId: context.selection.worktreeId,
      rating,
      ...(tab.providerType ? { provider: tab.providerType } : {}),
      ...(tab.model ? { model: tab.model } : {}),
      eventType: eventTypeForTarget(context.selection.projectId),
      chatMode: chatModeForTab(tab),
    });

    set((state) =>
      updateCapturedChatTab(state, context, (candidate) => {
        const current = candidate.turnFeedback?.[userMessageId];
        if (!current || current.ratedAt !== optimistic.ratedAt) {
          return candidate;
        }
        return writeTurnFeedback(candidate, userMessageId, {
          ...current,
          syncState: response.recorded || response.queued ? 'synced' : 'failed',
          ...(response.feedbackId ? { feedbackId: response.feedbackId } : {}),
        });
      }),
    );
  },

  submitTurnFeedbackDetail: async (
    userMessageId,
    detail,
    target,
  ): Promise<void> => {
    const context = getWorktreeChatContext(get(), target);
    if (!context || !context.activeTab) return;
    const existing = context.activeTab.turnFeedback?.[userMessageId];
    if (!existing) return;

    const reason: TurnFeedbackReason | undefined = detail.reason;
    const comment = detail.comment;

    set((state) =>
      updateCapturedChatTab(state, context, (candidate) => {
        const current = candidate.turnFeedback?.[userMessageId];
        if (!current) return candidate;
        return writeTurnFeedback(candidate, userMessageId, {
          ...current,
          ...(reason ? { reason } : {}),
          ...(comment !== undefined && comment.length > 0
            ? { hasComment: true }
            : {}),
        });
      }),
    );

    if (typeof window.api?.submitTurnFeedbackDetail !== 'function') return;

    await window.api.submitTurnFeedbackDetail({
      clientUserMessageId: userMessageId,
      ...(existing.feedbackId ? { feedbackId: existing.feedbackId } : {}),
      ...(reason ? { reason } : {}),
      ...(comment !== undefined && comment.length > 0 ? { comment } : {}),
    });
  },

  mergeServerTurnFeedback: (summaries, target): void => {
    const context = getWorktreeChatContext(get(), target);
    if (!context) return;

    set((state) =>
      updateCapturedChatTab(state, context, (candidate) => {
        const next: Record<string, TurnFeedbackEntry> = {
          ...candidate.turnFeedback,
        };
        let changed = false;
        for (const summary of summaries) {
          const local = next[summary.clientUserMessageId];
          if (local && local.syncState !== 'synced') continue;
          const merged: TurnFeedbackEntry = {
            rating: summary.rating,
            syncState: 'synced',
            ratedAt: local?.ratedAt ?? Date.parse(summary.createdAt),
            ...(summary.reason ? { reason: summary.reason } : {}),
            ...(summary.hasComment ? { hasComment: true } : {}),
            feedbackId: summary.feedbackId,
          };
          next[summary.clientUserMessageId] = merged;
          changed = true;
        }
        if (!changed) return candidate;
        return { ...candidate, turnFeedback: next };
      }),
    );
  },

  loadTurnFeedback: async (target): Promise<void> => {
    if (typeof window.api?.listTurnFeedback !== 'function') return;
    const context = getWorktreeChatContext(get(), target);
    if (!context) return;

    const hydrationKey = `${context.key}/${context.chatId}`;
    if (hydratedFeedbackChats.has(hydrationKey)) return;
    hydratedFeedbackChats.add(hydrationKey);

    let response: TurnFeedbackListResponseIpc;
    try {
      response = await window.api.listTurnFeedback({
        clientChatId: context.chatId,
      });
    } catch {
      hydratedFeedbackChats.delete(hydrationKey);
      return;
    }
    const summaries: TurnFeedbackSummary[] = response.feedback;
    if (summaries.length === 0) return;
    get().mergeServerTurnFeedback(summaries, target);
  },
});
