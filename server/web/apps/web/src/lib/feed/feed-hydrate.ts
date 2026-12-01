// ---------------------------------------------------------------------------
// Feed item hydration (CAN-373).
//
// Given an ordered list of keyset rows, fetch the full row data per distinct
// item type (one batched typed Prisma query per type, run in parallel) and
// assemble the protocol `FeedItem`s with stable shareable ids. The final
// result preserves the input key ordering exactly.
//
// Every per-type query is owner-scoped (defense in depth — the keys are
// already owner-scoped) and bounded by `completed_at <= asOf` where the source
// is a transcript turn so late-synced turns do not change a hydrated item.
// ---------------------------------------------------------------------------

import { Prisma } from '../../../generated/client';
import { prisma } from '@/lib/prisma';
import type {
  AgentSessionFeedItem,
  FeedActor,
  FeedItem,
  PipelineRunFeedItem,
  PlanApprovedFeedItem,
  PlanSharedFeedItem,
  PlanUpdatedFeedItem,
  PrMergedFeedItem,
  PrOpenedFeedItem,
  RunFailedFeedItem,
  RunSharedFeedItem,
  WorktreeStartedFeedItem,
  WorktreeUpdatedFeedItem,
} from '@canopy/protocol';
import {
  buildOwnerScopeFilter,
  PRIMARY_WORK_EVENT_TYPES,
  toSafeIntegerOrNull,
  type TelemetryRollupScope,
} from '@/lib/telemetry/telemetry-rollup';
import { resolveOrgProfileOverrides } from '@/lib/teams/profile-overrides';
import { loggerFor } from '@/lib/logger';
import { ownerPredicate } from './feed-sql';
import type { FeedKeyRow } from './feed-types';
import {
  UNBOUNDED_GATE,
  createConcurrencyGate,
  defaultQueryConcurrency,
  type ConcurrencyGate,
} from '@/lib/concurrency';

const logger = loggerFor('feed-hydrate');

/**
 * Derive the single org id whose member profile overrides apply to this feed
 * scope, or `null` when the scope carries no single org context (a `USER`-owned
 * or team-scoped-by-user surface with no org). `team-members` scopes always
 * carry an org id; `owner` scopes only when they own at the ORGANIZATION level.
 * Never derive an org id from a USER- or TEAM-owner scope — an override applies
 * only to org-scoped rows.
 */
function orgIdForFeedScope(scope: TelemetryRollupScope): number | null {
  if (scope.kind === 'user-global') {
    // Cross-org public-profile scope carries no single org context.
    return null;
  }
  if (scope.kind === 'team-members') {
    return scope.ownerOrganizationId;
  }
  if (scope.ownerType === 'ORGANIZATION') {
    return scope.ownerOrganizationId ?? null;
  }
  return null;
}

// ===========================================================================
// Actor display-name / external-id resolution.
// ===========================================================================

interface ResolvedActors {
  names: Map<number, string | null>;
  externalIds: Map<number, string>;
}

/**
 * Resolve both the display name and the stable external id for a set of user
 * ids in a single `findMany`. Both actor maps are derived from the same row
 * set, so they share one query rather than issuing two for the same ids.
 */
async function resolveActors(userIds: number[]): Promise<ResolvedActors> {
  const unique = [...new Set(userIds)];
  const names = new Map<number, string | null>();
  const externalIds = new Map<number, string>();
  if (unique.length === 0) {
    return { names, externalIds };
  }
  const users = await prisma.user.findMany({
    where: { id: { in: unique } },
    select: { id: true, externalId: true, name: true },
  });
  const byId = new Map(users.map((u) => [u.id, u]));
  for (const id of unique) {
    const user = byId.get(id);
    names.set(id, user ? user.name : null);
    if (user) {
      externalIds.set(user.id, user.externalId);
    }
  }
  return { names, externalIds };
}

function actorFor(
  ownerUserId: number | null,
  createdByUserId: number,
  names: Map<number, string | null>,
  externalIds: Map<number, string>,
): FeedActor {
  const userId = ownerUserId ?? createdByUserId;
  // `userId` is contractually a stable external id. If the external id cannot be
  // resolved (e.g. the user was removed from the org), fall back to a
  // non-identifying sentinel rather than leaking the internal integer PK.
  return {
    userId: externalIds.get(userId) ?? 'unknown',
    displayName: names.get(userId) ?? null,
  };
}

// ===========================================================================
// PR check/review/state enum -> lowercase wire string.
// ===========================================================================

function lower(value: string): string {
  return value.toLowerCase();
}

/**
 * Collapse PR rows written under divergent worktree identities per creator.
 * Identity matches the impact leaderboard: canonical URL first, repository and
 * PR number as a fallback. Unlike the leaderboard (where only counts matter),
 * feed cards keep the earliest-created row and lowest id because later
 * reconciler copies point at non-canonical worktrees and lose provenance.
 * Creator scoping preserves distinct authors rather than misattributing their
 * activity when the database contains cross-author rows.
 */
function dedupeFeedPullRequestRows<
  T extends {
    id: number;
    createdAt: Date;
    createdByUserId: number;
    prUrl: string | null;
    repoId: string | null;
    prNumber: number | null;
  },
>(rows: T[]): T[] {
  const dedupedRows: T[] = [];
  const rowIndexByIdentity = new Map<string, number>();

  for (const row of rows) {
    const identity =
      row.prUrl ??
      (row.repoId != null && row.prNumber != null
        ? `${row.repoId}#${row.prNumber}`
        : null);
    if (identity == null) {
      dedupedRows.push(row);
      continue;
    }

    const creatorScopedIdentity = `${row.createdByUserId}|${identity}`;
    const existingIndex = rowIndexByIdentity.get(creatorScopedIdentity);
    if (existingIndex == null) {
      rowIndexByIdentity.set(creatorScopedIdentity, dedupedRows.length);
      dedupedRows.push(row);
      continue;
    }

    const existing = dedupedRows[existingIndex];
    if (
      row.createdAt.getTime() < existing.createdAt.getTime() ||
      (row.createdAt.getTime() === existing.createdAt.getTime() &&
        row.id < existing.id)
    ) {
      dedupedRows[existingIndex] = row;
    }
  }

  return dedupedRows;
}

// ===========================================================================
// Hydrators per item type. Each returns a Map keyed by source_id (or composite
// session key) so the assembler can look items up in the original key order.
// ===========================================================================

interface HydrationContext {
  scope: TelemetryRollupScope;
  asOf: Date;
  names: Map<number, string | null>;
  externalIds: Map<number, string>;
  gate: ConcurrencyGate;
}

async function hydratePrOpened(
  ctx: HydrationContext,
  ids: number[],
): Promise<Map<number, PrOpenedFeedItem>> {
  const map = new Map<number, PrOpenedFeedItem>();
  if (ids.length === 0) return map;
  const rows = dedupeFeedPullRequestRows(
    await ctx.gate.run(() =>
      prisma.worktreePullRequest.findMany({
        where: { id: { in: ids }, ...buildOwnerScopeFilter(ctx.scope) },
        include: { worktree: { select: { externalId: true } } },
      }),
    ),
  );
  for (const row of rows) {
    const occurredAt = (row.openedAt ?? row.createdAt).toISOString();
    map.set(row.id, {
      id: `pr_opened:${row.externalId}`,
      type: 'pr_opened',
      occurredAt,
      actor: actorFor(
        row.ownerUserId,
        row.createdByUserId,
        ctx.names,
        ctx.externalIds,
      ),
      worktreeId: row.worktree.externalId,
      repoName: row.repoName,
      prNumber: row.prNumber,
      prUrl: row.prUrl,
      title: row.title,
      branchName: null,
      checkStatus: lower(row.checkStatus),
      reviewStatus: lower(row.reviewStatus),
      hasConflicts: row.hasConflicts,
      commentCount: row.commentCount,
      summary: null,
    });
  }
  return map;
}

// ===========================================================================
// PR provenance enrichment (CAN-383).
//
// Whole-worktree correlation: for each distinct worktree that owns a merged PR
// (or a PR the on-PR writer wants to annotate), sum the worktree's agent-turn
// cost/tokens, pick the latest model, and resolve the latest plan + shared run.
// Owner-scoped throughout (turn-level `ownerPredicate`, typed
// `buildOwnerScopeFilter`) so USER-private rows never leak into a team/org
// enrichment. Assembled only from plaintext rollup metadata + membership-gated
// links — never from decrypted transcript/prompt bodies.
// ===========================================================================

/** Enrichment derived from a worktree's agent activity for a PR provenance card. */
export interface PrProvenance {
  /** All distinct models used for the primary work (repo-changing turns),
   * most-recently-used first. Excludes background helper/advisory turns. */
  models: string[];
  totalCostUsd: number | null;
  totalTokens: number | null;
  /** `Plan.externalId` of the latest correlated plan, linkable at
   * `/plans/implemented/{planId}` (the read-only implemented-plan view). */
  planId: string | null;
  /** `SharedPlan.externalId` when that latest plan was also shared, linkable at
   * `/plans/{sharedPlanId}`. A consumer should prefer this over `planId` so the
   * link lands on the collaborative shared-plan view; `null` when never shared. */
  sharedPlanId: string | null;
  /** `Plan.title` of the latest correlated plan (the card's plan chip label). */
  planTitle: string | null;
  /** `Plan.summary`/`title` plaintext intent — public-safe, never encrypted body. */
  planSummary: string | null;
  /** `/runs/{externalId}` when a shared run exists for the worktree, else null. */
  runUrl: string | null;
}

interface PrProvenanceCostRaw {
  worktree_id: number | bigint;
  total_cost_usd: string | null;
  total_tokens: bigint | number | string | null;
}

interface PrProvenanceModelRaw {
  worktree_id: number | bigint;
  model: string | null;
}

/**
 * Enrich a set of internal worktree ids with agent-activity provenance. Returns
 * a map keyed by internal worktree id with an entry for every requested id;
 * worktrees with no correlated turns get an entry whose fields are all `null`.
 *
 * Fail-soft: any error (a raw-SQL failure, a Prisma outage) is logged and an
 * empty map is returned so enrichment can never fail feed hydration or the
 * on-PR writer — the base PR card still renders.
 */
export async function enrichPrProvenance(
  scope: TelemetryRollupScope,
  asOf: Date,
  worktreeIds: readonly number[],
  gate: ConcurrencyGate = UNBOUNDED_GATE,
): Promise<Map<number, PrProvenance>> {
  const map = new Map<number, PrProvenance>();
  const unique = [...new Set(worktreeIds)].filter((id) => Number.isInteger(id));
  if (unique.length === 0) {
    return map;
  }
  try {
    const ownerFilter = buildOwnerScopeFilter(scope);
    const [costRows, modelRows, plans, runs] = await Promise.all([
      // Cost + tokens: turn-level owner-scoped aggregate. `total_tokens` is
      // input + output only (cache columns excluded, per CAN-383).
      gate.run(
        () => prisma.$queryRaw<PrProvenanceCostRaw[]>`
        SELECT t.worktree_id AS worktree_id,
               COALESCE(SUM(t.total_cost_usd), 0)::text AS total_cost_usd,
               COALESCE(SUM(t.input_tokens + t.output_tokens), 0)::bigint AS total_tokens
        FROM transcript_turns t
        WHERE ${ownerPredicate(scope, 't')}
          AND t.completed_at IS NOT NULL
          AND t.completed_at <= ${asOf}
          AND t.worktree_id IN (${Prisma.join(unique)})
        GROUP BY t.worktree_id`,
      ),
      // All distinct primary-work models per worktree, most-recently-used
      // first. Filtered to primary-work event types so background helper turns
      // (summaries, commit/PR generation, branch naming) and advisory turns do
      // not masquerade as the model that did the work. `event_type` is cast to
      // text so the bound string parameters compare against the enum column.
      gate.run(
        () => prisma.$queryRaw<PrProvenanceModelRaw[]>`
        SELECT t.worktree_id AS worktree_id, t.model AS model
        FROM transcript_turns t
        WHERE ${ownerPredicate(scope, 't')}
          AND t.completed_at IS NOT NULL
          AND t.completed_at <= ${asOf}
          AND t.model IS NOT NULL
          AND t.event_type::text IN (${Prisma.join([...PRIMARY_WORK_EVENT_TYPES])})
          AND t.worktree_id IN (${Prisma.join(unique)})
        GROUP BY t.worktree_id, t.model
        ORDER BY t.worktree_id, MAX(t.completed_at) DESC, MAX(t.id) DESC`,
      ),
      gate.run(() =>
        prisma.plan.findMany({
          where: { worktreeId: { in: unique }, ...ownerFilter },
          // `implementationStartedAt` is nullable and Postgres sorts NULLS FIRST
          // for DESC, which would rank a not-yet-implemented plan ahead of an
          // implemented one. Force nulls last (with a createdAt tiebreaker) so the
          // "first plan per worktree" kept below is the genuinely-latest plan.
          orderBy: [
            { implementationStartedAt: { sort: 'desc', nulls: 'last' } },
            { createdAt: 'desc' },
          ],
          select: {
            worktreeId: true,
            externalId: true,
            clientPlanId: true,
            title: true,
            summary: true,
          },
        }),
      ),
      gate.run(() =>
        prisma.sharedRun.findMany({
          where: { worktreeId: { in: unique }, ...ownerFilter },
          orderBy: { updatedAt: 'desc' },
          select: { worktreeId: true, externalId: true },
        }),
      ),
    ]);

    const costByWorktree = new Map<number, PrProvenanceCostRaw>();
    for (const row of costRows) {
      costByWorktree.set(Number(row.worktree_id), row);
    }
    // Accumulate in query order (most-recently-used first per worktree).
    const modelsByWorktree = new Map<number, string[]>();
    for (const row of modelRows) {
      if (row.model === null) {
        continue;
      }
      const id = Number(row.worktree_id);
      const existing = modelsByWorktree.get(id);
      if (existing) {
        existing.push(row.model);
      } else {
        modelsByWorktree.set(id, [row.model]);
      }
    }
    const planByWorktree = new Map<
      number,
      {
        externalId: string;
        clientPlanId: string;
        title: string;
        summary: string | null;
      }
    >();
    for (const plan of plans) {
      // Ordered latest-first: keep the first plan seen per worktree.
      if (!planByWorktree.has(plan.worktreeId)) {
        planByWorktree.set(plan.worktreeId, {
          externalId: plan.externalId,
          clientPlanId: plan.clientPlanId,
          title: plan.title,
          summary: plan.summary,
        });
      }
    }
    const runByWorktree = new Map<number, string>();
    for (const run of runs) {
      if (!runByWorktree.has(run.worktreeId)) {
        runByWorktree.set(run.worktreeId, run.externalId);
      }
    }

    // Correlate a *shared* plan for each kept plan so a link can prefer the
    // collaborative `/plans/{sharedPlanId}` view over the read-only
    // `/plans/implemented/{planId}` one. `SharedPlan` has no internal
    // `worktreeId`; it keys back to a plan by the client-local plan id
    // (`SharedPlan.clientLocalPlanId === Plan.clientPlanId`), owner-scoped the
    // same way as `hydratePlanShared()`.
    const clientPlanIds = [
      ...new Set([...planByWorktree.values()].map((plan) => plan.clientPlanId)),
    ];
    const sharedPlanByClientPlanId = new Map<string, string>();
    if (clientPlanIds.length > 0) {
      const sharedPlans = await gate.run(() =>
        prisma.sharedPlan.findMany({
          where: { clientLocalPlanId: { in: clientPlanIds }, ...ownerFilter },
          orderBy: { updatedAt: 'desc' },
          select: { clientLocalPlanId: true, externalId: true },
        }),
      );
      for (const shared of sharedPlans) {
        // Ordered latest-first: keep the newest share per client plan id.
        if (!sharedPlanByClientPlanId.has(shared.clientLocalPlanId)) {
          sharedPlanByClientPlanId.set(
            shared.clientLocalPlanId,
            shared.externalId,
          );
        }
      }
    }

    for (const worktreeId of unique) {
      const cost = costByWorktree.get(worktreeId);
      const plan = planByWorktree.get(worktreeId);
      const runExternalId = runByWorktree.get(worktreeId);
      const costNum =
        cost && cost.total_cost_usd !== null
          ? Number(cost.total_cost_usd)
          : null;
      map.set(worktreeId, {
        models: modelsByWorktree.get(worktreeId) ?? [],
        totalCostUsd:
          costNum !== null && Number.isFinite(costNum) ? costNum : null,
        // Non-throwing: an out-of-range total for one worktree must not abort
        // enrichment for the whole batch (the outer catch fails soft to empty).
        totalTokens: cost ? toSafeIntegerOrNull(cost.total_tokens) : null,
        planId: plan?.externalId ?? null,
        sharedPlanId: plan
          ? (sharedPlanByClientPlanId.get(plan.clientPlanId) ?? null)
          : null,
        planTitle: plan?.title ?? null,
        planSummary: plan?.summary ?? null,
        runUrl: runExternalId ? `/runs/${runExternalId}` : null,
      });
    }
  } catch (error) {
    logger.warn('Failed to enrich PR provenance; falling back to null', {
      error,
    });
    return new Map();
  }
  return map;
}

async function hydratePrMerged(
  ctx: HydrationContext,
  ids: number[],
): Promise<Map<number, PrMergedFeedItem>> {
  const map = new Map<number, PrMergedFeedItem>();
  if (ids.length === 0) return map;
  const rows = dedupeFeedPullRequestRows(
    await ctx.gate.run(() =>
      prisma.worktreePullRequest.findMany({
        where: { id: { in: ids }, ...buildOwnerScopeFilter(ctx.scope) },
        include: { worktree: { select: { externalId: true } } },
      }),
    ),
  );
  const merged = rows.filter(
    (row): row is (typeof rows)[number] & { mergedAt: Date } =>
      row.mergedAt !== null,
  );
  const provenance = await enrichPrProvenance(
    ctx.scope,
    ctx.asOf,
    merged.map((row) => row.worktreeId),
    ctx.gate,
  );
  for (const row of merged) {
    const prov = provenance.get(row.worktreeId);
    map.set(row.id, {
      id: `pr_merged:${row.externalId}`,
      type: 'pr_merged',
      occurredAt: row.mergedAt.toISOString(),
      actor: actorFor(
        row.ownerUserId,
        row.createdByUserId,
        ctx.names,
        ctx.externalIds,
      ),
      worktreeId: row.worktree.externalId,
      repoName: row.repoName,
      prNumber: row.prNumber,
      prUrl: row.prUrl,
      title: row.title,
      branchName: null,
      summary: null,
      additions: row.additions ?? null,
      deletions: row.deletions ?? null,
      changedFiles: row.changedFiles ?? null,
      totalCostUsd: prov?.totalCostUsd ?? null,
      totalTokens: prov?.totalTokens ?? null,
      models: prov?.models ?? [],
      planId: prov?.planId ?? null,
      sharedPlanId: prov?.sharedPlanId ?? null,
      planTitle: prov?.planTitle ?? null,
      runUrl: prov?.runUrl ?? null,
    });
  }
  return map;
}

async function hydratePlanApproved(
  ctx: HydrationContext,
  ids: number[],
): Promise<Map<number, PlanApprovedFeedItem>> {
  const map = new Map<number, PlanApprovedFeedItem>();
  if (ids.length === 0) return map;
  const rows = await ctx.gate.run(() =>
    prisma.plan.findMany({
      where: { id: { in: ids }, ...buildOwnerScopeFilter(ctx.scope) },
      include: { worktree: { select: { externalId: true } } },
    }),
  );
  for (const row of rows) {
    if (row.implementationStartedAt === null) continue;
    map.set(row.id, {
      id: `plan_approved:${row.externalId}`,
      type: 'plan_approved',
      occurredAt: row.implementationStartedAt.toISOString(),
      actor: actorFor(
        row.ownerUserId,
        row.createdByUserId,
        ctx.names,
        ctx.externalIds,
      ),
      worktreeId: row.worktree.externalId,
      planId: row.externalId,
      title: row.title,
      reviewStatus: row.reviewStatus,
      planVersion: row.planVersion ?? null,
    });
  }
  return map;
}

function sharedPlanShareScope(
  ownerType: 'USER' | 'TEAM' | 'ORGANIZATION',
): string {
  switch (ownerType) {
    case 'TEAM':
      return 'team';
    case 'ORGANIZATION':
      return 'organization';
    case 'USER':
      return 'private';
  }
}

async function hydratePlanShared(
  ctx: HydrationContext,
  ids: number[],
): Promise<Map<number, PlanSharedFeedItem>> {
  const map = new Map<number, PlanSharedFeedItem>();
  if (ids.length === 0) return map;
  const rows = await ctx.gate.run(() =>
    prisma.sharedPlan.findMany({
      where: { id: { in: ids }, ...buildOwnerScopeFilter(ctx.scope) },
    }),
  );
  for (const row of rows) {
    map.set(row.id, {
      id: `plan_shared:${row.externalId}`,
      type: 'plan_shared',
      occurredAt: row.createdAt.toISOString(),
      actor: actorFor(
        row.ownerUserId,
        row.createdByUserId,
        ctx.names,
        ctx.externalIds,
      ),
      worktreeId: null,
      sharedPlanId: row.externalId,
      title: row.title,
      shareScope: sharedPlanShareScope(row.ownerType),
    });
  }
  return map;
}

async function hydratePlanUpdated(
  ctx: HydrationContext,
  ids: number[],
): Promise<Map<number, PlanUpdatedFeedItem>> {
  const map = new Map<number, PlanUpdatedFeedItem>();
  if (ids.length === 0) return map;
  const rows = await ctx.gate.run(() =>
    prisma.sharedPlan.findMany({
      where: { id: { in: ids }, ...buildOwnerScopeFilter(ctx.scope) },
    }),
  );
  for (const row of rows) {
    map.set(row.id, {
      id: `plan_updated:${row.externalId}`,
      type: 'plan_updated',
      occurredAt: row.updatedAt.toISOString(),
      actor: actorFor(
        row.ownerUserId,
        row.createdByUserId,
        ctx.names,
        ctx.externalIds,
      ),
      worktreeId: null,
      sharedPlanId: row.externalId,
      title: row.title,
      shareScope: sharedPlanShareScope(row.ownerType),
      remoteRevisionNumber: row.remoteRevisionNumber,
    });
  }
  return map;
}

async function hydrateRunShared(
  ctx: HydrationContext,
  ids: number[],
): Promise<Map<number, RunSharedFeedItem>> {
  const map = new Map<number, RunSharedFeedItem>();
  if (ids.length === 0) return map;
  const rows = await ctx.gate.run(() =>
    prisma.sharedRun.findMany({
      where: { id: { in: ids }, ...buildOwnerScopeFilter(ctx.scope) },
    }),
  );
  for (const row of rows) {
    map.set(row.id, {
      id: `run_shared:${row.externalId}`,
      type: 'run_shared',
      occurredAt: row.createdAt.toISOString(),
      actor: actorFor(
        row.ownerUserId,
        row.createdByUserId,
        ctx.names,
        ctx.externalIds,
      ),
      worktreeId: null,
      sharedRunId: row.externalId,
      title: row.title,
      shareScope: sharedPlanShareScope(row.ownerType),
      status: row.status,
      turnCount: row.turnCount,
      toolUseCount: row.toolUseCount,
      model: row.model,
      totalCostUsd:
        row.totalCostUsd === null ? null : row.totalCostUsd.toNumber(),
    });
  }
  return map;
}

async function hydrateWorktreeStarted(
  ctx: HydrationContext,
  ids: number[],
): Promise<Map<number, WorktreeStartedFeedItem>> {
  const map = new Map<number, WorktreeStartedFeedItem>();
  if (ids.length === 0) return map;
  const rows = await ctx.gate.run(() =>
    prisma.worktree.findMany({
      where: { id: { in: ids }, ...buildOwnerScopeFilter(ctx.scope) },
      include: {
        workspace: {
          select: {
            name: true,
            trackedBinding: {
              select: {
                trackedWorkspace: {
                  select: {
                    source: true,
                    visibility: true,
                    createdBy: { select: { name: true } },
                  },
                },
              },
            },
          },
        },
      },
    }),
  );
  for (const row of rows) {
    const occurredAt = (row.clientCreatedAt ?? row.createdAt).toISOString();
    const trackedProject = row.workspace.trackedBinding?.trackedWorkspace;
    const workspaceName =
      trackedProject?.source === 'MEMBER' &&
      trackedProject.visibility === 'PRIVATE'
        ? `${trackedProject.createdBy.name ?? 'Member'}'s private project`
        : row.workspace.name;
    map.set(row.id, {
      id: `worktree_started:${row.externalId}`,
      type: 'worktree_started',
      occurredAt,
      actor: actorFor(
        row.ownerUserId,
        row.createdByUserId,
        ctx.names,
        ctx.externalIds,
      ),
      worktreeId: row.externalId,
      branchName: row.branchName,
      workspaceName,
    });
  }
  return map;
}

async function hydrateWorktreeUpdated(
  ctx: HydrationContext,
  ids: number[],
): Promise<Map<number, WorktreeUpdatedFeedItem>> {
  const map = new Map<number, WorktreeUpdatedFeedItem>();
  if (ids.length === 0) return map;
  const rows = await ctx.gate.run(() =>
    prisma.worktree.findMany({
      where: { id: { in: ids }, ...buildOwnerScopeFilter(ctx.scope) },
    }),
  );
  for (const row of rows) {
    if (row.summaryUpdatedAt === null) continue;
    map.set(row.id, {
      id: `worktree_updated:${row.externalId}`,
      type: 'worktree_updated',
      occurredAt: row.summaryUpdatedAt.toISOString(),
      actor: actorFor(
        row.ownerUserId,
        row.createdByUserId,
        ctx.names,
        ctx.externalIds,
      ),
      worktreeId: row.externalId,
      branchName: row.branchName,
      summary: row.summary ?? null,
    });
  }
  return map;
}

async function hydratePipelineRun(
  ctx: HydrationContext,
  ids: number[],
): Promise<Map<number, PipelineRunFeedItem>> {
  const map = new Map<number, PipelineRunFeedItem>();
  if (ids.length === 0) return map;
  const rows = await ctx.gate.run(() =>
    prisma.pipelineRun.findMany({
      where: { id: { in: ids }, ...buildOwnerScopeFilter(ctx.scope) },
      include: { worktree: { select: { externalId: true } } },
    }),
  );
  for (const row of rows) {
    if (row.completedAt === null) continue;
    map.set(row.id, {
      id: `pipeline_run:${row.externalId}`,
      type: 'pipeline_run',
      occurredAt: row.completedAt.toISOString(),
      actor: actorFor(
        row.ownerUserId,
        row.createdByUserId,
        ctx.names,
        ctx.externalIds,
      ),
      worktreeId: row.worktree.externalId,
      pipelineId: row.pipelineId,
      pipelineName: row.pipelineName,
      status: lower(row.status),
      startedAt: row.startedAt.toISOString(),
      completedAt: row.completedAt.toISOString(),
      runDurationMs: row.runDurationMs ?? null,
      jobCount: row.jobCount ?? null,
      stepCount: row.stepCount ?? null,
      agentStepCount: row.agentStepCount ?? null,
      retryCount: row.retryCount ?? null,
    });
  }
  return map;
}

async function hydrateRunFailed(
  ctx: HydrationContext,
  ids: number[],
): Promise<Map<number, RunFailedFeedItem>> {
  const map = new Map<number, RunFailedFeedItem>();
  if (ids.length === 0) return map;
  const rows = await ctx.gate.run(() =>
    prisma.transcriptTurn.findMany({
      where: { id: { in: ids }, ...buildOwnerScopeFilter(ctx.scope) },
      include: { worktree: { select: { externalId: true } } },
    }),
  );
  for (const row of rows) {
    if (row.completedAt === null) continue;
    map.set(row.id, {
      id: `run_failed:${row.externalId}`,
      type: 'run_failed',
      occurredAt: row.completedAt.toISOString(),
      actor: actorFor(
        row.ownerUserId,
        row.createdByUserId,
        ctx.names,
        ctx.externalIds,
      ),
      worktreeId: row.worktree.externalId,
      clientChatId: row.clientChatId ?? null,
      label: row.label,
      status: lower(row.status),
      model: row.model ?? null,
      notificationWorthy: true,
    });
  }
  return map;
}

// ===========================================================================
// agent_session aggregation. Keyed by `worktreeId:clientChatId`.
// ===========================================================================

interface SessionAggregateRaw {
  worktree_id: number | bigint;
  worktree_external_id: string;
  client_chat_id: string;
  turn_count: number | bigint;
  total_cost_usd: string | number | null;
  tool_use_count: number | bigint | null;
  owner_user_id: number | bigint | null;
  created_by_user_id: number | bigint;
}

interface SessionLatestRaw {
  worktree_id: number | bigint;
  client_chat_id: string;
  status: string;
  model: string | null;
}

async function hydrateAgentSessions(
  ctx: HydrationContext,
  sessions: Array<{ worktreeId: number; clientChatId: string }>,
): Promise<Map<string, Omit<AgentSessionFeedItem, 'occurredAt'>>> {
  const map = new Map<string, Omit<AgentSessionFeedItem, 'occurredAt'>>();
  if (sessions.length === 0) return map;

  const pairs = Prisma.join(
    sessions.map((s) => Prisma.sql`(${s.worktreeId}, ${s.clientChatId})`),
  );

  // Aggregate per (worktree_id, client_chat_id) within owner scope and asOf.
  const aggregates = await ctx.gate.run(
    () => prisma.$queryRaw<SessionAggregateRaw[]>`
    SELECT
      t.worktree_id AS worktree_id,
      w.external_id AS worktree_external_id,
      t.client_chat_id AS client_chat_id,
      COUNT(*)::int AS turn_count,
      COALESCE(SUM(t.total_cost_usd), 0)::text AS total_cost_usd,
      COALESCE(SUM(t.tool_use_count), 0)::int AS tool_use_count,
      MIN(t.owner_user_id) AS owner_user_id,
      MIN(t.created_by_user_id) AS created_by_user_id
    FROM transcript_turns t
    JOIN worktrees w ON w.id = t.worktree_id
    WHERE ${ownerPredicate(ctx.scope, 't')}
      AND t.client_chat_id IS NOT NULL
      AND t.completed_at IS NOT NULL
      AND t.completed_at <= ${ctx.asOf}
      AND (t.worktree_id, t.client_chat_id) IN (${pairs})
    GROUP BY t.worktree_id, w.external_id, t.client_chat_id`,
  );

  // Latest status + model per session via DISTINCT ON ordered by completed_at.
  const latest = await ctx.gate.run(
    () => prisma.$queryRaw<SessionLatestRaw[]>`
    SELECT DISTINCT ON (t.worktree_id, t.client_chat_id)
      t.worktree_id AS worktree_id,
      t.client_chat_id AS client_chat_id,
      t.status::text AS status,
      t.model AS model
    FROM transcript_turns t
    WHERE ${ownerPredicate(ctx.scope, 't')}
      AND t.client_chat_id IS NOT NULL
      AND t.completed_at IS NOT NULL
      AND t.completed_at <= ${ctx.asOf}
      AND (t.worktree_id, t.client_chat_id) IN (${pairs})
    ORDER BY t.worktree_id, t.client_chat_id, t.completed_at DESC, t.id DESC`,
  );

  const latestByKey = new Map<string, SessionLatestRaw>();
  for (const row of latest) {
    latestByKey.set(`${Number(row.worktree_id)}:${row.client_chat_id}`, row);
  }

  for (const agg of aggregates) {
    const worktreeId = Number(agg.worktree_id);
    const key = `${worktreeId}:${agg.client_chat_id}`;
    const latestRow = latestByKey.get(key);
    const costNum =
      agg.total_cost_usd === null ? 0 : Number(agg.total_cost_usd);
    const ownerUserId =
      agg.owner_user_id === null ? null : Number(agg.owner_user_id);
    const createdByUserId = Number(agg.created_by_user_id);
    // `occurredAt` is intentionally omitted here: the aggregate query cannot
    // order by the key occurredAt, so the assembler stamps it from the key
    // (the MAX(completed_at) for the session).
    // The map key stays keyed by the internal worktree id (the assembler looks
    // up by the internal FeedKeyRow id), but the wire stable id uses the
    // external worktree UUID so no internal identifier leaks over the API.
    map.set(`${worktreeId}:${agg.client_chat_id}`, {
      id: `session:${agg.worktree_external_id}:${agg.client_chat_id}`,
      type: 'agent_session',
      actor: actorFor(ownerUserId, createdByUserId, ctx.names, ctx.externalIds),
      worktreeId: agg.worktree_external_id,
      clientChatId: agg.client_chat_id,
      turnCount: Number(agg.turn_count),
      latestStatus: latestRow ? lower(latestRow.status) : 'success',
      latestModel: latestRow?.model ?? null,
      totalCostUsd: Number.isFinite(costNum) ? costNum : null,
      toolUseCount:
        agg.tool_use_count === null ? null : Number(agg.tool_use_count),
    });
  }
  return map;
}

// ===========================================================================
// Owner/createdBy user-id pre-resolution for actors.
//
// We need the per-row user ids before we can resolve display names. The key
// rows do not carry user ids, so for non-session branches we resolve them as
// part of the typed hydration (the row already includes owner/createdBy). For
// session branches the aggregate query returns them. To batch name resolution
// up front we run a light id-only pass per type.
// ===========================================================================

async function collectActorUserIds(
  scope: TelemetryRollupScope,
  asOf: Date,
  keys: FeedKeyRow[],
  gate: ConcurrencyGate,
): Promise<number[]> {
  const ownerFilter = buildOwnerScopeFilter(scope);
  const ids = new Set<number>();
  const byType = groupKeys(keys);

  const idQueries: Array<
    Promise<Array<{ ownerUserId: number | null; createdByUserId: number }>>
  > = [];

  if (byType.prIds.length > 0) {
    idQueries.push(
      gate.run(() =>
        prisma.worktreePullRequest.findMany({
          where: { id: { in: byType.prIds }, ...ownerFilter },
          select: { ownerUserId: true, createdByUserId: true },
        }),
      ),
    );
  }
  if (byType.planIds.length > 0) {
    idQueries.push(
      gate.run(() =>
        prisma.plan.findMany({
          where: { id: { in: byType.planIds }, ...ownerFilter },
          select: { ownerUserId: true, createdByUserId: true },
        }),
      ),
    );
  }
  if (byType.sharedPlanIds.length > 0) {
    idQueries.push(
      gate.run(() =>
        prisma.sharedPlan.findMany({
          where: { id: { in: byType.sharedPlanIds }, ...ownerFilter },
          select: { ownerUserId: true, createdByUserId: true },
        }),
      ),
    );
  }
  if (byType.sharedRunIds.length > 0) {
    idQueries.push(
      gate.run(() =>
        prisma.sharedRun.findMany({
          where: { id: { in: byType.sharedRunIds }, ...ownerFilter },
          select: { ownerUserId: true, createdByUserId: true },
        }),
      ),
    );
  }
  if (byType.worktreeIds.length > 0) {
    idQueries.push(
      gate.run(() =>
        prisma.worktree.findMany({
          where: { id: { in: byType.worktreeIds }, ...ownerFilter },
          select: { ownerUserId: true, createdByUserId: true },
        }),
      ),
    );
  }
  if (byType.pipelineRunIds.length > 0) {
    idQueries.push(
      gate.run(() =>
        prisma.pipelineRun.findMany({
          where: { id: { in: byType.pipelineRunIds }, ...ownerFilter },
          select: { ownerUserId: true, createdByUserId: true },
        }),
      ),
    );
  }
  if (byType.turnIds.length > 0) {
    idQueries.push(
      gate.run(() =>
        prisma.transcriptTurn.findMany({
          where: { id: { in: byType.turnIds }, ...ownerFilter },
          select: { ownerUserId: true, createdByUserId: true },
        }),
      ),
    );
  }
  if (byType.sessions.length > 0) {
    idQueries.push(
      gate.run(() =>
        prisma.transcriptTurn.findMany({
          // `ownerFilter` can itself contain an `OR` key (team-members scope is
          // the ORGANIZATION/TEAM ownership union), so it must not share an
          // object literal with the session-pair `OR` — a sibling `OR` would
          // overwrite the spread's `OR` and silently drop owner scoping. Combine
          // both under `AND` so every clause is preserved (defense in depth).
          where: {
            AND: [
              ownerFilter,
              { completedAt: { not: null, lte: asOf } },
              {
                OR: byType.sessions.map((s) => ({
                  worktreeId: s.worktreeId,
                  clientChatId: s.clientChatId,
                })),
              },
            ],
          },
          select: { ownerUserId: true, createdByUserId: true },
          distinct: ['ownerUserId', 'createdByUserId'],
        }),
      ),
    );
  }

  const results = await Promise.all(idQueries);
  for (const rows of results) {
    for (const row of rows) {
      ids.add(row.ownerUserId ?? row.createdByUserId);
    }
  }
  return [...ids];
}

// ===========================================================================
// Key grouping.
// ===========================================================================

interface GroupedKeys {
  prOpenedIds: number[];
  prMergedIds: number[];
  planIds: number[];
  planSharedIds: number[];
  planUpdatedIds: number[];
  runSharedIds: number[];
  worktreeStartedIds: number[];
  worktreeUpdatedIds: number[];
  pipelineRunIds: number[];
  runFailedIds: number[];
  sessions: Array<{ worktreeId: number; clientChatId: string }>;
  // De-duplicated id pools for the actor-id pre-pass.
  prIds: number[];
  worktreeIds: number[];
  turnIds: number[];
  sharedPlanIds: number[];
  sharedRunIds: number[];
}

function groupKeys(keys: FeedKeyRow[]): GroupedKeys {
  const prOpenedIds: number[] = [];
  const prMergedIds: number[] = [];
  const planIds: number[] = [];
  const planSharedIds: number[] = [];
  const planUpdatedIds: number[] = [];
  const runSharedIds: number[] = [];
  const worktreeStartedIds: number[] = [];
  const worktreeUpdatedIds: number[] = [];
  const pipelineRunIds: number[] = [];
  const runFailedIds: number[] = [];
  const sessions: Array<{ worktreeId: number; clientChatId: string }> = [];

  for (const key of keys) {
    switch (key.item_type) {
      case 'pr_opened':
        prOpenedIds.push(key.source_id);
        break;
      case 'pr_merged':
        prMergedIds.push(key.source_id);
        break;
      case 'plan_approved':
        planIds.push(key.source_id);
        break;
      case 'plan_shared':
        planSharedIds.push(key.source_id);
        break;
      case 'plan_updated':
        planUpdatedIds.push(key.source_id);
        break;
      case 'run_shared':
        runSharedIds.push(key.source_id);
        break;
      case 'worktree_started':
        worktreeStartedIds.push(key.source_id);
        break;
      case 'worktree_updated':
        worktreeUpdatedIds.push(key.source_id);
        break;
      case 'pipeline_run':
        pipelineRunIds.push(key.source_id);
        break;
      case 'run_failed':
        runFailedIds.push(key.source_id);
        break;
      case 'agent_session':
        if (key.worktree_id !== null && key.client_chat_id !== null) {
          sessions.push({
            worktreeId: key.worktree_id,
            clientChatId: key.client_chat_id,
          });
        }
        break;
    }
  }

  return {
    prOpenedIds,
    prMergedIds,
    planIds,
    planSharedIds,
    planUpdatedIds,
    runSharedIds,
    worktreeStartedIds,
    worktreeUpdatedIds,
    pipelineRunIds,
    runFailedIds,
    sessions,
    prIds: [...new Set([...prOpenedIds, ...prMergedIds])],
    worktreeIds: [...new Set([...worktreeStartedIds, ...worktreeUpdatedIds])],
    turnIds: [...new Set(runFailedIds)],
    sharedPlanIds: [...new Set([...planSharedIds, ...planUpdatedIds])],
    sharedRunIds: [...new Set(runSharedIds)],
  };
}

// ===========================================================================
// Public entry point.
// ===========================================================================

export async function hydrateFeedItems(
  scope: TelemetryRollupScope,
  asOf: Date,
  keys: FeedKeyRow[],
  gate: ConcurrencyGate = createConcurrencyGate(defaultQueryConcurrency()),
): Promise<FeedItem[]> {
  if (keys.length === 0) {
    return [];
  }

  const grouped = groupKeys(keys);

  // Resolve actor names/externalIds up front so every hydrator shares the maps.
  const actorUserIds = await collectActorUserIds(scope, asOf, keys, gate);
  const { names, externalIds } = await gate.run(() =>
    resolveActors(actorUserIds),
  );

  // When the feed is scoped to a single org, overlay that org's per-member
  // name overrides on top of the global names. FeedActor carries no image
  // (avatars are resolved client-side from the already-override-applied org
  // member map), so this is name-only.
  const overrideOrgId = orgIdForFeedScope(scope);
  if (overrideOrgId !== null) {
    const overrides = await gate.run(() =>
      resolveOrgProfileOverrides(overrideOrgId, actorUserIds),
    );
    for (const [userId, profile] of overrides) {
      names.set(userId, profile.name);
    }
  }

  const ctx: HydrationContext = { scope, asOf, names, externalIds, gate };

  const [
    prOpened,
    prMerged,
    planApproved,
    planShared,
    planUpdated,
    runShared,
    worktreeStarted,
    worktreeUpdated,
    pipelineRun,
    runFailed,
    agentSessions,
  ] = await Promise.all([
    hydratePrOpened(ctx, grouped.prOpenedIds),
    hydratePrMerged(ctx, grouped.prMergedIds),
    hydratePlanApproved(ctx, grouped.planIds),
    hydratePlanShared(ctx, grouped.planSharedIds),
    hydratePlanUpdated(ctx, grouped.planUpdatedIds),
    hydrateRunShared(ctx, grouped.runSharedIds),
    hydrateWorktreeStarted(ctx, grouped.worktreeStartedIds),
    hydrateWorktreeUpdated(ctx, grouped.worktreeUpdatedIds),
    hydratePipelineRun(ctx, grouped.pipelineRunIds),
    hydrateRunFailed(ctx, grouped.runFailedIds),
    hydrateAgentSessions(ctx, grouped.sessions),
  ]);

  const items: FeedItem[] = [];
  for (const key of keys) {
    let item: FeedItem | undefined;
    switch (key.item_type) {
      case 'pr_opened':
        item = prOpened.get(key.source_id);
        break;
      case 'pr_merged':
        item = prMerged.get(key.source_id);
        break;
      case 'plan_approved':
        item = planApproved.get(key.source_id);
        break;
      case 'plan_shared':
        item = planShared.get(key.source_id);
        break;
      case 'plan_updated':
        item = planUpdated.get(key.source_id);
        break;
      case 'run_shared':
        item = runShared.get(key.source_id);
        break;
      case 'worktree_started':
        item = worktreeStarted.get(key.source_id);
        break;
      case 'worktree_updated':
        item = worktreeUpdated.get(key.source_id);
        break;
      case 'pipeline_run':
        item = pipelineRun.get(key.source_id);
        break;
      case 'run_failed':
        item = runFailed.get(key.source_id);
        break;
      case 'agent_session':
        if (key.worktree_id !== null && key.client_chat_id !== null) {
          const session = agentSessions.get(
            `${key.worktree_id}:${key.client_chat_id}`,
          );
          if (session) {
            // The aggregate query cannot order by the key occurredAt, so stamp
            // it from the key (which is the MAX(completed_at) for the session).
            item = { ...session, occurredAt: key.occurred_at.toISOString() };
          }
        }
        break;
    }
    if (item) {
      items.push(item);
    }
  }
  return items;
}
