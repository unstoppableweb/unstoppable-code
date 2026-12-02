import { z } from 'zod';
import {
  labsExperimentIdSchema,
  LOCAL_SANDBOX_EXPERIMENT_ID,
} from '@canopy/protocol/experiments';

export const EXPERIMENT_ACTION_TYPES = [
  'experiments.get_choice',
  'experiments.set_enabled',
] as const;
export const experimentActionSchema = z.discriminatedUnion('type', [
  z.strictObject({
    type: z.literal('experiments.get_choice'),
    experimentId: z.literal(LOCAL_SANDBOX_EXPERIMENT_ID),
  }),
  z.strictObject({
    type: z.literal('experiments.set_enabled'),
    experimentId: labsExperimentIdSchema,
    enabled: z.boolean(),
  }),
]);

export type ExperimentAction = z.output<typeof experimentActionSchema>;
