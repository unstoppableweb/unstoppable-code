import { z } from 'zod';

import { CanopyQueryRequestMetadataSchema } from '../../common';
import {
  defineCanopyQuery,
  defineCanopyQueryRegistry,
} from '../../definitions';
import {
  CanopyErrorPayloadSchema,
  CanopyQueryRetryDirectiveSchema,
} from '../../errors';
import { WORKER_PIPELINE_OUTPUT_ITEM_MAX_LENGTH } from '../../worker/pipeline';
import { WorkerPipelineArtifactSchema } from '../../worker/pipeline-detail';
import { PIPELINE_GRANTS } from './operations';

const id = z.string().min(1).max(512);

export const CORE_PIPELINE_STEP_LOG_READ_LIMIT_MAX = 1000;
export const CORE_PIPELINE_STEP_LOG_READ_LIMIT_DEFAULT = 200;
export const CORE_PIPELINE_STEP_LOG_READ_TEXT_MAX = 1024 * 1024;

export const CorePipelineStepLogReadParamsSchema = z.strictObject({
  executionId: id,
  jobId: id,
  stepId: id,
  fromIndex: z.number().int().min(0).optional(),
  limit: z
    .number()
    .int()
    .min(1)
    .max(CORE_PIPELINE_STEP_LOG_READ_LIMIT_MAX)
    .optional(),
  _meta: CanopyQueryRequestMetadataSchema.optional(),
});
export type CorePipelineStepLogReadParams = z.output<
  typeof CorePipelineStepLogReadParamsSchema
>;

export const CorePipelineStepLogEntrySchema = z.strictObject({
  index: z.number().int().min(0),
  stream: z.enum(['stdout', 'stderr']),
  text: z.string().max(WORKER_PIPELINE_OUTPUT_ITEM_MAX_LENGTH),
  truncated: z.boolean(),
  attempt: z.number().int().min(0).optional(),
  iteration: z.number().int().min(1).optional(),
});
export type CorePipelineStepLogEntry = z.output<
  typeof CorePipelineStepLogEntrySchema
>;

export const CorePipelineStepLogReadResultSchema = z.strictObject({
  entries: z
    .array(CorePipelineStepLogEntrySchema)
    .max(CORE_PIPELINE_STEP_LOG_READ_LIMIT_MAX),
  nextIndex: z.number().int().min(0),
  complete: z.boolean(),
});
export type CorePipelineStepLogReadResult = z.output<
  typeof CorePipelineStepLogReadResultSchema
>;

export const CORE_PIPELINE_ARTIFACT_READ_LENGTH_MAX = 1024 * 1024;

export const CorePipelineArtifactReadParamsSchema = z.strictObject({
  executionId: id,
  artifact: WorkerPipelineArtifactSchema,
  offset: z.number().int().min(0).optional(),
  length: z
    .number()
    .int()
    .min(1)
    .max(CORE_PIPELINE_ARTIFACT_READ_LENGTH_MAX)
    .optional(),
  _meta: CanopyQueryRequestMetadataSchema.optional(),
});
export type CorePipelineArtifactReadParams = z.output<
  typeof CorePipelineArtifactReadParamsSchema
>;

export const CorePipelineArtifactReadResultSchema = z.strictObject({
  artifact: WorkerPipelineArtifactSchema,
  contentType: z.string().min(1).max(256),
  sizeBytes: z.number().int().min(0),
  sha256: z.string().regex(/^sha256:[0-9a-f]{64}$/),
  offset: z.number().int().min(0),
  data: z.base64(),
  eof: z.boolean(),
});
export type CorePipelineArtifactReadResult = z.output<
  typeof CorePipelineArtifactReadResultSchema
>;

export const CORE_PIPELINE_RUN_READ_ERROR_CODES = [
  'core.pipeline.executionNotFound',
  'core.pipeline.artifactNotFound',
] as const;

export const CorePipelineRunReadErrorSchema = CanopyErrorPayloadSchema.extend({
  code: z.enum(CORE_PIPELINE_RUN_READ_ERROR_CODES).optional(),
  retry: CanopyQueryRetryDirectiveSchema,
});

export const CORE_PIPELINE_RUN_READ_QUERY_DEFINITIONS =
  defineCanopyQueryRegistry('core', {
    'core.pipeline.execution.stepLog.read': defineCanopyQuery({
      plane: 'core',
      domain: 'pipeline',
      version: 1,
      placement: 'core-only',
      params: CorePipelineStepLogReadParamsSchema,
      result: CorePipelineStepLogReadResultSchema,
      error: CorePipelineRunReadErrorSchema,
      idempotency: 'inherent',
      requiredGrants: [PIPELINE_GRANTS.read],
    }),
    'core.pipeline.execution.artifact.read': defineCanopyQuery({
      plane: 'core',
      domain: 'pipeline',
      version: 1,
      placement: 'core-only',
      params: CorePipelineArtifactReadParamsSchema,
      result: CorePipelineArtifactReadResultSchema,
      error: CorePipelineRunReadErrorSchema,
      idempotency: 'inherent',
      requiredGrants: [PIPELINE_GRANTS.read],
    }),
  });
