import {
  renderProviderSwitchSeed,
  type PersistedChatMessage,
} from '@canopy/agent-transcript';
import type { PersistedChatTab } from '@canopy/agent-transcript/chat-state/types';
import type { ChatScopeKey } from './state/services/chat-state-contracts';
import type { ChatStateV2Repository } from './state/services/chat-state-v2-repository';

function laterMessages(
  messages: readonly PersistedChatMessage[],
  after: string | undefined,
): readonly PersistedChatMessage[] {
  const at = messages.findIndex(({ id }) => id === after);
  const last = messages[at];
  if (after === undefined || !last) return messages;
  const { id, timestamp } = last;
  const answeredBefore = {
    id,
    timestamp,
    role: 'assistant' as const,
    blocks: [],
  };
  return [answeredBefore, ...messages.slice(at + 1)];
}

export function copiedThroughMessage(
  agent: string,
  fork: PersistedChatTab['forkedFrom'],
): string | undefined {
  if (!fork || fork.continuedFromProvider) return undefined;
  return agent === 'antigravity' ||
    (agent === 'opencode' && fork.modelContext === 'visible-transcript')
    ? fork.atMessageId
    : undefined;
}

export async function renderOwedHistory(
  repository: Pick<ChatStateV2Repository, 'consumeTranscript'>,
  scope: ChatScopeKey,
  chatId: string,
  options: {
    readonly without?: string;
    readonly after?: string;
    readonly contextWindowTokens?: number;
  } = {},
): Promise<string> {
  const messages = await repository.consumeTranscript(
    scope,
    chatId,
    true,
    async (rows) => {
      const kept: PersistedChatMessage[] = [];
      for await (const message of rows)
        if (message.id !== options.without) kept.push(message);
      return kept;
    },
  );
  return renderProviderSwitchSeed({
    messages: laterMessages(messages, options.after),
    contextWindowTokens: options.contextWindowTokens,
  }).text;
}

export function losesForkedMessages(
  fork: PersistedChatTab['forkedFrom'],
): boolean {
  return (
    fork?.atMessageId !== undefined &&
    fork.continuedFromProvider === undefined &&
    fork.modelContext !== 'visible-transcript'
  );
}
