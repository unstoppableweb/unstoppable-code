import { z } from 'zod';
import {
  defineCanopyInstruction,
  defineCanopyInstructionRegistry,
} from '../../definitions';
import { CanopyQueryRetryDirectiveSchema } from '../../errors';
import { vaultOperationErrorSchema } from './errors';

/**
 * CAN-10293 (plan 2b): the generic family seed, for families whose material
 * `credential.set` can't carry (its 16,384-character cap, and a kind enum a
 * new family can't widen without a version bump). Only the launching
 * desktop's proven peer may hold the grant.
 */
export const VAULT_SEED_GRANT = 'core.vault.seed';

/**
 * The wire's outer bound, equal to the vault's largest sealed entry
 * (`VAULT_SECRET_MAX_BYTES`). UTF-8 never takes fewer bytes than UTF-16 code
 * units, so a family row's own `maxBytes` is the bound that decides.
 */
export const VAULT_FAMILY_SEED_MATERIAL_MAX_LENGTH = 1_000_000;

/** A vault family name such as `user-environment-secrets`; never a path. */
export const VaultFamilyNameSchema = z
  .string()
  .min(1)
  .max(64)
  .regex(/^[a-z][a-z0-9-]*(?:\.[a-z][a-z0-9-]*)*$/);

export const VaultFamilySeedParamsSchema = z.strictObject({
  family: VaultFamilyNameSchema,
  /** The legacy generation the sender read, as `credential.set`'s. */
  generation: z.string().regex(/^[a-f0-9]{64}$/),
  material: z
    .string()
    .min(1)
    .max(VAULT_FAMILY_SEED_MATERIAL_MAX_LENGTH)
    .meta({ writeOnly: true })
    .describe('Secret input; never echoed, logged or returned.'),
  /** Always a seed; a plain save stays the family's own operation. */
  ifAbsent: z.literal(true),
});

export const VaultFamilySeedResultSchema = z.strictObject({
  family: VaultFamilyNameSchema,
  /** `unchanged`: the row's seed mode kept the copy the vault already held. */
  outcome: z.enum(['committed', 'unchanged']),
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

// Daemon-only, like the other vault contracts. Never in the renderer relay
// allowlist, Remote Control, the web core or the CLI.
export const CORE_VAULT_FAMILY_SEED_INSTRUCTION_DEFINITIONS =
  defineCanopyInstructionRegistry('core', {
    'core.vault.family.seed': defineCanopyInstruction({
      plane: 'core',
      domain: 'vault',
      version: 1,
      placement: 'core-only',
      params: VaultFamilySeedParamsSchema,
      result: VaultFamilySeedResultSchema,
      // Lease-bound in the daemon: a connection without a live lease is
      // refused before the handler.
      error: vaultOperationErrorSchema(
        VAULT_FAMILY_SEED_ERROR_CODES,
        CanopyQueryRetryDirectiveSchema,
        { leaseBound: true },
      ),
      // A seed is create-if-absent: a repeat is `unchanged`, never a second
      // write, so no idempotency key (or receipt of the material) is kept.
      idempotency: 'inherent',
      requiredGrants: ['core.vault.seed'],
    }),
  });
