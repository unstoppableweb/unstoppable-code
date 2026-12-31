import { z } from 'zod';
import {
  defineCanopyInstruction,
  defineCanopyInstructionRegistry,
  defineCanopyQuery,
  defineCanopyQueryRegistry,
} from '../../definitions';
import { CanopyQueryRetryDirectiveSchema } from '../../errors';
import { vaultOperationErrorSchema } from './errors';
import { VAULT_FAMILY_SEED_MATERIAL_MAX_LENGTH } from './family-seed';
import { VaultSecretPinSchema } from './schemas';

export const CORE_VAULT_COPILOT_CONNECTION_GRANT =
  'core.vault.copilotConnection' as const;

const opaqueId = z.string().min(1).max(512);
const account = z.object({
  host: z.string().min(1).max(512),
  login: z.string().min(1).max(512),
  id: z.string().min(1).max(512),
});
const origin = z.enum(['setup', 'import']);

export const VaultCopilotGrantHeadSchema = z.object({
  operationId: opaqueId,
  epoch: opaqueId,
  account,
  origin,
  pin: VaultSecretPinSchema,
  pinGeneration: z.string().min(1).max(512),
});

export const VAULT_COPILOT_GRANT_BLOCKED_REASONS = [
  'absent',
  'changed',
  'busy',
  'unconfirmed',
  'locked',
  'corrupt',
  'unavailable',
  'denied',
  'key_missing',
  'expired',
  'network',
  'refresh_failed',
] as const;

const blocked = z.object({
  kind: z.literal('blocked'),
  reason: z.enum(VAULT_COPILOT_GRANT_BLOCKED_REASONS),
});
const ready = z.object({
  kind: z.literal('ready'),
  head: VaultCopilotGrantHeadSchema,
});
const pending = z.object({
  kind: z.literal('pending'),
  operationId: opaqueId,
  operation: z.object({
    kind: z.enum(['create', 'refresh', 'replace', 'delete', 'remove']),
    origin,
  }),
});
const removed = z.object({ kind: z.literal('removed') });
const delivered = z.object({
  kind: z.literal('delivered'),
  expiresAt: z.int().nonnegative(),
  committedPin: VaultSecretPinSchema.nullable(),
});

export const VaultCopilotGrantResultSchema = z.discriminatedUnion('kind', [
  blocked,
  ready,
  pending,
  removed,
  delivered,
]);
export type VaultCopilotGrantResult = z.output<
  typeof VaultCopilotGrantResultSchema
>;

const setupOperationId = opaqueId.optional();
export const VaultCopilotSetupResultSchema = z.discriminatedUnion('kind', [
  blocked.extend({ setupOperationId }),
  ready,
  pending,
  removed,
  delivered,
  z.object({
    kind: z.literal('probe-failed'),
    reason: z.enum(['network', 'policy', 'no-access']),
    setupOperationId,
  }),
]);
export type VaultCopilotSetupResult = z.output<
  typeof VaultCopilotSetupResultSchema
>;

const none = z.strictObject({});
const operation = z.strictObject({ operationId: opaqueId });

export const VaultCopilotSetupParamsSchema = z.strictObject({
  setupId: z.uuid(),
  generation: z.string().regex(/^[a-f0-9]{64}$/),
  expectedGeneration: z.string().min(1).max(512).nullable(),
  envelope: z
    .string()
    .min(1)
    .max(VAULT_FAMILY_SEED_MATERIAL_MAX_LENGTH)
    .meta({ writeOnly: true })
    .describe('Sealed grant; never echoed, logged or returned.'),
});
export type VaultCopilotSetupParams = z.output<
  typeof VaultCopilotSetupParamsSchema
>;

export const VAULT_COPILOT_CONNECTION_ERROR_CODES = [
  'core.vault.family.storageUnavailable',
] as const;

const error = vaultOperationErrorSchema(
  VAULT_COPILOT_CONNECTION_ERROR_CODES,
  CanopyQueryRetryDirectiveSchema,
  { leaseBound: true },
);
const common = {
  plane: 'core',
  domain: 'vault',
  version: 1,
  placement: 'core-only',
  error,
  requiredGrants: [CORE_VAULT_COPILOT_CONNECTION_GRANT],
} as const;

export const CORE_VAULT_COPILOT_CONNECTION_QUERY_DEFINITIONS =
  defineCanopyQueryRegistry('core', {
    'core.vault.copilot.connection.status': defineCanopyQuery({
      ...common,
      idempotency: 'inherent',
      params: none,
      result: VaultCopilotGrantResultSchema,
    }),
  });

export const CORE_VAULT_COPILOT_CONNECTION_INSTRUCTION_DEFINITIONS =
  defineCanopyInstructionRegistry('core', {
    'core.vault.copilot.connection.demand': defineCanopyInstruction({
      ...common,
      idempotency: 'inherent',
      params: none,
      result: VaultCopilotGrantResultSchema,
    }),
    'core.vault.copilot.connection.resume': defineCanopyInstruction({
      ...common,
      idempotency: 'inherent',
      params: operation,
      result: VaultCopilotGrantResultSchema,
    }),
    'core.vault.copilot.connection.cancel': defineCanopyInstruction({
      ...common,
      idempotency: 'inherent',
      params: operation,
      result: VaultCopilotGrantResultSchema,
    }),
    'core.vault.copilot.connection.removePending': defineCanopyInstruction({
      ...common,
      idempotency: 'inherent',
      params: operation,
      result: VaultCopilotGrantResultSchema,
    }),
    'core.vault.copilot.connection.remove': defineCanopyInstruction({
      ...common,
      idempotency: 'inherent',
      params: z.strictObject({ epoch: opaqueId }),
      result: VaultCopilotGrantResultSchema,
    }),
    'core.vault.copilot.connection.setup': defineCanopyInstruction({
      ...common,
      idempotency: 'none',
      params: VaultCopilotSetupParamsSchema,
      result: VaultCopilotSetupResultSchema,
    }),
    'core.vault.copilot.connection.setup.abort': defineCanopyInstruction({
      ...common,
      idempotency: 'inherent',
      params: z.strictObject({ setupId: z.uuid() }),
      result: none,
    }),
    'core.vault.copilot.connection.revoke': defineCanopyInstruction({
      ...common,
      idempotency: 'inherent',
      params: none,
      result: none,
    }),
    'core.vault.copilot.connection.reopen': defineCanopyInstruction({
      ...common,
      idempotency: 'inherent',
      params: none,
      result: none,
    }),
    'core.vault.copilot.connection.release': defineCanopyInstruction({
      ...common,
      idempotency: 'inherent',
      params: none,
      result: none,
    }),
  });
