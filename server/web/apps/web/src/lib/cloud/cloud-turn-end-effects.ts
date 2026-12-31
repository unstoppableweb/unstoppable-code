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

const SETTLE_MS = 30_000;
const SWEEP_BATCH = 50;
const CORE_CHECK_TIMEOUT_MS = 5_000;
const SYNC_TIMEOUT_MS = 15_000;
const LEASE_MS = 60_000;
const RENAME_TIMEOUT_MS = 20_000;

const RENAME_DONE = 1;
const WAKE_DONE = 2;
const RENAME_FAILED_ONCE = 4;
const WAKE_FAILED_ONCE = 8;

export type TurnEndSource = 'sweep' | 'status' | 'stream';

export type TurnEndOutcome = 'ran' | 'running' | 'unclaimed' | 'failed';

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

export async function withTurnEffectsMarked<T>(
  chatExternalId: string,
  dispatch: () => Promise<T>,
): Promise<T> {
  await markTurnEffectsPending(chatExternalId);
  try {
    return await dispatch();
  } finally {
    await markTurnEffectsPending(chatExternalId);
  }
}

interface Claim {
  readonly marker: Date;
  readonly lease: Date;
}

async function restoreMarker(
  chatExternalId: string,
  claim: Claim,
  settled: number,
): Promise<void> {
  await prisma.$executeRaw`UPDATE "cloud_chats" SET "turn_effects_pending_at" = ${claim.marker.toISOString()}::timestamp(3), "turn_effects_settled" = ${settled} WHERE "external_id" = ${chatExternalId}::uuid AND "turn_effects_pending_at" = ${claim.lease.toISOString()}::timestamp(3)`;
}

async function releaseClaim(
  chatExternalId: string,
  claim: Claim,
): Promise<void> {
  await prisma.$executeRaw`UPDATE "cloud_chats" SET "turn_effects_pending_at" = NULL WHERE "external_id" = ${chatExternalId}::uuid AND "turn_effects_pending_at" = ${claim.lease.toISOString()}::timestamp(3)`;
}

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
    if (marker !== null && marker <= now && rename) {
      const lease = new Date(now.getTime() + LEASE_MS);
      const won =
        await prisma.$executeRaw`UPDATE "cloud_chats" SET "turn_effects_pending_at" = ${lease.toISOString()}::timestamp(3) WHERE "external_id" = ${chatExternalId}::uuid AND "turn_effects_pending_at" = ${marker.toISOString()}::timestamp(3)`;
      if (won === 1) {
        claimed = { marker, lease };
        settled = row.turnEffectsSettled;
      }
    }
    if (marker === null && options.source !== 'sweep' && rename) {
      const lease = new Date(now.getTime() + LEASE_MS);
      const won =
        await prisma.$executeRaw`UPDATE "cloud_chats" SET "turn_effects_pending_at" = ${lease.toISOString()}::timestamp(3), "turn_effects_settled" = 0 WHERE "external_id" = ${chatExternalId}::uuid AND "turn_effects_pending_at" IS NULL`;
      if (won === 1) claimed = { marker: now, lease };
    }
    if (claimed === null && options.source !== 'stream') return 'unclaimed';
    if (claimed !== null) {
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
