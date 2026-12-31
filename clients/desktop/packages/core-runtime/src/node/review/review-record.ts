import { posix } from 'node:path';
import {
  ReviewAnnotationSchema,
  ReviewAnnotationsArtifactSchema,
  ReviewCommentThreadSchema,
  ReviewDiagramArtifactSchema,
  type CodeReviewRecord,
} from '@canopy/protocol/canopy-core';
import type { CodeReviewFile } from '../../review';
import type { ReviewStateProjection } from './state-read';

/*
 * The stored review as `core.review.get` answers it (CAN-8939). Electron
 * main's adapter and the daemon's read both shape it here, so the two answer
 * the same record for the same file.
 */

type AnnotationsRecord = NonNullable<CodeReviewRecord['annotations']>;
type DiagramsRecord = CodeReviewRecord['diagrams'];
type DiagramRecord = NonNullable<DiagramsRecord['logicDiff']>;

/**
 * The annotations as `core.review` answers them. A path is normalised before
 * the repository-relative check, so `./src/a.ts` names `src/a.ts`; one whose
 * path still isn't repository-relative is left out on its own and counted in
 * `skippedAnnotations`.
 */
function annotationsRecord(
  artifact: NonNullable<CodeReviewFile['annotations']>,
): AnnotationsRecord | undefined {
  const stored = artifact.data?.annotations ?? [];
  const annotations = stored.flatMap((annotation) => {
    const parsed = ReviewAnnotationSchema.safeParse({
      ...annotation,
      filePath: posix.normalize(annotation.filePath),
    });
    return parsed.success ? [parsed.data] : [];
  });
  const skipped = stored.length - annotations.length;
  const parsed = ReviewAnnotationsArtifactSchema.safeParse({
    derivedFromFingerprint: artifact.derivedFromFingerprint,
    status: artifact.status,
    data: artifact.data === null ? null : { ...artifact.data, annotations },
    ...(artifact.generatedAt === undefined
      ? {}
      : { generatedAt: artifact.generatedAt }),
    ...(artifact.error === undefined ? {} : { error: artifact.error }),
    ...(skipped > 0 ? { skippedAnnotations: skipped } : {}),
  });
  return parsed.success ? parsed.data : undefined;
}

function diagramRecord(artifact: unknown): DiagramRecord | undefined {
  const parsed = ReviewDiagramArtifactSchema.safeParse(artifact);
  return parsed.success ? parsed.data : undefined;
}

/**
 * The stored review as `core.review` answers it, and how many stored threads
 * that leaves out: one persistence reads whose anchor path isn't
 * repository-relative. Persistence keeps such a thread on disk.
 */
export function reviewRecord(file: CodeReviewFile): {
  review: CodeReviewRecord;
  skippedCommentThreads: number;
} {
  const commentThreads = file.commentThreads.flatMap((thread) => {
    const parsed = ReviewCommentThreadSchema.safeParse(thread);
    return parsed.success ? [parsed.data] : [];
  });
  const diagrams: DiagramsRecord = {};
  const logicDiff = diagramRecord(file.diagrams.logicDiff);
  if (logicDiff) diagrams.logicDiff = logicDiff;
  const dataModelDiff = diagramRecord(file.diagrams.dataModelDiff);
  if (dataModelDiff) diagrams.dataModelDiff = dataModelDiff;
  const annotations = file.annotations && annotationsRecord(file.annotations);
  return {
    review: {
      version: 1,
      armed: file.armed,
      ...(file.armedAt === undefined ? {} : { armedAt: file.armedAt }),
      commentThreads,
      ...(annotations ? { annotations } : {}),
      diagrams,
    },
    skippedCommentThreads: file.commentThreads.length - commentThreads.length,
  };
}

/** What `core.review.get` reads before it answers: the stored review. */
export type ReviewGetStored = Pick<
  ReviewStateProjection,
  'review' | 'mutationFailure' | 'skippedCommentThreads'
>;

/**
 * `core.review.get`'s answer for a stored review and its fingerprint
 * (CAN-8939). Electron main's adapter and the daemon's read both answer
 * through it, so the two never shape the answer differently.
 */
export function reviewGetResult(
  stored: ReviewGetStored,
  fingerprint: string,
): {
  review: CodeReviewRecord;
  fingerprint: string;
  skippedCommentThreads?: number;
  stateFailure?: NonNullable<ReviewGetStored['mutationFailure']>['reason'];
} {
  const { review, skippedCommentThreads } = reviewRecord(stored.review);
  const skipped = (stored.skippedCommentThreads ?? 0) + skippedCommentThreads;
  return {
    review,
    fingerprint,
    ...(skipped > 0 ? { skippedCommentThreads: skipped } : {}),
    ...(stored.mutationFailure
      ? { stateFailure: stored.mutationFailure.reason }
      : {}),
  };
}
