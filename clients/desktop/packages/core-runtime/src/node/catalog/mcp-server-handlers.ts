import {
  CatalogMcpServerIndexListRevision1ResultSchema,
  CORE_CATALOG_MCP_SERVER_DELETE_REVISION,
  CORE_CATALOG_MCP_SERVER_STATUS_ACCOUNT_REVISION,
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
  type CatalogMcpServerHealthReport,
  type CatalogMcpServerIndexListResult,
  type CatalogMcpServerSaveParams,
  type CatalogMcpServerStatusListEntry,
  type CatalogMcpServerStatusListResult,
  type CatalogMcpServerTestConnectionResult,
  type CatalogMcpServerToolsCacheEntry,
  type CatalogMcpServerTransportDigestGetResult,
  type McpAccountReauthReport,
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
import { McpOAuthAttachUnavailableError } from '../mcp-oauth/errors';
import {
  McpConfigNotFoundError,
  McpConfigStateError,
  McpCuratedTransitionError,
  McpPublicationUncertainError,
  McpRemovalRefusedError,
  McpServerSecretsUnavailableError,
  McpServerUnlinkError,
} from './mcp-server-repository';
import { McpStoredSecretError } from './mcp-server-security';
import {
  MCP_SERVER_PROBE_SECRETS_UNAVAILABLE_REPAIR,
  MCP_SERVER_SECRETS_UNAVAILABLE_REPAIR,
} from '../execution-secrets/errors';
import {
  MCP_ACCOUNT_PROBE_SIGN_IN_MESSAGE,
  MCP_ACCOUNT_PROBE_UNAVAILABLE_MESSAGE,
  McpAccountProbeRefusedError,
} from './mcp-account-probe';

export interface CoreMcpServerHost {
  listStatuses(): Promise<CatalogMcpServerStatusListEntry[]>;
  listStatusesForAccount(options: {
    readonly expectedAccountId: string;
    readonly freshAccounts?: boolean;
    readonly reauth?: McpAccountReauthReport;
    readonly signal?: AbortSignal;
  }): Promise<CatalogMcpServerStatusListEntry[] | 'account_changed'>;
  recordReportedHealth(
    report: CatalogMcpServerHealthReport,
    expectedAccountId?: string,
  ): Promise<boolean>;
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
  transportDigest(
    serverId: string,
    configId: string,
    collation: string,
  ): Promise<CatalogMcpServerTransportDigestGetResult>;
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
  return new CanopyOperationError(
    {
      kind: 'unavailable',
      message: 'Could not read the MCP server to delete.',
      retry: { kind: 'same_request' },
    },
    error,
  );
}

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
  if (error instanceof McpAccountProbeRefusedError) {
    return accountRefusal(error.message, error, error.signInRequired);
  }
  if (error instanceof McpOAuthAttachUnavailableError) {
    return new CanopyOperationError(
      {
        kind: 'unavailable',
        code: 'core.catalog.mcpServer.oauthUnavailable',
        message: error.message,
        retry: { kind: 'same_request' },
      },
      error,
    );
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

function toProbeRunError(error: unknown): CanopyOperationError {
  if (error instanceof McpServerSecretsUnavailableError)
    return serverSecretsUnavailableError(
      error,
      MCP_SERVER_PROBE_SECRETS_UNAVAILABLE_REPAIR,
    );
  return toProbeError(error);
}

function serverSecretsUnavailableError(
  error: McpServerSecretsUnavailableError,
  repair: string,
): CanopyOperationError {
  return new CanopyOperationError(
    {
      kind: 'unavailable',
      code: 'core.catalog.mcpServer.serverSecretsUnavailable',
      message: repair,
      retry: { kind: 'never' },
    },
    error,
  );
}

function toTransportDigestError(error: unknown): CanopyOperationError {
  if (error instanceof CanopyOperationError) return error;
  if (error instanceof McpServerSecretsUnavailableError)
    return serverSecretsUnavailableError(
      error,
      MCP_SERVER_SECRETS_UNAVAILABLE_REPAIR,
    );
  if (error instanceof McpConfigNotFoundError) return toProbeError(error);
  if (error instanceof McpConfigStateError) return toReadError(error);
  return new CanopyOperationError(
    {
      kind: 'invalid_argument',
      message: "The MCP server file couldn't be read.",
      retry: { kind: 'never' },
    },
    error,
  );
}

function digestCollation(collation: string): string | undefined {
  try {
    if (Intl.getCanonicalLocales(collation).length !== 1) return undefined;
    return Intl.Collator.supportedLocalesOf([collation]).length
      ? collation
      : 'en';
  } catch {
    return undefined;
  }
}

function accountRefusal(
  message: string,
  cause?: unknown,
  signInRequired = false,
): CanopyOperationError {
  return new CanopyOperationError(
    {
      kind: 'failed_precondition',
      code: signInRequired
        ? 'core.catalog.mcpServer.accountSignInRequired'
        : 'core.catalog.mcpServer.accountUnavailable',
      message,
      retry: { kind: 'never' },
    },
    cause,
  );
}

function boundCloudAccountId(
  context: CanopyHandlerContext,
): string | undefined {
  if (!isDesktopPeerCaller(context.caller)) return undefined;
  return context.metadata?.expectedCloudAccountId?.trim() || undefined;
}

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
      'core.catalog.mcpServer.status.list': async (
        params,
        context,
      ): Promise<CatalogMcpServerStatusListResult> => {
        const expectedAccountId =
          params.revision === CORE_CATALOG_MCP_SERVER_STATUS_ACCOUNT_REVISION
            ? boundCloudAccountId(context)
            : undefined;
        try {
          if (expectedAccountId === undefined)
            return { statuses: await host.listStatuses() };
          const statuses = await host.listStatusesForAccount({
            expectedAccountId,
            ...(params.freshAccounts ? { freshAccounts: true } : {}),
            ...(params.reauth ? { reauth: params.reauth } : {}),
            signal: context.signal,
          });
          return statuses === 'account_changed'
            ? { statuses: [], accountChanged: true }
            : { statuses };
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
      'core.catalog.mcpServer.transportDigest.get': async (params) => {
        const collation = digestCollation(params.collation);
        if (collation === undefined)
          throw new CanopyOperationError({
            kind: 'invalid_argument',
            message: 'The collation is not a valid locale.',
            retry: { kind: 'never' },
          });
        try {
          return await host.transportDigest(
            params.serverId,
            params.configId,
            collation,
          );
        } catch (error) {
          throw toTransportDigestError(error);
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
          throw toProbeRunError(error);
        }
      },
      'core.catalog.mcpServer.health.report': async (params, context) => {
        const { _meta, ...report } = params;
        void _meta;
        return {
          recorded: await host.recordReportedHealth(
            report,
            boundCloudAccountId(context),
          ),
        };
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
          throw toProbeRunError(error);
        }
      },
    },
  };
}
