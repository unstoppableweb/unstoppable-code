import { randomUUID } from 'node:crypto';
import type { LostBotTriggerEvent } from '@canopy/protocol/bots/bot-triggers';
import {
  CORE_CHAT_INGEST_GRANT,
  CoreChatLifecycleResultSchema,
  CoreChatUpdateParamsSchema,
} from '@canopy/protocol/canopy-core';
import { untilAborted } from '../lib/until-aborted';
import {
  openDaemonChatSession,
  typedChatDaemonError,
} from './daemon-chat-session';

const RECORD_LIMIT_MS = 10_000;

export async function recordLostBotTriggerOnDaemon(
  {
    projectId,
    worktreeId,
    chatId,
  }: {
    readonly projectId: string;
    readonly worktreeId: string;
    readonly chatId: string;
  },
  event: LostBotTriggerEvent & { readonly eventKey: string },
): Promise<'saved' | 'chat-not-found'> {
  const commandId = `bot-trigger-lost-${randomUUID()}`;
  const params = CoreChatUpdateParamsSchema.parse({
    projectId,
    worktreeId,
    commandId,
    origin: 'desktop',
    action: { type: 'chat.record_lost_bot_trigger', tabId: chatId, ...event },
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
    case 'already_applied':
      return 'saved';
    case 'not_found':
      return 'chat-not-found';
    default:
      throw new Error(reason ?? `The row was not saved (${outcome}).`);
  }
}
