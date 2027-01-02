import {
  createAnnotationPathProjection,
  type AnnotationFileRoot,
} from '@canopy/core-runtime/node/annotations';
import {
  readFileAnnotationThreads,
  replyToFileAnnotationThread,
  type CanopyToolAnnotationDispatcher,
  type CanopyToolCommentCaller,
  type CanopyToolCommentStores,
} from '@canopy/execution-engine/node/canopy-tools/comment-threads';
import type { AnnotationFileRef } from '@canopy/protocol/canopy-core';

const THREAD_NOT_FOUND = 'Comment thread not found.';
const READ_ONLY_SCOPE = "This Bot's files are read-only.";

export function createDaemonBotFileComments(
  options: {
    readonly annotations: CanopyToolAnnotationDispatcher;
    readonly caller: CanopyToolCommentCaller;
    readonly roots: () => Promise<readonly AnnotationFileRoot[]>;
    readonly changed: (file: AnnotationFileRef) => void;
  },
  scope: { readonly projectId: string; readonly worktreeId: string },
): CanopyToolCommentStores {
  const { annotations, caller, roots, changed } = options;
  return {
    readFileThreads: async (threadId) =>
      readFileAnnotationThreads(
        annotations,
        caller,
        createAnnotationPathProjection(scope, await roots()),
        scope,
        threadId,
      ),
    readReviewThreads: (threadId) =>
      Promise.resolve(
        threadId === undefined
          ? { ok: true, mode: 'all', threads: [] }
          : { ok: false, error: THREAD_NOT_FOUND },
      ),
    readPlanThreads: () => Promise.resolve(null),
    awaitPlanSubmission: () => Promise.resolve(false),
    planFile: () => Promise.resolve(null),
    replyToFileThread: async (request) => {
      const reply = await replyToFileAnnotationThread(
        annotations,
        caller,
        { ...request, ...scope },
        READ_ONLY_SCOPE,
      );
      if (!reply.ok) return { ok: false, resolved: false, error: reply.error };
      try {
        changed(reply.document.file);
      } catch {}
      return { ok: true, resolved: reply.resolved };
    },
    replyToReviewThread: () =>
      Promise.resolve({ ok: false, error: THREAD_NOT_FOUND }),
    replyToPlanThread: () =>
      Promise.resolve({ ok: false, error: THREAD_NOT_FOUND }),
  };
}
