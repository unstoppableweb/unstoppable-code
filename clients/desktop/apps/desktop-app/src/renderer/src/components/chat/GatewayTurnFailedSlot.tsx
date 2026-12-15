import { FAILED_TURN_RETRY_PREFIX } from '@canopy/protocol/remote-control';
import { useCallback, useEffect, useRef, type JSX } from 'react';
import { reportClientAppError } from '@canopy/desktop-instrumentation/client';
import { computeUsageLimitResumePrompt } from '@canopy/execution-engine/lib/usage-limit-resume-prompt';
import {
  GatewayTurnFailedNotice,
  type GatewayTurnFailedNoticeResume,
} from '@canopy/ui-app/chat-panel';
import { useIsGuestCredential } from '@/hooks/useIsGuestCredential';
import { mintFenceTokenFor } from '@/stores/chat/paired-computer/dispatch-fence';
import { useChatStore } from '@/stores/chatStore';
import {
  chatBannerKey,
  type ChatBannerTarget,
} from '@/stores/aiCreditsBannerStore';
import {
  latestGatewayTurnId,
  useGatewayTurnFailureStore,
  type DesktopGatewayTurnFailure,
} from '@/stores/gatewayTurnFailureStore';
import { useTransientRetryBannerStore } from '@/stores/transientRetryBannerStore';
import {
  DesktopProviderChoiceDialog,
  useDesktopProviderChoice,
} from './providerChoice/DesktopProviderChoice';
import type { DesktopProviderChoiceContext } from './providerChoice/providerChoiceFacts';

interface GatewayTurnFailedSlotProps {
  /** The chat whose composer this is; `null` renders nothing. */
  readonly target: ChatBannerTarget | null;
  readonly failure: DesktopGatewayTurnFailure | null;
  readonly providerChoice: DesktopProviderChoiceContext | undefined;
  /**
   * The chat's provider and model source. A change retires the failure: it
   * described the old route, and the next send goes elsewhere.
   */
  readonly sourceKey: string;
  /** The usage-limit Resume, only while that limit is active and allowed. */
  readonly resume?: GatewayTurnFailedNoticeResume;
}

/**
 * Desktop binding of the shared gateway turn failure notice (CAN-9268). The
 * notice shows only for the chat's latest turn; Try again re-sends that turn's
 * prompt through the same path as the AI Credits proxy notice, and Choose
 * another provider opens the composer's Switch provider dialog.
 */
export function GatewayTurnFailedSlot({
  target,
  failure,
  providerChoice: providerChoiceContext,
  sourceKey,
  resume,
}: GatewayTurnFailedSlotProps): JSX.Element | null {
  const chatKey = target ? chatBannerKey(target) : null;
  const tab = useChatStore((state) =>
    target
      ? state.worktreeChats[
          `${target.projectId}/${target.worktreeId}`
        ]?.tabs.find((candidate) => candidate.id === target.chatId)
      : undefined,
  );
  const isGuest = useIsGuestCredential();
  const retrying = useGatewayTurnFailureStore(
    (state) => chatKey !== null && state.retryingByChat[chatKey] === true,
  );
  const autoRetryActive = useTransientRetryBannerStore((state) => {
    const retry = chatKey === null ? undefined : state.stateByChat[chatKey];
    return retry !== undefined && !retry.exhausted;
  });

  // A provider or model change retires this chat's failure. Keyed by chat,
  // so switching the visible chat neither clears nor leaks another's notice.
  const sourceRef = useRef<{ chatKey: string | null; sourceKey: string }>({
    chatKey,
    sourceKey,
  });
  useEffect(() => {
    const previous = sourceRef.current;
    sourceRef.current = { chatKey, sourceKey };
    if (
      target !== null &&
      previous.chatKey === chatKey &&
      previous.sourceKey !== sourceKey
    ) {
      const turnId = latestGatewayTurnId(tab?.messages);
      if (turnId) useGatewayTurnFailureStore.getState().dismiss(target, turnId);
    }
  }, [chatKey, sourceKey, tab?.messages, target]);

  const choice = useDesktopProviderChoice({
    context: failure !== null ? providerChoiceContext : undefined,
    // Neutral: the dialog reads "Choose a provider" with no limit reason.
    condition: 'own_key_limit',
    credits: {
      balance: 'unknown',
      viewer: isGuest ? 'guest' : 'signed-in',
      owner: { kind: 'personal' },
      pending: false,
    },
  });

  const handleRetry = useCallback((): void => {
    if (!target || !failure || retrying) return;
    // Re-read live state: the chat may have started or moved on since render.
    const liveTab = useChatStore
      .getState()
      .worktreeChats[
        `${target.projectId}/${target.worktreeId}`
      ]?.tabs.find((candidate) => candidate.id === target.chatId);
    const liveRetry =
      useTransientRetryBannerStore.getState().stateByChat[
        chatBannerKey(target)
      ];
    if (
      !liveTab ||
      liveTab.status === 'streaming' ||
      liveTab.readOnly ||
      liveTab.queuedMessages.length > 0 ||
      (liveRetry && !liveRetry.exhausted) ||
      latestGatewayTurnId(liveTab.messages) !== failure.turnUserMessageId ||
      !useGatewayTurnFailureStore
        .getState()
        .claimRetry(target, failure.turnUserMessageId)
    ) {
      return;
    }
    const pairedFence = mintFenceTokenFor(target.projectId);
    void (async (): Promise<void> => {
      try {
        const turnStart = liveTab.messages.findIndex(
          (message) => message.id === failure.turnUserMessageId,
        );
        const prompt = computeUsageLimitResumePrompt(
          liveTab.messages.slice(turnStart).flatMap((message, index) => {
            if (message.role === 'user' && index !== 0) {
              const toolResults = message.blocks.filter(
                (block) => block.type === 'tool_result',
              );
              return toolResults.length > 0
                ? [{ ...message, role: 'system', blocks: toolResults }]
                : [];
            }
            if (
              message.role === 'assistant' &&
              failure.syntheticErrorUuid !== undefined &&
              message.claudeUuid === failure.syntheticErrorUuid &&
              message.blocks.every((block) => block.type === 'text')
            ) {
              return [];
            }
            return [message];
          }),
        );
        await useChatStore
          .getState()
          .sendMessage(
            prompt.text,
            prompt.fileReferences,
            target,
            prompt.inputMode ?? 'typed',
            {
              userMessageId: `${FAILED_TURN_RETRY_PREFIX}-${crypto.randomUUID()}`,
              ...(pairedFence ? { pairedFence } : {}),
              ...(prompt.attachmentPaths?.length
                ? { attachmentPaths: prompt.attachmentPaths }
                : {}),
              ...(prompt.attachmentPromptContexts?.length
                ? { attachmentPromptContexts: prompt.attachmentPromptContexts }
                : {}),
            },
          );
      } catch (error) {
        // `sendMessage` shows its own failure in the transcript; record it
        // rather than let it escape as an unhandled rejection.
        reportClientAppError(error);
      } finally {
        useGatewayTurnFailureStore.getState().finishRetry(target);
      }
    })();
  }, [failure, retrying, target]);

  if (!target || !failure || !tab) return null;
  const busy =
    tab.status === 'streaming' ||
    tab.queuedMessages.length > 0 ||
    autoRetryActive;
  return (
    <>
      <GatewayTurnFailedNotice
        failure={failure}
        onDismiss={(): void =>
          useGatewayTurnFailureStore
            .getState()
            .dismiss(target, failure.turnUserMessageId)
        }
        retry={{
          onRetry: handleRetry,
          inFlight: retrying,
          ...(busy && !retrying
            ? {
                unavailableReason:
                  'This chat is already running. Wait for it to finish.',
              }
            : tab.readOnly
              ? { unavailableReason: 'This chat is read-only.' }
              : {}),
        }}
        {...(choice !== null ? { onChooseProvider: choice.openDialog } : {})}
        {...(resume !== undefined ? { resume } : {})}
      />
      {/* A sibling of the alert, never inside its live region. Credits
          purchases stay with the credits notices. */}
      <DesktopProviderChoiceDialog
        choice={choice}
        renderCreditsAction={(): null => null}
      />
    </>
  );
}
