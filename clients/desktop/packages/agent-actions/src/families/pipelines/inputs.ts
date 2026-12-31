import { z } from 'zod';

export const pipelineInputsSchema = z.record(
  z.string(),
  z.union([z.string(), z.number(), z.boolean()]).transform(String),
);

export const PIPELINE_INPUTS_TYPE = 'Record<string, string | number | boolean>';
