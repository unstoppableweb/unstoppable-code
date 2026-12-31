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

interface CommentableRunRecord {
  id: number;
  externalId: string;
  ownerType: 'USER' | 'TEAM' | 'ORGANIZATION';
  ownerUserId: number | null;
  ownerOrganizationTeamId: number | null;
  ownerOrganizationId: number | null;
  createdByUserId: number;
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
    throw new RunServiceError(404, 'Run not found');
  }

  return run;
}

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
  await publishRunDetailEvent(
    feedScopeFromOwner(run),
    run.externalId,
    updated.commentRevision,
  ).catch(() => undefined);
  return detail;
}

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
  onCommit?: ToolReceiptHook;
  expectedOwnerOrganizationId?: string | null;
}

export interface SetRunCommentThreadStatusOptions {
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

export async function replyToRunCommentThread(
  user: CurrentCanopyApiUser,
  runId: string,
  clientThreadId: string,
  body: unknown,
  env?: TelemetryEnv,
): Promise<SharedRunDetail> {
  const run = await loadCommentableRun(user, runId);
  const parsedBody = parseRunCommentBody(body);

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
