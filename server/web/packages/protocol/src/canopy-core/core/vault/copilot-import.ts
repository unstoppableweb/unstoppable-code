import { z } from 'zod';
import {
  defineCanopyInstruction,
  defineCanopyInstructionRegistry,
} from '../../definitions';
import { CanopyQueryRetryDirectiveSchema } from '../../errors';
import { vaultOperationErrorSchema } from './errors';
import { VAULT_FAMILY_SEED_MATERIAL_MAX_LENGTH } from './family-seed';

/**
 * CAN-4513 P9-S1b: the one sealed Copilot import (q-3 c). Main reads its
 * legacy Copilot grant under the handoff barrier, seals it with
 * `sealForProvenServer` to the daemon it spawned, and sends it once. The
 * daemon unseals it with its spawn owner epoch, re-reads the legacy file's
 * generation itself, and imports it under a seed attempt in the Copilot
 * migration journal. Composed only where the compiled
 * `COPILOT_SEALED_IMPORT_SWITCH` entry for the daemon's OS is on.
 */
export const VaultCopilotImportParamsSchema = z.strictObject({
  /** The legacy ciphertext generation the seal binds. */
  generation: z.string().regex(/^[a-f0-9]{64}$/),
  /** Main's selection receipt pin generation; only a fresh binding takes it. */
  predecessorGeneration: z.string().min(1).max(512).nullable(),
  envelope: z
    .string()
    .min(1)
    .max(VAULT_FAMILY_SEED_MATERIAL_MAX_LENGTH)
    .meta({ writeOnly: true })
    .describe('Sealed secret input; never echoed, logged or returned.'),
});

/**
 * `published`: the vault holds the imported grant. `refused`: nothing durable
 * was written; `busy` passes, `stale` asks for a fresh read, `denied` (closed
 * epoch, or a seal that does not open) and `occupied` last. `unresolved`:
 * durable progress may exist; call recover, then resend when it answers
 * `resupply`.
 */
export const VaultCopilotImportResultSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('published') }),
  z.strictObject({
    kind: z.literal('refused'),
    reason: z.enum(['stale', 'denied', 'busy', 'occupied']),
  }),
  z.strictObject({ kind: z.literal('unresolved') }),
]);

export const VaultCopilotImportRecoverParamsSchema = z.strictObject({});
export const VaultCopilotImportRecoverResultSchema = z.strictObject({
  outcome: z.enum(['resupply', 'published', 'unresolved']),
});

export type VaultCopilotImportParams = z.output<
  typeof VaultCopilotImportParamsSchema
>;
export type VaultCopilotImportResult = z.output<
  typeof VaultCopilotImportResultSchema
>;
export type VaultCopilotImportRecoverResult = z.output<
  typeof VaultCopilotImportRecoverResultSchema
>;

export const VAULT_COPILOT_IMPORT_ERROR_CODES = [
  'core.vault.family.storageUnavailable',
] as const;

// Daemon-only, like the other vault contracts, and the proven spawn peer's
// only (`core.vault.seed`). Never in the renderer relay allowlist, Remote
// Control, the web core or the CLI.
export const CORE_VAULT_COPILOT_IMPORT_INSTRUCTION_DEFINITIONS =
  defineCanopyInstructionRegistry('core', {
    'core.vault.copilot.import': defineCanopyInstruction({
      plane: 'core',
      domain: 'vault',
      version: 1,
      placement: 'core-only',
      params: VaultCopilotImportParamsSchema,
      result: VaultCopilotImportResultSchema,
      error: vaultOperationErrorSchema(
        VAULT_COPILOT_IMPORT_ERROR_CODES,
        CanopyQueryRetryDirectiveSchema,
        { leaseBound: true },
      ),
      // Single-flight, and decided from the journal before any write: a
      // repeat answers `published` or a durable refusal, never a second
      // import, so no idempotency key (or receipt of the envelope) is kept.
      idempotency: 'inherent',
      requiredGrants: ['core.vault.seed'],
    }),
    'core.vault.copilot.import.recover': defineCanopyInstruction({
      plane: 'core',
      domain: 'vault',
      version: 1,
      placement: 'core-only',
      params: VaultCopilotImportRecoverParamsSchema,
      result: VaultCopilotImportRecoverResultSchema,
      error: vaultOperationErrorSchema(
        VAULT_COPILOT_IMPORT_ERROR_CODES,
        CanopyQueryRetryDirectiveSchema,
        { leaseBound: true },
      ),
      // Finishes the journal's own durable decision; never needs the epoch.
      idempotency: 'inherent',
      requiredGrants: ['core.vault.seed'],
    }),
  });
