import { z } from 'zod';
import { McpRemovalSourceIdentitySchema } from '../../../mcp-removal';
import { SelectionRefOwnerSchema } from '../../../plugins/selection-ref-owner';
import { boundedRecord } from '../../bounded-record';
import { CanopyQueryRequestMetadataSchema } from '../../common';
import { CanopyJsonValueSchema } from '../../errors';
import { CoreWorkspaceContextSelectionSchema } from '../workspace/context';
import { CoreWorkspaceRecordsWorkspaceIdSchema } from '../workspaceRecords/registry';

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

/**
 * The `get` and `index.list` replies carry every value a saved server holds
 * (CAN-10371). Neither main's former writer (deleted in CAN-10242 W2b; it
 * validated no length, so older files may hold any) nor the stored-file
 * check (`normalizePersistedMcpServerFile`, types only) nor the stored index
 * bounds a value, so a string is bounded only by the transport's message
 * cap (`CANOPY_MAX_MESSAGE_BYTES`), and lists, records and config ids by that
 * same message size. Saves keep the
 * narrower bounds above. Exceptions: a server id keeps 256, the most a
 * server file name holds; names and descriptions are truncated by the
 * daemon to the save bounds, so a view saves back.
 */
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

/** A saved server as `get` serves it, under the stored bounds. */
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

/** One `index.list` row under the stored bounds (see above). */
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

/**
 * One `index.list` row as revision 1 bounds it, the reply before CAN-10371:
 * what a caller that sends no `revision` (an earlier desktop among them)
 * validates.
 */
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

/**
 * Minor schema revision 2 of `core.catalog.mcpServer.index.list` and
 * `core.catalog.mcpServer.get` (protocol rule 5, CAN-10371). Only a caller
 * that sends `revision: 2` gets `state`, `routing` and values past the
 * revision-1 bounds; a caller that sends none gets the revision-1 reply
 * ({@link CatalogMcpServerIndexListRevision1ResultSchema},
 * {@link McpServerFileViewSchema}), and a reply that doesn't fit them fails
 * as `internal`, as it did before.
 */
export const CORE_CATALOG_MCP_SERVER_STORED_VALUES_REVISION = 2;

export const CatalogMcpServerIndexListParamsSchema = z.strictObject({
  revision: z
    .literal(CORE_CATALOG_MCP_SERVER_STORED_VALUES_REVISION)
    .optional(),
  _meta: CanopyQueryRequestMetadataSchema.optional(),
});
/**
 * How the daemon read the device index (CAN-10371): `absent` (no index yet),
 * `valid`, `presentation` (unclassifiable; rows salvaged for display) or
 * `unusable` (unreadable file or invalid JSON; `servers` is empty). Fixed
 * now: a further value needs a protocol version bump.
 */
export const McpServerIndexStateSchema = z.enum([
  'valid',
  'absent',
  'presentation',
  'unusable',
]);
export type CatalogMcpServerIndexState = z.output<
  typeof McpServerIndexStateSchema
>;

/**
 * One stored row's account routing fields, read as leniently as main's own
 * index read was before CAN-10371: any row whose `id` a server file can
 * have, whatever its other fields, with each routing field kept only when
 * valid. Open to added fields, like an `index.list` row.
 */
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
    /**
     * Only on a `presentation` index whose document has a `servers` array:
     * the routing fields of every stored row, in file order, so a row that
     * `servers` leaves out still routes to its bound account (CAN-10371).
     */
    routing: z.array(McpServerIndexRoutingRowSchema).optional(),
  })
  .catchall(CanopyJsonValueSchema);
export type CatalogMcpServerIndexListResult = z.output<
  typeof CatalogMcpServerIndexListResultSchema
>;

/** The revision-1 `index.list` reply: no `state` or `routing`. */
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

/**
 * Minor schema revision 2 of `core.catalog.mcpServer.delete` (protocol rule
 * 5, CAN-10242): a caller that sends `revision: 2` may send a
 * `precondition` and a `scopeFence`. The result is `{}` in every revision. Main sends it only
 * to a daemon that advertises the revision; an older daemon's strict params
 * refuse it.
 */
export const CORE_CATALOG_MCP_SERVER_DELETE_REVISION = 2;

/**
 * Minor schema revision 3 of `core.catalog.mcpServer.delete` (CAN-10242):
 * revision 2 plus the scope fence's optional `project`. Main sends it only to
 * a daemon that advertises it; to one that advertises only revision 2 it
 * sends that revision's fence, without `project`.
 */
export const CORE_CATALOG_MCP_SERVER_DELETE_OWNER_FENCE_REVISION = 3;

/** The `lstat` identity of a live `server-<id>.json` (single-link regular file). */
export const CatalogMcpServerLeafIdentitySchema =
  McpRemovalSourceIdentitySchema;
export type CatalogMcpServerLeafIdentity = z.output<
  typeof CatalogMcpServerLeafIdentitySchema
>;

/**
 * `source`: delete only the definition with this identity; an absent one
 * still drops a leftover index row. `absentOnly`: drop only a leftover row,
 * never a live definition. Either refuses with `sourceChanged`.
 */
export const CatalogMcpServerDeletePreconditionSchema = z.union([
  z.strictObject({ source: CatalogMcpServerLeafIdentitySchema }),
  z.strictObject({ absentOnly: z.literal(true) }),
]);
export type CatalogMcpServerDeletePrecondition = z.output<
  typeof CatalogMcpServerDeletePreconditionSchema
>;

/**
 * The caller's account and workspace scope, as the core's workspace context
 * (`core.workspace.context.*`) should still hold it when the delete commits:
 * the signed-in account, the context's `instanceId` (read with
 * `core.workspace.context.get` revision 2), `accountEpoch` and revision, and
 * the requested scope (null when scoping is off). Any difference refuses,
 * changing nothing.
 */
const deleteScopeFenceFields = {
  accountId: z.string().min(1).max(512).nullable(),
  // A restarted core repeats an earlier epoch and revision, never this.
  instanceId: z.string().min(1).max(512),
  // A sign-out resets the revision, but every account sync advances this.
  accountEpoch: z.number().int().nonnegative(),
  revision: z.number().int().nonnegative(),
  context: CoreWorkspaceContextSelectionSchema.nullable(),
};
export const CatalogMcpServerDeleteScopeFenceSchema = z.strictObject(
  deleteScopeFenceFields,
);

/**
 * The calling project's saved owner as the caller last checked it (revision
 * 3): the workspace whose `workspace.json` records it, and that owner. The
 * core reads that manifest when the delete commits and refuses unless it
 * reads and records the same Personal or organization owner.
 */
export const CatalogMcpServerDeleteProjectOwnerSchema = z.strictObject({
  projectId: CoreWorkspaceRecordsWorkspaceIdSchema,
  owner: CoreWorkspaceContextSelectionSchema,
});
export type CatalogMcpServerDeleteProjectOwner = z.output<
  typeof CatalogMcpServerDeleteProjectOwnerSchema
>;

/** Revision 3's fence: revision 2's, with the optional `project`. */
export const CatalogMcpServerDeleteOwnerScopeFenceSchema = z.strictObject({
  ...deleteScopeFenceFields,
  project: CatalogMcpServerDeleteProjectOwnerSchema.optional(),
});
/** Either revision's fence; only revision 3's may carry `project`. */
export type CatalogMcpServerDeleteScopeFence = z.output<
  typeof CatalogMcpServerDeleteOwnerScopeFenceSchema
>;

const deleteServerId = z.string().min(1).regex(SAFE_MCP_SERVER_ID_PATTERN);
// Only a request marked `revision: 2` or `3` may carry their fields, and only
// `revision: 3` a fence's `project`.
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
/** What a delete would remove now: the live definition's identity, or null. */
export const CatalogMcpServerDeletePlanResultSchema = z.strictObject({
  source: CatalogMcpServerLeafIdentitySchema.nullable(),
});
export type CatalogMcpServerDeletePlanResult = z.output<
  typeof CatalogMcpServerDeletePlanResultSchema
>;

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

/**
 * One account connection's live `tools/list` through the Cloud MCP proxy
 * (CAN-10372): the connection's own tool selection applies. `connectionId`
 * is the Cloud's account connection id.
 */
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

// Selection ids include curated keys, cloud custom servers and legacy accounts.
// A retirement fingerprint belongs to the desktop lease and never crosses here.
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
