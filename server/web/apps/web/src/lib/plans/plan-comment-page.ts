import { createHash } from 'node:crypto';
import type { WirePlanCommentThread } from '@canopy/protocol/plans';
import { PlanParseError, PlanServiceError } from './plan-errors';

// Leave space for the envelope under the daemon's 5 MiB response limit.
const PAGE_BYTES = 4 * 1024 * 1024;

interface CommentPage {
  commentThreads: WirePlanCommentThread[];
  continued?: boolean;
  nextCursor?: string;
}

/** A single thread can exceed the response limit. Continue at a comment
 * boundary and bind the cursor to comments (the plan snapshot excludes them). */
export function planCommentPage(
  threads: WirePlanCommentThread[],
  cursor: string | null,
): CommentPage {
  const match = cursor?.match(
    /^([a-f0-9]{64})\.(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})$/,
  );
  if (cursor !== null && !match)
    throw new PlanParseError('Invalid comment cursor');
  const start = Number(match?.[2] ?? 0);
  const offset = Number(match?.[3] ?? 0);
  const snapshot = (): string => {
    const hash = createHash('sha256');
    for (const thread of threads) hash.update(JSON.stringify(thread));
    return hash.digest('hex');
  };
  if (match && match[1] !== snapshot())
    throw new PlanServiceError(409, 'Plan comments changed');
  if (
    match &&
    (!threads[start] ||
      (offset > 0 && offset >= threads[start].comments.length))
  )
    throw new PlanParseError('Invalid comment cursor');

  const commentThreads: WirePlanCommentThread[] = [];
  const page = offset
    ? { commentThreads, continued: true }
    : { commentThreads };
  const more = (index: number, position: number): CommentPage => {
    if (!commentThreads.length)
      throw new PlanServiceError(413, 'Comment too large');
    return {
      ...page,
      nextCursor: `${match?.[1] ?? snapshot()}.${index}.${position}`,
    };
  };
  let remaining = PAGE_BYTES;
  for (let index = start; index < threads.length; index++) {
    const thread = threads[index];
    const part: WirePlanCommentThread = { ...thread, comments: [] };
    remaining -= Buffer.byteLength(JSON.stringify(part)) + 1;
    const first = index === start ? offset : 0;
    if (remaining < 0) return more(index, first);
    for (let i = first; i < thread.comments.length; i++) {
      const comment = thread.comments[i];
      remaining -= Buffer.byteLength(JSON.stringify(comment)) + 1;
      if (remaining < 0) {
        if (part.comments.length) commentThreads.push(part);
        return more(index, i);
      }
      part.comments.push(comment);
    }
    commentThreads.push(part);
  }
  return page;
}
