import {
  POLICY_LIMIT_BOUNDS,
  TOOL_NAME_PATTERN,
} from '@/lib/oauth-server/contract';
import type { OAuthDb } from '@/lib/oauth-server/contract';
import { prisma } from '@/lib/prisma';
import type { ToolError } from '../tool-errors';
import { toolError } from '../tool-errors';
import type { ServerAuthorizedToolContext } from '../types';

const TRANSACTION_OPTIONS = { maxWait: 2_000, timeout: 5_000 };
const UNAVAILABLE_MESSAGE = 'Connection limits are temporarily unavailable.';
const CALL_RATE_LIMIT_MESSAGE =
  'This connection has reached its per-minute tool-call limit.';
const TASK_RATE_LIMIT_MESSAGE =
  'This connection has reached its linux-managed task limit for the current hour.';
const REMOTE_TASK_RATE_LIMIT_MESSAGE =
  'This connection has reached its remote task limit for the current hour.';
const CREDIT_CEILING_MESSAGE =
  "This connection has an AI credit limit that digest requests can't apply yet.";

type PolicyLimitBounds = { min: number; max: number; default: number };

type CallWindowRow = {
  request_count: number;
  retry_after_seconds: number;
};

type TaskAdmissionRow = {
  admission_id: string | null;
  limited: boolean;
  retry_after_seconds: number | null;
};

type CloudTaskAdmissionResult =
  | { ok: true; admissionId: string }
  | { ok: false; error: ToolError };

type Database = OAuthDb | typeof prisma;

function connectionLimit(
  value: number | undefined,
  bounds: PolicyLimitBounds,
): number {
  const limit = value ?? bounds.default;
  if (
    !Number.isSafeInteger(limit) ||
    limit < bounds.min ||
    limit > bounds.max
  ) {
    throw new Error('Invalid connection limit.');
  }
  return limit;
}

function unavailableResult(): { ok: false; error: ToolError } {
  return {
    ok: false,
    error: toolError('unavailable', UNAVAILABLE_MESSAGE),
  };
}

function validRetryAfterSeconds(value: number | null): value is number {
  return (
    value !== null &&
    Number.isSafeInteger(value) &&
    value >= 1 &&
    value <= 3_600
  );
}

/** Apply the connection's database-backed per-minute tool-call allowance. */
export async function enforceCallRate(
  context: ServerAuthorizedToolContext,
): Promise<{ ok: true } | { ok: false; error: ToolError }> {
  try {
    const limit = connectionLimit(
      context.policy.limits.callsPerMinute,
      POLICY_LIMIT_BOUNDS.callsPerMinute,
    );
    const db: Database = context.db ?? prisma;
    const rows = await db.$queryRaw<Array<CallWindowRow>>`
      WITH database_minute AS MATERIALIZED (
        SELECT date_trunc('minute', now()) AS window_start
      )
      INSERT INTO agent_connection_call_windows (agent_connection_id, window_start, count)
      SELECT ${context.connection.id}, database_minute.window_start, 1
      FROM database_minute
      WHERE true
      ON CONFLICT (agent_connection_id, window_start) DO UPDATE SET
        count = LEAST(
          agent_connection_call_windows.count + 1,
          ${limit + 1}::int
        ),
        updated_at = now()
      RETURNING count AS request_count,
        GREATEST(
          1,
          CEIL(EXTRACT(EPOCH FROM (
            window_start + interval '1 minute' - now()
          )))
        )::int AS retry_after_seconds`;
    const row = rows[0];
    if (
      row === undefined ||
      !Number.isSafeInteger(row.request_count) ||
      row.request_count < 1 ||
      row.request_count > limit + 1
    ) {
      return unavailableResult();
    }
    if (row.request_count <= limit) return { ok: true };
    if (!validRetryAfterSeconds(row.retry_after_seconds)) {
      return unavailableResult();
    }
    return {
      ok: false,
      error: toolError('rate_limited', CALL_RATE_LIMIT_MESSAGE, {
        retryAfterSeconds: row.retry_after_seconds,
      }),
    };
  } catch {
    return unavailableResult();
  }
}

async function withOptionalTransaction<T>(
  db: Database,
  operation: (transaction: OAuthDb) => Promise<T>,
): Promise<T> {
  if ('$transaction' in db) {
    return db.$transaction(
      (transaction) => operation(transaction),
      TRANSACTION_OPTIONS,
    );
  }
  return operation(db);
}

function validTaskAdmissionInput(input: {
  toolName: string;
  operationKey: string;
}): boolean {
  return (
    TOOL_NAME_PATTERN.test(input.toolName) &&
    input.operationKey.length >= 1 &&
    input.operationKey.length <= 128 &&
    !input.operationKey.includes('\0')
  );
}

/**
 * Reserve one unit in the connection's rolling cloud-task window. A keyed
 * retry returns its existing admission instead of consuming another unit.
 */
async function admitTask(
  context: ServerAuthorizedToolContext,
  input: { toolName: string; operationKey: string },
  rateLimitMessage: string,
): Promise<
  { ok: true; admissionId: string } | { ok: false; error: ToolError }
> {
  if (!validTaskAdmissionInput(input)) {
    return {
      ok: false,
      error: toolError(
        'invalid_argument',
        'The task admission key is invalid.',
      ),
    };
  }

  try {
    const limit = connectionLimit(
      context.policy.limits.tasksPerHour,
      POLICY_LIMIT_BOUNDS.tasksPerHour,
    );
    const db: Database = context.db ?? prisma;
    const row = await withOptionalTransaction(
      db,
      async (transaction): Promise<CloudTaskAdmissionResult> => {
        const connectionId = context.connection.externalId;
        await transaction.$executeRaw`
        SELECT pg_advisory_xact_lock(hashtextextended(
          ${`mcp-cloud-task-admission:${connectionId}`},
          0
        ))`;

        const rows = await transaction.$queryRaw<Array<TaskAdmissionRow>>`
        WITH database_clock AS MATERIALIZED (
          SELECT clock_timestamp() AS instant
        ), existing AS MATERIALIZED (
          SELECT id
          FROM agent_connection_task_admissions
          WHERE agent_connection_id = ${context.connection.id}
            AND tool_name = ${input.toolName}
            AND operation_key = ${input.operationKey}
        ), active_admissions AS MATERIALIZED (
          SELECT COUNT(*)::int AS admission_count,
            MIN(created_at) AS oldest_created_at
          FROM agent_connection_task_admissions
          WHERE agent_connection_id = ${context.connection.id}
            AND created_at > (SELECT instant FROM database_clock) - interval '1 hour'
        ), created AS (
          INSERT INTO agent_connection_task_admissions
            (agent_connection_id, tool_name, operation_key, created_at)
          SELECT ${context.connection.id},
            ${input.toolName}, ${input.operationKey}, database_clock.instant
          FROM database_clock CROSS JOIN active_admissions
          WHERE active_admissions.admission_count < ${limit}::int
            AND NOT EXISTS (SELECT 1 FROM existing)
          ON CONFLICT (agent_connection_id, tool_name, operation_key) DO NOTHING
          RETURNING id
        )
        SELECT
          COALESCE(
            (SELECT id::text FROM existing),
            (SELECT id::text FROM created)
          ) AS admission_id,
          (
            (SELECT admission_count FROM active_admissions) >= ${limit}::int
            AND NOT EXISTS (SELECT 1 FROM existing)
          ) AS limited,
          CASE
            WHEN (SELECT admission_count FROM active_admissions) >= ${limit}::int
              AND NOT EXISTS (SELECT 1 FROM existing)
            THEN GREATEST(
              1,
              CEIL(EXTRACT(EPOCH FROM (
                (SELECT oldest_created_at FROM active_admissions)
                  + interval '1 hour'
                  - (SELECT instant FROM database_clock)
              )))
            )::int
            ELSE NULL
          END AS retry_after_seconds`;
        const result = rows[0];
        if (result === undefined) {
          throw new Error('Task admission returned no result.');
        }
        if (
          typeof result.admission_id === 'string' &&
          result.admission_id.length > 0
        ) {
          return { ok: true, admissionId: result.admission_id };
        }
        if (
          result.limited &&
          validRetryAfterSeconds(result.retry_after_seconds)
        ) {
          return {
            ok: false,
            error: toolError('task_rate_limited', rateLimitMessage, {
              retryAfterSeconds: result.retry_after_seconds,
            }),
          };
        }
        throw new Error('Task admission was not recorded.');
      },
    );
    return row;
  } catch {
    return unavailableResult();
  }
}

/** Reserve one unit in the shared one-hour task-create window for cloud. */
export function admitCloudTask(
  context: ServerAuthorizedToolContext,
  input: { toolName: string; operationKey: string },
): Promise<
  { ok: true; admissionId: string } | { ok: false; error: ToolError }
> {
  return admitTask(context, input, TASK_RATE_LIMIT_MESSAGE);
}

/** Reserve one unit in the shared one-hour task-create window for a remote. */
export function admitRemoteTask(
  context: ServerAuthorizedToolContext,
  input: { toolName: string; operationKey: string },
): Promise<
  { ok: true; admissionId: string } | { ok: false; error: ToolError }
> {
  return admitTask(context, input, REMOTE_TASK_RATE_LIMIT_MESSAGE);
}

/** Release a task slot after a definite refusal, scoped to its connection. */
export async function releaseCloudTaskAdmission(
  context: ServerAuthorizedToolContext,
  admissionId: string,
): Promise<void> {
  try {
    const db: Database = context.db ?? prisma;
    await db.$executeRaw`
      DELETE FROM agent_connection_task_admissions
      WHERE id = ${admissionId}::int
        AND agent_connection_id = ${context.connection.id}`;
  } catch {
    // Release is best effort. If storage is unavailable, the slot expires by
    // its created_at timestamp rather than allowing an unbounded retry.
  }
}

/** Refuse work when a configured spend ceiling cannot yet be reserved. */
export function creditCeilingRefusal(
  context: ServerAuthorizedToolContext,
): ToolError | null {
  return context.policy.limits.aiCreditCeiling === null
    ? null
    : toolError('credit_ceiling_exceeded', CREDIT_CEILING_MESSAGE);
}
