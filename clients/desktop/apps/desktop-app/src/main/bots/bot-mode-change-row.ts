/**
 * CAN-10204: the "Mode changed to … by you" row in a Bot's Primary chat.
 *
 * The `botMode` save of `bots:settings:save` (`ipc/bot-settings.ts`) is the
 * only caller: every window surface that changes a Bot's mode saves through
 * it, so no surface writes a row itself. After the settings save commits,
 * main appends at most one row in a chat-state transaction over the whole
 * transcript, serialized with every other writer of that chat, before the
 * save is acknowledged. Design: `__scratch__/can-10204-d0.md` (PR body).
 *
 * - A row is appended when the stored override changed (`before !== saved`),
 *   or, when that is not known to be so, only when the latest stored row
 *   names another mode: a retry, a lost reply or a second window choosing
 *   the same mode writes nothing, and a row lost after an unknown outcome is
 *   repaired by the next save.
 * - Ids and the fingerprint use a stored sequence, never a process token.
 * - Only the mode label is variable; nothing the person typed is echoed.
 */
import type { PersistedChatMessage } from '@canopy/agent-transcript/types';
import type { BotMode } from '@canopy/protocol/bots/bot-mode';
import type { BotId } from '@canopy/protocol/chat-targets';
import {
  botModeChangeMessageId,
  readBotModeChangeMarker,
  type BotModeChangeMarker,
} from '@canopy/desktop-shared/lib/bot-mode-change';
import { BOT_MODE_LABELS } from './bot-mode-instructions';

/** The plain text a reader that ignores the marker shows. */
export function botModeChangeText(mode: BotMode | null): string {
  return `Mode changed to ${mode === null ? 'the default' : BOT_MODE_LABELS[mode]} by you.`;
}

/** The latest valid mode row and the highest stored sequence. */
function readStoredRows(messages: readonly PersistedChatMessage[]): {
  readonly latest: BotModeChangeMarker | null;
  readonly maxSequence: number;
} {
  let latest: BotModeChangeMarker | null = null;
  let maxSequence = 0;
  for (const message of messages) {
    if (message.role !== 'system') continue;
    for (const block of message.blocks) {
      if (block.type !== 'text') continue;
      const marker = readBotModeChangeMarker(block.botModeChange);
      if (marker === null) continue;
      latest = marker;
      maxSequence = Math.max(maxSequence, marker.sequence);
    }
  }
  return { latest, maxSequence };
}

/**
 * The row to append after a save, or `null` for none. `before` is the
 * stored override read just before the save; `undefined` when unreadable.
 */
export function nextBotModeChangeRow(
  messages: readonly PersistedChatMessage[],
  before: BotMode | null | undefined,
  saved: BotMode | null,
  timestamp: number,
): PersistedChatMessage | null {
  const { latest, maxSequence } = readStoredRows(messages);
  const changed = before !== undefined && before !== saved;
  if (!changed && (latest === null || latest.mode === saved)) return null;
  const sequence = maxSequence + 1;
  return {
    id: botModeChangeMessageId(sequence),
    role: 'system',
    timestamp,
    blocks: [
      {
        type: 'text',
        text: botModeChangeText(saved),
        verbatim: true,
        botModeChange: { mode: saved, sequence },
      },
    ],
  };
}

export interface BotModeChangeChat {
  readonly projectId: string;
  readonly worktreeId: string;
  readonly chatId: string;
}

export type BotModeChangeOutcome =
  | 'recorded'
  | 'unchanged'
  | 'no-primary'
  | 'chat-not-found';

export interface BotModeChangeRecorderDependencies {
  /** The Bot's Primary chat main may write, or `null` for none. */
  readPrimary: (botId: BotId) => Promise<BotModeChangeChat | null>;
  /** The chat-state transaction; `update` returns `null` to write nothing. */
  updateChat: (
    chat: BotModeChangeChat,
    update: (
      messages: readonly PersistedChatMessage[],
    ) => PersistedChatMessage | null,
  ) => Promise<{ chatFound: boolean }>;
  now?: () => number;
}

export type BotModeChangeRecorder = (
  botId: BotId,
  before: BotMode | null | undefined,
  saved: BotMode | null,
) => Promise<BotModeChangeOutcome>;

export function createBotModeChangeRecorder(
  dependencies: BotModeChangeRecorderDependencies,
): BotModeChangeRecorder {
  return async (botId, before, saved) => {
    const chat = await dependencies.readPrimary(botId);
    if (chat === null) return 'no-primary';
    let outcome: BotModeChangeOutcome = 'unchanged';
    const { chatFound } = await dependencies.updateChat(chat, (messages) => {
      const row = nextBotModeChangeRow(
        messages,
        before,
        saved,
        (dependencies.now ?? Date.now)(),
      );
      outcome = row === null ? 'unchanged' : 'recorded';
      return row;
    });
    return chatFound ? outcome : 'chat-not-found';
  };
}

/** Production wiring: the registry's Primary and main's chat state. */
export function createMainBotModeChangeRecorder(): BotModeChangeRecorder {
  return createBotModeChangeRecorder({
    async readPrimary(botId) {
      const [{ ensureBotRegistryLoaded }, { readBotPrimary }] =
        await Promise.all([
          import('../project-discovery/bots/registry'),
          import('./primary-chat'),
        ]);
      await ensureBotRegistryLoaded();
      const primary = readBotPrimary(botId);
      return primary === null
        ? null
        : {
            projectId: primary.projectId,
            worktreeId: primary.scopeId,
            chatId: primary.chatId,
          };
    },
    // No mutation ID: the scan in the transaction is the idempotency check.
    async updateChat(chat, update) {
      const { getChatStateService } =
        await import('../services/chat-state-service');
      const chatState = getChatStateService();
      const scope = { projectId: chat.projectId, worktreeId: chat.worktreeId };
      // Under the daemon chat route main holds no writer of the Bot's chat
      // store: no row (a non-goal of this slice), never a write to a copy
      // the window does not read.
      if (chatState.isDaemonScope(scope)) return { chatFound: false };
      let chatFound = false;
      await chatState.updateCompatibilityTab(scope, chat.chatId, (tab) => {
        chatFound = true;
        const message = update(tab.messages);
        return message
          ? { ...tab, messages: [...tab.messages, message] }
          : null;
      });
      return { chatFound };
    },
  });
}
