import type {
  SharedRunComment,
  SharedRunCommentAnchor,
  SharedRunCommentAuthor,
  SharedRunCommentThread,
} from '@canopy/protocol/runs';
import type { Prisma } from '../../../generated/client';
import {
  MAX_SHARED_RUN_COMMENTS_PER_THREAD,
  MAX_SHARED_RUN_COMMENT_THREADS,
} from './run-comment-limits';

export const SHARED_RUN_COMMENT_INCLUDE = {
  orderBy: { createdAt: 'asc' },
  take: MAX_SHARED_RUN_COMMENT_THREADS,
  include: {
    comments: {
      orderBy: { createdAt: 'asc' },
      take: MAX_SHARED_RUN_COMMENTS_PER_THREAD,
      include: {
        authorUser: {
          select: {
            externalId: true,
            name: true,
            image: true,
          },
        },
      },
    },
  },
} satisfies Prisma.SharedRun$commentThreadsArgs;

export type SharedRunCommentThreadRecord =
  Prisma.SharedRunCommentThreadGetPayload<{
    include: (typeof SHARED_RUN_COMMENT_INCLUDE)['include'];
  }>;

type SharedRunCommentRecord = SharedRunCommentThreadRecord['comments'][number];

function isJsonRecord(
  value: Prisma.JsonValue,
): value is { [key: string]: Prisma.JsonValue } {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function readRunCommentAnchor(
  value: Prisma.JsonValue,
): SharedRunCommentAnchor {
  if (!isJsonRecord(value)) {
    return { kind: 'run' };
  }
  if (value.kind === 'message' && typeof value.messageId === 'string') {
    return { kind: 'message', messageId: value.messageId };
  }
  return { kind: 'run' };
}

function toSharedRunCommentAuthor(
  comment: SharedRunCommentRecord,
): SharedRunCommentAuthor {
  return {
    userId: comment.authorUser?.externalId ?? '',
    displayName: comment.authorUser?.name ?? null,
    image: comment.authorUser?.image ?? null,
  };
}

function toSharedRunComment(comment: SharedRunCommentRecord): SharedRunComment {
  return {
    id: comment.clientCommentId,
    author: toSharedRunCommentAuthor(comment),
    body: comment.body,
    createdAt: comment.createdAt.toISOString(),
  };
}

export function toSharedRunCommentThreads(
  rows: SharedRunCommentThreadRecord[] | undefined,
  assembledMessageIds: ReadonlySet<string>,
): SharedRunCommentThread[] {
  return (rows ?? []).map((row) => {
    const anchor = readRunCommentAnchor(row.anchor);
    return {
      id: row.clientThreadId,
      status: row.status === 'RESOLVED' ? 'resolved' : 'open',
      anchor,
      anchorState:
        anchor.kind === 'message' && !assembledMessageIds.has(anchor.messageId)
          ? 'orphaned'
          : 'matched',
      createdAt: row.createdAt.toISOString(),
      comments: row.comments.map(toSharedRunComment),
    };
  });
}
