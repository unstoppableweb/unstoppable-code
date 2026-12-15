import {
  isFileDiffContextShape,
  type CodeReviewFile,
  type CodeReviewStateMutationFailure,
  type ReviewCommentAnchor,
  type ReviewCommentThread,
  type ReviewDiffIdentity,
} from '@canopy/core-runtime/review';
import type { FileDiffContext } from '@canopy/agent-transcript/chat-state/code-review';
export type { FileDiffContext } from '@canopy/agent-transcript/chat-state/code-review';

export type {
  CodeReviewAnnotationsArtifact,
  CodeReviewArtifact,
  CodeReviewDiagrams,
  CodeReviewFile,
  CodeReviewStateMutationFailure,
  ReviewAnchorState,
  ReviewAnnotation,
  ReviewAnnotationKind,
  ReviewAnnotationSet,
  ReviewComment,
  ReviewCommentAnchor,
  ReviewCommentAuthor,
  ReviewCommentSide,
  ReviewCommentSource,
  ReviewCommentThread,
  ReviewCommentThreadStatus,
  ReviewDiagramKind,
  ReviewDiffIdentity,
} from '@canopy/core-runtime/review';
export {
  emptyCodeReviewFile,
  isReviewAnnotation,
  isReviewAnnotationSet,
  isReviewCommentThread,
  normalizeCodeReviewFile,
} from '@canopy/core-runtime/review';

type Assert<T extends true> = T;
type Equals<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;
/** Stops compiling if the review diff source union drifts from this one. */
export type ReviewDiffSourceMatchesFileDiffContext = Assert<
  Equals<ReviewDiffIdentity['source'], FileDiffContext['source']>
>;

export function isFileDiffContext(value: unknown): value is FileDiffContext {
  return isFileDiffContextShape(value);
}

/** Shared by submitted prompts and agent tool output. Never treat diff lines as disk lines. */
export function describeReviewCommentContext(
  anchor: ReviewCommentAnchor,
): string {
  if (anchor.source === 'diagram')
    return `Change diagram: ${anchor.diagramKind ?? 'diagram'}; node ${anchor.nodeId ?? 'general'}; snapshot ${anchor.diagramFingerprint ?? 'unknown'}`;
  if (anchor.view !== 'diff') return 'File view';
  const diff = anchor.diff;
  return `Diff view; source ${diff?.source ?? 'unknown'}; snapshot ${diff?.snapshotId ?? 'unknown'}; side ${anchor.side ?? 'unspecified'}${anchor.repoId ? `; repository ${anchor.repoId}` : ''}${diff?.previousPath ? `; previous path ${diff.previousPath}` : ''}${diff?.startTree ? `; trees ${diff.startTree} → ${diff.endTree}` : ''}`;
}

// ---------------------------------------------------------------------------
// IPC wire/request types
// ---------------------------------------------------------------------------

export interface CodeReviewScopeRequest {
  projectId: string;
  worktreeId: string;
}

export type CodeReviewGetRequest = CodeReviewScopeRequest;

export interface CodeReviewGetResponse {
  review: CodeReviewFile;
  fingerprint: string;
  /** Display may be degraded; mutations recheck admission under the file lock. */
  mutationFailure?: CodeReviewStateMutationFailure;
  /**
   * Stored comment threads the reader couldn't use, so they aren't in
   * `review` (CAN-6667). Writes keep them on disk as they were. Absent when
   * there are none.
   */
  skippedCommentThreads?: number;
}

export type CodeReviewArmRequest = CodeReviewScopeRequest;
export type CodeReviewGenerateRequest = CodeReviewScopeRequest;

export interface CodeReviewGenerationResult {
  status: 'fresh' | 'empty' | 'generated' | 'error' | 'queued' | 'stopped';
  error?: string;
}

export interface CodeReviewSaveCommentsRequest extends CodeReviewScopeRequest {
  commentThreads: ReviewCommentThread[];
  baseCommentThreadIds?: string[];
  /** Full renderer snapshot used for field-level three-way merging. */
  baseCommentThreads?: ReviewCommentThread[];
}

export interface CodeReviewUpdatedEvent {
  projectId: string;
  worktreeId: string;
  fingerprint: string;
  review: CodeReviewFile;
  /** As on `CodeReviewGetResponse`. */
  skippedCommentThreads?: number;
}

/**
 * Register the real project and worktree a code-review chat scope runs
 * against. The code-review scope uses `projectId = CODE_REVIEW_CHAT_PROJECT_ID`
 * and `worktreeId = buildCodeReviewScopeKey(projectId, worktreeId)`; main
 * builds that key and maps it back to the real ids.
 */
export interface RegisterCodeReviewRequest {
  worktreeId: string;
  projectId: string;
}

export interface CodeReviewModalOpenRequest extends CodeReviewScopeRequest {
  open: boolean;
  consumerId?: string;
}

export interface CodeReviewApi {
  get(request: CodeReviewGetRequest): Promise<CodeReviewGetResponse>;
  arm(request: CodeReviewArmRequest): Promise<CodeReviewGenerationResult>;
  generate(
    request: CodeReviewGenerateRequest,
  ): Promise<CodeReviewGenerationResult>;
  saveComments(
    request: CodeReviewSaveCommentsRequest,
  ): Promise<CodeReviewFile | null>;
  registerTarget(request: RegisterCodeReviewRequest): Promise<void>;
  setModalOpen(request: CodeReviewModalOpenRequest): Promise<void>;
  onUpdated(callback: (event: CodeReviewUpdatedEvent) => void): () => void;
}
