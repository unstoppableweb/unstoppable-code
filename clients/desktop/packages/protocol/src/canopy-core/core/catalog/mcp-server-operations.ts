import {
  defineCanopyInstruction,
  defineCanopyInstructionRegistry,
  defineCanopyQuery,
  defineCanopyQueryRegistry,
} from '../../definitions';
import { inherentOperationErrorSchema } from '../shared';
import { CATALOG_GRANTS } from './operations';
import {
  CatalogMcpServerAccountToolsDiscoverParamsSchema,
  CatalogMcpServerAccountToolsDiscoverResultSchema,
  CatalogMcpServerConfigSetEnabledParamsSchema,
  CatalogMcpServerConfigSetEnabledResultSchema,
  CatalogMcpServerConnectionTestParamsSchema,
  CatalogMcpServerConnectionTestResultSchema,
  CatalogMcpServerDeleteParamsSchema,
  CatalogMcpServerDeletePlanParamsSchema,
  CatalogMcpServerDeletePlanResultSchema,
  CatalogMcpServerDeleteResultSchema,
  CatalogMcpServerDetectedListParamsSchema,
  CatalogMcpServerDetectedListResultSchema,
  CatalogMcpServerGetParamsSchema,
  CatalogMcpServerGetResultSchema,
  CatalogMcpServerHealthCheckParamsSchema,
  CatalogMcpServerHealthCheckResultSchema,
  CatalogMcpServerIndexListParamsSchema,
  CatalogMcpServerIndexListResultSchema,
  CatalogMcpServerRefsRewriteParamsSchema,
  CatalogMcpServerRefsRewriteResultSchema,
  CatalogMcpServerSaveParamsSchema,
  CatalogMcpServerSaveResultSchema,
  CatalogMcpServerStatusListParamsSchema,
  CatalogMcpServerStatusListResultSchema,
  CatalogMcpServerToolsGetParamsSchema,
  CatalogMcpServerToolsGetResultSchema,
  CORE_CATALOG_MCP_SERVER_DELETE_OWNER_FENCE_REVISION,
  CORE_CATALOG_MCP_SERVER_STORED_VALUES_REVISION,
} from './mcp-server-schemas';

export const CORE_CATALOG_MCP_SERVER_CODES = {
  read: [
    'core.catalog.mcpServer.notFound',
    'core.catalog.mcpServer.stateUnusable',
  ],
  save: [
    'core.catalog.mcpServer.invalidConfig',
    'core.catalog.mcpServer.stateUnusable',
    'core.catalog.mcpServer.storedSecretUnknown',
    'core.catalog.mcpServer.storedSecretDestinationChanged',
    'core.catalog.mcpServer.curatedTransitionRefused',
  ],
  delete: [
    'core.catalog.mcpServer.indexWriteFailed',
    'core.catalog.mcpServer.sourceChanged',
    'core.catalog.mcpServer.unlinkFailed',
  ],
  deletePlan: ['core.catalog.mcpServer.stateUnusable'],
  setEnabled: [
    'core.catalog.mcpServer.notFound',
    'core.catalog.mcpServer.configNotFound',
    'core.catalog.mcpServer.invalidConfig',
    'core.catalog.mcpServer.stateUnusable',
  ],
  probe: [
    'core.catalog.mcpServer.notFound',
    'core.catalog.mcpServer.configNotFound',
    'core.catalog.mcpServer.invalidConfig',
  ],
  /**
   * `health.check` and `connection.test` also refuse an account-handler
   * server the daemon can't reach through the Cloud MCP proxy (CAN-10372):
   * `failed_precondition`, with main's own message, nothing sent upstream.
   * `accountSignInRequired` is the D1 refusal (no usable custody, another
   * account's, or an unbound caller), which stable IPC presents as sign-in.
   */
  accountProbe: [
    'core.catalog.mcpServer.notFound',
    'core.catalog.mcpServer.configNotFound',
    'core.catalog.mcpServer.invalidConfig',
    'core.catalog.mcpServer.accountUnavailable',
    'core.catalog.mcpServer.accountSignInRequired',
  ],
  /**
   * `accountTools.discover`: refused before the proxy (`accountUnavailable`,
   * or `accountSignInRequired` for D1, also when custody changed while the
   * discovery ran), or a discovery the proxy or its upstream failed
   * (`toolsDiscoveryFailed`).
   */
  accountTools: [
    'core.catalog.mcpServer.accountUnavailable',
    'core.catalog.mcpServer.accountSignInRequired',
    'core.catalog.mcpServer.toolsDiscoveryFailed',
  ],
} as const;

/**
 * Minor schema revisions the daemon's MCP server module advertises for these
 * operations (rule 5): `index.list` and `get` (CAN-10371), `delete` (CAN-10242:
 * revision 2's precondition and fence, revision 3's fence `project`).
 */
export const CORE_CATALOG_MCP_SERVER_SCHEMA_REVISIONS: Readonly<
  Record<string, number>
> = {
  'core.catalog.mcpServer.index.list':
    CORE_CATALOG_MCP_SERVER_STORED_VALUES_REVISION,
  'core.catalog.mcpServer.get': CORE_CATALOG_MCP_SERVER_STORED_VALUES_REVISION,
  'core.catalog.mcpServer.delete':
    CORE_CATALOG_MCP_SERVER_DELETE_OWNER_FENCE_REVISION,
};

/**
 * Local MCP server registry reads, tools cache read, status list and detected
 * server resolution (CAN-3166 S11a). Kept out of composed desktop registries
 * and installed directly on the daemon core.
 */
export const CORE_CATALOG_MCP_SERVER_QUERY_DEFINITIONS =
  defineCanopyQueryRegistry('core', {
    'core.catalog.mcpServer.status.list': defineCanopyQuery({
      plane: 'core',
      domain: 'catalog',
      version: 1,
      placement: 'core-only',
      idempotency: 'inherent',
      requiredGrants: [CATALOG_GRANTS.read],
      params: CatalogMcpServerStatusListParamsSchema,
      result: CatalogMcpServerStatusListResultSchema,
      error: inherentOperationErrorSchema(CORE_CATALOG_MCP_SERVER_CODES.read),
    }),
    'core.catalog.mcpServer.index.list': defineCanopyQuery({
      plane: 'core',
      domain: 'catalog',
      version: 1,
      placement: 'core-only',
      idempotency: 'inherent',
      requiredGrants: [CATALOG_GRANTS.read],
      params: CatalogMcpServerIndexListParamsSchema,
      result: CatalogMcpServerIndexListResultSchema,
      error: inherentOperationErrorSchema(CORE_CATALOG_MCP_SERVER_CODES.read),
    }),
    'core.catalog.mcpServer.get': defineCanopyQuery({
      plane: 'core',
      domain: 'catalog',
      version: 1,
      placement: 'core-only',
      idempotency: 'inherent',
      requiredGrants: [CATALOG_GRANTS.read],
      params: CatalogMcpServerGetParamsSchema,
      result: CatalogMcpServerGetResultSchema,
      error: inherentOperationErrorSchema(CORE_CATALOG_MCP_SERVER_CODES.read),
    }),
    'core.catalog.mcpServer.tools.get': defineCanopyQuery({
      plane: 'core',
      domain: 'catalog',
      version: 1,
      placement: 'core-only',
      idempotency: 'inherent',
      requiredGrants: [CATALOG_GRANTS.read],
      params: CatalogMcpServerToolsGetParamsSchema,
      result: CatalogMcpServerToolsGetResultSchema,
      error: inherentOperationErrorSchema(CORE_CATALOG_MCP_SERVER_CODES.probe),
    }),
    // CAN-10372: an account connection's live tools through the Cloud MCP
    // proxy, on the daemon's own Cloud credential. Also the marker that this
    // daemon probes account-handler servers through the proxy: main routes
    // them only to a daemon that advertises it. It spends the credential, so
    // it takes the mcpAccount reads' grant, never core.catalog.read.
    'core.catalog.mcpServer.accountTools.discover': defineCanopyQuery({
      plane: 'core',
      domain: 'catalog',
      version: 1,
      placement: 'core-only',
      idempotency: 'inherent',
      requiredGrants: [CATALOG_GRANTS.mcpAccountRead],
      params: CatalogMcpServerAccountToolsDiscoverParamsSchema,
      result: CatalogMcpServerAccountToolsDiscoverResultSchema,
      error: inherentOperationErrorSchema(
        CORE_CATALOG_MCP_SERVER_CODES.accountTools,
      ),
    }),
    'core.catalog.mcpServer.detected.list': defineCanopyQuery({
      plane: 'core',
      domain: 'catalog',
      version: 1,
      placement: 'core-only',
      idempotency: 'inherent',
      requiredGrants: [CATALOG_GRANTS.read],
      params: CatalogMcpServerDetectedListParamsSchema,
      result: CatalogMcpServerDetectedListResultSchema,
      error: inherentOperationErrorSchema(CORE_CATALOG_MCP_SERVER_CODES.read),
    }),
    // Read-only (CAN-10242): what a delete would remove now, for the caller's
    // recovery record before an uninstall's delete.
    'core.catalog.mcpServer.delete.plan': defineCanopyQuery({
      plane: 'core',
      domain: 'catalog',
      version: 1,
      placement: 'core-only',
      idempotency: 'inherent',
      requiredGrants: [CATALOG_GRANTS.read],
      params: CatalogMcpServerDeletePlanParamsSchema,
      result: CatalogMcpServerDeletePlanResultSchema,
      error: inherentOperationErrorSchema(
        CORE_CATALOG_MCP_SERVER_CODES.deletePlan,
      ),
    }),
  });

/**
 * Local MCP server registry writes and health/connection probes (CAN-3166
 * S11a). Writes and probes require `core.catalog.write`, granted on the daemon
 * only to the launching desktop's proven peer.
 */
export const CORE_CATALOG_MCP_SERVER_INSTRUCTION_DEFINITIONS =
  defineCanopyInstructionRegistry('core', {
    'core.catalog.mcpServer.save': defineCanopyInstruction({
      plane: 'core',
      domain: 'catalog',
      version: 1,
      placement: 'core-only',
      idempotency: 'inherent',
      requiredGrants: [CATALOG_GRANTS.write],
      params: CatalogMcpServerSaveParamsSchema,
      result: CatalogMcpServerSaveResultSchema,
      error: inherentOperationErrorSchema(CORE_CATALOG_MCP_SERVER_CODES.save),
    }),
    'core.catalog.mcpServer.delete': defineCanopyInstruction({
      plane: 'core',
      domain: 'catalog',
      version: 1,
      placement: 'core-only',
      idempotency: 'inherent',
      requiredGrants: [CATALOG_GRANTS.write],
      params: CatalogMcpServerDeleteParamsSchema,
      result: CatalogMcpServerDeleteResultSchema,
      error: inherentOperationErrorSchema(CORE_CATALOG_MCP_SERVER_CODES.delete),
    }),
    // One locked daemon turn (CAN-10242); a no-op republishes only the index
    // row and keeps the stored timestamps.
    'core.catalog.mcpServer.config.setEnabled': defineCanopyInstruction({
      plane: 'core',
      domain: 'catalog',
      version: 1,
      placement: 'core-only',
      idempotency: 'inherent',
      requiredGrants: [CATALOG_GRANTS.write],
      params: CatalogMcpServerConfigSetEnabledParamsSchema,
      result: CatalogMcpServerConfigSetEnabledResultSchema,
      error: inherentOperationErrorSchema(
        CORE_CATALOG_MCP_SERVER_CODES.setEnabled,
      ),
    }),
    'core.catalog.mcpServer.health.check': defineCanopyInstruction({
      plane: 'core',
      domain: 'catalog',
      version: 1,
      placement: 'core-only',
      idempotency: 'inherent',
      requiredGrants: [CATALOG_GRANTS.write],
      params: CatalogMcpServerHealthCheckParamsSchema,
      result: CatalogMcpServerHealthCheckResultSchema,
      error: inherentOperationErrorSchema(
        CORE_CATALOG_MCP_SERVER_CODES.accountProbe,
      ),
    }),
    'core.catalog.mcpServer.connection.test': defineCanopyInstruction({
      plane: 'core',
      domain: 'catalog',
      version: 1,
      placement: 'core-only',
      idempotency: 'inherent',
      requiredGrants: [CATALOG_GRANTS.write],
      params: CatalogMcpServerConnectionTestParamsSchema,
      result: CatalogMcpServerConnectionTestResultSchema,
      error: inherentOperationErrorSchema(
        CORE_CATALOG_MCP_SERVER_CODES.accountProbe,
      ),
    }),
  });

// Composed with the chat writer, separately from the device server repository.
export const CORE_CATALOG_MCP_SERVER_REF_INSTRUCTION_DEFINITIONS =
  defineCanopyInstructionRegistry('core', {
    'core.catalog.mcpServer.refs.rewriteScope': defineCanopyInstruction({
      plane: 'core',
      domain: 'catalog',
      version: 1,
      placement: 'core-only',
      idempotency: 'inherent',
      requiredGrants: [CATALOG_GRANTS.write],
      params: CatalogMcpServerRefsRewriteParamsSchema,
      result: CatalogMcpServerRefsRewriteResultSchema,
      error: inherentOperationErrorSchema([
        'core.catalog.mcpServer.rewriteFailed',
      ]),
    }),
  });
