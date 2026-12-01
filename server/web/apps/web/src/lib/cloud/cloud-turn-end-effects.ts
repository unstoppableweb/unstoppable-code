// ---------------------------------------------------------------------------
// A cloud chat's turn-end side effects, run on the server (CAN-6105).
//
// When a turn ends, its usage is debited (`syncChatUsage`), a pending
// automatic branch rename may run (`attemptPendingBranchRename`) and the
// chat's watchers check again (`expediteCloudAgentWatchersForChat`), as do
// the cloud runs parked on a wait for it (`wakeParkedCloudRunWaits`,
// CAN-6857). These
// used to run only while a browser read the REST stream's finish frame. Now
// every send records `turnEffectsPendingAt`, and the `web-core-sweep` cron
// claims it once Core reports the session idle, so a background chat,
// a closed browser and the web core streams all get them. The REST stream
// and Core's v2 status event go through the same claim and finish sooner.
//
// The claim is a compare-and-swap on the exact marker that moves it to a
// lease a minute ahead, so one caller wins a given send, and a claim cut off
// by a restart is swept again once its lease runs out. Clearing and putting
// back both match the lease: a newer send overwrites the marker, and neither
// then touches it. Only the claim's holder renames and wakes; the stream
// also bills without one, which costs nothing because every debit is keyed by
// its usage request id. The marker is
// written with raw SQL so it never moves `updated_at`, which item-group
// recency reads: bookkeeping must not reorder a project's chats.
// ---------------------------------------------------------------------------

import { CoreApiError, getCoreFacade } from '@/lib/agentic-core/core-facade';
import {
  expediteCloudAgentWatchersForChat,
  isCoreTurnRunning,
} from '@/lib/agent-actions/cloud-watchers/service';
import { DebitWithOrgFallbackError } from '@/lib/billing/debit-with-org-fallback';
import { syncChatUsage } from '@/lib/cloud/cloud-billing';
import { attemptPendingBranchRename } from '@/lib/cloud/cloud-worktree-branch-rename';
import { loggerFor } from '@/lib/logger';
import { prisma } from '@/lib/prisma';

const log = loggerFor('cloud/turn-end-effects');

/** A send younger than this is left alone: its turn has barely started. */
const SETTLE_MS = 30_000;
/** Chats one sweep pass claims at most. */
const SWEEP_BATCH = 50;
/** The Core idle check per chat. */
const CORE_CHECK_TIMEOUT_MS = 5_000;
/** One chat's usage sync. */
const SYNC_TIMEOUT_MS = 15_000;
/** How long a claim holds the marker; well past one chat's ~25 s worst case. */
const LEASE_MS = 60_000;
/** The rename's share of one chat, so a stalled Core call cannot hold the sweep. */
const RENAME_TIMEOUT_MS = 20_000;

/**
 * `turn_effects_settled` bits for the pending send. The rename and the wake
 * run at most once per turn: a retried marker re-bills only. Each may fail
 * once and retry on the next sweep, then gives up.
 */
const RENAME_DONE = 1;
const WAKE_DONE = 2;
const RENAME_FAILED_ONCE = 4;
const WAKE_FAILED_ONCE = 8;

/**
 * Who ran the effects:
 * - `sweep` needs a pending marker;
 * - `status` (Core's v2 status event) and `stream` (the REST finish frame) saw a turn end,
 *   so they also cover a turn Core started on its own, which has no marker.
 */
export type TurnEndSource = 'sweep' | 'status' | 'stream';

/**
 * `ran`: the effects ran. `running`: Core still runs a turn, so the marker is
 * back. `unclaimed`: nothing pending (another caller won). `failed`: an error,
 * or a usage sync that could not finish, with the marker back.
 */
export type TurnEndOutcome = 'ran' | 'running' | 'unclaimed' | 'failed';

/**
 * Records that a turn was sent to the chat. Call before dispatching it, so a
 * crash after Core accepts it still leaves the marker. Never throws: without
 * it, the stream and the 20-minute usage sweep still cover the turn.
 */
export async function markTurnEffectsPending(
  chatExternalId: string,
  at: Date = new Date(),
): Promise<void> {
  try {
    await prisma.$executeRaw`UPDATE "cloud_chats" SET "turn_effects_pending_at" = ${at.toISOString()}::timestamp(3), "turn_effects_settled" = 0 WHERE "external_id" = ${chatExternalId}::uuid`;
  } catch (error) {
    log.warn('cloud turn-end marker could not be recorded', {
      chatExternalId,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

/**
 * Runs a send's dispatch with the turn marked before it and again once it
 * settles, answered or not (Core may have accepted a turn whose answer was
 * lost): preparation can outlast the sweep's settle delay, and a sweep in
 * between would have settled a turn Core had not started yet.
 */
export async function withTurnEffectsMarked<T>(
  chatExternalId: string,
  dispatch: () => Promise<T>,
): Promise<T> {
  await markTurnEffectsPending(chatExternalId);
  try {
    return await dispatch();
  } finally {
    // Never throws, so the dispatch's own error still reaches the caller.
    await markTurnEffectsPending(chatExternalId);
  }
}

/** A claim: the marker it took and the lease it holds instead. */
interface Claim {
  readonly marker: Date;
  readonly lease: Date;
}

/**
 * Puts a claimed marker back with the effects it has settled, unless a newer
 * send already replaced the lease.
 */
async function restoreMarker(
  chatExternalId: string,
  claim: Claim,
  settled: number,
): Promise<void> {
  await prisma.$executeRaw`UPDATE "cloud_chats" SET "turn_effects_pending_at" = ${claim.marker.toISOString()}::timestamp(3), "turn_effects_settled" = ${settled} WHERE "external_id" = ${chatExternalId}::uuid AND "turn_effects_pending_at" = ${claim.lease.toISOString()}::timestamp(3)`;
}

/** Clears a finished claim, unless a newer send already replaced the lease. */
async function releaseClaim(
  chatExternalId: string,
  claim: Claim,
): Promise<void> {
  await prisma.$executeRaw`UPDATE "cloud_chats" SET "turn_effects_pending_at" = NULL WHERE "external_id" = ${chatExternalId}::uuid AND "turn_effects_pending_at" = ${claim.lease.toISOString()}::timestamp(3)`;
}

/**
 * Rejects once `ms` pass. The work itself keeps running in the background;
 * the rename is idempotent, so a late finish costs nothing.
 */
function within<T>(promise: Promise<T>, ms: number): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error(`timed out after ${ms} ms`)),
      ms,
    );
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error: unknown) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

/** The settled bits of the rename or the wake after this attempt. */
function settleOnce(
  chatExternalId: string,
  settled: number,
  result: PromiseSettledResult<unknown>,
  bits: { readonly done: number; readonly failedOnce: number },
  effect: 'rename' | 'wake',
): number {
  if (settled & bits.done || result.status === 'fulfilled') return bits.done;
  if (!(settled & bits.failedOnce)) return bits.failedOnce;
  log.warn('cloud turn-end effect given up after its retry', {
    chatExternalId,
    effect,
  });
  return bits.done;
}

/** Whether Core runs a turn of the session now. A session Core no longer has runs nothing. */
async function coreTurnRunning(
  accountId: string,
  sessionId: string,
): Promise<boolean> {
  if (!sessionId) return false;
  try {
    return isCoreTurnRunning(
      await getCoreFacade().getAgentSession(accountId, sessionId, {
        signal: AbortSignal.timeout(CORE_CHECK_TIMEOUT_MS),
      }),
    );
  } catch (error) {
    if (error instanceof CoreApiError && error.status === 404) return false;
    throw error;
  }
}

/**
 * Runs one chat's turn-end effects once its turn has ended. Never throws:
 * failures are logged, and a claimed marker goes back for the next sweep.
 * `rename: false` (a viewer's stream) takes no claim: it only bills and
 * leaves the marker, so the sweep still renames and wakes for the owner.
 */
export async function runChatTurnEndEffects(
  chatExternalId: string,
  options: {
    readonly source: TurnEndSource;
    readonly rename?: boolean;
    readonly now?: Date;
  },
): Promise<TurnEndOutcome> {
  const rename = options.rename ?? true;
  const now = options.now ?? new Date();
  let claimed: Claim | null = null;
  let settled = 0;
  try {
    const row = await prisma.cloudChat.findUnique({
      where: { externalId: chatExternalId },
      select: {
        turnEffectsPendingAt: true,
        turnEffectsSettled: true,
        coreAgentSessionId: true,
        workspace: {
          select: { account: { select: { coreContextAccountId: true } } },
        },
      },
    });
    if (row === null) return 'unclaimed';
    const marker = row.turnEffectsPendingAt;
    // A marker in the future is another caller's live lease.
    if (marker !== null && marker <= now && rename) {
      const lease = new Date(now.getTime() + LEASE_MS);
      const won =
        await prisma.$executeRaw`UPDATE "cloud_chats" SET "turn_effects_pending_at" = ${lease.toISOString()}::timestamp(3) WHERE "external_id" = ${chatExternalId}::uuid AND "turn_effects_pending_at" = ${marker.toISOString()}::timestamp(3)`;
      if (won === 1) {
        claimed = { marker, lease };
        settled = row.turnEffectsSettled;
      }
    }
    // A turn with no marker (one Core started) is claimed from the empty
    // column the same way by a status event (v2) or the owner's stream finish
    // (v1 sends no status event), so it renames and wakes as promptly as
    // before, and a sync that cannot finish leaves a marker for the sweep.
    // A finish or idle event arriving after the turn settled claims it again;
    // the repeat is harmless: a rename with nothing pending does nothing and
    // a wake only brings a watcher's next check forward.
    if (marker === null && options.source !== 'sweep' && rename) {
      const lease = new Date(now.getTime() + LEASE_MS);
      const won =
        await prisma.$executeRaw`UPDATE "cloud_chats" SET "turn_effects_pending_at" = ${lease.toISOString()}::timestamp(3), "turn_effects_settled" = 0 WHERE "external_id" = ${chatExternalId}::uuid AND "turn_effects_pending_at" IS NULL`;
      if (won === 1) claimed = { marker: now, lease };
    }
    // Only the caller holding the claim renames and wakes. Another caller
    // stops here, except the stream, which bills on every finish frame as
    // before (every debit is idempotent).
    if (claimed === null && options.source !== 'stream') return 'unclaimed';
    if (claimed !== null) {
      // The stream bills even when the idle check fails (null): the turn may
      // still run, so the rename and the wake go back to the sweep.
      const running = await coreTurnRunning(
        row.workspace.account.coreContextAccountId,
        row.coreAgentSessionId,
      ).catch((error: unknown) => {
        if (options.source !== 'stream') throw error;
        warnFailed(chatExternalId, options.source, error);
        return null;
      });
      if (running !== false) {
        await restoreMarker(chatExternalId, claimed, settled);
        claimed = null;
        if (options.source !== 'stream') return 'running';
        const billed = await billOnly(chatExternalId);
        return running === null || !billed ? 'failed' : 'running';
      }
    }
    if (claimed === null)
      return (await billOnly(chatExternalId)) ? 'unclaimed' : 'failed';
    // Separate failure domains: a billing error must not hold back the
    // rename or the wake. Billing retries until it finishes (every debit is
    // idempotent); the rename and the wake run once per turn and skip on a
    // retried marker.
    const [usage, renamed, woke] = await Promise.allSettled([
      syncChatUsage(chatExternalId, {
        signal: AbortSignal.timeout(SYNC_TIMEOUT_MS),
      }),
      rename && !(settled & RENAME_DONE)
        ? within(attemptPendingBranchRename(chatExternalId), RENAME_TIMEOUT_MS)
        : undefined,
      settled & WAKE_DONE
        ? undefined
        : Promise.all([
            expediteCloudAgentWatchersForChat(chatExternalId),
            // A cloud run parked on a wait for this chat resumes now
            // (CAN-6857), instead of on its slow timer. Best effort: the
            // parked run's timer still finds the settled turn, so a failed
            // wake never holds back the chat's own effects.
            import('@/lib/web-core/cloud-run-parked-waits')
              .then(({ wakeParkedCloudRunWaits }) =>
                wakeParkedCloudRunWaits(chatExternalId),
              )
              .catch((error: unknown) => {
                log.warn('cloud turn-end wake of parked runs failed', {
                  chatExternalId,
                  error: error instanceof Error ? error.message : String(error),
                });
                return 0;
              }),
          ]),
    ]);
    for (const result of [usage, renamed, woke])
      if (result.status === 'rejected')
        warnFailed(chatExternalId, options.source, result.reason);
    const next =
      settleOnce(
        chatExternalId,
        settled,
        renamed,
        {
          done: RENAME_DONE,
          failedOnce: RENAME_FAILED_ONCE,
        },
        'rename',
      ) |
      settleOnce(
        chatExternalId,
        settled,
        woke,
        {
          done: WAKE_DONE,
          failedOnce: WAKE_FAILED_ONCE,
        },
        'wake',
      );
    const billed =
      usage.status === 'fulfilled' && usage.value.incomplete !== true;
    if (billed && next === (RENAME_DONE | WAKE_DONE)) {
      if (claimed !== null) await releaseClaim(chatExternalId, claimed);
      return 'ran';
    }
    if (claimed !== null) await restoreMarker(chatExternalId, claimed, next);
    return 'failed';
  } catch (error) {
    if (claimed !== null) {
      await restoreMarker(chatExternalId, claimed, settled).catch(() => {});
    }
    warnFailed(chatExternalId, options.source, error);
    return 'failed';
  }
}

/** The stream's billing when it holds no claim: true once the sync finished. */
async function billOnly(chatExternalId: string): Promise<boolean> {
  const usage = await syncChatUsage(chatExternalId, {
    signal: AbortSignal.timeout(SYNC_TIMEOUT_MS),
  });
  return usage.incomplete !== true;
}

function warnFailed(
  chatExternalId: string,
  source: TurnEndSource,
  error: unknown,
): void {
  log.warn('cloud turn-end effects failed', {
    chatExternalId,
    source,
    error: error instanceof Error ? error.message : String(error),
    // Permanent for this chat rather than a transient blip: every sweep
    // fails identically.
    ...(error instanceof DebitWithOrgFallbackError
      ? { failureCode: error.code, permanent: true }
      : {}),
  });
}

export interface TurnEndSweepResult {
  readonly claimed: number;
  readonly ran: number;
  readonly running: number;
  readonly failed: number;
}

/**
 * One sweep pass: the oldest pending chats whose send has settled, one at a
 * time until the deadline. What is left waits for the next pass.
 *
 * shortcut: a chat whose effects fail every time (a permanent debit error, a
 * message Core never prices) keeps its marker and one of the batch's slots
 * each pass; upgrade to an attempt count if such chats ever crowd the batch.
 */
export async function runTurnEndEffectsSweep(options?: {
  readonly now?: Date;
  readonly deadlineMs?: number;
}): Promise<TurnEndSweepResult> {
  const now = options?.now ?? new Date();
  const due = await prisma.cloudChat.findMany({
    where: {
      turnEffectsPendingAt: { lte: new Date(now.getTime() - SETTLE_MS) },
    },
    orderBy: { turnEffectsPendingAt: 'asc' },
    take: SWEEP_BATCH,
    select: { externalId: true },
  });
  const counts = { claimed: 0, ran: 0, running: 0, failed: 0 };
  for (const chat of due) {
    if (options?.deadlineMs !== undefined && Date.now() >= options.deadlineMs)
      break;
    const outcome = await runChatTurnEndEffects(chat.externalId, {
      source: 'sweep',
      now,
    });
    if (outcome === 'unclaimed') continue;
    counts.claimed += 1;
    counts[outcome] += 1;
  }
  return counts;
}
