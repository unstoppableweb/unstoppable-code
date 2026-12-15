import {
  createInMemoryAgentActionLimits,
  type AgentActionLimitRequest,
  type AgentActionLimitReservation,
  type AgentActionLimitsPort,
} from '../../limits';
import { createLimitCommitFailures } from '../limit-failures';
import { runAgentActionLimitsConformance } from '../limits';

const request = (
  idempotencyKey: string,
  attemptId = `attempt-${idempotencyKey}`,
): AgentActionLimitRequest => ({
  kind: 'chat.create',
  turnKey: 'turn-1',
  actorKey: 'actor-1',
  parentChatId: 'chat-1',
  parentDepth: 0,
  idempotencyKey,
  attemptId,
});

class ClassLimits implements AgentActionLimitsPort {
  readonly #inner = createInMemoryAgentActionLimits({
    limits: { perParentTurn: 1, perUserPerHour: 5, maxDepth: 2 },
  });

  reserve(
    input: AgentActionLimitRequest,
  ): Promise<AgentActionLimitReservation> {
    return this.#inner.reserve(input);
  }
}

describe('createLimitCommitFailures', () => {
  it('rejects only the next commit, without counting it', async () => {
    const failures = createLimitCommitFailures();
    const limits = failures.wrap(new ClassLimits());
    const first = await limits.reserve(request('write-1'));
    if (!first.ok) throw new Error('expected a reservation');
    failures.failNextCommit();
    await expect(first.commit()).rejects.toThrow(
      'The limits store did not record the commit.',
    );
    await first.release();
    const second = await limits.reserve(request('write-2'));
    if (!second.ok) throw new Error('expected the released slot');
    await expect(second.commit()).resolves.toBeUndefined();
    await expect(limits.reserve(request('write-3'))).resolves.toEqual({
      ok: false,
      reason: 'per_turn',
      limit: 1,
    });
  });

  it('delegates the uncertain mark and ownership of a wrapped reservation', async () => {
    const failures = createLimitCommitFailures();
    const limits = failures.wrap(new ClassLimits());
    const original = await limits.reserve(request('write-1', 'original'));
    if (!original.ok) throw new Error('expected a reservation');
    failures.failNextCommit();
    await expect(original.commit()).rejects.toThrow();
    await original.markUncertain();
    const retry = await limits.reserve(request('write-1', 'retry'));
    if (!retry.ok) throw new Error('expected the held reservation');
    expect(retry.ownerAttemptId).toBe('retry');
    await retry.release();
    await expect(limits.reserve(request('write-2'))).resolves.toEqual({
      ok: false,
      reason: 'per_turn',
      limit: 1,
    });
  });
});

describe('in-memory limits port', () => {
  runAgentActionLimitsConformance({ describe, it }, (limits) =>
    createInMemoryAgentActionLimits({ limits }),
  );
});
