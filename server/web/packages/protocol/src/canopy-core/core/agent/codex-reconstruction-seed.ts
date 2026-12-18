import { z } from 'zod';

import { CanopyUnkeyedInstructionRequestMetadataSchema } from '../../common';
import {
  defineCanopyInstruction,
  defineCanopyInstructionRegistry,
} from '../../definitions';
import { canopyJsonValueSchemaNestedWithin } from '../../errors';
import { utf8ByteLength } from '../ledger/text';
import { inherentOperationErrorSchema } from '../shared';

/*
 * Codex reconstruction seeds (CAN-9909 G0-4a) on core-daemon, their single
 * writer. A seed is the Codex history a chat continues from when its native
 * rollout is gone (an imported or transferred session). Electron main sends
 * the items; the daemon masks tool-call inputs, writes the content-addressed
 * file and answers its id. A caller never sends a path or file text.
 */

/** Only the launching desktop's proven peer holds it. */
export const CORE_AGENT_CODEX_RECONSTRUCTION_SEED_GRANTS = {
  host: 'core.agent.codexReconstructionSeed.host',
} as const;

/** Items in one seed; a rollout longer than this is not reconstructed. */
export const CORE_AGENT_CODEX_RECONSTRUCTION_SEED_MAX_ITEMS = 20_000;

/**
 * UTF-8 bytes of a seed's items as JSON: the 48 MiB a Codex rollout may have
 * when external-project import reads it (`MAX_IMPORT_TRANSCRIPT_BYTES`).
 * One item may take all of it: tool output and screenshot data URLs are far
 * larger than the 32 KiB a generic protocol JSON value admits.
 */
export const CORE_AGENT_CODEX_RECONSTRUCTION_SEED_MAX_BYTES = 48 * 1024 * 1024;

/**
 * Nesting a seed item may reach: Codex reads its rollout and history with
 * serde_json, whose recursion limit is 128, so no item it wrote is deeper.
 */
export const CORE_AGENT_CODEX_RECONSTRUCTION_SEED_MAX_DEPTH = 128;

const SeedItemSchema = canopyJsonValueSchemaNestedWithin(
  CORE_AGENT_CODEX_RECONSTRUCTION_SEED_MAX_DEPTH,
);

/** One serialization of the whole seed; UTF-8 encoded only when it may be over. */
function isWithinSeedByteBudget(items: readonly unknown[]): boolean {
  const max = CORE_AGENT_CODEX_RECONSTRUCTION_SEED_MAX_BYTES;
  let serialized: string;
  try {
    serialized = JSON.stringify(items);
  } catch {
    return false;
  }
  // A UTF-16 code unit takes at most 3 UTF-8 bytes, and never fewer than 1.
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
      // Content-addressed: the same items always publish the same seed.
      idempotency: 'inherent',
      requiredGrants: [CORE_AGENT_CODEX_RECONSTRUCTION_SEED_GRANTS.host],
      params: CoreAgentCodexReconstructionSeedPublishParamsSchema,
      result: CoreAgentCodexReconstructionSeedPublishResultSchema,
      error: inherentOperationErrorSchema([
        'core.agent.codexReconstructionSeed.unavailable',
      ]),
    }),
  });
