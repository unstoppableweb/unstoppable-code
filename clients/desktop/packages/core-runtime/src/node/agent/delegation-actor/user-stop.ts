import type { DelegationParentContext } from '../../chat/delegation/types';
import type {
  AgentDelegationResult,
  AgentDelegationSnapshot,
} from '@canopy/protocol/delegation';

export interface UserStopBroker {
  inspect(
    parent: DelegationParentContext,
    id: string,
  ): AgentDelegationSnapshot | undefined;
  list(
    parent: DelegationParentContext,
    filter: { underDelegationId: string },
  ): readonly AgentDelegationSnapshot[];
  stop(
    parent: DelegationParentContext,
    id: string,
    reason: 'user_cancelled',
    options?: { readonly expectedRunGeneration?: number },
  ): Promise<AgentDelegationResult<AgentDelegationSnapshot>>;
}

export async function stopDelegationForUser(options: {
  broker: UserStopBroker;
  parent: DelegationParentContext;
  delegationId: string;
  expectedRunGeneration?: number;
  retireWatchers: (delegationIds: ReadonlySet<string>) => Promise<void>;
}): Promise<AgentDelegationResult<AgentDelegationSnapshot>> {
  const { broker, parent, delegationId, expectedRunGeneration } = options;
  const moved = (): AgentDelegationSnapshot | undefined => {
    if (expectedRunGeneration === undefined) return undefined;
    const current = broker.inspect(parent, delegationId);
    return current?.runGeneration !== undefined &&
      current.runGeneration !== expectedRunGeneration
      ? current
      : undefined;
  };
  const subtree = (): ReadonlySet<string> =>
    new Set([
      delegationId,
      ...broker
        .list(parent, { underDelegationId: delegationId })
        .map((snapshot) => snapshot.delegationId),
    ]);
  const members = (): ReadonlyMap<
    string,
    { readonly runGeneration?: number; readonly parentId?: string }
  > =>
    new Map([
      [
        delegationId,
        { runGeneration: broker.inspect(parent, delegationId)?.runGeneration },
      ],
      ...broker
        .list(parent, { underDelegationId: delegationId })
        .map(
          (
            snapshot,
          ): [string, { runGeneration?: number; parentId?: string }] => [
            snapshot.delegationId,
            {
              runGeneration: snapshot.runGeneration,
              parentId: snapshot.parentDelegationId,
            },
          ],
        ),
    ]);
  const before = moved();
  if (before) return { ok: true, value: before };
  const known = broker.inspect(parent, delegationId) !== undefined;
  if (known) await options.retireWatchers(subtree());
  const after = moved();
  if (after) return { ok: true, value: after };
  if (expectedRunGeneration === undefined) {
    const result = await broker.stop(
      parent,
      delegationId,
      'user_cancelled',
      {},
    );
    if (result.ok) await options.retireWatchers(subtree());
    return result;
  }
  const stopped = members();
  const result = await broker.stop(parent, delegationId, 'user_cancelled', {
    expectedRunGeneration,
  });
  if (!result.ok) return result;
  const current = members();
  const unmoved = (id: string, depth = 0): boolean => {
    const before = stopped.get(id);
    if (before) return before.runGeneration === current.get(id)?.runGeneration;
    const parentId = current.get(id)?.parentId;
    return (
      parentId !== undefined &&
      depth < current.size &&
      unmoved(parentId, depth + 1)
    );
  };
  const settled = new Set(
    Array.from(current.keys()).filter((id) => unmoved(id)),
  );
  if (settled.size > 0) await options.retireWatchers(settled);
  return result;
}
