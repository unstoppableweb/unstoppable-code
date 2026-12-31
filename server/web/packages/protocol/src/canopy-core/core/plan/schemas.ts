import { z } from 'zod';

import { boundedRecord } from '../../bounded-record';
import { CanopyStreamCursorSchema } from '../../definitions';
import type { UsageInitiationSource } from '../../../observability';
import { isSafePortableRelativePath } from '../../../safe-relative-path';

const id = z.string().min(1).max(512);
const timestamp = z.string().min(1).max(64);

const scopeId = id.regex(/^[a-z0-9][a-z0-9-]*$/);

export const PlanScopeSchema = z.strictObject({
  projectId: scopeId,
  worktreeId: scopeId,
});
export type PlanScope = z.output<typeof PlanScopeSchema>;

export const PlanRelativePathSchema = z
  .string()
  .min(1)
  .max(4_096)
  .refine(isSafePortableRelativePath, 'Expected a worktree-relative path.');

export const PLAN_SOURCES = [
  'copilot',
  'antigravity',
  'opencode',
  'cursor',
  'claude',
  'codex',
  'ollama',
  'pipeline',
  'imported',
  'detected',
] as const;
export const PlanSourceSchema = z.enum(PLAN_SOURCES);
export type PlanSource = z.output<typeof PlanSourceSchema>;

export const PLAN_REVIEW_STATUSES = [
  'pending',
  'approved',
  'dismissed',
] as const;
export const PlanReviewStatusSchema = z.enum(PLAN_REVIEW_STATUSES);

export const PlanEditSourceSchema = z.enum(['agent', 'pipeline']);

export const PLAN_INITIATION_SOURCES = [
  'user',
  'hook',
  'automation',
  'app_advisor',
  'portal',
  'unknown',
] as const satisfies readonly UsageInitiationSource[];
export const PlanInitiationSourceSchema = z.enum(PLAN_INITIATION_SOURCES);

export const PlanRevisionSchema = z.looseObject({
  revisionNumber: z.number().int().min(1),
  content: z.string(),
  source: PlanSourceSchema,
  reviewStatus: PlanReviewStatusSchema,
  createdAt: timestamp,
  approvedAt: timestamp.optional(),
  dismissedAt: timestamp.optional(),
  proposalRequestId: id.optional(),
});

export const PLAN_DIAGRAM_KINDS = [
  'sequence',
  'logicDiff',
  'dataModelDiff',
] as const;
export const PlanDiagramKindSchema = z.enum(PLAN_DIAGRAM_KINDS);

export const PLAN_DIAGRAM_STATUSES = [
  'pending',
  'generating',
  'ready',
  'stale',
  'error',
] as const;

export const PlanDiagramArtifactSchema = z.looseObject({
  data: z.unknown(),
  derivedFromRevision: z.number(),
  status: z.enum(PLAN_DIAGRAM_STATUSES),
  generatedAt: z.unknown().optional(),
  error: z.unknown().optional(),
});

export const PlanDiagramArtifactsSchema = z.looseObject({
  sequence: PlanDiagramArtifactSchema.optional(),
  logicDiff: PlanDiagramArtifactSchema.optional(),
  dataModelDiff: PlanDiagramArtifactSchema.optional(),
});

export const PlanRecordSchema = z.looseObject({
  id,
  projectId: scopeId,
  worktreeId: scopeId,
  source: PlanSourceSchema,
  title: z.string(),
  content: z.string(),
  reviewStatus: PlanReviewStatusSchema,
  createdAt: timestamp,
  updatedAt: timestamp,
  latestRevisionNumber: z.number().int().min(1),
  revisions: z.array(PlanRevisionSchema),
  linkedExecutionIds: z.array(id),
  approvedAt: timestamp.optional(),
  dismissedAt: timestamp.optional(),
  hidden: z.boolean().optional(),
  proposalChatId: id.optional(),
  lastEditSource: PlanEditSourceSchema.optional(),
  sourceFilePath: PlanRelativePathSchema.optional(),
  sourceRepoId: id.optional(),
  diagrams: PlanDiagramArtifactsSchema.optional(),
});
export type PlanRecord = z.output<typeof PlanRecordSchema>;

export const PlanListParamsSchema = z.strictObject({
  scope: PlanScopeSchema,
});
export const PlanListResultSchema = z.strictObject({
  plans: z.array(PlanRecordSchema),
  skipped: z.number().int().min(1).optional(),
});

export const PlanGetParamsSchema = z.strictObject({
  scope: PlanScopeSchema,
  planId: id,
});
export const PlanGetResultSchema = z.strictObject({
  plan: PlanRecordSchema.nullable(),
});

const planFileRef = z.strictObject({
  scope: PlanScopeSchema,
  planId: scopeId,
});
export const PlanFileVisibilityParamsSchema = planFileRef.extend({
  cursor: CanopyStreamCursorSchema.optional(),
});
export type PlanFileVisibilityParams = z.output<
  typeof PlanFileVisibilityParamsSchema
>;

const planFileHash = z.string().regex(/^[a-f0-9]{64}$/);
export const PlanFileCheckParamsSchema = planFileRef.extend({
  phase: z.enum(['observe', 'refresh']),
  fileHash: planFileHash,
  baselineHash: planFileHash.nullable(),
  activeTurns: z.number().int().nonnegative(),
});
export type PlanFileCheckParams = z.output<typeof PlanFileCheckParamsSchema>;

export const PlanFileCheckResultSchema = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('ignore') }),
  z.strictObject({ action: z.literal('park') }),
  z.strictObject({ action: z.literal('baseline') }),
  z.strictObject({
    action: z.literal('debounce'),
    delayMs: z.number().int().positive(),
  }),
  z.strictObject({
    action: z.literal('apply'),
    expectedRevision: z.number().int().positive(),
  }),
]);
export type PlanFileCheckResult = z.output<typeof PlanFileCheckResultSchema>;

export const PlanCreateParamsSchema = z.strictObject({
  scope: PlanScopeSchema,
  source: PlanSourceSchema,
  content: z.string(),
  title: z.string().min(1).max(512).optional(),
  planId: id.optional(),
  proposalRequestId: id.optional(),
  reviewStatus: PlanReviewStatusSchema.optional(),
  linkedExecutionId: id.optional(),
  chatId: id.optional(),
  sourceFilePath: PlanRelativePathSchema.optional(),
  sourceRepoId: id.optional(),
  initiationSource: PlanInitiationSourceSchema.optional(),
});

export const PlanUpdateParamsSchema = z.strictObject({
  scope: PlanScopeSchema,
  planId: id,
  expectedRevision: z.number().int().min(1).optional(),
  expectedSource: PlanSourceSchema.optional(),
  expectedReviewStatus: PlanReviewStatusSchema.optional(),
  proposalRequestId: id.optional(),
  content: z.string().optional(),
  title: z.string().min(1).max(512).optional(),
  source: PlanSourceSchema.optional(),
  reviewStatus: PlanReviewStatusSchema.optional(),
  linkedExecutionId: id.optional(),
  approvedAt: timestamp.nullable().optional(),
  dismissedAt: timestamp.nullable().optional(),
  hidden: z.boolean().optional(),
  chatId: id.optional(),
  lastEditSource: PlanEditSourceSchema.optional(),
  initiationSource: PlanInitiationSourceSchema.optional(),
});

export const PlanWriteResultSchema = z.strictObject({
  plan: PlanRecordSchema.nullable(),
});

export const PlanDeleteParamsSchema = z.strictObject({
  scope: PlanScopeSchema,
  planId: id,
});
export const PlanDeleteResultSchema = z.strictObject({
  deleted: z.boolean(),
});

export const PlanImportParamsSchema = z.strictObject({
  scope: PlanScopeSchema,
  repoId: id,
  path: PlanRelativePathSchema,
  initiationSource: PlanInitiationSourceSchema.optional(),
});
export type PlanImportParams = z.output<typeof PlanImportParamsSchema>;
export const PlanImportResultSchema = z.strictObject({
  plan: PlanRecordSchema,
});

export const PlanDiagramGenerateParamsSchema = z.strictObject({
  scope: PlanScopeSchema,
  planId: id,
  expectedRevision: z.number().int().min(1).optional(),
  kinds: z
    .array(PlanDiagramKindSchema)
    .min(1)
    .max(PLAN_DIAGRAM_KINDS.length)
    .optional(),
  initiationSource: PlanInitiationSourceSchema.optional(),
});
export type PlanDiagramGenerateParams = z.output<
  typeof PlanDiagramGenerateParamsSchema
>;

export const PLAN_DIAGRAM_GENERATE_STATUSES = [
  'started',
  'queued',
  'missing',
] as const;

export const PlanDiagramGenerateResultSchema = z.strictObject({
  status: z.enum(PLAN_DIAGRAM_GENERATE_STATUSES),
  revision: z.number().int().min(1).optional(),
});
export type PlanDiagramGenerateResult = z.output<
  typeof PlanDiagramGenerateResultSchema
>;

export const DETECTED_PLAN_STATUSES = [
  'detected',
  'dismissed',
  'imported',
] as const;

export const DetectedPlanSchema = z.looseObject({
  id,
  sourceRepoId: id,
  sourceFilePath: PlanRelativePathSchema,
  status: z.enum(DETECTED_PLAN_STATUSES),
  bannerSeen: z.boolean(),
  detectedInChatId: id,
  detectedAt: timestamp,
  importedPlanId: id.optional(),
});
export type DetectedPlan = z.output<typeof DetectedPlanSchema>;

export const DetectedPlanListParamsSchema = z.strictObject({
  scope: PlanScopeSchema,
});
export const DetectedPlanListResultSchema = z.strictObject({
  detected: z.array(DetectedPlanSchema),
});

export const DetectedPlanScanParamsSchema = z.strictObject({
  scope: PlanScopeSchema,
  chatId: id,
  candidatePaths: z.array(z.string().min(1).max(4_096)).max(10_000),
});
export const DetectedPlanScanResultSchema = z.strictObject({
  detected: z.array(DetectedPlanSchema),
  newlyDetected: z.array(DetectedPlanSchema),
});

export const DetectedPlanUpdateParamsSchema = z.strictObject({
  scope: PlanScopeSchema,
  entryId: id,
  status: z.enum(DETECTED_PLAN_STATUSES).optional(),
  bannerSeen: z.boolean().optional(),
  importedPlanId: id.optional(),
});
export const DetectedPlanUpdateResultSchema = z.strictObject({
  detected: z.array(DetectedPlanSchema),
});

export const DetectedPlanClearParamsSchema = z.strictObject({
  scope: PlanScopeSchema,
  storageKey: scopeId,
});
export const DetectedPlanClearResultSchema = z.strictObject({
  removed: z.boolean(),
});

export const PlanEventsParamsSchema = z.strictObject({
  scope: PlanScopeSchema,
  cursor: CanopyStreamCursorSchema.nullable().optional(),
});

export const PlanEventSchema = z.discriminatedUnion('type', [
  z.strictObject({
    type: z.literal('plan.upserted'),
    scope: PlanScopeSchema,
    plan: PlanRecordSchema,
  }),
  z.strictObject({
    type: z.literal('plan.removed'),
    scope: PlanScopeSchema,
    planId: id,
  }),
  z.strictObject({
    type: z.literal('detected.changed'),
    scope: PlanScopeSchema,
    detected: z.array(DetectedPlanSchema),
  }),
]);
export type PlanEvent = z.output<typeof PlanEventSchema>;

const storedPlan = (): z.ZodRecord<z.ZodString, z.ZodUnknown> =>
  boundedRecord(z.record(z.string(), z.unknown()), 256);
export const PlanRecordWriteSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('replace'),
    planId: id,
    expectedHash: z.string().regex(/^[0-9a-f]{64}$/),
    plan: storedPlan(),
  }),
  z.strictObject({
    kind: z.literal('diagram'),
    planId: id,
    key: PlanDiagramKindSchema,
    artifact: PlanDiagramArtifactSchema,
  }),
  z.strictObject({
    kind: z.literal('removeDataModelDiagram'),
    planId: id,
    expectedRevision: z.number().int().min(0),
  }),
  z.strictObject({ kind: z.literal('clear') }),
  z.strictObject({
    kind: z.literal('install'),
    plans: z.array(storedPlan()).max(10_000),
  }),
]);
export const PlanRecordWriteParamsSchema = z.strictObject({
  scope: PlanScopeSchema,
  write: PlanRecordWriteSchema,
});
export type PlanCreateParams = z.output<typeof PlanCreateParamsSchema>;
export type PlanUpdateParams = z.output<typeof PlanUpdateParamsSchema>;
export type PlanDeleteParams = z.output<typeof PlanDeleteParamsSchema>;
export type PlanRecordWriteParams = z.output<
  typeof PlanRecordWriteParamsSchema
>;
export const PlanRecordWriteResultSchema = z.strictObject({
  plan: z.record(z.string(), z.unknown()).nullable(),
});

const text = z.string().max(1_000_000);
export const MAX_PLAN_COMMENT_THREADS = 1_000;
export const MAX_PLAN_COMMENTS_PER_THREAD = 2_000;
export const PlanCommentThreadsSchema = z
  .array(
    z.object({
      id,
      status: z.enum(['open', 'resolved']),
      createdAt: timestamp,
      anchor: z.object({
        quote: text,
        renderedText: text.optional(),
        lineStart: z.number().int().min(0).optional(),
        lineEnd: z.number().int().min(0).optional(),
        planNodeId: id.optional(),
        headingPath: z.array(text).max(64).optional(),
        unanchored: z.boolean().optional(),
        source: z.enum(['document', 'diagram']).optional(),
        diagramKind: PlanDiagramKindSchema.optional(),
      }),
      anchorState: z.enum(['matched', 'outdated']),
      comments: z
        .array(
          z.object({
            id,
            author: z.enum(['user', 'agent', 'remote']),
            remoteAuthor: z
              .object({ userId: text, displayName: text.nullable() })
              .optional(),
            body: text,
            createdAt: timestamp,
            staged: z.boolean().optional(),
            submittedToChat: z.boolean().optional(),
          }),
        )
        .max(MAX_PLAN_COMMENTS_PER_THREAD),
    }),
  )
  .max(MAX_PLAN_COMMENT_THREADS);

export const PlanCommentsSaveParamsSchema = z.strictObject({
  scope: PlanScopeSchema,
  planId: id,
  commentThreads: PlanCommentThreadsSchema.optional(),
  reply: z
    .strictObject({
      threadId: id,
      comment: z.strictObject({
        id,
        author: z.literal('agent'),
        body: text,
        createdAt: timestamp,
        staged: z.literal(false),
      }),
      resolve: z.boolean().optional(),
      requireSubmitted: z.boolean().optional(),
    })
    .optional(),
});
export type PlanCommentsSaveParams = z.output<
  typeof PlanCommentsSaveParamsSchema
>;
export const PlanCommentsSaveResultSchema = z.strictObject({
  plan: z.record(z.string(), z.unknown()).nullable(),
  outcome: z.enum([
    'applied',
    'not-submitted',
    'thread-missing',
    'plan-missing',
  ]),
});
export type PlanCommentsSaveResult = z.output<
  typeof PlanCommentsSaveResultSchema
>;

export const PlanCommentsRefreshParamsSchema = z.strictObject({
  commitToken: z.uuidv4().optional(),
  scope: PlanScopeSchema,
  planId: id,
  commentThreads: PlanCommentThreadsSchema.optional(),
  remoteId: id.optional(),
  prefetch: z.boolean().optional(),
});
export type PlanCommentsRefreshParams = z.output<
  typeof PlanCommentsRefreshParamsSchema
>;
export const PlanCommentsRefreshResultSchema = z.strictObject({
  plan: z.record(z.string(), z.unknown()).nullable(),
  changed: z.boolean(),
});

export const PlanShareScopeSchema = z.enum(['private', 'team', 'organization']);
export type PlanShareScopeParam = z.output<typeof PlanShareScopeSchema>;

export const PlanShareParamsSchema = z.strictObject({
  scope: PlanScopeSchema,
  planId: id,
  shareScope: PlanShareScopeSchema.optional(),
  teamId: id.optional(),
  organizationId: id.optional(),
});
export type PlanShareParams = z.output<typeof PlanShareParamsSchema>;

export const PlanUnshareParamsSchema = z.strictObject({
  scope: PlanScopeSchema,
  planId: id,
});
export type PlanUnshareParams = z.output<typeof PlanUnshareParamsSchema>;

export const PlanShareSyncParamsSchema = z.strictObject({
  scope: PlanScopeSchema,
  planId: id,
});
export type PlanShareSyncParams = z.output<typeof PlanShareSyncParamsSchema>;

export const PlanShareResultSchema = z.strictObject({
  plan: z.record(z.string(), z.unknown()).nullable(),
});
export type PlanShareResult = z.output<typeof PlanShareResultSchema>;

export const PlanShareSyncResultSchema = z.strictObject({
  queued: z.boolean(),
});
export type PlanShareSyncResult = z.output<typeof PlanShareSyncResultSchema>;

export const PlanShareEventsParamsSchema = z.strictObject({
  cursor: CanopyStreamCursorSchema.nullable().optional(),
});
export type PlanShareEventsParams = z.output<
  typeof PlanShareEventsParamsSchema
>;

export const PlanShareEventSchema = z.strictObject({
  type: z.literal('plan.updated'),
  scope: PlanScopeSchema,
  plan: z.record(z.string(), z.unknown()),
});
export type PlanShareEvent = z.output<typeof PlanShareEventSchema>;

export const PLAN_SHARE_CLOUD_ERROR_CODES = [
  'cloud-not-configured',
  'missing-api-key',
  'unsupported-capability',
  'http-error',
  'network-error',
  'invalid-response',
] as const;

export const PLAN_SHARE_FAILURE_STAGES = [
  'prepare',
  'access',
  'publish',
  'finish',
] as const;
