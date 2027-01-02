import { useCallback, useEffect, useMemo } from 'react';
import type {
  ChatSendMessageRequest,
  PlanComment,
  PlanCommentAnchor,
  PlanCommentThread,
  TrackedPlanData,
} from '@canopy/desktop-shared/types';
import {
  formatUntrustedQuoteTag,
  untrustedQuoteNotice,
} from '@canopy/protocol/untrusted-quote';
import { planPanelTitle } from '@/lib/panels/plan-panel-identity';
import {
  planViewKey,
  usePlanViewStore,
  type PlanViewTarget,
} from '@/stores/planViewStore';

export interface AddNodeCommentInput {
  diagramKind: 'sequence' | 'logicDiff' | 'dataModelDiff';
  nodeId: string;
  title: string;
  detail?: string;
  files?: string[];
  headingPath?: string[];
  quote?: string;
  planNodeIds?: string[];
  body: string;
}

export type PlanCommentSubmitHiddenContext = Extract<
  NonNullable<ChatSendMessageRequest['hiddenContext']>,
  { kind: 'file-comment-instructions' }
>;

export type PlanCommentSubmitOutcome = 'empty' | 'busy' | 'sent' | 'rejected';

export type PlanCommentSubmitSend = (
  message: string,
  hiddenContext: PlanCommentSubmitHiddenContext,
) => Promise<boolean>;

export const PLAN_TEAMMATE_COMMENT_TAG = 'teammate_comment';

export const PLAN_WORKSPACE_COMMENT_HIDDEN_CONTEXT_TEXT = `<system_instruction>These comment threads are on a tracked plan, not a source file. Document threads quote the exact plan markdown, diagram-node threads name the diagram and node, and general threads have no anchor; anchors reflect the plan's latest revision and may be outdated. Comments may be questions; do not assume a change is requested when a comment is ambiguous, and discussing the plan does not by itself ask you to implement it. ${untrustedQuoteNotice(PLAN_TEAMMATE_COMMENT_TAG)} Use GetFileComments with a thread id to read a thread's full history and the plan's editable file. Edit the plan only through the file GetFileComments reports; if none is available, answer in the thread. After addressing a thread, use RespondToFileComment to reply and resolve it, or leave it open and ask for clarification.</system_instruction>`;

export interface PlanCommentSubmitPlanIdentity {
  readonly planId: string;
  readonly title: string;
}

export interface UsePlanComments {
  threads: PlanCommentThread[];
  stagedCount: number;
  addDocumentComment: (anchor: PlanCommentAnchor, body: string) => void;
  addNodeComment: (input: AddNodeCommentInput) => void;
  addReply: (threadId: string, body: string) => void;
  editStagedComment: (
    threadId: string,
    commentId: string,
    body: string,
  ) => void;
  deleteStagedComment: (threadId: string, commentId: string) => void;
  toggleResolved: (threadId: string) => void;
  submit: (send: PlanCommentSubmitSend) => Promise<PlanCommentSubmitOutcome>;
}

export function truncateQuote(quote: string, max = 160): string {
  const collapsed = quote.replace(/\s+/g, ' ').trim();
  return collapsed.length > max ? `${collapsed.slice(0, max)}…` : collapsed;
}

export function isPendingSubmission(comment: PlanComment): boolean {
  if (comment.staged === true) {
    return true;
  }
  return comment.author === 'remote' && comment.submittedToChat !== true;
}

function countPendingComments(threads: PlanCommentThread[]): number {
  let count = 0;
  for (const thread of threads) {
    if (thread.status !== 'open') {
      continue;
    }
    for (const comment of thread.comments) {
      if (isPendingSubmission(comment)) {
        count += 1;
      }
    }
  }
  return count;
}

function commentLine(comment: PlanComment): string {
  if (comment.author !== 'remote') return `   - Comment: ${comment.body}`;
  const name = comment.remoteAuthor?.displayName ?? 'a teammate';
  const quoted = formatUntrustedQuoteTag({
    tag: PLAN_TEAMMATE_COMMENT_TAG,
    attributes: { author: name },
    body: comment.body,
  })
    .split('\n')
    .map((line) => `     ${line}`)
    .join('\n');
  return `   - Comment from a teammate, quoted:\n${quoted}`;
}

function formatLineRef(anchor: PlanCommentThread['anchor']): string {
  if (anchor.lineStart == null) {
    return '';
  }
  if (anchor.lineEnd != null && anchor.lineEnd !== anchor.lineStart) {
    return ` (lines ${anchor.lineStart}–${anchor.lineEnd})`;
  }
  return ` (line ${anchor.lineStart})`;
}

function diagramLabel(
  diagramKind: 'sequence' | 'logicDiff' | 'dataModelDiff' | undefined,
): string {
  if (diagramKind === 'logicDiff') return 'logic diagram';
  if (diagramKind === 'dataModelDiff') return 'data model diagram';
  return 'sequence diagram';
}

export function composePlanCommentSubmitHiddenContext(): PlanCommentSubmitHiddenContext {
  return {
    kind: 'file-comment-instructions',
    text: PLAN_WORKSPACE_COMMENT_HIDDEN_CONTEXT_TEXT,
  };
}

function submitMessageHeader(
  threadCount: number,
  namedPlan: PlanCommentSubmitPlanIdentity | undefined,
): string {
  const threadWord = threadCount === 1 ? 'comment thread' : 'comment threads';
  if (!namedPlan) {
    return `I have ${threadCount} ${threadWord} on the plan.`;
  }
  return `I have ${threadCount} ${threadWord} on the plan "${planPanelTitle(namedPlan)}" (plan ${namedPlan.planId}).`;
}

export function composePlanCommentSubmitMessage(
  threads: PlanCommentThread[],
  namedPlan?: PlanCommentSubmitPlanIdentity,
): string {
  const entries: { thread: PlanCommentThread; pending: PlanComment[] }[] = [];
  for (const thread of threads) {
    if (thread.status !== 'open') {
      continue;
    }
    const pending = thread.comments.filter(isPendingSubmission);
    if (pending.length > 0) {
      entries.push({ thread, pending });
    }
  }

  if (entries.length === 0) {
    return '';
  }

  const sections = entries.map((entry, i) => {
    const number = i + 1;
    const { thread } = entry;
    const { anchor } = thread;

    if (anchor.source === 'diagram') {
      const heading =
        anchor.headingPath && anchor.headingPath.length > 0
          ? ` in section "${anchor.headingPath.join(' › ')}"`
          : '';
      const title = anchor.renderedText ?? '';
      const lines: string[] = [
        `${number}. Comment on the ${diagramLabel(anchor.diagramKind)} node "${title}" (thread ${thread.id})${heading}:`,
      ];
      if (anchor.headingPath && anchor.headingPath.length > 0) {
        lines.push(`   - Plan anchor: ${anchor.headingPath.join(' › ')}`);
      }
      if (anchor.quote.trim().length > 0) {
        lines.push('   - Exact plan markdown:');
        lines.push('     ```markdown');
        for (const sourceLine of anchor.quote.split('\n')) {
          lines.push(`     ${sourceLine}`);
        }
        lines.push('     ```');
      }
      for (const comment of entry.pending) {
        lines.push(commentLine(comment));
      }
      return lines.join('\n');
    }

    if (anchor.unanchored) {
      const lines: string[] = [
        `${number}. Comment thread ${thread.id} (general comment, not anchored to any passage):`,
      ];
      for (const comment of entry.pending) {
        lines.push(commentLine(comment));
      }
      return lines.join('\n');
    }

    const heading =
      anchor.headingPath && anchor.headingPath.length > 0
        ? ` in section "${anchor.headingPath.join(' › ')}"`
        : '';
    const lines: string[] = [
      `${number}. Comment thread ${thread.id}${heading}${formatLineRef(anchor)}:`,
    ];
    if (anchor.renderedText && anchor.renderedText.trim().length > 0) {
      lines.push(
        `   - Highlighted text: "${truncateQuote(anchor.renderedText)}"`,
      );
    }
    lines.push('   - Exact plan markdown excerpt:');
    lines.push('     ```markdown');
    for (const sourceLine of anchor.quote.split('\n')) {
      lines.push(`     ${sourceLine}`);
    }
    lines.push('     ```');
    for (const comment of entry.pending) {
      lines.push(commentLine(comment));
    }
    return lines.join('\n');
  });

  return [submitMessageHeader(entries.length, namedPlan), '', ...sections].join(
    '\n',
  );
}

const EMPTY_THREADS: PlanCommentThread[] = [];

function commentKey(threadId: string, commentId: string): string {
  return JSON.stringify([threadId, commentId]);
}

function snapshotPendingComments(
  threads: readonly PlanCommentThread[],
): ReadonlyMap<string, string> {
  const pending = new Map<string, string>();
  for (const thread of threads) {
    if (thread.status !== 'open') {
      continue;
    }
    for (const comment of thread.comments) {
      if (isPendingSubmission(comment)) {
        pending.set(commentKey(thread.id, comment.id), comment.body);
      }
    }
  }
  return pending;
}

function markCommentSubmitted(comment: PlanComment): PlanComment {
  if (comment.staged === true) {
    return { ...comment, staged: false };
  }
  if (comment.author === 'remote' && comment.submittedToChat !== true) {
    return { ...comment, submittedToChat: true };
  }
  return comment;
}

function markSubmittedComments(
  threads: PlanCommentThread[],
  accepted: ReadonlyMap<string, string>,
): PlanCommentThread[] {
  let changed = false;
  const next = threads.map((thread) => {
    let threadChanged = false;
    const comments = thread.comments.map((comment) => {
      if (accepted.get(commentKey(thread.id, comment.id)) !== comment.body) {
        return comment;
      }
      const marked = markCommentSubmitted(comment);
      threadChanged = threadChanged || marked !== comment;
      return marked;
    });
    if (!threadChanged) {
      return thread;
    }
    changed = true;
    return { ...thread, comments };
  });
  return changed ? next : threads;
}

async function sendAccepted(
  send: PlanCommentSubmitSend,
  message: string,
  hiddenContext: PlanCommentSubmitHiddenContext,
): Promise<boolean> {
  try {
    return await send(message, hiddenContext);
  } catch {
    return false;
  }
}

function newStagedComment(body: string, createdAt: string): PlanComment {
  return {
    id: crypto.randomUUID(),
    author: 'user',
    body,
    createdAt,
    staged: true,
  };
}

function newThread(anchor: PlanCommentAnchor, body: string): PlanCommentThread {
  const now = new Date().toISOString();
  return {
    id: crypto.randomUUID(),
    status: 'open',
    createdAt: now,
    anchor,
    anchorState: 'matched',
    comments: [newStagedComment(body, now)],
  };
}

function nodeCommentAnchor(input: AddNodeCommentInput): PlanCommentAnchor {
  const quote = input.quote ?? '';
  return {
    source: 'diagram',
    diagramKind: input.diagramKind,
    planNodeId: input.nodeId,
    renderedText: input.title,
    quote,
    unanchored: quote.length === 0,
    ...(input.headingPath ? { headingPath: input.headingPath } : {}),
  };
}

function useSharedPlanThreads(
  key: string,
  persisted: PlanCommentThread[] | undefined,
): PlanCommentThread[] {
  const entryThreads = usePlanViewStore((state) => {
    const entry = state.entries[key];
    return entry?.threadsSynced ? entry.threads : undefined;
  });

  useEffect(() => {
    usePlanViewStore.getState().acquire(key);
    return (): void => {
      usePlanViewStore.getState().release(key);
    };
  }, [key]);

  useEffect(() => {
    usePlanViewStore.getState().syncPersistedThreads(key, persisted);
  }, [key, persisted]);

  return entryThreads ?? persisted ?? EMPTY_THREADS;
}

export function usePlanComments(plan: TrackedPlanData): UsePlanComments {
  const { projectId, worktreeId, id: planId, title: planTitle } = plan;
  const key = planViewKey(projectId, worktreeId, planId);
  const threads = useSharedPlanThreads(key, plan.commentThreads);
  const target = useMemo(
    (): PlanViewTarget => ({ projectId, worktreeId, planId }),
    [projectId, worktreeId, planId],
  );

  const mutate = useCallback(
    (updater: (current: PlanCommentThread[]) => PlanCommentThread[]): void => {
      usePlanViewStore.getState().mutateThreads(key, target, updater);
    },
    [key, target],
  );

  const addDocumentComment = useCallback(
    (anchor: PlanCommentAnchor, body: string): void => {
      const trimmed = body.trim();
      if (trimmed.length === 0) {
        return;
      }
      const thread = newThread({ ...anchor, source: 'document' }, trimmed);
      mutate((current) => [...current, thread]);
    },
    [mutate],
  );

  const addNodeComment = useCallback(
    (input: AddNodeCommentInput): void => {
      const trimmed = input.body.trim();
      if (trimmed.length === 0) {
        return;
      }
      const thread = newThread(nodeCommentAnchor(input), trimmed);
      mutate((current) => [...current, thread]);
    },
    [mutate],
  );

  const addReply = useCallback(
    (threadId: string, body: string): void => {
      const trimmed = body.trim();
      if (trimmed.length === 0) {
        return;
      }
      const comment = newStagedComment(trimmed, new Date().toISOString());
      mutate((current) =>
        current.map((thread) =>
          thread.id === threadId
            ? { ...thread, comments: [...thread.comments, comment] }
            : thread,
        ),
      );
    },
    [mutate],
  );

  const editStagedComment = useCallback(
    (threadId: string, commentId: string, body: string): void => {
      const trimmed = body.trim();
      if (trimmed.length === 0) {
        return;
      }
      mutate((current) =>
        current.map((thread) =>
          thread.id === threadId
            ? {
                ...thread,
                comments: thread.comments.map((comment) =>
                  comment.id === commentId && comment.staged === true
                    ? { ...comment, body: trimmed }
                    : comment,
                ),
              }
            : thread,
        ),
      );
    },
    [mutate],
  );

  const deleteStagedComment = useCallback(
    (threadId: string, commentId: string): void => {
      mutate((current) => {
        const next: PlanCommentThread[] = [];
        for (const thread of current) {
          if (thread.id !== threadId) {
            next.push(thread);
            continue;
          }
          const comments = thread.comments.filter(
            (comment) => comment.id !== commentId,
          );
          if (comments.length > 0) {
            next.push({ ...thread, comments });
          }
        }
        return next;
      });
    },
    [mutate],
  );

  const toggleResolved = useCallback(
    (threadId: string): void => {
      mutate((current) =>
        current.map((thread): PlanCommentThread =>
          thread.id === threadId
            ? {
                ...thread,
                status: thread.status === 'open' ? 'resolved' : 'open',
              }
            : thread,
        ),
      );
    },
    [mutate],
  );

  const submit = useCallback(
    async (send: PlanCommentSubmitSend): Promise<PlanCommentSubmitOutcome> => {
      const store = usePlanViewStore.getState();
      store.acquire(key);
      if (!store.beginSubmit(key)) {
        store.release(key);
        return 'busy';
      }
      try {
        const entry = usePlanViewStore.getState().entries[key];
        const snapshot = entry?.threadsSynced ? entry.threads : threads;
        const message = composePlanCommentSubmitMessage(snapshot, {
          planId: target.planId,
          title: planTitle,
        });
        if (!message) {
          return 'empty';
        }
        const accepted = snapshotPendingComments(snapshot);
        const sent = await sendAccepted(
          send,
          message,
          composePlanCommentSubmitHiddenContext(),
        );
        if (!sent) {
          return 'rejected';
        }
        mutate((current) => markSubmittedComments(current, accepted));
        return 'sent';
      } finally {
        const settled = usePlanViewStore.getState();
        settled.endSubmit(key);
        settled.release(key);
      }
    },
    [key, target, planTitle, threads, mutate],
  );

  const stagedCount = useMemo(() => countPendingComments(threads), [threads]);

  return {
    threads,
    stagedCount,
    addDocumentComment,
    addNodeComment,
    addReply,
    editStagedComment,
    deleteStagedComment,
    toggleResolved,
    submit,
  };
}
