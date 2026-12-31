import type {
  TurnEnded,
  TurnOrigin,
  TurnStarted,
} from '@canopy/protocol/canopy-core';
import type { ChatStateService } from '../../services/chat-state-service';
import { ChatTurnStateHandoff } from '../../services/chat-turn-state-handoff';

export interface TurnLifecycleChat {
  projectId: string;
  worktreeId: string;
  chatId: string;
  provider?: TurnStarted['provider'];
}

export interface TurnLifecycleFields {
  sequence: number;
  turnId: string;
  atMs: number;
  userMessageIds?: string[];
  origin?: TurnOrigin;
}

function binding(
  chat: TurnLifecycleChat,
  fields: TurnLifecycleFields,
): Omit<TurnStarted, 'eventId' | 'type' | 'phase' | 'startedAtMs'> {
  const userMessageIds = fields.userMessageIds ?? [];
  return {
    version: 1 as const,
    provider: chat.provider ?? 'claude',
    projectId: chat.projectId,
    worktreeId: chat.worktreeId,
    chatId: chat.chatId,
    sequence: fields.sequence,
    observedAtMs: fields.atMs,
    turnId: fields.turnId,
    origin: fields.origin ?? (userMessageIds.length ? 'user' : 'autonomous'),
    binding: userMessageIds.length ? ('bound' as const) : ('unbound' as const),
    submissionIds: [],
    userMessageIds,
    providerUserMessageUuids: [],
  };
}

export function turnStarted(
  chat: TurnLifecycleChat,
  fields: TurnLifecycleFields,
): TurnStarted {
  return {
    ...binding(chat, fields),
    eventId: `${fields.turnId}:started:${String(fields.sequence)}`,
    type: 'TurnStarted',
    phase: 'start',
    startedAtMs: fields.atMs,
  };
}

export function turnEnded(
  chat: TurnLifecycleChat,
  fields: TurnLifecycleFields & {
    outcome?: TurnEnded['outcome'];
    source?: TurnEnded['source'];
  },
): TurnEnded {
  return {
    ...binding(chat, fields),
    eventId: `${fields.turnId}:ended:${String(fields.sequence)}`,
    type: 'TurnEnded',
    endedAtMs: fields.atMs,
    outcome: fields.outcome ?? 'completed',
    source: fields.source ?? 'result',
  };
}

export async function flushTurnState(service: ChatStateService): Promise<void> {
  const handoff: unknown = Reflect.get(service, 'turnHandoff');
  if (!(handoff instanceof ChatTurnStateHandoff))
    throw new Error('Chat state service did not create its turn handoff');
  await handoff.flushAll();
}

export async function observeTurn(
  service: ChatStateService,
  event: TurnStarted | TurnEnded,
): Promise<void> {
  service.observeTurnLifecycle(event);
  await flushTurnState(service);
}
