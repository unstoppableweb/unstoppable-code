import { FAILED_TURN_RETRY_PREFIX } from '@canopy/protocol/remote-control';
import { useCallback, useEffect, useRef, type JSX } from 'react';
import { reportClientAppError } from '@canopy/desktop-instrumentation/client';
import { computeUsageLimitResumePrompt } from '@canopy/execution-engine/lib/usage-limit-resume-prompt';
import {
  GatewayTurnFailedNotice,
  type GatewayTurnFailedNoticeResume,
} from '@canopy/ui-app/chat-panel';
import { useIsGuestCredential } from '@/hooks/useIsGuestCredential';
import { newComposerMessageId } from '@/stores/chat/ids';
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
  readonly target: ChatBannerTarget | null;
  readonly failure: DesktopGatewayTurnFailure | null;
  readonly providerChoice: DesktopProviderChoiceContext | undefined;
  readonly sourceKey: string;
  readonly resume?: GatewayTurnFailedNoticeResume;
}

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
    const liveTab = useChatStore
      .getState()
      .worktreeChats[`${target.projectId}/${target.worktreeId}`]?.tabs.find(
        (candidate) => candidate.id === target.chatId,
      );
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
              userMessageId: newComposerMessageId(
                `${FAILED_TURN_RETRY_PREFIX}-${crypto.randomUUID()}`,
              ),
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
      <DesktopProviderChoiceDialog
        choice={choice}
        renderCreditsAction={(): null => null}
      />
    </>
  );
}
