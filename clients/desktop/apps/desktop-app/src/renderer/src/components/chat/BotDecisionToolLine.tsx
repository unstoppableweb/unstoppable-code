import { localSendOwner, ownsLocalSend } from '@/stores/chat/local-send-owner';
import { memo, useCallback, useRef, useState, type JSX } from 'react';
import { BotDecisionLine } from '@canopy/ui-shared/components/bots';
import {
  botDecisionOverrideFollowUp,
  botDecisionOverrideLabel,
  readBotDecisionOverrideMarker,
  type BotDecision,
  type BotDecisionOverrideKind,
} from '@canopy/desktop-shared/lib/bot-decisions';
import { reportClientAppError } from '@canopy/desktop-instrumentation/client';
import {
  useChatStore,
  useChatTabRenderState,
  type ChatMessage,
} from '@/stores/chatStore';
import { localProposalChat } from './bot-proposal-rows';
import { useChatHere } from './resolve-chat-target';

const NO_MESSAGES: readonly ChatMessage[] = [];

const overridesByTranscript = new WeakMap<
  readonly ChatMessage[],
  ReadonlyMap<string, BotDecisionOverrideKind>
>();

function overridesOf(
  messages: readonly ChatMessage[],
): ReadonlyMap<string, BotDecisionOverrideKind> {
  const cached = overridesByTranscript.get(messages);
  if (cached) return cached;
  const overrides = new Map<string, BotDecisionOverrideKind>();
  for (const message of messages) {
    if (message.role !== 'system') continue;
    for (const block of message.blocks) {
      if (block.type !== 'text') continue;
      const marker = readBotDecisionOverrideMarker(block.botDecisionOverride);
      if (marker && !overrides.has(marker.toolUseId))
        overrides.set(marker.toolUseId, marker.kind);
    }
  }
  overridesByTranscript.set(messages, overrides);
  return overrides;
}

const NOT_SENT =
  'Override saved, but the message to the Bot was not sent. Tell the Bot in the chat.';
const FAILED = "Couldn't override. Try again.";
const UNAVAILABLE = "This decision can't be overridden here.";

export const BotDecisionToolLine = memo(function BotDecisionToolLine({
  decision,
  toolUseId,
  chatId,
}: {
  decision: BotDecision;
  toolUseId: string;
  chatId: string | undefined;
}): JSX.Element {
  const localChat = localProposalChat(chatId);
  const { target } = useChatHere(localChat);
  const recordedKind = useChatTabRenderState(
    target,
    ({ tab }) =>
      overridesOf(tab?.messages ?? NO_MESSAGES).get(toolUseId) ?? null,
  );
  const [sentKind, setSentKind] = useState<BotDecisionOverrideKind | null>(
    null,
  );
  const [pending, setPending] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const sending = useRef(false);

  const onOverride = useCallback((): void => {
    if (target === null || sending.current) return;
    const localAccountEpoch = localSendOwner(target.projectId);
    sending.current = true;
    setPending(true);
    setProblem(null);
    void (async (): Promise<void> => {
      try {
        const result = await window.api.botProposals.overrideDecision({
          ...target,
          toolUseId,
        });
        if (!ownsLocalSend(localAccountEpoch)) return;
        if (result.status === 'already') {
          setSentKind(result.kind);
          return;
        }
        if (result.status !== 'recorded') {
          setProblem(UNAVAILABLE);
          return;
        }
        setSentKind(result.kind);
        try {
          await useChatStore
            .getState()
            .sendMessage(
              botDecisionOverrideFollowUp(result.kind, decision),
              undefined,
              target,
              'typed',
              { localAccountEpoch },
            );
        } catch (error: unknown) {
          reportClientAppError(error);
          setProblem(NOT_SENT);
        }
      } catch (error: unknown) {
        reportClientAppError(error);
        setProblem(FAILED);
      } finally {
        sending.current = false;
        setPending(false);
      }
    })();
  }, [decision, target, toolUseId]);

  const overriddenKind = recordedKind ?? sentKind;
  return (
    <BotDecisionLine
      what={decision.what}
      reason={decision.reason}
      overriddenLabel={
        overriddenKind === null
          ? null
          : botDecisionOverrideLabel(overriddenKind)
      }
      pending={pending}
      problem={problem}
      {...(target !== null ? { onOverride } : {})}
    />
  );
});
