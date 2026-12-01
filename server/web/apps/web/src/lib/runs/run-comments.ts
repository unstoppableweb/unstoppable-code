// ---------------------------------------------------------------------------
// Shared-run comment write surface (CAN-397).
//
// Mirrors `plan-comments.ts`, minus the inbound-merge half: run comments are
// ALWAYS server-authored by an authenticated principal. The desktop posts to
// these same functions over REST rather than keeping a local comment store, so
// there is no merge algorithm, no author-kind enum, and no desktop-authoritative
// anchor state.
//
// Authorization is uniform-404 on every path (`canCommentOnSharedResource`),
// never 403, so run existence is never leaked to a non-member.
// ---------------------------------------------------------------------------

import { randomUUID } from 'node:crypto';
import type {
  SharedRunCommentAnchor,
  SharedRunCommentThreadStatus,
  SharedRunDetail,
} from '@canopy/protocol/runs';
import type { Prisma } from '../../../generated/client';
import { prisma } from '@/lib/prisma';
import {
  isWriteConflict,
  runSerializableWrite,
} from '@/lib/prisma-serializable';
import { isUuid } from '@/lib/uuid';
import type { CurrentCanopyApiUser } from '@/lib/canopy-api-auth';
import {
  canCommentOnSharedResource,
  existingSharedResourceOwnerOrg,
} from '@/lib/shared-resources/shared-resource-auth';
import { feedScopeFromOwner } from '@/lib/feed/feed-publish';
import type { TelemetryEnv } from '@/lib/telemetry/secret-encryption';
import { publishRunDetailEvent } from './run-realtime-publish';
import { getSharedRunForViewer } from './run-service';
import {
  MAX_SHARED_RUN_COMMENT_ANCHOR_MESSAGE_ID_LENGTH,
  MAX_SHARED_RUN_COMMENTS_PER_THREAD,
  MAX_SHARED_RUN_COMMENT_BODY_LENGTH,
  MAX_SHARED_RUN_COMMENT_THREADS,
} from './run-comment-limits';
import { RunParseError, RunServiceError } from './run-errors';
import type { ToolReceiptHook } from '@/lib/mcp-server/tool-receipts';

/** The columns a comment mutation needs off the run row. */
interface CommentableRunRecord {
  id: number;
  externalId: string;
  ownerType: 'USER' | 'TEAM' | 'ORGANIZATION';
  ownerUserId: number | null;
  ownerOrganizationTeamId: number | null;
  ownerOrganizationId: number | null;
  createdByUserId: number;
  // Joined so the `teams` gate can key off the run's EXISTING owner org rather
  // than a requested one — comment writes never carry an owner in the body.
  ownerOrganizationTeam: {
    organizationId: number | null;
    organization: { externalId: string } | null;
  } | null;
  ownerOrganization: { externalId: string } | null;
}

const COMMENTABLE_RUN_SELECT = {
  id: true,
  externalId: true,
  ownerType: true,
  ownerUserId: true,
  ownerOrganizationTeamId: true,
  ownerOrganizationId: true,
  createdByUserId: true,
  ownerOrganizationTeam: {
    select: {
      organizationId: true,
      organization: { select: { externalId: true } },
    },
  },
  ownerOrganization: { select: { externalId: true } },
} as const;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Parse a comment route's raw request text into a JSON object. Lives in the
 * service (not the routes) so both comment routes share one contract and the
 * handlers stay thin transport adapters.
 */
export function parseRunCommentJsonBody(
  bodyText: string,
): Record<string, unknown> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(bodyText);
  } catch {
    throw new RunParseError('Request body must be valid JSON');
  }
  if (!isRecord(parsed)) {
    throw new RunParseError('Request body must be a JSON object');
  }
  return parsed;
}

export function parseRunCommentBody(value: unknown): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new RunParseError('comment body must be a non-empty string');
  }
  if (value.length > MAX_SHARED_RUN_COMMENT_BODY_LENGTH) {
    throw new RunParseError('comment body is too large');
  }
  return value;
}

/**
 * Parse an inbound anchor. Absent → the whole-run anchor. A `message` anchor
 * carries an OPAQUE `messageId` that is only length-checked here; whether it
 * still resolves is decided at read time (`anchorState`).
 */
export function parseRunCommentAnchor(value: unknown): SharedRunCommentAnchor {
  if (value === undefined || value === null) {
    return { kind: 'run' };
  }
  if (!isRecord(value)) {
    throw new RunParseError('comment anchor must be an object');
  }
  if (value.kind === 'run') {
    return { kind: 'run' };
  }
  if (value.kind === 'message') {
    const messageId = value.messageId;
    if (typeof messageId !== 'string' || messageId.length === 0) {
      throw new RunParseError(
        'comment anchor messageId must be a non-empty string',
      );
    }
    if (messageId.length > MAX_SHARED_RUN_COMMENT_ANCHOR_MESSAGE_ID_LENGTH) {
      throw new RunParseError('comment anchor messageId is too large');
    }
    return { kind: 'message', messageId };
  }
  throw new RunParseError("comment anchor kind must be 'run' or 'message'");
}

export function parseRunCommentThreadStatus(
  value: unknown,
): SharedRunCommentThreadStatus {
  if (value === 'open' || value === 'resolved') {
    return value;
  }
  throw new RunParseError("comment thread status must be 'open' or 'resolved'");
}

function toAnchorJson(anchor: SharedRunCommentAnchor): Record<string, string> {
  return anchor.kind === 'message'
    ? { kind: 'message', messageId: anchor.messageId }
    : { kind: 'run' };
}

/**
 * Resolve a run the caller may comment on. Anything that is not a readable run
 * — bad id, missing row, non-member — is a uniform 404, never a 403, so run
 * existence never leaks. Commenting requires read access only; it deliberately
 * does NOT imply `canMutateSharedResource` (a commenter cannot mutate the run).

 */
export async function loadCommentableRun(
  user: CurrentCanopyApiUser,
  runId: string,
): Promise<CommentableRunRecord> {
  if (!isUuid(runId)) {
    throw new RunServiceError(404, 'Run not found');
  }
  const run = await prisma.sharedRun.findUnique({
    where: { externalId: runId },
    select: COMMENTABLE_RUN_SELECT,
  });
  if (!run || !canCommentOnSharedResource(user, run)) {
    throw new RunServiceError(404, 'Run not found');
  }

  const ownerOrg = existingSharedResourceOwnerOrg(run);
  if (ownerOrg.kind === 'unresolvable') {
    // Fail CLOSED on a row we cannot classify, matching every other
    // stored-owner path; the uniform 404 keeps the refusal indistinguishable
    // from an unreadable run.
    throw new RunServiceError(404, 'Run not found');
  }

  return run;
}

/**
 * Bump the run's comment revision, reload the authoritative detail, and publish
 * a post-commit `run.detail` signal so other open viewers (and the owner's
 * desktop poll) converge. `commentRevision` is deliberately separate from
 * `updatedAt`: `updatedAt` is the consent snapshot bound, and bumping it would
 * silently widen the set of turns a viewer can see.
 *
 * Publishing is best-effort (`publishRunDetailEvent` never throws), so a comment
 * write is never failed by the realtime path.
 *
 * The bump deliberately sits OUTSIDE the capped-insert transaction: it is a
 * single atomic `increment`, and holding the serializable lock across it would
 * widen the conflict window for every concurrent commenter. Accepted risk of
 * that split: if the insert commits and this increment then fails transiently,
 * the comment exists but is not yet announced — both the desktop poll and the
 * `run.detail` signal key off the revision. It self-heals on the next mutation
 * to the same run (the increment is not per-comment, so a later bump exposes
 * the earlier comment), and the comment is visible immediately to anyone who
 * opens the run, so no comment is ever lost.
 */
async function bumpRevisionAndReload(
  user: CurrentCanopyApiUser,
  run: CommentableRunRecord,
  env?: TelemetryEnv,
): Promise<SharedRunDetail> {
  const updated = await prisma.sharedRun.update({
    where: { id: run.id },
    data: { commentRevision: { increment: 1 } },
    select: { commentRevision: true },
  });
  const detail = await getSharedRunForViewer(user, run.externalId, env);
  // Belt and braces: `publishRunDetailEvent` swallows its own errors, and this
  // catch keeps that guarantee local — a realtime hiccup must never turn a
  // committed comment into a failed request.
  await publishRunDetailEvent(
    feedScopeFromOwner(run),
    run.externalId,
    updated.commentRevision,
  ).catch(() => undefined);
  return detail;
}

/**
 * Run a capped comment insert under serializable isolation, so the cap check
 * and the insert cannot be interleaved by a concurrent writer.
 *
 * A write conflict is retried a few times, then surfaces as a retryable 409
 * rather than a 500. `RunServiceError`s thrown inside the callback (cap
 * reached, thread missing) propagate unchanged, roll the transaction back, and
 * are never retried — they are deterministic outcomes, not contention.
 */
async function runCappedCommentWrite<T>(
  write: (tx: Prisma.TransactionClient) => Promise<T>,
): Promise<T> {
  try {
    return await runSerializableWrite(write);
  } catch (error) {
    if (isWriteConflict(error)) {
      throw new RunServiceError(
        409,
        'Another comment was posted at the same time. Please try again.',
      );
    }
    throw error;
  }
}

export interface CreateRunCommentThreadInput {
  body: unknown;
  anchor?: unknown;
}

export interface CreateRunCommentThreadOptions {
  /** Settle a tool receipt in the serializable transaction that creates the thread. */
  onCommit?: ToolReceiptHook;
  /** Refuse the write if the run no longer belongs to this organization. */
  expectedOwnerOrganizationId?: string | null;
}

export interface SetRunCommentThreadStatusOptions {
  /** Refuse the write if the run no longer belongs to this organization. */
  expectedOwnerOrganizationId?: string | null;
}

async function assertRunOwnerOrganizationUnchanged(
  tx: Prisma.TransactionClient,
  runId: number,
  expectedOwnerOrganizationId: string | null,
): Promise<void> {
  const rows = await tx.$queryRaw<
    { ownerOrganizationExternalId: string | null }[]
  >`
    SELECT CASE
      WHEN run.owner_type = 'ORGANIZATION' THEN owner_org.external_id
      WHEN run.owner_type = 'TEAM' THEN team_org.external_id
      ELSE NULL
    END AS "ownerOrganizationExternalId"
    FROM shared_runs AS run
    LEFT JOIN organizations AS owner_org
      ON owner_org.id = run.owner_organization_id
    LEFT JOIN organization_teams AS owner_team
      ON owner_team.id = run.owner_organization_team_id
    LEFT JOIN organizations AS team_org
      ON team_org.id = owner_team.organization_id
    WHERE run.id = ${runId}
    FOR UPDATE OF run
  `;
  if (rows[0]?.ownerOrganizationExternalId !== expectedOwnerOrganizationId) {
    throw new RunServiceError(404, 'Run not found');
  }
}

/** Author a new comment thread on a run (whole-run or message-anchored). */
export async function createRunCommentThread(
  user: CurrentCanopyApiUser,
  runId: string,
  input: CreateRunCommentThreadInput,
  env?: TelemetryEnv,
  options: CreateRunCommentThreadOptions = {},
): Promise<SharedRunDetail> {
  const run = await loadCommentableRun(user, runId);
  const body = parseRunCommentBody(input.body);
  const anchor = parseRunCommentAnchor(input.anchor);

  // Bound the number of threads any reader can add to a run so a single
  // commenter cannot flood the run (and the owner's desktop poll).
  //
  // Counted and inserted in ONE serializable transaction: as a plain
  // count-then-create, two concurrent writers could both observe `MAX - 1` and
  // both insert, so the cap was advisory rather than enforced.
  await runCappedCommentWrite(async (tx) => {
    if (options.expectedOwnerOrganizationId !== undefined) {
      await assertRunOwnerOrganizationUnchanged(
        tx,
        run.id,
        options.expectedOwnerOrganizationId,
      );
    }
    const threadCount = await tx.sharedRunCommentThread.count({
      where: { runId: run.id },
    });
    if (threadCount >= MAX_SHARED_RUN_COMMENT_THREADS) {
      throw new RunServiceError(
        429,
        'This run has reached the maximum number of comment threads',
      );
    }

    const created = await tx.sharedRunCommentThread.create({
      data: {
        clientThreadId: `web:${randomUUID()}`,
        status: 'OPEN',
        anchor: toAnchorJson(anchor),
        // Reconciled on every read against the assembled transcript; the stored
        // value is only the last-known state.
        anchorState: 'MATCHED',
        run: { connect: { id: run.id } },
        comments: {
          create: {
            clientCommentId: `web:${randomUUID()}`,
            body,
            authorUser: { connect: { id: user.id } },
          },
        },
      },
      select: { externalId: true },
    });
    await options.onCommit?.(tx, {
      kind: 'work_comment_thread',
      externalId: created.externalId,
    });
  });

  return bumpRevisionAndReload(user, run, env);
}

/** Reply to an existing comment thread on a run. */
export async function replyToRunCommentThread(
  user: CurrentCanopyApiUser,
  runId: string,
  clientThreadId: string,
  body: unknown,
  env?: TelemetryEnv,
): Promise<SharedRunDetail> {
  const run = await loadCommentableRun(user, runId);
  const parsedBody = parseRunCommentBody(body);

  // Same serializable count-and-insert as the thread cap above: a plain
  // check-then-act let concurrent replies push a thread past its comment cap.
  await runCappedCommentWrite(async (tx) => {
    const thread = await tx.sharedRunCommentThread.findUnique({
      where: { runId_clientThreadId: { runId: run.id, clientThreadId } },
      select: { id: true, _count: { select: { comments: true } } },
    });
    if (!thread) {
      throw new RunServiceError(404, 'Comment thread not found');
    }
    if (thread._count.comments >= MAX_SHARED_RUN_COMMENTS_PER_THREAD) {
      throw new RunServiceError(
        429,
        'This thread has reached the maximum number of comments',
      );
    }

    await tx.sharedRunComment.create({
      data: {
        clientCommentId: `web:${randomUUID()}`,
        body: parsedBody,
        thread: { connect: { id: thread.id } },
        authorUser: { connect: { id: user.id } },
      },
    });
  });

  return bumpRevisionAndReload(user, run, env);
}

/** Open or resolve a comment thread on a run. */
export async function setRunCommentThreadStatus(
  user: CurrentCanopyApiUser,
  runId: string,
  clientThreadId: string,
  status: SharedRunCommentThreadStatus,
  env?: TelemetryEnv,
  options: SetRunCommentThreadStatusOptions = {},
): Promise<SharedRunDetail> {
  const run = await loadCommentableRun(user, runId);
  const expectedOwnerOrganizationId = options.expectedOwnerOrganizationId;
  // Scoped by `runId` so a thread id from another run can never be flipped.
  const update = (tx: Prisma.TransactionClient) =>
    tx.sharedRunCommentThread.updateMany({
      where: { runId: run.id, clientThreadId },
      data: { status: status === 'resolved' ? 'RESOLVED' : 'OPEN' },
    });
  const result =
    expectedOwnerOrganizationId === undefined
      ? await prisma.sharedRunCommentThread.updateMany({
          where: { runId: run.id, clientThreadId },
          data: { status: status === 'resolved' ? 'RESOLVED' : 'OPEN' },
        })
      : await runCappedCommentWrite(async (tx) => {
          await assertRunOwnerOrganizationUnchanged(
            tx,
            run.id,
            expectedOwnerOrganizationId,
          );
          return update(tx);
        });
  if (result.count === 0) {
    throw new RunServiceError(404, 'Comment thread not found');
  }
  return bumpRevisionAndReload(user, run, env);
}
