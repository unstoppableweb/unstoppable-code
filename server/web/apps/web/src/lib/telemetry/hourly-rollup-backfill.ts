import type { QueryResultRow } from 'pg';

export const HOURLY_ROLLUP_BACKFILL_USAGE = `Statistics rollup backfill.

Usage:
  pnpm --filter @canopy/web run backfill:telemetry-rollups [--dry-run]

Options:
  --dry-run   Print the batch plan without writing.
  --help      Print this usage text without connecting to a database.

Environment:
  DATABASE_URL  Required and read only from the exported environment.
`;

const TURNS_PER_BATCH = 20_000;
const LOCK_TIMEOUT = '1s';
const LOCK_ATTEMPTS = 60;
const MAX_RETRY_DELAY_MS = 5_000;
const RETRYABLE_CODES = new Set(['55P03', '40P01', '40001']);

export interface RollupBackfillSqlClient {
  query<Row extends QueryResultRow = QueryResultRow>(
    text: string,
    values?: unknown[],
  ): Promise<{ rows: Row[] }>;
}

export interface RollupBackfillOptions {
  dryRun: boolean;
  log?: (event: object) => void;
}

export interface RollupBackfillSummary {
  authorBatches: number;
  sessionBatches: number;
  turns: number;
  completed: boolean;
}

interface AuthorBatch {
  authorId: number;
  start: string;
  end: string;
  turns: number;
}

interface SessionBatch {
  firstWorktreeId: number;
  lastWorktreeId: number;
  bucket: number;
  buckets: number;
  turns: number;
}

export function parseHourlyRollupBackfillArgs(
  argv: readonly string[],
): { dryRun: boolean } | null {
  if (argv.includes('--help')) return null;
  for (const arg of argv) {
    if (arg !== '--dry-run') throw new Error(`Unknown option: ${arg}`);
  }
  return { dryRun: argv.includes('--dry-run') };
}

async function planAuthorBatches(
  client: RollupBackfillSqlClient,
): Promise<{ batches: AuthorBatch[]; turns: number }> {
  const { rows } = await client.query<{
    author_id: number;
    hour_start: string;
    hour_end: string;
    turns: string;
  }>(`
    SELECT author_id, hour::text AS hour_start,
      (hour + INTERVAL '1 hour')::text AS hour_end, SUM(turns) AS turns
    FROM (
      SELECT created_by_user_id AS author_id,
        date_trunc('hour', started_at) AS hour, COUNT(*) AS turns
      FROM transcript_turns
      GROUP BY 1, 2
      UNION ALL
      SELECT DISTINCT created_by_user_id, hour, 0
      FROM telemetry_turn_hourly_rollups
      UNION ALL
      SELECT DISTINCT created_by_user_id, hour, 0
      FROM telemetry_tool_hourly_rollups
    ) AS hours
    GROUP BY author_id, hour
    ORDER BY author_id, hour`);
  const batches: AuthorBatch[] = [];
  let total = 0;
  let open: AuthorBatch | null = null;
  for (const row of rows) {
    const turns = Number(row.turns);
    total += turns;
    if (
      open !== null &&
      open.authorId === row.author_id &&
      open.turns + turns <= TURNS_PER_BATCH
    ) {
      open.end = row.hour_end;
      open.turns += turns;
      continue;
    }
    if (open !== null) batches.push(open);
    open = {
      authorId: row.author_id,
      start: row.hour_start,
      end: row.hour_end,
      turns,
    };
  }
  if (open !== null) batches.push(open);
  return { batches, turns: total };
}

async function planSessionBatches(
  client: RollupBackfillSqlClient,
): Promise<SessionBatch[]> {
  const { rows } = await client.query<{ worktree_id: number; turns: string }>(`
    SELECT worktree_id, SUM(turns) AS turns
    FROM (
      SELECT worktree_id, COUNT(*) AS turns FROM transcript_turns GROUP BY 1
      UNION ALL
      SELECT DISTINCT worktree_id, 0 FROM telemetry_session_rollups
    ) AS worktrees
    GROUP BY 1
    ORDER BY 1`);
  const batches: SessionBatch[] = [];
  let first = 0;
  let turns = 0;
  const closeRange = (last: number): void => {
    if (last >= first) {
      batches.push({
        firstWorktreeId: first,
        lastWorktreeId: last,
        bucket: 0,
        buckets: 1,
        turns,
      });
    }
    first = last + 1;
    turns = 0;
  };
  for (const [index, row] of rows.entries()) {
    const worktreeTurns = Number(row.turns);
    if (worktreeTurns > TURNS_PER_BATCH) {
      closeRange(row.worktree_id - 1);
      const buckets = Math.ceil(worktreeTurns / TURNS_PER_BATCH);
      const sizes = await client.query<{ bucket: number; turns: string }>(
        `SELECT (hashtext(COALESCE(client_chat_id, external_id::text)) & 2147483647) % $2 AS bucket,
           COUNT(*) AS turns
         FROM transcript_turns WHERE worktree_id = $1 GROUP BY 1`,
        [row.worktree_id, buckets],
      );
      const bucketTurns = new Map(
        sizes.rows.map((size) => [Number(size.bucket), Number(size.turns)]),
      );
      for (let bucket = 0; bucket < buckets; bucket += 1) {
        batches.push({
          firstWorktreeId: row.worktree_id,
          lastWorktreeId: row.worktree_id,
          bucket,
          buckets,
          turns: bucketTurns.get(bucket) ?? 0,
        });
      }
      first = row.worktree_id + 1;
      continue;
    }
    turns += worktreeTurns;
    if (turns >= TURNS_PER_BATCH || index === rows.length - 1) {
      closeRange(row.worktree_id);
    }
  }
  return batches;
}

async function countEmptyRows(
  client: RollupBackfillSqlClient,
): Promise<number> {
  const { rows } = await client.query<{ empty: string }>(`
    SELECT
      (SELECT COUNT(*) FROM telemetry_turn_hourly_rollups WHERE turn_count <= 0)
      + (SELECT COUNT(*) FROM telemetry_tool_hourly_rollups WHERE row_count <= 0)
      + (SELECT COUNT(*) FROM telemetry_session_rollups WHERE turn_count <= 0)
      AS empty`);
  return Number(rows[0]?.empty ?? 0);
}

function isRetryable(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    typeof error.code === 'string' &&
    RETRYABLE_CODES.has(error.code)
  );
}

async function underWriteLock(
  client: RollupBackfillSqlClient,
  sql: string,
  values: unknown[],
): Promise<void> {
  for (let attempt = 1; ; attempt += 1) {
    await client.query('BEGIN');
    try {
      await client.query(`SET LOCAL lock_timeout = '${LOCK_TIMEOUT}'`);
      await client.query(
        'LOCK TABLE transcript_turns, transcript_turn_tool_counts IN SHARE ROW EXCLUSIVE MODE',
      );
      await client.query(sql, values);
      await client.query('COMMIT');
      return;
    } catch (error) {
      await client.query('ROLLBACK').catch(() => {
        throw error;
      });
      if (!isRetryable(error)) throw error;
      if (attempt >= LOCK_ATTEMPTS) {
        throw new Error(
          `A batch could not take or keep its write lock after ${LOCK_ATTEMPTS} attempts. Ingest is too busy; run the backfill again when it is quieter. It resumes safely.`,
          { cause: error },
        );
      }
      await new Promise((resolve) =>
        setTimeout(resolve, Math.min(attempt * 250, MAX_RETRY_DELAY_MS)),
      );
    }
  }
}

export async function runHourlyRollupBackfill(
  client: RollupBackfillSqlClient,
  options: RollupBackfillOptions,
): Promise<RollupBackfillSummary> {
  const log = options.log ?? ((): void => undefined);
  const { batches: authorBatches, turns } = await planAuthorBatches(client);
  const sessionBatches = await planSessionBatches(client);
  const largest = (batches: ReadonlyArray<{ turns: number }>): number =>
    batches.reduce((max, batch) => Math.max(max, batch.turns), 0);
  log({
    event: 'plan',
    turns,
    authorBatches: authorBatches.length,
    sessionBatches: sessionBatches.length,
    largestAuthorBatchTurns: largest(authorBatches),
    largestSessionBatchTurns: largest(sessionBatches),
  });
  if (options.dryRun) {
    return {
      authorBatches: authorBatches.length,
      sessionBatches: sessionBatches.length,
      turns,
      completed: false,
    };
  }

  for (const [index, batch] of authorBatches.entries()) {
    await underWriteLock(
      client,
      'SELECT telemetry_rollups_rebuild_author_range($1, $2, $3)',
      [batch.authorId, batch.start, batch.end],
    );
    log({ event: 'hourly', batch: index + 1, of: authorBatches.length });
  }
  for (const [index, batch] of sessionBatches.entries()) {
    await underWriteLock(
      client,
      'SELECT telemetry_rollups_rebuild_worktree_sessions($1, $2, $3, $4)',
      [
        batch.firstWorktreeId,
        batch.lastWorktreeId,
        batch.bucket,
        batch.buckets,
      ],
    );
    log({ event: 'sessions', batch: index + 1, of: sessionBatches.length });
  }
  const emptyRows = await countEmptyRows(client);
  if (emptyRows > 0) {
    throw new Error(
      `${emptyRows} rollup rows are at or below zero after every batch; not marking the rollups ready. Run the backfill again.`,
    );
  }
  await client.query(`
    UPDATE telemetry_rollup_states
    SET backfill_completed_at = CURRENT_TIMESTAMP, updated_at = CURRENT_TIMESTAMP
    WHERE id = 1`);
  log({ event: 'completed' });
  return {
    authorBatches: authorBatches.length,
    sessionBatches: sessionBatches.length,
    turns,
    completed: true,
  };
}
