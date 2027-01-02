import { resumePausedTurnTimer } from '@canopy/agent-transcript';
export { pauseOpenTurnTimer } from '@canopy/agent-transcript';
import type {
  ChatRuntimeState,
  PersistedChatMessage,
} from '@canopy/agent-transcript/chat-state/types';
import type { PersistedChatBlock } from '@canopy/agent-transcript/types';

type TurnTimerBlock = Extract<PersistedChatBlock, { type: 'turn_timer' }>;

const ACTIVE_RUNTIME_STATUSES: ReadonlySet<ChatRuntimeState['status']> =
  new Set<ChatRuntimeState['status']>([
    'queued',
    'starting',
    'streaming',
    'awaiting_input',
    'completing',
  ]);

export function isActiveChatRuntime(
  runtime: ChatRuntimeState | undefined,
): boolean {
  return runtime !== undefined && ACTIVE_RUNTIME_STATUSES.has(runtime.status);
}

function turnTimerBlock(
  message: PersistedChatMessage,
): TurnTimerBlock | undefined {
  for (const block of message.blocks)
    if (block.type === 'turn_timer') return block;
  return undefined;
}

function isOpenTurnTimer(block: TurnTimerBlock): boolean {
  return (
    block.completedAt === null &&
    (block.pausedAt == null || block.resumedAt != null)
  );
}

function completionIsSettled(
  completedAt: number,
  previousRuntime: ChatRuntimeState | undefined,
): boolean {
  if (!isActiveChatRuntime(previousRuntime)) return true;
  const activeSince = previousRuntime?.activeTurn?.startedAt;
  return activeSince === undefined || completedAt < activeSince;
}

function continuationTimer(
  settled: TurnTimerBlock,
  completedAt: number,
  now: number,
): TurnTimerBlock {
  return {
    type: 'turn_timer',
    ...(settled.startedAt !== undefined
      ? { startedAt: settled.startedAt }
      : {}),
    pausedAt: completedAt,
    resumedAt: now,
    accumulatedPausedDurationMs:
      Math.max(0, settled.accumulatedPausedDurationMs ?? 0) +
      Math.max(0, now - completedAt),
    completedAt: null,
  };
}

export function releaseTurnTimerPause(
  messages: PersistedChatMessage[],
  runtime: ChatRuntimeState | undefined,
  ownerId: string,
  releasedAt: number,
): PersistedChatMessage[] {
  const released = resumePausedTurnTimer(messages, releasedAt, ownerId);
  if (
    released === messages ||
    runtime === undefined ||
    isActiveChatRuntime(runtime)
  )
    return released;
  const unchanged = new Set(messages);
  return released.map((message) => {
    const block = turnTimerBlock(message);
    if (unchanged.has(message) || !block || !isOpenTurnTimer(block))
      return message;
    return {
      ...message,
      blocks: message.blocks.map((candidate) =>
        candidate === block ? { ...block, completedAt: releasedAt } : candidate,
      ),
    };
  });
}

export interface SettledTurnTimerGuardInput {
  previous: readonly PersistedChatMessage[];
  next: PersistedChatMessage[];
  previousRuntime: ChatRuntimeState | undefined;
  nextRuntime: ChatRuntimeState;
  now: number;
  createMessageId: () => string;
}

export function preserveSettledTurnTimers(
  input: SettledTurnTimerGuardInput,
): PersistedChatMessage[] {
  const settledById = new Map<
    string,
    { block: TurnTimerBlock; completedAt: number }
  >();
  for (const message of input.previous) {
    const block = turnTimerBlock(message);
    if (
      block &&
      typeof block.completedAt === 'number' &&
      completionIsSettled(block.completedAt, input.previousRuntime)
    )
      settledById.set(message.id, { block, completedAt: block.completedAt });
  }
  if (settledById.size === 0) return input.next;

  const previousById = new Map(
    input.previous.map((message) => [message.id, message]),
  );
  let reopened: { block: TurnTimerBlock; completedAt: number } | undefined;
  let changed = false;
  const next = input.next.map((message) => {
    const settled = settledById.get(message.id);
    if (!settled) return message;
    const block = turnTimerBlock(message);
    if (!block || block.completedAt !== null) return message;
    const original = previousById.get(message.id);
    if (!original) return message;
    changed = true;
    reopened = settled;
    return original;
  });
  if (!changed) return input.next;
  if (
    reopened === undefined ||
    !isActiveChatRuntime(input.nextRuntime) ||
    next.some((message) => {
      const block = turnTimerBlock(message);
      return block !== undefined && isOpenTurnTimer(block);
    })
  )
    return next;
  return [
    ...next,
    {
      id: input.createMessageId(),
      role: 'system',
      timestamp: input.now,
      blocks: [
        continuationTimer(reopened.block, reopened.completedAt, input.now),
      ],
    },
  ];
}
