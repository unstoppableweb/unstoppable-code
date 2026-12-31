import { z } from 'zod';
import {
  defineCanopyInstructionRegistry,
  defineCanopyInstruction,
} from '../../definitions';
import { CanopyErrorPayloadSchema } from '../../errors';
import { boundedRecord } from '../../bounded-record';

// VA-1 validates the exact versioned frame shape before any session effect.
const FrameSchema = z.record(
  z.string().max(64),
  z.union([z.string().max(1_398_102), z.number().finite()]),
);
/** The most fields an incoming frame may carry (CAN-9223). */
export const VAULT_MIGRATION_FRAME_MAX_ENTRIES = 64;
export const CORE_MIGRATION_INSTRUCTION_DEFINITIONS =
  defineCanopyInstructionRegistry('core', {
    'core.vaultMigration.exchange': defineCanopyInstruction({
      plane: 'core',
      domain: 'vaultMigration',
      version: 1,
      placement: 'core-only',
      idempotency: 'none',
      requiredGrants: ['core.vaultMigration.import'],
      params: z.strictObject({
        frame: boundedRecord(FrameSchema, VAULT_MIGRATION_FRAME_MAX_ENTRIES),
      }),
      result: z.strictObject({ frames: z.array(FrameSchema).max(7) }),
      error: CanopyErrorPayloadSchema.extend({
        code: z.literal('core.vaultMigration.refused').optional(),
      }),
    }),
  });
