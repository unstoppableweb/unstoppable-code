import { z } from 'zod';

import { boundedRecord } from '../../bounded-record';
import { CanopyStreamCursorSchema } from '../../definitions';
import type { UsageInitiationSource } from '../../../observability';
import { isSafePortableRelativePath } from '../../../safe-relative-path';

/*
 * Tracked and detected plans (CAN-4165). The plan record mirrors the desktop
 * store's v1 entries: stored plans keep fields this version does not know
 * (`looseObject`), as the store always has; operation params and results are
 * otherwise closed. Diagram artifacts are typed on the record (CAN-4167);
 * comment threads and sharing (CAN-4166) join it additively when that ticket
 * moves them.
 *
 * No host path crosses this contract. A plan's source file is a path relative
 * to its worktree (or one of its repositories), and an import names a file
 * the same way.
 */

const id = z.string().min(1).max(512);
const timestamp = z.string().min(1).max(64);

/**
 * Scope IDs name the host's storage directories, so they are slugs, as in
 * `core.annotation`: no separator, dot or percent-encoding reaches a path.
 */
const scopeId = id.regex(/^[a-z0-9][a-z0-9-]*$/);

export const PlanScopeSchema = z.strictObject({
  projectId: scopeId,
  worktreeId: scopeId,
});
export type PlanScope = z.output<typeof PlanScopeSchema>;

/**
 * A POSIX path inside the worktree or one of its repositories. Backslashes,
 * drive prefixes and `.` or `..` segments are refused, so no spelling of the
 * path can leave the worktree on any host.
 */
export const PlanRelativePathSchema = z
  .string()
  .min(1)
  .max(4_096)
  .refine(isSafePortableRelativePath, 'Expected a worktree-relative path.');

/** What wrote a plan. A write with any other source is refused. */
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

/** Which non-user writer made a plan's latest edit. */
export const PlanEditSourceSchema = z.enum(['agent', 'pipeline']);

/**
 * Who started a write, for the plan usage events only; it changes nothing
 * stored. An omitted source is recorded as unknown, as before.
 */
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
  /** The proposal request that wrote this revision; a replay returns it. */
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

/**
 * One generated diagram. It accepts what the desktop store reads
 * (`isPlanDiagramArtifacts`), so typing it hides no stored plan: `data` is the
 * kind's diagram, or null until the first generation completes.
 */
export const PlanDiagramArtifactSchema = z.looseObject({
  data: z.unknown(),
  /** The plan revision the diagram was generated from. */
  derivedFromRevision: z.number(),
  status: z.enum(PLAN_DIAGRAM_STATUSES),
  /**
   * The generator writes an ISO timestamp and a failure message; the store
   * never checks either, so any stored value is read as it is.
   */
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
  /** The latest revision's number; revisions are numbered from 1. */
  latestRevisionNumber: z.number().int().min(1),
  revisions: z.array(PlanRevisionSchema),
  linkedExecutionIds: z.array(id),
  approvedAt: timestamp.optional(),
  dismissedAt: timestamp.optional(),
  hidden: z.boolean().optional(),
  /** The chat whose proposal created the plan (Cursor proposals). */
  proposalChatId: id.optional(),
  lastEditSource: PlanEditSourceSchema.optional(),
  sourceFilePath: PlanRelativePathSchema.optional(),
  sourceRepoId: id.optional(),
  diagrams: PlanDiagramArtifactsSchema.optional(),
});
export type PlanRecord = z.output<typeof PlanRecordSchema>;

// --- Tracked plans -----------------------------------------------------------

export const PlanListParamsSchema = z.strictObject({
  scope: PlanScopeSchema,
});
export const PlanListResultSchema = z.strictObject({
  /** Most recently updated first. A cowork scope has none. */
  plans: z.array(PlanRecordSchema),
  /**
   * Stored records left out because they could not be read (CAN-6666);
   * omitted when none were.
   */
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
  /** With an ID that is already stored, the stored plan is returned unchanged. */
  planId: id.optional(),
  /** A proposal replayed with the same request returns its plan. */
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
  /** With it, a write against another revision is refused; without it, the last write wins. */
  expectedRevision: z.number().int().min(1).optional(),
  /** With it, a write against a plan from another source is refused as a revision conflict. */
  expectedSource: PlanSourceSchema.optional(),
  /**
   * With it, a write against a plan in another review status is refused as a
   * revision conflict: a remote approval binds the review it read (CAN-8678).
   */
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
  /** Null when an update names a plan the scope does not have. */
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
  /** The repository the path is inside; the worktree root for a single-repo workspace. */
  repoId: id,
  path: PlanRelativePathSchema,
  /** Omitted, the import is recorded as the person's, as it always was. */
  initiationSource: PlanInitiationSourceSchema.optional(),
});
export type PlanImportParams = z.output<typeof PlanImportParamsSchema>;
export const PlanImportResultSchema = z.strictObject({
  plan: PlanRecordSchema,
});

// --- Diagrams (CAN-4167) -----------------------------------------------------

export const PlanDiagramGenerateParamsSchema = z.strictObject({
  scope: PlanScopeSchema,
  planId: id,
  /** With it, a request against another revision is refused as a revision conflict. */
  expectedRevision: z.number().int().min(1).optional(),
  /** Omitted: every kind the plan qualifies for. A subset is refused until a caller needs one. */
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
  /**
   * `started`: a generation began; `queued`: one more runs after the one in
   * flight; `missing`: the scope has no such plan.
   */
  status: z.enum(PLAN_DIAGRAM_GENERATE_STATUSES),
  /**
   * The plan revision the request was accepted at; absent when `missing`. A
   * queued run generates from the plan as stored when it starts, and each
   * diagram records the revision it came from in `derivedFromRevision`.
   */
  revision: z.number().int().min(1).optional(),
});
export type PlanDiagramGenerateResult = z.output<
  typeof PlanDiagramGenerateResultSchema
>;

// --- Detected plans (decision P1: their own operations) ---------------------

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
  /** A cowork scope has none. */
  detected: z.array(DetectedPlanSchema),
});

export const DetectedPlanScanParamsSchema = z.strictObject({
  scope: PlanScopeSchema,
  chatId: id,
  /** Paths a turn touched, relative to the worktree; others are ignored. */
  candidatePaths: z.array(z.string().min(1).max(4_096)).max(10_000),
});
export const DetectedPlanScanResultSchema = z.strictObject({
  detected: z.array(DetectedPlanSchema),
  /** The entries this scan added; empty when it found nothing new. */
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
  /**
   * The worktree's storage key, captured while its row existed: the file's
   * name, used as nothing else. The row may be gone by the time of the clear.
   */
  storageKey: scopeId,
});
export const DetectedPlanClearResultSchema = z.strictObject({
  /** False when there was no file, or the scope keeps none. */
  removed: z.boolean(),
});

// --- Events ------------------------------------------------------------------

export const PlanEventsParamsSchema = z.strictObject({
  scope: PlanScopeSchema,
  /** Resume after this cursor; omitted or null starts from now. */
  cursor: CanopyStreamCursorSchema.nullable().optional(),
});

/** One committed change, published after the write is durable. */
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

/**
 * One write to a worktree's tracked-plans file beside the lifecycle
 * operations (CAN-9910): a record its host merged itself (share state,
 * comment threads) replaced against the hash it read, a diagram stored or
 * removed, the file cleared, or restored plans installed. Records travel as
 * the stored JSON; the writer checks their shape.
 */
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
  /** The written plan's stored record, or null when the scope lacks it. */
  plan: z.record(z.string(), z.unknown()).nullable(),
});

const text = z.string().max(1_000_000);
/** Bounded comment caps shared by the daemon protocol and hosted read path. */
export const MAX_PLAN_COMMENT_THREADS = 1_000;
export const MAX_PLAN_COMMENTS_PER_THREAD = 2_000;
/** Comment threads (CAN-9910), bounded; unknown fields are stripped. */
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
            // userId is '' for an author the Cloud no longer has.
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

/** Exactly one of the renderer's `commentThreads` or an agent's `reply`. */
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
      /** Refuse a thread with no submitted (non-draft) comment. */
      requireSubmitted: z.boolean().optional(),
    })
    .optional(),
});
export type PlanCommentsSaveParams = z.output<
  typeof PlanCommentsSaveParamsSchema
>;
export const PlanCommentsSaveResultSchema = z.strictObject({
  plan: z.record(z.string(), z.unknown()).nullable(),
  /** Only `applied` wrote (or found the reply already stored). */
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

/** With a share push's answer (`commentThreads`, `remoteId`), no Cloud read. */
export const PlanCommentsRefreshParamsSchema = z.strictObject({
  /** One revocable publication per merge. A read-only prefetch needs none. */
  commitToken: z.uuidv4().optional(),
  scope: PlanScopeSchema,
  planId: id,
  commentThreads: PlanCommentThreadsSchema.optional(),
  remoteId: id.optional(),
  /**
   * Only read the shared plan's Cloud threads, writing nothing: the next
   * refresh for the same account merges that read. Lets the caller read
   * outside its lock on the plans file.
   */
  prefetch: z.boolean().optional(),
});
export type PlanCommentsRefreshParams = z.output<
  typeof PlanCommentsRefreshParamsSchema
>;
export const PlanCommentsRefreshResultSchema = z.strictObject({
  plan: z.record(z.string(), z.unknown()).nullable(),
  changed: z.boolean(),
});

// --- Sharing (CAN-9910) ------------------------------------------------------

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
  /** The updated stored plan record, or null when the scope lacks it. */
  plan: z.record(z.string(), z.unknown()).nullable(),
});
export type PlanShareResult = z.output<typeof PlanShareResultSchema>;

export const PlanShareSyncResultSchema = z.strictObject({
  /** True when a debounced sync was scheduled or recorded for the shared plan. */
  queued: z.boolean(),
});
export type PlanShareSyncResult = z.output<typeof PlanShareSyncResultSchema>;

export const PlanShareEventsParamsSchema = z.strictObject({
  /** Resume after this cursor; omitted or null starts from now. */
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
