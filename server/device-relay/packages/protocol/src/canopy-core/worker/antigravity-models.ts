import { z } from 'zod';
import { THINKING_LEVELS } from '../../thinking';
import { CanopyRequestMetadataSchema } from '../common';
import {
  defineCanopyInstruction,
  defineCanopyInstructionRegistry,
} from '../definitions';
import {
  CanopyErrorPayloadSchema,
  CanopyQueryRetryDirectiveSchema,
} from '../errors';
import { ANTIGRAVITY_RUNTIME_GRANT } from './antigravity-runtime';

export const WorkerAntigravityModelEntrySchema = z.strictObject({
  id: z.string().min(1).max(256),
  rawModelId: z.string().min(1).max(256),
  label: z.string().min(1).max(256),
  supportedThinkingLevels: z.array(z.enum(THINKING_LEVELS)).max(16),
});
export type WorkerAntigravityModelEntry = z.output<
  typeof WorkerAntigravityModelEntrySchema
>;

export const WorkerAntigravityModelSkippedSchema = z.strictObject({
  model: z.string().min(1).max(256),
  reason: z.string().min(1).max(256),
});
export type WorkerAntigravityModelSkipped = z.output<
  typeof WorkerAntigravityModelSkippedSchema
>;

export const WorkerAntigravitySignInStateSchema = z.enum([
  'connected',
  'required',
  'unknown',
]);
export type WorkerAntigravitySignInState = z.output<
  typeof WorkerAntigravitySignInStateSchema
>;

export const WorkerAntigravityDiscoveryStateSchema = z.enum([
  'ready',
  'inconclusive',
  'disabled',
]);
export type WorkerAntigravityDiscoveryState = z.output<
  typeof WorkerAntigravityDiscoveryStateSchema
>;

export const WorkerAntigravityModelsDiscoverParamsSchema = z.strictObject({
  recheck: z.boolean().optional(),
  operationId: z.string().uuid().optional(),
  _meta: CanopyRequestMetadataSchema.optional(),
});
export type WorkerAntigravityModelsDiscoverParams = z.output<
  typeof WorkerAntigravityModelsDiscoverParamsSchema
>;

export const WorkerAntigravityModelsDiscoverResultSchema = z.strictObject({
  available: z.boolean(),
  signIn: WorkerAntigravitySignInStateSchema,
  discovery: WorkerAntigravityDiscoveryStateSchema,
  entries: z.array(WorkerAntigravityModelEntrySchema).max(1000),
  skipped: z.array(WorkerAntigravityModelSkippedSchema).max(1000),
  planLabel: z.string().min(1).max(128).optional(),
  transientFailure: z.boolean().optional(),
});
export type WorkerAntigravityModelsDiscoverResult = z.output<
  typeof WorkerAntigravityModelsDiscoverResultSchema
>;

const discoverError = CanopyErrorPayloadSchema.extend({
  code: z.literal('worker.agent.antigravityRuntimeUnavailable').optional(),
  retry: CanopyQueryRetryDirectiveSchema,
});

export const ANTIGRAVITY_MODELS_INSTRUCTION_DEFINITIONS =
  defineCanopyInstructionRegistry('worker', {
    'worker.agent.provider.antigravityRuntime.discoverModels':
      defineCanopyInstruction({
        plane: 'worker',
        domain: 'agent',
        placement: 'worker-only',
        version: 1,
        requiredGrants: [ANTIGRAVITY_RUNTIME_GRANT],
        idempotency: 'inherent',
        params: WorkerAntigravityModelsDiscoverParamsSchema,
        result: WorkerAntigravityModelsDiscoverResultSchema,
        error: discoverError,
      }),
  });
