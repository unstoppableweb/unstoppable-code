// ---------------------------------------------------------------------------
// Shared-run read projection for comments (CAN-397).
//
// The runs equivalent of `plan-api.ts`: the bounded Prisma `include` used by
// every read that needs comment threads, plus the row → wire mapping.
//
// Anchor reconciliation happens HERE, at read time, not at create time. A
// `message` anchor whose `messageId` is absent from the assembled transcript
// maps to `anchorState: 'orphaned'` and the viewer renders it in the run-level
// list. Doing it on read is free (the detail already assembles the messages),
// handles later drift (transcript truncation, the `helper:` filter, a narrowed
// re-share), and avoids an expensive create-time decrypt of the whole run.
//
// `messageId` is treated as OPAQUE: nothing here parses its internal structure.
// ---------------------------------------------------------------------------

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
  // Bound the read to the same caps the write paths enforce so a detail fetch
  // cannot load an unbounded number of rows.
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

/** The shape a comment-thread row must have to be projected to the wire. */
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

/**
 * Read a stored anchor back into its wire shape. Anything unrecognized (a
 * legacy or corrupt row) degrades to a whole-run anchor rather than throwing —
 * a malformed anchor must never make a run undisplayable.
 */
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

/**
 * Project comment-thread rows to the wire, reconciling each `message` anchor
 * against the set of message ids actually present in the assembled transcript.
 * An anchor pointing at a message that is no longer assembled becomes
 * `'orphaned'` — a normal state, not an error.
 */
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
