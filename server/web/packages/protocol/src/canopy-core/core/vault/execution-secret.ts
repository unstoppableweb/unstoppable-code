import { z } from 'zod';
import {
  defineCanopyInstruction,
  defineCanopyInstructionRegistry,
  defineCanopyQuery,
  defineCanopyQueryRegistry,
} from '../../definitions';
import { CanopyQueryRetryDirectiveSchema } from '../../errors';
import { STORED_SECRET_REF_PATTERN } from '../../worker/execution-secrets';
import { vaultOperationErrorSchema } from './errors';

/**
 * CAN-10238 CF-0r (q-10 (a)): execution consumers that still run in Electron
 * main read a family's secret once its custody is `owned`. Named debt,
 * removed with Lane 3 and Lane 5. Only the launching desktop's proven peer
 * may hold the grant (composed since CAN-9910), each call under its live
 * lease (CAN-10311); no family is owned yet, so every call is refused.
 */
export const VAULT_EXECUTION_READ_GRANT = 'core.vault.executionRead';

/** What a read is for; the daemon's compiled table allows each per source. */
export const VAULT_EXECUTION_READ_PURPOSES = [
  'pipeline.execution',
  'script.execute',
  'harness.spawnEnv',
  'catalog.materialize',
  'mcp.upstream.forward',
] as const;
export const VaultExecutionReadPurposeSchema = z.enum(
  VAULT_EXECUTION_READ_PURPOSES,
);
export type VaultExecutionReadPurpose = z.output<
  typeof VaultExecutionReadPurposeSchema
>;

export const VAULT_EXECUTION_READ_SOURCES_MAX = 64;

const id = z.string().min(1).max(512);
const upstreamUrl = z.string().min(1).max(2048);

/**
 * Whose MCP OAuth sign-in: a device server config. A plugin-declared subject
 * waits on CAN-10239, where plugin sign-in identity is still open.
 */
export const VaultMcpOAuthSubjectSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('device'), serverId: id, configId: id }),
]);

/**
 * Defined here, not by widening `ExecutionSecretSourceSchema`: that schema
 * is the params of the worker execution operations. `agent.chat` (q-7) and
 * `shared_container.run_env` are not accepted; `mcp-oauth-access` returns
 * the access token only, never a refresh token or client secret.
 */
export const VaultExecutionReadSourceSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('stored-secret'),
    family: z.enum(['environment', 'mcp.server']),
    /** `config` for `environment`; the server id for `mcp.server`. */
    record: id,
    ref: z.string().regex(STORED_SECRET_REF_PATTERN),
  }),
  z.strictObject({
    kind: z.literal('integration-token'),
    provider: z.enum(['linear', 'github-pat']),
  }),
  z.strictObject({
    kind: z.literal('mcp-oauth-access'),
    subject: VaultMcpOAuthSubjectSchema,
    upstreamUrl,
  }),
]);
export type VaultExecutionReadSource = z.output<
  typeof VaultExecutionReadSourceSchema
>;

export const VaultExecutionSecretReadParamsSchema = z.strictObject({
  purpose: VaultExecutionReadPurposeSchema,
  /** A per-dispatch id, for correlation only; never an authorization. */
  key: id,
  sources: z
    .array(VaultExecutionReadSourceSchema)
    .min(1)
    .max(VAULT_EXECUTION_READ_SOURCES_MAX),
});

/** The longest `ok` value, in UTF-16 code units (`string.length`). */
export const VAULT_EXECUTION_SECRET_VALUE_MAX = 1_000_000;

/** In source order, like the worker's `ExecutionSecretRead`. */
export const VaultExecutionSecretReadSchema = z.discriminatedUnion('status', [
  z.strictObject({
    status: z.literal('ok'),
    // Memory only: never logged, cached, persisted or sent to a renderer.
    value: z
      .string()
      .max(VAULT_EXECUTION_SECRET_VALUE_MAX)
      .meta({ writeOnly: true }),
  }),
  z.strictObject({ status: z.literal('missing') }),
  z.strictObject({ status: z.literal('unsupported') }),
]);
export const VaultExecutionSecretReadResultSchema = z.strictObject({
  reads: z
    .array(VaultExecutionSecretReadSchema)
    .max(VAULT_EXECUTION_READ_SOURCES_MAX),
});

/**
 * A 401 for this access token: invalidates exactly that token (CAN-4126).
 * The digest names it statelessly; the token itself never crosses back.
 */
export const VaultExecutionSecretRejectParamsSchema = z.strictObject({
  source: z.strictObject({
    kind: z.literal('mcp-oauth-access'),
    subject: VaultMcpOAuthSubjectSchema,
  }),
  upstreamUrl,
  accessTokenSha256: z.string().regex(/^[a-f0-9]{64}$/),
});
export const VaultExecutionSecretRejectResultSchema = z.strictObject({
  invalidated: z.boolean(),
});

export type VaultExecutionSecretReadParams = z.output<
  typeof VaultExecutionSecretReadParamsSchema
>;
export type VaultExecutionSecretReadResult = z.output<
  typeof VaultExecutionSecretReadResultSchema
>;
export type VaultExecutionSecretRejectParams = z.output<
  typeof VaultExecutionSecretRejectParamsSchema
>;

export const VAULT_EXECUTION_SECRET_ERROR_CODES = [
  'core.vault.executionSecret.notGranted',
  'core.vault.executionSecret.unavailable',
  'core.vault.executionSecret.custodyLegacy',
] as const;

// Both operations are lease-bound (CAN-10311), so the schema accepts the
// control plane's lease refusals.
const VaultExecutionSecretErrorSchema = vaultOperationErrorSchema(
  VAULT_EXECUTION_SECRET_ERROR_CODES,
  CanopyQueryRetryDirectiveSchema,
  { leaseBound: true },
);

// Daemon-only, like the other vault contracts. Never in the renderer relay
// allowlist, Remote Control, the web core or the CLI.
export const CORE_VAULT_EXECUTION_SECRET_QUERY_DEFINITIONS =
  defineCanopyQueryRegistry('core', {
    'core.vault.executionSecret.read': defineCanopyQuery({
      plane: 'core',
      domain: 'vault',
      version: 1,
      placement: 'core-only',
      params: VaultExecutionSecretReadParamsSchema,
      result: VaultExecutionSecretReadResultSchema,
      error: VaultExecutionSecretErrorSchema,
      idempotency: 'inherent',
      requiredGrants: ['core.vault.executionRead'],
    }),
  });

export const CORE_VAULT_EXECUTION_SECRET_INSTRUCTION_DEFINITIONS =
  defineCanopyInstructionRegistry('core', {
    'core.vault.executionSecret.reject': defineCanopyInstruction({
      plane: 'core',
      domain: 'vault',
      version: 1,
      placement: 'core-only',
      params: VaultExecutionSecretRejectParamsSchema,
      result: VaultExecutionSecretRejectResultSchema,
      error: VaultExecutionSecretErrorSchema,
      idempotency: 'inherent',
      requiredGrants: ['core.vault.executionRead'],
    }),
  });
