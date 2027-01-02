import {
  isFileDiffContextShape,
  type CodeReviewFile,
  type CodeReviewSaveCommentsRequest,
  type CodeReviewStateMutationFailure,
  type ReviewDiffIdentity,
} from '@canopy/core-runtime/review';
import type { FileDiffContext } from '@canopy/agent-transcript/chat-state/code-review';
export type { FileDiffContext } from '@canopy/agent-transcript/chat-state/code-review';

export type {
  CodeReviewAnnotationsArtifact,
  CodeReviewArtifact,
  CodeReviewDiagrams,
  CodeReviewFile,
  CodeReviewSaveCommentsRequest,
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
  describeReviewCommentContext,
  emptyCodeReviewFile,
  isReviewAnnotation,
  isReviewAnnotationSet,
  isReviewCommentThread,
  normalizeCodeReviewFile,
} from '@canopy/core-runtime/review';

type Assert<T extends true> = T;
type Equals<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;
export type ReviewDiffSourceMatchesFileDiffContext = Assert<
  Equals<ReviewDiffIdentity['source'], FileDiffContext['source']>
>;

export function isFileDiffContext(value: unknown): value is FileDiffContext {
  return isFileDiffContextShape(value);
}

export interface CodeReviewScopeRequest {
  projectId: string;
  worktreeId: string;
}

export type CodeReviewGetRequest = CodeReviewScopeRequest;

export interface CodeReviewGetResponse {
  review: CodeReviewFile;
  fingerprint: string;
  mutationFailure?: CodeReviewStateMutationFailure;
  skippedCommentThreads?: number;
}

export type CodeReviewArmRequest = CodeReviewScopeRequest;
export type CodeReviewGenerateRequest = CodeReviewScopeRequest;

export interface CodeReviewGenerationResult {
  status: 'fresh' | 'empty' | 'generated' | 'error' | 'queued' | 'stopped';
  error?: string;
}

export interface CodeReviewUpdatedEvent {
  projectId: string;
  worktreeId: string;
  fingerprint: string;
  review: CodeReviewFile;
  skippedCommentThreads?: number;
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
  setModalOpen(request: CodeReviewModalOpenRequest): Promise<void>;
  onUpdated(callback: (event: CodeReviewUpdatedEvent) => void): () => void;
}
