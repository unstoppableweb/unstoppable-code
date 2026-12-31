import { z } from 'zod';
import {
  CanopyQueryRequestMetadataSchema,
  CanopyRequestMetadataSchema,
} from '../../common';
import {
  defineCanopyInstruction,
  defineCanopyInstructionRegistry,
  defineCanopyQuery,
  defineCanopyQueryRegistry,
} from '../../definitions';
import { CanopyErrorPayloadSchema } from '../../errors';
import { boundedRecord } from '../../bounded-record';
import { inherentOperationErrorSchema } from '../shared';
import {
  MCP_HARNESS_INSTALL_REASON_MAX_LENGTH,
  MCP_SERVER_HARNESS_INSTALLS_VERSION,
} from '../../../mcp-servers/harness-installs';

export const MCP_HARNESS_INSTALL_GRANT =
  'core.catalog.mcpServer.harnessInstall' as const;

export const MCP_PROVIDER_CONNECTOR_READ_GRANT =
  'core.catalog.providerConnector.read' as const;

const McpHarnessInstallIdSchema = z
  .string()
  .min(1)
  .max(128)
  .regex(/^[a-f0-9-]+$/);

const McpHarnessInstallTimestampSchema = z
  .string()
  .min(1)
  .max(64)
  .refine((value) => Number.isFinite(Date.parse(value)), 'Invalid timestamp.');

export const McpInstallHarnessSchema = z.enum([
  'claude',
  'codex',
  'cursor',
  'copilot',
  'opencode',
]);

export const McpHarnessInstallStateSchema = z.discriminatedUnion('status', [
  z.strictObject({
    status: z.literal('installed'),
    updatedAt: McpHarnessInstallTimestampSchema,
  }),
  z.strictObject({
    status: z.literal('failed'),
    reason: z.string().min(1).max(MCP_HARNESS_INSTALL_REASON_MAX_LENGTH),
    updatedAt: McpHarnessInstallTimestampSchema,
  }),
]);

const McpHarnessInstallStatesSchema = boundedRecord(
  z.partialRecord(McpInstallHarnessSchema, McpHarnessInstallStateSchema),
  5,
);

export const McpServerHarnessInstallsSchema = z.strictObject({
  version: z.number().int().min(MCP_SERVER_HARNESS_INSTALLS_VERSION),
  configId: z.string().min(1).max(128),
  harnesses: McpHarnessInstallStatesSchema,
  createdAt: McpHarnessInstallTimestampSchema,
  updatedAt: McpHarnessInstallTimestampSchema,
});

export const CatalogMcpHarnessInstallRecordResultSchema = z.strictObject({
  record: McpServerHarnessInstallsSchema.nullable(),
});

export const CatalogMcpHarnessInstallListResultSchema = z.strictObject({
  records: z.record(z.string(), McpServerHarnessInstallsSchema),
});

const mcpHarnessAddShape = {
  serverId: McpHarnessInstallIdSchema,
  configId: McpHarnessInstallIdSchema,
  mode: z.enum(['add', 'catch-up']).optional(),
  startedAt: McpHarnessInstallTimestampSchema,
  targets: z.array(McpInstallHarnessSchema).max(5),
  pending: z.array(McpInstallHarnessSchema).max(5),
};

export const CatalogMcpHarnessInstallParamsSchema = z.strictObject({
  ...mcpHarnessAddShape,
  states: McpHarnessInstallStatesSchema,
});
export type CatalogMcpHarnessInstallParams = z.output<
  typeof CatalogMcpHarnessInstallParamsSchema
>;

export const CatalogMcpHarnessRetryParamsSchema = z.strictObject({
  serverId: McpHarnessInstallIdSchema,
  harness: McpInstallHarnessSchema,
  configId: McpHarnessInstallIdSchema,
  startedAt: McpHarnessInstallTimestampSchema,
  state: McpHarnessInstallStateSchema,
});
export type CatalogMcpHarnessRetryParams = z.output<
  typeof CatalogMcpHarnessRetryParamsSchema
>;

export const CatalogMcpHarnessResyncParamsSchema = z.strictObject({
  serverId: McpHarnessInstallIdSchema,
  configId: McpHarnessInstallIdSchema,
  startedAt: McpHarnessInstallTimestampSchema,
  states: McpHarnessInstallStatesSchema,
});
export type CatalogMcpHarnessResyncParams = z.output<
  typeof CatalogMcpHarnessResyncParamsSchema
>;

export const CatalogMcpHarnessForgetParamsSchema = z.strictObject({
  serverId: z.string().min(1).max(256),
});

export const CatalogMcpHarnessForgetResultSchema = z.strictObject({
  removed: z.boolean(),
});

export const MCP_HARNESS_STAGING_FACTS_VERSION = 1 as const;
export const McpHarnessStagingFactsSchema = z.strictObject({
  version: z.literal(MCP_HARNESS_STAGING_FACTS_VERSION),
  path: z
    .string()
    .max(32_768)
    .refine((value) => !value.includes('\0')),
  bundledBinDir: z
    .string()
    .max(4096)
    .refine((value) => !value.includes('\0')),
  cursor: z.strictObject({ http: z.boolean(), sse: z.boolean() }),
});
export type McpHarnessStagingFacts = z.output<
  typeof McpHarnessStagingFactsSchema
>;

export const MCP_HARNESS_STAGE_LEASE_TTL_MS = 30_000;

const McpHarnessStageLeaseSchema = z.string().regex(/^[0-9a-f]{64}$/);

export const CatalogMcpHarnessStageParamsSchema = z.strictObject({
  kind: z.enum(['install', 'retry']),
  ...mcpHarnessAddShape,
  mainStates: McpHarnessInstallStatesSchema,
  facts: McpHarnessStagingFactsSchema.optional(),
});
export type CatalogMcpHarnessStageParams = z.output<
  typeof CatalogMcpHarnessStageParamsSchema
>;

export const CatalogMcpHarnessStageResultSchema = z.strictObject({
  lease: McpHarnessStageLeaseSchema,
  states: McpHarnessInstallStatesSchema,
});
export type CatalogMcpHarnessStageResult = z.output<
  typeof CatalogMcpHarnessStageResultSchema
>;

export const CatalogMcpHarnessCommitParamsSchema = z.strictObject({
  lease: McpHarnessStageLeaseSchema,
});

export const PROVIDER_CONNECTOR_CATALOG_LIMIT = 4096;

export const ProviderConnectorCatalogEntrySchema = z.strictObject({
  name: z.string().max(1024),
  providerConnector: z
    .strictObject({
      providers: z.array(z.enum(['claude', 'codex'])).max(8),
      codexConnectorId: z.string().max(1024).optional(),
    })
    .optional(),
});
export type ProviderConnectorCatalogEntry = z.output<
  typeof ProviderConnectorCatalogEntrySchema
>;

export const CatalogProviderConnectorListParamsSchema = z.strictObject({
  catalog: z
    .array(ProviderConnectorCatalogEntrySchema)
    .max(PROVIDER_CONNECTOR_CATALOG_LIMIT),
  codexHomeHash: z
    .string()
    .regex(/^[0-9a-f]{64}$/)
    .optional(),
});

const ProviderConnectorEntrySchema = z.strictObject({
  name: z.string(),
  displayName: z.string(),
  connected: z.boolean(),
  status: z.string(),
  installUrl: z.string().optional(),
});

export const CodexProviderConnectorListResultSchema = z.strictObject({
  provider: z.literal('codex'),
  connectors: z.array(ProviderConnectorEntrySchema),
  unavailableReason: z
    .enum(['api-key-precedence', 'cli-failed', 'no-directory-cache'])
    .optional(),
  detail: z.string().optional(),
  snapshotAt: z.string().optional(),
});

export const CatalogProviderConnectorListResultSchema = z.strictObject({
  claudeAdvertised: z.boolean(),
  codex: CodexProviderConnectorListResultSchema,
});
export type CatalogProviderConnectorListResult = z.output<
  typeof CatalogProviderConnectorListResultSchema
>;

export const MCP_PROVIDER_CONNECTOR_HOME_MISMATCH_CODE =
  'core.catalog.providerConnector.codexHomeMismatch' as const;

export const MCP_HARNESS_INSTALL_ERROR_CODES = [
  'core.catalog.mcpServer.harnessInstallRemoved',
  'core.catalog.mcpServer.harnessInstallsNewer',
  'core.catalog.mcpServer.harnessInstallInvalid',
  'core.catalog.mcpServer.harnessStageLeaseRefused',
] as const;

const harnessInstallInstructionError = CanopyErrorPayloadSchema.extend({
  code: z.enum(MCP_HARNESS_INSTALL_ERROR_CODES).optional(),
  retry: z.strictObject({ kind: z.literal('never') }),
});

export const CORE_CATALOG_MCP_HARNESS_INSTALL_QUERY_DEFINITIONS =
  defineCanopyQueryRegistry('core', {
    'core.catalog.mcpServer.harnessInstall.list': defineCanopyQuery({
      plane: 'core',
      domain: 'catalog',
      version: 1,
      placement: 'core-only',
      idempotency: 'inherent',
      requiredGrants: [MCP_HARNESS_INSTALL_GRANT],
      params: z.strictObject({
        afterLease: McpHarnessStageLeaseSchema.optional(),
        _meta: CanopyQueryRequestMetadataSchema.optional(),
      }),
      result: CatalogMcpHarnessInstallListResultSchema,
      error: inherentOperationErrorSchema([
        'core.catalog.mcpServer.harnessInstallsNewer',
      ]),
    }),
    'core.catalog.providerConnector.list': defineCanopyQuery({
      plane: 'core',
      domain: 'catalog',
      version: 1,
      placement: 'core-only',
      idempotency: 'inherent',
      requiredGrants: [MCP_PROVIDER_CONNECTOR_READ_GRANT],
      params: CatalogProviderConnectorListParamsSchema.extend({
        _meta: CanopyQueryRequestMetadataSchema.optional(),
      }),
      result: CatalogProviderConnectorListResultSchema,
      error: inherentOperationErrorSchema([
        'core.catalog.mcpServer.harnessInstallInvalid',
        MCP_PROVIDER_CONNECTOR_HOME_MISMATCH_CODE,
      ]),
    }),
  });

const instructionMetadata = {
  _meta: CanopyRequestMetadataSchema.optional(),
};

export const CORE_CATALOG_MCP_HARNESS_INSTALL_INSTRUCTION_DEFINITIONS =
  defineCanopyInstructionRegistry('core', {
    'core.catalog.mcpServer.harnessInstall.install': defineCanopyInstruction({
      plane: 'core',
      domain: 'catalog',
      version: 1,
      placement: 'core-only',
      idempotency: 'none',
      requiredGrants: [MCP_HARNESS_INSTALL_GRANT],
      params: CatalogMcpHarnessInstallParamsSchema.extend(instructionMetadata),
      result: CatalogMcpHarnessInstallRecordResultSchema,
      error: harnessInstallInstructionError,
    }),
    'core.catalog.mcpServer.harnessInstall.retry': defineCanopyInstruction({
      plane: 'core',
      domain: 'catalog',
      version: 1,
      placement: 'core-only',
      idempotency: 'none',
      requiredGrants: [MCP_HARNESS_INSTALL_GRANT],
      params: CatalogMcpHarnessRetryParamsSchema.extend(instructionMetadata),
      result: CatalogMcpHarnessInstallRecordResultSchema,
      error: harnessInstallInstructionError,
    }),
    'core.catalog.mcpServer.harnessInstall.resync': defineCanopyInstruction({
      plane: 'core',
      domain: 'catalog',
      version: 1,
      placement: 'core-only',
      idempotency: 'none',
      requiredGrants: [MCP_HARNESS_INSTALL_GRANT],
      params: CatalogMcpHarnessResyncParamsSchema.extend(instructionMetadata),
      result: CatalogMcpHarnessInstallRecordResultSchema,
      error: harnessInstallInstructionError,
    }),
    'core.catalog.mcpServer.harnessInstall.stage': defineCanopyInstruction({
      plane: 'core',
      domain: 'catalog',
      version: 1,
      placement: 'core-only',
      idempotency: 'none',
      requiredGrants: [MCP_HARNESS_INSTALL_GRANT],
      params: CatalogMcpHarnessStageParamsSchema.extend(instructionMetadata),
      result: CatalogMcpHarnessStageResultSchema,
      error: harnessInstallInstructionError,
    }),
    'core.catalog.mcpServer.harnessInstall.commit': defineCanopyInstruction({
      plane: 'core',
      domain: 'catalog',
      version: 1,
      placement: 'core-only',
      idempotency: 'none',
      requiredGrants: [MCP_HARNESS_INSTALL_GRANT],
      params: CatalogMcpHarnessCommitParamsSchema.extend(instructionMetadata),
      result: CatalogMcpHarnessInstallRecordResultSchema,
      error: harnessInstallInstructionError,
    }),
    'core.catalog.mcpServer.harnessInstall.forget': defineCanopyInstruction({
      plane: 'core',
      domain: 'catalog',
      version: 1,
      placement: 'core-only',
      idempotency: 'none',
      requiredGrants: [MCP_HARNESS_INSTALL_GRANT],
      params: CatalogMcpHarnessForgetParamsSchema.extend(instructionMetadata),
      result: CatalogMcpHarnessForgetResultSchema,
      error: harnessInstallInstructionError,
    }),
  });

export const CORE_CATALOG_MCP_HARNESS_INSTALL_OPERATIONS: readonly string[] = [
  ...Object.keys(CORE_CATALOG_MCP_HARNESS_INSTALL_QUERY_DEFINITIONS),
  ...Object.keys(CORE_CATALOG_MCP_HARNESS_INSTALL_INSTRUCTION_DEFINITIONS),
];
