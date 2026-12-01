import type { QueryResultRow } from 'pg';

export const CLAUDE_COST_REPAIR_KEY: string = 'CAN-1804_CLAUDE_TURN_COST_V1';
export const DEFAULT_BATCH_SIZE: number = 500;
export const DEFAULT_TOP_SESSION_COUNT: number = 10;

export const CLAUDE_COST_BACKFILL_USAGE = `Reset-aware Claude turn-cost backfill (CAN-1804).

Usage:
  npm --workspace @canopy/web run backfill:claude-turn-costs -- \\
    --dry-run [--cutoff <ISO-8601-with-offset>] [--batch-size <1..5000>] \\
    [--top <1..100>]

  npm --workspace @canopy/web run backfill:claude-turn-costs -- \\
    --apply --cutoff <ISO-8601-with-offset> [--batch-size <1..5000>] \\
    [--top <1..100>] --confirm CAN-1804

Options:
  --dry-run             Preview the exact repair window without database writes.
  --apply               Apply the repair in bounded atomic batches.
  --cutoff <timestamp>  Inclusive updated_at upper bound. Keep the emitted value
                        verbatim, including its offset and fractional seconds.
                        Required for a new apply; optional only when resuming.
  --batch-size <count>  Rows per apply transaction (default 500, maximum 5000).
  --top <count>         Sessions included in preview output (default 10).
  --confirm CAN-1804    Required explicit confirmation for apply.
  --help                Print this usage text without connecting to a database.

Environment:
  DATABASE_URL          Required and read only from the exported environment.
`;

export interface ClaudeCostBackfillOptions {
  mode: 'dry-run' | 'apply';
  cutoff: string | null;
  batchSize: number;
  topSessionCount: number;
  confirmation: string | null;
}

export interface CostCandidate {
  id: number;
  worktreeId: number;
  clientChatId: string;
  startedAt: Date;
  updatedAt: Date;
  currentCostUsd: string;
  previousRawCostUsd: string | null;
}

export interface ClaudeCostBackfillSqlResult<
  Row extends QueryResultRow = QueryResultRow,
> {
  rows: Row[];
  rowCount: number | null;
}

export interface ClaudeCostBackfillSqlClient {
  query<Row extends QueryResultRow = QueryResultRow>(
    text: string,
    values?: unknown[],
  ): Promise<ClaudeCostBackfillSqlResult<Row>>;
}

export interface ClaudeCostBackfillOutput {
  stdout: ClaudeCostBackfillTextStream;
  stderr: ClaudeCostBackfillTextStream;
}

export interface ClaudeCostBackfillTextStream {
  write(chunk: string): unknown;
}

export interface ClaudeCostBackfillRuntime {
  databaseUrl?: string;
  client?: ClaudeCostBackfillSqlClient;
  connect?: () => Promise<void>;
  close?: () => Promise<void>;
  output?: ClaudeCostBackfillOutput;
}

export interface PreviewDailyTotal {
  day: string;
  beforeUsd: string;
  afterUsd: string;
  savingsUsd: string;
}

export interface PreviewSessionTotal {
  worktreeId: number;
  clientChatId: string;
  turnCount: number;
  beforeUsd: string;
  afterUsd: string;
  savingsUsd: string;
}

export interface ClaudeCostBackfillPreview {
  event: 'preview';
  repairKey: string;
  mode: 'dry-run';
  lowerUpdatedAtExclusive: string | null;
  upperUpdatedAtInclusive: string;
  targetRows: string;
  nullCostClaudeChatRows: string;
  excludedHelperRows: string;
  excludedNonClaudeRows: string;
  beforeUsd: string;
  afterUsd: string;
  savingsUsd: string;
  daily: PreviewDailyTotal[];
  topSessions: PreviewSessionTotal[];
  lateChangeAnomalies: string;
  postCutoffPredecessorAnomalies: string;
  benignOutOfOrderRows: string;
  postRepairMutationMismatches: string;
}

export interface ClaudeCostBackfillApplyResult {
  event: 'apply.completed';
  repairKey: string;
  runId: string;
  lowerUpdatedAtExclusive: string | null;
  upperUpdatedAtInclusive: string;
  processedRows: string;
}

interface RunRow extends QueryResultRow {
  id: string;
  status: 'RUNNING' | 'COMPLETED' | 'FAILED';
  lowerUpdatedAtExclusive: string | null;
  upperUpdatedAtInclusive: string;
  processedRows: string;
}

interface CutoffRow extends QueryResultRow {
  cutoff: string;
}

interface BooleanRow extends QueryResultRow {
  value: boolean;
}

interface CountRow extends QueryResultRow {
  count: string;
}

interface ExcludedCountRow extends QueryResultRow {
  nullCostClaudeChatRows: string;
  excludedHelperRows: string;
  excludedNonClaudeRows: string;
}

interface SafetyIssueRow extends QueryResultRow {
  transcriptTurnId: number;
  worktreeId: number;
  clientChatId: string;
  totalCount: string;
}

interface ReconciliationIssueRow extends QueryResultRow {
  transcriptTurnId: number;
  worktreeId: number;
  clientChatId: string | null;
  provider: string;
  currentCostUsd: string | null;
  correctedCostUsd: string;
  totalCount: string;
}

interface ValidatedPredecessorRow extends QueryResultRow {
  transcriptTurnId: number;
  predecessorTranscriptTurnId: number | null;
  previousRawCostUsd: string | null;
  predecessorUpdatedAfterCutoff: boolean;
}

interface BatchCorrection {
  candidate: CostCandidate;
  correctedCostUsd: string;
}

interface ResolvedWindow {
  lowerUpdatedAtExclusive: string | null;
  upperUpdatedAtInclusive: string;
  incompleteRun: RunRow | null;
}

interface SafetyReport {
  lateChangeAnomalies: string;
  postCutoffPredecessorAnomalies: string;
  benignOutOfOrderRows: string;
  postRepairMutationMismatches: string;
  lateChangeSamples: SafetyIssueRow[];
  postCutoffPredecessorSamples: SafetyIssueRow[];
  mutationSamples: ReconciliationIssueRow[];
}

class BlockingSafetyError extends Error {}

const ZERO_MICROS = BigInt(0);
const MICROS_PER_USD = BigInt(1_000_000);
const CUTOFF_TEXT_EXPRESSION = (sqlExpression: string): string =>
  `to_char(${sqlExpression} AT TIME ZONE 'UTC', ` +
  `'YYYY-MM-DD"T"HH24:MI:SS.US') || 'Z'`;

const TARGET_PREDICATE = `
  t."provider" = 'CLAUDE'::"TelemetryAgentProvider"
  AND t."client_chat_id" IS NOT NULL
  AND t."total_cost_usd" IS NOT NULL
  AND (
    $1::timestamptz IS NULL
    OR t."updated_at" AT TIME ZONE 'UTC' > $1::timestamptz
  )
  AND t."updated_at" AT TIME ZONE 'UTC' <= $2::timestamptz
  AND marker."transcript_turn_id" IS NULL`;

const CANDIDATE_SELECT = `
SELECT
  t."id",
  t."worktree_id" AS "worktreeId",
  t."client_chat_id" AS "clientChatId",
  t."started_at" AT TIME ZONE 'UTC' AS "startedAt",
  t."updated_at" AT TIME ZONE 'UTC' AS "updatedAt",
  t."total_cost_usd"::text AS "currentCostUsd",
  predecessor."previousRawCostUsd"::text AS "previousRawCostUsd"
FROM "transcript_turns" t
LEFT JOIN "claude_cost_backfill_turns" marker
  ON marker."transcript_turn_id" = t."id"
LEFT JOIN LATERAL (
  SELECT
    COALESCE(
      predecessor_audit."original_total_cost_usd",
      history."total_cost_usd"
    ) AS "previousRawCostUsd"
  FROM "transcript_turns" history
  LEFT JOIN "claude_cost_backfill_turns" predecessor_audit
    ON predecessor_audit."transcript_turn_id" = history."id"
  WHERE history."worktree_id" = t."worktree_id"
    AND history."client_chat_id" = t."client_chat_id"
    AND history."provider" = 'CLAUDE'::"TelemetryAgentProvider"
    AND history."client_chat_id" IS NOT NULL
    AND history."updated_at" AT TIME ZONE 'UTC' <= $2::timestamptz
    AND (
      history."total_cost_usd" IS NOT NULL
      OR predecessor_audit."transcript_turn_id" IS NOT NULL
    )
    AND (
      history."started_at" < t."started_at"
      OR (
        history."started_at" = t."started_at"
        AND history."id" < t."id"
      )
    )
  ORDER BY history."started_at" DESC, history."id" DESC
  LIMIT 1
) predecessor ON TRUE
WHERE ${TARGET_PREDICATE}
  AND t."id" > $3
ORDER BY t."id"
LIMIT $4`;

const TARGET_COUNT_SQL = `
SELECT COUNT(*)::text AS "count"
FROM "transcript_turns" t
LEFT JOIN "claude_cost_backfill_turns" marker
  ON marker."transcript_turn_id" = t."id"
WHERE ${TARGET_PREDICATE}`;

const EXCLUDED_COUNTS_SQL = `
SELECT
  COUNT(*) FILTER (
    WHERE t."provider" = 'CLAUDE'::"TelemetryAgentProvider"
      AND t."client_chat_id" IS NOT NULL
      AND t."total_cost_usd" IS NULL
  )::text AS "nullCostClaudeChatRows",
  COUNT(*) FILTER (
    WHERE t."client_chat_id" IS NULL
      AND t."total_cost_usd" IS NOT NULL
  )::text AS "excludedHelperRows",
  COUNT(*) FILTER (
    WHERE t."provider" <> 'CLAUDE'::"TelemetryAgentProvider"
      AND t."total_cost_usd" IS NOT NULL
  )::text AS "excludedNonClaudeRows"
FROM "transcript_turns" t
WHERE (
    $1::timestamptz IS NULL
    OR t."updated_at" AT TIME ZONE 'UTC' > $1::timestamptz
  )
  AND t."updated_at" AT TIME ZONE 'UTC' <= $2::timestamptz`;

const TARGET_CANDIDATES_CTE = `
WITH target_candidates AS (
  SELECT
    t."id",
    t."worktree_id",
    t."client_chat_id",
    t."started_at",
    t."updated_at"
  FROM "transcript_turns" t
  LEFT JOIN "claude_cost_backfill_turns" marker
    ON marker."transcript_turn_id" = t."id"
  WHERE ${TARGET_PREDICATE}
)`;

const LATER_AUDITED_PREDICATE = `
  downstream."worktree_id" = candidate."worktree_id"
  AND downstream."client_chat_id" = candidate."client_chat_id"
  AND downstream."provider" = 'CLAUDE'::"TelemetryAgentProvider"
  AND downstream."client_chat_id" IS NOT NULL
  AND (
    downstream."started_at" > candidate."started_at"
    OR (
      downstream."started_at" = candidate."started_at"
      AND downstream."id" > candidate."id"
    )
  )`;

const LATE_CHANGE_SQL = `${TARGET_CANDIDATES_CTE},
issues AS (
  SELECT
    candidate."id" AS "transcriptTurnId",
    candidate."worktree_id" AS "worktreeId",
    candidate."client_chat_id" AS "clientChatId"
  FROM target_candidates candidate
  WHERE EXISTS (
    SELECT 1
    FROM "transcript_turns" downstream
    JOIN "claude_cost_backfill_turns" downstream_audit
      ON downstream_audit."transcript_turn_id" = downstream."id"
    WHERE ${LATER_AUDITED_PREDICATE}
      AND candidate."updated_at" > downstream_audit."created_at"
  )
)
SELECT
  issues."transcriptTurnId",
  issues."worktreeId",
  issues."clientChatId",
  COUNT(*) OVER ()::text AS "totalCount"
FROM issues
ORDER BY issues."worktreeId", issues."clientChatId", issues."transcriptTurnId"
LIMIT 25`;

const BENIGN_OUT_OF_ORDER_SQL = `${TARGET_CANDIDATES_CTE},
issues AS (
  SELECT
    candidate."id" AS "transcriptTurnId",
    candidate."worktree_id" AS "worktreeId",
    candidate."client_chat_id" AS "clientChatId"
  FROM target_candidates candidate
  WHERE EXISTS (
    SELECT 1
    FROM "transcript_turns" downstream
    JOIN "claude_cost_backfill_turns" downstream_audit
      ON downstream_audit."transcript_turn_id" = downstream."id"
    WHERE ${LATER_AUDITED_PREDICATE}
  )
  AND NOT EXISTS (
    SELECT 1
    FROM "transcript_turns" downstream
    JOIN "claude_cost_backfill_turns" downstream_audit
      ON downstream_audit."transcript_turn_id" = downstream."id"
    WHERE ${LATER_AUDITED_PREDICATE}
      AND candidate."updated_at" > downstream_audit."created_at"
  )
)
SELECT
  issues."transcriptTurnId",
  issues."worktreeId",
  issues."clientChatId",
  COUNT(*) OVER ()::text AS "totalCount"
FROM issues
ORDER BY issues."worktreeId", issues."clientChatId", issues."transcriptTurnId"
LIMIT 25`;

const POST_CUTOFF_PREDECESSOR_SQL = `${TARGET_CANDIDATES_CTE},
post_cutoff_predecessor_issues AS (
  SELECT
    candidate."id" AS "transcriptTurnId",
    candidate."worktree_id" AS "worktreeId",
    candidate."client_chat_id" AS "clientChatId"
  FROM target_candidates candidate
  JOIN LATERAL (
    SELECT history."updated_at"
    FROM "transcript_turns" history
    LEFT JOIN "claude_cost_backfill_turns" predecessor_audit
      ON predecessor_audit."transcript_turn_id" = history."id"
    WHERE history."worktree_id" = candidate."worktree_id"
      AND history."client_chat_id" = candidate."client_chat_id"
      AND history."provider" = 'CLAUDE'::"TelemetryAgentProvider"
      AND history."client_chat_id" IS NOT NULL
      AND (
        history."total_cost_usd" IS NOT NULL
        OR predecessor_audit."transcript_turn_id" IS NOT NULL
      )
      AND (
        history."started_at" < candidate."started_at"
        OR (
          history."started_at" = candidate."started_at"
          AND history."id" < candidate."id"
        )
      )
    ORDER BY history."started_at" DESC, history."id" DESC
    LIMIT 1
  ) predecessor ON TRUE
  WHERE predecessor."updated_at" AT TIME ZONE 'UTC' > $2::timestamptz
)
SELECT
  issues."transcriptTurnId",
  issues."worktreeId",
  issues."clientChatId",
  COUNT(*) OVER ()::text AS "totalCount"
FROM post_cutoff_predecessor_issues issues
ORDER BY issues."worktreeId", issues."clientChatId", issues."transcriptTurnId"
LIMIT 25`;

const RECONCILIATION_SQL = `
WITH issues AS (
  SELECT
    t."id" AS "transcriptTurnId",
    t."worktree_id" AS "worktreeId",
    t."client_chat_id" AS "clientChatId",
    t."provider"::text AS "provider",
    t."total_cost_usd"::text AS "currentCostUsd",
    marker."corrected_total_cost_usd"::text AS "correctedCostUsd"
  FROM "transcript_turns" t
  JOIN "claude_cost_backfill_turns" marker
    ON marker."transcript_turn_id" = t."id"
  WHERE (
      $1::timestamptz IS NULL
      OR t."updated_at" AT TIME ZONE 'UTC' > $1::timestamptz
    )
    AND t."updated_at" AT TIME ZONE 'UTC' <= $2::timestamptz
    AND (
      t."provider" <> 'CLAUDE'::"TelemetryAgentProvider"
      OR t."client_chat_id" IS NULL
      OR t."total_cost_usd" IS DISTINCT FROM marker."corrected_total_cost_usd"
    )
)
SELECT
  issues."transcriptTurnId",
  issues."worktreeId",
  issues."clientChatId",
  issues."provider",
  issues."currentCostUsd",
  issues."correctedCostUsd",
  COUNT(*) OVER ()::text AS "totalCount"
FROM issues
ORDER BY issues."worktreeId", issues."clientChatId", issues."transcriptTurnId"
LIMIT 25`;

const VALIDATE_PREDECESSORS_SQL = `
SELECT
  candidate."id" AS "transcriptTurnId",
  predecessor."transcriptTurnId" AS "predecessorTranscriptTurnId",
  predecessor."previousRawCostUsd"::text AS "previousRawCostUsd",
  COALESCE(
    predecessor."updatedAt" AT TIME ZONE 'UTC' > $2::timestamptz,
    FALSE
  ) AS "predecessorUpdatedAfterCutoff"
FROM "transcript_turns" candidate
LEFT JOIN LATERAL (
  SELECT
    history."id" AS "transcriptTurnId",
    history."updated_at" AS "updatedAt",
    COALESCE(
      predecessor_audit."original_total_cost_usd",
      history."total_cost_usd"
    ) AS "previousRawCostUsd"
  FROM "transcript_turns" history
  LEFT JOIN "claude_cost_backfill_turns" predecessor_audit
    ON predecessor_audit."transcript_turn_id" = history."id"
  WHERE history."worktree_id" = candidate."worktree_id"
    AND history."client_chat_id" = candidate."client_chat_id"
    AND history."provider" = 'CLAUDE'::"TelemetryAgentProvider"
    AND history."client_chat_id" IS NOT NULL
    AND (
      history."total_cost_usd" IS NOT NULL
      OR predecessor_audit."transcript_turn_id" IS NOT NULL
    )
    AND (
      history."started_at" < candidate."started_at"
      OR (
        history."started_at" = candidate."started_at"
        AND history."id" < candidate."id"
      )
  )
  ORDER BY history."started_at" DESC, history."id" DESC
  LIMIT 1
) predecessor ON TRUE
WHERE candidate."id" = ANY($1::integer[])
ORDER BY candidate."id"`;

function clampToZero(value: bigint): bigint {
  return value < ZERO_MICROS ? ZERO_MICROS : value;
}

export function parseUsdMicros(value: string): bigint {
  const match = /^(-?)(\d+)(?:\.(\d{1,6}))?$/.exec(value);
  if (!match) {
    throw new Error(`Invalid DECIMAL(12,6) USD value: ${value}`);
  }

  const sign = match[1] === '-' ? BigInt(-1) : BigInt(1);
  const whole = BigInt(match[2] ?? '0');
  const fractional = BigInt((match[3] ?? '').padEnd(6, '0'));
  return sign * (whole * MICROS_PER_USD + fractional);
}

export function formatUsdMicros(value: bigint): string {
  const negative = value < ZERO_MICROS;
  const absolute = negative ? -value : value;
  const whole = absolute / MICROS_PER_USD;
  const fractional = (absolute % MICROS_PER_USD).toString().padStart(6, '0');
  return `${negative ? '-' : ''}${whole.toString()}.${fractional}`;
}

export function computeResetAwareDeltaMicros(
  current: bigint,
  previous: bigint | null,
): bigint {
  if (previous === null) {
    return clampToZero(current);
  }
  if (current >= previous) {
    return clampToZero(current - previous);
  }
  return clampToZero(current);
}

function parseBoundedInteger(
  flag: string,
  value: string,
  minimum: number,
  maximum: number,
): number {
  if (!/^\d+$/.test(value)) {
    throw new Error(`${flag} must be an integer from ${minimum} to ${maximum}`);
  }
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < minimum || parsed > maximum) {
    throw new Error(`${flag} must be an integer from ${minimum} to ${maximum}`);
  }
  return parsed;
}

function isLeapYear(year: number): boolean {
  return year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
}

function assertValidCutoff(value: string): void {
  const match =
    /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,6}))?(Z|([+-])(\d{2}):(\d{2}))$/.exec(
      value,
    );
  if (!match) {
    throw new Error(
      '--cutoff must be an ISO-8601 timestamp with an explicit Z or numeric offset',
    );
  }

  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6]);
  const offsetHour = match[10] === undefined ? 0 : Number(match[10]);
  const offsetMinute = match[11] === undefined ? 0 : Number(match[11]);
  const daysByMonth = [
    31,
    isLeapYear(year) ? 29 : 28,
    31,
    30,
    31,
    30,
    31,
    31,
    30,
    31,
    30,
    31,
  ];
  if (
    year === 0 ||
    month < 1 ||
    month > 12 ||
    day < 1 ||
    day > (daysByMonth[month - 1] ?? 0) ||
    hour > 23 ||
    minute > 59 ||
    second > 59 ||
    offsetHour > 14 ||
    offsetMinute > 59 ||
    (offsetHour === 14 && offsetMinute !== 0)
  ) {
    throw new Error('--cutoff is not a valid ISO-8601 timestamp');
  }
}

export function parseClaudeCostBackfillOptions(
  argv: string[],
): ClaudeCostBackfillOptions | null {
  if (argv.includes('--help')) {
    if (argv.length !== 1) {
      throw new Error('--help cannot be combined with other options');
    }
    return null;
  }

  let mode: ClaudeCostBackfillOptions['mode'] | null = null;
  let cutoff: string | null = null;
  let batchSize = DEFAULT_BATCH_SIZE;
  let topSessionCount = DEFAULT_TOP_SESSION_COUNT;
  let confirmation: string | null = null;
  const seen = new Set<string>();

  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (argument === undefined) {
      continue;
    }
    if (seen.has(argument)) {
      throw new Error(`Duplicate option: ${argument}`);
    }

    if (argument === '--dry-run' || argument === '--apply') {
      seen.add(argument);
      if (mode !== null) {
        throw new Error('Exactly one of --dry-run or --apply is required');
      }
      mode = argument === '--dry-run' ? 'dry-run' : 'apply';
      continue;
    }

    if (
      argument !== '--cutoff' &&
      argument !== '--batch-size' &&
      argument !== '--top' &&
      argument !== '--confirm'
    ) {
      throw new Error(`Unknown option: ${argument}`);
    }
    seen.add(argument);
    const value = argv[index + 1];
    if (value === undefined || value.startsWith('--')) {
      throw new Error(`Missing value for ${argument}`);
    }
    index += 1;

    if (argument === '--cutoff') {
      assertValidCutoff(value);
      cutoff = value;
    } else if (argument === '--batch-size') {
      batchSize = parseBoundedInteger(argument, value, 1, 5000);
    } else if (argument === '--top') {
      topSessionCount = parseBoundedInteger(argument, value, 1, 100);
    } else {
      confirmation = value;
    }
  }

  if (mode === null) {
    throw new Error('Exactly one of --dry-run or --apply is required');
  }
  if (mode === 'apply' && confirmation !== 'CAN-1804') {
    throw new Error('--apply requires --confirm CAN-1804');
  }
  if (mode === 'dry-run' && confirmation !== null) {
    throw new Error('--confirm is valid only with --apply');
  }

  return {
    mode,
    cutoff,
    batchSize,
    topSessionCount,
    confirmation,
  };
}

export function resolveClaudeCostBackfillDatabaseUrl(
  env: Record<string, string | undefined> = process.env,
): string {
  const databaseUrl = env.DATABASE_URL?.trim();
  if (!databaseUrl) {
    throw new Error('DATABASE_URL is required');
  }
  return databaseUrl;
}

export function writeClaudeCostBackfillError(
  error: unknown,
  stderr: ClaudeCostBackfillTextStream = process.stderr,
): void {
  stderr.write(
    `${JSON.stringify({
      event: 'error',
      repairKey: CLAUDE_COST_REPAIR_KEY,
      message: sanitizeError(error),
    })}\n`,
  );
}

function emit(stream: ClaudeCostBackfillTextStream, event: object): void {
  stream.write(`${JSON.stringify(event)}\n`);
}

function sanitizeError(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return message
    .replace(/postgres(?:ql)?:\/\/[^\s"']+/gi, '[redacted-database-url]')
    .slice(0, 2000);
}

function countFromSafetyRows(rows: Array<{ totalCount: string }>): string {
  return rows[0]?.totalCount ?? '0';
}

async function captureDatabaseCutoff(
  client: ClaudeCostBackfillSqlClient,
): Promise<string> {
  const result = await client.query<CutoffRow>(
    `SELECT ${CUTOFF_TEXT_EXPRESSION('CURRENT_TIMESTAMP')} AS "cutoff"`,
  );
  const cutoff = result.rows[0]?.cutoff;
  if (!cutoff) {
    throw new Error('PostgreSQL did not return a cutoff');
  }
  return cutoff;
}

async function findIncompleteRun(
  client: ClaudeCostBackfillSqlClient,
): Promise<RunRow | null> {
  const result = await client.query<RunRow>(
    `SELECT
       "id"::text AS "id",
       "status",
       CASE
         WHEN "lower_updated_at_exclusive" IS NULL THEN NULL
         ELSE ${CUTOFF_TEXT_EXPRESSION('"lower_updated_at_exclusive"')}
       END AS "lowerUpdatedAtExclusive",
       ${CUTOFF_TEXT_EXPRESSION(
         '"upper_updated_at_inclusive"',
       )} AS "upperUpdatedAtInclusive",
       "processed_rows"::text AS "processedRows"
     FROM "claude_cost_backfill_runs"
     WHERE "repair_key" = $1
       AND "status" IN (
         'RUNNING'::"ClaudeCostBackfillRunStatus",
         'FAILED'::"ClaudeCostBackfillRunStatus"
       )
     ORDER BY "created_at", "id"
     LIMIT 1`,
    [CLAUDE_COST_REPAIR_KEY],
  );
  return result.rows[0] ?? null;
}

async function findLatestCompletedCutoff(
  client: ClaudeCostBackfillSqlClient,
): Promise<string | null> {
  const result = await client.query<CutoffRow>(
    `SELECT ${CUTOFF_TEXT_EXPRESSION(
      '"upper_updated_at_inclusive"',
    )} AS "cutoff"
     FROM "claude_cost_backfill_runs"
     WHERE "repair_key" = $1
       AND "status" = 'COMPLETED'::"ClaudeCostBackfillRunStatus"
     ORDER BY "upper_updated_at_inclusive" DESC, "id" DESC
     LIMIT 1`,
    [CLAUDE_COST_REPAIR_KEY],
  );
  return result.rows[0]?.cutoff ?? null;
}

async function findCompletedRunForCutoff(
  client: ClaudeCostBackfillSqlClient,
  cutoff: string,
): Promise<RunRow | null> {
  const result = await client.query<RunRow>(
    `SELECT
       "id"::text AS "id",
       "status",
       CASE
         WHEN "lower_updated_at_exclusive" IS NULL THEN NULL
         ELSE ${CUTOFF_TEXT_EXPRESSION('"lower_updated_at_exclusive"')}
       END AS "lowerUpdatedAtExclusive",
       ${CUTOFF_TEXT_EXPRESSION(
         '"upper_updated_at_inclusive"',
       )} AS "upperUpdatedAtInclusive",
       "processed_rows"::text AS "processedRows"
     FROM "claude_cost_backfill_runs"
     WHERE "repair_key" = $1
       AND "status" = 'COMPLETED'::"ClaudeCostBackfillRunStatus"
       AND "upper_updated_at_inclusive" = $2::timestamptz
     ORDER BY "id" DESC
     LIMIT 1`,
    [CLAUDE_COST_REPAIR_KEY, cutoff],
  );
  return result.rows[0] ?? null;
}

async function cutoffsRepresentSameInstant(
  client: ClaudeCostBackfillSqlClient,
  first: string,
  second: string,
): Promise<boolean> {
  const result = await client.query<BooleanRow>(
    `SELECT ($1::timestamptz = $2::timestamptz) AS "value"`,
    [first, second],
  );
  return result.rows[0]?.value === true;
}

function resumeMismatchError(
  run: RunRow,
  suppliedCutoff: string,
  batchSize: number,
): Error {
  const lower = run.lowerUpdatedAtExclusive ?? '<beginning>';
  const command =
    'npm --workspace @canopy/web run backfill:claude-turn-costs -- ' +
    `--apply --cutoff ${run.upperUpdatedAtInclusive} ` +
    `--batch-size ${batchSize} --confirm CAN-1804`;
  return new Error(
    `Incomplete ${run.status} run ${run.id} owns updated_at window ` +
      `(${lower}, ${run.upperUpdatedAtInclusive}]; supplied cutoff ` +
      `${suppliedCutoff} does not match. Resume exactly with:\n${command}\n` +
      'Nothing was modified.',
  );
}

async function resolveWindow(
  client: ClaudeCostBackfillSqlClient,
  options: ClaudeCostBackfillOptions,
): Promise<ResolvedWindow> {
  const incompleteRun = await findIncompleteRun(client);
  if (incompleteRun !== null) {
    if (
      options.cutoff !== null &&
      !(await cutoffsRepresentSameInstant(
        client,
        options.cutoff,
        incompleteRun.upperUpdatedAtInclusive,
      ))
    ) {
      throw resumeMismatchError(
        incompleteRun,
        options.cutoff,
        options.batchSize,
      );
    }
    return {
      lowerUpdatedAtExclusive: incompleteRun.lowerUpdatedAtExclusive,
      upperUpdatedAtInclusive: incompleteRun.upperUpdatedAtInclusive,
      incompleteRun,
    };
  }

  if (options.mode === 'apply' && options.cutoff === null) {
    throw new Error(
      'A new --apply requires --cutoff with the exact value emitted by ' +
        'dry-run. Omitting --cutoff is allowed only when resuming an existing ' +
        'RUNNING or FAILED run. Nothing was modified.',
    );
  }

  const lowerUpdatedAtExclusive = await findLatestCompletedCutoff(client);
  const upperUpdatedAtInclusive =
    options.cutoff ?? (await captureDatabaseCutoff(client));
  return {
    lowerUpdatedAtExclusive,
    upperUpdatedAtInclusive,
    incompleteRun: null,
  };
}

async function inspectSafety(
  client: ClaudeCostBackfillSqlClient,
  window: ResolvedWindow,
): Promise<SafetyReport> {
  const parameters = [
    window.lowerUpdatedAtExclusive,
    window.upperUpdatedAtInclusive,
  ];
  // A pg.Client is intentionally single-connection so the advisory lock and
  // transactions share one session. Keep its queries sequential; concurrent
  // client.query calls are deprecated by pg and are not independent anyway.
  const lateChanges = await client.query<SafetyIssueRow>(
    LATE_CHANGE_SQL,
    parameters,
  );
  const postCutoffPredecessors = await client.query<SafetyIssueRow>(
    POST_CUTOFF_PREDECESSOR_SQL,
    parameters,
  );
  const benignOutOfOrder = await client.query<SafetyIssueRow>(
    BENIGN_OUT_OF_ORDER_SQL,
    parameters,
  );
  const reconciliation = await client.query<ReconciliationIssueRow>(
    RECONCILIATION_SQL,
    parameters,
  );
  return {
    lateChangeAnomalies: countFromSafetyRows(lateChanges.rows),
    postCutoffPredecessorAnomalies: countFromSafetyRows(
      postCutoffPredecessors.rows,
    ),
    benignOutOfOrderRows: countFromSafetyRows(benignOutOfOrder.rows),
    postRepairMutationMismatches: countFromSafetyRows(reconciliation.rows),
    lateChangeSamples: lateChanges.rows,
    postCutoffPredecessorSamples: postCutoffPredecessors.rows,
    mutationSamples: reconciliation.rows,
  };
}

function throwOnBlockingSafetyIssues(report: SafetyReport): void {
  if (report.lateChangeAnomalies !== '0') {
    const sample = report.lateChangeSamples[0];
    throw new BlockingSafetyError(
      `Detected ${report.lateChangeAnomalies} late-change anomaly row(s). ` +
        `The first affected session is worktree ${sample?.worktreeId ?? '?'} / ` +
        `chat ${sample?.clientChatId ?? '?'} (turn ` +
        `${sample?.transcriptTurnId ?? '?'}). A candidate changed after a ` +
        'downstream turn was repaired; stop and make a scoped session-repair decision.',
    );
  }
  if (report.postCutoffPredecessorAnomalies !== '0') {
    const sample = report.postCutoffPredecessorSamples[0];
    throw new BlockingSafetyError(
      `Detected ${report.postCutoffPredecessorAnomalies} candidate row(s) ` +
        'whose nearest observed predecessor changed after the run cutoff. ' +
        `The first affected session is worktree ${sample?.worktreeId ?? '?'} / ` +
        `chat ${sample?.clientChatId ?? '?'} (turn ` +
        `${sample?.transcriptTurnId ?? '?'}). The previewed predecessor ` +
        'baseline is stale. Stop, investigate the affected session, and do ' +
        'not capture a new window while an incomplete run owns this window.',
    );
  }
  if (report.postRepairMutationMismatches !== '0') {
    const sample = report.mutationSamples[0];
    throw new BlockingSafetyError(
      `Detected ${report.postRepairMutationMismatches} post-repair mutation ` +
        `mismatch(es). The first affected session is worktree ` +
        `${sample?.worktreeId ?? '?'} / chat ${sample?.clientChatId ?? 'NULL'} ` +
        `(turn ${sample?.transcriptTurnId ?? '?'}, provider ` +
        `${sample?.provider ?? '?'}, current ` +
        `${sample?.currentCostUsd ?? 'NULL'}, audited correction ` +
        `${sample?.correctedCostUsd ?? '?'}). Stop and investigate; the row ` +
        'must not be repaired a second time.',
    );
  }
}

function computeCorrections(candidates: CostCandidate[]): BatchCorrection[] {
  return candidates.map((candidate) => {
    const current = parseUsdMicros(candidate.currentCostUsd);
    const previous =
      candidate.previousRawCostUsd === null
        ? null
        : parseUsdMicros(candidate.previousRawCostUsd);
    return {
      candidate,
      correctedCostUsd: formatUsdMicros(
        computeResetAwareDeltaMicros(current, previous),
      ),
    };
  });
}

async function selectCandidates(
  client: ClaudeCostBackfillSqlClient,
  window: ResolvedWindow,
  afterId: number,
  limit: number,
  lockRows: boolean,
): Promise<CostCandidate[]> {
  const result = await client.query<CostCandidate>(
    `${CANDIDATE_SELECT}${lockRows ? '\nFOR UPDATE OF t' : ''}`,
    [
      window.lowerUpdatedAtExclusive,
      window.upperUpdatedAtInclusive,
      afterId,
      limit,
    ],
  );
  return result.rows;
}

async function validateAndResolvePredecessors(
  client: ClaudeCostBackfillSqlClient,
  candidates: CostCandidate[],
  upperUpdatedAtInclusive: string,
): Promise<CostCandidate[]> {
  const result = await client.query<ValidatedPredecessorRow>(
    VALIDATE_PREDECESSORS_SQL,
    [candidates.map((candidate) => candidate.id), upperUpdatedAtInclusive],
  );
  if (result.rows.length !== candidates.length) {
    throw new Error(
      `Predecessor validation count mismatch: selected ${candidates.length}, ` +
        `validated ${result.rows.length}`,
    );
  }

  const predecessorByCandidate = new Map(
    result.rows.map((row) => [row.transcriptTurnId, row]),
  );
  return candidates.map((candidate) => {
    const predecessor = predecessorByCandidate.get(candidate.id);
    if (predecessor === undefined) {
      throw new Error(
        `Predecessor validation omitted transcript turn ${candidate.id}`,
      );
    }
    if (predecessor.predecessorUpdatedAfterCutoff) {
      throw new BlockingSafetyError(
        `Transcript turn ${candidate.id} has nearest observed predecessor ` +
          `${predecessor.predecessorTranscriptTurnId ?? '?'} updated after ` +
          `cutoff ${upperUpdatedAtInclusive}. The previewed baseline is stale; ` +
          'nothing in this batch was modified.',
      );
    }
    return {
      ...candidate,
      previousRawCostUsd: predecessor.previousRawCostUsd,
    };
  });
}

function utcDay(date: Date): string {
  return date.toISOString().slice(0, 10);
}

function addToMap(
  map: Map<string, { before: bigint; after: bigint; count: number }>,
  key: string,
  before: bigint,
  after: bigint,
): void {
  const current = map.get(key) ?? {
    before: ZERO_MICROS,
    after: ZERO_MICROS,
    count: 0,
  };
  current.before += before;
  current.after += after;
  current.count += 1;
  map.set(key, current);
}

async function buildPreview(
  client: ClaudeCostBackfillSqlClient,
  options: ClaudeCostBackfillOptions,
  window: ResolvedWindow,
): Promise<ClaudeCostBackfillPreview> {
  let afterId = 0;
  let targetRows = BigInt(0);
  let beforeTotal = ZERO_MICROS;
  let afterTotal = ZERO_MICROS;
  const daily = new Map<
    string,
    { before: bigint; after: bigint; count: number }
  >();
  const sessions = new Map<
    string,
    { before: bigint; after: bigint; count: number }
  >();

  while (true) {
    const candidates = await selectCandidates(
      client,
      window,
      afterId,
      Math.min(options.batchSize, 5000),
      false,
    );
    if (candidates.length === 0) {
      break;
    }
    const corrections = computeCorrections(candidates);
    for (const correction of corrections) {
      const before = parseUsdMicros(correction.candidate.currentCostUsd);
      const after = parseUsdMicros(correction.correctedCostUsd);
      beforeTotal += before;
      afterTotal += after;
      targetRows += BigInt(1);
      addToMap(daily, utcDay(correction.candidate.startedAt), before, after);
      addToMap(
        sessions,
        `${correction.candidate.worktreeId}\u0000${correction.candidate.clientChatId}`,
        before,
        after,
      );
    }
    afterId = candidates[candidates.length - 1]?.id ?? afterId;
  }

  const excludedResult = await client.query<ExcludedCountRow>(
    EXCLUDED_COUNTS_SQL,
    [window.lowerUpdatedAtExclusive, window.upperUpdatedAtInclusive],
  );
  const safety = await inspectSafety(client, window);
  const excluded = excludedResult.rows[0] ?? {
    nullCostClaudeChatRows: '0',
    excludedHelperRows: '0',
    excludedNonClaudeRows: '0',
  };
  const dailyTotals: PreviewDailyTotal[] = [...daily.entries()]
    .sort(([first], [second]) => first.localeCompare(second))
    .map(([day, totals]) => ({
      day,
      beforeUsd: formatUsdMicros(totals.before),
      afterUsd: formatUsdMicros(totals.after),
      savingsUsd: formatUsdMicros(totals.before - totals.after),
    }));
  const topSessions: PreviewSessionTotal[] = [...sessions.entries()]
    .map(([key, totals]) => {
      const separator = key.indexOf('\u0000');
      return {
        worktreeId: Number(key.slice(0, separator)),
        clientChatId: key.slice(separator + 1),
        turnCount: totals.count,
        beforeUsd: formatUsdMicros(totals.before),
        afterUsd: formatUsdMicros(totals.after),
        savingsUsd: formatUsdMicros(totals.before - totals.after),
        savingsMicros: totals.before - totals.after,
      };
    })
    .sort((first, second) =>
      first.savingsMicros === second.savingsMicros
        ? first.worktreeId - second.worktreeId ||
          first.clientChatId.localeCompare(second.clientChatId)
        : first.savingsMicros > second.savingsMicros
          ? -1
          : 1,
    )
    .slice(0, options.topSessionCount)
    .map((session) => ({
      worktreeId: session.worktreeId,
      clientChatId: session.clientChatId,
      turnCount: session.turnCount,
      beforeUsd: session.beforeUsd,
      afterUsd: session.afterUsd,
      savingsUsd: session.savingsUsd,
    }));

  return {
    event: 'preview',
    repairKey: CLAUDE_COST_REPAIR_KEY,
    mode: 'dry-run',
    lowerUpdatedAtExclusive: window.lowerUpdatedAtExclusive,
    upperUpdatedAtInclusive: window.upperUpdatedAtInclusive,
    targetRows: targetRows.toString(),
    nullCostClaudeChatRows: excluded.nullCostClaudeChatRows,
    excludedHelperRows: excluded.excludedHelperRows,
    excludedNonClaudeRows: excluded.excludedNonClaudeRows,
    beforeUsd: formatUsdMicros(beforeTotal),
    afterUsd: formatUsdMicros(afterTotal),
    savingsUsd: formatUsdMicros(beforeTotal - afterTotal),
    daily: dailyTotals,
    topSessions,
    lateChangeAnomalies: safety.lateChangeAnomalies,
    postCutoffPredecessorAnomalies: safety.postCutoffPredecessorAnomalies,
    benignOutOfOrderRows: safety.benignOutOfOrderRows,
    postRepairMutationMismatches: safety.postRepairMutationMismatches,
  };
}

async function executeDryRun(
  client: ClaudeCostBackfillSqlClient,
  options: ClaudeCostBackfillOptions,
  output: ClaudeCostBackfillOutput,
): Promise<ClaudeCostBackfillPreview> {
  await client.query(
    'BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY',
  );
  try {
    const window = await resolveWindow(client, options);
    const preview = await buildPreview(client, options, window);
    await client.query('COMMIT');
    emit(output.stdout, preview);
    return preview;
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  }
}

async function acquireApplyLock(
  client: ClaudeCostBackfillSqlClient,
): Promise<boolean> {
  const result = await client.query<{ acquired: boolean }>(
    `SELECT pg_try_advisory_lock(hashtext($1)::bigint) AS "acquired"`,
    [CLAUDE_COST_REPAIR_KEY],
  );
  return result.rows[0]?.acquired === true;
}

async function createOrResumeRun(
  client: ClaudeCostBackfillSqlClient,
  options: ClaudeCostBackfillOptions,
  resolvedWindow?: ResolvedWindow,
): Promise<{
  run: RunRow;
  resumed: boolean;
  resumedFromStatus: RunRow['status'] | null;
  alreadyCompleted: boolean;
  initialCorrections: BatchCorrection[];
}> {
  const window = resolvedWindow ?? (await resolveWindow(client, options));
  if (window.incompleteRun !== null) {
    const result = await client.query<RunRow>(
      `UPDATE "claude_cost_backfill_runs"
       SET "status" = 'RUNNING'::"ClaudeCostBackfillRunStatus",
           "completed_at" = NULL,
           "last_error" = NULL,
           "updated_at" = CURRENT_TIMESTAMP
       WHERE "id" = $1::bigint
       RETURNING
         "id"::text AS "id",
         "status",
         CASE
           WHEN "lower_updated_at_exclusive" IS NULL THEN NULL
           ELSE ${CUTOFF_TEXT_EXPRESSION('"lower_updated_at_exclusive"')}
         END AS "lowerUpdatedAtExclusive",
         ${CUTOFF_TEXT_EXPRESSION(
           '"upper_updated_at_inclusive"',
         )} AS "upperUpdatedAtInclusive",
         "processed_rows"::text AS "processedRows"`,
      [window.incompleteRun.id],
    );
    const run = result.rows[0];
    if (!run) {
      throw new Error(`Incomplete run ${window.incompleteRun.id} disappeared`);
    }
    return {
      run,
      resumed: true,
      resumedFromStatus: window.incompleteRun.status,
      alreadyCompleted: false,
      initialCorrections: [],
    };
  }

  if (options.cutoff !== null) {
    const completedRun = await findCompletedRunForCutoff(
      client,
      options.cutoff,
    );
    if (completedRun !== null) {
      return {
        run: completedRun,
        resumed: false,
        resumedFromStatus: null,
        alreadyCompleted: true,
        initialCorrections: [],
      };
    }
  }
  if (
    window.lowerUpdatedAtExclusive !== null &&
    !(
      await client.query<BooleanRow>(
        `SELECT ($2::timestamptz > $1::timestamptz) AS "value"`,
        [window.lowerUpdatedAtExclusive, window.upperUpdatedAtInclusive],
      )
    ).rows[0]?.value
  ) {
    throw new Error(
      `Cutoff ${window.upperUpdatedAtInclusive} must be later than the ` +
        `previous completed cutoff ${window.lowerUpdatedAtExclusive}. ` +
        'Nothing was modified.',
    );
  }

  try {
    const started = await createRunAndApplyFirstBatch(
      client,
      window,
      options.batchSize,
    );
    return {
      run: started.run,
      resumed: false,
      resumedFromStatus: null,
      alreadyCompleted: false,
      initialCorrections: started.corrections,
    };
  } catch (error) {
    if (
      typeof error === 'object' &&
      error !== null &&
      'code' in error &&
      error.code === '23505'
    ) {
      const incompleteRun = await findIncompleteRun(client);
      if (incompleteRun !== null) {
        throw resumeMismatchError(
          incompleteRun,
          options.cutoff ?? '<omitted>',
          options.batchSize,
        );
      }
    }
    throw error;
  }
}

function runAsWindow(run: RunRow): ResolvedWindow {
  return {
    lowerUpdatedAtExclusive: run.lowerUpdatedAtExclusive,
    upperUpdatedAtInclusive: run.upperUpdatedAtInclusive,
    incompleteRun: run,
  };
}

async function insertRunRow(
  client: ClaudeCostBackfillSqlClient,
  window: ResolvedWindow,
): Promise<RunRow> {
  const result = await client.query<RunRow>(
    `INSERT INTO "claude_cost_backfill_runs" (
       "repair_key",
       "lower_updated_at_exclusive",
       "upper_updated_at_inclusive",
       "status"
     )
     VALUES (
       $1,
       $2::timestamptz,
       $3::timestamptz,
       'RUNNING'::"ClaudeCostBackfillRunStatus"
     )
     RETURNING
       "id"::text AS "id",
       "status",
       CASE
         WHEN "lower_updated_at_exclusive" IS NULL THEN NULL
         ELSE ${CUTOFF_TEXT_EXPRESSION('"lower_updated_at_exclusive"')}
       END AS "lowerUpdatedAtExclusive",
       ${CUTOFF_TEXT_EXPRESSION(
         '"upper_updated_at_inclusive"',
       )} AS "upperUpdatedAtInclusive",
       "processed_rows"::text AS "processedRows"`,
    [
      CLAUDE_COST_REPAIR_KEY,
      window.lowerUpdatedAtExclusive,
      window.upperUpdatedAtInclusive,
    ],
  );
  const run = result.rows[0];
  if (!run) {
    throw new Error('Failed to create a Claude cost backfill run');
  }
  return run;
}

async function persistLockedCorrectionBatch(
  client: ClaudeCostBackfillSqlClient,
  run: RunRow,
  lockedCandidates: CostCandidate[],
): Promise<BatchCorrection[]> {
  const corrections = computeCorrections(lockedCandidates);
  const auditParameters: unknown[] = [run.id];
  const auditValues = corrections
    .map((correction, index) => {
      const offset = index * 3 + 2;
      auditParameters.push(
        correction.candidate.id,
        correction.candidate.currentCostUsd,
        correction.correctedCostUsd,
      );
      return (
        `($1::bigint, $${offset}::integer, ` +
        `$${offset + 1}::numeric, $${offset + 2}::numeric)`
      );
    })
    .join(',\n');
  const inserted = await client.query(
    `INSERT INTO "claude_cost_backfill_turns" (
       "run_id",
       "transcript_turn_id",
       "original_total_cost_usd",
       "corrected_total_cost_usd"
     )
     VALUES ${auditValues}`,
    auditParameters,
  );

  const updateParameters: unknown[] = [];
  const updateValues = corrections
    .map((correction, index) => {
      const offset = index * 3 + 1;
      updateParameters.push(
        correction.candidate.id,
        correction.candidate.currentCostUsd,
        correction.correctedCostUsd,
      );
      return (
        `($${offset}::integer, $${offset + 1}::numeric, ` +
        `$${offset + 2}::numeric)`
      );
    })
    .join(',\n');
  const updated = await client.query(
    `UPDATE "transcript_turns" AS target
     SET "total_cost_usd" = correction."corrected_total_cost_usd"
     FROM (
       VALUES ${updateValues}
     ) AS correction(
       "id",
       "original_total_cost_usd",
       "corrected_total_cost_usd"
     )
     WHERE target."id" = correction."id"
       AND target."total_cost_usd" =
         correction."original_total_cost_usd"`,
    updateParameters,
  );
  if (
    inserted.rowCount !== corrections.length ||
    updated.rowCount !== corrections.length
  ) {
    throw new Error(
      `Atomic batch count mismatch: selected ${corrections.length}, ` +
        `audited ${inserted.rowCount ?? 0}, updated ${updated.rowCount ?? 0}`,
    );
  }

  await client.query(
    `UPDATE "claude_cost_backfill_runs"
     SET "processed_rows" = "processed_rows" + $2::bigint,
         "updated_at" = CURRENT_TIMESTAMP
     WHERE "id" = $1::bigint`,
    [run.id, corrections.length],
  );
  return corrections;
}

async function createRunAndApplyFirstBatch(
  client: ClaudeCostBackfillSqlClient,
  window: ResolvedWindow,
  batchSize: number,
): Promise<{ run: RunRow; corrections: BatchCorrection[] }> {
  await client.query('BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ');
  try {
    await client.query(`SET LOCAL lock_timeout = '5s'`);
    const candidates = await selectCandidates(
      client,
      window,
      0,
      batchSize,
      true,
    );
    const validatedCandidates =
      candidates.length === 0
        ? []
        : await validateAndResolvePredecessors(
            client,
            candidates,
            window.upperUpdatedAtInclusive,
          );
    const run = await insertRunRow(client, window);
    const corrections =
      validatedCandidates.length === 0
        ? []
        : await persistLockedCorrectionBatch(client, run, validatedCandidates);
    await client.query('COMMIT');
    return { run, corrections };
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  }
}

async function applyCorrectionBatch(
  client: ClaudeCostBackfillSqlClient,
  run: RunRow,
  batchSize: number,
): Promise<BatchCorrection[]> {
  await client.query('BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ');
  try {
    await client.query(`SET LOCAL lock_timeout = '5s'`);
    const candidates = await selectCandidates(
      client,
      runAsWindow(run),
      0,
      batchSize,
      true,
    );
    if (candidates.length === 0) {
      await client.query('COMMIT');
      return [];
    }

    const validatedCandidates = await validateAndResolvePredecessors(
      client,
      candidates,
      run.upperUpdatedAtInclusive,
    );
    const corrections = await persistLockedCorrectionBatch(
      client,
      run,
      validatedCandidates,
    );
    await client.query('COMMIT');
    return corrections;
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  }
}

async function markRunFailed(
  client: ClaudeCostBackfillSqlClient,
  runId: string,
  error: unknown,
): Promise<void> {
  await client.query(
    `UPDATE "claude_cost_backfill_runs"
     SET "status" = 'FAILED'::"ClaudeCostBackfillRunStatus",
         "last_error" = $2,
         "completed_at" = NULL,
         "updated_at" = CURRENT_TIMESTAMP
     WHERE "id" = $1::bigint
       AND "status" IN (
         'RUNNING'::"ClaudeCostBackfillRunStatus",
         'FAILED'::"ClaudeCostBackfillRunStatus"
       )`,
    [runId, sanitizeError(error)],
  );
}

async function completeRun(
  client: ClaudeCostBackfillSqlClient,
  runId: string,
): Promise<RunRow> {
  const result = await client.query<RunRow>(
    `UPDATE "claude_cost_backfill_runs" run
     SET "status" = 'COMPLETED'::"ClaudeCostBackfillRunStatus",
         "processed_rows" = (
           SELECT COUNT(*)
           FROM "claude_cost_backfill_turns" audited
           WHERE audited."run_id" = run."id"
         ),
         "completed_at" = CURRENT_TIMESTAMP,
         "last_error" = NULL,
         "updated_at" = CURRENT_TIMESTAMP
     WHERE run."id" = $1::bigint
     RETURNING
       run."id"::text AS "id",
       run."status",
       CASE
         WHEN run."lower_updated_at_exclusive" IS NULL THEN NULL
         ELSE ${CUTOFF_TEXT_EXPRESSION('run."lower_updated_at_exclusive"')}
       END AS "lowerUpdatedAtExclusive",
       ${CUTOFF_TEXT_EXPRESSION(
         'run."upper_updated_at_inclusive"',
       )} AS "upperUpdatedAtInclusive",
       run."processed_rows"::text AS "processedRows"`,
    [runId],
  );
  const run = result.rows[0];
  if (!run) {
    throw new Error(`Run ${runId} disappeared before completion`);
  }
  return run;
}

async function executeApply(
  client: ClaudeCostBackfillSqlClient,
  options: ClaudeCostBackfillOptions,
  output: ClaudeCostBackfillOutput,
): Promise<ClaudeCostBackfillApplyResult> {
  if (!(await acquireApplyLock(client))) {
    throw new Error(
      `Another apply holds the advisory lock for ${CLAUDE_COST_REPAIR_KEY}`,
    );
  }

  let activeRun: RunRow | null = null;
  try {
    const requestedWindow = await resolveWindow(client, options);
    const preflightSafety = await inspectSafety(client, requestedWindow);
    throwOnBlockingSafetyIssues(preflightSafety);

    const lifecycle = await createOrResumeRun(client, options, requestedWindow);
    if (lifecycle.alreadyCompleted) {
      const completedWindow = runAsWindow(lifecycle.run);
      const safety = await inspectSafety(client, completedWindow);
      throwOnBlockingSafetyIssues(safety);
      const remaining = await client.query<CountRow>(TARGET_COUNT_SQL, [
        lifecycle.run.lowerUpdatedAtExclusive,
        lifecycle.run.upperUpdatedAtInclusive,
      ]);
      if (remaining.rows[0]?.count !== '0') {
        throw new Error(
          `Completed run ${lifecycle.run.id} has ` +
            `${remaining.rows[0]?.count ?? 'unknown'} unaudited target rows`,
        );
      }
      const repeatedResult: ClaudeCostBackfillApplyResult = {
        event: 'apply.completed',
        repairKey: CLAUDE_COST_REPAIR_KEY,
        runId: lifecycle.run.id,
        lowerUpdatedAtExclusive: lifecycle.run.lowerUpdatedAtExclusive,
        upperUpdatedAtInclusive: lifecycle.run.upperUpdatedAtInclusive,
        processedRows: lifecycle.run.processedRows,
      };
      emit(output.stdout, {
        ...repeatedResult,
        alreadyCompleted: true,
      });
      return repeatedResult;
    }
    activeRun = lifecycle.run;
    emit(output.stdout, {
      event: lifecycle.resumed ? 'apply.resumed' : 'apply.started',
      repairKey: CLAUDE_COST_REPAIR_KEY,
      runId: activeRun.id,
      status: lifecycle.resumedFromStatus ?? 'RUNNING',
      lowerUpdatedAtExclusive: activeRun.lowerUpdatedAtExclusive,
      upperUpdatedAtInclusive: activeRun.upperUpdatedAtInclusive,
      processedRows: activeRun.processedRows,
    });

    let batchNumber = 0;
    if (lifecycle.initialCorrections.length > 0) {
      batchNumber += 1;
      emit(output.stdout, {
        event: 'batch.completed',
        repairKey: CLAUDE_COST_REPAIR_KEY,
        runId: activeRun.id,
        batchNumber,
        rows: lifecycle.initialCorrections.length,
        lastTranscriptTurnId:
          lifecycle.initialCorrections[lifecycle.initialCorrections.length - 1]
            ?.candidate.id ?? null,
      });
    }
    while (true) {
      const corrections = await applyCorrectionBatch(
        client,
        activeRun,
        options.batchSize,
      );
      if (corrections.length === 0) {
        break;
      }
      batchNumber += 1;
      emit(output.stdout, {
        event: 'batch.completed',
        repairKey: CLAUDE_COST_REPAIR_KEY,
        runId: activeRun.id,
        batchNumber,
        rows: corrections.length,
        lastTranscriptTurnId:
          corrections[corrections.length - 1]?.candidate.id ?? null,
      });
    }

    const finalSafety = await inspectSafety(client, runAsWindow(activeRun));
    throwOnBlockingSafetyIssues(finalSafety);
    const remaining = await client.query<CountRow>(TARGET_COUNT_SQL, [
      activeRun.lowerUpdatedAtExclusive,
      activeRun.upperUpdatedAtInclusive,
    ]);
    if (remaining.rows[0]?.count !== '0') {
      throw new Error(
        `Run ${activeRun.id} still has ${remaining.rows[0]?.count ?? 'unknown'} ` +
          'unaudited target rows after batching',
      );
    }

    const completed = await completeRun(client, activeRun.id);
    const result: ClaudeCostBackfillApplyResult = {
      event: 'apply.completed',
      repairKey: CLAUDE_COST_REPAIR_KEY,
      runId: completed.id,
      lowerUpdatedAtExclusive: completed.lowerUpdatedAtExclusive,
      upperUpdatedAtInclusive: completed.upperUpdatedAtInclusive,
      processedRows: completed.processedRows,
    };
    emit(output.stdout, result);
    return result;
  } catch (error) {
    if (activeRun !== null) {
      await markRunFailed(client, activeRun.id, error).catch(
        (markFailedError) => {
          emit(output.stderr, {
            event: 'error',
            repairKey: CLAUDE_COST_REPAIR_KEY,
            message:
              `Failed to mark run ${activeRun?.id ?? '?'} FAILED: ` +
              sanitizeError(markFailedError),
          });
        },
      );
    }
    throw error;
  } finally {
    await client
      .query(`SELECT pg_advisory_unlock(hashtext($1)::bigint)`, [
        CLAUDE_COST_REPAIR_KEY,
      ])
      .catch(() => undefined);
  }
}

export async function executeClaudeCostBackfill(
  client: ClaudeCostBackfillSqlClient,
  options: ClaudeCostBackfillOptions,
  output: ClaudeCostBackfillOutput = {
    stdout: process.stdout,
    stderr: process.stderr,
  },
): Promise<ClaudeCostBackfillPreview | ClaudeCostBackfillApplyResult> {
  await client.query(`SET TIME ZONE 'UTC'`);
  if (options.mode === 'dry-run') {
    return executeDryRun(client, options, output);
  }
  return executeApply(client, options, output);
}

export async function runClaudeCostBackfill(
  options: ClaudeCostBackfillOptions,
  runtime: ClaudeCostBackfillRuntime = {},
): Promise<ClaudeCostBackfillPreview | ClaudeCostBackfillApplyResult> {
  const output = runtime.output ?? {
    stdout: process.stdout,
    stderr: process.stderr,
  };
  if (runtime.client !== undefined) {
    try {
      await runtime.connect?.();
      return await executeClaudeCostBackfill(runtime.client, options, output);
    } finally {
      await runtime.close?.();
    }
  }

  const databaseUrl =
    runtime.databaseUrl ?? resolveClaudeCostBackfillDatabaseUrl();
  const { Client } = await import('pg');
  const pgClient = new Client({ connectionString: databaseUrl });
  const client: ClaudeCostBackfillSqlClient = {
    query: async <Row extends QueryResultRow = QueryResultRow>(
      text: string,
      values: unknown[] = [],
    ): Promise<ClaudeCostBackfillSqlResult<Row>> => {
      const result = await pgClient.query<Row>(text, values);
      return { rows: result.rows, rowCount: result.rowCount };
    },
  };
  try {
    await pgClient.connect();
    return await executeClaudeCostBackfill(client, options, output);
  } finally {
    await pgClient.end();
  }
}
