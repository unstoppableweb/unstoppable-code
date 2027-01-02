import { z } from 'zod';
import {
  defineCanopyInstruction,
  defineCanopyInstructionRegistry,
} from '../../definitions';
import { CanopyQueryRetryDirectiveSchema } from '../../errors';
import type { CORE_VAULT_COPILOT_CONNECTION_GRANT } from './copilot-connection';
import { vaultOperationErrorSchema } from './errors';
import { VAULT_FAMILY_SEED_MATERIAL_MAX_LENGTH } from './family-seed';

export const VaultCopilotImportParamsSchema = z.strictObject({
  generation: z.string().regex(/^[a-f0-9]{64}$/),
  predecessorGeneration: z.string().min(1).max(512).nullable(),
  envelope: z
    .string()
    .min(1)
    .max(VAULT_FAMILY_SEED_MATERIAL_MAX_LENGTH)
    .meta({ writeOnly: true })
    .describe('Sealed secret input; never echoed, logged or returned.'),
});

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

const grant =
  'core.vault.copilotConnection' satisfies typeof CORE_VAULT_COPILOT_CONNECTION_GRANT;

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
      idempotency: 'inherent',
      requiredGrants: [grant],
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
      idempotency: 'inherent',
      requiredGrants: [grant],
    }),
  });
