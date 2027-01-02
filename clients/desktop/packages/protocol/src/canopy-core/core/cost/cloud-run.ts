import { z } from 'zod';

import {
  defineCanopyQuery,
  defineCanopyQueryRegistry,
} from '../../definitions';
import { COST_GRANTS, CostQueryErrorSchema } from './operations';
import { PipelineRunCostViewSchema } from './schemas';

export const CostCloudRunRequestSchema = z.strictObject({
  executionId: z.string().min(1).max(512),
});

export const CostCloudRunGetResultSchema = PipelineRunCostViewSchema;

export const CORE_COST_CLOUD_RUN_QUERY_DEFINITIONS = defineCanopyQueryRegistry(
  'core',
  {
    'core.cost.cloudRun.get': defineCanopyQuery({
      plane: 'core',
      domain: 'cost',
      version: 1,
      placement: 'core-only',
      params: CostCloudRunRequestSchema,
      result: CostCloudRunGetResultSchema,
      error: CostQueryErrorSchema,
      idempotency: 'inherent',
      requiredGrants: [COST_GRANTS.read],
    }),
  },
);
