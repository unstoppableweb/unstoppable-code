import { Prisma } from '../../../generated/client';
import {
  organizationDataSharingOwner,
  PRESENT_TRANSCRIPT_BODY,
} from '@/lib/telemetry/recent-data-sharing';

/**
 * The one selection rule shared by the sessions list, the export estimate and
 * the export worker, so a dialog's count and a ZIP only differ by what changed
 * in between (docs/organization-transcripts.md#selection-rule).
 *
 * A **qualifying turn** is owned by the organization or one of its teams, has
 * a body (hot or archived), isn't a `helper:` turn, has completed, and has a
 * `clientChatId`. A **session** is the qualifying turns sharing
 * `(worktreeId, clientChatId)`; its canonical ID is the lowest-id turn's
 * external ID.
 */

/** Session-level filters. `from` is inclusive, `to` exclusive. */
export interface SessionSelectionFilters {
  from: Date;
  to: Date;
  /** A user external ID. */
  memberUserId?: string;
  /**
   * A workspace external ID. It stands for its project name: every member
   * keeps their own workspace row for a project, so the filter matches every
   * workspace with that name.
   */
  projectId?: string;
  model?: string;
}

/** A session's grouping key. */
export interface SessionKey {
  worktreeId: number;
  clientChatId: string;
}

/**
 * The two owner predicates, one fragment each. A query written one arm at a
 * time (`UNION` / `UNION ALL`) can use each arm's partial index; under the
 * `OR` of `ownerScopeSql` the planner can at best `BitmapOr`.
 */
function ownerArmsSql(
  orgId: number,
  alias: string,
): readonly [organization: Prisma.Sql, team: Prisma.Sql] {
  const a = Prisma.raw(alias);
  return [
    Prisma.sql`(${a}.owner_type = 'ORGANIZATION' AND ${a}.owner_organization_id = ${orgId})`,
    Prisma.sql`(${a}.owner_type = 'TEAM' AND ${a}.owner_organization_team_id IN (
      SELECT ot.id FROM organization_teams ot WHERE ot.organization_id = ${orgId}
    ))`,
  ];
}

/** Owner scope for any row with the telemetry owner columns. */
export function ownerScopeSql(orgId: number, alias: string): Prisma.Sql {
  const [organization, team] = ownerArmsSql(orgId, alias);
  return Prisma.sql`(
    ${organization}
    OR ${team}
  )`;
}

/**
 * The non-owner clauses of a qualifying turn. With one owner arm they are,
 * clause for clause, the `WHERE` of the partial indexes
 * `tt_org_qualifying_completed_idx`, `tt_team_qualifying_completed_idx`,
 * `tt_org_qualifying_session_idx` and `tt_team_qualifying_session_idx`
 * (docs/organization-transcripts.md#performance): change those indexes in
 * the same change as this rule, or the key-selection scans stop using them.
 */
function qualifyingBodySql(alias: string): Prisma.Sql {
  const a = Prisma.raw(alias);
  return Prisma.sql`(${a}.encrypted_body IS NOT NULL OR ${a}.body_archive_key IS NOT NULL)
    AND ${a}.client_turn_id NOT LIKE 'helper:%'
    AND ${a}.completed_at IS NOT NULL
    AND ${a}.client_chat_id IS NOT NULL`;
}

/** SQL form of a qualifying turn. */
export function qualifyingTurnSql(orgId: number, alias: string): Prisma.Sql {
  return Prisma.sql`${ownerScopeSql(orgId, alias)}
    AND ${qualifyingBodySql(alias)}`;
}

/**
 * `SELECT <columns> FROM transcript_turns <alias>` over qualifying turns
 * matching `where`, one owner arm at a time joined by `UNION ALL` (a turn
 * matches only one arm), so each arm is a scan of its partial index. `where`
 * is appended after the owner and body clauses, so it must be empty or start
 * with `AND`. `join` may put relations before the turns, for example `r JOIN`
 * with the join condition in `on`.
 */
export function qualifyingTurnArmsSql(
  orgId: number,
  alias: string,
  columns: Prisma.Sql,
  where: Prisma.Sql,
  join?: { before: Prisma.Sql; on: Prisma.Sql },
): Prisma.Sql {
  const a = Prisma.raw(alias);
  const source =
    join === undefined
      ? Prisma.sql`transcript_turns ${a}`
      : Prisma.sql`${join.before} JOIN transcript_turns ${a} ON ${join.on}`;
  const arms = ownerArmsSql(orgId, alias).map(
    (owner) => Prisma.sql`SELECT ${columns} FROM ${source}
      WHERE ${owner}
        AND ${qualifyingBodySql(alias)}
        ${where}`,
  );
  return Prisma.join(arms, ' UNION ALL ');
}

/** Prisma `where` form of a qualifying turn. */
export function qualifyingTurnWhere(orgId: number) {
  return {
    AND: [
      organizationDataSharingOwner(orgId),
      PRESENT_TRANSCRIPT_BODY,
      { NOT: { clientTurnId: { startsWith: 'helper:' } } },
      { completedAt: { not: null } },
      { clientChatId: { not: null } },
    ],
  } satisfies Prisma.TranscriptTurnWhereInput;
}

/**
 * `(worktree_id, client_chat_id)` of every session with a qualifying turn
 * completed in `[from, to)` and by `asOf`: the range half of the selection
 * rule, as an index-only scan per owner arm. `GROUP BY` over `UNION ALL`
 * rather than `UNION`, so the planner can dedupe with a hash aggregate
 * instead of sorting every in-range turn.
 */
export function sessionsInRangeSql(
  orgId: number,
  filters: SessionSelectionFilters,
  asOf: Date,
): Prisma.Sql {
  return Prisma.sql`SELECT s.worktree_id, s.client_chat_id FROM (
      ${qualifyingTurnArmsSql(
        orgId,
        'r',
        Prisma.sql`r.worktree_id, r.client_chat_id`,
        Prisma.sql`AND r.completed_at >= ${filters.from}
        AND r.completed_at < ${filters.to}
        AND r.completed_at <= ${asOf}`,
      )}
    ) s
    GROUP BY s.worktree_id, s.client_chat_id`;
}

/** The model filter on turns aliased `alias`: true when any of them used it. */
export function modelMatchSql(
  filters: SessionSelectionFilters | undefined,
  alias: string,
): Prisma.Sql | null {
  const model = filters?.model;
  return model === undefined
    ? null
    : Prisma.sql`BOOL_OR(${Prisma.raw(alias)}.model = ${model})`;
}

/** The member filter on the canonical turn aliased `canonical`. */
export function memberFilterSql(
  filters: SessionSelectionFilters | undefined,
  canonical: string,
): Prisma.Sql {
  return filters?.memberUserId === undefined
    ? Prisma.empty
    : Prisma.sql`AND ${Prisma.raw(canonical)}.created_by_user_id = (
          SELECT mu.id FROM users mu WHERE mu.external_id = ${filters.memberUserId}::uuid
        )`;
}

/**
 * The project filter on the workspace aliased `workspace`: every workspace
 * named like the one `projectId` names. The name resolves only from a
 * workspace with a qualifying turn in the organization, so an unknown or
 * foreign ID matches nothing.
 */
export function projectFilterSql(
  orgId: number,
  filters: SessionSelectionFilters | undefined,
  workspace: string,
): Prisma.Sql {
  return filters?.projectId === undefined
    ? Prisma.empty
    : Prisma.sql`AND ${Prisma.raw(workspace)}.name = (
          SELECT pw.name FROM workspaces pw
          WHERE pw.external_id = ${filters.projectId}::uuid
            AND EXISTS (
              SELECT 1 FROM worktrees pwt
              JOIN transcript_turns pt ON pt.worktree_id = pwt.id
              WHERE pwt.workspace_id = pw.id AND ${qualifyingTurnSql(orgId, 'pt')}
            )
        )`;
}

/** Bytes a turn's body is assumed to hold: exact when archived, an overestimate when hot. */
const TURN_BODY_BYTES = Prisma.sql`CASE
  WHEN t.encrypted_body IS NOT NULL THEN octet_length(t.encrypted_body)::bigint
  ELSE COALESCE(t.body_plaintext_bytes, 0)::bigint
END`;

export interface MatchedSessionsSelection {
  filters?: SessionSelectionFilters;
  /** Restrict to these sessions instead of applying filters. */
  keys?: readonly SessionKey[];
  /** Turns completed after this instant are ignored. */
  asOf: Date;
}

/** Which sessions `q` reads. */
type SessionsRestriction =
  | { kind: 'selection'; selection: MatchedSessionsSelection }
  /**
   * The sessions of a CTE named `page` (`worktree_id`, `client_chat_id`)
   * that the caller defines earlier in the same `WITH`, with every filter
   * already applied.
   */
  | { kind: 'page'; asOf: Date };

interface SessionsCteOptions {
  /**
   * Adds `latest_model` and `latest_status` to `g` and `m`: the latest
   * qualifying turn's, by `completed_at` then `id`.
   */
  latest?: boolean;
}

/**
 * CTEs `q` (qualifying turns of the selected sessions up to `asOf`), `g`
 * (one row per session) and `m` (matched sessions with canonical turn, member
 * and project). A matched session is always whole: every qualifying turn up
 * to `asOf`, including turns outside the date range.
 */
export function matchedSessionsCte(
  orgId: number,
  selection: MatchedSessionsSelection,
  options: SessionsCteOptions = {},
): Prisma.Sql {
  return sessionsCte(orgId, { kind: 'selection', selection }, options);
}

/** `matchedSessionsCte` over any restriction. */
export function sessionsCte(
  orgId: number,
  restriction: SessionsRestriction,
  options: SessionsCteOptions = {},
): Prisma.Sql {
  const asOf =
    restriction.kind === 'page' ? restriction.asOf : restriction.selection.asOf;
  // As before the split: `keys` replace the range, but any filters still
  // apply (no caller passes both). A page arrives already filtered.
  const filters =
    restriction.kind === 'selection'
      ? restriction.selection.filters
      : undefined;

  let source = Prisma.sql`transcript_turns t`;
  let where = Prisma.empty;
  if (restriction.kind === 'page') {
    source = Prisma.sql`page p
      JOIN transcript_turns t
        ON t.worktree_id = p.worktree_id AND t.client_chat_id = p.client_chat_id`;
  } else {
    const { keys } = restriction.selection;
    if (keys !== undefined) {
      where =
        keys.length === 0
          ? Prisma.sql`AND FALSE`
          : Prisma.sql`AND (t.worktree_id, t.client_chat_id) IN (${Prisma.join(
              keys.map(
                (key) =>
                  Prisma.sql`(${key.worktreeId}::int, ${key.clientChatId}::text)`,
              ),
            )})`;
    } else if (filters !== undefined) {
      // A session matches the range when one of its qualifying turns
      // completed in [from, to).
      where = Prisma.sql`AND (t.worktree_id, t.client_chat_id) IN (
        ${sessionsInRangeSql(orgId, filters, asOf)}
      )`;
    }
  }

  const modelMatch = modelMatchSql(filters, 'q');
  const modelColumn =
    modelMatch === null
      ? Prisma.sql`TRUE AS model_match`
      : Prisma.sql`${modelMatch} AS model_match`;
  const latestColumns =
    options.latest === true
      ? Prisma.sql`,
             (ARRAY_AGG(q.model ORDER BY q.completed_at DESC, q.id DESC))[1] AS latest_model,
             (ARRAY_AGG(q.status ORDER BY q.completed_at DESC, q.id DESC))[1] AS latest_status`
      : Prisma.empty;

  return Prisma.sql`
    q AS (
      SELECT t.id, t.external_id, t.worktree_id, t.client_chat_id,
             t.started_at, t.completed_at, t.model, t.status::text AS status,
             t.total_cost_usd, t.created_by_user_id, ${TURN_BODY_BYTES} AS body_bytes
      FROM ${source}
      WHERE ${qualifyingTurnSql(orgId, 't')}
        AND t.completed_at <= ${asOf}
        ${where}
    ),
    g AS (
      SELECT q.worktree_id, q.client_chat_id,
             MIN(q.id) AS canonical_id,
             MIN(q.started_at) AS first_at,
             MAX(q.completed_at) AS last_at,
             COUNT(*)::int AS turn_count,
             SUM(q.total_cost_usd) AS total_cost,
             SUM(q.body_bytes)::bigint AS body_bytes,
             ${modelColumn}${latestColumns}
      FROM q
      GROUP BY q.worktree_id, q.client_chat_id
    ),
    m AS (
      SELECT g.*, c.external_id AS session_id, c.created_by_user_id AS member_user_id,
             w.branch_name, ws.external_id AS project_id, ws.name AS project_name
      FROM g
      JOIN transcript_turns c ON c.id = g.canonical_id
      JOIN worktrees w ON w.id = g.worktree_id
      JOIN workspaces ws ON ws.id = w.workspace_id
      WHERE g.model_match
        ${memberFilterSql(filters, 'c')}
        ${projectFilterSql(orgId, filters, 'ws')}
    )`;
}
