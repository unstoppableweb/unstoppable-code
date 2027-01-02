import { z } from 'zod';

import {
  defineCanopyInstruction,
  defineCanopyInstructionRegistry,
  defineCanopyQuery,
  defineCanopyQueryRegistry,
} from '../../definitions';
import {
  CanopyErrorPayloadSchema,
  CanopyQueryRetryDirectiveSchema,
  CanopyRetryDirectiveSchema,
} from '../../errors';
import { PIPELINE_GRANTS } from './operations';

export const CLOUD_MODEL_PREFLIGHT_REASONS = [
  'subscription_model',
  'local_harness',
  'local_model',
  'blocked_model',
  'action_harness',
  'run_time_model',
] as const;

export type CloudModelPreflightReason =
  (typeof CLOUD_MODEL_PREFLIGHT_REASONS)[number];

export const CLOUD_MODEL_HARNESSES = ['claude', 'codex'] as const;
export type CloudModelHarness = (typeof CLOUD_MODEL_HARNESSES)[number];

export const CLOUD_MODEL_STEP_HARNESSES = [
  'claude',
  'codex',
  'cursor',
  'copilot',
  'opencode',
  'ollama',
] as const;

export const CLOUD_MODEL_ALTERNATIVES_MAX = 50;
export const CLOUD_MODEL_PREFLIGHT_ITEMS_MAX = 200;
export const CLOUD_MODEL_CHILD_DEPTH_MAX = 4;

const modelId = z.string().min(1).max(512);

export const CloudModelOptionSchema = z.strictObject({
  modelId,
  label: z.string().min(1).max(256),
  harness: z.enum(CLOUD_MODEL_HARNESSES),
});
export type CloudModelOption = z.output<typeof CloudModelOptionSchema>;

export const CloudModelMatrixSchema = z.strictObject({
  axis: z.string().min(1).max(256),
  value: z.string().max(512).optional(),
});

export const CloudModelPreflightItemSchema = z.strictObject({
  itemKey: z.string().min(1).max(600),
  reason: z.enum(CLOUD_MODEL_PREFLIGHT_REASONS),
  parityId: z.string().min(1).max(16),
  message: z.string().min(1).max(512),
  jobId: z.string().min(1).max(512),
  stepIndex: z.number().int().nonnegative(),
  stepName: z.string().max(512).optional(),
  uses: z.string().max(512),
  model: z.string().max(512),
  harness: z.enum(CLOUD_MODEL_STEP_HARNESSES).optional(),
  alternatives: z
    .array(CloudModelOptionSchema)
    .max(CLOUD_MODEL_ALTERNATIVES_MAX),
  matrix: CloudModelMatrixSchema.optional(),
  workflows: z
    .array(z.string().min(1).max(256))
    .min(1)
    .max(CLOUD_MODEL_CHILD_DEPTH_MAX)
    .optional(),
});
export type CloudModelPreflightItem = z.output<
  typeof CloudModelPreflightItemSchema
>;

export const CloudModelChoiceSchema = z.strictObject({
  itemKey: z.string().min(1).max(600),
  modelId,
});
export type CloudModelChoice = z.output<typeof CloudModelChoiceSchema>;

export const CloudModelChoicesSchema = z
  .array(CloudModelChoiceSchema)
  .max(CLOUD_MODEL_PREFLIGHT_ITEMS_MAX);

export const CLOUD_MODEL_SAVED_STATES = ['none', 'current', 'stale'] as const;
export type CloudModelSavedState = (typeof CLOUD_MODEL_SAVED_STATES)[number];

export const CloudModelPreflightResultSchema = z.strictObject({
  definitionId: z.string().min(1).max(512),
  scheduleId: z.string().min(1).max(512).nullable(),
  definitionHash: z.string().length(64),
  policyFingerprint: z.string().length(64),
  items: z
    .array(CloudModelPreflightItemSchema)
    .max(CLOUD_MODEL_PREFLIGHT_ITEMS_MAX),
  saved: z.enum(CLOUD_MODEL_SAVED_STATES),
});
export type CloudModelPreflightResult = z.output<
  typeof CloudModelPreflightResultSchema
>;

export const CLOUD_MODEL_UNCONFIRMED_CODE =
  'core.pipeline.cloudModelsUnconfirmed';

export const CloudModelPreflightParamsSchema = z.strictObject({
  definitionId: z.string().min(1).max(512),
  owner: z.string().min(1).max(64),
  scheduleId: z.string().min(1).max(512).optional(),
});

export const CloudModelSaveParamsSchema =
  CloudModelPreflightParamsSchema.extend({
    definitionHash: z.string().length(64),
    policyFingerprint: z.string().length(64),
    choices: CloudModelChoicesSchema,
  });

export const CLOUD_MODEL_PREFLIGHT_ERROR_CODES = [
  'core.pipeline.definitionNotFound',
  'core.pipeline.definitionInvalid',
  'core.pipeline.sourceUnavailable',
  'core.pipeline.contextMismatch',
  'core.pipeline.cloudRunRefused',
  CLOUD_MODEL_UNCONFIRMED_CODE,
] as const;

export const CloudModelPreflightErrorSchema = CanopyErrorPayloadSchema.extend({
  code: z.enum(CLOUD_MODEL_PREFLIGHT_ERROR_CODES).optional(),
  retry: CanopyQueryRetryDirectiveSchema,
});

export const CloudModelSaveErrorSchema = CanopyErrorPayloadSchema.extend({
  code: z.enum(CLOUD_MODEL_PREFLIGHT_ERROR_CODES).optional(),
  retry: CanopyRetryDirectiveSchema,
});

export const CORE_PIPELINE_CLOUD_MODEL_QUERY_DEFINITIONS =
  defineCanopyQueryRegistry('core', {
    'core.pipeline.cloudModels.preflight': defineCanopyQuery({
      plane: 'core',
      domain: 'pipeline',
      version: 1,
      placement: 'core-only',
      params: CloudModelPreflightParamsSchema,
      result: CloudModelPreflightResultSchema,
      error: CloudModelPreflightErrorSchema,
      idempotency: 'inherent',
      requiredGrants: [PIPELINE_GRANTS.read],
    }),
  });

export const CORE_PIPELINE_CLOUD_MODEL_INSTRUCTION_DEFINITIONS =
  defineCanopyInstructionRegistry('core', {
    'core.pipeline.cloudModels.save': defineCanopyInstruction({
      plane: 'core',
      domain: 'pipeline',
      version: 1,
      placement: 'core-only',
      params: CloudModelSaveParamsSchema,
      result: CloudModelPreflightResultSchema,
      error: CloudModelSaveErrorSchema,
      idempotency: 'inherent',
      requiredGrants: [PIPELINE_GRANTS.write],
    }),
  });
