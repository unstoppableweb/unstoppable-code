import { z } from 'zod';

import { CanopyUnkeyedInstructionRequestMetadataSchema } from '../../common';
import {
  defineCanopyInstruction,
  defineCanopyInstructionRegistry,
} from '../../definitions';
import { canopyJsonValueSchemaNestedWithin } from '../../errors';
import { utf8ByteLength } from '../ledger/text';
import { inherentOperationErrorSchema } from '../shared';

export const CORE_AGENT_CODEX_RECONSTRUCTION_SEED_GRANTS = {
  host: 'core.agent.codexReconstructionSeed.host',
} as const;

export const CORE_AGENT_CODEX_RECONSTRUCTION_SEED_MAX_ITEMS = 20_000;

export const CORE_AGENT_CODEX_RECONSTRUCTION_SEED_MAX_BYTES = 48 * 1024 * 1024;

export const CORE_AGENT_CODEX_RECONSTRUCTION_SEED_MAX_DEPTH = 128;

const SeedItemSchema = canopyJsonValueSchemaNestedWithin(
  CORE_AGENT_CODEX_RECONSTRUCTION_SEED_MAX_DEPTH,
);

function isWithinSeedByteBudget(items: readonly unknown[]): boolean {
  const max = CORE_AGENT_CODEX_RECONSTRUCTION_SEED_MAX_BYTES;
  let serialized: string;
  try {
    serialized = JSON.stringify(items);
  } catch {
    return false;
  }
  if (serialized.length > max) return false;
  return serialized.length * 3 <= max || utf8ByteLength(serialized) <= max;
}

export const CoreAgentCodexReconstructionSeedIdSchema = z
  .string()
  .regex(/^[a-f0-9]{64}$/);

export const CoreAgentCodexReconstructionSeedPublishParamsSchema =
  z.strictObject({
    items: z
      .array(SeedItemSchema)
      .min(1)
      .max(CORE_AGENT_CODEX_RECONSTRUCTION_SEED_MAX_ITEMS)
      .refine(isWithinSeedByteBudget, 'Codex seed items exceed 48 MiB'),
    _meta: CanopyUnkeyedInstructionRequestMetadataSchema.optional(),
  });
export type CoreAgentCodexReconstructionSeedPublishParams = z.output<
  typeof CoreAgentCodexReconstructionSeedPublishParamsSchema
>;

export const CoreAgentCodexReconstructionSeedPublishResultSchema =
  z.strictObject({ seedId: CoreAgentCodexReconstructionSeedIdSchema });
export type CoreAgentCodexReconstructionSeedPublishResult = z.output<
  typeof CoreAgentCodexReconstructionSeedPublishResultSchema
>;

export const CORE_AGENT_CODEX_RECONSTRUCTION_SEED_INSTRUCTION_DEFINITIONS =
  defineCanopyInstructionRegistry('core', {
    'core.agent.codexReconstructionSeed.publish': defineCanopyInstruction({
      plane: 'core',
      domain: 'agent',
      version: 1,
      placement: 'core-only',
      idempotency: 'inherent',
      requiredGrants: [CORE_AGENT_CODEX_RECONSTRUCTION_SEED_GRANTS.host],
      params: CoreAgentCodexReconstructionSeedPublishParamsSchema,
      result: CoreAgentCodexReconstructionSeedPublishResultSchema,
      error: inherentOperationErrorSchema([
        'core.agent.codexReconstructionSeed.unavailable',
      ]),
    }),
  });
