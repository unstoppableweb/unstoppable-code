import { z } from 'zod';
import {
  defineCanopyInstruction,
  defineCanopyInstructionRegistry,
  defineCanopyQuery,
  defineCanopyQueryRegistry,
} from '../../definitions';
import { boundedRecord } from '../../bounded-record';
import { CanopyQueryRetryDirectiveSchema } from '../../errors';
import {
  ExecutionSecretIntegrationSchema,
  STORED_SECRET_REF_PATTERN,
} from '../../worker/execution-secrets';
import {
  MCP_SERVER_STORED_VALUE_MAX,
  McpServerConfigViewSchema,
  McpServerDefinitionViewSchema,
  McpServerOAuthConfigViewSchema,
} from '../catalog/mcp-server-schemas';
import { vaultOperationErrorSchema } from './errors';

export const VAULT_EXECUTION_READ_GRANT = 'core.vault.executionRead';

export const VAULT_EXECUTION_READ_MCP_SERVER_GRANT =
  'core.vault.executionRead.mcpServer';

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

export const MCP_OAUTH_VALUE_MAX = MCP_SERVER_STORED_VALUE_MAX;
export const MCP_OAUTH_ENTRIES_MAX = 1_000_000 - 64;

const upstreamUrl = z.string().min(1).max(MCP_OAUTH_VALUE_MAX);
const DeclaredText = z.string().max(MCP_OAUTH_VALUE_MAX);

export const MCP_OAUTH_DECLARED_SERVER_ID_PATTERN = /^[0-9a-f]{32}$/;

const DeclaredSecretSchema = DeclaredText.meta({ writeOnly: true });
const DeclaredSecretRecordSchema = boundedRecord(
  z.record(DeclaredText, DeclaredSecretSchema),
  MCP_OAUTH_ENTRIES_MAX,
);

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

export const VaultMcpOAuthSubjectSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('device'), serverId: id, configId: id }),
  VaultMcpOAuthDeclaredSubjectSchema,
]);
export type VaultMcpOAuthSubject = z.output<typeof VaultMcpOAuthSubjectSchema>;

export const VaultExecutionReadSourceSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('stored-secret'),
    family: z.enum(['environment', 'mcp.server']),
    record: id,
    ref: z.string().regex(STORED_SECRET_REF_PATTERN),
  }),
  z.strictObject({
    kind: z.literal('integration-token'),
    provider: ExecutionSecretIntegrationSchema,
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
  key: id,
  sources: z
    .array(VaultExecutionReadSourceSchema)
    .min(1)
    .max(VAULT_EXECUTION_READ_SOURCES_MAX),
});

export const VAULT_MCP_SERVER_EXECUTION_READ_PURPOSES = [
  'mcp.upstream.forward',
  'harness.spawnEnv',
] as const satisfies readonly VaultExecutionReadPurpose[];

export const VaultMcpServerExecutionReadSourceSchema = z.strictObject({
  kind: z.literal('stored-secret'),
  family: z.literal('mcp.server'),
  record: id,
  ref: z.string().regex(STORED_SECRET_REF_PATTERN),
});

export const VaultMcpServerExecutionSecretReadParamsSchema = z.strictObject({
  purpose: z.enum(VAULT_MCP_SERVER_EXECUTION_READ_PURPOSES),
  key: id,
  sources: z
    .array(VaultMcpServerExecutionReadSourceSchema)
    .min(1)
    .max(VAULT_EXECUTION_READ_SOURCES_MAX),
});
export type VaultMcpServerExecutionSecretReadParams = z.output<
  typeof VaultMcpServerExecutionSecretReadParamsSchema
>;

export const VAULT_EXECUTION_SECRET_VALUE_MAX = 1_000_000;

export const VaultExecutionSecretReadSchema = z.discriminatedUnion('status', [
  z.strictObject({
    status: z.literal('ok'),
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

const VaultExecutionSecretErrorSchema = vaultOperationErrorSchema(
  VAULT_EXECUTION_SECRET_ERROR_CODES,
  CanopyQueryRetryDirectiveSchema,
  { leaseBound: true },
);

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
