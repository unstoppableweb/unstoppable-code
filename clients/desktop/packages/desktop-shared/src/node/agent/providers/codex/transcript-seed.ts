import {
  fitTranscript,
  type TranscriptItem,
} from '@canopy/execution-engine/node/codex-runtime/transcript-budget';
import type { PersistedChatMessage } from '@canopy/desktop-shared/types';
import type { JsonValue } from '@canopy/execution-engine/node/codex-runtime/generated/serde_json/JsonValue';
import { codexProviderHostPort } from '@canopy/core-runtime/node/agent/providers/codex';
import { readCodexReconstructionSeed } from './reconstruction-seed-store';
import { persistedMessagesToCodexSeedItems as projectTranscript } from '@canopy/execution-engine/node/codex-runtime/saved-chat-history';
import {
  codexSettingsQuestionId,
  unsentPromptErrorId,
} from '@canopy/agent-transcript/lib/turn-boundary';
import { isBotTriggerLostMessageId } from '@canopy/protocol/bots/bot-triggers';

export function persistedMessagesToCodexSeedItems(
  messages: readonly PersistedChatMessage[],
): TranscriptItem[] {
  const rows = new Set(messages.map(({ id }) => id));
  return projectTranscript(
    messages.filter(
      ({ id }) =>
        !isBotTriggerLostMessageId(id) &&
        !(
          rows.has(codexSettingsQuestionId(id)) &&
          rows.has(unsentPromptErrorId(id))
        ),
    ),
  );
}

export async function loadPersistedCodexFallbackSeedItems(options: {
  projectId: string;
  worktreeId: string;
  chatId: string;
  excludeMessageId?: string;
}): Promise<JsonValue[]> {
  const tabs = await codexProviderHostPort().workspaceAndChat.readChatTabsFile(
    options.projectId,
    options.worktreeId,
  );
  const tab = tabs.tabs.find((candidate) => candidate.id === options.chatId);
  if (tab?.codexReconstructionSeedId) {
    const retainedSeed = await readCodexReconstructionSeed(
      tab.codexReconstructionSeedId,
    ).catch(() => []);
    if (retainedSeed.length > 0) return retainedSeed;
  }
  const messages = tab
    ? await codexProviderHostPort().workspaceAndChat.readChatTranscript(
        options.projectId,
        options.worktreeId,
        options.chatId,
        true,
      )
    : [];
  return tab
    ? persistedMessagesToCodexSeedItems(
        options.excludeMessageId
          ? messages.filter(
              (message) => message.id !== options.excludeMessageId,
            )
          : messages,
      )
    : [];
}

export async function loadCodexForkContinuation(options: {
  projectId: string;
  worktreeId: string;
  chatId: string;
  excludeMessageId?: string;
}): Promise<{ threadId: string } | { seedItems: JsonValue[] } | undefined> {
  const tabs = await codexProviderHostPort().workspaceAndChat.readChatTabsFile(
    options.projectId,
    options.worktreeId,
  );
  const tab = tabs.tabs.find((candidate) => candidate.id === options.chatId);
  if (!tab?.forkedFrom) return undefined;
  if (tab.forkedFrom.continuedFromProvider) return undefined;
  if (tab.sdkSessionId) return { threadId: tab.sdkSessionId };
  const messages =
    await codexProviderHostPort().workspaceAndChat.readChatTranscript(
      options.projectId,
      options.worktreeId,
      options.chatId,
      true,
    );
  const boundaryId = tab.forkedFrom.atMessageId;
  const boundaryIndex = boundaryId
    ? messages.findIndex((message) => message.id === boundaryId)
    : -1;
  if (boundaryId && boundaryIndex < 0)
    throw new Error(
      'The forked conversation history is incomplete. Retry after its history is available.',
    );
  const currentIndex = options.excludeMessageId
    ? messages.findIndex((message) => message.id === options.excludeMessageId)
    : -1;
  const sourceMessages = boundaryId
    ? messages.slice(0, boundaryIndex + 1)
    : messages.slice(0, currentIndex < 0 ? undefined : currentIndex);
  if (sourceMessages.every(({ id }) => isBotTriggerLostMessageId(id)))
    return undefined;
  const seedItems = persistedMessagesToCodexSeedItems(sourceMessages);
  if (seedItems.length === 0) {
    throw new Error(
      'The forked conversation could not be restored. Retry after its history is available.',
    );
  }
  return { seedItems: fitTranscript(seedItems) };
}
