import { useEffect } from 'react';
import { flushSync } from 'react-dom';
import { subscribeToChatEvents } from '@/lib/chatEventFanout';
import { chatStoreRenderView, useChatStore } from '@/stores/chatStore';
import { installStoppedSends } from '@/lib/chatDraftInbox';
import { windowFrameScheduler } from '@/stores/chat/frame-batched-store-view';
import { applyChatStateChangedForRender } from '@/stores/chat/render-cadence';
import {
  chatBannerKey,
  useAiCreditsBannerStore,
} from '@/stores/aiCreditsBannerStore';
import {
  composerRecoveryKey,
  composerRecoveryStore,
} from '@/stores/composerRecoveryStore';
import { useTransientRetryBannerStore } from '@/stores/transientRetryBannerStore';
import {
  latestGatewayTurnId,
  useGatewayTurnFailureStore,
} from '@/stores/gatewayTurnFailureStore';
import { decodeGatewayTurnFailure } from '@canopy/ipc-canopy-client';
import { GATEWAY_TURN_FAILED_EVENT_TYPE } from '@canopy/desktop-shared/types';
import { useIngestionLagStore } from '@/stores/ingestionLagStore';
import { usePromptSuggestionStore } from '@/stores/promptSuggestionStore';
import { useGitHubStore } from '@/stores/githubStore';
import { getChatToastAttribution } from '@/stores/chat/notifications';
import { invalidateAiCreditsAvailabilityCache } from '@/hooks/useAiCreditsAvailability';
import { invalidateSharedAiCreditsRead } from '@/lib/openBillingPage';
import {
  recordChatEventApplied,
  recordChatStateApplied,
} from '@/lib/renderer-diagnostics/recorder';
import {
  invalidateAiCreditsUsageCache,
  refreshAiCreditsAfterChargedTurn,
} from '@/hooks/useAiCreditsUsage';
import { isRecord } from '@/stores/chat/utils';
import {
  chatBackends,
  localChatBackend,
  subscribeEachChatBackend,
} from '@/stores/chat/backend';
import type {
  ApprovalRequestEvent,
  ApprovalRuleAddedEvent,
  ChatEvent,
  ChatQueueUpdatedEvent,
  ChatSessionImportedEvent,
  ChatStateChangedEvent,
  ClaudeTerminalScheduledPromptEvent,
  DeferredToolsReloadEvent,
  HookChatTabStartedEvent,
  ChatTabDescriptionUpdatedEvent,
  McpAskUserEvent,
  PlanExitRequestEvent,
} from '@canopy/desktop-shared/types';
import {
  INGESTION_LAG_EVENT_TYPE,
  isAiCreditsNoBillingSourceEventData,
  isAiCreditsRoutingStatusEventData,
  isAiCreditsUsageLimitEventData,
  isChatIngestionLagEventData,
  isChatNoticeEventData,
  isNoBillingSourceErrorEventData,
  isPromptSuggestionEventData,
  isRefusedBeforeStartEventData,
  isTransientRetryStateEventData,
  PROMPT_SUGGESTION_EVENT_TYPE,
} from '@canopy/desktop-shared/types';

function recordComposerRecoveryAbort(
  target: {
    projectId: string;
    worktreeId: string;
    chatId: string;
  },
  data: unknown,
): void {
  if (!isRecord(data) || typeof data.canopy_turn_user_message_id !== 'string')
    return;
  if (typeof data.parent_tool_use_id === 'string') return;
  composerRecoveryStore.recordAbort(composerRecoveryKey(target), {
    lastUserMessageId: data.canopy_turn_user_message_id,
    userMessageCount: 0,
  });
}

function hasIngestionLagEventType(value: unknown): boolean {
  return (
    typeof value === 'object' &&
    value !== null &&
    'type' in value &&
    value.type === INGESTION_LAG_EVENT_TYPE
  );
}

export function useChatEventSubscriptions(): void {
  const handleChatEvent = useChatStore((s) => s.handleChatEvent);
  const handleChatStateChanged = useChatStore((s) => s.handleChatStateChanged);
  const handleChatQueueUpdated = useChatStore((s) => s.handleChatQueueUpdated);
  const handleHookTabStarted = useChatStore((s) => s.handleHookTabStarted);
  const handleSessionImported = useChatStore((s) => s.handleSessionImported);
  const handleScheduledTerminalPrompt = useChatStore(
    (s) => s.handleScheduledTerminalPrompt,
  );
  const handleMcpAskUser = useChatStore((s) => s.handleMcpAskUser);
  const handleApprovalRequest = useChatStore((s) => s.handleApprovalRequest);
  const handleApprovalCancelled = useChatStore(
    (s) => s.handleApprovalCancelled,
  );
  const handleApprovalAutoResolved = useChatStore(
    (s) => s.handleApprovalAutoResolved,
  );
  const handleApprovalRuleAdded = useChatStore(
    (s) => s.handleApprovalRuleAdded,
  );
  const handlePlanExitRequest = useChatStore((s) => s.handlePlanExitRequest);
  const verifyStreamingTabs = useChatStore((s) => s.verifyStreamingTabs);
  const handleTabDescriptionUpdated = useChatStore(
    (s) => s.handleTabDescriptionUpdated,
  );
  const handleDeferredToolsReloadEvent = useChatStore(
    (s) => s.handleDeferredToolsReloadEvent,
  );

  useEffect(() => installStoppedSends(), []);

  useEffect(
    () =>
      useChatStore.subscribe((state, previous) => {
        if (
          state.worktreeChats === previous.worktreeChats &&
          state.pendingEditorSelections === previous.pendingEditorSelections
        )
          return;
        for (const [worktreeKey, previousWorktree] of Object.entries(
          previous.worktreeChats,
        )) {
          const current = state.worktreeChats[worktreeKey];
          if (
            current?.tabs === previousWorktree.tabs &&
            state.pendingEditorSelections === previous.pendingEditorSelections
          )
            continue;
          const currentTabsById = new Map(
            current?.tabs.map(
              (candidate) => [candidate.id, candidate] as const,
            ) ?? [],
          );
          for (const tab of previousWorktree.tabs) {
            const key = `${worktreeKey}/${tab.id}`;
            const recovery = composerRecoveryStore.get(key);
            const currentTab = currentTabsById.get(tab.id);
            if (!currentTab) {
              composerRecoveryStore.forget(key);
              continue;
            }
            if (recovery?.claimed) continue;
            const selections = state.pendingEditorSelections[tab.id];
            const previousSelections = previous.pendingEditorSelections[tab.id];
            if (
              (currentTab.pendingAttachments !== tab.pendingAttachments &&
                JSON.stringify(currentTab.pendingAttachments ?? []) !==
                  JSON.stringify(tab.pendingAttachments ?? [])) ||
              currentTab.pendingRevertAttachmentPath !==
                tab.pendingRevertAttachmentPath ||
              (selections !== previousSelections &&
                JSON.stringify(selections ?? []) !==
                  JSON.stringify(previousSelections ?? []))
            ) {
              composerRecoveryStore.noteUserInput(key);
            }
          }
        }
      }),
    [],
  );

  useEffect(() => {
    const stateBackends = chatBackends().filter(
      (backend) => typeof backend.chat.onStateChanged === 'function',
    );
    if (stateBackends.length === 0) return;
    const scheduler = windowFrameScheduler();
    const flush = (): void => chatStoreRenderView.flush();
    const flushForInput = (): void => {
      if (!chatStoreRenderView.hasPendingNotification()) return;
      flushSync(flush);
    };
    const flushWhenHidden = (): void => {
      if (document.visibilityState === 'hidden') flush();
    };
    document.addEventListener('visibilitychange', flushWhenHidden);
    window.addEventListener('pointerdown', flushForInput, true);
    window.addEventListener('keydown', flushForInput, true);
    const onStateChanged = (event: ChatStateChangedEvent): void => {
      const startedAt = performance.now();
      const state = useChatStore.getState();
      applyChatStateChangedForRender(event, {
        apply: handleChatStateChanged,
        runtimeByChatId: state.runtimeByChatId,
        delegationStreamHints: state.delegationStreamHints,
        view: chatStoreRenderView,
        scheduler,
      });
      recordChatStateApplied(event, startedAt);
    };
    const unsubscribes = stateBackends.map((backend) =>
      backend.chat.onStateChanged(onStateChanged),
    );
    const unsubscribe = (): void => {
      for (const each of unsubscribes) each();
    };
    return (): void => {
      unsubscribe();
      flush();
      document.removeEventListener('visibilitychange', flushWhenHidden);
      window.removeEventListener('pointerdown', flushForInput, true);
      window.removeEventListener('keydown', flushForInput, true);
    };
  }, [handleChatStateChanged]);

  useEffect(() => {
    return subscribeEachChatBackend((backend) =>
      backend.chat.onChatQueueUpdated?.((event: ChatQueueUpdatedEvent) => {
        handleChatQueueUpdated(event);
      }),
    );
  }, [handleChatQueueUpdated]);

  useEffect(() => {
    let active = true;
    const chargedTurns = new Set<string>();
    const retryTargetsUpdatedAfterSnapshotRequest = new Set<string>();
    const syntheticGatewayErrorCandidates = new Map<
      string,
      { turnId: string; uuid: string }
    >();
    const unsubscribe = subscribeToChatEvents((event: ChatEvent) => {
      if (hasIngestionLagEventType(event.data)) {
        if (isChatIngestionLagEventData(event.data)) {
          useIngestionLagStore.getState().setLag(
            {
              projectId: event.projectId,
              worktreeId: event.worktreeId,
              chatId: event.chatId,
            },
            event.data.lag,
          );
        }
        return;
      }
      if (isChatNoticeEventData(event.data)) {
        const { meta, onClick } = getChatToastAttribution({
          projectId: event.projectId,
          worktreeId: event.worktreeId,
          chatId: event.chatId,
        });
        useGitHubStore
          .getState()
          .addToast(event.data.text, 'warning', onClick, {
            category: 'Chat',
            ...meta,
            forceInApp: true,
            suppressOsNotification: true,
          });
        return;
      }
      if (
        isRecord(event.data) &&
        event.data.type === PROMPT_SUGGESTION_EVENT_TYPE
      ) {
        if (isPromptSuggestionEventData(event.data)) {
          usePromptSuggestionStore.getState().setSuggestion(
            {
              projectId: event.projectId,
              worktreeId: event.worktreeId,
              chatId: event.chatId,
            },
            {
              text: event.data.text,
              turnUserMessageId: event.data.turnUserMessageId,
            },
          );
        }
        return;
      }
      if (
        isRecord(event.data) &&
        event.data.type === GATEWAY_TURN_FAILED_EVENT_TYPE
      ) {
        const failure = decodeGatewayTurnFailure(event.data);
        if (failure) {
          const target = {
            projectId: event.projectId,
            worktreeId: event.worktreeId,
            chatId: event.chatId,
          };
          const key = chatBannerKey(target);
          const syntheticError = syntheticGatewayErrorCandidates.get(key);
          const syntheticErrorUuid =
            syntheticError?.turnId === failure.turnUserMessageId
              ? syntheticError.uuid
              : undefined;
          if (syntheticErrorUuid !== undefined) {
            syntheticGatewayErrorCandidates.delete(key);
          }
          const tab = useChatStore
            .getState()
            .worktreeChats[`${event.projectId}/${event.worktreeId}`]?.tabs.find(
              (candidate) => candidate.id === event.chatId,
            );
          useGatewayTurnFailureStore
            .getState()
            .setFailure(
              target,
              syntheticErrorUuid === undefined
                ? failure
                : { ...failure, syntheticErrorUuid },
              latestGatewayTurnId(tab?.messages),
            );
        }
        return;
      }
      const startedAt = performance.now();
      handleChatEvent(event);
      recordChatEventApplied(event, startedAt);
      const target = {
        projectId: event.projectId,
        worktreeId: event.worktreeId,
        chatId: event.chatId,
      };
      const turnKey = JSON.stringify([
        event.projectId,
        event.worktreeId,
        event.chatId,
      ]);
      const data = event.data;
      if (isRecord(data)) {
        if (
          data.type === 'assistant' &&
          data.parent_tool_use_id == null &&
          typeof data.error === 'string' &&
          typeof data.uuid === 'string' &&
          typeof data.canopy_turn_user_message_id === 'string' &&
          isRecord(data.message) &&
          data.message.model === '<synthetic>'
        ) {
          syntheticGatewayErrorCandidates.set(chatBannerKey(target), {
            turnId: data.canopy_turn_user_message_id,
            uuid: data.uuid,
          });
        } else if (
          data.type === 'canopy_user_prompt' ||
          (data.type === 'result' &&
            data.parent_tool_use_id == null &&
            data.is_error !== true)
        ) {
          syntheticGatewayErrorCandidates.delete(chatBannerKey(target));
        }
        if (data.type === 'canopy_user_prompt') {
          chargedTurns.delete(turnKey);
          if (typeof data.canopy_turn_user_message_id === 'string') {
            useGatewayTurnFailureStore
              .getState()
              .clearForChat(target, data.canopy_turn_user_message_id);
          }
          if (
            useAiCreditsBannerStore.getState().routingActiveByChat[
              chatBannerKey(target)
            ]?.active
          ) {
            chargedTurns.add(turnKey);
          }
        }
        if (isAiCreditsRoutingStatusEventData(data) && data.active) {
          chargedTurns.add(turnKey);
        }
        const codex =
          data.type === 'codex' && isRecord(data.event) ? data.event : null;
        const terminal =
          (data.type === 'result' && data.canopy_session_continues !== true) ||
          data.type === 'error' ||
          codex?.type === 'turn.completed' ||
          codex?.type === 'turn.failed' ||
          codex?.type === 'error';
        if (terminal && chargedTurns.delete(turnKey)) {
          refreshAiCreditsAfterChargedTurn();
        }
      }
      if (
        isRecord(data) &&
        typeof data.canopy_turn_user_message_id === 'string' &&
        typeof data.parent_tool_use_id !== 'string'
      ) {
        const codex = isRecord(data.event) ? data.event : undefined;
        const succeeded =
          (data.type === 'result' &&
            data.is_error !== true &&
            data.canopy_session_continues !== true) ||
          (data.type === 'codex' && codex?.type === 'turn.completed');
        const recovery = composerRecoveryStore.get(composerRecoveryKey(target));
        if (
          succeeded &&
          recovery?.abort === null &&
          recovery.submission.userMessageId === data.canopy_turn_user_message_id
        ) {
          composerRecoveryStore.release(
            composerRecoveryKey(target),
            recovery.generation,
          );
        }
      }
      if (isAiCreditsRoutingStatusEventData(event.data)) {
        useAiCreditsBannerStore
          .getState()
          .setRoutingActive(target, event.data.active);
      } else if (isAiCreditsUsageLimitEventData(event.data)) {
        const interruptedTurnId = isRecord(data)
          ? data.canopy_turn_user_message_id
          : undefined;
        useAiCreditsBannerStore.getState().setUsageLimit(target, {
          provider: event.data.provider,
          resetsAt: event.data.resetsAt,
          ...(typeof interruptedTurnId === 'string'
            ? { interruptedTurnId }
            : {}),
          ...(typeof event.data.detectedAt === 'number' &&
          Number.isFinite(event.data.detectedAt)
            ? { detectedAt: event.data.detectedAt }
            : {}),
        });
        invalidateAiCreditsAvailabilityCache();
        invalidateAiCreditsUsageCache();
        invalidateSharedAiCreditsRead();
      } else if (isAiCreditsNoBillingSourceEventData(event.data)) {
        useAiCreditsBannerStore.getState().setNoBillingSource(target, {
          provider: event.data.provider,
        });
        invalidateAiCreditsAvailabilityCache();
        invalidateAiCreditsUsageCache();
        invalidateSharedAiCreditsRead();
        recordComposerRecoveryAbort(target, event.data);
      } else if (isNoBillingSourceErrorEventData(event.data)) {
        invalidateAiCreditsAvailabilityCache();
        invalidateAiCreditsUsageCache();
        invalidateSharedAiCreditsRead();
        recordComposerRecoveryAbort(target, event.data);
      } else if (isRefusedBeforeStartEventData(event.data)) {
        recordComposerRecoveryAbort(target, event.data);
      } else if (isTransientRetryStateEventData(event.data)) {
        retryTargetsUpdatedAfterSnapshotRequest.add(
          `${target.projectId}/${target.worktreeId}/${target.chatId}`,
        );
        useTransientRetryBannerStore.getState().setState(target, event.data);
      }
    });
    void localChatBackend()
      .chat.getTransientRetrySnapshot()
      .then((entries) => {
        if (!active) return;
        for (const entry of entries) {
          if (
            retryTargetsUpdatedAfterSnapshotRequest.has(
              `${entry.projectId}/${entry.worktreeId}/${entry.chatId}`,
            )
          ) {
            continue;
          }
          useTransientRetryBannerStore.getState().setState(entry, entry.data);
        }
      })
      .catch((): void => {});
    return (): void => {
      active = false;
      unsubscribe();
    };
  }, [handleChatEvent]);

  useEffect(() => {
    const unsubscribe = localChatBackend().chat.onScheduledTerminalPrompt(
      (event: ClaudeTerminalScheduledPromptEvent) => {
        handleScheduledTerminalPrompt(event);
      },
    );
    return unsubscribe;
  }, [handleScheduledTerminalPrompt]);

  useEffect(() => {
    return localChatBackend().chat.onHookQueueRemoved((event) => {
      useChatStore.getState().handleHookQueueRemoved(event);
    });
  }, []);

  useEffect(() => {
    const unsubscribe = localChatBackend().chat.onHookTabStarted(
      (event: HookChatTabStartedEvent) => {
        handleHookTabStarted(event);
      },
    );
    return unsubscribe;
  }, [handleHookTabStarted]);

  useEffect(() => {
    if (!localChatBackend().chat.onChatSessionImported) return;
    return localChatBackend().chat.onChatSessionImported(
      (event: ChatSessionImportedEvent) => {
        handleSessionImported(event);
      },
    );
  }, [handleSessionImported]);

  useEffect(() => {
    const unsubscribe = localChatBackend().chat.onMcpAskUser(
      (event: McpAskUserEvent) => {
        handleMcpAskUser(event);
      },
    );
    return unsubscribe;
  }, [handleMcpAskUser]);

  useEffect(() => {
    const unsubscribe = localChatBackend().chat.onMcpExpireAskUser((event) => {
      useChatStore.getState().expireMcpQuestion(event.requestId);
    });
    return unsubscribe;
  }, []);

  useEffect(() => {
    return subscribeEachChatBackend((backend) =>
      backend.approvals.onRequest((event: ApprovalRequestEvent) => {
        handleApprovalRequest(event);
      }),
    );
  }, [handleApprovalRequest]);

  useEffect(() => {
    return subscribeEachChatBackend((backend) =>
      backend.approvals.onCancelled((event) => {
        handleApprovalCancelled(event.requestId);
      }),
    );
  }, [handleApprovalCancelled]);

  useEffect(() => {
    return subscribeEachChatBackend((backend) =>
      backend.approvals.onAutoResolved((event) => {
        handleApprovalAutoResolved(event);
      }),
    );
  }, [handleApprovalAutoResolved]);

  useEffect(() => {
    const unsubscribe = localChatBackend().approvals.onRuleAdded(
      (event: ApprovalRuleAddedEvent) => {
        handleApprovalRuleAdded(event);
      },
    );
    return unsubscribe;
  }, [handleApprovalRuleAdded]);

  useEffect(() => {
    const unsubscribe = localChatBackend().chat.onPlanExitRequest(
      (event: PlanExitRequestEvent) => {
        handlePlanExitRequest(event);
      },
    );
    return unsubscribe;
  }, [handlePlanExitRequest]);

  useEffect(() => {
    return subscribeEachChatBackend((backend) =>
      backend.chat.onTabDescriptionUpdated(
        (event: ChatTabDescriptionUpdatedEvent) => {
          handleTabDescriptionUpdated(
            event.projectId,
            event.worktreeId,
            event.chatId,
            event.description,
          );
        },
      ),
    );
  }, [handleTabDescriptionUpdated]);

  useEffect(() => {
    const unsubscribe = localChatBackend().chat.onDeferredToolsReloadEvent(
      (event: DeferredToolsReloadEvent) => {
        handleDeferredToolsReloadEvent(event);
      },
    );
    return unsubscribe;
  }, [handleDeferredToolsReloadEvent]);

  useEffect(() => {
    const verifyIfVisible = (): void => {
      if (document.visibilityState !== 'visible') {
        return;
      }
      void verifyStreamingTabs();
    };

    const intervalId = window.setInterval(verifyIfVisible, 30_000);
    document.addEventListener('visibilitychange', verifyIfVisible);
    window.addEventListener('focus', verifyIfVisible);

    return (): void => {
      window.clearInterval(intervalId);
      document.removeEventListener('visibilitychange', verifyIfVisible);
      window.removeEventListener('focus', verifyIfVisible);
    };
  }, [verifyStreamingTabs]);
}
