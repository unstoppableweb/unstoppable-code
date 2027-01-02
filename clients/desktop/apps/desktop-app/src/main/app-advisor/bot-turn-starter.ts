import {
  isBotFreeOrigins,
  sentByPerson,
} from '@canopy/core-runtime/node/agent/worker-turn-surface';
import type {
  ChatSendMessageRequest,
  PersistedChatMessage,
} from '@canopy/desktop-shared/types';
import { isSlackAmbientMessageId } from '@canopy/protocol/remote-control/channels';

function savedByPerson(message: PersistedChatMessage): boolean {
  const { userMessageSource: source } = message;
  return (
    message.role === 'user' &&
    (source === 'human' || source === 'auto_resume') &&
    !isSlackAmbientMessageId(message.id) &&
    isBotFreeOrigins(Reflect.get(message, 'botModeOrigins')) &&
    [
      'agentSent',
      'watcherFired',
      'scopedCaller',
      'botModeOriginsUnrecorded',
    ].every((field) => Reflect.get(message, field) === undefined)
  );
}

async function resumesPersonsMessage(
  request: ChatSendMessageRequest,
): Promise<boolean> {
  const [{ savedMessage }, { readCommittedChatTurns }] = await Promise.all([
    import('../lib/resumed-agent-rules'),
    import('../lib/committed-chat-scope'),
  ]);
  const { projectId, worktreeId, chatId, userMessageId } = request;
  const saved = await readCommittedChatTurns({ projectId, worktreeId });
  const interrupted = Object.entries(
    saved?.tabsFile.tabs.find(({ id }) => id === chatId)?.interruptedTurns ??
      {},
  );
  const behind = (id: string, named: string | undefined): string[] => [
    ...(named === undefined ? [] : [named]),
    ...interrupted
      .filter(([, { resumedBy }]) => resumedBy === id)
      .map(([turnId]) => turnId),
  ];
  const seen = new Set([userMessageId]);
  const waiting = behind(
    userMessageId,
    request.autoResume?.resumesUserMessageId,
  );
  if (waiting.length === 0) return false;
  for (let id = waiting.pop(); id !== undefined; id = waiting.pop()) {
    if (seen.has(id)) continue;
    seen.add(id);
    const { message, fromSchedule } = await savedMessage(request, id);
    if (!message || fromSchedule || !savedByPerson(message)) return false;
    const next = behind(id, message.autoResume?.resumesUserMessageId);
    if (message.userMessageSource === 'auto_resume' && next.length === 0)
      return false;
    waiting.push(...next);
  }
  return true;
}

export async function isStartedByPerson(
  request: ChatSendMessageRequest,
): Promise<boolean> {
  if (!sentByPerson({ ...request })) return false;
  if (!request.autoResume && !request.resumesInterruptedTurn) return true;
  return resumesPersonsMessage(request).catch(() => false);
}
