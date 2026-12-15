import { memo, useCallback, useMemo, useRef, useState, type JSX } from 'react';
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
import { resolveChat } from './resolve-chat-target';

const NO_MESSAGES: readonly ChatMessage[] = [];

// One scan per transcript snapshot, shared by every Decided row of the chat.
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

/**
 * A Bot's recorded decision as a "Decided" row (CAN-10156). Override asks
 * main to record it once in the chat's history, then sends the person's
 * follow-up to the Bot; the Bot does any undo with its normal actions.
 * Another computer's chat shows the row without Override.
 */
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
  const target = useMemo(
    () => (localChat ? (resolveChat(localChat)?.target ?? null) : null),
    [localChat],
  );
  // Only this row's Override kind, so other commits don't re-render it.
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
  // Blocks a second click before React re-renders the busy button.
  const sending = useRef(false);

  const onOverride = useCallback((): void => {
    if (target === null || sending.current) return;
    sending.current = true;
    setPending(true);
    setProblem(null);
    void (async (): Promise<void> => {
      try {
        const result = await window.api.botProposals.overrideDecision({
          ...target,
          toolUseId,
        });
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
