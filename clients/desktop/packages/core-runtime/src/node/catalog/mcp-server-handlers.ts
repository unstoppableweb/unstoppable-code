import {
  CatalogMcpServerIndexListRevision1ResultSchema,
  CORE_CATALOG_MCP_SERVER_DELETE_REVISION,
  CORE_CATALOG_MCP_SERVER_STORED_VALUES_REVISION,
  McpServerFileViewSchema,
  safeParseCanopySchema,
  type CanopySchema,
  type CatalogMcpServerAccountToolsDiscoverResult,
  type CORE_CATALOG_MCP_SERVER_INSTRUCTION_DEFINITIONS,
  type CORE_CATALOG_MCP_SERVER_QUERY_DEFINITIONS,
  type CatalogMcpServerDeletePlanResult,
  type CatalogMcpServerDeletePrecondition,
  type CatalogMcpServerDeleteScopeFence,
  type CatalogMcpServerDetectedListResult,
  type CatalogMcpServerDetectedSelections,
  type CatalogMcpServerFileView,
  type CatalogMcpServerHealthCheckResult,
  type CatalogMcpServerIndexListResult,
  type CatalogMcpServerSaveParams,
  type CatalogMcpServerStatusEntry,
  type CatalogMcpServerTestConnectionResult,
  type CatalogMcpServerToolsCacheEntry,
} from '@canopy/protocol/canopy-core';
import { isDesktopPeerCaller } from '../../runtime/dispatch-tag-scope';
import {
  CanopyOperationError,
  canopyInvalidHandlerResultError,
} from '../../runtime/errors';
import type {
  CanopyDispatcherHandlerMap,
  CanopyDispatcherInstructionHandlerMap,
  CanopyHandlerContext,
} from '../../runtime/types';
import {
  McpConfigNotFoundError,
  McpConfigStateError,
  McpCuratedTransitionError,
  McpPublicationUncertainError,
  McpRemovalRefusedError,
  McpServerUnlinkError,
} from './mcp-server-repository';
import { McpStoredSecretError } from './mcp-server-security';
import {
  MCP_ACCOUNT_PROBE_SIGN_IN_MESSAGE,
  MCP_ACCOUNT_PROBE_UNAVAILABLE_MESSAGE,
  McpAccountProbeRefusedError,
} from './mcp-account-probe';

export interface CoreMcpServerHost {
  /**
   * With `expectedAccountId`, account configs read their connection state
   * with the daemon's Cloud credential, bound to that account; without it
   * they list `not_connected` (CAN-10372).
   */
  listStatuses(options?: {
    readonly expectedAccountId?: string;
    /** The call's deadline: no Cloud read starts, or is awaited, after it. */
    readonly signal?: AbortSignal;
  }): Promise<CatalogMcpServerStatusEntry[]>;
  loadIndex(): Promise<CatalogMcpServerIndexListResult>;
  loadServer(serverId: string): Promise<CatalogMcpServerFileView>;
  saveServer(
    params: CatalogMcpServerSaveParams,
    signal?: AbortSignal,
  ): Promise<CatalogMcpServerFileView>;
  deleteServer(
    serverId: string,
    signal?: AbortSignal,
    precondition?: CatalogMcpServerDeletePrecondition,
    scopeFence?: CatalogMcpServerDeleteScopeFence,
  ): Promise<void>;
  planDelete(
    serverId: string,
    signal?: AbortSignal,
  ): Promise<CatalogMcpServerDeletePlanResult>;
  setConfigEnabled(
    serverId: string,
    configId: string,
    enabled: boolean,
    signal?: AbortSignal,
  ): Promise<{ changed: boolean }>;
  /**
   * `expectedAccountId` is the account the caller is signed in as; an
   * account-handler probe with none, or under another account, refuses
   * (CAN-10372).
   */
  checkHealth(
    serverId: string,
    configId: string | undefined,
    signal?: AbortSignal,
    expectedAccountId?: string,
  ): Promise<CatalogMcpServerHealthCheckResult>;
  testConnection(
    serverId: string,
    configId: string | undefined,
    signal?: AbortSignal,
    expectedAccountId?: string,
  ): Promise<CatalogMcpServerTestConnectionResult>;
  getTools(
    serverId: string,
    configId: string | undefined,
    oauthRevision: string | undefined,
    signal?: AbortSignal,
  ): Promise<CatalogMcpServerToolsCacheEntry | null>;
  listDetected(
    selections: CatalogMcpServerDetectedSelections,
    signal?: AbortSignal,
  ): Promise<CatalogMcpServerDetectedListResult>;
  /**
   * One account connection's live tools through the Cloud MCP proxy
   * (CAN-10372). Absent, the query refuses as unavailable.
   */
  discoverAccountTools?(
    connectionId: string,
    expectedAccountId: string,
    signal?: AbortSignal,
  ): Promise<CatalogMcpServerAccountToolsDiscoverResult>;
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

function toDeleteError(
  error: unknown,
  revision: number | undefined,
): CanopyOperationError {
  if (error instanceof CanopyOperationError) return error;
  if (
    error instanceof McpRemovalRefusedError &&
    error.code === 'source_changed'
  ) {
    return new CanopyOperationError(
      {
        kind: 'conflict',
        code: 'core.catalog.mcpServer.sourceChanged',
        message: error.message,
        retry: { kind: 'never' },
      },
      error,
    );
  }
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
  // Nothing was removed: not an index failure after the definition went.
  // Revision 1 doesn't declare the code, so it keeps its index failure.
  if (
    error instanceof McpServerUnlinkError &&
    revision !== undefined &&
    revision >= CORE_CATALOG_MCP_SERVER_DELETE_REVISION
  ) {
    return new CanopyOperationError(
      {
        kind: 'unavailable',
        code: 'core.catalog.mcpServer.unlinkFailed',
        message: error.message,
        retry: { kind: 'same_request' },
      },
      error,
    );
  }
  // A filesystem error names host paths: it stays the cause, off the wire.
  return new CanopyOperationError(
    {
      kind: 'unavailable',
      code: 'core.catalog.mcpServer.indexWriteFailed',
      message: 'Failed to delete MCP server.',
      retry: { kind: 'same_request' },
    },
    error,
  );
}

function toDeletePlanError(error: unknown): CanopyOperationError {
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
  // A filesystem error names host paths: it stays the cause, off the wire.
  return new CanopyOperationError(
    {
      kind: 'unavailable',
      message: 'Could not read the MCP server to delete.',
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
  // Not capability_unavailable or permission_denied: main reads those as a
  // decline and would answer in process (CAN-10372).
  if (error instanceof McpAccountProbeRefusedError) {
    return accountRefusal(error.message, error, error.signInRequired);
  }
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

function accountRefusal(
  message: string,
  cause?: unknown,
  signInRequired = false,
): CanopyOperationError {
  return new CanopyOperationError(
    {
      kind: 'failed_precondition',
      // D1's refusal has its own code: stable IPC presents it as sign-in.
      code: signInRequired
        ? 'core.catalog.mcpServer.accountSignInRequired'
        : 'core.catalog.mcpServer.accountUnavailable',
      message,
      retry: { kind: 'never' },
    },
    cause,
  );
}

/**
 * The account a probe, discovery or status list is bound to (CAN-10372).
 * The reserved `expectedCloudAccountId` is honoured only from the launching
 * desktop's proven peer (common.ts's reserved-metadata contract): from anyone
 * else it reads as unbound, so an account server refuses with the sign-in
 * copy and the daemon's credential is never spent.
 */
function boundCloudAccountId(
  context: CanopyHandlerContext,
): string | undefined {
  if (!isDesktopPeerCaller(context.caller)) return undefined;
  return context.metadata?.expectedCloudAccountId?.trim() || undefined;
}

/** `accountTools.discover`'s refusal, or the proxy's discovery failure. */
function toAccountToolsError(error: unknown): CanopyOperationError {
  if (error instanceof CanopyOperationError) return error;
  if (error instanceof McpAccountProbeRefusedError)
    return accountRefusal(error.message, error, error.signInRequired);
  return new CanopyOperationError(
    {
      kind: 'unavailable',
      code: 'core.catalog.mcpServer.toolsDiscoveryFailed',
      message:
        error instanceof Error ? error.message : 'MCP tools discovery failed.',
      retry: { kind: 'same_request' },
    },
    error,
  );
}

/**
 * A caller that sent no `revision` validates the revision-1 reply, so it
 * gets that reply or the `internal` failure an out-of-bounds value gave
 * before CAN-10371, never the wider revision-2 values (protocol rule 5).
 */
function revision1Reply<T>(schema: CanopySchema, reply: T): T {
  if (!safeParseCanopySchema(schema, reply).success)
    throw canopyInvalidHandlerResultError();
  return reply;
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
      'core.catalog.mcpServer.status.list': async (_params, context) => {
        // Only the launching desktop's proven peer, naming its account,
        // spends the daemon's Cloud credential on account state, or sees an
        // account probe's reachability; any other call gets the pre-CAN-10372
        // `not_connected` and no probed health, with nothing sent.
        const expectedAccountId = boundCloudAccountId(context);
        try {
          return {
            statuses: await host.listStatuses({
              ...(expectedAccountId ? { expectedAccountId } : {}),
              signal: context.signal,
            }),
          };
        } catch (error) {
          throw toReadError(error);
        }
      },
      'core.catalog.mcpServer.index.list': async (params) => {
        let reply: CatalogMcpServerIndexListResult;
        try {
          reply = await host.loadIndex();
        } catch (error) {
          throw toReadError(error);
        }
        if (params.revision === CORE_CATALOG_MCP_SERVER_STORED_VALUES_REVISION)
          return reply;
        return revision1Reply(CatalogMcpServerIndexListRevision1ResultSchema, {
          version: reply.version,
          servers: reply.servers,
          backfilled: reply.backfilled,
        });
      },
      'core.catalog.mcpServer.get': async (params) => {
        let reply: CatalogMcpServerFileView;
        try {
          reply = await host.loadServer(params.serverId);
        } catch (error) {
          throw toReadError(error);
        }
        if (params.revision === CORE_CATALOG_MCP_SERVER_STORED_VALUES_REVISION)
          return reply;
        return revision1Reply(McpServerFileViewSchema, reply);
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
      'core.catalog.mcpServer.accountTools.discover': async (
        params,
        context,
      ) => {
        // Bound to the account the caller names, as the mcpAccount reads
        // are: an unbound call never spends the daemon's credential.
        const expected = boundCloudAccountId(context);
        if (!expected)
          throw accountRefusal(
            MCP_ACCOUNT_PROBE_SIGN_IN_MESSAGE,
            undefined,
            true,
          );
        if (!host.discoverAccountTools)
          throw accountRefusal(MCP_ACCOUNT_PROBE_UNAVAILABLE_MESSAGE);
        try {
          return await host.discoverAccountTools(
            params.connectionId,
            expected,
            context.signal,
          );
        } catch (error) {
          throw toAccountToolsError(error);
        }
      },
      'core.catalog.mcpServer.detected.list': async (params, context) => {
        try {
          return await host.listDetected(params.selections, context.signal);
        } catch (error) {
          throw toReadError(error);
        }
      },
      'core.catalog.mcpServer.delete.plan': async (params, context) => {
        try {
          return await host.planDelete(params.serverId, context.signal);
        } catch (error) {
          throw toDeletePlanError(error);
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
        const revision2 = 'revision' in params ? params : undefined;
        try {
          await host.deleteServer(
            params.serverId,
            context.signal,
            revision2?.precondition,
            revision2?.scopeFence,
          );
          return {};
        } catch (error) {
          throw toDeleteError(error, revision2?.revision);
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
            boundCloudAccountId(context),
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
            boundCloudAccountId(context),
          );
        } catch (error) {
          throw toProbeError(error);
        }
      },
    },
  };
}
