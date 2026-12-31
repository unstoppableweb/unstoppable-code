import { isRootUserTurnBoundary } from '../lib/turn-boundary';
import type { PersistedChatMessage } from '../types';
import type { RemoteControlChatMessage } from '@canopy/protocol/remote-control/shell';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export interface TurnTimerEndRecords {
  turnEnds?: Readonly<
    Record<string, { outcome: 'completed' | 'failed' | 'cancelled' }>
  >;
  unacceptedTurnEnds?: Readonly<Record<string, 'failed' | 'cancelled'>>;
  interruptedTurns?: Readonly<Record<string, unknown>>;
}

function turnTimerEndOwner(
  message: PersistedChatMessage,
  turnPrompt: string | undefined,
): string | undefined {
  const block = message.blocks[0];
  if (block?.type !== 'turn_timer') return undefined;
  if (block.turnId === undefined) return turnPrompt;
  return block.userMessageId ?? `${message.id}:wake`;
}

export function withTurnTimerEnds(
  rootMessages: readonly PersistedChatMessage[],
  projected: readonly RemoteControlChatMessage[],
  records: TurnTimerEndRecords,
): RemoteControlChatMessage[] {
  const latestTimerByOwner = new Map<string, string>();
  const owners: (string | undefined)[] = [];
  let prompt: string | undefined;
  for (const message of rootMessages) {
    if (isRootUserTurnBoundary(message)) prompt = message.id;
    const owner = turnTimerEndOwner(message, prompt);
    owners.push(owner);
    if (owner !== undefined) latestTimerByOwner.set(owner, message.id);
  }
  return projected.map((message, index) => {
    const source = rootMessages[index];
    const owner = owners[index];
    if (
      source === undefined ||
      owner === undefined ||
      !message.parts?.some((part) => part.kind === 'turn_timer')
    )
      return message;
    const latest = latestTimerByOwner.get(owner) === source.id;
    const recorded = latest
      ? (records.turnEnds?.[owner]?.outcome ??
        records.unacceptedTurnEnds?.[owner])
      : undefined;
    const interrupted =
      latest && records.interruptedTurns?.[owner] !== undefined;
    return {
      ...message,
      parts: message.parts.map((part) => {
        if (
          part.kind !== 'turn_timer' ||
          !isRecord(part.data) ||
          typeof part.data.completedAt !== 'number'
        )
          return part;
        const own = part.data.outcome;
        const end =
          recorded === 'failed' || recorded === 'cancelled'
            ? recorded
            : interrupted
              ? 'interrupted'
              : recorded === undefined &&
                  (own === 'failed' || own === 'cancelled')
                ? own
                : undefined;
        return end === undefined
          ? part
          : { ...part, data: { ...part.data, endReason: end } };
      }),
    };
  });
}
