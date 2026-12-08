// ---------------------------------------------------------------------------
// Workflow webhook retention. A settled run's results and its events'
// bodies are kept 24 hours after it settled, then deleted; GET answers
// `410 expired` after that. A run that hasn't settled is never pruned, and
// a callback still being retried keeps its body. The request row itself (its
// idempotency tombstone: token, binding, key hash and fingerprint) is kept
// at least 7 days from acceptance and until its results expired and its
// callbacks are done, so a retry with the same key within a week replays
// the original receipt instead of starting new work, and a run that settles
// late keeps its results for the full day; reusing a key after that can
// start new work. A setup that never finished is deleted a day after its
// last change, so failed setups don't fill the account's binding allowance;
// its computer is asked to stop it first, in case it recorded it. That step
// talks to computers, so it runs from the dispatch tick, never beside
// callback delivery. Bounded batches, oldest first.
// ---------------------------------------------------------------------------

import 'server-only';
import { WORKFLOW_WEBHOOK_LIMITS } from '@canopy/protocol/workflow-webhooks';
import { disableOnComputer } from './bindings';
import type { WorkflowWebhookDeps } from './deps';

const PRUNE_BATCH = 500;
const ABANDONED_SETUP_MS = 24 * 60 * 60_000;
/** Unfinished setups looked at per pass: each may ask its computer. */
const ABANDONED_SETUP_BATCH = 20;
const PRUNE_MAX_BATCHES = 10;

async function pruneBatches(run: () => Promise<number>): Promise<number> {
  let total = 0;
  for (let batch = 0; batch < PRUNE_MAX_BATCHES; batch += 1) {
    const count = await run();
    total += count;
    if (count < PRUNE_BATCH) break;
  }
  return total;
}

/** Expires results and deletes old tombstones. Never talks to computers. */
export async function pruneWorkflowWebhooks(
  deps: Pick<WorkflowWebhookDeps, 'store' | 'now'>,
): Promise<{ readonly results: number; readonly tombstones: number }> {
  const now = deps.now();
  const results = await pruneBatches(() =>
    deps.store.expireResults(
      new Date(now.getTime() - WORKFLOW_WEBHOOK_LIMITS.resultRetentionMs),
      now,
      PRUNE_BATCH,
    ),
  );
  const tombstones = await pruneBatches(() =>
    deps.store.deleteTombstones(
      new Date(now.getTime() - WORKFLOW_WEBHOOK_LIMITS.tombstoneRetentionMs),
      new Date(now.getTime() - WORKFLOW_WEBHOOK_LIMITS.resultRetentionMs),
      PRUNE_BATCH,
    ),
  );
  return { results, tombstones };
}

/**
 * Deletes setups that never finished, asking each one's computer to stop
 * it first. A setup the computer recorded but whose save never finished
 * here would otherwise leave its grant (and fixed values) there; the ask is
 * best effort, and an offline computer's copy can't be started once the row
 * is gone. Returns the number deleted.
 */
export async function removeAbandonedSetups(
  deps: Pick<WorkflowWebhookDeps, 'store' | 'now' | 'isOnline' | 'connector'>,
): Promise<number> {
  const now = deps.now();
  const abandoned = await deps.store.listAbandonedSetups(
    new Date(now.getTime() - ABANDONED_SETUP_MS),
    ABANDONED_SETUP_BATCH,
  );
  await Promise.all(
    abandoned.map((binding) =>
      disableOnComputer(deps, binding.userId, binding).catch(() => undefined),
    ),
  );
  return deps.store.deleteAbandonedSetups(
    abandoned.map((binding) => binding.id),
  );
}
