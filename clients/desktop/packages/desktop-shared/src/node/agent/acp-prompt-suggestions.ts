import type { PromptSuggestion } from '@agentclientprotocol/sdk/unstable';
import {
  offerablePromptSuggestion,
  readPromptSuggestionsEnabledForAdvertising,
  sendPromptSuggestion,
  type AgentChatTarget,
  type AgentSessionSendOptions,
} from '@canopy/core-runtime/node/agent/session';
import { AcpPromptSuggestionTurn } from '@canopy/desktop-shared/node/acp/prompt-suggestions';

export interface AcpChatTurnSuggestions {
  advertise(): Promise<boolean>;
  offer(suggestions: readonly PromptSuggestion[]): void;
  freeze(): void;
  finish(
    outcome: 'completed' | 'cancelled' | 'failed',
    isCurrent: () => boolean,
  ): Promise<void>;
}

export function acpChatTurnSuggestions(
  send: AgentSessionSendOptions | undefined,
  interfacePort: Parameters<typeof sendPromptSuggestion>[0],
  target: AgentChatTarget,
): AcpChatTurnSuggestions | undefined {
  const userMessageId =
    send?.userInitiatedTurn === true ? send.userMessageId : undefined;
  if (!userMessageId) return undefined;
  const turn = new AcpPromptSuggestionTurn(
    (text) => offerablePromptSuggestion(text) !== null,
  );
  turn.start();
  let frozen = false;
  return {
    advertise: readPromptSuggestionsEnabledForAdvertising,
    offer: (suggestions) => {
      if (!frozen) turn.offer(suggestions);
    },
    freeze: () => {
      frozen = true;
    },
    async finish(outcome, isCurrent): Promise<void> {
      const text = turn.finish();
      if (text === null || outcome !== 'completed' || !isCurrent()) return;
      await sendPromptSuggestion(
        interfacePort,
        target,
        text,
        userMessageId,
        isCurrent,
      ).catch(() => undefined);
    },
  };
}
