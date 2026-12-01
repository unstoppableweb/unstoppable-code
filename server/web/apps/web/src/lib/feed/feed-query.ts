// ---------------------------------------------------------------------------
// Feed keyset query layer (CAN-373).
//
// One UNION ALL `$queryRaw` normalizes every feed branch to
// (occurred_at, item_type, source_id, worktree_id, client_chat_id) and applies
// a single keyset predicate so paging is duplicate-free and skip-free. Each
// branch is owner-scoped and bounded by `occurred_at <= asOf`, so rows synced
// after the snapshot instant never shift the window.
//
// Ordering is deterministic: occurred_at DESC, item_type ASC, source_id DESC.
// The item_type tiebreaker distinguishes two items derived from the same source
// row at the same instant (e.g. one PR producing both pr_opened and pr_merged).
// ---------------------------------------------------------------------------

import { Prisma } from '../../../generated/client';
import { prisma } from '@/lib/prisma';
import type { FeedItemType } from '@canopy/protocol';
import {
  PRIMARY_WORK_EVENT_TYPES,
  type TelemetryRollupScope,
} from '@/lib/telemetry/telemetry-rollup';
import { ownerPredicate } from './feed-sql';
import type { FeedFilters, FeedKeyRow } from './feed-types';

// ===========================================================================
// Filter predicates (member + free-text search).
//
// These compose onto each branch's WHERE clause. They are only applied on the
// listing path; `resolveAnchorKey` builds the branch subqueries with no filters
// so permalink resolution is never narrowed.
// ===========================================================================

/**
 * Restrict a branch to a single actor, mirroring the actor the feed displays
 * (`ownerUserId ?? createdByUserId`). `alias` is a hard-coded SQL identifier at
 * every call site.
 */
function actorPredicate(alias: string, internalUserId: number): Prisma.Sql {
  return Prisma.sql`AND COALESCE(${Prisma.raw(`${alias}.owner_user_id`)}, ${Prisma.raw(`${alias}.created_by_user_id`)}) = ${internalUserId}`;
}

/**
 * Escape LIKE/ILIKE wildcards in user-supplied text so a query containing `%`
 * or `_` matches those characters literally. Postgres' default LIKE escape
 * character is backslash, so no explicit `ESCAPE` clause is required.
 */
function likePattern(q: string): string {
  const escaped = q.replace(/[\\%_]/g, (ch) => `\\${ch}`);
  return `%${escaped}%`;
}

/**
 * Match `q` (case-insensitive) against any of a branch's text columns. `columns`
 * are hard-coded SQL identifiers at every call site.
 */
function textPredicate(columns: readonly string[], q: string): Prisma.Sql {
  const pattern = likePattern(q);
  const clauses = columns.map(
    (column) => Prisma.sql`${Prisma.raw(column)} ILIKE ${pattern}`,
  );
  return Prisma.sql`AND (${Prisma.join(clauses, ' OR ')})`;
}

/**
 * Restrict a branch to rows whose id column is in `ids`. `column` is a
 * hard-coded SQL identifier at every call site; the ids are bound parameters.
 * An empty list yields `AND false` so a deliberately-empty selection matches no
 * rows rather than silently widening to the whole scope.
 */
function inPredicate(column: string, ids: readonly number[]): Prisma.Sql {
  if (ids.length === 0) {
    return Prisma.sql`AND false`;
  }
  return Prisma.sql`AND ${Prisma.raw(column)} IN (${Prisma.join([...ids])})`;
}

/**
 * The id columns a branch can be scoped to by `feed-publish.ts`. `worktree` is
 * the branch's worktree-id column (absent on the shared-plan branches);
 * `sharedPlan` is the `shared_plans.id` column (only on the shared-plan
 * branches).
 */
interface BranchScopeColumns {
  worktree?: string;
  sharedPlan?: string;
  sharedRun?: string;
}

/**
 * Build the trailing filter fragment (member + text + publish scoping) appended
 * to a branch's WHERE clause. Returns `Prisma.empty` when no filters apply, so
 * unfiltered branches and permalink resolution keep their original SQL.
 */
function branchFilters(
  alias: string,
  textColumns: readonly string[],
  filters: FeedFilters,
  scopeColumns: BranchScopeColumns = {},
): Prisma.Sql {
  const parts: Prisma.Sql[] = [];
  if (filters.actorInternalId !== undefined) {
    parts.push(actorPredicate(alias, filters.actorInternalId));
  }
  if (filters.q && filters.q.length > 0 && textColumns.length > 0) {
    parts.push(textPredicate(textColumns, filters.q));
  }
  if (
    filters.worktreeIds !== undefined &&
    scopeColumns.worktree !== undefined
  ) {
    parts.push(inPredicate(scopeColumns.worktree, filters.worktreeIds));
  }
  if (
    filters.sharedPlanSourceIds !== undefined &&
    scopeColumns.sharedPlan !== undefined
  ) {
    parts.push(
      inPredicate(scopeColumns.sharedPlan, filters.sharedPlanSourceIds),
    );
  }
  if (
    filters.sharedRunSourceIds !== undefined &&
    scopeColumns.sharedRun !== undefined
  ) {
    parts.push(inPredicate(scopeColumns.sharedRun, filters.sharedRunSourceIds));
  }
  return parts.length > 0 ? Prisma.join(parts, ' ') : Prisma.empty;
}

// ===========================================================================
// Per-branch normalized key subqueries.
//
// Every branch SELECTs the same five columns. `item_type` is a literal string
// so the union rows are self-describing. `occurred_at <= asOf` bounds each
// branch to the frozen snapshot.
// ===========================================================================

/**
 * Rank duplicate PR rows per creator across the complete owner/event cohort so
 * filters cannot promote a later duplicate to canonical. Only the canonical
 * row reaches branch filtering, the outer feed UNION, and its pagination LIMIT.
 * The earliest-created row is the canonical desktop-observed row; later
 * reconciler copies point at non-canonical worktrees and lose provenance.
 * Lowest id breaks createdAt ties and exactly matches the defense-in-depth
 * hydration helper.
 */
function rankedPullRequestRows(
  scope: TelemetryRollupScope,
  eventPredicate: Prisma.Sql,
): Prisma.Sql {
  return Prisma.sql`(
    SELECT
      p.*,
      ROW_NUMBER() OVER (
        PARTITION BY
          p.created_by_user_id,
          COALESCE(
            p.pr_url,
            CASE
              WHEN p.repo_id IS NOT NULL AND p.pr_number IS NOT NULL
                THEN p.repo_id || '#' || p.pr_number::text
            END,
            'row:' || p.id::text
          )
        ORDER BY p.created_at ASC, p.id ASC
      ) AS canonical_rank
    FROM worktree_pull_requests p
    WHERE ${ownerPredicate(scope, 'p')}
      AND ${eventPredicate}
  ) p`;
}

function prOpenedKeys(
  scope: TelemetryRollupScope,
  asOf: Date,
  filters: FeedFilters = {},
): Prisma.Sql {
  const rows = rankedPullRequestRows(
    scope,
    Prisma.sql`COALESCE(p.opened_at, p.created_at) <= ${asOf}`,
  );
  return Prisma.sql`
    SELECT
      COALESCE(p.opened_at, p.created_at) AS occurred_at,
      'pr_opened'::text AS item_type,
      p.id AS source_id,
      p.worktree_id AS worktree_id,
      NULL::text AS client_chat_id
    FROM ${rows}
    WHERE p.canonical_rank = 1
      ${branchFilters('p', ['p.title', 'p.repo_name'], filters, { worktree: 'p.worktree_id' })}`;
}

function prMergedKeys(
  scope: TelemetryRollupScope,
  asOf: Date,
  filters: FeedFilters = {},
): Prisma.Sql {
  const rows = rankedPullRequestRows(
    scope,
    Prisma.sql`p.state = 'MERGED'
      AND p.merged_at IS NOT NULL
      AND p.merged_at <= ${asOf}`,
  );
  return Prisma.sql`
    SELECT
      p.merged_at AS occurred_at,
      'pr_merged'::text AS item_type,
      p.id AS source_id,
      p.worktree_id AS worktree_id,
      NULL::text AS client_chat_id
    FROM ${rows}
    WHERE p.canonical_rank = 1
      ${branchFilters('p', ['p.title', 'p.repo_name'], filters, { worktree: 'p.worktree_id' })}`;
}

function planApprovedKeys(
  scope: TelemetryRollupScope,
  asOf: Date,
  filters: FeedFilters = {},
): Prisma.Sql {
  return Prisma.sql`
    SELECT
      pl.implementation_started_at AS occurred_at,
      'plan_approved'::text AS item_type,
      pl.id AS source_id,
      pl.worktree_id AS worktree_id,
      NULL::text AS client_chat_id
    FROM plans pl
    WHERE ${ownerPredicate(scope, 'pl')}
      AND pl.implementation_started_at IS NOT NULL
      AND pl.implementation_started_at <= ${asOf}
      ${branchFilters('pl', ['pl.title'], filters, { worktree: 'pl.worktree_id' })}`;
}

function planSharedKeys(
  scope: TelemetryRollupScope,
  asOf: Date,
  filters: FeedFilters = {},
): Prisma.Sql {
  // CAN-393: a SharedPlan visible at this team/org scope. `ownerPredicate`
  // already pins owner_type to the scope, so private plans never surface.
  return Prisma.sql`
    SELECT
      sp.created_at AS occurred_at,
      'plan_shared'::text AS item_type,
      sp.id AS source_id,
      NULL::int AS worktree_id,
      NULL::text AS client_chat_id
    FROM shared_plans sp
    WHERE ${ownerPredicate(scope, 'sp')}
      AND sp.created_at <= ${asOf}
      ${branchFilters('sp', ['sp.title'], filters, { sharedPlan: 'sp.id' })}`;
}

function planUpdatedKeys(
  scope: TelemetryRollupScope,
  asOf: Date,
  filters: FeedFilters = {},
): Prisma.Sql {
  // CAN-393: a SharedPlan re-synced after first share. Suppressed on the
  // initial share (updated_at == created_at) so a fresh plan only emits
  // plan_shared.
  return Prisma.sql`
    SELECT
      sp.updated_at AS occurred_at,
      'plan_updated'::text AS item_type,
      sp.id AS source_id,
      NULL::int AS worktree_id,
      NULL::text AS client_chat_id
    FROM shared_plans sp
    WHERE ${ownerPredicate(scope, 'sp')}
      AND sp.updated_at > sp.created_at
      AND sp.updated_at <= ${asOf}
      ${branchFilters('sp', ['sp.title'], filters, { sharedPlan: 'sp.id' })}`;
}

function runSharedKeys(
  scope: TelemetryRollupScope,
  asOf: Date,
  filters: FeedFilters = {},
): Prisma.Sql {
  // CAN-395: a SharedRun visible at this org scope. `ownerPredicate` already
  // pins owner_type to the scope, so private runs never surface.
  return Prisma.sql`
    SELECT
      sr.created_at AS occurred_at,
      'run_shared'::text AS item_type,
      sr.id AS source_id,
      sr.worktree_id AS worktree_id,
      NULL::text AS client_chat_id
    FROM shared_runs sr
    WHERE ${ownerPredicate(scope, 'sr')}
      AND sr.created_at <= ${asOf}
      ${branchFilters('sr', ['sr.title'], filters, { sharedRun: 'sr.id' })}`;
}

function worktreeStartedKeys(
  scope: TelemetryRollupScope,
  asOf: Date,
  filters: FeedFilters = {},
): Prisma.Sql {
  return Prisma.sql`
    SELECT
      COALESCE(w.client_created_at, w.created_at) AS occurred_at,
      'worktree_started'::text AS item_type,
      w.id AS source_id,
      w.id AS worktree_id,
      NULL::text AS client_chat_id
    FROM worktrees w
    WHERE ${ownerPredicate(scope, 'w')}
      AND COALESCE(w.client_created_at, w.created_at) <= ${asOf}
      ${branchFilters('w', ['w.branch_name', 'w.summary'], filters, { worktree: 'w.id' })}`;
}

function worktreeUpdatedKeys(
  scope: TelemetryRollupScope,
  asOf: Date,
  filters: FeedFilters = {},
): Prisma.Sql {
  return Prisma.sql`
    SELECT
      w.summary_updated_at AS occurred_at,
      'worktree_updated'::text AS item_type,
      w.id AS source_id,
      w.id AS worktree_id,
      NULL::text AS client_chat_id
    FROM worktrees w
    WHERE ${ownerPredicate(scope, 'w')}
      AND w.summary_updated_at IS NOT NULL
      AND w.summary IS NOT NULL
      AND w.summary_updated_at <= ${asOf}
      ${branchFilters('w', ['w.branch_name', 'w.summary'], filters, { worktree: 'w.id' })}`;
}

function agentSessionKeys(
  scope: TelemetryRollupScope,
  asOf: Date,
  filters: FeedFilters = {},
): Prisma.Sql {
  // One row per (worktree_id, client_chat_id) group, keyed by the latest turn
  // completion at-or-before asOf. source_id is the smallest turn id in the
  // group so the key is stable as new turns arrive.
  //
  // agent_session carries no title, so only the member filter applies here (text
  // columns are empty); `allBranches` drops this branch entirely while a
  // non-empty `q` is active.
  return Prisma.sql`
    SELECT
      MAX(t.completed_at) AS occurred_at,
      'agent_session'::text AS item_type,
      MIN(t.id) AS source_id,
      t.worktree_id AS worktree_id,
      t.client_chat_id AS client_chat_id
    FROM transcript_turns t
    WHERE ${ownerPredicate(scope, 't')}
      AND t.client_chat_id IS NOT NULL
      AND t.completed_at IS NOT NULL
      AND t.completed_at <= ${asOf}
      ${branchFilters('t', [], filters, { worktree: 't.worktree_id' })}
    GROUP BY t.worktree_id, t.client_chat_id
    HAVING MAX(t.completed_at) IS NOT NULL`;
}

function pipelineRunKeys(
  scope: TelemetryRollupScope,
  asOf: Date,
  filters: FeedFilters = {},
): Prisma.Sql {
  return Prisma.sql`
    SELECT
      r.completed_at AS occurred_at,
      'pipeline_run'::text AS item_type,
      r.id AS source_id,
      r.worktree_id AS worktree_id,
      NULL::text AS client_chat_id
    FROM pipeline_runs r
    WHERE ${ownerPredicate(scope, 'r')}
      AND r.completed_at IS NOT NULL
      -- Belt-and-suspenders: a transient race where completed_at is set before
      -- status transitions off RUNNING must not surface a "running" card.
      AND r.status <> 'RUNNING'
      AND r.completed_at <= ${asOf}
      ${branchFilters('r', ['r.pipeline_name'], filters, { worktree: 'r.worktree_id' })}`;
}

function runFailedKeys(
  scope: TelemetryRollupScope,
  asOf: Date,
  filters: FeedFilters = {},
): Prisma.Sql {
  // A run_failed item is the terminal turn of a session that ended in a genuine
  // FAILURE. "Terminal" means no later completed turn exists in the same
  // (worktree_id, client_chat_id) group at-or-before asOf, so a session that
  // failed then recovered does not surface a failure card.
  //
  // CANCELLED and INTERRUPTED are intentionally excluded: they represent user
  // actions (Stop) or benign lifecycle events (app quit, a turn superseded by a
  // new message, provider/model switch), not run failures, and should not raise
  // a danger "run fail" tile.
  return Prisma.sql`
    SELECT
      t.completed_at AS occurred_at,
      'run_failed'::text AS item_type,
      t.id AS source_id,
      t.worktree_id AS worktree_id,
      t.client_chat_id AS client_chat_id
    FROM transcript_turns t
    WHERE ${ownerPredicate(scope, 't')}
      AND t.client_chat_id IS NOT NULL
      AND t.client_pipeline_execution_id IS NULL
      AND t.event_type::text IN (${Prisma.join([...PRIMARY_WORK_EVENT_TYPES])})
      AND t.status = 'FAILURE'
      AND t.completed_at IS NOT NULL
      AND t.completed_at <= ${asOf}
      AND NOT EXISTS (
        SELECT 1
        FROM transcript_turns later
        WHERE later.worktree_id = t.worktree_id
          AND later.client_chat_id IS NOT DISTINCT FROM t.client_chat_id
          AND later.client_pipeline_execution_id IS NULL
          AND later.event_type::text IN (${Prisma.join([...PRIMARY_WORK_EVENT_TYPES])})
          AND later.completed_at IS NOT NULL
          AND later.completed_at <= ${asOf}
          AND (
            later.completed_at > t.completed_at
            OR (later.completed_at = t.completed_at AND later.id > t.id)
          )
      )
      ${branchFilters('t', ['t.label'], filters, { worktree: 't.worktree_id' })}`;
}

/**
 * A zero-row branch with the normalized key columns. Used when every branch has
 * been filtered out (e.g. a non-empty text query that only selects
 * agent_session) so the outer `FROM ( ... ) AS k` stays valid SQL.
 */
function emptyBranch(): Prisma.Sql {
  return Prisma.sql`
    SELECT
      NULL::timestamp AS occurred_at,
      'pr_opened'::text AS item_type,
      NULL::int AS source_id,
      NULL::int AS worktree_id,
      NULL::text AS client_chat_id
    WHERE false`;
}

interface BranchDef {
  type: FeedItemType;
  /** True when the branch has at least one text column to ILIKE-match. */
  textSearchable: boolean;
  /**
   * Whether the branch carries a worktree id, a shared-plan id, or a shared-run
   * id. Drives the publish-scoping drop logic: a `worktreeIds` filter keeps only
   * `worktree` branches; a `sharedPlanSourceIds` filter keeps only `sharedPlan`
   * branches; a `sharedRunSourceIds` filter keeps only `sharedRun` branches.
   */
  scopeKind: 'worktree' | 'sharedPlan' | 'sharedRun';
  build: () => Prisma.Sql;
}

function allBranches(
  scope: TelemetryRollupScope,
  asOf: Date,
  filters: FeedFilters = {},
): Prisma.Sql {
  const hasQuery = filters.q !== undefined && filters.q.length > 0;
  const types = filters.types;
  const hasWorktreeFilter = filters.worktreeIds !== undefined;
  const hasSharedPlanFilter = filters.sharedPlanSourceIds !== undefined;
  const hasSharedRunFilter = filters.sharedRunSourceIds !== undefined;
  const defs: BranchDef[] = [
    {
      type: 'pr_opened',
      textSearchable: true,
      scopeKind: 'worktree',
      build: () => prOpenedKeys(scope, asOf, filters),
    },
    {
      type: 'pr_merged',
      textSearchable: true,
      scopeKind: 'worktree',
      build: () => prMergedKeys(scope, asOf, filters),
    },
    {
      type: 'plan_approved',
      textSearchable: true,
      scopeKind: 'worktree',
      build: () => planApprovedKeys(scope, asOf, filters),
    },
    {
      type: 'plan_shared',
      textSearchable: true,
      scopeKind: 'sharedPlan',
      build: () => planSharedKeys(scope, asOf, filters),
    },
    {
      type: 'plan_updated',
      textSearchable: true,
      scopeKind: 'sharedPlan',
      build: () => planUpdatedKeys(scope, asOf, filters),
    },
    {
      type: 'run_shared',
      textSearchable: true,
      scopeKind: 'sharedRun',
      build: () => runSharedKeys(scope, asOf, filters),
    },
    {
      type: 'worktree_started',
      textSearchable: true,
      scopeKind: 'worktree',
      build: () => worktreeStartedKeys(scope, asOf, filters),
    },
    {
      type: 'worktree_updated',
      textSearchable: true,
      scopeKind: 'worktree',
      build: () => worktreeUpdatedKeys(scope, asOf, filters),
    },
    {
      type: 'agent_session',
      textSearchable: false,
      scopeKind: 'worktree',
      build: () => agentSessionKeys(scope, asOf, filters),
    },
    {
      type: 'pipeline_run',
      textSearchable: true,
      scopeKind: 'worktree',
      build: () => pipelineRunKeys(scope, asOf, filters),
    },
    {
      type: 'run_failed',
      textSearchable: true,
      scopeKind: 'worktree',
      build: () => runFailedKeys(scope, asOf, filters),
    },
  ];

  const selected = defs.filter((def) => {
    // Type filter: keep only selected types when a non-empty set is supplied.
    if (types !== undefined && types.size > 0 && !types.has(def.type)) {
      return false;
    }
    // Text filter: a branch with no text column can never match a free-text
    // query, so drop it while one is active.
    if (hasQuery && !def.textSearchable) {
      return false;
    }
    // Publish-scope filters: a worktree-id filter only makes sense for branches
    // that carry a worktree, and a shared-plan-id filter only for the
    // shared-plan branches. Dropping the others avoids them widening back to the
    // whole scope (they have no column to constrain).
    if (hasWorktreeFilter && def.scopeKind !== 'worktree') {
      return false;
    }
    if (hasSharedPlanFilter && def.scopeKind !== 'sharedPlan') {
      return false;
    }
    if (hasSharedRunFilter && def.scopeKind !== 'sharedRun') {
      return false;
    }
    return true;
  });

  if (selected.length === 0) {
    return emptyBranch();
  }

  return Prisma.join(
    selected.map((def) => def.build()),
    ' UNION ALL ',
  );
}

// ===========================================================================
// Raw row -> typed FeedKeyRow.
// ===========================================================================

interface RawKeyRow {
  occurred_at: Date;
  item_type: string;
  source_id: number | bigint;
  worktree_id: number | bigint | null;
  client_chat_id: string | null;
}

const ITEM_TYPE_SET: ReadonlySet<string> = new Set([
  'pr_opened',
  'pr_merged',
  'plan_approved',
  'plan_shared',
  'plan_updated',
  'run_shared',
  'worktree_started',
  'worktree_updated',
  'agent_session',
  'pipeline_run',
  'run_failed',
]);

function toItemType(value: string): FeedItemType {
  if (
    value === 'pr_opened' ||
    value === 'pr_merged' ||
    value === 'plan_approved' ||
    value === 'plan_shared' ||
    value === 'plan_updated' ||
    value === 'run_shared' ||
    value === 'worktree_started' ||
    value === 'worktree_updated' ||
    value === 'agent_session' ||
    value === 'pipeline_run' ||
    value === 'run_failed'
  ) {
    return value;
  }
  throw new Error(`Unexpected feed item_type from key query: ${value}`);
}

function toFeedKeyRow(raw: RawKeyRow): FeedKeyRow {
  if (!ITEM_TYPE_SET.has(raw.item_type)) {
    throw new Error(
      `Unexpected feed item_type from key query: ${raw.item_type}`,
    );
  }
  return {
    occurred_at: raw.occurred_at,
    item_type: toItemType(raw.item_type),
    source_id: Number(raw.source_id),
    worktree_id: raw.worktree_id === null ? null : Number(raw.worktree_id),
    client_chat_id: raw.client_chat_id,
  };
}

// ===========================================================================
// Keyset page: items strictly older than the cursor (or first page).
// ===========================================================================

interface KeyCursor {
  occurredAt: Date;
  itemType: FeedItemType;
  sourceId: number;
}

// ===========================================================================
// Keyset predicates.
//
// The listing order is (occurred_at DESC, item_type ASC, source_id DESC) — a
// MIXED set of directions. A plain row-value comparison `(a, b, c) < (...)`
// applies ascending semantics to every column, so it disagrees with the
// item_type direction and skips/duplicates rows that share an occurred_at with
// the cursor but differ in item_type. These helpers spell out the comparison
// per column so each direction matches the ORDER BY exactly.
// ===========================================================================

/**
 * Rows that sort strictly AFTER `cursor` in the listing order — i.e. "older"
 * (used for the next page and the permalink older window).
 */
function keysetOlder(cursor: KeyCursor): Prisma.Sql {
  return Prisma.sql`(
    k.occurred_at < ${cursor.occurredAt}
    OR (k.occurred_at = ${cursor.occurredAt} AND k.item_type > ${cursor.itemType})
    OR (k.occurred_at = ${cursor.occurredAt} AND k.item_type = ${cursor.itemType} AND k.source_id < ${cursor.sourceId})
  )`;
}

/**
 * Rows that sort strictly BEFORE `anchor` in the listing order — i.e. "newer"
 * (used for the permalink newer window).
 */
function keysetNewer(anchor: KeyCursor): Prisma.Sql {
  return Prisma.sql`(
    k.occurred_at > ${anchor.occurredAt}
    OR (k.occurred_at = ${anchor.occurredAt} AND k.item_type < ${anchor.itemType})
    OR (k.occurred_at = ${anchor.occurredAt} AND k.item_type = ${anchor.itemType} AND k.source_id > ${anchor.sourceId})
  )`;
}

/**
 * Fetch up to `limit + 1` keys newest-first. When `cursor` is provided, only
 * keys strictly after it in the (occurred_at DESC, item_type ASC, source_id
 * DESC) ordering are returned. The caller uses the extra row to detect more
 * pages.
 */
export async function queryFeedKeyPage(
  scope: TelemetryRollupScope,
  asOf: Date,
  cursor: KeyCursor | null,
  limit: number,
  filters: FeedFilters = {},
): Promise<FeedKeyRow[]> {
  const branches = allBranches(scope, asOf, filters);
  const keysetPredicate = cursor
    ? Prisma.sql`WHERE ${keysetOlder(cursor)}`
    : Prisma.empty;
  const rows = await prisma.$queryRaw<RawKeyRow[]>`
    SELECT k.occurred_at, k.item_type, k.source_id, k.worktree_id, k.client_chat_id
    FROM ( ${branches} ) AS k
    ${keysetPredicate}
    ORDER BY k.occurred_at DESC, k.item_type ASC, k.source_id DESC
    LIMIT ${limit + 1}`;
  return rows.map(toFeedKeyRow);
}

/**
 * Whether a cursor's exact key is still present in this authorized feed
 * snapshot. Unlike normal web cursor parsing, strict callers must fail closed
 * if the key belongs to a different scope, filter set, or snapshot.
 */
export async function queryFeedKeyExists(
  scope: TelemetryRollupScope,
  asOf: Date,
  cursor: {
    occurredAt: Date;
    itemType: FeedItemType;
    sourceId: number;
  },
  filters: FeedFilters = {},
): Promise<boolean> {
  const branches = allBranches(scope, asOf, filters);
  const rows = await prisma.$queryRaw<Array<{ found: boolean }>>`
    SELECT EXISTS (
      SELECT 1
      FROM ( ${branches} ) AS k
      WHERE k.occurred_at = ${cursor.occurredAt}
        AND k.item_type = ${cursor.itemType}
        AND k.source_id = ${cursor.sourceId}
    ) AS found`;
  return rows[0]?.found === true;
}

// ===========================================================================
// Permalink window: items strictly newer / older than an anchor key.
// ===========================================================================

export async function queryFeedWindow(
  scope: TelemetryRollupScope,
  asOf: Date,
  anchor: KeyCursor,
  before: number,
  after: number,
): Promise<{ newer: FeedKeyRow[]; older: FeedKeyRow[] }> {
  const branches = allBranches(scope, asOf);
  // Newer = strictly greater in the same ordering, fetched ascending then
  // reversed so the result stays newest-first.
  const newerRows = await prisma.$queryRaw<RawKeyRow[]>`
    SELECT k.occurred_at, k.item_type, k.source_id, k.worktree_id, k.client_chat_id
    FROM ( ${branches} ) AS k
    WHERE ${keysetNewer(anchor)}
    ORDER BY k.occurred_at ASC, k.item_type DESC, k.source_id ASC
    LIMIT ${before}`;
  const olderRows = await prisma.$queryRaw<RawKeyRow[]>`
    SELECT k.occurred_at, k.item_type, k.source_id, k.worktree_id, k.client_chat_id
    FROM ( ${branches} ) AS k
    WHERE ${keysetOlder(anchor)}
    ORDER BY k.occurred_at DESC, k.item_type ASC, k.source_id DESC
    LIMIT ${after}`;
  return {
    newer: newerRows.map(toFeedKeyRow).reverse(),
    older: olderRows.map(toFeedKeyRow),
  };
}

// ===========================================================================
// Anchor resolution (owner-checked authz). Returns null when the requested
// item is not in scope (authz failure indistinguishable from not-found).
// ===========================================================================

interface AnchorResolution {
  key: KeyCursor;
  row: FeedKeyRow;
}

async function fetchSingleKey(
  scope: TelemetryRollupScope,
  asOf: Date,
  branch: Prisma.Sql,
): Promise<AnchorResolution | null> {
  const rows = await prisma.$queryRaw<RawKeyRow[]>`
    SELECT k.occurred_at, k.item_type, k.source_id, k.worktree_id, k.client_chat_id
    FROM ( ${branch} ) AS k
    LIMIT 1`;
  if (rows.length === 0) {
    return null;
  }
  const row = toFeedKeyRow(rows[0]);
  return {
    key: {
      occurredAt: row.occurred_at,
      itemType: row.item_type,
      sourceId: row.source_id,
    },
    row,
  };
}

/**
 * Resolve a feed item's stable id back to its keyset position, owner-scoped so
 * cross-scope ids cannot be probed. `anchorId` carries the parts already parsed
 * from the stable id by the caller. Returns null when the anchor is not visible
 * in `scope`.
 */
export async function resolveAnchorKey(
  scope: TelemetryRollupScope,
  itemType: FeedItemType,
  anchorId: {
    externalId?: string;
    worktreeExternalId?: string;
    clientChatId?: string;
  },
): Promise<AnchorResolution | null> {
  // Deliberate: permalink resolution uses live "now" rather than a frozen
  // paging snapshot. A permalink is an entry point, not a continuation of an
  // existing page, so it should reflect current data; the surrounding window
  // (feed-service.ts) then freezes its own asOf for a consistent response.
  const now = new Date();
  switch (itemType) {
    case 'pr_opened': {
      if (!anchorId.externalId) return null;
      return fetchSingleKey(
        scope,
        now,
        Prisma.sql`${prOpenedKeys(scope, now)} AND p.external_id = ${anchorId.externalId}::uuid`,
      );
    }
    case 'pr_merged': {
      if (!anchorId.externalId) return null;
      return fetchSingleKey(
        scope,
        now,
        Prisma.sql`${prMergedKeys(scope, now)} AND p.external_id = ${anchorId.externalId}::uuid`,
      );
    }
    case 'plan_approved': {
      if (!anchorId.externalId) return null;
      return fetchSingleKey(
        scope,
        now,
        Prisma.sql`${planApprovedKeys(scope, now)} AND pl.external_id = ${anchorId.externalId}::uuid`,
      );
    }
    case 'plan_shared': {
      if (!anchorId.externalId) return null;
      return fetchSingleKey(
        scope,
        now,
        Prisma.sql`${planSharedKeys(scope, now)} AND sp.external_id = ${anchorId.externalId}::uuid`,
      );
    }
    case 'plan_updated': {
      if (!anchorId.externalId) return null;
      return fetchSingleKey(
        scope,
        now,
        Prisma.sql`${planUpdatedKeys(scope, now)} AND sp.external_id = ${anchorId.externalId}::uuid`,
      );
    }
    case 'run_shared': {
      if (!anchorId.externalId) return null;
      return fetchSingleKey(
        scope,
        now,
        Prisma.sql`${runSharedKeys(scope, now)} AND sr.external_id = ${anchorId.externalId}::uuid`,
      );
    }
    case 'worktree_started': {
      if (!anchorId.externalId) return null;
      return fetchSingleKey(
        scope,
        now,
        Prisma.sql`${worktreeStartedKeys(scope, now)} AND w.external_id = ${anchorId.externalId}::uuid`,
      );
    }
    case 'worktree_updated': {
      if (!anchorId.externalId) return null;
      return fetchSingleKey(
        scope,
        now,
        Prisma.sql`${worktreeUpdatedKeys(scope, now)} AND w.external_id = ${anchorId.externalId}::uuid`,
      );
    }
    case 'pipeline_run': {
      if (!anchorId.externalId) return null;
      return fetchSingleKey(
        scope,
        now,
        Prisma.sql`${pipelineRunKeys(scope, now)} AND r.external_id = ${anchorId.externalId}::uuid`,
      );
    }
    case 'agent_session': {
      if (
        anchorId.worktreeExternalId === undefined ||
        anchorId.clientChatId === undefined
      ) {
        return null;
      }
      const branch = agentSessionKeys(scope, now);
      // Resolve the external worktree UUID to its internal id via a subquery.
      // `k` only contains owner-scoped session groups, so an out-of-scope
      // worktree id simply matches no rows (no cross-scope probing).
      const rows = await prisma.$queryRaw<RawKeyRow[]>`
        SELECT k.occurred_at, k.item_type, k.source_id, k.worktree_id, k.client_chat_id
        FROM ( ${branch} ) AS k
        WHERE k.worktree_id = (
            SELECT id FROM worktrees WHERE external_id = ${anchorId.worktreeExternalId}::uuid
          )
          AND k.client_chat_id = ${anchorId.clientChatId}
        LIMIT 1`;
      if (rows.length === 0) {
        return null;
      }
      const row = toFeedKeyRow(rows[0]);
      return {
        key: {
          occurredAt: row.occurred_at,
          itemType: row.item_type,
          sourceId: row.source_id,
        },
        row,
      };
    }
    case 'run_failed': {
      if (!anchorId.externalId) return null;
      return fetchSingleKey(
        scope,
        now,
        Prisma.sql`${runFailedKeys(scope, now)} AND t.external_id = ${anchorId.externalId}::uuid`,
      );
    }
  }
}
