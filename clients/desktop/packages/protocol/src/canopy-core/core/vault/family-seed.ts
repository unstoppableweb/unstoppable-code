import { z } from 'zod';
import {
  defineCanopyInstruction,
  defineCanopyInstructionRegistry,
} from '../../definitions';
import { CanopyQueryRetryDirectiveSchema } from '../../errors';
import { vaultOperationErrorSchema } from './errors';

export const VAULT_SEED_GRANT = 'core.vault.seed';

export const VAULT_FAMILY_SEED_MATERIAL_MAX_LENGTH = 1_000_000;

export const VaultFamilyNameSchema = z
  .string()
  .min(1)
  .max(64)
  .regex(/^[a-z][a-z0-9-]*(?:\.[a-z][a-z0-9-]*)*$/);

export const VaultFamilySeedParamsSchema = z.strictObject({
  family: VaultFamilyNameSchema,
  generation: z.string().regex(/^[a-f0-9]{64}$/),
  material: z
    .string()
    .min(1)
    .max(VAULT_FAMILY_SEED_MATERIAL_MAX_LENGTH)
    .meta({ writeOnly: true })
    .describe('Secret input; never echoed, logged or returned.'),
  ifAbsent: z.literal(true),
});

export const VAULT_FAMILY_SEED_KEYS_MAX = 50_000;

export const VAULT_FAMILY_SEED_KEY_MAX_LENGTH = 1024;

export const VaultFamilySeedKeySchema = z
  .string()
  .min(1)
  .max(VAULT_FAMILY_SEED_KEY_MAX_LENGTH);

export const VAULT_FAMILY_SEED_SKIP_REASONS = ['cleared', 'notNewer'] as const;

export const VaultFamilySeedResultSchema = z.strictObject({
  family: VaultFamilyNameSchema,
  outcome: z.enum(['committed', 'unchanged']),
  imported: z
    .array(VaultFamilySeedKeySchema)
    .max(VAULT_FAMILY_SEED_KEYS_MAX)
    .optional(),
  skipped: z
    .array(
      z.strictObject({
        key: VaultFamilySeedKeySchema,
        reason: z.enum(VAULT_FAMILY_SEED_SKIP_REASONS),
      }),
    )
    .max(VAULT_FAMILY_SEED_KEYS_MAX)
    .optional(),
});

export type VaultFamilySeedParams = z.output<
  typeof VaultFamilySeedParamsSchema
>;
export type VaultFamilySeedResult = z.output<
  typeof VaultFamilySeedResultSchema
>;

export const VAULT_FAMILY_SEED_ERROR_CODES = [
  'core.vault.family.notServed',
  'core.vault.family.tooLarge',
  'core.vault.family.staleGeneration',
  'core.vault.family.storageUnavailable',
  'core.vault.family.seedRefused',
  'core.vault.family.conflict',
] as const;

export const CORE_VAULT_FAMILY_SEED_INSTRUCTION_DEFINITIONS =
  defineCanopyInstructionRegistry('core', {
    'core.vault.family.seed': defineCanopyInstruction({
      plane: 'core',
      domain: 'vault',
      version: 1,
      placement: 'core-only',
      params: VaultFamilySeedParamsSchema,
      result: VaultFamilySeedResultSchema,
      error: vaultOperationErrorSchema(
        VAULT_FAMILY_SEED_ERROR_CODES,
        CanopyQueryRetryDirectiveSchema,
        { leaseBound: true },
      ),
      idempotency: 'inherent',
      requiredGrants: ['core.vault.seed'],
    }),
  });
