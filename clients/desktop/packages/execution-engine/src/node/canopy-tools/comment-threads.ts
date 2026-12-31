import { randomUUID } from 'node:crypto';
import {
  CanopyOperationError,
  type CanopyDispatcher,
} from '@canopy/core-runtime';
import {
  toStoredThread,
  type AnnotationPathProjection,
} from '@canopy/core-runtime/node/annotations';
import type {
  PlanComment,
  PlanCommentThread,
} from '@canopy/core-runtime/plans';
import {
  describeReviewCommentContext,
  normalizeCodeReviewFile,
  type CodeReviewFile,
  type ReviewCommentAnchor,
  type ReviewCommentThread,
} from '@canopy/core-runtime/review';
import {
  ANNOTATION_ERROR_CODES,
  ANNOTATION_GRANTS,
  REVIEW_ERROR_CODES,
  REVIEW_GRANTS,
  type ANNOTATION_INSTRUCTION_DEFINITIONS,
  type ANNOTATION_QUERY_DEFINITIONS,
  type CanonicalFileAnnotationDocument,
  type CanopyCallerDescriptor,
  type CORE_REVIEW_INSTRUCTION_DEFINITIONS,
  type CORE_REVIEW_QUERY_DEFINITIONS,
} from '@canopy/protocol/canopy-core';

export type CanopyToolAnnotationDispatcher = Pick<
  CanopyDispatcher<
    typeof ANNOTATION_QUERY_DEFINITIONS,
    typeof ANNOTATION_INSTRUCTION_DEFINITIONS
  >,
  'query' | 'instruction'
>;

export type CanopyToolReviewDispatcher = Pick<
  CanopyDispatcher<
    typeof CORE_REVIEW_QUERY_DEFINITIONS,
    typeof CORE_REVIEW_INSTRUCTION_DEFINITIONS
  >,
  'query' | 'instruction'
>;

export type CanopyToolCommentCaller = Omit<CanopyCallerDescriptor, 'grants'>;

export interface CanopyToolCommentScope {
  readonly projectId: string;
  readonly worktreeId: string;
}

const FILE_THREAD_NOT_FOUND = 'File comment thread not found.';
const THREAD_NOT_FOUND = 'Comment thread not found.';
const AMBIGUOUS_THREAD = 'Ambiguous comment thread id.';
const THREAD_NOT_SUBMITTED = 'Comment thread has not been submitted.';
export const REVIEW_THREADS_UNREAD =
  "Code review comments are left out: this worktree's code review file can't be read.";
const REPLY_OUTCOME_UNKNOWN =
  'The reply may already be saved. Reload the thread before trying again.';

function isOperationThreadId(threadId: string): boolean {
  return threadId.length > 0 && threadId.length <= 512;
}

function hasCode(error: unknown, code: string): boolean {
  return error instanceof CanopyOperationError && error.payload.code === code;
}

function isNotFound(error: unknown): boolean {
  return (
    error instanceof CanopyOperationError && error.payload.kind === 'not_found'
  );
}

export type FileThreadsRead =
  | { ok: false; error: string }
  | {
      ok: true;
      mode: 'single';
      filePath: string;
      thread: ReviewCommentThread;
    }
  | {
      ok: true;
      mode: 'all';
      threads: Array<{ filePath: string; thread: ReviewCommentThread }>;
    };

export async function readFileAnnotationThreads(
  annotations: CanopyToolAnnotationDispatcher,
  callerAs: CanopyToolCommentCaller,
  projection: AnnotationPathProjection,
  { projectId, worktreeId }: CanopyToolCommentScope,
  threadId: string | undefined,
): Promise<FileThreadsRead> {
  const scope = { projectId, worktreeId };
  const caller = { ...callerAs, grants: [ANNOTATION_GRANTS.read] };
  if (threadId !== undefined) {
    if (!isOperationThreadId(threadId))
      return { ok: false, error: FILE_THREAD_NOT_FOUND };
    try {
      const entry = await annotations.query(
        'core.annotation.thread.get',
        { scope, threadId },
        { caller },
      );
      return {
        ok: true,
        mode: 'single',
        filePath: projection.resolveFile(entry.file),
        thread: toStoredThread(entry.thread, projection),
      };
    } catch (error) {
      if (isNotFound(error)) return { ok: false, error: FILE_THREAD_NOT_FOUND };
      throw error;
    }
  }
  const { threads } = await annotations.query(
    'core.annotation.thread.list',
    { scope },
    { caller },
  );
  return {
    ok: true,
    mode: 'all',
    threads: threads.map((entry) => ({
      filePath: projection.resolveFile(entry.file),
      thread: toStoredThread(entry.thread, projection),
    })),
  };
}

export type FileThreadReply =
  | {
      ok: true;
      resolved: boolean;
      document: CanonicalFileAnnotationDocument;
    }
  | { ok: false; error: string };

export async function replyToFileAnnotationThread(
  annotations: CanopyToolAnnotationDispatcher,
  callerAs: CanopyToolCommentCaller,
  request: CanopyToolCommentScope & CommentReplyRequest,
  readOnlyScopeError: string,
): Promise<FileThreadReply> {
  const { projectId, worktreeId, threadId, body, resolve } = request;
  if (!isOperationThreadId(threadId))
    return { ok: false, error: FILE_THREAD_NOT_FOUND };
  try {
    const { resolved, document } = await annotations.instruction(
      'core.annotation.thread.reply',
      { scope: { projectId, worktreeId }, threadId, body, resolve },
      { caller: { ...callerAs, grants: [ANNOTATION_GRANTS.write] } },
    );
    return { ok: true, resolved, document };
  } catch (error) {
    if (isNotFound(error)) return { ok: false, error: FILE_THREAD_NOT_FOUND };
    if (hasCode(error, ANNOTATION_ERROR_CODES.READ_ONLY_SCOPE))
      return { ok: false, error: readOnlyScopeError };
    if (hasCode(error, ANNOTATION_ERROR_CODES.OUTCOME_UNKNOWN))
      return { ok: false, error: REPLY_OUTCOME_UNKNOWN };
    throw error;
  }
}

export type ReviewThreadsRead =
  | { ok: false; error: string; unread?: true }
  | { ok: true; mode: 'single'; thread: ReviewCommentThread }
  | { ok: true; mode: 'all'; threads: ReviewCommentThread[] };

export function selectReviewThreads(
  review: unknown,
  threadId: string | undefined,
): ReviewThreadsRead {
  const { commentThreads } = normalizeCodeReviewFile(review);
  if (threadId !== undefined) {
    const thread = commentThreads.find((entry) => entry.id === threadId);
    return thread
      ? { ok: true, mode: 'single', thread }
      : { ok: false, error: THREAD_NOT_FOUND };
  }
  return {
    ok: true,
    mode: 'all',
    threads: commentThreads.filter((entry) => entry.status === 'open'),
  };
}

export async function readReviewThreads(
  reviews: CanopyToolReviewDispatcher,
  callerAs: CanopyToolCommentCaller,
  { projectId, worktreeId }: CanopyToolCommentScope,
  threadId: string | undefined,
): Promise<ReviewThreadsRead> {
  const { review } = await reviews.query(
    'core.review.get',
    { scope: { projectId, worktreeId } },
    { caller: { ...callerAs, grants: [REVIEW_GRANTS.read] } },
  );
  return selectReviewThreads(review, threadId);
}

export interface ReviewThreadReply {
  ok: boolean;
  review?: CodeReviewFile;
  error?: string;
}

export async function replyToReviewThread(
  reviews: CanopyToolReviewDispatcher,
  callerAs: CanopyToolCommentCaller,
  request: CanopyToolCommentScope &
    Omit<CommentReplyRequest, 'resolve'> & { readonly resolve?: boolean },
): Promise<ReviewThreadReply> {
  const { projectId, worktreeId, threadId, body, resolve } = request;
  const notFound = { ok: false, error: THREAD_NOT_FOUND };
  if (!isOperationThreadId(threadId)) return notFound;
  try {
    const { review } = await reviews.instruction(
      'core.review.comment.reply',
      { scope: { projectId, worktreeId }, threadId, body, resolve },
      {
        caller: { ...callerAs, grants: [REVIEW_GRANTS.write] },
        metadata: { idempotencyKey: randomUUID() },
      },
    );
    return { ok: true, review: normalizeCodeReviewFile(review) };
  } catch (error) {
    if (hasCode(error, REVIEW_ERROR_CODES.THREAD_NOT_FOUND)) return notFound;
    throw error;
  }
}

export interface PlanThreadOwner {
  readonly projectId: string;
  readonly worktreeId: string;
  readonly planId: string;
  readonly title: string;
  readonly latestRevisionNumber: number;
  readonly content: string;
}

export interface PlanThreadMatch {
  owner: PlanThreadOwner;
  thread: PlanCommentThread;
}

export type PlanThreadsRead =
  | { ok: false; reason: 'not-found' | 'ambiguous'; error: string }
  | ({ ok: true; mode: 'single' } & PlanThreadMatch)
  | { ok: true; mode: 'all'; threads: PlanThreadMatch[] };

export const PLAN_COMMENT_HANDOFF_GRACE_MS = 5_000;

export function isPlanThreadSubmitted(thread: PlanCommentThread): boolean {
  return thread.comments.some((comment) => comment.staged !== true);
}

export function selectPlanThreads<
  Plan extends {
    readonly updatedAt: string;
    readonly commentThreads?: PlanCommentThread[];
  },
>(
  plans: readonly Plan[],
  ownerOf: (plan: Plan) => PlanThreadOwner,
  threadId: string | undefined,
): PlanThreadsRead {
  const sorted = [...plans].sort((left, right) =>
    right.updatedAt.localeCompare(left.updatedAt),
  );
  const wanted = (thread: PlanCommentThread): boolean =>
    threadId === undefined ? thread.status === 'open' : thread.id === threadId;
  const matches = sorted.flatMap((plan): PlanThreadMatch[] => {
    const threads = (plan.commentThreads ?? []).filter(wanted);
    return (threadId === undefined ? threads : threads.slice(0, 1)).map(
      (thread) => ({ owner: ownerOf(plan), thread }),
    );
  });
  if (threadId === undefined)
    return { ok: true, mode: 'all', threads: matches };
  if (matches.length === 0)
    return { ok: false, reason: 'not-found', error: THREAD_NOT_FOUND };
  if (matches.length > 1)
    return { ok: false, reason: 'ambiguous', error: AMBIGUOUS_THREAD };
  return { ok: true, mode: 'single', ...matches[0] };
}

const QUOTE_SNIPPET_MAX = 120;

function snippet(text: string, max: number): string {
  const collapsed = text.replace(/\s+/g, ' ').trim();
  return collapsed.length > max ? `${collapsed.slice(0, max)}…` : collapsed;
}

type PlanAnchor = PlanCommentThread['anchor'];

function diagramKindLabel(diagramKind: PlanAnchor['diagramKind']): string {
  switch (diagramKind) {
    case 'sequence':
      return 'sequence diagram';
    case 'logicDiff':
      return 'logic diagram';
    case 'dataModelDiff':
      return 'data model diagram';
    default:
      return 'diagram';
  }
}

function formatPlanCommentSource(anchor: PlanAnchor): string {
  if (anchor.source === 'diagram') {
    const nodeText = snippet(
      anchor.renderedText ?? anchor.quote,
      QUOTE_SNIPPET_MAX,
    );
    return `${diagramKindLabel(anchor.diagramKind)} node "${nodeText}"`;
  }
  if (anchor.unanchored === true) {
    return 'general note (not anchored)';
  }
  return 'document passage';
}

function formatPlanCommentLines(anchor: PlanAnchor): string | null {
  if (anchor.lineStart === undefined) {
    return null;
  }
  if (anchor.lineEnd !== undefined && anchor.lineEnd !== anchor.lineStart) {
    return `lines ${anchor.lineStart}-${anchor.lineEnd}`;
  }
  return `line ${anchor.lineStart}`;
}

function planAnchorLocationParts(anchor: PlanAnchor): string[] {
  const parts: string[] = [];
  if (anchor.headingPath && anchor.headingPath.length > 0) {
    parts.push(anchor.headingPath.join(' > '));
  }
  const lines = formatPlanCommentLines(anchor);
  if (lines) {
    parts.push(lines);
  }
  if (anchor.planNodeId) {
    parts.push(`node ${anchor.planNodeId}`);
  }
  return parts;
}

function formatPlanAnchorValidity(
  thread: PlanCommentThread,
  latestRevisionNumber: number,
): string {
  return thread.anchorState === 'outdated'
    ? `outdated; the quoted text is no longer in revision ${latestRevisionNumber}`
    : `matches revision ${latestRevisionNumber}`;
}

function markdownFence(text: string): string {
  let longestRun = 0;
  for (const run of text.match(/`+/g) ?? []) {
    longestRun = Math.max(longestRun, run.length);
  }
  return '`'.repeat(Math.max(3, longestRun + 1));
}

function formatPlanCommentAuthor(comment: PlanComment): string {
  if (comment.author === 'remote') {
    return `remote: ${comment.remoteAuthor?.displayName ?? 'unknown teammate'}`;
  }
  return comment.author;
}

function formatPlanCommentHistoryLine(comment: PlanComment): string {
  const staged = comment.staged === true;
  const body = staged ? '[redacted draft]' : comment.body;
  return `- [${formatPlanCommentAuthor(comment)}] ${comment.createdAt}${staged ? ' (staged draft)' : ''}: ${body}`;
}

export function formatPlanCommentThread(input: {
  readonly owner: PlanThreadOwner;
  readonly thread: PlanCommentThread;
  readonly planFile: string | null;
}): string {
  const { owner, thread, planFile } = input;
  const { anchor } = thread;
  const location = planAnchorLocationParts(anchor);
  const lines = [
    `Plan "${owner.title}" (plan ${owner.planId}, latest revision ${owner.latestRevisionNumber})`,
    planFile
      ? `Plan file: ${planFile}`
      : 'Plan file: none available for editing',
    `Thread ${thread.id} [${thread.status}] (anchor ${thread.anchorState})`,
    `Source: ${formatPlanCommentSource(anchor)}`,
    `Anchor: ${location.length > 0 ? location.join('; ') : 'none'}`,
    `Anchor validity: ${formatPlanAnchorValidity(thread, owner.latestRevisionNumber)}`,
  ];
  if (anchor.quote.length > 0) {
    const fence = markdownFence(anchor.quote);
    lines.push('Quote:', `${fence}markdown`, anchor.quote, fence);
  } else {
    lines.push('Quote: none');
  }
  lines.push('', 'Comments:');
  if (thread.comments.length === 0) {
    lines.push('(no comments yet)');
  } else {
    lines.push(...thread.comments.map(formatPlanCommentHistoryLine));
  }
  return lines.join('\n');
}

function formatPlanCommentSummaryLine({
  owner,
  thread,
}: PlanThreadMatch): string {
  const location = planAnchorLocationParts(thread.anchor);
  const locationText = location.length > 0 ? ` (${location.join(', ')})` : '';
  return `- ${thread.id} [${thread.status}] ${thread.comments.length} comment(s): Plan "${owner.title}" (${owner.planId}) ${formatPlanCommentSource(thread.anchor)}${locationText} [anchor ${thread.anchorState}]`;
}

export interface CommentReplyRequest {
  readonly threadId: string;
  readonly body: string;
  readonly resolve: boolean;
}

export interface CanopyToolCommentStores {
  readFileThreads(threadId: string | undefined): Promise<FileThreadsRead>;
  readReviewThreads(threadId: string | undefined): Promise<ReviewThreadsRead>;
  readPlanThreads(
    threadId: string | undefined,
  ): Promise<PlanThreadsRead | null>;
  awaitPlanSubmission(match: PlanThreadMatch): Promise<boolean>;
  planFile(owner: PlanThreadOwner): Promise<string | null>;
  replyToFileThread(
    request: CommentReplyRequest,
  ): Promise<{ ok: boolean; resolved: boolean; error?: string }>;
  replyToReviewThread(
    request: CommentReplyRequest,
  ): Promise<{ ok: boolean; error?: string }>;
  replyToPlanThread(
    owner: PlanThreadOwner,
    request: CommentReplyRequest,
  ): Promise<{ ok: boolean; error?: string }>;
}

function isAmbiguousThreadLookup(
  plan: PlanThreadsRead | null,
  storeMatches: readonly boolean[],
): boolean {
  if (plan && !plan.ok && plan.reason === 'ambiguous') return true;
  return storeMatches.filter(Boolean).length > 1;
}

function formatReviewAnchorLocation(anchor: ReviewCommentAnchor): string {
  if (anchor.unanchored === true) {
    return 'unanchored (general note)';
  }
  if (anchor.source === 'diagram') {
    const kind = anchor.diagramKind ?? 'diagram';
    return `${kind} diagram node "${snippet(anchor.quote, QUOTE_SNIPPET_MAX)}"`;
  }
  const path = anchor.repoId
    ? `${anchor.repoId}/${anchor.filePath ?? '(unknown file)'}`
    : (anchor.filePath ?? '(unknown file)');
  const lines =
    anchor.lineStart !== undefined
      ? anchor.lineEnd !== undefined
        ? `:${anchor.lineStart}-${anchor.lineEnd}`
        : `:${anchor.lineStart}`
      : '';
  const side = anchor.side ? ` (${anchor.side})` : '';
  return `${path}${lines}${side}`;
}

function reviewThreadForDisplay(
  thread: ReviewCommentThread,
): ReviewCommentThread {
  if (thread.anchor.source === 'diagram') return thread;
  return {
    ...thread,
    anchor: { ...thread.anchor, view: 'diff' },
    anchorState: thread.anchor.diff ? thread.anchorState : 'outdated',
  };
}

function formatSingleReviewThread(thread: ReviewCommentThread): string {
  const lines = [
    `Thread ${thread.id} [${thread.status}] (anchor ${thread.anchorState})`,
    `Anchor: ${formatReviewAnchorLocation(thread.anchor)}`,
    `Context: ${describeReviewCommentContext(thread.anchor)}`,
    'Quote:',
    '```',
    thread.anchor.quote,
    '```',
    '',
    'Comments:',
  ];
  if (thread.comments.length === 0) {
    lines.push('(no comments yet)');
  } else {
    for (const comment of thread.comments) {
      const body = comment.staged === true ? '[redacted draft]' : comment.body;
      lines.push(
        `- [${comment.author}] ${comment.createdAt}${comment.staged ? ' (staged draft)' : ''}: ${body}`,
      );
    }
  }
  return lines.join('\n');
}

async function afterPlanHandoff(
  stores: CanopyToolCommentStores,
  match: PlanThreadMatch,
): Promise<PlanThreadMatch> {
  if (isPlanThreadSubmitted(match.thread)) return match;
  if (!(await stores.awaitPlanSubmission(match))) return match;
  const reread = await stores.readPlanThreads(match.thread.id);
  return reread && reread.ok && reread.mode === 'single' ? reread : match;
}

function withUnreadReview(
  review: ReviewThreadsRead,
  text: string,
  separator: string,
): string {
  return !review.ok && review.unread
    ? `${text}${separator}${REVIEW_THREADS_UNREAD}`
    : text;
}

export async function getCanopyToolComments(
  stores: CanopyToolCommentStores,
  request: { readonly threadId?: string },
): Promise<{ ok: boolean; text: string; error?: string }> {
  const { threadId } = request;
  if (threadId === '')
    return { ok: false, text: '', error: FILE_THREAD_NOT_FOUND };
  const [file, review, plan] = await Promise.all([
    stores.readFileThreads(threadId),
    stores.readReviewThreads(threadId),
    stores.readPlanThreads(threadId),
  ]);
  if (threadId) {
    const planMatch = plan && plan.ok && plan.mode === 'single' ? plan : null;
    if (isAmbiguousThreadLookup(plan, [file.ok, review.ok, planMatch !== null]))
      return { ok: false, text: '', error: AMBIGUOUS_THREAD };
    if (planMatch) {
      const { owner, thread } = await afterPlanHandoff(stores, planMatch);
      return {
        ok: true,
        text: withUnreadReview(
          review,
          formatPlanCommentThread({
            owner,
            thread,
            planFile: await stores.planFile(owner),
          }),
          '\n\n',
        ),
      };
    }
    if (file.ok && file.mode === 'single')
      return {
        ok: true,
        text: withUnreadReview(
          review,
          [
            `File: ${file.filePath}`,
            formatSingleReviewThread(file.thread),
          ].join('\n'),
          '\n\n',
        ),
      };
    if (review.ok && review.mode === 'single')
      return {
        ok: true,
        text: [
          'Review storage (diff/diagram view; legacy coordinates may be outdated)',
          formatSingleReviewThread(reviewThreadForDisplay(review.thread)),
        ].join('\n'),
      };
    return {
      ok: false,
      text: '',
      error: withUnreadReview(review, THREAD_NOT_FOUND, ' '),
    };
  }
  if (!file.ok) return { ok: false, text: '', error: file.error };
  const files = file.mode === 'all' ? file.threads : [];
  const reviews = review.ok && review.mode === 'all' ? review.threads : [];
  const plans =
    plan && plan.ok && plan.mode === 'all'
      ? plan.threads.filter(({ thread }) => isPlanThreadSubmitted(thread))
      : [];
  const summaries = [
    ...files.map(
      ({ filePath, thread }) =>
        `- ${thread.id} [${thread.status}] ${thread.comments.length} comment(s): ${filePath} ${formatReviewAnchorLocation(thread.anchor)} [${describeReviewCommentContext(thread.anchor)}; anchor ${thread.anchorState}]`,
    ),
    ...reviews.map((thread) => {
      const shown = reviewThreadForDisplay(thread);
      return `- ${thread.id} [${thread.status}] Review: ${formatReviewAnchorLocation(thread.anchor)} [${describeReviewCommentContext(shown.anchor)}; anchor ${shown.anchorState}]`;
    }),
    ...plans.map(formatPlanCommentSummaryLine),
  ];
  return {
    ok: true,
    text: withUnreadReview(
      review,
      summaries.length
        ? [
            `${summaries.length} open file/diff/diagram/plan comment thread(s):`,
            ...summaries,
          ].join('\n')
        : 'No open file or plan comment threads.',
      '\n\n',
    ),
  };
}

export interface CanopyToolCommentReply {
  ok: boolean;
  resolved: boolean;
  error?: string;
  store?: 'file' | 'review' | 'plan';
}

export async function respondToCanopyToolComment(
  stores: CanopyToolCommentStores,
  request: CommentReplyRequest,
): Promise<CanopyToolCommentReply> {
  const failed = (error: string): CanopyToolCommentReply => ({
    ok: false,
    resolved: false,
    error,
  });
  const { threadId, resolve } = request;
  const [file, review, plan] = await Promise.all([
    stores.readFileThreads(threadId),
    stores.readReviewThreads(threadId),
    stores.readPlanThreads(threadId),
  ]);
  const planMatch = plan && plan.ok && plan.mode === 'single' ? plan : null;
  if (isAmbiguousThreadLookup(plan, [file.ok, review.ok, planMatch !== null]))
    return failed(AMBIGUOUS_THREAD);
  if (planMatch) {
    const reply = await stores.replyToPlanThread(planMatch.owner, request);
    return reply.ok
      ? { ok: true, resolved: resolve, store: 'plan' }
      : failed(reply.error ?? 'Failed to post plan comment reply.');
  }
  if (!file.ok && review.ok && review.mode === 'single') {
    if (!review.thread.comments.some((comment) => !comment.staged))
      return failed(THREAD_NOT_SUBMITTED);
    const reply = await stores.replyToReviewThread(request);
    return reply.ok
      ? { ok: true, resolved: resolve, store: 'review' }
      : { ok: false, resolved: false, error: reply.error };
  }
  if (!file.ok && !review.ok && review.unread)
    return failed(withUnreadReview(review, THREAD_NOT_FOUND, ' '));
  const reply = await stores.replyToFileThread(request);
  return reply.ok
    ? { ok: true, resolved: reply.resolved, store: 'file' }
    : failed(reply.error ?? 'Failed to post file comment reply.');
}
