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

type AnnotationsRecord = NonNullable<CodeReviewRecord['annotations']>;
type DiagramsRecord = CodeReviewRecord['diagrams'];
type DiagramRecord = NonNullable<DiagramsRecord['logicDiff']>;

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

export type ReviewGetStored = Pick<
  ReviewStateProjection,
  'review' | 'mutationFailure' | 'skippedCommentThreads'
>;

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
