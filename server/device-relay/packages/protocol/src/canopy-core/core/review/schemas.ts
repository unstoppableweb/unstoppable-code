import { z } from 'zod';

import { CanopyStreamCursorSchema } from '../../definitions';
import { isSafePortableRelativePath } from '../../../safe-relative-path';

const id = z.string().min(1).max(512);

const scopeId = id.regex(/^[a-z0-9][a-z0-9-]*$/);

export const ReviewScopeSchema = z.strictObject({
  projectId: scopeId,
  worktreeId: scopeId,
});
export type ReviewScope = z.output<typeof ReviewScopeSchema>;

export const ReviewRelativePathSchema = z
  .string()
  .min(1)
  .max(4_096)
  .refine(isSafePortableRelativePath, 'Expected a repository-relative path.');

const side = z.enum(['old', 'new']);

export const REVIEW_DIFF_SOURCES = [
  'uncommitted',
  'committed',
  'combined',
  'turn',
] as const;

export const ReviewDiffIdentitySchema = z.looseObject({
  source: z.enum(REVIEW_DIFF_SOURCES),
  snapshotId: z.string().min(1),
  previousPath: ReviewRelativePathSchema.optional(),
  startTree: z.string().optional(),
  endTree: z.string().optional(),
});

export const ReviewCommentAnchorSchema = z
  .looseObject({
    source: z.enum(['code', 'diagram']),
    view: z.enum(['file', 'diff']).optional(),
    diff: ReviewDiffIdentitySchema.optional(),
    diagramFingerprint: z.string().optional(),
    quote: z.string(),
    repoId: z.string().optional(),
    filePath: ReviewRelativePathSchema.optional(),
    side: side.optional(),
    lineStart: z.number().optional(),
    lineEnd: z.number().optional(),
    diagramKind: z.enum(['logicDiff', 'dataModelDiff']).optional(),
    nodeId: z.string().optional(),
    annotationId: z.string().optional(),
    unanchored: z.boolean().optional(),
  })
  .refine(
    (anchor) => anchor.view !== 'diff' || anchor.diff !== undefined,
    'A diff-view anchor names its comparison.',
  );

export const ReviewCommentSchema = z.looseObject({
  id: z.string(),
  author: z.enum(['user', 'agent']),
  body: z.string(),
  createdAt: z.string(),
  staged: z.boolean().optional(),
});

export const REVIEW_THREAD_STATUSES = ['open', 'resolved'] as const;

export const ReviewCommentThreadSchema = z.looseObject({
  id: z.string(),
  status: z.enum(REVIEW_THREAD_STATUSES),
  createdAt: z.string(),
  anchor: ReviewCommentAnchorSchema,
  anchorState: z.enum(['matched', 'outdated']),
  comments: z.array(ReviewCommentSchema),
});
export type ReviewCommentThread = z.output<typeof ReviewCommentThreadSchema>;

export const ReviewAnnotationSchema = z.looseObject({
  id: z.string(),
  repoId: z.string(),
  filePath: ReviewRelativePathSchema,
  side,
  lineStart: z.number(),
  lineEnd: z.number(),
  kind: z.enum(['explanation', 'caution', 'context']),
  title: z.string(),
  body: z.string(),
});

export const ReviewAnnotationSetSchema = z.looseObject({
  schemaVersion: z.literal(1),
  annotations: z.array(ReviewAnnotationSchema),
});

export const ReviewDiagramSchema = z.looseObject({
  schemaVersion: z.literal(1),
});

export const REVIEW_ARTIFACT_STATUSES = [
  'pending',
  'generating',
  'ready',
  'stale',
  'error',
] as const;

const artifactEnvelope = {
  derivedFromFingerprint: z.string(),
  status: z.enum(REVIEW_ARTIFACT_STATUSES),
  generatedAt: z.string().optional(),
  error: z.string().optional(),
};

export const ReviewAnnotationsArtifactSchema = z.looseObject({
  data: ReviewAnnotationSetSchema.nullable(),
  ...artifactEnvelope,
  skippedAnnotations: z.number().int().min(1).optional(),
});

export const ReviewDiagramArtifactSchema = z.looseObject({
  data: ReviewDiagramSchema.nullable(),
  ...artifactEnvelope,
});

export const CodeReviewRecordSchema = z.looseObject({
  version: z.literal(1),
  armed: z.boolean(),
  armedAt: z.string().optional(),
  commentThreads: z.array(ReviewCommentThreadSchema),
  annotations: ReviewAnnotationsArtifactSchema.optional(),
  diagrams: z.looseObject({
    logicDiff: ReviewDiagramArtifactSchema.optional(),
    dataModelDiff: ReviewDiagramArtifactSchema.optional(),
  }),
});
export type CodeReviewRecord = z.output<typeof CodeReviewRecordSchema>;

const skippedCommentThreads = z.number().int().min(1).optional();

export const REVIEW_STATE_FAILURES = [
  'read_failed',
  'invalid_json',
  'unsupported_version',
  'lossy_state',
] as const;
export type ReviewStateFailure = (typeof REVIEW_STATE_FAILURES)[number];
export const ReviewStateFailureSchema = z.enum(REVIEW_STATE_FAILURES);

export const ReviewGetParamsSchema = z.strictObject({
  scope: ReviewScopeSchema,
});
export const ReviewGetResultSchema = z.strictObject({
  review: CodeReviewRecordSchema,
  fingerprint: z.string().min(1),
  skippedCommentThreads,
  stateFailure: ReviewStateFailureSchema.optional(),
});

export const ReviewArmParamsSchema = z.strictObject({
  scope: ReviewScopeSchema,
});
export type ReviewArmParams = z.output<typeof ReviewArmParamsSchema>;
export const ReviewCreateParamsSchema = z.strictObject({
  scope: ReviewScopeSchema,
});

export const REVIEW_GENERATION_STATUSES = [
  'fresh',
  'empty',
  'generated',
  'error',
  'queued',
  'stopped',
] as const;

export const ReviewGenerationResultSchema = z.strictObject({
  status: z.enum(REVIEW_GENERATION_STATUSES),
  error: z.string().optional(),
});

export const ReviewViewSetOpenParamsSchema = z.strictObject({
  scope: ReviewScopeSchema,
  open: z.boolean(),
  consumerId: scopeId.optional(),
});
export type ReviewViewSetOpenParams = z.output<
  typeof ReviewViewSetOpenParamsSchema
>;

export const ReviewViewSetOpenResultSchema = z.strictObject({
  openConsumers: z.number().int().min(0),
});
export type ReviewViewSetOpenResult = z.output<
  typeof ReviewViewSetOpenResultSchema
>;

export const REVIEW_REQUEST_MAX_THREADS = 1_000;
export const REVIEW_REQUEST_MAX_THREAD_COMMENTS = 500;

export const ReviewCommentThreadInputSchema = ReviewCommentThreadSchema.extend({
  comments: z
    .array(ReviewCommentSchema)
    .max(REVIEW_REQUEST_MAX_THREAD_COMMENTS),
});

export const ReviewCommentUpsertParamsSchema = z.strictObject({
  scope: ReviewScopeSchema,
  commentThreads: z
    .array(ReviewCommentThreadInputSchema)
    .max(REVIEW_REQUEST_MAX_THREADS),
  baseCommentThreadIds: z
    .array(z.string())
    .max(REVIEW_REQUEST_MAX_THREADS)
    .optional(),
  baseCommentThreads: z
    .array(ReviewCommentThreadInputSchema)
    .max(REVIEW_REQUEST_MAX_THREADS)
    .optional(),
});
export type ReviewCommentUpsertParams = z.output<
  typeof ReviewCommentUpsertParamsSchema
>;

export const ReviewCommentReplyParamsSchema = z.strictObject({
  scope: ReviewScopeSchema,
  threadId: id,
  body: z.string(),
  resolve: z.boolean().optional(),
});
export type ReviewCommentReplyParams = z.output<
  typeof ReviewCommentReplyParamsSchema
>;

export const ReviewCommentResolveParamsSchema = z.strictObject({
  scope: ReviewScopeSchema,
  threadId: id,
  resolved: z.boolean(),
});

export const ReviewWriteResultSchema = z.strictObject({
  review: CodeReviewRecordSchema,
});

export const ReviewEventsParamsSchema = z.strictObject({
  scope: ReviewScopeSchema,
  cursor: CanopyStreamCursorSchema.nullable().optional(),
});

export const ReviewEventSchema = z.discriminatedUnion('type', [
  z.strictObject({
    type: z.literal('review.updated'),
    scope: ReviewScopeSchema,
    fingerprint: z.string().min(1),
    review: CodeReviewRecordSchema,
    skippedCommentThreads,
  }),
]);
export type ReviewEvent = z.output<typeof ReviewEventSchema>;
