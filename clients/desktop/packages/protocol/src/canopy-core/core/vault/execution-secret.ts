import { z } from 'zod';
import {
  defineCanopyInstruction,
  defineCanopyInstructionRegistry,
  defineCanopyQuery,
  defineCanopyQueryRegistry,
} from '../../definitions';
import { boundedRecord } from '../../bounded-record';
import { CanopyQueryRetryDirectiveSchema } from '../../errors';
import { STORED_SECRET_REF_PATTERN } from '../../worker/execution-secrets';
import {
  MCP_SERVER_STORED_VALUE_MAX,
  McpServerConfigViewSchema,
  McpServerDefinitionViewSchema,
  McpServerOAuthConfigViewSchema,
} from '../catalog/mcp-server-schemas';
import { vaultOperationErrorSchema } from './errors';

/**
 * CAN-10238 CF-0r (q-10 (a)): execution consumers that still run in Electron
 * main read a family's secret once its custody is `owned`. Named debt,
 * removed with Lane 3 and Lane 5. Only the launching desktop's proven peer
 * may hold the grant (composed since CAN-9910), each call under its live
 * lease (CAN-10311); no family is owned yet, so every call is refused.
 */
export const VAULT_EXECUTION_READ_GRANT = 'core.vault.executionRead';

/**
 * CAN-10901 (q-15, widening q-10 (a)): standalone MCP server values only, for
 * every leased non-window same-user connection (the CLI, bridge, Portal and
 * any token holder) except the daemon owner's owner-proof session (CAN-5771),
 * which only settles host requests, so a CLI Codex or OpenCode step launches
 * with them.
 * Never OAuth client secrets or model-gateway leases, which stay on
 * `core.vault.executionRead`; values memory only. Named debt, deleted with
 * CAN-5092 / CAN-6009.
 */
export const VAULT_EXECUTION_READ_MCP_SERVER_GRANT =
  'core.vault.executionRead.mcpServer';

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

/**
 * The MCP OAuth bound rule (CAN-10813): a value Canopy didn't mint (a plugin
 * manifest, a stored catalog file, discovery, the environment, a redirect)
 * is capped only where the dispatcher would refuse it anyway. A string is
 * bounded by the transport's message cap (`CANOPY_MAX_MESSAGE_BYTES`, as
 * `MCP_SERVER_STORED_VALUE_MAX`), and every field the sign-in, status and
 * vault contracts share takes the same constant.
 */
export const MCP_OAUTH_VALUE_MAX = MCP_SERVER_STORED_VALUE_MAX;
/**
 * Lists and records: the dispatcher walk's per-request limit
 * (`ARRAY_BOUNDS_MAX_NODES`) less its depth limit (`ARRAY_BOUNDS_MAX_DEPTH`).
 * The walk also counts each key on the path to a list or record, so this is
 * the largest cap one alone can reach at any depth (CAN-9223's dispatcher
 * golden takes a record at its cap).
 */
export const MCP_OAUTH_ENTRIES_MAX = 1_000_000 - 64;

const upstreamUrl = z.string().min(1).max(MCP_OAUTH_VALUE_MAX);
const DeclaredText = z.string().max(MCP_OAUTH_VALUE_MAX);

/**
 * A declared server's id: 32 lowercase hex, the plugin server id form
 * (CAN-10813). A device id can take this form too, so it proves no plugin:
 * a device (repository) server is always sent as a `device` subject, which
 * keeps the daemon's repository its authority.
 */
export const MCP_OAUTH_DECLARED_SERVER_ID_PATTERN = /^[0-9a-f]{32}$/;

/** A secret value sent in place: never logged, persisted or returned. */
const DeclaredSecretSchema = DeclaredText.meta({ writeOnly: true });
// No `.min(1)` on a name: a manifest's `headers` may hold an empty one, as a
// stored file's may (`StoredSecretRecordSchema`).
const DeclaredSecretRecordSchema = boundedRecord(
  z.record(DeclaredText, DeclaredSecretSchema),
  MCP_OAUTH_ENTRIES_MAX,
);

/**
 * A server definition the caller resolved itself (a plugin's), sent whole:
 * HTTP only, every secret a plain value (no stored-secret refs, which only
 * the daemon's repository resolves). Its URL can carry keys too, so no part
 * of it is logged, persisted, returned or put in an error. A plugin manifest
 * bounds none of its values, so the catalog's save caps don't apply.
 */
export const VaultMcpOAuthDeclaredDefinitionSchema =
  McpServerDefinitionViewSchema.extend({
    id: z.string().regex(MCP_OAUTH_DECLARED_SERVER_ID_PATTERN),
    name: DeclaredText,
    type: z.literal('http'),
    url: DeclaredText.optional(),
    headers: DeclaredSecretRecordSchema.optional(),
    oauth: McpServerOAuthConfigViewSchema.extend({
      clientId: DeclaredText.optional(),
      clientSecret: DeclaredSecretSchema.optional(),
      authorizationUrl: DeclaredText.optional(),
      tokenUrl: DeclaredText.optional(),
      scopes: z.array(DeclaredText).max(MCP_OAUTH_ENTRIES_MAX).optional(),
      audience: DeclaredText.optional(),
    }).optional(),
  });
export const VaultMcpOAuthDeclaredConfigSchema =
  McpServerConfigViewSchema.extend({
    envVars: DeclaredSecretRecordSchema,
    extraHeaders: DeclaredSecretRecordSchema,
    authToken: DeclaredSecretSchema.optional(),
  });

export const VaultMcpOAuthDeclaredSubjectSchema = z.strictObject({
  kind: z.literal('declared'),
  definition: VaultMcpOAuthDeclaredDefinitionSchema,
  config: VaultMcpOAuthDeclaredConfigSchema,
});

/**
 * Whose MCP OAuth sign-in: a device server config the daemon's repository
 * holds, or a declared (plugin) server the caller resolved (CAN-10813).
 */
export const VaultMcpOAuthSubjectSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('device'), serverId: id, configId: id }),
  VaultMcpOAuthDeclaredSubjectSchema,
]);
export type VaultMcpOAuthSubject = z.output<typeof VaultMcpOAuthSubjectSchema>;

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

/** The MCP-server-only read's purposes: no `catalog.materialize`. */
export const VAULT_MCP_SERVER_EXECUTION_READ_PURPOSES = [
  'mcp.upstream.forward',
  'harness.spawnEnv',
] as const satisfies readonly VaultExecutionReadPurpose[];

/** One standalone MCP server's stored-secret slot, by reference. */
export const VaultMcpServerExecutionReadSourceSchema = z.strictObject({
  kind: z.literal('stored-secret'),
  family: z.literal('mcp.server'),
  /** The server id. */
  record: id,
  ref: z.string().regex(STORED_SECRET_REF_PATTERN),
});

export const VaultMcpServerExecutionSecretReadParamsSchema = z.strictObject({
  purpose: z.enum(VAULT_MCP_SERVER_EXECUTION_READ_PURPOSES),
  /** A per-dispatch id, for correlation only; never an authorization. */
  key: id,
  sources: z
    .array(VaultMcpServerExecutionReadSourceSchema)
    .min(1)
    .max(VAULT_EXECUTION_READ_SOURCES_MAX),
});
export type VaultMcpServerExecutionSecretReadParams = z.output<
  typeof VaultMcpServerExecutionSecretReadParamsSchema
>;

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

// Every operation here is lease-bound (CAN-10311), so the schema accepts the
// control plane's lease refusals.
const VaultExecutionSecretErrorSchema = vaultOperationErrorSchema(
  VAULT_EXECUTION_SECRET_ERROR_CODES,
  CanopyQueryRetryDirectiveSchema,
  { leaseBound: true },
);

// Daemon-only, like the other vault contracts. Never in the renderer relay
// allowlist (excluded by the `core.vault.executionSecret.` prefix), Remote
// Control or the web core. Only `mcpServer.read` may serve the CLI.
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
    // A separate operation, not a narrower row of `read`: the grant check
    // refuses a window, an ordinary peer or an unleased connection before
    // any handler (CAN-10901).
    'core.vault.executionSecret.mcpServer.read': defineCanopyQuery({
      plane: 'core',
      domain: 'vault',
      version: 1,
      placement: 'core-only',
      params: VaultMcpServerExecutionSecretReadParamsSchema,
      result: VaultExecutionSecretReadResultSchema,
      error: VaultExecutionSecretErrorSchema,
      idempotency: 'inherent',
      requiredGrants: ['core.vault.executionRead.mcpServer'],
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
