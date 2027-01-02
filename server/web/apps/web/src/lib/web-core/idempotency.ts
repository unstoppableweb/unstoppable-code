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

export const WEB_CORE_IDEMPOTENCY_TTL_MS = 24 * 60 * 60 * 1000;
const CLAIM_TTL_MS = 60_000;
const CLAIM_POLL_MS = 100;

const NOW_UTC = Prisma.sql`timezone('utc', now())`;

type Stored = { paramsDigest: string; outcome: unknown };

export async function withIdempotency<Result extends ZodType>(
  session: Pick<WebCoreSession, 'principalId'>,
  operation: {
    readonly name: string;
    readonly result: Result;
    readonly earlierParams?: readonly unknown[];
  },
  key: string,
  params: unknown,
  run: () => Promise<z.output<Result>>,
  claimTtlMs = CLAIM_TTL_MS,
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

export async function withTransactionalIdempotency<Result extends ZodType>(
  session: Pick<WebCoreSession, 'principalId'>,
  operation: { readonly name: string; readonly result: Result },
  key: string,
  params: unknown,
  run: (tx: Prisma.TransactionClient) => Promise<z.output<Result>>,
  claimTtlMs = CLAIM_TTL_MS,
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
        await release(claimId);
        throw error;
      }
    },
    claimTtlMs,
  );
}

export type WebCoreCommitHook<Outcome> = (
  tx: Pick<Prisma.TransactionClient, '$executeRaw'>,
  outcome: Outcome,
) => Promise<void>;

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
        await release(claimId);
      }
      return outcome;
    },
    claimTtlMs,
  );
}

function release(claimId: number): Promise<unknown> {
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

function outcomeLost(): WebCoreError {
  return refuse('unavailable', 'The outcome could not be stored.', {
    retry: { kind: 'same_idempotency_key' },
  });
}

function digestOf(params: unknown): string {
  const digested =
    typeof params === 'object' && params !== null
      ? { ...params, _meta: undefined }
      : params;
  return createHash('sha256').update(JSON.stringify(digested)).digest('hex');
}

async function claimed<Result extends ZodType>(
  session: Pick<WebCoreSession, 'principalId'>,
  operation: {
    readonly name: string;
    readonly result: Result;
    readonly earlierParams?: readonly unknown[];
  },
  key: string,
  params: unknown,
  execute: (claimId: number) => Promise<z.output<Result>>,
  claimTtlMs: number,
): Promise<z.output<Result>> {
  const paramsDigest = digestOf(params);
  const acceptedDigests = [
    paramsDigest,
    ...(operation.earlierParams ?? []).map(digestOf),
  ];
  const where = Prisma.sql`
    "principal" = ${session.principalId}
    AND "operation" = ${operation.name}
    AND "key" = ${key}
  `;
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
      if (!acceptedDigests.includes(stored.paramsDigest))
        throw refuse('invalid_argument', WEB_CORE_KEY_REUSED_MESSAGE);
      if (stored.outcome !== null)
        return operation.result.parse(stored.outcome);
      await new Promise((resolve) => setTimeout(resolve, CLAIM_POLL_MS));
    }
  }
}

export interface WebCoreOperationRecord {
  readonly operation: string;
  readonly key: string;
  readonly outcome: unknown;
  readonly createdAt: Date;
  readonly updatedAt: Date;
}

export async function readWebCoreOperationRecord(
  principalId: string,
  operationId: string,
  operations: readonly string[],
): Promise<WebCoreOperationRecord | null> {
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
