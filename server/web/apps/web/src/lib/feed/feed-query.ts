import { Prisma } from '../../../generated/client';
import { prisma } from '@/lib/prisma';
import type { FeedItemType } from '@canopy/protocol';
import {
  PRIMARY_WORK_EVENT_TYPES,
  customBotWorkspaceExclusionSql,
  type TelemetryRollupScope,
} from '@/lib/telemetry/telemetry-rollup';
import { ownerPredicate } from './feed-sql';
import type { FeedFilters, FeedKeyRow } from './feed-types';

function actorPredicate(alias: string, internalUserId: number): Prisma.Sql {
  return Prisma.sql`AND COALESCE(${Prisma.raw(`${alias}.owner_user_id`)}, ${Prisma.raw(`${alias}.created_by_user_id`)}) = ${internalUserId}`;
}

function likePattern(q: string): string {
  const escaped = q.replace(/[\\%_]/g, (ch) => `\\${ch}`);
  return `%${escaped}%`;
}

function textPredicate(columns: readonly string[], q: string): Prisma.Sql {
  const pattern = likePattern(q);
  const clauses = columns.map(
    (column) => Prisma.sql`${Prisma.raw(column)} ILIKE ${pattern}`,
  );
  return Prisma.sql`AND (${Prisma.join(clauses, ' OR ')})`;
}

function inPredicate(column: string, ids: readonly number[]): Prisma.Sql {
  if (ids.length === 0) {
    return Prisma.sql`AND false`;
  }
  return Prisma.sql`AND ${Prisma.raw(column)} IN (${Prisma.join([...ids])})`;
}

interface BranchScopeColumns {
  worktree?: string;
  sharedPlan?: string;
  sharedRun?: string;
}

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
      AND ${customBotWorkspaceExclusionSql('w')}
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
  textSearchable: boolean;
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
    if (types !== undefined && types.size > 0 && !types.has(def.type)) {
      return false;
    }
    if (hasQuery && !def.textSearchable) {
      return false;
    }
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

interface KeyCursor {
  occurredAt: Date;
  itemType: FeedItemType;
  sourceId: number;
}

function keysetOlder(cursor: KeyCursor): Prisma.Sql {
  return Prisma.sql`(
    k.occurred_at < ${cursor.occurredAt}
    OR (k.occurred_at = ${cursor.occurredAt} AND k.item_type > ${cursor.itemType})
    OR (k.occurred_at = ${cursor.occurredAt} AND k.item_type = ${cursor.itemType} AND k.source_id < ${cursor.sourceId})
  )`;
}

function keysetNewer(anchor: KeyCursor): Prisma.Sql {
  return Prisma.sql`(
    k.occurred_at > ${anchor.occurredAt}
    OR (k.occurred_at = ${anchor.occurredAt} AND k.item_type < ${anchor.itemType})
    OR (k.occurred_at = ${anchor.occurredAt} AND k.item_type = ${anchor.itemType} AND k.source_id > ${anchor.sourceId})
  )`;
}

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

export async function queryFeedWindow(
  scope: TelemetryRollupScope,
  asOf: Date,
  anchor: KeyCursor,
  before: number,
  after: number,
): Promise<{ newer: FeedKeyRow[]; older: FeedKeyRow[] }> {
  const branches = allBranches(scope, asOf);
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

export async function resolveAnchorKey(
  scope: TelemetryRollupScope,
  itemType: FeedItemType,
  anchorId: {
    externalId?: string;
    worktreeExternalId?: string;
    clientChatId?: string;
  },
): Promise<AnchorResolution | null> {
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
