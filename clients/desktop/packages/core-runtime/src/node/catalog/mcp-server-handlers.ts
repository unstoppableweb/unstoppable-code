import type {
  CORE_CATALOG_MCP_SERVER_INSTRUCTION_DEFINITIONS,
  CORE_CATALOG_MCP_SERVER_QUERY_DEFINITIONS,
  CatalogMcpServerDetectedListResult,
  CatalogMcpServerDetectedSelections,
  CatalogMcpServerFileView,
  CatalogMcpServerHealthCheckResult,
  CatalogMcpServerIndexListResult,
  CatalogMcpServerSaveParams,
  CatalogMcpServerStatusEntry,
  CatalogMcpServerTestConnectionResult,
  CatalogMcpServerToolsCacheEntry,
} from '@canopy/protocol/canopy-core';
import { CanopyOperationError } from '../../runtime/errors';
import type {
  CanopyDispatcherHandlerMap,
  CanopyDispatcherInstructionHandlerMap,
} from '../../runtime/types';
import {
  McpConfigNotFoundError,
  McpConfigStateError,
  McpCuratedTransitionError,
  McpPublicationUncertainError,
  McpRemovalRefusedError,
} from './mcp-server-repository';
import { McpStoredSecretError } from './mcp-server-security';

export interface CoreMcpServerHost {
  listStatuses(): Promise<CatalogMcpServerStatusEntry[]>;
  loadIndex(): Promise<CatalogMcpServerIndexListResult>;
  loadServer(serverId: string): Promise<CatalogMcpServerFileView>;
  saveServer(
    params: CatalogMcpServerSaveParams,
    signal?: AbortSignal,
  ): Promise<CatalogMcpServerFileView>;
  deleteServer(serverId: string, signal?: AbortSignal): Promise<void>;
  setConfigEnabled(
    serverId: string,
    configId: string,
    enabled: boolean,
    signal?: AbortSignal,
  ): Promise<{ changed: boolean }>;
  checkHealth(
    serverId: string,
    configId: string | undefined,
    signal?: AbortSignal,
  ): Promise<CatalogMcpServerHealthCheckResult>;
  testConnection(
    serverId: string,
    configId: string | undefined,
    signal?: AbortSignal,
  ): Promise<CatalogMcpServerTestConnectionResult>;
  getTools(
    serverId: string,
    configId: string | undefined,
    oauthRevision: string | undefined,
    signal?: AbortSignal,
  ): Promise<CatalogMcpServerToolsCacheEntry | null>;
  listDetected(
    selections: CatalogMcpServerDetectedSelections,
  ): Promise<CatalogMcpServerDetectedListResult>;
}

function toReadError(error: unknown): CanopyOperationError {
  if (error instanceof CanopyOperationError) return error;
  if (error instanceof McpConfigNotFoundError) {
    return new CanopyOperationError(
      {
        kind: 'not_found',
        code: 'core.catalog.mcpServer.notFound',
        message: error.message,
        retry: { kind: 'never' },
      },
      error,
    );
  }
  if (error instanceof McpConfigStateError) {
    return new CanopyOperationError(
      {
        kind: 'failed_precondition',
        code: 'core.catalog.mcpServer.stateUnusable',
        message: error.message,
        retry: { kind: 'never' },
      },
      error,
    );
  }
  return new CanopyOperationError(
    {
      kind: 'invalid_argument',
      message:
        error instanceof Error ? error.message : 'Invalid MCP server request.',
      retry: { kind: 'never' },
    },
    error,
  );
}

function toSaveError(error: unknown): CanopyOperationError {
  if (error instanceof CanopyOperationError) return error;
  if (error instanceof McpStoredSecretError) {
    return new CanopyOperationError(
      {
        kind: 'failed_precondition',
        code:
          error.code === 'stored_secret_destination_changed'
            ? 'core.catalog.mcpServer.storedSecretDestinationChanged'
            : 'core.catalog.mcpServer.storedSecretUnknown',
        message: error.message,
        retry: { kind: 'never' },
      },
      error,
    );
  }
  if (error instanceof McpCuratedTransitionError) {
    return new CanopyOperationError(
      {
        kind: 'failed_precondition',
        code: 'core.catalog.mcpServer.curatedTransitionRefused',
        message: error.message,
        retry: { kind: 'never' },
      },
      error,
    );
  }
  if (error instanceof McpConfigStateError) {
    return new CanopyOperationError(
      {
        kind: 'failed_precondition',
        code: 'core.catalog.mcpServer.stateUnusable',
        message: error.message,
        retry: { kind: 'never' },
      },
      error,
    );
  }
  return new CanopyOperationError(
    {
      kind: 'invalid_argument',
      code: 'core.catalog.mcpServer.invalidConfig',
      message:
        error instanceof Error ? error.message : 'Invalid MCP server config.',
      retry: { kind: 'never' },
    },
    error,
  );
}

function toDeleteError(error: unknown): CanopyOperationError {
  if (error instanceof CanopyOperationError) return error;
  if (error instanceof McpRemovalRefusedError) {
    return new CanopyOperationError(
      {
        kind: 'failed_precondition',
        message: error.message,
        details: { code: error.code },
        retry: { kind: 'never' },
      },
      error,
    );
  }
  return new CanopyOperationError(
    {
      kind: 'unavailable',
      code: 'core.catalog.mcpServer.indexWriteFailed',
      message:
        error instanceof Error ? error.message : 'Failed to delete MCP server.',
      retry: { kind: 'same_request' },
    },
    error,
  );
}

/**
 * A toggle refuses as a save does; a missing server or config is not found.
 * A failure once its writes began is code-free, so main reads it as an
 * unconfirmed write and refreshes.
 */
function toSetEnabledError(error: unknown): CanopyOperationError {
  if (error instanceof CanopyOperationError) return error;
  if (error instanceof McpConfigNotFoundError) return toProbeError(error);
  if (error instanceof McpPublicationUncertainError) {
    return new CanopyOperationError(
      {
        kind: 'unavailable',
        message: error.message,
        retry: { kind: 'same_request' },
      },
      error,
    );
  }
  if (error instanceof McpConfigStateError) {
    return new CanopyOperationError(
      {
        kind: 'failed_precondition',
        code: 'core.catalog.mcpServer.stateUnusable',
        message: error.message,
        // Main rebuilds its own state error, which its callers map.
        details: { document: error.document, state: error.state },
        retry: { kind: 'never' },
      },
      error,
    );
  }
  return new CanopyOperationError(
    {
      kind: 'invalid_argument',
      code: 'core.catalog.mcpServer.invalidConfig',
      message:
        error instanceof Error ? error.message : 'Invalid MCP server config.',
      retry: { kind: 'never' },
    },
    error,
  );
}

function toProbeError(error: unknown): CanopyOperationError {
  if (error instanceof CanopyOperationError) return error;
  if (error instanceof McpConfigNotFoundError) {
    return new CanopyOperationError(
      {
        kind: 'not_found',
        code:
          error.target === 'config'
            ? 'core.catalog.mcpServer.configNotFound'
            : 'core.catalog.mcpServer.notFound',
        message: error.message,
        retry: { kind: 'never' },
      },
      error,
    );
  }
  return new CanopyOperationError(
    {
      kind: 'invalid_argument',
      code: 'core.catalog.mcpServer.invalidConfig',
      message:
        error instanceof Error ? error.message : 'Invalid MCP server request.',
      retry: { kind: 'never' },
    },
    error,
  );
}

export function createCoreMcpServerHandlers(host: CoreMcpServerHost): {
  queries: CanopyDispatcherHandlerMap<
    typeof CORE_CATALOG_MCP_SERVER_QUERY_DEFINITIONS
  >;
  instructions: CanopyDispatcherInstructionHandlerMap<
    typeof CORE_CATALOG_MCP_SERVER_INSTRUCTION_DEFINITIONS
  >;
} {
  return {
    queries: {
      'core.catalog.mcpServer.status.list': async () => {
        try {
          return { statuses: await host.listStatuses() };
        } catch (error) {
          throw toReadError(error);
        }
      },
      'core.catalog.mcpServer.index.list': async () => {
        try {
          return await host.loadIndex();
        } catch (error) {
          throw toReadError(error);
        }
      },
      'core.catalog.mcpServer.get': async (params) => {
        try {
          return await host.loadServer(params.serverId);
        } catch (error) {
          throw toReadError(error);
        }
      },
      'core.catalog.mcpServer.tools.get': async (params, context) => {
        try {
          return {
            entry: await host.getTools(
              params.serverId,
              params.configId,
              params.oauthRevision,
              context.signal,
            ),
          };
        } catch (error) {
          throw toProbeError(error);
        }
      },
      'core.catalog.mcpServer.detected.list': async (params) => {
        try {
          return await host.listDetected(params.selections);
        } catch (error) {
          throw toReadError(error);
        }
      },
    },
    instructions: {
      'core.catalog.mcpServer.save': async (params, context) => {
        try {
          return await host.saveServer(params, context.signal);
        } catch (error) {
          throw toSaveError(error);
        }
      },
      'core.catalog.mcpServer.delete': async (params, context) => {
        try {
          await host.deleteServer(params.serverId, context.signal);
          return {};
        } catch (error) {
          throw toDeleteError(error);
        }
      },
      'core.catalog.mcpServer.config.setEnabled': async (params, context) => {
        try {
          return await host.setConfigEnabled(
            params.serverId,
            params.configId,
            params.enabled,
            context.signal,
          );
        } catch (error) {
          throw toSetEnabledError(error);
        }
      },
      'core.catalog.mcpServer.health.check': async (params, context) => {
        try {
          return await host.checkHealth(
            params.serverId,
            params.configId,
            context.signal,
          );
        } catch (error) {
          throw toProbeError(error);
        }
      },
      'core.catalog.mcpServer.connection.test': async (params, context) => {
        try {
          return await host.testConnection(
            params.serverId,
            params.configId,
            context.signal,
          );
        } catch (error) {
          throw toProbeError(error);
        }
      },
    },
  };
}
