import { z } from 'zod';
import { SelectionRefOwnerSchema } from '../../../plugins/selection-ref-owner';
import { boundedRecord } from '../../bounded-record';
import { CanopyQueryRequestMetadataSchema } from '../../common';
import { CanopyJsonValueSchema } from '../../errors';

/** Device MCP server and config identifier pattern (mirrors SAFE_ID_RE). */
export const SAFE_MCP_SERVER_ID_PATTERN = /^[a-f0-9-]+$/;

const SafeMcpServerIdSchema = z
  .string()
  .min(1)
  .max(256)
  .regex(SAFE_MCP_SERVER_ID_PATTERN);

const ShortTextSchema = z.string().max(512);
const MediumTextSchema = z.string().max(4096);
const LongTextSchema = z.string().max(16_384);
const SecretTextSchema = z.string().max(65_536);

export const McpServerTypeSchema = z.enum(['command', 'http']);
export const McpServerScopeSchema = z.enum(['device', 'account']);
export const McpHttpAuthHandlerSchema = z.enum([
  'canopy',
  'provider',
  'account',
]);
export const McpServerAuthStatusSchema = z.enum([
  'unsupported',
  'not_configured',
  'not_connected',
  'connected',
  'expired',
  'error',
]);
export const McpServerConnectionStatusSchema = z.enum([
  'connected',
  'auth_required',
  'unreachable',
  'unknown',
]);

/** Opaque reference to a secret stored by the host (CAN-4411). */
export const McpServerStoredSecretValueSchema = z.strictObject({
  kind: z.literal('stored-secret'),
  ref: z.string().min(1).max(256),
});

export const McpServerSecretValueInputSchema = z.union([
  SecretTextSchema,
  McpServerStoredSecretValueSchema,
]);

const BoundedSecretRecordSchema = boundedRecord(
  z.record(z.string().min(1).max(512), McpServerSecretValueInputSchema),
  256,
);

export const McpServerOAuthConfigViewSchema = z.strictObject({
  clientId: MediumTextSchema.optional(),
  clientSecret: McpServerSecretValueInputSchema.optional(),
  callbackPort: z.number().int().min(1).max(65_535).optional(),
  vendorRegisteredRedirect: z.boolean().optional(),
  authorizationUrl: MediumTextSchema.optional(),
  tokenUrl: MediumTextSchema.optional(),
  scopes: z.array(ShortTextSchema).max(64).optional(),
  audience: MediumTextSchema.optional(),
  usePkce: z.boolean().optional(),
});

export const McpServerCuratedMetadataSchema = z.strictObject({
  key: z.string().min(1).max(256),
  logoUrl: MediumTextSchema.optional(),
  docsUrl: MediumTextSchema.optional(),
  supportUrl: MediumTextSchema.optional(),
  privacyPolicyUrl: MediumTextSchema.optional(),
  authorName: ShortTextSchema.optional(),
  authorUrl: MediumTextSchema.optional(),
  requiresProviderAuth: z.boolean().optional(),
});

export const McpServerDefinitionViewSchema = z.strictObject({
  id: z.string().max(256),
  name: ShortTextSchema,
  description: LongTextSchema,
  type: McpServerTypeSchema,
  command: ShortTextSchema.optional(),
  args: z.array(MediumTextSchema).max(256).optional(),
  url: MediumTextSchema.optional(),
  headers: BoundedSecretRecordSchema.optional(),
  oauth: McpServerOAuthConfigViewSchema.optional(),
  curated: McpServerCuratedMetadataSchema.optional(),
  httpAuthHandler: McpHttpAuthHandlerSchema.optional(),
  createdAt: ShortTextSchema,
  updatedAt: ShortTextSchema,
});

export const McpServerConfigViewSchema = z.strictObject({
  id: z.string().min(1).max(256),
  name: ShortTextSchema,
  description: LongTextSchema,
  enabled: z.boolean(),
  envVars: BoundedSecretRecordSchema,
  extraArgs: z.array(MediumTextSchema).max(256),
  extraHeaders: BoundedSecretRecordSchema,
  authToken: McpServerSecretValueInputSchema.optional(),
  createdAt: ShortTextSchema,
  updatedAt: ShortTextSchema,
});

export const McpServerDataViewSchema = z.strictObject({
  definition: McpServerDefinitionViewSchema,
  configs: z.array(McpServerConfigViewSchema).max(128),
});

export const McpServerFileViewSchema = z.strictObject({
  version: z.literal(1),
  server: McpServerDataViewSchema,
});
export type CatalogMcpServerFileView = z.output<typeof McpServerFileViewSchema>;

export const McpServerConfigSummarySchema = z.strictObject({
  id: z.string().min(1).max(256),
  name: ShortTextSchema,
  enabled: z.boolean(),
});

export const McpServerIndexEntrySchema = z
  .object({
    id: z.string().min(1).max(256),
    name: ShortTextSchema,
    description: LongTextSchema,
    type: McpServerTypeSchema,
    configs: z.array(McpServerConfigSummarySchema),
    logoUrl: MediumTextSchema.optional(),
    curatedKey: ShortTextSchema.optional(),
    urlHost: ShortTextSchema.optional(),
    urlScheme: z.string().max(64).optional(),
    scope: McpServerScopeSchema.optional(),
    authHandler: McpHttpAuthHandlerSchema.optional(),
    accountConnectionId: ShortTextSchema.optional(),
    createdAt: ShortTextSchema.optional(),
    updatedAt: ShortTextSchema,
  })
  .catchall(CanopyJsonValueSchema);
export type CatalogMcpServerIndexEntry = z.output<
  typeof McpServerIndexEntrySchema
>;

export const McpServerStatusConfigSchema = z
  .object({
    configId: z.string().min(1).max(256),
    authStatus: McpServerAuthStatusSchema,
    canRefresh: z.boolean().optional(),
    expiresAt: ShortTextSchema.optional(),
    authErrorRevision: ShortTextSchema.optional(),
    lastError: MediumTextSchema.optional(),
  })
  .catchall(CanopyJsonValueSchema);

export const McpServerStatusEntrySchema = z
  .object({
    serverId: z.string().min(1).max(256),
    transport: McpServerTypeSchema,
    connectionStatus: McpServerConnectionStatusSchema,
    reachability: z.enum(['reachable', 'unreachable', 'unknown']),
    handler: McpHttpAuthHandlerSchema.optional(),
    handlerSource: z.enum(['default', 'server', 'override']).optional(),
    configs: z.array(McpServerStatusConfigSchema),
    lastCheckedAt: ShortTextSchema.optional(),
  })
  .catchall(CanopyJsonValueSchema);
export type CatalogMcpServerStatusEntry = z.output<
  typeof McpServerStatusEntrySchema
>;

export const McpServerHealthCheckResultSchema = z
  .object({
    serverId: z.string().min(1).max(256),
    configId: z.string().min(1).max(256).optional(),
    status: z.enum(['healthy', 'unhealthy', 'needs_auth']),
    statusCode: z.number().int().optional(),
    message: MediumTextSchema,
    responseTime: z.number().optional(),
    checkedAt: ShortTextSchema,
  })
  .catchall(CanopyJsonValueSchema);
export type CatalogMcpServerHealthCheckResult = z.output<
  typeof McpServerHealthCheckResultSchema
>;

export const McpServerTestConnectionResultSchema = z
  .object({
    serverId: z.string().min(1).max(256),
    configId: z.string().min(1).max(256).optional(),
    success: z.boolean(),
    message: MediumTextSchema,
    error: LongTextSchema.optional(),
    endpointReachable: z.boolean().optional(),
    tools: z.array(z.string().max(1024)).optional(),
    responseTime: z.number().optional(),
  })
  .catchall(CanopyJsonValueSchema);
export type CatalogMcpServerTestConnectionResult = z.output<
  typeof McpServerTestConnectionResultSchema
>;

export const McpServerToolsCacheEntrySchema = z
  .object({
    tools: z.array(z.string().max(1024)),
    discoveredAt: ShortTextSchema,
    sourceFingerprint: ShortTextSchema.optional(),
  })
  .catchall(CanopyJsonValueSchema);
export type CatalogMcpServerToolsCacheEntry = z.output<
  typeof McpServerToolsCacheEntrySchema
>;

const McpHttpAuthTargetSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('standalone'),
    serverId: z.string().min(1).max(256),
    configId: z.string().min(1).max(256),
  }),
  z.strictObject({
    kind: z.literal('plugin'),
    marketplaceId: z.string().min(1).max(256),
    pluginName: z.string().min(1).max(256),
    serverName: z.string().min(1).max(256),
  }),
]);

export const McpServerDetectedSelectionsSchema = z.strictObject({
  collectionIds: z.array(z.string().min(1).max(256)).max(256),
  bundleIds: z.array(z.string().min(1).max(256)).max(256).optional(),
  pluginRefs: z
    .array(
      z.strictObject({
        marketplaceId: z.string().min(1).max(256),
        pluginName: z.string().min(1).max(256),
        owner: SelectionRefOwnerSchema.optional(),
      }),
    )
    .max(256),
  mcpServerRefs: z
    .array(
      z.strictObject({
        serverId: z.string().min(1).max(256),
        configId: z.string().min(1).max(256),
        owner: SelectionRefOwnerSchema.optional(),
      }),
    )
    .max(256)
    .optional(),
  mcpHttpAuthPreferences: z
    .array(
      z.strictObject({
        target: McpHttpAuthTargetSchema,
        handler: McpHttpAuthHandlerSchema,
      }),
    )
    .max(256)
    .optional(),
});
export type CatalogMcpServerDetectedSelections = z.output<
  typeof McpServerDetectedSelectionsSchema
>;

export const DetectedMcpServerInfoSchema = z
  .object({
    scope: McpServerScopeSchema.optional(),
    authHandler: McpHttpAuthHandlerSchema.optional(),
    accountConnectionId: ShortTextSchema.optional(),
    key: ShortTextSchema,
    source: z.enum(['standalone', 'collection', 'bundle', 'plugin']),
    serverName: ShortTextSchema,
    displayName: ShortTextSchema,
    description: LongTextSchema.optional(),
    type: McpServerTypeSchema,
    url: MediumTextSchema.optional(),
    serverId: ShortTextSchema.optional(),
    configId: ShortTextSchema.optional(),
    configName: ShortTextSchema.optional(),
    collectionId: ShortTextSchema.optional(),
    bundleId: ShortTextSchema.optional(),
    marketplaceId: ShortTextSchema.optional(),
    pluginName: ShortTextSchema.optional(),
    pluginServerName: ShortTextSchema.optional(),
    pluginProvider: z.enum(['claude', 'codex']).optional(),
    curatedKey: ShortTextSchema.optional(),
    enabled: z.boolean(),
    authStatus: McpServerAuthStatusSchema,
    canRefresh: z.boolean().optional(),
    expiresAt: ShortTextSchema.optional(),
    authStatusLabel: ShortTextSchema,
    canConnect: z.boolean(),
    connectLabel: ShortTextSchema.optional(),
    lastError: MediumTextSchema.optional(),
    authErrorRevision: ShortTextSchema.optional(),
    httpAuthHandler: McpHttpAuthHandlerSchema.optional(),
    httpAuthHandlerSource: z.enum(['default', 'server', 'override']).optional(),
    canToggleCanopyProxy: z.boolean().optional(),
    canopyProxyEnabled: z.boolean().optional(),
  })
  .catchall(CanopyJsonValueSchema);
export type CatalogDetectedMcpServerInfo = z.output<
  typeof DetectedMcpServerInfoSchema
>;

// ---------------------------------------------------------------------------
// Operation params & results
// ---------------------------------------------------------------------------

export const CatalogMcpServerStatusListParamsSchema = z.strictObject({
  _meta: CanopyQueryRequestMetadataSchema.optional(),
});
export const CatalogMcpServerStatusListResultSchema = z
  .object({
    statuses: z.array(McpServerStatusEntrySchema),
  })
  .catchall(CanopyJsonValueSchema);
export type CatalogMcpServerStatusListResult = z.output<
  typeof CatalogMcpServerStatusListResultSchema
>;

export const CatalogMcpServerIndexListParamsSchema = z.strictObject({
  _meta: CanopyQueryRequestMetadataSchema.optional(),
});
export const CatalogMcpServerIndexListResultSchema = z
  .object({
    version: z.literal(1),
    servers: z.array(McpServerIndexEntrySchema),
    backfilled: z.boolean(),
  })
  .catchall(CanopyJsonValueSchema);
export type CatalogMcpServerIndexListResult = z.output<
  typeof CatalogMcpServerIndexListResultSchema
>;

export const CatalogMcpServerGetParamsSchema = z.strictObject({
  serverId: SafeMcpServerIdSchema,
  _meta: CanopyQueryRequestMetadataSchema.optional(),
});
export const CatalogMcpServerGetResultSchema = McpServerFileViewSchema;

export const CatalogMcpServerSaveParamsSchema = z.strictObject({
  definition: McpServerDefinitionViewSchema,
  configs: z.array(McpServerConfigViewSchema).max(128),
  accountConnectionId: z.string().uuid().optional(),
  accountRouting: z.literal('clear').optional(),
  sender: z.enum(['local', 'controller']).optional(),
  _meta: CanopyQueryRequestMetadataSchema.optional(),
});
export type CatalogMcpServerSaveParams = z.output<
  typeof CatalogMcpServerSaveParamsSchema
>;
export const CatalogMcpServerSaveResultSchema = McpServerFileViewSchema;

export const CatalogMcpServerDeleteParamsSchema = z.strictObject({
  serverId: z.string().min(1).regex(SAFE_MCP_SERVER_ID_PATTERN),
  _meta: CanopyQueryRequestMetadataSchema.optional(),
});
export const CatalogMcpServerDeleteResultSchema = z.strictObject({});

export const CatalogMcpServerConfigSetEnabledParamsSchema = z.strictObject({
  serverId: SafeMcpServerIdSchema,
  // Portal's 512, the ids main's toggle took: legacy stored ids can exceed
  // the 256 that daemon saves, reads and removal still apply.
  configId: z.string().min(1).max(512),
  enabled: z.boolean(),
  _meta: CanopyQueryRequestMetadataSchema.optional(),
});
/** `changed`: false when the config already had that state (only the index row is republished). */
export const CatalogMcpServerConfigSetEnabledResultSchema = z.strictObject({
  changed: z.boolean(),
});
export type CatalogMcpServerConfigSetEnabledResult = z.output<
  typeof CatalogMcpServerConfigSetEnabledResultSchema
>;

export const CatalogMcpServerHealthCheckParamsSchema = z.strictObject({
  serverId: SafeMcpServerIdSchema,
  configId: SafeMcpServerIdSchema.optional(),
  _meta: CanopyQueryRequestMetadataSchema.optional(),
});
export const CatalogMcpServerHealthCheckResultSchema =
  McpServerHealthCheckResultSchema;

export const CatalogMcpServerConnectionTestParamsSchema = z.strictObject({
  serverId: SafeMcpServerIdSchema,
  configId: SafeMcpServerIdSchema.optional(),
  _meta: CanopyQueryRequestMetadataSchema.optional(),
});
export const CatalogMcpServerConnectionTestResultSchema =
  McpServerTestConnectionResultSchema;

export const CatalogMcpServerToolsGetParamsSchema = z.strictObject({
  serverId: SafeMcpServerIdSchema,
  configId: SafeMcpServerIdSchema.optional(),
  oauthRevision: z.string().min(1).max(256).optional(),
  _meta: CanopyQueryRequestMetadataSchema.optional(),
});
export const CatalogMcpServerToolsGetResultSchema = z
  .object({
    entry: McpServerToolsCacheEntrySchema.nullable(),
  })
  .catchall(CanopyJsonValueSchema);
export type CatalogMcpServerToolsGetResult = z.output<
  typeof CatalogMcpServerToolsGetResultSchema
>;

export const CatalogMcpServerDetectedListParamsSchema = z.strictObject({
  selections: McpServerDetectedSelectionsSchema,
  _meta: CanopyQueryRequestMetadataSchema.optional(),
});
export const CatalogMcpServerDetectedListResultSchema = z
  .object({
    servers: z.array(DetectedMcpServerInfoSchema),
    warnings: z.array(MediumTextSchema),
  })
  .catchall(CanopyJsonValueSchema);
export type CatalogMcpServerDetectedListResult = z.output<
  typeof CatalogMcpServerDetectedListResultSchema
>;
