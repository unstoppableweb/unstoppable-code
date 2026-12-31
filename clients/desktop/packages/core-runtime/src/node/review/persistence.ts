import { lstat, readFile, realpath } from 'node:fs/promises';
import { isAbsolute, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import {
  isLogicDiffDiagram,
  isDataModelDiffDiagram,
  type DataModelDiffDiagram,
  type LogicDiffDiagram,
} from '@canopy/protocol/plans';
import {
  isReviewAnnotationSet,
  isReviewCommentThread,
  type CodeReviewArtifact,
  type CodeReviewFile,
  type CodeReviewSaveCommentsRequest,
  type ReviewAnnotationSet,
  type ReviewComment,
  type ReviewCommentThread,
} from '../../review';
import { withReviewStateLock, writeReviewStateText } from './state-file';
import {
  readCodeReviewStateProjection as readReviewStateProjection,
  readProjectedState as readReviewStateFile,
  recordSkipped,
  scopeKey,
  skippedThreadCounts,
  type ReviewStateProjection,
  type StoredReview,
} from './state-read';

export { CodeReviewStateAdmissionError } from './state-read';
import { isPathInside } from '../path-safety';
import { runCodeReviewTask } from './deletion-fence';

export interface CodeReviewPersistencePorts {
  statePath(projectId: string, worktreeId: string): string;
  repoRoot(
    projectId: string,
    worktreeId: string,
    repoId: string | undefined,
  ): string;
  warn(message: string, context?: unknown): void;
}

let installedPorts: CodeReviewPersistencePorts | undefined;

export function installCodeReviewPersistencePorts(
  ports: CodeReviewPersistencePorts,
): void {
  installedPorts = ports;
}

function persistencePorts(): CodeReviewPersistencePorts {
  if (!installedPorts)
    throw new Error('Code review persistence has no host installed.');
  return installedPorts;
}

function getCodeReviewStateFilePath(
  projectId: string,
  worktreeId: string,
): string {
  return persistencePorts().statePath(projectId, worktreeId);
}

function resolveWorktreeCwd(
  projectId: string,
  worktreeId: string,
  repoId: string | undefined,
): string {
  return persistencePorts().repoRoot(projectId, worktreeId, repoId);
}

function logMainProcessWarn(message: string, context?: unknown): void {
  persistencePorts().warn(message, context);
}

export type AnyCodeReviewArtifact =
  | CodeReviewArtifact<ReviewAnnotationSet>
  | CodeReviewArtifact<LogicDiffDiagram>
  | CodeReviewArtifact<DataModelDiffDiagram>;

const withFileLock = withReviewStateLock;

function readProjectedState(
  projectId: string,
  worktreeId: string,
  filePath = getCodeReviewStateFilePath(projectId, worktreeId),
): Promise<StoredReview> {
  return readReviewStateFile(
    projectId,
    worktreeId,
    filePath,
    logMainProcessWarn,
  );
}

async function readStoredState(
  projectId: string,
  worktreeId: string,
  filePath = getCodeReviewStateFilePath(projectId, worktreeId),
): Promise<StoredReview> {
  const stored = await readProjectedState(projectId, worktreeId, filePath);
  if (stored.mutationError) throw stored.mutationError;
  return stored;
}

async function readFileState(
  projectId: string,
  worktreeId: string,
): Promise<CodeReviewFile> {
  return (await readStoredState(projectId, worktreeId)).file;
}

export function skippedCommentThreadsField(
  projectId: string,
  worktreeId: string,
): { skippedCommentThreads?: number } {
  const skipped = skippedThreadCounts.get(scopeKey(projectId, worktreeId));
  return skipped === undefined ? {} : { skippedCommentThreads: skipped };
}

async function writeFileState(
  projectId: string,
  worktreeId: string,
  file: CodeReviewFile,
  unreadable: readonly unknown[],
  filePath: string,
): Promise<void> {
  const kept = unreadable.filter(
    (thread) =>
      !(
        typeof thread === 'object' &&
        thread !== null &&
        'id' in thread &&
        file.commentThreads.some((saved) => saved.id === thread.id)
      ),
  );
  await writeReviewStateText(
    filePath,
    JSON.stringify(
      { ...file, commentThreads: [...file.commentThreads, ...kept] },
      null,
      2,
    ),
  );
  recordSkipped(projectId, worktreeId, kept.length);
}

function runCodeReviewMutation<T>(
  projectId: string,
  worktreeId: string,
  run: () => Promise<T>,
): Promise<T> {
  return runCodeReviewTask({ projectId, worktreeId }, run, () =>
    Promise.reject(
      new Error('Code review state is being removed for this worktree.'),
    ),
  );
}

export async function readCodeReviewState(
  projectId: string,
  worktreeId: string,
): Promise<CodeReviewFile> {
  return readFileState(projectId, worktreeId);
}

export function readCodeReviewStateProjection(
  projectId: string,
  worktreeId: string,
): Promise<ReviewStateProjection> {
  return readReviewStateProjection(
    projectId,
    worktreeId,
    getCodeReviewStateFilePath(projectId, worktreeId),
    logMainProcessWarn,
  );
}

export async function setCodeReviewArmed(
  projectId: string,
  worktreeId: string,
): Promise<CodeReviewFile> {
  const filePath = getCodeReviewStateFilePath(projectId, worktreeId);
  return runCodeReviewMutation(projectId, worktreeId, () =>
    withFileLock(filePath, async () => {
      const { file, unreadable } = await readStoredState(
        projectId,
        worktreeId,
        filePath,
      );
      const next: CodeReviewFile = {
        ...file,
        armed: true,
        armedAt: file.armedAt ?? new Date().toISOString(),
      };
      await writeFileState(projectId, worktreeId, next, unreadable, filePath);
      return next;
    }),
  );
}

function mergeReviewThreads(
  stored: ReviewCommentThread[],
  incoming: ReviewCommentThread[],
  baseIds?: string[],
  baseThreads?: ReviewCommentThread[],
): ReviewCommentThread[] {
  const storedById = new Map(stored.map((thread) => [thread.id, thread]));
  const baseById = new Map(
    (baseThreads ?? []).map((thread) => [thread.id, thread]),
  );
  const merged = incoming.map((incomingThread) => {
    const existing = storedById.get(incomingThread.id);
    if (!existing) {
      return incomingThread;
    }
    const base = baseById.get(incomingThread.id);
    if (base) {
      const baseComments = new Map(
        base.comments.map((comment) => [comment.id, comment]),
      );
      const incomingComments = new Map(
        incomingThread.comments.map((comment) => [comment.id, comment]),
      );
      const comments = existing.comments
        .filter(
          (comment) =>
            !baseComments.has(comment.id) || incomingComments.has(comment.id),
        )
        .map((comment) => {
          const next = incomingComments.get(comment.id);
          const previous = baseComments.get(comment.id);
          return next && previous && !isDeepStrictEqual(next, previous)
            ? next
            : comment;
        });
      const mergedCommentIds = new Set(comments.map((comment) => comment.id));
      for (const comment of incomingThread.comments) {
        if (!mergedCommentIds.has(comment.id)) comments.push(comment);
      }
      return {
        ...existing,
        status:
          incomingThread.status !== base.status
            ? incomingThread.status
            : existing.status,
        anchor: !isDeepStrictEqual(incomingThread.anchor, base.anchor)
          ? incomingThread.anchor
          : existing.anchor,
        anchorState:
          incomingThread.anchorState !== base.anchorState
            ? incomingThread.anchorState
            : existing.anchorState,
        comments,
      };
    }
    const incomingIds = new Set(
      incomingThread.comments.map((comment) => comment.id),
    );
    const preservedAgentComments = existing.comments.filter(
      (comment) => comment.author === 'agent' && !incomingIds.has(comment.id),
    );
    return {
      ...incomingThread,
      status:
        existing.status === 'resolved' &&
        incomingThread.status === 'open' &&
        preservedAgentComments.length > 0
          ? existing.status
          : incomingThread.status,
      comments: [...incomingThread.comments, ...preservedAgentComments],
    };
  });
  const incomingIds = new Set(incoming.map((thread) => thread.id));
  const base = new Set(baseIds ?? stored.map((thread) => thread.id));
  return [
    ...merged,
    ...stored.filter(
      (thread) =>
        !incomingIds.has(thread.id) &&
        (!base.has(thread.id) ||
          thread.comments.some((comment) => comment.author === 'agent')),
    ),
  ];
}

export async function saveCodeReviewComments(
  request: CodeReviewSaveCommentsRequest,
): Promise<CodeReviewFile | null> {
  if (!request.commentThreads.every(isReviewCommentThread))
    throw new Error('This comment thread could not be saved.');
  const filePath = getCodeReviewStateFilePath(
    request.projectId,
    request.worktreeId,
  );
  return runCodeReviewMutation(request.projectId, request.worktreeId, () =>
    withFileLock(filePath, async () => {
      const { file, unreadable } = await readStoredState(
        request.projectId,
        request.worktreeId,
        filePath,
      );
      const next: CodeReviewFile = {
        ...file,
        commentThreads: mergeReviewThreads(
          file.commentThreads,
          request.commentThreads,
          request.baseCommentThreadIds,
          request.baseCommentThreads,
        ),
      };
      await writeFileState(
        request.projectId,
        request.worktreeId,
        next,
        unreadable,
        filePath,
      );
      return next;
    }),
  );
}

export interface AppendReviewCommentReplyRequest {
  projectId: string;
  worktreeId: string;
  threadId: string;
  body: string;
  resolve?: boolean;
}

export interface AppendReviewCommentReplyResult {
  ok: boolean;
  review?: CodeReviewFile;
  error?: string;
}

export async function appendReviewCommentReply(
  request: AppendReviewCommentReplyRequest,
): Promise<AppendReviewCommentReplyResult> {
  const filePath = getCodeReviewStateFilePath(
    request.projectId,
    request.worktreeId,
  );
  return runCodeReviewMutation(request.projectId, request.worktreeId, () =>
    withFileLock(filePath, async () => {
      const { file, unreadable } = await readStoredState(
        request.projectId,
        request.worktreeId,
        filePath,
      );
      const thread = file.commentThreads.find(
        (entry) => entry.id === request.threadId,
      );
      if (!thread) {
        return { ok: false, error: 'Comment thread not found.' };
      }
      const reply: ReviewComment = {
        id: randomUUID(),
        author: 'agent',
        body: request.body,
        createdAt: new Date().toISOString(),
        staged: false,
      };
      const nextThread: ReviewCommentThread = {
        ...thread,
        comments: [...thread.comments, reply],
        ...(request.resolve === true ? { status: 'resolved' as const } : {}),
      };
      const next: CodeReviewFile = {
        ...file,
        commentThreads: file.commentThreads.map((entry) =>
          entry.id === request.threadId ? nextThread : entry,
        ),
      };
      await writeFileState(
        request.projectId,
        request.worktreeId,
        next,
        unreadable,
        filePath,
      );
      return { ok: true, review: next };
    }),
  );
}

export type ReadReviewCommentThreadResult =
  | { ok: false; error: string }
  | { ok: true; mode: 'single'; thread: ReviewCommentThread }
  | { ok: true; mode: 'all'; threads: ReviewCommentThread[] };

export async function readReviewCommentThread(request: {
  projectId: string;
  worktreeId: string;
  threadId?: string;
}): Promise<ReadReviewCommentThreadResult> {
  const { file } = await readProjectedState(
    request.projectId,
    request.worktreeId,
  );
  if (request.threadId !== undefined) {
    const thread = file.commentThreads.find(
      (entry) => entry.id === request.threadId,
    );
    if (!thread) {
      return { ok: false, error: 'Comment thread not found.' };
    }
    return { ok: true, mode: 'single', thread };
  }
  return {
    ok: true,
    mode: 'all',
    threads: file.commentThreads.filter((entry) => entry.status === 'open'),
  };
}

function isAnnotationsArtifact(
  artifact: AnyCodeReviewArtifact,
): artifact is CodeReviewArtifact<ReviewAnnotationSet> {
  return artifact.data === null || isReviewAnnotationSet(artifact.data);
}

function isLogicDiffArtifact(
  artifact: AnyCodeReviewArtifact,
): artifact is CodeReviewArtifact<LogicDiffDiagram> {
  return artifact.data === null || isLogicDiffDiagram(artifact.data);
}

function isDataModelArtifact(
  artifact: AnyCodeReviewArtifact,
): artifact is CodeReviewArtifact<DataModelDiffDiagram> {
  return artifact.data === null || isDataModelDiffDiagram(artifact.data);
}

export async function setCodeReviewArtifact(
  projectId: string,
  worktreeId: string,
  key: 'annotations' | 'logicDiff' | 'dataModelDiff',
  artifact: AnyCodeReviewArtifact,
): Promise<CodeReviewFile | null> {
  const filePath = getCodeReviewStateFilePath(projectId, worktreeId);
  return runCodeReviewMutation(projectId, worktreeId, () =>
    withFileLock(filePath, async () => {
      const { file, unreadable } = await readStoredState(
        projectId,
        worktreeId,
        filePath,
      );
      const next: CodeReviewFile = { ...file, diagrams: { ...file.diagrams } };
      if (key === 'annotations' && isAnnotationsArtifact(artifact)) {
        next.annotations = artifact;
      } else if (key === 'logicDiff' && isLogicDiffArtifact(artifact)) {
        next.diagrams.logicDiff = artifact;
      } else if (key === 'dataModelDiff' && isDataModelArtifact(artifact)) {
        next.diagrams.dataModelDiff = artifact;
      } else {
        return file;
      }
      await writeFileState(projectId, worktreeId, next, unreadable, filePath);
      return next;
    }),
  );
}

export async function removeCodeReviewDiagramArtifact(
  projectId: string,
  worktreeId: string,
  key: 'dataModelDiff',
  expectedFingerprint: string,
): Promise<CodeReviewFile | null> {
  const filePath = getCodeReviewStateFilePath(projectId, worktreeId);
  return runCodeReviewMutation(projectId, worktreeId, () =>
    withFileLock(filePath, async () => {
      const { file, unreadable } = await readStoredState(
        projectId,
        worktreeId,
        filePath,
      );
      const existing = file.diagrams[key];
      if (!existing) {
        return file;
      }
      if (
        existing.derivedFromFingerprint !== expectedFingerprint &&
        existing.status !== 'generating'
      ) {
        return file;
      }
      const nextDiagrams = { ...file.diagrams };
      delete nextDiagrams[key];
      const next: CodeReviewFile = { ...file, diagrams: nextDiagrams };
      await writeFileState(projectId, worktreeId, next, unreadable, filePath);
      return next;
    }),
  );
}

export async function reevaluateReviewAnchors(
  projectId: string,
  worktreeId: string,
): Promise<CodeReviewFile | null> {
  const filePath = getCodeReviewStateFilePath(projectId, worktreeId);
  return runCodeReviewMutation(projectId, worktreeId, () =>
    withFileLock(filePath, async () => {
      const { file, unreadable } = await readStoredState(
        projectId,
        worktreeId,
        filePath,
      );
      if (file.commentThreads.length === 0) {
        return file;
      }
      const contentCache = new Map<string, string | null>();
      const readWorkingTreeFile = async (
        repoId: string | undefined,
        relativePath: string,
      ): Promise<string | null> => {
        const cacheKey = `${repoId ?? ''}:${relativePath}`;
        const cached = contentCache.get(cacheKey);
        if (cached !== undefined) {
          return cached;
        }
        let content: string | null = null;
        try {
          const resolveRepoId = repoId === 'default' ? undefined : repoId;
          const repoRoot = resolveWorktreeCwd(
            projectId,
            worktreeId,
            resolveRepoId,
          );
          const target = resolve(repoRoot, relativePath);
          if (isAbsolute(relativePath) || !isPathInside(repoRoot, target)) {
            content = null;
          } else {
            const info = await lstat(target);
            if (!info.isFile()) {
              content = null;
            } else {
              const [repoRealPath, targetRealPath] = await Promise.all([
                realpath(repoRoot),
                realpath(target),
              ]);
              content = isPathInside(repoRealPath, targetRealPath)
                ? await readFile(target, 'utf8')
                : null;
            }
          }
        } catch {
          content = null;
        }
        contentCache.set(cacheKey, content);
        return content;
      };
      const nextThreads: ReviewCommentThread[] = [];
      for (const thread of file.commentThreads) {
        const { anchor } = thread;
        if (
          anchor.source !== 'code' ||
          anchor.unanchored === true ||
          anchor.filePath === undefined
        ) {
          nextThreads.push(
            thread.anchorState === 'matched'
              ? thread
              : { ...thread, anchorState: 'matched' },
          );
          continue;
        }
        if (anchor.side === 'old') {
          nextThreads.push(
            thread.anchorState === 'matched'
              ? thread
              : { ...thread, anchorState: 'matched' },
          );
          continue;
        }
        const content = await readWorkingTreeFile(
          anchor.repoId,
          anchor.filePath,
        );
        const matched = content !== null && content.includes(anchor.quote);
        const nextState = matched ? 'matched' : 'outdated';
        nextThreads.push(
          thread.anchorState === nextState
            ? thread
            : { ...thread, anchorState: nextState },
        );
      }
      const next: CodeReviewFile = { ...file, commentThreads: nextThreads };
      await writeFileState(projectId, worktreeId, next, unreadable, filePath);
      return next;
    }),
  );
}
