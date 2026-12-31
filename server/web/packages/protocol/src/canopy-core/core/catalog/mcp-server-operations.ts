import {
  defineCanopyInstruction,
  defineCanopyInstructionRegistry,
  defineCanopyQuery,
  defineCanopyQueryRegistry,
} from '../../definitions';
import { CORE_INTEGRATION_MCP_OAUTH_GRANT } from '../integration/mcp-oauth';
import { inherentOperationErrorSchema } from '../shared';
import { CATALOG_GRANTS } from './operations';
import {
  CatalogMcpServerAccountToolsDiscoverParamsSchema,
  CatalogMcpServerAccountToolsDiscoverResultSchema,
  CatalogMcpServerConfigSetEnabledParamsSchema,
  CatalogMcpServerConfigSetEnabledResultSchema,
  CatalogMcpServerConnectionTestParamsSchema,
  CatalogMcpServerConnectionVerifyParamsSchema,
  CatalogMcpServerConnectionVerifyResultSchema,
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
  CatalogMcpServerHealthReportParamsSchema,
  CatalogMcpServerHealthReportResultSchema,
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
  CatalogMcpServerTransportDigestGetParamsSchema,
  CatalogMcpServerTransportDigestGetResultSchema,
  CORE_CATALOG_MCP_SERVER_DELETE_OWNER_FENCE_REVISION,
  CORE_CATALOG_MCP_SERVER_STATUS_ACCOUNT_REVISION,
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
    'core.catalog.mcpServer.oauthUnavailable',
  ],
  verify: [
    'core.catalog.mcpServer.notFound',
    'core.catalog.mcpServer.configNotFound',
    'core.catalog.mcpServer.invalidConfig',
    'core.catalog.mcpServer.oauthUnavailable',
    'core.catalog.mcpServer.serverSecretsUnavailable',
  ],
  accountProbe: [
    'core.catalog.mcpServer.notFound',
    'core.catalog.mcpServer.configNotFound',
    'core.catalog.mcpServer.invalidConfig',
    'core.catalog.mcpServer.accountUnavailable',
    'core.catalog.mcpServer.accountSignInRequired',
    'core.catalog.mcpServer.oauthUnavailable',
    'core.catalog.mcpServer.serverSecretsUnavailable',
  ],
  accountTools: [
    'core.catalog.mcpServer.accountUnavailable',
    'core.catalog.mcpServer.accountSignInRequired',
    'core.catalog.mcpServer.toolsDiscoveryFailed',
  ],
  transportDigest: [
    'core.catalog.mcpServer.notFound',
    'core.catalog.mcpServer.configNotFound',
    'core.catalog.mcpServer.stateUnusable',
    'core.catalog.mcpServer.serverSecretsUnavailable',
  ],
} as const;

export const CORE_CATALOG_MCP_SERVER_SCHEMA_REVISIONS: Readonly<
  Record<string, number>
> = {
  'core.catalog.mcpServer.index.list':
    CORE_CATALOG_MCP_SERVER_STORED_VALUES_REVISION,
  'core.catalog.mcpServer.get': CORE_CATALOG_MCP_SERVER_STORED_VALUES_REVISION,
  'core.catalog.mcpServer.status.list':
    CORE_CATALOG_MCP_SERVER_STATUS_ACCOUNT_REVISION,
  'core.catalog.mcpServer.delete':
    CORE_CATALOG_MCP_SERVER_DELETE_OWNER_FENCE_REVISION,
};

export const CORE_CATALOG_MCP_SERVER_QUERY_DEFINITIONS =
  defineCanopyQueryRegistry('core', {
    'core.catalog.mcpServer.status.list': defineCanopyQuery({
      plane: 'core',
      domain: 'catalog',
      version: 2,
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
    'core.catalog.mcpServer.transportDigest.get': defineCanopyQuery({
      plane: 'core',
      domain: 'catalog',
      version: 1,
      placement: 'core-only',
      idempotency: 'inherent',
      requiredGrants: [CATALOG_GRANTS.write],
      params: CatalogMcpServerTransportDigestGetParamsSchema,
      result: CatalogMcpServerTransportDigestGetResultSchema,
      error: inherentOperationErrorSchema(
        CORE_CATALOG_MCP_SERVER_CODES.transportDigest,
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
    'core.catalog.mcpServer.health.report': defineCanopyInstruction({
      plane: 'core',
      domain: 'catalog',
      version: 1,
      placement: 'core-only',
      idempotency: 'inherent',
      requiredGrants: [CATALOG_GRANTS.write],
      params: CatalogMcpServerHealthReportParamsSchema,
      result: CatalogMcpServerHealthReportResultSchema,
      error: inherentOperationErrorSchema(CORE_CATALOG_MCP_SERVER_CODES.read),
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

export const CORE_CATALOG_MCP_SERVER_VERIFY_INSTRUCTION_DEFINITIONS =
  defineCanopyInstructionRegistry('core', {
    'core.catalog.mcpServer.connection.verify': defineCanopyInstruction({
      plane: 'core',
      domain: 'catalog',
      version: 1,
      placement: 'core-only',
      idempotency: 'inherent',
      requiredGrants: [CATALOG_GRANTS.write, CORE_INTEGRATION_MCP_OAUTH_GRANT],
      params: CatalogMcpServerConnectionVerifyParamsSchema,
      result: CatalogMcpServerConnectionVerifyResultSchema,
      error: inherentOperationErrorSchema(CORE_CATALOG_MCP_SERVER_CODES.verify),
    }),
  });
