import { z } from 'zod';

import {
  CanopyStreamCursorSchema,
  CanopyStreamEndSchema,
  defineCanopyInstruction,
  defineCanopyInstructionRegistry,
  defineCanopyQuery,
  defineCanopyQueryRegistry,
  defineCanopyStream,
  defineCanopyStreamRegistry,
} from '../../definitions';
import {
  CanopyErrorPayloadSchema,
  CanopyKeyedRetryDirectiveSchema,
  CanopyQueryRetryDirectiveSchema,
} from '../../errors';
import {
  DetectedPlanClearParamsSchema,
  DetectedPlanClearResultSchema,
  DetectedPlanListParamsSchema,
  DetectedPlanListResultSchema,
  DetectedPlanScanParamsSchema,
  DetectedPlanScanResultSchema,
  DetectedPlanUpdateParamsSchema,
  DetectedPlanUpdateResultSchema,
  PlanCreateParamsSchema,
  PlanDeleteParamsSchema,
  PlanDeleteResultSchema,
  PlanDiagramGenerateParamsSchema,
  PlanDiagramGenerateResultSchema,
  PlanEventSchema,
  PlanEventsParamsSchema,
  PlanFileCheckParamsSchema,
  PlanFileCheckResultSchema,
  PlanFileVisibilityParamsSchema,
  PlanGetParamsSchema,
  PlanGetResultSchema,
  PlanImportParamsSchema,
  PlanImportResultSchema,
  PlanCommentsRefreshParamsSchema,
  PlanCommentsRefreshResultSchema,
  PlanCommentsSaveParamsSchema,
  PlanCommentsSaveResultSchema,
  PlanListParamsSchema,
  PlanListResultSchema,
  PlanRecordWriteParamsSchema,
  PlanRecordWriteResultSchema,
  PLAN_SHARE_CLOUD_ERROR_CODES,
  PLAN_SHARE_FAILURE_STAGES,
  PlanShareEventSchema,
  PlanShareEventsParamsSchema,
  PlanShareParamsSchema,
  PlanShareResultSchema,
  PlanShareSyncParamsSchema,
  PlanShareSyncResultSchema,
  PlanUnshareParamsSchema,
  PlanUpdateParamsSchema,
  PlanWriteResultSchema,
} from './schemas';

export const PLAN_GRANTS = {
  read: 'core.plan.read',
  write: 'core.plan.write',
} as const;

/** The resource a conflicting caller refreshes before it retries. */
export const PLAN_RESOURCE = 'core.plan';

export const PLAN_ERROR_REASONS = [
  'REVISION_CONFLICT',
  'READ_ONLY_SCOPE',
  'UNSUPPORTED_SCOPE',
  'IMPORT_PATH',
  'DAMAGED_STATE',
] as const;
export type PlanErrorReason = (typeof PLAN_ERROR_REASONS)[number];

export const PLAN_ERROR_CODES = {
  REVISION_CONFLICT: 'core.plan.revisionConflict',
  /** A shared-container recipient scope, which is read-only. */
  READ_ONLY_SCOPE: 'core.plan.readOnlyScope',
  /** A cowork, plan-explore, code-review or standalone chat scope has no plans. */
  UNSUPPORTED_SCOPE: 'core.plan.unsupportedScope',
  /** An import path outside the worktree, unreadable, or not a plan document. */
  IMPORT_PATH: 'core.plan.importPath',
  /**
   * The scope's stored plans cannot be read, so a write is refused rather
   * than replacing them (the CAN-5833 rule).
   */
  DAMAGED_STATE: 'core.plan.damagedState',
} as const satisfies Record<PlanErrorReason, string>;

export const PlanOperationErrorDetailsSchema = z.strictObject({
  reason: z.enum(PLAN_ERROR_REASONS),
  /** The stored revision a conflicting write was compared with. */
  currentRevision: z.number().int().min(1).optional(),
});
export type PlanOperationErrorDetails = z.output<
  typeof PlanOperationErrorDetailsSchema
>;

const planErrorCode = z
  .enum([
    PLAN_ERROR_CODES.REVISION_CONFLICT,
    PLAN_ERROR_CODES.READ_ONLY_SCOPE,
    PLAN_ERROR_CODES.UNSUPPORTED_SCOPE,
    PLAN_ERROR_CODES.IMPORT_PATH,
    PLAN_ERROR_CODES.DAMAGED_STATE,
  ])
  .optional();

export const PlanQueryErrorSchema = CanopyErrorPayloadSchema.extend({
  code: planErrorCode,
  details: PlanOperationErrorDetailsSchema.optional(),
  retry: CanopyQueryRetryDirectiveSchema,
});

export const PlanInstructionErrorSchema = CanopyErrorPayloadSchema.extend({
  code: planErrorCode,
  details: PlanOperationErrorDetailsSchema.optional(),
  retry: CanopyKeyedRetryDirectiveSchema,
});

export const PlanShareErrorDetailsSchema = z.strictObject({
  reason: z.enum(PLAN_ERROR_REASONS).optional(),
  currentRevision: z.number().int().min(1).optional(),
  httpStatus: z.number().int().min(100).max(599).optional(),
  serverCode: z.string().min(1).max(128).optional(),
  serverReason: z.string().min(1).max(128).optional(),
  requestId: z.string().min(1).max(128).optional(),
  retryAfterMs: z.number().int().min(0).optional(),
  isValidatedServerError: z.boolean().optional(),
  writeSent: z.boolean().optional(),
  cloudCode: z.enum(PLAN_SHARE_CLOUD_ERROR_CODES).optional(),
  stage: z.enum(PLAN_SHARE_FAILURE_STAGES).optional(),
});
export type PlanShareErrorDetails = z.output<
  typeof PlanShareErrorDetailsSchema
>;

export const PlanShareErrorSchema = CanopyErrorPayloadSchema.extend({
  code: planErrorCode,
  details: PlanShareErrorDetailsSchema.optional(),
  retry: CanopyKeyedRetryDirectiveSchema,
});

/**
 * `core.plan.diagram.generate` (CAN-4167) adds one reason to the plan
 * failures: no execution harness serves the configured diagram model.
 */
export const PLAN_DIAGRAM_ERROR_REASONS = [
  ...PLAN_ERROR_REASONS,
  'DIAGRAM_MODEL_UNAVAILABLE',
] as const;

export const PLAN_DIAGRAM_ERROR_CODES = {
  ...PLAN_ERROR_CODES,
  DIAGRAM_MODEL_UNAVAILABLE: 'core.plan.diagramModelUnavailable',
} as const satisfies Record<
  (typeof PLAN_DIAGRAM_ERROR_REASONS)[number],
  string
>;

export const PlanDiagramGenerateErrorSchema = CanopyErrorPayloadSchema.extend({
  code: z
    .enum([
      PLAN_DIAGRAM_ERROR_CODES.REVISION_CONFLICT,
      PLAN_DIAGRAM_ERROR_CODES.READ_ONLY_SCOPE,
      PLAN_DIAGRAM_ERROR_CODES.UNSUPPORTED_SCOPE,
      PLAN_DIAGRAM_ERROR_CODES.IMPORT_PATH,
      PLAN_DIAGRAM_ERROR_CODES.DAMAGED_STATE,
      PLAN_DIAGRAM_ERROR_CODES.DIAGRAM_MODEL_UNAVAILABLE,
    ])
    .optional(),
  details: z
    .strictObject({
      reason: z.enum(PLAN_DIAGRAM_ERROR_REASONS),
      currentRevision: z.number().int().min(1).optional(),
    })
    .optional(),
  retry: CanopyKeyedRetryDirectiveSchema,
});

export const PlanEventsOpenResultSchema = z.strictObject({
  subscriptionId: z.string().min(1).max(512),
  acceptedCursor: CanopyStreamCursorSchema.nullable(),
});

export const PlanEventsEndSchema = CanopyStreamEndSchema.extend({
  error: PlanQueryErrorSchema.nullable(),
});

const plan = {
  plane: 'core',
  domain: 'plan',
  version: 1,
  placement: 'core-only',
} as const;

// The desktop dispatcher serves list, get, import (CAN-4165 PR 5a) and
// diagram.generate (CAN-4167); the daemon, the tracked-plans file's only
// writer, serves create, update and delete, and import creates its plan there
// (CAN-9910). The detected-plan operations (PR 5b) are the daemon's too. No
// binding serves core.plan.events yet; it answers `capability_unavailable`.
export const CORE_PLAN_QUERY_DEFINITIONS = defineCanopyQueryRegistry('core', {
  'core.plan.list': defineCanopyQuery({
    ...plan,
    params: PlanListParamsSchema,
    result: PlanListResultSchema,
    error: PlanQueryErrorSchema,
    idempotency: 'inherent',
    requiredGrants: [PLAN_GRANTS.read],
  }),
  'core.plan.get': defineCanopyQuery({
    ...plan,
    params: PlanGetParamsSchema,
    result: PlanGetResultSchema,
    error: PlanQueryErrorSchema,
    idempotency: 'inherent',
    requiredGrants: [PLAN_GRANTS.read],
  }),
  'core.plan.detected.list': defineCanopyQuery({
    ...plan,
    params: DetectedPlanListParamsSchema,
    result: DetectedPlanListResultSchema,
    error: PlanQueryErrorSchema,
    idempotency: 'inherent',
    requiredGrants: [PLAN_GRANTS.read],
  }),
});

// The daemon alone schedules visible-file checks and decides whether a
// sampled working copy can become a revision. No renderer relay surface.
export const CORE_PLAN_FILE_QUERY_DEFINITIONS = defineCanopyQueryRegistry(
  'core',
  {
    'core.plan.file.check': defineCanopyQuery({
      ...plan,
      params: PlanFileCheckParamsSchema,
      result: PlanFileCheckResultSchema,
      error: PlanQueryErrorSchema,
      idempotency: 'inherent',
      requiredGrants: [PLAN_GRANTS.read],
    }),
  },
);

export const CORE_PLAN_FILE_STREAM_DEFINITIONS = defineCanopyStreamRegistry(
  'core',
  {
    'core.plan.file.visibility': defineCanopyStream({
      ...plan,
      idempotency: 'inherent',
      requiredGrants: [PLAN_GRANTS.read],
      params: PlanFileVisibilityParamsSchema,
      openResult: PlanEventsOpenResultSchema,
      item: z.strictObject({ kind: z.literal('check') }),
      end: PlanEventsEndSchema,
      error: PlanQueryErrorSchema,
    }),
  },
);

export const CORE_PLAN_INSTRUCTION_DEFINITIONS =
  defineCanopyInstructionRegistry('core', {
    'core.plan.create': defineCanopyInstruction({
      ...plan,
      params: PlanCreateParamsSchema,
      result: PlanWriteResultSchema,
      error: PlanInstructionErrorSchema,
      idempotency: 'keyed',
      requiredGrants: [PLAN_GRANTS.write],
    }),
    'core.plan.update': defineCanopyInstruction({
      ...plan,
      params: PlanUpdateParamsSchema,
      result: PlanWriteResultSchema,
      error: PlanInstructionErrorSchema,
      idempotency: 'keyed',
      requiredGrants: [PLAN_GRANTS.write],
    }),
    'core.plan.delete': defineCanopyInstruction({
      ...plan,
      params: PlanDeleteParamsSchema,
      result: PlanDeleteResultSchema,
      error: PlanInstructionErrorSchema,
      idempotency: 'keyed',
      requiredGrants: [PLAN_GRANTS.write],
    }),
    'core.plan.import': defineCanopyInstruction({
      ...plan,
      params: PlanImportParamsSchema,
      result: PlanImportResultSchema,
      error: PlanInstructionErrorSchema,
      idempotency: 'keyed',
      requiredGrants: [PLAN_GRANTS.write],
    }),
    'core.plan.detected.scan': defineCanopyInstruction({
      ...plan,
      params: DetectedPlanScanParamsSchema,
      result: DetectedPlanScanResultSchema,
      error: PlanInstructionErrorSchema,
      idempotency: 'keyed',
      requiredGrants: [PLAN_GRANTS.write],
    }),
    'core.plan.detected.update': defineCanopyInstruction({
      ...plan,
      params: DetectedPlanUpdateParamsSchema,
      result: DetectedPlanUpdateResultSchema,
      error: PlanInstructionErrorSchema,
      idempotency: 'keyed',
      requiredGrants: [PLAN_GRANTS.write],
    }),
    'core.plan.diagram.generate': defineCanopyInstruction({
      ...plan,
      params: PlanDiagramGenerateParamsSchema,
      result: PlanDiagramGenerateResultSchema,
      error: PlanDiagramGenerateErrorSchema,
      idempotency: 'keyed',
      requiredGrants: [PLAN_GRANTS.write],
    }),
  });

/**
 * The tracked-plans file's writes beside the lifecycle (CAN-9910). The daemon
 * is the file's only writer and grants `core.plan.write` only to the
 * launching desktop's proven peer, whose plan persistence sends these.
 */
export const CORE_PLAN_STORE_INSTRUCTION_DEFINITIONS =
  defineCanopyInstructionRegistry('core', {
    'core.plan.record.write': defineCanopyInstruction({
      ...plan,
      params: PlanRecordWriteParamsSchema,
      result: PlanRecordWriteResultSchema,
      error: PlanInstructionErrorSchema,
      idempotency: 'keyed',
      requiredGrants: [PLAN_GRANTS.write],
    }),
  });

/**
 * Comment merges (CAN-9910): the daemon serves them, and Electron main sends
 * them on its plan write session, like the other tracked-plans writes.
 */
export const CORE_PLAN_COMMENT_INSTRUCTION_DEFINITIONS =
  defineCanopyInstructionRegistry('core', {
    'core.plan.comments.save': defineCanopyInstruction({
      ...plan,
      params: PlanCommentsSaveParamsSchema,
      result: PlanCommentsSaveResultSchema,
      error: PlanInstructionErrorSchema,
      idempotency: 'keyed',
      requiredGrants: [PLAN_GRANTS.write],
    }),
    'core.plan.comments.refresh': defineCanopyInstruction({
      ...plan,
      params: PlanCommentsRefreshParamsSchema,
      result: PlanCommentsRefreshResultSchema,
      error: PlanInstructionErrorSchema,
      idempotency: 'keyed',
      requiredGrants: [PLAN_GRANTS.write],
    }),
  });

/**
 * The detected-plans file's whole-file clear for a deleted worktree
 * (CAN-4494). Only the bundled daemon serves it, and only while desktop holds
 * the worktree's data for deletion. A registry of its own, so it never joins
 * the desktop dispatcher's in-process definitions.
 */
export const CORE_PLAN_DETECTED_STORE_INSTRUCTION_DEFINITIONS =
  defineCanopyInstructionRegistry('core', {
    'core.plan.detected.clear': defineCanopyInstruction({
      ...plan,
      params: DetectedPlanClearParamsSchema,
      result: DetectedPlanClearResultSchema,
      error: PlanInstructionErrorSchema,
      idempotency: 'keyed',
      requiredGrants: [PLAN_GRANTS.write],
    }),
  });

export const CORE_PLAN_STREAM_DEFINITIONS = defineCanopyStreamRegistry('core', {
  'core.plan.events': defineCanopyStream({
    ...plan,
    idempotency: 'inherent',
    requiredGrants: [PLAN_GRANTS.read],
    params: PlanEventsParamsSchema,
    openResult: PlanEventsOpenResultSchema,
    item: PlanEventSchema,
    end: PlanEventsEndSchema,
    error: PlanQueryErrorSchema,
  }),
});

/**
 * Shared-plan publication, unshare, and debounced background sync (CAN-9910).
 * Only the bundled daemon serves these, and only to the launching desktop's
 * proven peer (excluded from the renderer relay; main's `tracked-plans:share`
 * and `tracked-plans:unshare` IPC channels preserve their existing Remote
 * Control dispositions).
 */
export const CORE_PLAN_SHARE_INSTRUCTION_DEFINITIONS =
  defineCanopyInstructionRegistry('core', {
    'core.plan.share': defineCanopyInstruction({
      ...plan,
      params: PlanShareParamsSchema,
      result: PlanShareResultSchema,
      error: PlanShareErrorSchema,
      idempotency: 'keyed',
      requiredGrants: [PLAN_GRANTS.write],
    }),
    'core.plan.unshare': defineCanopyInstruction({
      ...plan,
      params: PlanUnshareParamsSchema,
      result: PlanShareResultSchema,
      error: PlanShareErrorSchema,
      idempotency: 'keyed',
      requiredGrants: [PLAN_GRANTS.write],
    }),
    'core.plan.share.sync': defineCanopyInstruction({
      ...plan,
      params: PlanShareSyncParamsSchema,
      result: PlanShareSyncResultSchema,
      error: PlanInstructionErrorSchema,
      idempotency: 'keyed',
      requiredGrants: [PLAN_GRANTS.write],
    }),
  });

export const CORE_PLAN_SHARE_STREAM_DEFINITIONS = defineCanopyStreamRegistry(
  'core',
  {
    'core.plan.share.events': defineCanopyStream({
      ...plan,
      idempotency: 'inherent',
      requiredGrants: [PLAN_GRANTS.write],
      params: PlanShareEventsParamsSchema,
      openResult: PlanEventsOpenResultSchema,
      item: PlanShareEventSchema,
      end: PlanEventsEndSchema,
      error: PlanQueryErrorSchema,
    }),
  },
);
