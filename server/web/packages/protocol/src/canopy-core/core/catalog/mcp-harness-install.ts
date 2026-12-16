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

// ---------------------------------------------------------------------------
// One Add for every harness on the core (CAN-3166 S14, CAN-9911).
//
// The core owns `mcp-servers/harness-installs.json`: it is the only writer of
// the install records, it keeps the removal marks an Add, Try again or sync
// checks before it writes, and it reads the record file for every caller.
//
// The caller (Electron main) keeps everything that needs its own process:
// the local-window check and the save receipt of a keyed Add, the harness
// setup checks (sign-in and connection probes), the curated compatibility
// lookup, and staging a server through each harness's session adapter. It
// sends the core only the outcome of each stage: a status, a reason the row
// can show, and a time. No URL, header, token, environment or other secret
// crosses this boundary.
//
// The provider connector read is split the same way: the core filters the
// served catalog and reads Codex's on-disk app directory, and the caller runs
// `claude mcp list` with its own environment, which carries values only
// Electron main can inject.
// ---------------------------------------------------------------------------

/** Only Electron main's own session holds this; windows and other peers never do. */
export const MCP_HARNESS_INSTALL_GRANT =
  'core.catalog.mcpServer.harnessInstall' as const;

/** Non-window same-user peers hold this (macOS, Linux and Windows); windows never do. */
export const MCP_PROVIDER_CONNECTOR_READ_GRANT =
  'core.catalog.providerConnector.read' as const;

/** A server or configuration id as the MCP index spells it. */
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

/** One harness's state, in the key order the record file has always used. */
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

/**
 * Harness states keyed by harness. A partial record, so the keys keep the
 * order the record was written in rather than a schema order.
 */
const McpHarnessInstallStatesSchema = boundedRecord(
  z.partialRecord(McpInstallHarnessSchema, McpHarnessInstallStateSchema),
  5,
);

/** The record one Add writes for one server, as the record file holds it. */
export const McpServerHarnessInstallsSchema = z.strictObject({
  // Records carry {@link MCP_SERVER_HARNESS_INSTALLS_VERSION}; the reader drops others.
  version: z.number().int().min(MCP_SERVER_HARNESS_INSTALLS_VERSION),
  configId: z.string().min(1).max(128),
  harnesses: McpHarnessInstallStatesSchema,
  createdAt: McpHarnessInstallTimestampSchema,
  updatedAt: McpHarnessInstallTimestampSchema,
});

export const CatalogMcpHarnessInstallRecordResultSchema = z.strictObject({
  record: McpServerHarnessInstallsSchema.nullable(),
});
export type CatalogMcpHarnessInstallRecordResult = z.output<
  typeof CatalogMcpHarnessInstallRecordResultSchema
>;

export const CatalogMcpHarnessInstallListResultSchema = z.strictObject({
  records: z.record(z.string(), McpServerHarnessInstallsSchema),
});
export type CatalogMcpHarnessInstallListResult = z.output<
  typeof CatalogMcpHarnessInstallListResultSchema
>;

/** The fields an Add's commit and its core stage (CAN-9911 T14) share. */
const mcpHarnessAddShape = {
  serverId: McpHarnessInstallIdSchema,
  configId: McpHarnessInstallIdSchema,
  mode: z.enum(['add', 'catch-up']).optional(),
  /** When the caller started this Add; a removal at or after it wins. */
  startedAt: McpHarnessInstallTimestampSchema,
  targets: z.array(McpInstallHarnessSchema).max(5),
  pending: z.array(McpInstallHarnessSchema).max(5),
};

/**
 * Commits one Add. `targets` are the set-up harnesses that can load the
 * server, each staged by the caller into `states`; `pending` are the ones
 * whose setup check did not answer. The core drops harnesses a catch-up's
 * record already lists, and writes nothing when none is left.
 */
export const CatalogMcpHarnessInstallParamsSchema = z.strictObject({
  ...mcpHarnessAddShape,
  states: McpHarnessInstallStatesSchema,
});
export type CatalogMcpHarnessInstallParams = z.output<
  typeof CatalogMcpHarnessInstallParamsSchema
>;

/** Commits one Try again: the retried harness's new state. */
export const CatalogMcpHarnessRetryParamsSchema = z.strictObject({
  serverId: McpHarnessInstallIdSchema,
  harness: McpInstallHarnessSchema,
  /** The configuration the caller staged, from the record it read. */
  configId: McpHarnessInstallIdSchema,
  startedAt: McpHarnessInstallTimestampSchema,
  state: McpHarnessInstallStateSchema,
});
export type CatalogMcpHarnessRetryParams = z.output<
  typeof CatalogMcpHarnessRetryParamsSchema
>;

/** Commits a sync after a save: a fresh state for each recorded harness. */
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
export type CatalogMcpHarnessForgetParams = z.output<
  typeof CatalogMcpHarnessForgetParamsSchema
>;

export const CatalogMcpHarnessForgetResultSchema = z.strictObject({
  /** Whether the record is off the disk; until it is, reads leave it out. */
  removed: z.boolean(),
});
export type CatalogMcpHarnessForgetResult = z.output<
  typeof CatalogMcpHarnessForgetResultSchema
>;

/**
 * Host facts main hands the core so the Cursor and OpenCode stagers run there
 * (CAN-9911 T14). Non-secret only: the login-shell executable search path, the
 * bundled binary directory and the transports the last Cursor session
 * advertised. Never a credential, token, environment value or closure.
 */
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

/** How long a stage lease stays committable, in milliseconds. */
export const MCP_HARNESS_STAGE_LEASE_TTL_MS = 30_000;

const McpHarnessStageLeaseSchema = z.string().regex(/^[0-9a-f]{64}$/);

/**
 * Stages one Add (`install`) or one Try again (`retry`) on the core. The core
 * reads the server file itself, stages each core harness through its session
 * adapter and returns the states with a single-use lease tied to the file it
 * read. Nothing is written until `commit` consumes the lease. `mainStates`
 * carries the harnesses main stages itself (Copilot).
 */
export const CatalogMcpHarnessStageParamsSchema = z.strictObject({
  /** `retry` stages exactly one core harness of an earlier install. */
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

/** Commits what one stage staged; the lease is spent whatever the answer. */
export const CatalogMcpHarnessCommitParamsSchema = z.strictObject({
  lease: McpHarnessStageLeaseSchema,
});
export type CatalogMcpHarnessCommitParams = z.output<
  typeof CatalogMcpHarnessCommitParamsSchema
>;

/** Most catalog entries one provider connector read filters. */
export const PROVIDER_CONNECTOR_CATALOG_LIMIT = 4096;

/** One served catalog entry, reduced to what the connector filter reads. */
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
  /**
   * Optional SHA-256 hex digest of the caller's canonical Codex home path
   * (CAN-9911). Never carries a host path; when present, the core verifies its
   * own resolved Codex home matches and declines with `failed_precondition`
   * (`core.catalog.providerConnector.codexHomeMismatch`) if it differs.
   */
  codexHomeHash: z
    .string()
    .regex(/^[0-9a-f]{64}$/)
    .optional(),
});
export type CatalogProviderConnectorListParams = z.output<
  typeof CatalogProviderConnectorListParamsSchema
>;

/** A connector as the provider reports it, in the desktop reply's key order. */
const ProviderConnectorEntrySchema = z.strictObject({
  name: z.string(),
  displayName: z.string(),
  connected: z.boolean(),
  status: z.string(),
  installUrl: z.string().optional(),
});

/** Codex's list, in the desktop reply's key order. */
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
  /** Whether the catalog advertises any Claude connector, so the caller reads Claude. */
  claudeAdvertised: z.boolean(),
  codex: CodexProviderConnectorListResultSchema,
});
export type CatalogProviderConnectorListResult = z.output<
  typeof CatalogProviderConnectorListResultSchema
>;

/** Operation code returned when the daemon's Codex home differs from the caller's. */
export const MCP_PROVIDER_CONNECTOR_HOME_MISMATCH_CODE =
  'core.catalog.providerConnector.codexHomeMismatch' as const;

/** Operation codes the harness install instructions refuse with. */
export const MCP_HARNESS_INSTALL_ERROR_CODES = [
  'core.catalog.mcpServer.harnessInstallRemoved',
  'core.catalog.mcpServer.harnessInstallsNewer',
  'core.catalog.mcpServer.harnessInstallInvalid',
  // CAN-9911 T14: a stage lease that is unknown, spent or expired, or whose
  // server file changed since the stage.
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
        /** Read after this single-use lease can no longer publish. */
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
    // Each commit merges into the latest record under the core's one writer
    // queue; a lost reply is never replayed, the caller reads the record.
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
    // CAN-9911 T14: staging on the core, in two steps so main re-checks the
    // account between them. Neither is replayed.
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

/** Every operation this slice adds, for routing and lease binding. */
export const CORE_CATALOG_MCP_HARNESS_INSTALL_OPERATIONS: readonly string[] = [
  ...Object.keys(CORE_CATALOG_MCP_HARNESS_INSTALL_QUERY_DEFINITIONS),
  ...Object.keys(CORE_CATALOG_MCP_HARNESS_INSTALL_INSTRUCTION_DEFINITIONS),
];
