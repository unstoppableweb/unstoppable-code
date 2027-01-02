import { randomUUID } from 'node:crypto';
import type { AgentSettingsNotice } from '@canopy/core-runtime/node/agent/agent-settings';
import type { AgentChatTarget } from '@canopy/core-runtime/node/agent/session';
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

export async function recordSettingsNoticeOnDaemon(
  { projectId, worktreeId, chatId }: AgentChatTarget,
  notice: AgentSettingsNotice,
): Promise<void> {
  const commandId = `agent-settings-${randomUUID()}`;
  const params = CoreChatUpdateParamsSchema.parse({
    projectId,
    worktreeId,
    commandId,
    origin: 'desktop',
    action: { type: 'chat.record_withheld_settings', tabId: chatId, ...notice },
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
  if (outcome !== 'applied' && outcome !== 'already_applied')
    throw new Error(
      reason ?? `The settings notice was not saved (${outcome}).`,
    );
}
