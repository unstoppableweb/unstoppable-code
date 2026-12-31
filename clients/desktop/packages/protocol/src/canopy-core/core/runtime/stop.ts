import { z } from 'zod';
import {
  defineCanopyInstruction,
  defineCanopyInstructionRegistry,
} from '../../definitions';
import { CoreRuntimeErrorSchema } from './runtime';

export const CORE_RUNTIME_STOP_GRANT = 'core.runtime.stop';

export const CoreRuntimeStopParamsSchema = z.strictObject({});
export const CoreRuntimeStopResultSchema = z.strictObject({
  stopping: z.literal(true),
});
export type CoreRuntimeStopResult = z.output<
  typeof CoreRuntimeStopResultSchema
>;

export const CORE_RUNTIME_STOP_INSTRUCTION_DEFINITIONS =
  defineCanopyInstructionRegistry('core', {
    'core.runtime.stop': defineCanopyInstruction({
      plane: 'core',
      domain: 'runtime',
      version: 1,
      placement: 'core-only',
      idempotency: 'inherent',
      requiredGrants: [CORE_RUNTIME_STOP_GRANT],
      params: CoreRuntimeStopParamsSchema,
      result: CoreRuntimeStopResultSchema,
      error: CoreRuntimeErrorSchema,
    }),
  });
