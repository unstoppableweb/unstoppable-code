import { randomUUID } from 'node:crypto';
import type {
  PlanCommentAnchor,
  PlanCommentAuthorKind,
  SharedPlanDetail,
  WirePlanComment,
  WirePlanCommentThread,
} from '@canopy/protocol/plans';
import { prisma } from '@/lib/prisma';
import { isUuid } from '@/lib/uuid';
import type { CurrentCanopyApiUser } from '@/lib/canopy-api-auth';
import {
  canCommentOnSharedResource,
  existingSharedResourceOwnerOrg,
} from '@/lib/shared-resources/shared-resource-auth';
import { feedScopeFromOwner } from '@/lib/feed/feed-publish';
import { publishPlanDetailEvent } from './plan-realtime-publish';
import { Prisma } from '../../../generated/client';
import type { ToolReceiptHook } from '@/lib/mcp-server/tool-receipts';
import {
  SHARED_PLAN_INCLUDE,
  toSharedPlanDetail,
  type SharedPlanRecord,
} from './plan-api';
import {
  MAX_COMMENTS_PER_THREAD,
  MAX_COMMENT_THREADS,
} from './plan-comment-limits';
import { PlanParseError, PlanServiceError } from './plan-errors';

const MAX_COMMENT_BODY_LENGTH = 16_384;
// Anchor text fields are stored verbatim as JSONB and travel on every desktop
// pull, so bound them. Generous enough not to reject a real anchored block.
const MAX_ANCHOR_TEXT_LENGTH = 32_768;
const MAX_ANCHOR_ID_LENGTH = 256;
const MAX_HEADING_PATH_ENTRIES = 64;
const MAX_HEADING_PATH_ENTRY_LENGTH = 1024;

type DbAuthorKind = 'USER' | 'AGENT' | 'REMOTE';
type DbThreadStatus = 'OPEN' | 'RESOLVED';
type DbAnchorState = 'MATCHED' | 'OUTDATED';

function toDbAuthorKind(author: PlanCommentAuthorKind): DbAuthorKind {
  switch (author) {
    case 'user':
      return 'USER';
    case 'agent':
      return 'AGENT';
    case 'remote':
      return 'REMOTE';
  }
}

function toDbThreadStatus(
  status: WirePlanCommentThread['status'],
): DbThreadStatus {
  return status === 'resolved' ? 'RESOLVED' : 'OPEN';
}

function toDbAnchorState(
  state: WirePlanCommentThread['anchorState'],
): DbAnchorState {
  return state === 'outdated' ? 'OUTDATED' : 'MATCHED';
}

/** Convert a wire anchor into a plain JSON object suitable for Prisma storage. */
function toAnchorJson(anchor: PlanCommentAnchor): Prisma.InputJsonValue {
  const json: Record<string, Prisma.InputJsonValue> = { quote: anchor.quote };
  if (anchor.renderedText !== undefined)
    json.renderedText = anchor.renderedText;
  if (anchor.lineStart !== undefined) json.lineStart = anchor.lineStart;
  if (anchor.lineEnd !== undefined) json.lineEnd = anchor.lineEnd;
  if (anchor.planNodeId !== undefined) json.planNodeId = anchor.planNodeId;
  if (anchor.headingPath !== undefined) {
    json.headingPath = [...anchor.headingPath];
  }
  if (anchor.unanchored !== undefined) json.unanchored = anchor.unanchored;
  if (anchor.source !== undefined) json.source = anchor.source;
  if (anchor.diagramKind !== undefined) json.diagramKind = anchor.diagramKind;
  return json;
}

// ---------------------------------------------------------------------------
// Inbound merge (desktop push → server).
// ---------------------------------------------------------------------------

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseAnchorText(value: string, fieldName: string): string {
  if (value.length > MAX_ANCHOR_TEXT_LENGTH) {
    throw new PlanParseError(`comment anchor ${fieldName} is too large`);
  }
  return value;
}

function parseCommentAnchor(value: unknown): PlanCommentAnchor {
  if (!isRecord(value)) {
    return { quote: '', unanchored: true };
  }
  const quote =
    typeof value.quote === 'string'
      ? parseAnchorText(value.quote, 'quote')
      : '';
  const anchor: PlanCommentAnchor = { quote };
  if (typeof value.renderedText === 'string')
    anchor.renderedText = parseAnchorText(value.renderedText, 'renderedText');
  if (typeof value.lineStart === 'number') anchor.lineStart = value.lineStart;
  if (typeof value.lineEnd === 'number') anchor.lineEnd = value.lineEnd;
  if (typeof value.planNodeId === 'string') {
    if (value.planNodeId.length > MAX_ANCHOR_ID_LENGTH) {
      throw new PlanParseError('comment anchor planNodeId is too large');
    }
    anchor.planNodeId = value.planNodeId;
  }
  if (
    Array.isArray(value.headingPath) &&
    value.headingPath.every((entry) => typeof entry === 'string')
  ) {
    if (value.headingPath.length > MAX_HEADING_PATH_ENTRIES) {
      throw new PlanParseError(
        'comment anchor headingPath has too many entries',
      );
    }
    if (
      value.headingPath.some(
        (entry) => entry.length > MAX_HEADING_PATH_ENTRY_LENGTH,
      )
    ) {
      throw new PlanParseError('comment anchor headingPath entry is too large');
    }
    anchor.headingPath = value.headingPath;
  }
  if (typeof value.unanchored === 'boolean')
    anchor.unanchored = value.unanchored;
  if (value.source === 'document' || value.source === 'diagram')
    anchor.source = value.source;
  if (
    value.diagramKind === 'sequence' ||
    value.diagramKind === 'logicDiff' ||
    value.diagramKind === 'dataModelDiff'
  ) {
    anchor.diagramKind = value.diagramKind;
  }
  return anchor;
}

function parseAuthorKind(value: unknown): PlanCommentAuthorKind {
  if (value === 'user' || value === 'agent' || value === 'remote') {
    return value;
  }
  throw new PlanParseError(
    'comment author must be one of: user, agent, remote',
  );
}

function parseCommentBody(value: unknown): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new PlanParseError('comment body must be a non-empty string');
  }
  if (value.length > MAX_COMMENT_BODY_LENGTH) {
    throw new PlanParseError('comment body is too large');
  }
  return value;
}

function parseClientId(value: unknown, fieldName: string): string {
  if (typeof value !== 'string' || value.length === 0 || value.length > 128) {
    throw new PlanParseError(`${fieldName} must be a string of 1-128 chars`);
  }
  return value;
}

function parseWireComment(value: unknown): WirePlanComment {
  if (!isRecord(value)) {
    throw new PlanParseError(
      'commentThreads[].comments entries must be objects',
    );
  }
  const author = parseAuthorKind(value.author);
  const comment: WirePlanComment = {
    id: parseClientId(value.id, 'comment id'),
    author,
    body: parseCommentBody(value.body),
    createdAt:
      typeof value.createdAt === 'string'
        ? value.createdAt
        : new Date(0).toISOString(),
  };
  if (author === 'remote' && isRecord(value.remoteAuthor)) {
    const userId = value.remoteAuthor.userId;
    const displayName = value.remoteAuthor.displayName;
    comment.remoteAuthor = {
      userId: typeof userId === 'string' ? userId : '',
      displayName: typeof displayName === 'string' ? displayName : null,
    };
  }
  return comment;
}

function parseWireThread(value: unknown): WirePlanCommentThread {
  if (!isRecord(value)) {
    throw new PlanParseError('commentThreads entries must be objects');
  }
  const comments = Array.isArray(value.comments) ? value.comments : [];
  if (comments.length > MAX_COMMENTS_PER_THREAD) {
    throw new PlanParseError('comment thread has too many comments');
  }
  return {
    id: parseClientId(value.id, 'thread id'),
    status: value.status === 'resolved' ? 'resolved' : 'open',
    createdAt:
      typeof value.createdAt === 'string'
        ? value.createdAt
        : new Date(0).toISOString(),
    anchor: parseCommentAnchor(value.anchor),
    anchorState: value.anchorState === 'outdated' ? 'outdated' : 'matched',
    comments: comments.map(parseWireComment),
  };
}

/**
 * Parse the optional `commentThreads` field of a create/update request the
 * owner's desktop pushes. Returns `undefined` when absent so callers can skip
 * the merge entirely.
 */
export function parseInboundCommentThreads(
  value: unknown,
): WirePlanCommentThread[] | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (!Array.isArray(value)) {
    throw new PlanParseError('commentThreads must be an array');
  }
  if (value.length > MAX_COMMENT_THREADS) {
    throw new PlanParseError('commentThreads payload is too large');
  }
  return value.map(parseWireThread);
}

/**
 * Merge the owner's locally-authored comment threads into the server store
 * (CAN-393). Threads are upserted by `(planId, clientThreadId)`; comments are
 * created if absent by `(threadId, clientCommentId)` and NEVER overwritten, so
 * web-authored teammate comments are preserved untouched. Live status-race
 * reconciliation is deferred to CAN-394.
 */
export async function syncInboundCommentThreads(
  tx: Prisma.TransactionClient,
  planId: number,
  ownerUserId: number,
  threads: WirePlanCommentThread[],
): Promise<void> {
  if (threads.length === 0) {
    return;
  }

  // Resolve any remote author identities (external UUID → internal id) once.
  const remoteExternalIds = Array.from(
    new Set(
      threads
        .flatMap((thread) => thread.comments)
        .map((comment) =>
          comment.author === 'remote'
            ? comment.remoteAuthor?.userId
            : undefined,
        )
        .filter(
          (value): value is string =>
            typeof value === 'string' && value.length > 0,
        ),
    ),
  );
  const remoteUsers = remoteExternalIds.length
    ? await tx.user.findMany({
        where: { externalId: { in: remoteExternalIds } },
        select: { id: true, externalId: true },
      })
    : [];
  const remoteUserIdByExternalId = new Map(
    remoteUsers.map((entry) => [entry.externalId, entry.id]),
  );

  for (const thread of threads) {
    const stored = await tx.sharedPlanCommentThread.upsert({
      where: {
        planId_clientThreadId: { planId, clientThreadId: thread.id },
      },
      create: {
        clientThreadId: thread.id,
        status: toDbThreadStatus(thread.status),
        anchor: toAnchorJson(thread.anchor),
        anchorState: toDbAnchorState(thread.anchorState),
        plan: { connect: { id: planId } },
      },
      update: {
        // The desktop owns anchor matching against plan content, so it stays
        // authoritative for the anchor + state. Comments are never deleted.
        status: toDbThreadStatus(thread.status),
        anchor: toAnchorJson(thread.anchor),
        anchorState: toDbAnchorState(thread.anchorState),
      },
      select: { id: true },
    });

    for (const comment of thread.comments) {
      const authorUserId =
        comment.author === 'user'
          ? ownerUserId
          : comment.author === 'remote' && comment.remoteAuthor
            ? (remoteUserIdByExternalId.get(comment.remoteAuthor.userId) ??
              null)
            : null;
      await tx.sharedPlanComment.upsert({
        where: {
          threadId_clientCommentId: {
            threadId: stored.id,
            clientCommentId: comment.id,
          },
        },
        create: {
          clientCommentId: comment.id,
          authorKind: toDbAuthorKind(comment.author),
          body: comment.body,
          thread: { connect: { id: stored.id } },
          ...(authorUserId != null
            ? { authorUser: { connect: { id: authorUserId } } }
            : {}),
        },
        // Never clobber an existing comment (it may be a teammate's).
        update: {},
      });
    }
  }
}

// ---------------------------------------------------------------------------
// Web write surface (teammate authors / replies / resolves from the browser).
// ---------------------------------------------------------------------------

/**
 * Resolve a plan the caller may comment on. This is the single funnel all
 * three web comment mutations (`createPlanCommentThread` /
 * `replyToPlanCommentThread` / `setPlanCommentThreadStatus`) go through. A
 * caller without comment access gets the uniform 404.
 */
async function loadCommentablePlan(
  user: CurrentCanopyApiUser,
  planId: string,
): Promise<SharedPlanRecord> {
  if (!isUuid(planId)) {
    throw new PlanServiceError(404, 'Plan not found');
  }
  const plan = await prisma.sharedPlan.findUnique({
    where: { externalId: planId },
    include: SHARED_PLAN_INCLUDE,
  });
  if (!plan || !canCommentOnSharedResource(user, plan)) {
    throw new PlanServiceError(404, 'Plan not found');
  }

  const ownerOrg = existingSharedResourceOwnerOrg(plan);
  if (ownerOrg.kind === 'unresolvable') {
    // Fail CLOSED on a row we cannot classify, matching every other
    // stored-owner path; the uniform 404 keeps the refusal indistinguishable
    // from an unreadable plan.
    throw new PlanServiceError(404, 'Plan not found');
  }

  return plan;
}

async function reloadDetail(
  user: CurrentCanopyApiUser,
  planExternalId: string,
): Promise<SharedPlanDetail> {
  const plan = await prisma.sharedPlan.findUnique({
    where: { externalId: planExternalId },
    include: SHARED_PLAN_INCLUDE,
  });
  if (!plan) {
    throw new PlanServiceError(404, 'Plan not found');
  }
  return toSharedPlanDetail(plan, user);
}

/**
 * Reload the detail and publish a post-commit `plan.detail` signal so any other
 * open viewer (web teammate or the owner's desktop) refetches. Best-effort:
 * `publishPlanDetailEvent` never throws, so a comment write is never affected.
 */
async function reloadDetailAndPublish(
  user: CurrentCanopyApiUser,
  plan: SharedPlanRecord,
): Promise<SharedPlanDetail> {
  const detail = await reloadDetail(user, plan.externalId);
  await publishPlanDetailEvent(
    feedScopeFromOwner(plan),
    plan.externalId,
    detail.remoteRevisionNumber,
  );
  return detail;
}

export interface CreateCommentThreadInput {
  body: unknown;
  anchor?: unknown;
}

export interface CreatePlanCommentThreadOptions {
  /** Settle a tool receipt in the transaction that creates the thread. */
  onCommit?: ToolReceiptHook;
  /** Refuse the write if the plan no longer belongs to this organization. */
  expectedOwnerOrganizationId?: string | null;
}

export interface SetPlanCommentThreadStatusOptions {
  /** Refuse the write if the plan no longer belongs to this organization. */
  expectedOwnerOrganizationId?: string | null;
}

async function assertPlanOwnerOrganizationUnchanged(
  tx: Prisma.TransactionClient,
  planId: number,
  expectedOwnerOrganizationId: string | null,
): Promise<void> {
  const rows = await tx.$queryRaw<
    { ownerOrganizationExternalId: string | null }[]
  >`
    SELECT CASE
      WHEN plan.owner_type = 'ORGANIZATION' THEN owner_org.external_id
      WHEN plan.owner_type = 'TEAM' THEN team_org.external_id
      ELSE NULL
    END AS "ownerOrganizationExternalId"
    FROM shared_plans AS plan
    LEFT JOIN organizations AS owner_org
      ON owner_org.id = plan.owner_organization_id
    LEFT JOIN organization_teams AS owner_team
      ON owner_team.id = plan.owner_organization_team_id
    LEFT JOIN organizations AS team_org
      ON team_org.id = owner_team.organization_id
    WHERE plan.id = ${planId}
    FOR UPDATE OF plan
  `;
  if (rows[0]?.ownerOrganizationExternalId !== expectedOwnerOrganizationId) {
    throw new PlanServiceError(404, 'Plan not found');
  }
}

/** Author a new comment thread on a plan from the web (CAN-393). */
export async function createPlanCommentThread(
  user: CurrentCanopyApiUser,
  planId: string,
  input: CreateCommentThreadInput,
  options: CreatePlanCommentThreadOptions = {},
): Promise<SharedPlanDetail> {
  const plan = await loadCommentablePlan(user, planId);
  const body = parseCommentBody(input.body);
  const anchor: PlanCommentAnchor =
    input.anchor === undefined
      ? { quote: '', unanchored: true }
      : parseCommentAnchor(input.anchor);

  // Bound the number of threads a reader can add to a plan (mirrors the
  // desktop-push cap), so a teammate cannot flood the owner's local store.
  const threadCount = await prisma.sharedPlanCommentThread.count({
    where: { planId: plan.id },
  });
  if (threadCount >= MAX_COMMENT_THREADS) {
    throw new PlanServiceError(
      429,
      'This plan has reached the maximum number of comment threads',
    );
  }

  const data = {
    clientThreadId: `web:${randomUUID()}`,
    status: 'OPEN' as const,
    anchor: toAnchorJson(anchor),
    anchorState: 'MATCHED' as const,
    plan: { connect: { id: plan.id } },
    comments: {
      create: {
        clientCommentId: `web:${randomUUID()}`,
        authorKind: 'REMOTE' as const,
        body,
        authorUser: { connect: { id: user.id } },
      },
    },
  };

  if (
    options.onCommit === undefined &&
    options.expectedOwnerOrganizationId === undefined
  ) {
    await prisma.sharedPlanCommentThread.create({ data });
  } else {
    await prisma.$transaction(async (tx) => {
      if (options.expectedOwnerOrganizationId !== undefined) {
        await assertPlanOwnerOrganizationUnchanged(
          tx,
          plan.id,
          options.expectedOwnerOrganizationId,
        );
      }
      const created = await tx.sharedPlanCommentThread.create({
        data,
        select: { externalId: true },
      });
      await options.onCommit?.(tx, {
        kind: 'work_comment_thread',
        externalId: created.externalId,
      });
    });
  }

  return reloadDetailAndPublish(user, plan);
}

/** Reply to an existing comment thread from the web (CAN-393). */
export async function replyToPlanCommentThread(
  user: CurrentCanopyApiUser,
  planId: string,
  clientThreadId: string,
  body: unknown,
): Promise<SharedPlanDetail> {
  const plan = await loadCommentablePlan(user, planId);
  const parsedBody = parseCommentBody(body);
  const thread = await prisma.sharedPlanCommentThread.findUnique({
    where: { planId_clientThreadId: { planId: plan.id, clientThreadId } },
    select: { id: true, _count: { select: { comments: true } } },
  });
  if (!thread) {
    throw new PlanServiceError(404, 'Comment thread not found');
  }
  if (thread._count.comments >= MAX_COMMENTS_PER_THREAD) {
    throw new PlanServiceError(
      429,
      'This thread has reached the maximum number of comments',
    );
  }

  await prisma.sharedPlanComment.create({
    data: {
      clientCommentId: `web:${randomUUID()}`,
      authorKind: 'REMOTE',
      body: parsedBody,
      thread: { connect: { id: thread.id } },
      authorUser: { connect: { id: user.id } },
    },
  });

  return reloadDetailAndPublish(user, plan);
}

/** Open or resolve a comment thread from the web (CAN-393). */
export async function setPlanCommentThreadStatus(
  user: CurrentCanopyApiUser,
  planId: string,
  clientThreadId: string,
  status: 'open' | 'resolved',
  options: SetPlanCommentThreadStatusOptions = {},
): Promise<SharedPlanDetail> {
  const plan = await loadCommentablePlan(user, planId);
  const expectedOwnerOrganizationId = options.expectedOwnerOrganizationId;
  const update = (tx: Prisma.TransactionClient) =>
    tx.sharedPlanCommentThread.updateMany({
      where: { planId: plan.id, clientThreadId },
      data: { status: toDbThreadStatus(status) },
    });
  const result =
    expectedOwnerOrganizationId === undefined
      ? await prisma.sharedPlanCommentThread.updateMany({
          where: { planId: plan.id, clientThreadId },
          data: { status: toDbThreadStatus(status) },
        })
      : await prisma.$transaction(async (tx) => {
          await assertPlanOwnerOrganizationUnchanged(
            tx,
            plan.id,
            expectedOwnerOrganizationId,
          );
          return update(tx);
        });
  if (result.count === 0) {
    throw new PlanServiceError(404, 'Comment thread not found');
  }
  return reloadDetailAndPublish(user, plan);
}
