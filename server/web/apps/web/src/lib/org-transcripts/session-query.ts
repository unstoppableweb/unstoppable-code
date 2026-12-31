import { z } from 'zod';
import {
  ORG_TRANSCRIPT_MAX_RANGE_DAYS,
  ORG_TRANSCRIPT_SESSIONS_DEFAULT_LIMIT,
  ORG_TRANSCRIPT_SESSIONS_MAX_LIMIT,
  type OrgTranscriptFilterOptions,
  type OrgTranscriptSessionsListResult,
  type OrgTranscriptSessionSummary,
} from '@canopy/protocol/canopy-core';
import { Prisma } from '../../../generated/client';
import { prisma } from '@/lib/prisma';
import type { OrgTranscriptAccess } from './authz';
import { OrgTranscriptError } from './errors';
import {
  matchedSessionsCte,
  memberFilterSql,
  modelMatchSql,
  ownerScopeSql,
  projectFilterSql,
  qualifyingTurnArmsSql,
  sessionsCte,
  sessionsInRangeSql,
  type MatchedSessionsSelection,
  type SessionKey,
  type SessionSelectionFilters,
} from './session-selection';

export interface SessionRow {
  key: SessionKey;
  summary: OrgTranscriptSessionSummary;
  bodyBytes: number;
  memberUserId: number;
  canonicalId: number;
}

interface RawSessionRow {
  worktree_id: number;
  client_chat_id: string;
  canonical_id: number;
  session_id: string;
  first_at: Date;
  last_at: Date;
  turn_count: number;
  total_cost: Prisma.Decimal | null;
  body_bytes: bigint | null;
  member_user_id: number;
  member_external_id: string | null;
  member_name: string | null;
  member_present: boolean;
  branch_name: string;
  project_id: string;
  project_name: string;
  latest_model: string | null;
  latest_status: string | null;
}

function toSessionRow(row: RawSessionRow): SessionRow {
  return {
    key: { worktreeId: row.worktree_id, clientChatId: row.client_chat_id },
    memberUserId: row.member_user_id,
    canonicalId: row.canonical_id,
    bodyBytes: Number(row.body_bytes ?? 0),
    summary: {
      id: row.session_id,
      member: {
        id: row.member_external_id,
        name: row.member_name,
        formerMember: !row.member_present,
      },
      project: { id: row.project_id, name: row.project_name },
      branchName: row.branch_name,
      firstActivityAt: row.first_at.toISOString(),
      lastActivityAt: row.last_at.toISOString(),
      turnCount: row.turn_count,
      model: row.latest_model,
      totalCostUsd: row.total_cost === null ? null : row.total_cost.toNumber(),
      status: row.latest_status === 'FAILURE' ? 'failed' : 'done',
    },
  };
}

interface SessionPagePosition {
  lastAt: Date;
  canonicalId: number;
}

export async function queryMatchedSessions(
  orgId: number,
  selection: MatchedSessionsSelection,
  page: { after?: SessionPagePosition; limit: number },
): Promise<SessionRow[]> {
  const { filters, keys, asOf } = selection;
  if (keys === undefined && filters !== undefined) {
    return queryFilteredSessionsPage(orgId, filters, asOf, page);
  }
  const after =
    page.after === undefined
      ? Prisma.empty
      : Prisma.sql`WHERE (m.last_at, m.canonical_id) < (${page.after.lastAt}, ${page.after.canonicalId})`;
  const rows = await prisma.$queryRaw<RawSessionRow[]>`
    WITH ${matchedSessionsCte(orgId, selection, { latest: true })}
    ${sessionRowSelectSql(orgId)}
    ${after}
    ORDER BY m.last_at DESC, m.canonical_id DESC
    LIMIT ${page.limit}`;
  return rows.map(toSessionRow);
}

function sessionRowSelectSql(orgId: number): Prisma.Sql {
  return Prisma.sql`
    SELECT m.worktree_id, m.client_chat_id, m.canonical_id, m.session_id::text AS session_id,
           m.first_at, m.last_at, m.turn_count, m.total_cost, m.body_bytes,
           m.member_user_id, u.external_id::text AS member_external_id,
           COALESCE(u.name, u.email) AS member_name,
           EXISTS (
             SELECT 1 FROM organization_users ou
             WHERE ou.organization_id = ${orgId} AND ou.user_id = m.member_user_id
           ) AS member_present,
           m.branch_name, m.project_id::text AS project_id, m.project_name,
           m.latest_model, m.latest_status
    FROM m
    LEFT JOIN users u ON u.id = m.member_user_id`;
}

async function queryFilteredSessionsPage(
  orgId: number,
  filters: SessionSelectionFilters,
  asOf: Date,
  page: { after?: SessionPagePosition; limit: number },
): Promise<SessionRow[]> {
  const modelMatch = modelMatchSql(filters, 'a');
  const having =
    modelMatch === null ? Prisma.empty : Prisma.sql`HAVING ${modelMatch}`;
  const memberJoin =
    filters.memberUserId === undefined
      ? Prisma.empty
      : Prisma.sql`JOIN transcript_turns c ON c.id = k.canonical_id`;
  const projectJoin =
    filters.projectId === undefined
      ? Prisma.empty
      : Prisma.sql`JOIN worktrees w ON w.id = k.worktree_id
        JOIN workspaces ws ON ws.id = w.workspace_id`;
  const after =
    page.after === undefined
      ? Prisma.empty
      : Prisma.sql`AND (k.last_at, k.canonical_id) < (${page.after.lastAt}, ${page.after.canonicalId})`;
  const rows = await prisma.$queryRaw<RawSessionRow[]>`
    WITH r AS (
      ${sessionsInRangeSql(orgId, filters, asOf)}
    ),
    k AS (
      SELECT a.worktree_id, a.client_chat_id,
             MAX(a.completed_at) AS last_at,
             MIN(a.id) AS canonical_id
      FROM (
        ${qualifyingTurnArmsSql(
          orgId,
          't',
          Prisma.sql`t.worktree_id, t.client_chat_id, t.completed_at, t.id, t.model`,
          Prisma.sql`AND t.completed_at <= ${asOf}`,
          {
            before: Prisma.sql`r`,
            on: Prisma.sql`t.worktree_id = r.worktree_id AND t.client_chat_id = r.client_chat_id`,
          },
        )}
      ) a
      GROUP BY a.worktree_id, a.client_chat_id
      ${having}
    ),
    page AS MATERIALIZED (
      SELECT k.worktree_id, k.client_chat_id, k.last_at, k.canonical_id
      FROM k
      ${memberJoin}
      ${projectJoin}
      WHERE TRUE
        ${memberFilterSql(filters, 'c')}
        ${projectFilterSql(orgId, filters, 'ws')}
        ${after}
      ORDER BY k.last_at DESC, k.canonical_id DESC
      LIMIT ${page.limit}
    ),
    ${sessionsCte(orgId, { kind: 'page', asOf }, { latest: true })}
    ${sessionRowSelectSql(orgId)}
    ORDER BY m.last_at DESC, m.canonical_id DESC`;
  return rows.map(toSessionRow);
}

export async function querySessionsByKey(
  orgId: number,
  keys: readonly SessionKey[],
  asOf: Date = new Date(),
): Promise<Map<string, SessionRow>> {
  if (keys.length === 0) return new Map();
  const rows = await queryMatchedSessions(
    orgId,
    { keys, asOf },
    { limit: keys.length },
  );
  return new Map(rows.map((row) => [sessionKeyString(row.key), row]));
}

export function sessionKeyString(key: SessionKey): string {
  return `${key.worktreeId}:${key.clientChatId}`;
}

const sessionCursorSchema = z.strictObject({
  v: z.literal(1),
  asOf: z.iso.datetime(),
  lastAt: z.iso.datetime(),
  id: z.number().int().positive(),
});

function encodeCursor(asOf: Date, row: { lastAt: Date; canonicalId: number }) {
  return Buffer.from(
    JSON.stringify({
      v: 1,
      asOf: asOf.toISOString(),
      lastAt: row.lastAt.toISOString(),
      id: row.canonicalId,
    }),
  ).toString('base64url');
}

function decodeCursor(raw: string) {
  try {
    const parsed = sessionCursorSchema.safeParse(
      JSON.parse(Buffer.from(raw, 'base64url').toString('utf8')),
    );
    if (parsed.success) {
      return {
        asOf: new Date(parsed.data.asOf),
        after: {
          lastAt: new Date(parsed.data.lastAt),
          canonicalId: parsed.data.id,
        },
      };
    }
  } catch {}
  throw new OrgTranscriptError('invalid', 'Invalid cursor');
}

export interface ListSessionsInput {
  filters: SessionSelectionFilters;
  cursor?: string;
  limit?: number;
  includeFilterOptions?: boolean;
}

export async function listOrgTranscriptSessions(
  access: OrgTranscriptAccess,
  input: ListSessionsInput,
  now: Date = new Date(),
): Promise<OrgTranscriptSessionsListResult> {
  const limit = Math.min(
    Math.max(1, input.limit ?? ORG_TRANSCRIPT_SESSIONS_DEFAULT_LIMIT),
    ORG_TRANSCRIPT_SESSIONS_MAX_LIMIT,
  );
  const position =
    input.cursor === undefined ? null : decodeCursor(input.cursor);
  const asOf = position?.asOf ?? now;
  const [rows, filterOptions] = await Promise.all([
    queryMatchedSessions(
      access.orgId,
      { filters: input.filters, asOf },
      {
        ...(position === null ? {} : { after: position.after }),
        limit: limit + 1,
      },
    ),
    input.includeFilterOptions === true
      ? loadFilterOptions(access.orgId, now)
      : null,
  ]);
  const pageRows = rows.slice(0, limit);
  const last = pageRows.at(-1);
  return {
    sessions: pageRows.map((row) => row.summary),
    nextCursor:
      rows.length > limit && last !== undefined
        ? encodeCursor(asOf, {
            lastAt: new Date(last.summary.lastActivityAt),
            canonicalId: last.canonicalId,
          })
        : null,
    ...(filterOptions === null ? {} : { filterOptions }),
  };
}

export async function loadFilterOptions(
  orgId: number,
  now: Date,
): Promise<OrgTranscriptFilterOptions> {
  const since = new Date(
    now.getTime() - ORG_TRANSCRIPT_MAX_RANGE_DAYS * 24 * 60 * 60 * 1000,
  );
  const inWindow = Prisma.sql`AND t.completed_at >= ${since}`;
  const turnColumn = (column: string, where: Prisma.Sql = Prisma.empty) =>
    Prisma.sql`SELECT DISTINCT s.value FROM (
      ${qualifyingTurnArmsSql(
        orgId,
        't',
        Prisma.sql`t.${Prisma.raw(column)} AS value`,
        Prisma.sql`${inWindow} ${where}`,
      )}
    ) s`;
  const [members, projects, models] = await Promise.all([
    prisma.$queryRaw<{ id: string; name: string | null; present: boolean }[]>`
      SELECT u.external_id::text AS id, COALESCE(u.name, u.email) AS name,
             EXISTS (
               SELECT 1 FROM organization_users ou
               WHERE ou.organization_id = ${orgId} AND ou.user_id = u.id
             ) AS present
      FROM users u
      WHERE u.id IN (${turnColumn('created_by_user_id')})
      ORDER BY name ASC NULLS LAST`,
    prisma.$queryRaw<{ id: string; name: string }[]>`
      SELECT DISTINCT ON (ws.name) ws.external_id::text AS id, ws.name
      FROM workspaces ws
      WHERE ws.id IN (
        SELECT w.workspace_id FROM worktrees w
        WHERE w.id IN (${turnColumn('worktree_id')})
      )
      ORDER BY ws.name ASC, ws.id ASC`,
    prisma.$queryRaw<{ model: string }[]>`
      SELECT o.value AS model
      FROM (${turnColumn('model', Prisma.sql`AND t.model IS NOT NULL`)}) o
      ORDER BY o.value ASC`,
  ]);
  return {
    members: members.map((member) => ({
      id: member.id,
      name: member.name,
      formerMember: !member.present,
    })),
    projects,
    models: models.map((row) => row.model),
  };
}

export interface SelectionEstimate {
  sessionCount: number;
  bodyBytes: number;
  planBytes: number;
  summaryBytes: number;
}

export async function estimateSelection(
  orgId: number,
  filters: SessionSelectionFilters,
  extras: { includePlans: boolean; includeSummaries: boolean },
  asOf: Date,
): Promise<SelectionEstimate> {
  const cte = matchedSessionsCte(orgId, { filters, asOf });
  const [totals] = await prisma.$queryRaw<
    { session_count: number; body_bytes: bigint | null }[]
  >`
    WITH ${cte}
    SELECT COUNT(*)::int AS session_count, COALESCE(SUM(m.body_bytes), 0)::bigint AS body_bytes
    FROM m`;
  const planBytes = extras.includePlans
    ? await sumBytes(Prisma.sql`
        WITH ${cte}
        SELECT COALESCE(SUM(octet_length(p.encrypted_body)), 0)::bigint AS bytes
        FROM plans p
        WHERE ${exportedPlanSql(orgId, asOf)}`)
    : 0;
  const summaryBytes = extras.includeSummaries
    ? await sumBytes(Prisma.sql`
        WITH ${cte}
        SELECT COALESCE(SUM(octet_length(s.summary)), 0)::bigint AS bytes
        FROM worktree_summaries s
        JOIN worktrees w ON w.id = s.worktree_id
        WHERE ${exportedSummarySql(orgId, asOf)}`)
    : 0;
  return {
    sessionCount: totals?.session_count ?? 0,
    bodyBytes: Number(totals?.body_bytes ?? 0),
    planBytes,
    summaryBytes,
  };
}

async function sumBytes(query: Prisma.Sql): Promise<number> {
  const [row] = await prisma.$queryRaw<{ bytes: bigint | null }[]>(query);
  return Number(row?.bytes ?? 0);
}

export function exportedPlanSql(orgId: number, asOf: Date): Prisma.Sql {
  return Prisma.sql`${ownerScopeSql(orgId, 'p')}
    AND p.encrypted_body IS NOT NULL
    AND p.created_at <= ${asOf}
    AND p.worktree_id IN (SELECT m.worktree_id FROM m)
    AND (
      p.client_chat_id IS NULL
      OR (p.worktree_id, p.client_chat_id) IN (SELECT m.worktree_id, m.client_chat_id FROM m)
    )`;
}

export function exportedSummarySql(orgId: number, asOf: Date): Prisma.Sql {
  return Prisma.sql`${ownerScopeSql(orgId, 'w')}
    AND s.generated_at <= ${asOf}
    AND s.worktree_id IN (SELECT m.worktree_id FROM m)`;
}
