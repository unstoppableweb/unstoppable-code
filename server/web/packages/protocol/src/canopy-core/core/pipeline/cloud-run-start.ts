import { z } from 'zod';

import { CanopyWorkspaceScopeSchema } from '../../common';
import {
  defineCanopyInstruction,
  defineCanopyInstructionRegistry,
} from '../../definitions';
import {
  CanopyErrorPayloadSchema,
  CanopyRetryDirectiveSchema,
} from '../../errors';
import {
  WORKER_PIPELINE_LAUNCH_EVENT_TEXT_MAX_BYTES,
  WorkerPipelineLaunchInputsSchema,
} from '../../host-execution';
import { OperationRecordSchema } from '../operation/schemas';
import {
  CLOUD_MODEL_UNCONFIRMED_CODE,
  CloudModelChoicesSchema,
} from './cloud-model-preflight';
import { PIPELINE_GRANTS } from './operations';

const id = z.string().min(1).max(512);

export const CLOUD_PIPELINE_RUN_EVENTS = [
  'dispatch',
  'workflow',
  'plan_ready',
  'task_ready',
] as const;

const eventText = z
  .string()
  .min(1)
  .refine(
    (text) =>
      new TextEncoder().encode(text).length <=
      WORKER_PIPELINE_LAUNCH_EVENT_TEXT_MAX_BYTES,
    'The text exceeds its limit.',
  );

export const CloudPipelineRunPlanSchema = z.union([
  z.strictObject({ planId: id }),
  z.strictObject({ text: eventText }),
  z.strictObject({ fromExecutionId: id }),
]);
export type CloudPipelineRunPlan = z.output<typeof CloudPipelineRunPlanSchema>;

const COMMIT_SHA = /^[0-9a-f]{40}$/;

export const CloudPipelineRunCheckoutSchema = z.strictObject({
  repository: z
    .string()
    .max(201)
    .regex(/^[A-Za-z0-9-]{1,100}\/[A-Za-z0-9._-]{1,100}$/),
  branch: z
    .string()
    .min(1)
    .max(255)
    .regex(/^[^\s~^:?*[\\]+$/),
  headSha: z.string().regex(COMMIT_SHA),
});
export type CloudPipelineRunCheckout = z.output<
  typeof CloudPipelineRunCheckoutSchema
>;

export const CloudPipelineRunStartParamsSchema = z.strictObject({
  scope: CanopyWorkspaceScopeSchema,
  checkout: CloudPipelineRunCheckoutSchema.optional(),
  definitionId: id,
  owner: z.string().min(1).max(64),
  inputs: WorkerPipelineLaunchInputsSchema.optional(),
  eventName: z.enum(CLOUD_PIPELINE_RUN_EVENTS).optional(),
  plan: CloudPipelineRunPlanSchema.optional(),
  task: z.strictObject({ text: eventText }).optional(),
  modelChoices: z
    .strictObject({
      definitionHash: z.string().length(64),
      policyFingerprint: z.string().length(64),
      choices: CloudModelChoicesSchema,
    })
    .optional(),
  chat: z
    .strictObject({ projectId: id, worktreeId: id, chatId: id })
    .optional(),
});
export type CloudPipelineRunStartParams = z.output<
  typeof CloudPipelineRunStartParamsSchema
>;

export const CLOUD_PIPELINE_RUN_ADMISSION_STATES = [
  'waiting',
  'admitted',
  'released',
] as const;

export const CloudPipelineRunStartResultSchema = z.strictObject({
  operation: OperationRecordSchema,
  statusReason: z.string().max(128).nullable(),
  admission: z.enum(CLOUD_PIPELINE_RUN_ADMISSION_STATES),
  replayed: z.boolean(),
});
export type CloudPipelineRunStartResult = z.output<
  typeof CloudPipelineRunStartResultSchema
>;

export const CLOUD_RUNS_STOPPED_CODE = 'core.pipeline.cloudRunsStopped';

export const CLOUD_RUN_WORKTREE_PREPARING_CODE =
  'core.pipeline.worktreePreparing';

export const CLOUD_PIPELINE_RUN_START_ERROR_CODES = [
  'core.pipeline.targetUnavailable',
  'core.pipeline.definitionNotFound',
  'core.pipeline.definitionInvalid',
  'core.pipeline.parseFailed',
  'core.pipeline.sourceUnavailable',
  'core.pipeline.contextMismatch',
  'core.pipeline.cloudRunRefused',
  'core.pipeline.planNotFound',
  CLOUD_MODEL_UNCONFIRMED_CODE,
  CLOUD_RUNS_STOPPED_CODE,
  CLOUD_RUN_WORKTREE_PREPARING_CODE,
] as const;

export const CloudPipelineRunStartErrorSchema = CanopyErrorPayloadSchema.extend(
  {
    code: z.enum(CLOUD_PIPELINE_RUN_START_ERROR_CODES).optional(),
    retry: CanopyRetryDirectiveSchema,
  },
);

export const CORE_PIPELINE_CLOUD_RUN_INSTRUCTION_DEFINITIONS =
  defineCanopyInstructionRegistry('core', {
    'core.pipeline.execution.start': defineCanopyInstruction({
      plane: 'core',
      domain: 'pipeline',
      version: 1,
      placement: 'target-selectable',
      params: CloudPipelineRunStartParamsSchema,
      result: CloudPipelineRunStartResultSchema,
      error: CloudPipelineRunStartErrorSchema,
      idempotency: 'keyed',
      requiredGrants: [PIPELINE_GRANTS.write],
    }),
  });
