import { z } from 'zod';
import { defineCanopyQueryRegistry } from '../../definitions';
import { CLOUD_ACCOUNT_CUSTODY_UNAVAILABLE_REASONS } from '../integration/cloud-account-custody';
import { defineCanopyQuery } from '../shared';
import { LegacySecretReportSchema } from '../vault/legacy-secrets';
import { VaultProtectionStatusSchema } from '../vault/schemas';
import { CoreRuntimeErrorSchema } from './runtime';

export const CORE_RUNTIME_SETUP_VAULT_OPEN_FAILURES = [
  'storage_not_private',
  'storage_failed',
  'key_unavailable',
] as const;
export type CoreRuntimeSetupVaultOpenFailure =
  (typeof CORE_RUNTIME_SETUP_VAULT_OPEN_FAILURES)[number];

export const CORE_RUNTIME_SETUP_CLOUD_ACCOUNT_STATES = [
  'signed_in',
  'guest',
  'signed_out',
  'session_expired',
  'credential_refused',
  'unavailable',
  'unsupported',
] as const;

export const CORE_RUNTIME_SETUP_PROVIDER_STATES = [
  'signed_in',
  'signed_out',
  'unknown',
  'not_required',
] as const;

export const CORE_RUNTIME_SETUP_REMOTE_CONTROL_STATES = [
  'unsupported',
] as const;

export const CORE_RUNTIME_SETUP_LIFETIMES = ['on_demand', 'service'] as const;

const ProviderSetupSchema = z.strictObject({
  state: z.enum(CORE_RUNTIME_SETUP_PROVIDER_STATES),
  userSuppliedCredential: z.boolean(),
  customProfile: z.boolean(),
});

export const CoreRuntimeSetupGetParamsSchema = z.strictObject({});
export const CoreRuntimeSetupGetResultSchema = z.strictObject({
  vault: z.strictObject({
    protection: VaultProtectionStatusSchema,
    openFailure: z.enum(CORE_RUNTIME_SETUP_VAULT_OPEN_FAILURES).nullable(),
  }),
  legacySecrets: LegacySecretReportSchema.optional(),
  cloudAccount: z.strictObject({
    state: z.enum(CORE_RUNTIME_SETUP_CLOUD_ACCOUNT_STATES),
    unavailableReason: z
      .enum(CLOUD_ACCOUNT_CUSTODY_UNAVAILABLE_REASONS)
      .optional(),
  }),
  providers: z.strictObject({
    claude: ProviderSetupSchema,
    codex: ProviderSetupSchema,
  }),
  remoteControl: z.strictObject({
    state: z.enum(CORE_RUNTIME_SETUP_REMOTE_CONTROL_STATES),
  }),
  lifetime: z.strictObject({
    mode: z.enum(CORE_RUNTIME_SETUP_LIFETIMES),
  }),
});
export type CoreRuntimeSetupGetResult = z.output<
  typeof CoreRuntimeSetupGetResultSchema
>;

export const CORE_RUNTIME_SETUP_QUERY_DEFINITIONS = defineCanopyQueryRegistry(
  'core',
  {
    'core.runtime.setup.get': defineCanopyQuery({
      plane: 'core',
      domain: 'runtime',
      version: 2,
      placement: 'core-only',
      idempotency: 'inherent',
      requiredGrants: ['core.runtime.read'],
      params: CoreRuntimeSetupGetParamsSchema,
      result: CoreRuntimeSetupGetResultSchema,
      error: CoreRuntimeErrorSchema,
    }),
  },
);
