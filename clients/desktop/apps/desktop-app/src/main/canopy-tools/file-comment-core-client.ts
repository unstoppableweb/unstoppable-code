import type { FileAnnotationDocument } from '@canopy/desktop-shared/types';
import {
  readFileAnnotationThreads,
  replyToFileAnnotationThread,
  type CanopyToolCommentCaller,
  type FileThreadsRead,
} from '@canopy/execution-engine/node/canopy-tools/comment-threads';
import type { DesktopCanopyDispatcher } from '../canopy-runtime/desktop-runtime';
import { activeAgentCoreOperations } from './active-agent-core-operations';
import {
  createHostAnnotationProjection,
  toHostFileAnnotationDocument,
} from '../canopy-runtime/annotation-legacy-projection';
import { LOCAL_DESKTOP_AUTHORITY_ID } from '../canopy-runtime/desktop-runtime-identity';
import { READ_ONLY_SCOPE_ERROR } from '../lib/read-only-scope';

type AnnotationDispatcher = Pick<
  DesktopCanopyDispatcher,
  'query' | 'instruction'
>;

const FILE_COMMENT_TOOLS_CALLER: CanopyToolCommentCaller = {
  principalId: 'desktop-file-comment-tools',
  clientInstanceId: 'desktop-main',
  authorityId: LOCAL_DESKTOP_AUTHORITY_ID,
  interfaceKind: 'desktop',
};

export interface RespondToFileCommentResult {
  ok: boolean;
  resolved: boolean;
  document?: FileAnnotationDocument;
  error?: string;
}

export type ReadFileCommentThreadsResult = FileThreadsRead;

export async function readFileCommentThreads(
  request: { projectId: string; worktreeId: string; threadId?: string },
  dispatcher: AnnotationDispatcher = activeAgentCoreOperations('annotation'),
): Promise<ReadFileCommentThreadsResult> {
  const { projectId, worktreeId, threadId } = request;
  return readFileAnnotationThreads(
    dispatcher,
    FILE_COMMENT_TOOLS_CALLER,
    await createHostAnnotationProjection({ projectId, worktreeId }),
    { projectId, worktreeId },
    threadId,
  );
}

export async function respondToFileComment(
  request: {
    projectId: string;
    worktreeId: string;
    threadId: string;
    body: string;
    resolve: boolean;
  },
  dispatcher: AnnotationDispatcher = activeAgentCoreOperations('annotation'),
): Promise<RespondToFileCommentResult> {
  const { projectId, worktreeId } = request;
  const projection = await createHostAnnotationProjection({
    projectId,
    worktreeId,
  });
  const reply = await replyToFileAnnotationThread(
    dispatcher,
    FILE_COMMENT_TOOLS_CALLER,
    request,
    READ_ONLY_SCOPE_ERROR,
  );
  if (!reply.ok) return { ok: false, resolved: false, error: reply.error };
  return {
    ok: true,
    resolved: reply.resolved,
    document: toHostFileAnnotationDocument(reply.document, projection),
  };
}
