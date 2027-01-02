import type { AgentArtifactReceiptV1 } from './index';

export type AgentArtifactTurnRelation = 'launched' | 'watching';

export function agentArtifactTurnRelation(
  receipt: AgentArtifactReceiptV1,
): AgentArtifactTurnRelation {
  return receipt.operation === 'pipeline.watch' ||
    receipt.operation === 'github.watch'
    ? 'watching'
    : 'launched';
}

export interface AgentActivityPlacement {
  readonly byTurn: Readonly<Record<string, readonly AgentArtifactReceiptV1[]>>;
  readonly live: readonly AgentArtifactReceiptV1[];
}

function isRunReceipt(receipt: AgentArtifactReceiptV1): boolean {
  return (
    receipt.kind === 'pipeline_run' || receipt.kind === 'github_workflow_run'
  );
}

function sameReceipts(
  left: readonly AgentArtifactReceiptV1[] | undefined,
  right: readonly AgentArtifactReceiptV1[],
): left is readonly AgentArtifactReceiptV1[] {
  return (
    left !== undefined &&
    left.length === right.length &&
    left.every((receipt, index) => receipt === right[index])
  );
}

export function placeAgentActivity(
  byTurn: Readonly<Record<string, readonly AgentArtifactReceiptV1[]>>,
  turnIds: readonly string[],
  liveRunKeys: ReadonlySet<string>,
  previous?: AgentActivityPlacement,
): AgentActivityPlacement {
  const homeTurn = new Map<string, string>();
  const homeIsLaunch = new Set<string>();
  const liveReceipt = new Map<string, AgentArtifactReceiptV1>();
  for (const turnId of turnIds) {
    for (const receipt of byTurn[turnId] ?? []) {
      if (!isRunReceipt(receipt)) continue;
      const key = receipt.dedupeKey;
      const launched = agentArtifactTurnRelation(receipt) === 'launched';
      if (launched || !homeIsLaunch.has(key)) {
        homeTurn.set(key, turnId);
        if (liveRunKeys.has(key)) liveReceipt.set(key, receipt);
      }
      if (launched) homeIsLaunch.add(key);
    }
  }

  let changed = previous === undefined;
  const placedByTurn: Record<string, readonly AgentArtifactReceiptV1[]> = {};
  for (const turnId of turnIds) {
    const receipts = byTurn[turnId];
    if (!receipts) continue;
    const kept = receipts.filter(
      (receipt) =>
        !isRunReceipt(receipt) ||
        (!liveRunKeys.has(receipt.dedupeKey) &&
          homeTurn.get(receipt.dedupeKey) === turnId &&
          (agentArtifactTurnRelation(receipt) === 'launched' ||
            !homeIsLaunch.has(receipt.dedupeKey))),
    );
    const prior = previous?.byTurn[turnId];
    const placed =
      kept.length === receipts.length
        ? receipts
        : sameReceipts(prior, kept)
          ? prior
          : kept;
    if (placed !== prior) changed = true;
    placedByTurn[turnId] = placed;
  }
  if (
    previous &&
    Object.keys(previous.byTurn).length !== Object.keys(placedByTurn).length
  ) {
    changed = true;
  }

  const liveList = Array.from(liveReceipt.values());
  const live = sameReceipts(previous?.live, liveList)
    ? previous.live
    : liveList;
  if (live !== previous?.live) changed = true;

  return !changed && previous ? previous : { byTurn: placedByTurn, live };
}
