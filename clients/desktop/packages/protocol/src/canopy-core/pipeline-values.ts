import { z } from 'zod';

export const PIPELINE_DEFINITION_SOURCES = [
  'bundled',
  'user',
  'curated',
  'workspace',
  'project',
  'shared',
] as const;

export const PipelineRunOwnerSchema = z
  .string()
  .regex(
    /^(personal|org:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/,
  );
