import { z } from 'zod';
import { CanopyRequestMetadataSchema } from '../common';
import {
  defineCanopyInstruction,
  defineCanopyInstructionRegistry,
} from '../definitions';
import { CanopyErrorPayloadSchema } from '../errors';
import { CorePipelineAdvisorSnapshotSchema } from '../core/pipeline/execution-reads';
import { WorkerAgentHostWorkOwnerSchema } from './agent-host-requests';
import { WORKER_PIPELINE_GRANTS } from './pipeline';

export const WORKER_PIPELINE_ADVISOR_ERROR_CODES = [
  'worker.pipeline.executionNotFound',
  'worker.pipeline.advisorUnavailable',
] as const;

export const WorkerPipelineAdvisorRunParamsSchema = z.strictObject({
  executionId: z
    .string()
    .min(1)
    .max(512)
    .regex(/^[A-Za-z0-9_-]+$/),
  workOwner: WorkerAgentHostWorkOwnerSchema,
  _meta: CanopyRequestMetadataSchema.optional(),
});

export const WorkerPipelineAdvisorRunResultSchema = z.strictObject({
  snapshot: CorePipelineAdvisorSnapshotSchema,
  started: z.boolean(),
});

export const WorkerPipelineAdvisorRunErrorSchema =
  CanopyErrorPayloadSchema.extend({
    code: z.enum(WORKER_PIPELINE_ADVISOR_ERROR_CODES).optional(),
    retry: z.strictObject({ kind: z.literal('never') }),
  });

export type WorkerPipelineAdvisorRunParams = z.output<
  typeof WorkerPipelineAdvisorRunParamsSchema
>;
export type WorkerPipelineAdvisorRunResult = z.output<
  typeof WorkerPipelineAdvisorRunResultSchema
>;

export const WORKER_PIPELINE_ADVISOR_INSTRUCTION_DEFINITIONS =
  defineCanopyInstructionRegistry('worker', {
    'worker.pipeline.advisor.run': defineCanopyInstruction({
      plane: 'worker',
      domain: 'pipeline',
      version: 1,
      placement: 'target-selectable',
      params: WorkerPipelineAdvisorRunParamsSchema,
      result: WorkerPipelineAdvisorRunResultSchema,
      error: WorkerPipelineAdvisorRunErrorSchema,
      idempotency: 'none',
      requiredGrants: [WORKER_PIPELINE_GRANTS.host],
    }),
  });
