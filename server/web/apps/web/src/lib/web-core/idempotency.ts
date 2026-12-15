// ---------------------------------------------------------------------------
// Web core keyed idempotency (CAN-4161).
//
// A keyed instruction runs at most once per principal, operation and
// `_meta.idempotencyKey`: a retry with the same params replays the stored
// outcome, and the same key with other params is refused, as the daemon
// refuses it (CAN-5447). The first call commits a pending claim before
// running and renews it while the effect runs, and a concurrent call polls
// it until the outcome is stored; a failed call releases its claim so it can
// be retried with its key. The minute sweep deletes expired records.
// ---------------------------------------------------------------------------

import 'server-only';
import { createHash } from 'node:crypto';
import type { z, ZodType } from 'zod';
import { Prisma } from '../../../generated/client';
import { prisma } from '@/lib/prisma';
import type { WebCoreSession } from '@/lib/web-core/connections';
import {
  refuse,
  WEB_CORE_KEY_REUSED_MESSAGE,
  type WebCoreError,
} from '@/lib/web-core/operations';

/** Long enough to cover a client's retries across reconnects and restarts. */
export const WEB_CORE_IDEMPOTENCY_TTL_MS = 24 * 60 * 60 * 1000;
/** How long a pending claim holds its key unrenewed; an older claim is abandoned and reclaimable. */
const CLAIM_TTL_MS = 60_000;
const CLAIM_POLL_MS = 100;

// Every time column holds UTC, as Prisma writes it; `now()` follows the session zone.
const NOW_UTC = Prisma.sql`timezone('utc', now())`;

/** `outcome` is JSON null while the claim is pending; results are objects. */
type Stored = { paramsDigest: string; outcome: unknown };

/**
 * Runs `run` once for this key, or replays its stored outcome. `params` are
 * the handler's parsed params, so their key order follows the schema and the
 * digest is stable; a top-level `_meta` is left out of the digest.
 * `operation.result` re-reads a replayed outcome. `claimTtlMs` is how long
 * a claim lives between renewals; tests shorten it.
 */
export async function withIdempotency<Result extends ZodType>(
  session: Pick<WebCoreSession, 'principalId'>,
  operation: { readonly name: string; readonly result: Result },
  key: string,
  params: unknown,
  run: () => Promise<z.output<Result>>,
  claimTtlMs = CLAIM_TTL_MS,
  /** How long the stored outcome replays; a day unless a caller keeps it longer. */
  outcomeTtlMs = WEB_CORE_IDEMPOTENCY_TTL_MS,
): Promise<z.output<Result>> {
  return claimed(
    session,
    operation,
    key,
    params,
    async (claimId) => {
      let outcome: z.output<Result>;
      try {
        outcome = await run();
      } catch (error) {
        await release(claimId);
        throw error;
      }
      if ((await storeOutcome(prisma, claimId, outcome, outcomeTtlMs)) === 0)
        throw outcomeLost();
      return outcome;
    },
    claimTtlMs,
  );
}

/**
 * `withIdempotency` for an effect that is not safe to run twice, such as a
 * relative move: `run` writes through `tx`, and its outcome is stored in the
 * same transaction, so a committed effect always replays. A claim lost
 * mid-effect rolls the effect back, and the call answers `unavailable`.
 */
export async function withTransactionalIdempotency<Result extends ZodType>(
  session: Pick<WebCoreSession, 'principalId'>,
  operation: { readonly name: string; readonly result: Result },
  key: string,
  params: unknown,
  run: (tx: Prisma.TransactionClient) => Promise<z.output<Result>>,
  claimTtlMs = CLAIM_TTL_MS,
  // Runs once a new claim is taken, before the transaction opens: a replay
  // returns the saved outcome without it. Throwing releases the claim.
  beforeTransaction?: () => Promise<void>,
): Promise<z.output<Result>> {
  return claimed(
    session,
    operation,
    key,
    params,
    async (claimId) => {
      try {
        await beforeTransaction?.();
        return await prisma.$transaction(
          async (tx) => {
            const outcome = await run(tx);
            if ((await storeOutcome(tx, claimId, outcome)) === 0)
              throw outcomeLost();
            return outcome;
          },
          { maxWait: 5_000, timeout: 30_000 },
        );
      } catch (error) {
        // Nothing committed, so a retry may run the effect.
        await release(claimId);
        throw error;
      }
    },
    claimTtlMs,
  );
}

/** Stores the answer inside the transaction that commits its effect. */
export type WebCoreCommitHook<Outcome> = (
  tx: Pick<Prisma.TransactionClient, '$executeRaw'>,
  outcome: Outcome,
) => Promise<void>;

/**
 * `withIdempotency` for an effect that commits in its own transaction, as
 * the MCP tool receipts settle: `run` calls the hook inside that
 * transaction with the answer it settles, so the outcome is stored exactly
 * when the effect commits, and a failed store rolls the effect back. An
 * answer whose hook never ran committed nothing: its claim is released, so
 * a no-op stores no record and a retry runs again.
 */
export async function withCommitHookIdempotency<Result extends ZodType>(
  session: Pick<WebCoreSession, 'principalId'>,
  operation: { readonly name: string; readonly result: Result },
  key: string,
  params: unknown,
  run: (
    onCommit: WebCoreCommitHook<z.output<Result>>,
  ) => Promise<z.output<Result>>,
  claimTtlMs = CLAIM_TTL_MS,
): Promise<z.output<Result>> {
  return claimed(
    session,
    operation,
    key,
    params,
    async (claimId) => {
      let outcome: z.output<Result>;
      try {
        outcome = await run(async (tx, committed) => {
          if ((await storeOutcome(tx, claimId, committed)) === 0)
            throw outcomeLost();
        });
      } finally {
        // Pending-only: a committed outcome stays and replays, even when the
        // answer after the commit is lost.
        await release(claimId);
      }
      return outcome;
    },
    claimTtlMs,
  );
}

function release(claimId: number): Promise<unknown> {
  // Only a pending claim: a transaction whose COMMIT answer was lost may have
  // stored its outcome, which must still replay. A claim that fails to
  // release expires.
  return prisma
    .$executeRaw(
      Prisma.sql`
        DELETE FROM "web_core_idempotency_records"
        WHERE "id" = ${claimId} AND "outcome" = 'null'::jsonb
      `,
    )
    .catch(() => 0);
}

function storeOutcome(
  client: Pick<Prisma.TransactionClient, '$executeRaw'>,
  claimId: number,
  outcome: unknown,
  ttlMs: number = WEB_CORE_IDEMPOTENCY_TTL_MS,
): Promise<number> {
  return client.$executeRaw(Prisma.sql`
    UPDATE "web_core_idempotency_records"
    SET "outcome" = ${JSON.stringify(outcome)}::jsonb,
      "expires_at" = ${new Date(Date.now() + ttlMs)},
      "updated_at" = ${NOW_UTC}
    WHERE "id" = ${claimId}
  `);
}

// The claim was lost, so this answer could not be replayed or read back; the
// same key runs again instead.
function outcomeLost(): WebCoreError {
  return refuse('unavailable', 'The outcome could not be stored.', {
    retry: { kind: 'same_idempotency_key' },
  });
}

async function claimed<Result extends ZodType>(
  session: Pick<WebCoreSession, 'principalId'>,
  operation: { readonly name: string; readonly result: Result },
  key: string,
  params: unknown,
  execute: (claimId: number) => Promise<z.output<Result>>,
  claimTtlMs: number,
): Promise<z.output<Result>> {
  // `_meta` carries the key and tracing, not the call's meaning.
  const digested =
    typeof params === 'object' && params !== null
      ? { ...params, _meta: undefined }
      : params;
  const paramsDigest = createHash('sha256')
    .update(JSON.stringify(digested))
    .digest('hex');
  const where = Prisma.sql`
    "principal" = ${session.principalId}
    AND "operation" = ${operation.name}
    AND "key" = ${key}
  `;
  // Each step is its own short statement: no transaction or lock is held
  // while the effect runs or while a concurrent call waits for it.
  for (;;) {
    await prisma.$executeRaw(Prisma.sql`
      DELETE FROM "web_core_idempotency_records"
      WHERE ${where} AND "expires_at" <= ${NOW_UTC}
    `);
    const [claim] = await prisma.$queryRaw<{ id: number }[]>(Prisma.sql`
      INSERT INTO "web_core_idempotency_records"
        ("principal", "operation", "key", "params_digest", "outcome", "expires_at", "created_at", "updated_at")
      VALUES (${session.principalId}, ${operation.name}, ${key}, ${paramsDigest},
        'null'::jsonb, ${new Date(Date.now() + claimTtlMs)}, ${NOW_UTC}, ${NOW_UTC})
      ON CONFLICT ("principal", "operation", "key") DO NOTHING
      RETURNING "id"
    `);
    if (claim) {
      // An effect such as repository setup can outlive one claim lifetime:
      // renewed every third of it, the claim is never swept mid-effect. A
      // failed renewal is retried on the next tick.
      const renewal = setInterval(() => {
        prisma
          .$executeRaw(
            Prisma.sql`
              UPDATE "web_core_idempotency_records"
              SET "expires_at" = ${new Date(Date.now() + claimTtlMs)}
              WHERE "id" = ${claim.id} AND "outcome" = 'null'::jsonb
            `,
          )
          .catch(() => 0);
      }, claimTtlMs / 3);
      // Released on failure so a retry can run.
      try {
        return await execute(claim.id);
      } finally {
        clearInterval(renewal);
      }
    }
    const [stored] = await prisma.$queryRaw<Stored[]>(Prisma.sql`
      SELECT "params_digest" AS "paramsDigest", "outcome"
      FROM "web_core_idempotency_records"
      WHERE ${where} AND "expires_at" > ${NOW_UTC}
    `);
    if (stored) {
      if (stored.paramsDigest !== paramsDigest)
        throw refuse('invalid_argument', WEB_CORE_KEY_REUSED_MESSAGE);
      if (stored.outcome !== null)
        return operation.result.parse(stored.outcome);
      // Pending: wait for its outcome, its release, or its expiry.
      await new Promise((resolve) => setTimeout(resolve, CLAIM_POLL_MS));
    }
  }
}

/** A stored outcome that answered with an operation id. */
export interface WebCoreOperationRecord {
  readonly operation: string;
  readonly key: string;
  readonly outcome: unknown;
  readonly createdAt: Date;
  readonly updatedAt: Date;
}

/**
 * The principal's live stored outcome of one of `operations` that answered
 * `operationId` (a receipt's own id, or a create's `operation.operationId`),
 * or null; another principal's record is never read.
 */
export async function readWebCoreOperationRecord(
  principalId: string,
  operationId: string,
  operations: readonly string[],
): Promise<WebCoreOperationRecord | null> {
  // Both times hold UTC, which is how Prisma reads a zoneless column.
  const [record] = await prisma.$queryRaw<WebCoreOperationRecord[]>(Prisma.sql`
    SELECT "operation", "key", "outcome",
      "created_at" AS "createdAt", "updated_at" AS "updatedAt"
    FROM "web_core_idempotency_records"
    WHERE "principal" = ${principalId}
      AND "operation" IN (${Prisma.join(operations)})
      AND "expires_at" > ${NOW_UTC}
      AND ("outcome"->>'operationId' = ${operationId}
        OR "outcome"->'operation'->>'operationId' = ${operationId})
    LIMIT 1
  `);
  return record ?? null;
}

/** Deletes up to `limit` expired records; the next sweep takes the rest. */
export async function sweepWebCoreIdempotency(limit: number): Promise<number> {
  return prisma.$executeRaw(Prisma.sql`
    DELETE FROM "web_core_idempotency_records"
    WHERE "id" IN (
      SELECT "id" FROM "web_core_idempotency_records"
      WHERE "expires_at" <= ${NOW_UTC}
      LIMIT ${limit}
    )
  `);
}
