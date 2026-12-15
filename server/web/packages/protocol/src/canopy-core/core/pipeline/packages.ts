import { z } from 'zod';

import {
  defineCanopyInstruction,
  defineCanopyInstructionRegistry,
  defineCanopyQuery,
  defineCanopyQueryRegistry,
} from '../../definitions';
import { CanopyQueryRequestMetadataSchema } from '../../common';
import {
  PIPELINE_PACKAGE_MAX_INVOCATION_DISMISSALS,
  isDismissibleInvocationToken,
  isPipelineContentHash,
  isPipelinePackageDigest,
} from '../../../pipelines/package';
import {
  inherentOperationErrorSchema,
  keyedOperationErrorSchema,
} from '../shared';

/*
 * Pipeline package installs, readiness, and analysis dismissals (CAN-9910 S6).
 * Served by core-daemon under narrow package grants (`core.pipeline.package.read`
 * and `core.pipeline.package.write`) so granting package access never widens
 * pipeline definition grants.
 */

export const PIPELINE_PACKAGE_GRANTS = {
  read: 'core.pipeline.package.read',
  write: 'core.pipeline.package.write',
} as const;

/** The workspace, worktree and repository id charset, with the catalog bound. */
const DismissalIdSchema = z
  .string()
  .min(1)
  .max(512)
  .regex(/^[a-z0-9][a-z0-9-]*$/);

/** The source-backed root of a multi-repo worktree. */
const WORKSPACE_ROOT_REPO_ID = '__workspace_root__';

/** A saved pipeline's id, as the package analysis request carries it. */
const DismissalPipelineIdSchema = z.string().min(1).max(512);

/** An unsaved draft: the sha-256 hex of its YAML (`hashPipelinePackageYaml`). */
const DismissalDraftHashSchema = z.string().regex(/^[0-9a-f]{64}$/);

/** A saved automation's id, as automation package analysis carries it. */
const DismissalAutomationIdSchema = z
  .string()
  .min(1)
  .max(512)
  .regex(/^[A-Za-z0-9_-]+$/);

/** A local skill scope (`skill:<sourceId>:<skillName>`). */
const DismissalSkillScopeSchema = z.strictObject({
  sourceId: z.string().min(1).max(512),
  skillName: z.string().min(1).max(512),
});

/** A step-less subject scope (`collection`, `agent`, `blueprint`, `plugin-reference`). */
const DismissalSubjectScopeSchema = z.strictObject({
  kind: z.enum(['collection', 'agent', 'blueprint', 'plugin-reference']),
  id: z.string().min(1).max(512),
});

const DismissalWorktreeSchema = z.strictObject({
  projectId: DismissalIdSchema,
  worktreeId: DismissalIdSchema,
  repoId: z
    .union([DismissalIdSchema, z.literal(WORKSPACE_ROOT_REPO_ID)])
    .optional(),
});

const DismissalPipelineSchema = z.union([
  z.strictObject({ pipelineId: DismissalPipelineIdSchema }),
  z.strictObject({ draftHash: DismissalDraftHashSchema }),
]);

const DismissalAutomationSchema = z.union([
  z.strictObject({ automationId: DismissalAutomationIdSchema }),
  z.strictObject({ draftHash: DismissalDraftHashSchema }),
]);

export const PipelinePackageDismissalScopeSchema = z.union([
  DismissalPipelineSchema,
  z.strictObject({ automationId: DismissalAutomationIdSchema }),
  z.strictObject({ skill: DismissalSkillScopeSchema }),
  z.strictObject({ subject: DismissalSubjectScopeSchema }),
  z.strictObject({
    worktree: DismissalWorktreeSchema,
    pipeline: DismissalPipelineSchema,
  }),
  z.strictObject({
    worktree: DismissalWorktreeSchema,
    automation: DismissalAutomationSchema,
  }),
  z.strictObject({
    worktree: DismissalWorktreeSchema,
    skill: DismissalSkillScopeSchema,
  }),
]);

const DismissalProviderSchema = z.enum(['claude', 'codex']);

const DismissalTokenSchema = z
  .string()
  .max(128)
  .refine(isDismissibleInvocationToken, 'Not a dismissible invocation token');

export const PIPELINE_PACKAGE_DISMISSAL_STORE_STATUSES = [
  'ok',
  'missing',
  'damaged',
  'newer',
  'unreadable',
] as const;

export const PipelinePackageDismissalListParamsSchema = z.strictObject({
  scope: PipelinePackageDismissalScopeSchema,
  _meta: CanopyQueryRequestMetadataSchema.optional(),
});

export const PipelinePackageDismissalListResultSchema = z.strictObject({
  status: z.enum(PIPELINE_PACKAGE_DISMISSAL_STORE_STATUSES),
  dismissals: z.array(
    z.strictObject({
      provider: DismissalProviderSchema,
      token: z.string().min(1).max(128),
      dismissedAt: z.string().min(1),
    }),
  ),
});

export const PipelinePackageDismissalSetParamsSchema = z.strictObject({
  scope: PipelinePackageDismissalScopeSchema,
  dismissals: z
    .array(
      z.strictObject({
        provider: DismissalProviderSchema,
        token: DismissalTokenSchema,
      }),
    )
    .max(PIPELINE_PACKAGE_MAX_INVOCATION_DISMISSALS),
});

export const PipelinePackageDismissalSetResultSchema = z.strictObject({
  outcome: z.enum(['replaced', 'refused']),
});

const PipelineContentHashSchema = z
  .string()
  .max(128)
  .refine(isPipelineContentHash, 'Invalid pipeline content hash');

const PipelinePackageDigestSchema = z
  .string()
  .max(128)
  .refine(isPipelinePackageDigest, 'Invalid pipeline package digest');

const PipelinePackageInstallRecordCommonSchema = z.strictObject({
  localPipelineId: z.string().min(1).max(512),
  originExternalId: z.string().min(1).max(512).optional(),
  pipelineContentHash: PipelineContentHashSchema,
  installedAt: z.string().min(1),
});

export const PipelinePackageInstallRecordSchema = z.union([
  PipelinePackageInstallRecordCommonSchema.extend({
    distributionMode: z.literal('package').optional(),
    packageDigest: PipelinePackageDigestSchema,
  }),
  PipelinePackageInstallRecordCommonSchema.extend({
    distributionMode: z.literal('definition_only'),
  }),
]);

export const PipelinePackageInstallsListParamsSchema = z.strictObject({
  _meta: CanopyQueryRequestMetadataSchema.optional(),
});

export const PipelinePackageInstallsListResultSchema = z.strictObject({
  installs: z.array(PipelinePackageInstallRecordSchema),
});

const AffectedStepSchema = z.strictObject({
  jobId: z.string().min(1),
  stepId: z.string().min(1),
});

export const PipelinePackageReadinessRequirementSchema = z.strictObject({
  id: z.string().min(1),
  kind: z.enum(['connector', 'mcp', 'model', 'command', 'runtime']),
  displayName: z.string().min(1),
  required: z.boolean(),
  affectedSteps: z.array(AffectedStepSchema),
  setupHint: z.string(),
  status: z.enum(['available', 'missing', 'unknown']),
  detail: z.string().optional(),
});

export const PipelinePackagePublisherNoteSchema = z.strictObject({
  id: z.string().min(1),
  kind: z.literal('not_a_command'),
  label: z.string().min(1),
  affectedSteps: z.array(AffectedStepSchema),
});

export const PipelinePackageReadinessGetParamsSchema = z.strictObject({
  pipelineId: z.string().min(1).max(512),
  _meta: CanopyQueryRequestMetadataSchema.optional(),
});

export const PipelinePackageReadinessGetResultSchema = z.strictObject({
  status: z.enum(['ready', 'setup_required', 'invalid']),
  distributionMode: z.enum(['package', 'definition_only']).optional(),
  requirements: z.array(PipelinePackageReadinessRequirementSchema),
  publisherNotes: z.array(PipelinePackagePublisherNoteSchema).optional(),
  /**
   * True when an install record exists for the pipeline but no longer matches
   * the stored pipeline YAML or cached manifest. The daemon never mutates the
   * main-owned install ledger. This flag is informational; readiness reads never
   * remove or repair install records.
   */
  staleInstall: z.boolean().optional(),
});

export const PIPELINE_PACKAGE_ERROR_CODES = [
  'core.pipeline.callerRefused',
] as const;

export const PIPELINE_PACKAGE_QUERY_DEFINITIONS = defineCanopyQueryRegistry(
  'core',
  {
    'core.pipeline.package.installs.list': defineCanopyQuery({
      plane: 'core',
      domain: 'pipeline',
      version: 1,
      placement: 'core-only',
      params: PipelinePackageInstallsListParamsSchema,
      result: PipelinePackageInstallsListResultSchema,
      error: inherentOperationErrorSchema(PIPELINE_PACKAGE_ERROR_CODES),
      idempotency: 'inherent',
      requiredGrants: [PIPELINE_PACKAGE_GRANTS.read],
    }),
    'core.pipeline.package.readiness.get': defineCanopyQuery({
      plane: 'core',
      domain: 'pipeline',
      version: 1,
      placement: 'core-only',
      params: PipelinePackageReadinessGetParamsSchema,
      result: PipelinePackageReadinessGetResultSchema,
      error: inherentOperationErrorSchema(PIPELINE_PACKAGE_ERROR_CODES),
      idempotency: 'inherent',
      requiredGrants: [PIPELINE_PACKAGE_GRANTS.read],
    }),
    'core.pipeline.package.dismissal.list': defineCanopyQuery({
      plane: 'core',
      domain: 'pipeline',
      version: 1,
      placement: 'core-only',
      params: PipelinePackageDismissalListParamsSchema,
      result: PipelinePackageDismissalListResultSchema,
      error: inherentOperationErrorSchema(PIPELINE_PACKAGE_ERROR_CODES),
      idempotency: 'inherent',
      requiredGrants: [PIPELINE_PACKAGE_GRANTS.read],
    }),
  },
);

export const PIPELINE_PACKAGE_INSTRUCTION_DEFINITIONS =
  defineCanopyInstructionRegistry('core', {
    'core.pipeline.package.dismissal.set': defineCanopyInstruction({
      plane: 'core',
      domain: 'pipeline',
      version: 1,
      placement: 'core-only',
      params: PipelinePackageDismissalSetParamsSchema,
      result: PipelinePackageDismissalSetResultSchema,
      error: keyedOperationErrorSchema(PIPELINE_PACKAGE_ERROR_CODES),
      idempotency: 'keyed',
      requiredGrants: [PIPELINE_PACKAGE_GRANTS.write],
    }),
  });

export type PipelinePackageDismissalScope = z.output<
  typeof PipelinePackageDismissalScopeSchema
>;
export type PipelinePackageDismissalListParams = z.output<
  typeof PipelinePackageDismissalListParamsSchema
>;
export type PipelinePackageDismissalListResult = z.output<
  typeof PipelinePackageDismissalListResultSchema
>;
export type PipelinePackageDismissalSetParams = z.output<
  typeof PipelinePackageDismissalSetParamsSchema
>;
export type PipelinePackageDismissalSetResult = z.output<
  typeof PipelinePackageDismissalSetResultSchema
>;
export type PipelinePackageInstallRecord = z.output<
  typeof PipelinePackageInstallRecordSchema
>;
export type PipelinePackageInstallsListParams = z.output<
  typeof PipelinePackageInstallsListParamsSchema
>;
export type PipelinePackageInstallsListResult = z.output<
  typeof PipelinePackageInstallsListResultSchema
>;
export type PipelinePackageReadinessGetParams = z.output<
  typeof PipelinePackageReadinessGetParamsSchema
>;
export type PipelinePackageReadinessGetResult = z.output<
  typeof PipelinePackageReadinessGetResultSchema
>;
