import { randomUUID } from 'node:crypto';
import type { BotMode } from '@canopy/protocol/bots/bot-mode';
import {
  CORE_CHAT_INGEST_GRANT,
  CoreChatLifecycleResultSchema,
  CoreChatUpdateParamsSchema,
} from '@canopy/protocol/canopy-core';
import type {
  BotModeChangeChat,
  BotModeChangeOutcome,
} from '../bots/bot-mode-change-row';
import { untilAborted } from '../lib/until-aborted';
import {
  openDaemonChatSession,
  typedChatDaemonError,
} from './daemon-chat-session';

const RECORD_LIMIT_MS = 10_000;

export async function recordBotModeChangeOnDaemon(
  { projectId, worktreeId, chatId }: BotModeChangeChat,
  before: BotMode | null | undefined,
  saved: BotMode | null,
): Promise<BotModeChangeOutcome> {
  const commandId = `bot-mode-change-${randomUUID()}`;
  const params = CoreChatUpdateParamsSchema.parse({
    projectId,
    worktreeId,
    commandId,
    origin: 'desktop',
    action: {
      type: 'chat.record_bot_mode_change',
      tabId: chatId,
      ...(before !== undefined && { before }),
      mode: saved,
    },
    _meta: { idempotencyKey: commandId },
  });
  let reply: unknown;
  try {
    const signal = AbortSignal.timeout(RECORD_LIMIT_MS);
    const client = await untilAborted(
      openDaemonChatSession('electron-main:chat-lifecycle', [
        'core.chat.write',
        CORE_CHAT_INGEST_GRANT,
      ]),
      signal,
    );
    reply = await client.instruction('core.chat.update', params, {
      signal,
      metadata: { idempotencyKey: commandId },
    });
  } catch (error) {
    throw typedChatDaemonError(error);
  }
  const { outcome, reason } = CoreChatLifecycleResultSchema.parse(reply);
  switch (outcome) {
    case 'applied':
      return 'recorded';
    case 'already_applied':
      return 'unchanged';
    case 'not_found':
      return 'chat-not-found';
    default:
      throw new Error(reason ?? `The row was not saved (${outcome}).`);
  }
}
