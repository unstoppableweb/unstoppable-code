import type { DelegationParentContext } from '../../chat/delegation/types';
import type {
  AgentDelegationResult,
  AgentDelegationSnapshot,
} from '@canopy/protocol/delegation';

export interface StopAllBroker {
  list(parent: DelegationParentContext): readonly AgentDelegationSnapshot[];
  stop(
    parent: DelegationParentContext,
    id: string,
    reason: 'user_cancelled',
  ): Promise<AgentDelegationResult<AgentDelegationSnapshot>>;
  activeCount(parent: DelegationParentContext): number;
  queuedCount(parent: DelegationParentContext): number;
}

export interface StopAllChat {
  holdStopAllFence(): () => void;
  fenceNotices(): Promise<void>;
  nextActivity(ms: number): Promise<void>;
  retireWatchers(): Promise<void>;
}

export type StopAllRootStop = (
  snapshot: AgentDelegationSnapshot,
  brokerStop: () => Promise<AgentDelegationResult<unknown>>,
) => Promise<AgentDelegationResult<unknown>>;

export interface StopAllOutcome {
  readonly stopped: number;
  readonly delegationIds: readonly string[];
}

const STOP_ALL_MAX_ROUNDS = 20;
const STOP_ALL_SETTLE_MS = 50;

export function isLiveDelegation(snapshot: AgentDelegationSnapshot): boolean {
  return snapshot.status === 'pending' || snapshot.status === 'running';
}

function liveSubtrees(
  snapshots: readonly AgentDelegationSnapshot[],
): Map<string, string[]> {
  const byId = new Map(
    snapshots.map((snapshot) => [snapshot.delegationId, snapshot]),
  );
  const live = new Set(
    snapshots.filter(isLiveDelegation).map((snapshot) => snapshot.delegationId),
  );
  const subtreeOf = (id: string): string => {
    let top = id;
    let ancestor = byId.get(id)?.parentDelegationId;
    for (let depth = 0; depth < 10 && ancestor; depth += 1) {
      if (live.has(ancestor)) top = ancestor;
      ancestor = byId.get(ancestor)?.parentDelegationId;
    }
    return top;
  };
  const members = new Map<string, string[]>();
  for (const id of Array.from(live)) {
    const top = subtreeOf(id);
    members.set(top, [...(members.get(top) ?? []), id]);
  }
  return members;
}

type StopAllResult = AgentDelegationResult<StopAllOutcome>;

const inFlight = new Map<string, Promise<StopAllResult>>();

export function joinStopAll(
  key: string,
  start: () => Promise<StopAllResult>,
): Promise<StopAllResult> {
  const running = inFlight.get(key);
  if (running) return running;
  const started = start().finally(() => {
    if (inFlight.get(key) === started) inFlight.delete(key);
  });
  inFlight.set(key, started);
  return started;
}

export async function stopAllUnderFence(options: {
  broker: StopAllBroker;
  parent: DelegationParentContext;
  chat: StopAllChat;
  signal?: AbortSignal;
  stopRoot?: StopAllRootStop;
  settleMs?: number;
}): Promise<StopAllResult> {
  const { chat } = options;
  const release = chat.holdStopAllFence();
  try {
    await chat.fenceNotices();
    await chat.retireWatchers();
    const result = await stopEveryLiveSubtree(options);
    if (result.ok) await chat.retireWatchers();
    return result;
  } finally {
    release();
  }
}

async function stopEveryLiveSubtree({
  broker,
  parent,
  chat,
  signal,
  stopRoot = (_snapshot, brokerStop) => brokerStop(),
  settleMs = STOP_ALL_SETTLE_MS,
}: Parameters<typeof stopAllUnderFence>[0]): Promise<
  AgentDelegationResult<StopAllOutcome>
> {
  const stopped = new Set<string>();
  const outcome = (): StopAllOutcome => ({
    stopped: stopped.size,
    delegationIds: Array.from(stopped).sort(),
  });
  for (let round = 0; round < STOP_ALL_MAX_ROUNDS; round += 1) {
    signal?.throwIfAborted();
    const snapshots = broker.list(parent);
    const subtrees = liveSubtrees(snapshots);
    if (subtrees.size === 0) {
      if (broker.activeCount(parent) + broker.queuedCount(parent) === 0)
        return { ok: true, value: outcome() };
      await chat.nextActivity(settleMs);
      continue;
    }
    const byId = new Map(
      snapshots.map((snapshot) => [snapshot.delegationId, snapshot]),
    );
    const outcomes = await Promise.all(
      Array.from(subtrees.keys(), (id) => {
        const brokerStop = (): Promise<AgentDelegationResult<unknown>> =>
          broker.stop(parent, id, 'user_cancelled');
        const snapshot = byId.get(id);
        return snapshot ? stopRoot(snapshot, brokerStop) : brokerStop();
      }),
    );
    const failure = outcomes.find((result) => !result.ok);
    if (failure && !failure.ok) return failure;
    for (const members of Array.from(subtrees.values()))
      for (const id of members) stopped.add(id);
  }
  signal?.throwIfAborted();
  if (
    broker.list(parent).some(isLiveDelegation) ||
    broker.activeCount(parent) + broker.queuedCount(parent) > 0
  )
    return {
      ok: false,
      error: {
        code: 'runtime_error',
        message: 'Some delegates are still running. Try again.',
        retryable: true,
      },
    };
  return { ok: true, value: outcome() };
}
