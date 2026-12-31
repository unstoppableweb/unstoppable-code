import { z } from 'zod';
import { McpRemovalSourceIdentitySchema } from '../../../mcp-removal';
import { SelectionRefOwnerSchema } from '../../../plugins/selection-ref-owner';
import { boundedRecord } from '../../bounded-record';
import { CanopyQueryRequestMetadataSchema } from '../../common';
import { CanopyJsonValueSchema } from '../../errors';
import { CoreWorkspaceContextSelectionSchema } from '../workspace/context';
import { CoreWorkspaceRecordsWorkspaceIdSchema } from '../workspaceRecords/registry';
import { McpAccountReauthReportSchema } from './mcp-account-reauth';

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
export const McpServerStatusAuthStatusSchema = z.enum([
  ...McpServerAuthStatusSchema.options,
  'unknown',
]);
export const McpServerConnectionStatusSchema = z.enum([
  'connected',
  'auth_required',
  'unreachable',
  'unknown',
]);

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

export const MCP_SERVER_STORED_VALUE_MAX = 512 * 1024 * 1024;

const StoredTextSchema = z.string().max(MCP_SERVER_STORED_VALUE_MAX);
const StoredSecretValueSchema = z.union([
  StoredTextSchema,
  McpServerStoredSecretValueSchema,
]);
const StoredSecretRecordSchema = z.record(
  StoredTextSchema,
  StoredSecretValueSchema,
);

const StoredOAuthConfigViewSchema = McpServerOAuthConfigViewSchema.extend({
  clientId: StoredTextSchema.optional(),
  clientSecret: StoredSecretValueSchema.optional(),
  authorizationUrl: StoredTextSchema.optional(),
  tokenUrl: StoredTextSchema.optional(),
  scopes: z.array(StoredTextSchema).optional(),
  audience: StoredTextSchema.optional(),
});

const StoredCuratedMetadataSchema = McpServerCuratedMetadataSchema.extend({
  key: z.string().min(1).max(MCP_SERVER_STORED_VALUE_MAX),
  logoUrl: StoredTextSchema.optional(),
  docsUrl: StoredTextSchema.optional(),
  supportUrl: StoredTextSchema.optional(),
  privacyPolicyUrl: StoredTextSchema.optional(),
  authorName: StoredTextSchema.optional(),
  authorUrl: StoredTextSchema.optional(),
});

const StoredDefinitionViewSchema = McpServerDefinitionViewSchema.extend({
  command: StoredTextSchema.optional(),
  args: z.array(StoredTextSchema).optional(),
  url: StoredTextSchema.optional(),
  headers: StoredSecretRecordSchema.optional(),
  oauth: StoredOAuthConfigViewSchema.optional(),
  curated: StoredCuratedMetadataSchema.optional(),
  createdAt: StoredTextSchema,
  updatedAt: StoredTextSchema,
});

const StoredConfigViewSchema = McpServerConfigViewSchema.extend({
  id: StoredTextSchema,
  envVars: StoredSecretRecordSchema,
  extraArgs: z.array(StoredTextSchema),
  extraHeaders: StoredSecretRecordSchema,
  authToken: StoredSecretValueSchema.optional(),
  createdAt: StoredTextSchema,
  updatedAt: StoredTextSchema,
});

export const McpServerStoredFileViewSchema = z.strictObject({
  version: z.literal(1),
  server: z.strictObject({
    definition: StoredDefinitionViewSchema,
    configs: z.array(StoredConfigViewSchema),
  }),
});

export const McpServerConfigSummarySchema = z.strictObject({
  id: StoredTextSchema,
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
    logoUrl: StoredTextSchema.optional(),
    curatedKey: StoredTextSchema.optional(),
    urlHost: StoredTextSchema.optional(),
    urlScheme: StoredTextSchema.optional(),
    scope: McpServerScopeSchema.optional(),
    authHandler: McpHttpAuthHandlerSchema.optional(),
    accountConnectionId: StoredTextSchema.optional(),
    createdAt: StoredTextSchema.optional(),
    updatedAt: StoredTextSchema,
  })
  .catchall(CanopyJsonValueSchema);
export type CatalogMcpServerIndexEntry = z.output<
  typeof McpServerIndexEntrySchema
>;

const McpServerIndexEntryRevision1Schema = z
  .object({
    id: z.string().min(1).max(256),
    name: ShortTextSchema,
    description: LongTextSchema,
    type: McpServerTypeSchema,
    configs: z.array(
      z.strictObject({
        id: z.string().min(1).max(256),
        name: ShortTextSchema,
        enabled: z.boolean(),
      }),
    ),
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

export const McpServerStatusListConfigSchema =
  McpServerStatusConfigSchema.extend({
    authStatus: McpServerStatusAuthStatusSchema,
  });
export const McpServerStatusListEntrySchema = McpServerStatusEntrySchema.extend(
  {
    configs: z.array(McpServerStatusListConfigSchema),
  },
);
export type CatalogMcpServerStatusListEntry = z.output<
  typeof McpServerStatusListEntrySchema
>;

export function mcpServerStatusAuthStatusV1(
  status: z.output<typeof McpServerStatusAuthStatusSchema>,
): z.output<typeof McpServerAuthStatusSchema> {
  return status === 'unknown' ? 'not_configured' : status;
}

export function mcpServerStatusEntryV1(
  entry: CatalogMcpServerStatusListEntry,
): CatalogMcpServerStatusEntry {
  return {
    ...entry,
    configs: entry.configs.map((config) => ({
      ...config,
      authStatus: mcpServerStatusAuthStatusV1(config.authStatus),
    })),
  };
}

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

export const CORE_CATALOG_MCP_SERVER_STATUS_ACCOUNT_REVISION = 2;

export const CatalogMcpServerStatusListParamsSchema = z.strictObject({
  revision: z
    .literal(CORE_CATALOG_MCP_SERVER_STATUS_ACCOUNT_REVISION)
    .optional(),
  freshAccounts: z.boolean().optional(),
  reauth: McpAccountReauthReportSchema.optional(),
  _meta: CanopyQueryRequestMetadataSchema.optional(),
});
export const CatalogMcpServerStatusListResultSchema = z
  .object({
    statuses: z.array(McpServerStatusListEntrySchema),
    accountChanged: z.literal(true).optional(),
  })
  .catchall(CanopyJsonValueSchema);
export type CatalogMcpServerStatusListResult = z.output<
  typeof CatalogMcpServerStatusListResultSchema
>;

export const CatalogMcpServerHealthReportParamsSchema = z.strictObject({
  serverId: SafeMcpServerIdSchema,
  configId: SafeMcpServerIdSchema,
  status: z.enum(['healthy', 'unhealthy', 'needs_auth']),
  startedAt: z.iso.datetime(),
  _meta: CanopyQueryRequestMetadataSchema.optional(),
});
export type CatalogMcpServerHealthReport = Omit<
  z.output<typeof CatalogMcpServerHealthReportParamsSchema>,
  '_meta'
>;
export const CatalogMcpServerHealthReportResultSchema = z.strictObject({
  recorded: z.boolean(),
});

export const CORE_CATALOG_MCP_SERVER_STORED_VALUES_REVISION = 2;

export const CatalogMcpServerIndexListParamsSchema = z.strictObject({
  revision: z
    .literal(CORE_CATALOG_MCP_SERVER_STORED_VALUES_REVISION)
    .optional(),
  _meta: CanopyQueryRequestMetadataSchema.optional(),
});
const ConfigurationRevisionSchema = z.string().regex(/^[a-f0-9]{64}$/);
export const CatalogMcpServerConnectionVerifyParamsSchema = z.strictObject({
  serverId: SafeMcpServerIdSchema,
  configId: z.string().min(1).max(512).regex(SAFE_MCP_SERVER_ID_PATTERN),
  configurationRevision: ConfigurationRevisionSchema.optional(),
  _meta: CanopyQueryRequestMetadataSchema.optional(),
});
export const CatalogMcpServerConnectionVerifyResultSchema =
  z.discriminatedUnion('status', [
    z.strictObject({
      status: z.literal('ready'),
      configurationRevision: ConfigurationRevisionSchema,
      tools: z.array(z.string().min(1).max(1024)).max(10_000),
      usedAuthorization: z.boolean(),
      expiresAtMs: z.number().int().nonnegative().optional(),
      checkedAt: ShortTextSchema.optional(),
    }),
    z.strictObject({
      status: z.literal('needs_auth'),
      configurationRevision: ConfigurationRevisionSchema,
      rejectedOAuthTokenRevision: z
        .string()
        .regex(/^(missing|[A-Za-z0-9_-]{1,128})$/)
        .optional(),
      checkedAt: ShortTextSchema.optional(),
    }),
    z.strictObject({ status: z.literal('failed') }),
  ]);
export type CatalogMcpServerConnectionVerifyResult = z.output<
  typeof CatalogMcpServerConnectionVerifyResultSchema
>;

export const McpServerIndexStateSchema = z.enum([
  'valid',
  'absent',
  'presentation',
  'unusable',
]);
export type CatalogMcpServerIndexState = z.output<
  typeof McpServerIndexStateSchema
>;

export const McpServerIndexRoutingRowSchema = z
  .object({
    id: z.string().min(1).max(256),
    scope: McpServerScopeSchema.optional(),
    authHandler: McpHttpAuthHandlerSchema.optional(),
    accountConnectionId: StoredTextSchema.optional(),
  })
  .catchall(CanopyJsonValueSchema);
export type CatalogMcpServerIndexRoutingRow = z.output<
  typeof McpServerIndexRoutingRowSchema
>;

export const CatalogMcpServerIndexListResultSchema = z
  .object({
    version: z.literal(1),
    servers: z.array(McpServerIndexEntrySchema),
    backfilled: z.boolean(),
    state: McpServerIndexStateSchema.optional(),
    routing: z.array(McpServerIndexRoutingRowSchema).optional(),
  })
  .catchall(CanopyJsonValueSchema);
export type CatalogMcpServerIndexListResult = z.output<
  typeof CatalogMcpServerIndexListResultSchema
>;

export const CatalogMcpServerIndexListRevision1ResultSchema = z
  .object({
    version: z.literal(1),
    servers: z.array(McpServerIndexEntryRevision1Schema),
    backfilled: z.boolean(),
  })
  .catchall(CanopyJsonValueSchema);

export const CatalogMcpServerGetParamsSchema = z.strictObject({
  serverId: SafeMcpServerIdSchema,
  revision: z
    .literal(CORE_CATALOG_MCP_SERVER_STORED_VALUES_REVISION)
    .optional(),
  _meta: CanopyQueryRequestMetadataSchema.optional(),
});
export const CatalogMcpServerGetResultSchema = McpServerStoredFileViewSchema;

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

export const CORE_CATALOG_MCP_SERVER_DELETE_REVISION = 2;

export const CORE_CATALOG_MCP_SERVER_DELETE_OWNER_FENCE_REVISION = 3;

export const CatalogMcpServerLeafIdentitySchema =
  McpRemovalSourceIdentitySchema;
export type CatalogMcpServerLeafIdentity = z.output<
  typeof CatalogMcpServerLeafIdentitySchema
>;

export const CatalogMcpServerDeletePreconditionSchema = z.union([
  z.strictObject({ source: CatalogMcpServerLeafIdentitySchema }),
  z.strictObject({ absentOnly: z.literal(true) }),
]);
export type CatalogMcpServerDeletePrecondition = z.output<
  typeof CatalogMcpServerDeletePreconditionSchema
>;

const deleteScopeFenceFields = {
  accountId: z.string().min(1).max(512).nullable(),
  instanceId: z.string().min(1).max(512),
  accountEpoch: z.number().int().nonnegative(),
  revision: z.number().int().nonnegative(),
  context: CoreWorkspaceContextSelectionSchema.nullable(),
};
export const CatalogMcpServerDeleteScopeFenceSchema = z.strictObject(
  deleteScopeFenceFields,
);

export const CatalogMcpServerDeleteProjectOwnerSchema = z.strictObject({
  projectId: CoreWorkspaceRecordsWorkspaceIdSchema,
  owner: CoreWorkspaceContextSelectionSchema,
});
export type CatalogMcpServerDeleteProjectOwner = z.output<
  typeof CatalogMcpServerDeleteProjectOwnerSchema
>;

export const CatalogMcpServerDeleteOwnerScopeFenceSchema = z.strictObject({
  ...deleteScopeFenceFields,
  project: CatalogMcpServerDeleteProjectOwnerSchema.optional(),
});
export type CatalogMcpServerDeleteScopeFence = z.output<
  typeof CatalogMcpServerDeleteOwnerScopeFenceSchema
>;

const deleteServerId = z.string().min(1).regex(SAFE_MCP_SERVER_ID_PATTERN);
export const CatalogMcpServerDeleteParamsSchema = z.union([
  z.strictObject({
    serverId: deleteServerId,
    _meta: CanopyQueryRequestMetadataSchema.optional(),
  }),
  z.strictObject({
    serverId: deleteServerId,
    revision: z.literal(CORE_CATALOG_MCP_SERVER_DELETE_REVISION),
    precondition: CatalogMcpServerDeletePreconditionSchema.optional(),
    scopeFence: CatalogMcpServerDeleteScopeFenceSchema.optional(),
    _meta: CanopyQueryRequestMetadataSchema.optional(),
  }),
  z.strictObject({
    serverId: deleteServerId,
    revision: z.literal(CORE_CATALOG_MCP_SERVER_DELETE_OWNER_FENCE_REVISION),
    precondition: CatalogMcpServerDeletePreconditionSchema.optional(),
    scopeFence: CatalogMcpServerDeleteOwnerScopeFenceSchema.optional(),
    _meta: CanopyQueryRequestMetadataSchema.optional(),
  }),
]);
export type CatalogMcpServerDeleteParams = z.output<
  typeof CatalogMcpServerDeleteParamsSchema
>;
export const CatalogMcpServerDeleteResultSchema = z.strictObject({});

export const CatalogMcpServerDeletePlanParamsSchema = z.strictObject({
  serverId: SafeMcpServerIdSchema,
  _meta: CanopyQueryRequestMetadataSchema.optional(),
});
export const CatalogMcpServerDeletePlanResultSchema = z.strictObject({
  source: CatalogMcpServerLeafIdentitySchema.nullable(),
});
export type CatalogMcpServerDeletePlanResult = z.output<
  typeof CatalogMcpServerDeletePlanResultSchema
>;

export const CatalogMcpServerConfigSetEnabledParamsSchema = z.strictObject({
  serverId: SafeMcpServerIdSchema,
  configId: z.string().min(1).max(512),
  enabled: z.boolean(),
  _meta: CanopyQueryRequestMetadataSchema.optional(),
});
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

export const CatalogMcpServerAccountToolsDiscoverParamsSchema = z.strictObject({
  connectionId: z
    .string()
    .min(1)
    .max(512)
    .regex(/^[A-Za-z0-9_-]+$/),
  _meta: CanopyQueryRequestMetadataSchema.optional(),
});
export const CatalogMcpServerAccountToolsDiscoverResultSchema = z.strictObject({
  tools: z.array(z.string().max(1024)).max(10_000),
  discoveredAt: ShortTextSchema,
});
export type CatalogMcpServerAccountToolsDiscoverResult = z.output<
  typeof CatalogMcpServerAccountToolsDiscoverResultSchema
>;

export const CatalogMcpServerTransportDigestGetParamsSchema = z.strictObject({
  serverId: SafeMcpServerIdSchema,
  configId: z.string().min(1).max(256),
  collation: z
    .string()
    .min(1)
    .max(64)
    .regex(/^[A-Za-z0-9-]+$/),
  _meta: CanopyQueryRequestMetadataSchema.optional(),
});
export const CatalogMcpServerTransportDigestGetResultSchema = z.strictObject({
  digest: z.string().regex(/^[a-f0-9]{64}$/),
  revision: z.string().regex(/^[a-f0-9]{64}$/),
});
export type CatalogMcpServerTransportDigestGetResult = z.output<
  typeof CatalogMcpServerTransportDigestGetResultSchema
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

const selectionServerId = z
  .string()
  .max(256)
  .regex(/^(?:custom:|account:)?[a-z0-9][a-z0-9-]*$/);
const selectionConfigId = z
  .string()
  .max(128)
  .regex(/^[a-z0-9][a-z0-9-]*$/);
export const CatalogMcpServerRefsRewriteParamsSchema = z.strictObject({
  scope: z.strictObject({
    workspaceId: z.string().min(1).max(255),
    worktreeId: z.string().min(1).max(255),
  }),
  from: z
    .array(
      z.strictObject({
        serverId: selectionServerId,
        configId: selectionConfigId.optional(),
      }),
    )
    .min(1)
    .max(8),
  to: z.strictObject({
    serverId: selectionServerId,
    configId: selectionConfigId,
  }),
  _meta: CanopyQueryRequestMetadataSchema.optional(),
});
export type CatalogMcpServerRefsRewriteParams = z.output<
  typeof CatalogMcpServerRefsRewriteParamsSchema
>;
export const CatalogMcpServerRefsRewriteResultSchema = z.strictObject({
  chats: z.number().int().nonnegative(),
});
