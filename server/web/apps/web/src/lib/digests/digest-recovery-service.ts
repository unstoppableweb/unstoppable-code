import { isDigestsEnabled } from '@/lib/feature-flags/digests';
import { digestClaimLeaseMs, digestMaxAttempts } from './config';
import {
  reconcileStrandedDigests,
  terminalizeExhaustedDigestClaims,
} from './fanout-service';

export interface DigestRecoveryOptions {
  now?: Date;
  limit?: number;
  budgetMs?: number;
  pendingGraceMs?: number;
  explicitRequeueGraceMs?: number;
}

export interface DigestRecoveryResult {
  terminalized: number;
  republished: number;
  hasMore: boolean;
}

const DEFAULT_LIMIT = 200;
const DEFAULT_BUDGET_MS = 40_000;
const DEFAULT_PENDING_GRACE_MS = 60_000;
const DEFAULT_EXPLICIT_REQUEUE_GRACE_MS = 30_000;

function boundedPositive(value: number | undefined, fallback: number): number {
  return value === undefined || !Number.isFinite(value) || value <= 0
    ? fallback
    : Math.trunc(value);
}

/** Recover digest rows independently of scheduled digest fan-out. */
export async function runDigestRecovery(
  options: DigestRecoveryOptions = {},
): Promise<DigestRecoveryResult> {
  const now = options.now ?? new Date();
  const limit = Math.min(
    boundedPositive(options.limit, DEFAULT_LIMIT),
    DEFAULT_LIMIT,
  );
  const deadline =
    Date.now() + boundedPositive(options.budgetMs, DEFAULT_BUDGET_MS);
  const terminalized = await terminalizeExhaustedDigestClaims(
    new Date(now.getTime() - digestClaimLeaseMs()),
    digestMaxAttempts(),
  );
  if (!(await isDigestsEnabled('digest-generate'))) {
    return { terminalized, republished: 0, hasMore: false };
  }
  const republished = await reconcileStrandedDigests(
    now,
    boundedPositive(options.pendingGraceMs, DEFAULT_PENDING_GRACE_MS),
    deadline,
    boundedPositive(
      options.explicitRequeueGraceMs,
      DEFAULT_EXPLICIT_REQUEUE_GRACE_MS,
    ),
    limit,
  );
  return { terminalized, republished, hasMore: republished >= limit };
}

const RECOVERY_MAX_PASSES = 5;
const RECOVERY_RUN_BUDGET_MS = 40_000;

/**
 * One scheduled recovery run: up to five passes inside a 40-second budget,
 * stopping early once a pass reports no more work. Called by the
 * `digests/run-recovery` route and the scheduler (CAN-7962).
 */
export async function runDigestRecoveryPasses(): Promise<DigestRecoveryResult> {
  let terminalized = 0;
  let republished = 0;
  let hasMore = false;
  const deadline = Date.now() + RECOVERY_RUN_BUDGET_MS;
  for (let iteration = 0; iteration < RECOVERY_MAX_PASSES; iteration += 1) {
    const result = await runDigestRecovery({
      budgetMs: Math.max(1, deadline - Date.now()),
    });
    terminalized += result.terminalized;
    republished += result.republished;
    hasMore = result.hasMore;
    if (!hasMore || Date.now() >= deadline) break;
  }
  return { terminalized, republished, hasMore };
}
