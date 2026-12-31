import { localSendOwner, ownsLocalSend } from '../local-send-owner';
import { getActiveStaleSessionContext } from '../context';
import { undeliveredMessage } from '../stale-session-message';
import { newFreshSessionChoice } from '../fresh-session-choice';
import { type ChatTab } from '../types';
import {
  createEmptyTab,
  inheritedPluginDefaultsCarry,
  isTabAiCreditsRouted,
} from '../tab-utils';
import { createSeededTabUsage } from '@canopy/desktop-shared/lib/chat-usage-normalization';
import { retainedCodexSpeedFields } from '../codex-speed';
import { applyStaleSessionTabReplacement } from '../session-restore';
import {
  requestTabDiscovery,
  resolveDiscoveryProviderType,
} from '../discovery';
import { buildHandoffConversationText } from '../messages';
import { worktreeKey } from '../utils';
import type { StateCreator } from 'zustand';
import type { ChatState, ChatStaleSessionSlice } from '../state';
import { chatBackendFor } from '../backend';
import { HandoffModelUnavailableError } from '@/lib/handoff-model-repair';

function seededReplacementUsage(
  replacement: ChatTab,
): Pick<ChatTab, 'usage'> | Record<string, never> {
  const usage = createSeededTabUsage(
    replacement.model,
    isTabAiCreditsRouted(replacement),
  );
  return usage ? { usage } : {};
}

export const createStaleSessionSlice: StateCreator<
  ChatState,
  [],
  [],
  ChatStaleSessionSlice
> = (set, get) => ({
  handleStaleSessionStartNew: async (): Promise<void> => {
    const context = getActiveStaleSessionContext(get());
    if (!context) return;

    const { sel, key, sourceTab, staleSession } = context;
    const localAccountEpoch = localSendOwner(sel.projectId);

    const movedQueuedMessages = [...sourceTab.queuedMessages];
    const replacementBase: ChatTab = {
      ...createEmptyTab({
        pluginSelections: sourceTab.pluginSelections,
        model: sourceTab.model,
        thinkingLevel: sourceTab.thinkingLevel,
        modelConfig: sourceTab.modelConfig,
        fastModeExplicit: sourceTab.fastModeExplicit,
        deferredToolsAllowed: sourceTab.deferredToolsAllowed !== false,
        modelExplicitlyChosen: sourceTab.modelExplicitlyChosen,
        defaultStampModel: sourceTab.defaultStampModel,
      }),
      ...inheritedPluginDefaultsCarry(sourceTab),
      ...retainedCodexSpeedFields(sourceTab.retainedCodexSpeed),
      queuedMessages: movedQueuedMessages,
      planMode: sourceTab.planMode,
      ...(sourceTab.providerType
        ? { providerType: sourceTab.providerType }
        : {}),
    };
    const replacementTab: ChatTab = {
      ...replacementBase,
      ...seededReplacementUsage(replacementBase),
    };

    set((state) =>
      applyStaleSessionTabReplacement(state, {
        key,
        projectId: sel.projectId,
        worktreeId: sel.worktreeId,
        sourceTabId: sourceTab.id,
        replacementTab,
      }),
    );

    requestTabDiscovery({
      projectId: sel.projectId,
      worktreeId: sel.worktreeId,
      chatId: replacementTab.id,
      pluginSelections: replacementTab.pluginSelections,
      providerType: resolveDiscoveryProviderType(replacementTab),
    });

    if (staleSession === null || staleSession.droppedMessageText.length === 0) {
      return;
    }

    await get().sendMessage(
      staleSession.droppedMessageText,
      staleSession.droppedFileReferences,
      {
        projectId: sel.projectId,
        worktreeId: sel.worktreeId,
        chatId: replacementTab.id,
      },
      staleSession.droppedInputMode,
      { localAccountEpoch },
    );
  },

  handleStaleSessionHandOff: async (options, send): Promise<void> => {
    const context = getActiveStaleSessionContext(get());
    if (!context) return;

    const { sel, key, sourceTab, staleSession } = context;
    const localAccountEpoch = localSendOwner(sel.projectId);

    const historyMessages =
      staleSession !== null
        ? sourceTab.messages.slice(0, -1)
        : sourceTab.messages;
    const conversationText = buildHandoffConversationText(historyMessages);
    const response = await chatBackendFor(sel).chat.generateHandoffSummary({
      projectId: sel.projectId,
      worktreeId: sel.worktreeId,
      conversationText,
      kind: 'stale-session',
      chatId: sourceTab.id,
      ...(options?.useDefaultModel === true
        ? { useDefaultModel: true as const }
        : {}),
    });
    if (!ownsLocalSend(localAccountEpoch)) return;
    if (response.modelUnavailable) {
      throw new HandoffModelUnavailableError(
        response.modelUnavailable,
        'stale-session',
      );
    }
    const summary = response.summary.trim();
    if (!summary) {
      throw new Error('Summary generation returned no content.');
    }

    const currentWc = get().worktreeChats[key];
    const currentSourceTab = currentWc?.tabs.find(
      (tab) => tab.id === sourceTab.id,
    );
    const currentStaleSession = currentSourceTab
      ? undeliveredMessage(currentSourceTab)
      : null;
    if (
      !currentSourceTab ||
      (currentStaleSession === null && currentSourceTab.readOnly !== true)
    ) {
      return;
    }

    const movedQueuedMessages = [...currentSourceTab.queuedMessages];
    const replacementBase: ChatTab = {
      ...createEmptyTab({
        pluginSelections: currentSourceTab.pluginSelections,
        model: currentSourceTab.model,
        thinkingLevel: currentSourceTab.thinkingLevel,
        modelConfig: currentSourceTab.modelConfig,
        fastModeExplicit: currentSourceTab.fastModeExplicit,
        deferredToolsAllowed: currentSourceTab.deferredToolsAllowed !== false,
        modelExplicitlyChosen: currentSourceTab.modelExplicitlyChosen,
        defaultStampModel: currentSourceTab.defaultStampModel,
      }),
      ...inheritedPluginDefaultsCarry(currentSourceTab),
      ...retainedCodexSpeedFields(currentSourceTab.retainedCodexSpeed),
      queuedMessages: movedQueuedMessages,
      planMode: currentSourceTab.planMode,
      ...(currentSourceTab.providerType
        ? { providerType: currentSourceTab.providerType }
        : {}),
    };
    const replacementTab: ChatTab = {
      ...replacementBase,
      ...seededReplacementUsage(replacementBase),
    };

    set((state) =>
      applyStaleSessionTabReplacement(state, {
        key,
        projectId: sel.projectId,
        worktreeId: sel.worktreeId,
        sourceTabId: currentSourceTab.id,
        replacementTab,
      }),
    );

    requestTabDiscovery({
      projectId: sel.projectId,
      worktreeId: sel.worktreeId,
      chatId: replacementTab.id,
      pluginSelections: replacementTab.pluginSelections,
      providerType: resolveDiscoveryProviderType(replacementTab),
    });

    const droppedMessageText = currentStaleSession?.droppedMessageText ?? '';
    const handoffMessage = `[SESSION HANDOFF]

This is a continuation of a previous chat session. Below is a summary of what was discussed. Use this context to continue seamlessly.

---
${summary}
---${droppedMessageText.length > 0 ? `\n\n${droppedMessageText}` : ''}`;

    await get().sendMessage(
      handoffMessage,
      currentStaleSession?.droppedFileReferences,
      {
        projectId: sel.projectId,
        worktreeId: sel.worktreeId,
        chatId: replacementTab.id,
      },
      currentStaleSession?.droppedInputMode,
      { ...send, localAccountEpoch },
    );
  },

  dismissStaleSession: (): void => {
    const sel = get().selectedWorktree;
    if (!sel) {
      return;
    }

    const key = worktreeKey(sel);
    const wc = get().worktreeChats[key];
    if (!wc) {
      return;
    }

    const chatId = wc.activeTabId;
    set((state) => {
      const currentWc = state.worktreeChats[key];
      if (!currentWc) {
        return state;
      }

      const tabs = currentWc.tabs.map((tab) =>
        tab.id === chatId
          ? {
              ...tab,
              readOnly: undefined,
              staleSessionDetected: undefined,
              staleSessionResumeId: undefined,
              sdkSessionId: undefined,
              startFreshSessionOnNextSend: newFreshSessionChoice(),
              claudeForkSessionOnNextSend: undefined,
              lastTurnWasResumeAttempt: undefined,
            }
          : tab,
      );
      const updated = { ...currentWc, tabs };
      return {
        worktreeChats: {
          ...state.worktreeChats,
          [key]: updated,
        },
      };
    });
  },
});
