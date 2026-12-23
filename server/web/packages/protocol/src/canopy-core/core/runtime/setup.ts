import { z } from 'zod';
import { defineCanopyQueryRegistry } from '../../definitions';
import { CLOUD_ACCOUNT_CUSTODY_UNAVAILABLE_REASONS } from '../integration/cloud-account-custody';
import { defineCanopyQuery } from '../shared';
import { VaultProtectionStatusSchema } from '../vault/schemas';
import { CoreRuntimeErrorSchema } from './runtime';

// ---------------------------------------------------------------------------
// `core.runtime.setup.get` (CAN-10778): what this core daemon still needs
// before it can work without a desktop, as closed states only. Never an
// account label, email, path, credential or provider output.
// ---------------------------------------------------------------------------

/** Why the daemon's last attempt to open its vault failed. */
export const CORE_RUNTIME_SETUP_VAULT_OPEN_FAILURES = [
  /** The secure data root is not owner-only. */
  'storage_not_private',
  /**
   * The secure data root's permissions could not be checked, or creating,
   * syncing, opening, reading or reconciling the vault's files failed, or a
   * new vault's header could not be written.
   */
  'storage_failed',
  /** The vault key could not be read or created; `protection` says why. */
  'key_unavailable',
] as const;
export type CoreRuntimeSetupVaultOpenFailure =
  (typeof CORE_RUNTIME_SETUP_VAULT_OPEN_FAILURES)[number];

export const CORE_RUNTIME_SETUP_CLOUD_ACCOUNT_STATES = [
  'signed_in',
  'guest',
  'signed_out',
  /** Cloud refused the stored credential (401: revoked or expired). */
  'session_expired',
  /**
   * Cloud forbade the stored credential (403), or refused it in a result not
   * yet saved; nothing is sent under it.
   */
  'credential_refused',
  /** The account custody could not be read; `unavailableReason` says why. */
  'unavailable',
  /** This daemon holds no Cloud account (a local-only build). */
  'unsupported',
] as const;

export const CORE_RUNTIME_SETUP_PROVIDER_STATES = [
  'signed_in',
  'signed_out',
  /** The last check failed, timed out or found no CLI; an earlier answer is not reused. */
  'unknown',
  /** The configured model provider needs no login (a Codex custom provider). */
  'not_required',
] as const;

/** Remote Control enrollment; the daemon hosts no Remote Control yet. */
export const CORE_RUNTIME_SETUP_REMOTE_CONTROL_STATES = [
  'unsupported',
] as const;

/** `on_demand`: the daemon exits shortly after its last client leaves. */
export const CORE_RUNTIME_SETUP_LIFETIMES = ['on_demand'] as const;

const ProviderSetupSchema = z.strictObject({
  state: z.enum(CORE_RUNTIME_SETUP_PROVIDER_STATES),
  /**
   * Only with `signed_out`: the agent environment sets an unchecked stand-in
   * for a login (an API key; for Claude also an auth token or Bedrock or Vertex).
   * False while the vault's last open failed, as its settings aren't read.
   */
  userSuppliedCredential: z.boolean(),
  /**
   * The daemon's environment points the provider at its own profile folder
   * (`CLAUDE_CONFIG_DIR` or `CODEX_HOME`), so a login must use that folder
   * too. Never the folder itself.
   */
  customProfile: z.boolean(),
});

export const CoreRuntimeSetupGetParamsSchema = z.strictObject({});
export const CoreRuntimeSetupGetResultSchema = z.strictObject({
  vault: z.strictObject({
    protection: VaultProtectionStatusSchema,
    /** Null when the vault opened or no open has failed. */
    openFailure: z.enum(CORE_RUNTIME_SETUP_VAULT_OPEN_FAILURES).nullable(),
  }),
  cloudAccount: z.strictObject({
    state: z.enum(CORE_RUNTIME_SETUP_CLOUD_ACCOUNT_STATES),
    /** Only with state `unavailable`. */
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

/**
 * Served by core-daemon only: no other host holds the vault, the Cloud account
 * custody and the provider sign-in state together. Every token holder may read
 * it, as it may read `core.runtime.health.get`.
 */
export const CORE_RUNTIME_SETUP_QUERY_DEFINITIONS = defineCanopyQueryRegistry(
  'core',
  {
    'core.runtime.setup.get': defineCanopyQuery({
      plane: 'core',
      domain: 'runtime',
      version: 1,
      placement: 'core-only',
      idempotency: 'inherent',
      requiredGrants: ['core.runtime.read'],
      params: CoreRuntimeSetupGetParamsSchema,
      result: CoreRuntimeSetupGetResultSchema,
      error: CoreRuntimeErrorSchema,
    }),
  },
);
