import type { Prisma } from '../../../../generated/client';
import { POLICY_LIMIT_BOUNDS } from '@/lib/oauth-server/contract';
import { prisma } from '@/lib/prisma';
import type { RootPrismaClient } from '@/lib/prisma';
import type { ToolError } from '../tool-errors';
import { toolError } from '../tool-errors';

const TRANSACTION_OPTIONS = { maxWait: 2_000, timeout: 5_000 };
const LIVE_READ_LIMIT = POLICY_LIMIT_BOUNDS.liveReadsPerMinute;
const LIVE_READ_RATE_LIMIT_MESSAGE =
  'This connection has reached its per-minute host-read limit.';
const LIVE_READ_UNAVAILABLE_MESSAGE =
  'Host-read admission is temporarily unavailable.';

type LiveReadDatabase = RootPrismaClient | Prisma.TransactionClient;

type LiveReadWindowRow = {
  request_count: number;
  retry_after_seconds: number;
};

type LiveReadRateResult = { ok: true } | { ok: false; error: ToolError };

function configuredLiveReadLimit(value: number | undefined): number {
  const limit = value ?? LIVE_READ_LIMIT.default;
  if (
    !Number.isSafeInteger(limit) ||
    limit < LIVE_READ_LIMIT.min ||
    limit > LIVE_READ_LIMIT.max
  ) {
    throw new Error('Invalid per-connection live-read limit.');
  }
  return limit;
}

function unavailableResult(): { ok: false; error: ToolError } {
  return {
    ok: false,
    error: toolError('host_unreachable', LIVE_READ_UNAVAILABLE_MESSAGE),
  };
}

function validRetryAfterSeconds(value: number): boolean {
  return Number.isSafeInteger(value) && value >= 1 && value <= 60;
}

/**
 * Admit one actual live read into the external connection's current database
 * minute bucket. `agentConnectionId` is `AgentConnection.externalId` (a UUID),
 * not the database's internal integer ID. The default allowance is six reads
 * per minute; supplied limits must be between one and six.
 *
 * Pass a Prisma transaction client to make admission atomic with enqueueing.
 * A failed database statement on that transaction is rethrown so its caller
 * can roll back the whole operation. Failures using a root/default client are
 * returned as `host_unreachable`.
 */
export async function enforceLiveReadRate(
  input: { agentConnectionId: string; liveReadsPerMinute?: number },
  context?: {
    db?: RootPrismaClient;
    /** The caller's open transaction; its statement failures are rethrown. */
    transaction?: Prisma.TransactionClient;
  },
): Promise<{ ok: true } | { ok: false; error: ToolError }> {
  let limit: number;
  try {
    limit = configuredLiveReadLimit(input.liveReadsPerMinute);
  } catch {
    return unavailableResult();
  }

  // Explicit: Prisma's interactive transaction client still exposes $transaction at runtime.
  const callerTransaction = context?.transaction;
  const root = context?.db ?? prisma;

  try {
    const admit = async (
      transaction: Prisma.TransactionClient,
    ): Promise<LiveReadRateResult> => {
      await transaction.$executeRaw`
          SELECT pg_advisory_xact_lock(hashtextextended(
            ${`mcp-live-read-admission:${input.agentConnectionId}`},
            0
          ))`;

      const admittedRows = await transaction.$queryRaw<
        Array<{ request_count: number }>
      >`
          WITH database_minute AS MATERIALIZED (
            SELECT date_trunc('minute', now()) AS window_start
          )
          INSERT INTO agent_connection_live_read_windows
            (agent_connection_id, window_start, count)
          SELECT agent_connection.id, database_minute.window_start, 1
          FROM agent_connections AS agent_connection
          CROSS JOIN database_minute
          WHERE agent_connection.external_id =
            ${input.agentConnectionId}::uuid
          ON CONFLICT (agent_connection_id, window_start) DO UPDATE SET
            count = agent_connection_live_read_windows.count + 1,
            updated_at = now()
          WHERE agent_connection_live_read_windows.count < ${limit}::int
          RETURNING count AS request_count`;

      const admittedRow = admittedRows[0];
      if (admittedRow !== undefined) {
        if (
          !Number.isSafeInteger(admittedRow.request_count) ||
          admittedRow.request_count < 1 ||
          admittedRow.request_count > limit
        ) {
          throw new Error('Live-read admission returned an invalid count.');
        }
        return { ok: true };
      }

      const currentRows = await transaction.$queryRaw<Array<LiveReadWindowRow>>`
          WITH database_minute AS MATERIALIZED (
            SELECT date_trunc('minute', now()) AS window_start,
              now() AS instant
          )
          SELECT agent_connection_live_read_window.count AS request_count,
            GREATEST(
              1,
              CEIL(EXTRACT(EPOCH FROM (
                database_minute.window_start + interval '1 minute'
                  - database_minute.instant
              )))
            )::int AS retry_after_seconds
          FROM agent_connections AS agent_connection
          JOIN agent_connection_live_read_windows
            AS agent_connection_live_read_window
            ON agent_connection_live_read_window.agent_connection_id = agent_connection.id
          CROSS JOIN database_minute
          WHERE agent_connection.external_id =
              ${input.agentConnectionId}::uuid
            AND agent_connection_live_read_window.window_start = database_minute.window_start`;
      const currentRow = currentRows[0];
      if (
        currentRow === undefined ||
        !Number.isSafeInteger(currentRow.request_count) ||
        currentRow.request_count < limit ||
        !validRetryAfterSeconds(currentRow.retry_after_seconds)
      ) {
        return unavailableResult();
      }

      return {
        ok: false,
        error: toolError('host_rate_limited', LIVE_READ_RATE_LIMIT_MESSAGE, {
          retryAfterSeconds: currentRow.retry_after_seconds,
        }),
      };
    };
    return callerTransaction === undefined
      ? await root.$transaction(admit, TRANSACTION_OPTIONS)
      : await admit(callerTransaction);
  } catch (error) {
    if (callerTransaction !== undefined) throw error;
    return unavailableResult();
  }
}

/**
 * Delete live-read minute buckets whose window started more than ten minutes
 * ago.
 */
export async function purgeExpiredLiveReadWindows(context?: {
  db?: LiveReadDatabase;
}): Promise<number> {
  const db: LiveReadDatabase = context?.db ?? prisma;
  return db.$executeRaw`
    DELETE FROM agent_connection_live_read_windows
    WHERE window_start < now() - interval '10 minutes'`;
}
