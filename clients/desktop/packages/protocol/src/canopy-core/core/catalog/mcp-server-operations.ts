import {
  defineCanopyInstruction,
  defineCanopyInstructionRegistry,
  defineCanopyQuery,
  defineCanopyQueryRegistry,
} from '../../definitions';
import { inherentOperationErrorSchema } from '../shared';
import { CATALOG_GRANTS } from './operations';
import {
  CatalogMcpServerConfigSetEnabledParamsSchema,
  CatalogMcpServerConfigSetEnabledResultSchema,
  CatalogMcpServerConnectionTestParamsSchema,
  CatalogMcpServerConnectionTestResultSchema,
  CatalogMcpServerDeleteParamsSchema,
  CatalogMcpServerDeleteResultSchema,
  CatalogMcpServerDetectedListParamsSchema,
  CatalogMcpServerDetectedListResultSchema,
  CatalogMcpServerGetParamsSchema,
  CatalogMcpServerGetResultSchema,
  CatalogMcpServerHealthCheckParamsSchema,
  CatalogMcpServerHealthCheckResultSchema,
  CatalogMcpServerIndexListParamsSchema,
  CatalogMcpServerIndexListResultSchema,
  CatalogMcpServerSaveParamsSchema,
  CatalogMcpServerSaveResultSchema,
  CatalogMcpServerStatusListParamsSchema,
  CatalogMcpServerStatusListResultSchema,
  CatalogMcpServerToolsGetParamsSchema,
  CatalogMcpServerToolsGetResultSchema,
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
  delete: ['core.catalog.mcpServer.indexWriteFailed'],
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
} as const;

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
      error: inherentOperationErrorSchema(CORE_CATALOG_MCP_SERVER_CODES.probe),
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
      error: inherentOperationErrorSchema(CORE_CATALOG_MCP_SERVER_CODES.probe),
    }),
  });
