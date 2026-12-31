import type { DaemonWorkspaceContextStore } from '@canopy/core-runtime/node/workspace/daemon-workspace-context';
import {
  installedItemSetStatusHandlers,
  installedItemStatusHandlers,
  type InstalledItemIntentDocument,
  type InstalledItemPreferenceReader,
} from './installed-item-status';
import {
  createOrganizationLayerHandlers,
  type OrganizationWorkspaceReader,
} from './organization-layer';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import {
  CanopyOperationError,
  defineRuntimeModule,
  type PlatformSecureFileServices,
  type CanopyHandlerContext,
  type RuntimeModule,
} from '@canopy/core-runtime';
import {
  createCoreMcpCuratedCatalogService,
  type CoreMcpCuratedCatalogService,
} from '@canopy/core-runtime/node/catalog/mcp-curated-catalog';
import {
  createCoreCatalogMcpCuratedEventHub,
  createCoreCatalogMcpCuratedHandlers,
} from '@canopy/core-runtime/node/catalog/mcp-curated-handlers';
import { createCoreRemoteImageCache } from '@canopy/core-runtime/node/catalog/mcp-remote-image-cache';
import {
  createDaemonMcpRemovalHost,
  type DaemonMcpRemovalPreferences,
} from '@canopy/core-runtime/node/catalog/mcp-removal-core';
import type { McpServerDiskRepository } from '@canopy/core-runtime/node/catalog/mcp-servers';
import {
  createCoreMcpRemovalHandlers,
  type CoreMcpRemovalHost,
} from '@canopy/core-runtime/node/catalog/mcp-removal-handlers';
import {
  assertExpectedCloudAccount,
  type DaemonCloudEndpoint,
} from '@canopy/core-runtime/node/cloud-account/daemon';
import { CanopyTransportError } from '@canopy/core-transport';
import { connectCanopyHttp } from '@canopy/core-transport/http';
import { isCanopyLostReply } from '@canopy/core-transport/lost-reply';
import {
  ORGANIZATION_LAYER_PEER_GRANT,
  CORE_CATALOG_INSTALLED_ITEM_INSTRUCTIONS,
  CORE_CATALOG_INSTALLED_ITEM_QUERIES,
  CORE_CATALOG_ORGANIZATION_LAYER_QUERIES,
  CORE_CATALOG_ORGANIZATION_LAYER_INSTRUCTIONS,
  CATALOG_RECOMMENDED_CONNECTORS_USE_HERE_ACCOUNT_MCP_REFS_REVISION,
  CORE_CATALOG_CAPABILITY_SETUP_INSTRUCTION_DEFINITIONS,
  CORE_CATALOG_MCP_CURATED_INSTRUCTION_DEFINITIONS,
  CORE_CATALOG_MCP_CURATED_QUERY_DEFINITIONS,
  CORE_CATALOG_MCP_CURATED_STREAM_DEFINITIONS,
  CORE_CATALOG_MCP_REMOVAL_DAEMON_INSTRUCTION_DEFINITIONS,
  CORE_CATALOG_MCP_REMOVAL_INSTRUCTION_DEFINITIONS,
  CORE_CATALOG_MCP_REMOVAL_QUERY_DEFINITIONS,
  CORE_CATALOG_MCP_REMOVAL_SCHEMA_REVISIONS,
  CORE_CATALOG_RECOMMENDED_CONNECTORS_INSTRUCTION_DEFINITIONS,
  CORE_CATALOG_RECOMMENDED_CONNECTORS_QUERY_DEFINITIONS,
  CatalogRecommendedConnectorsDismissResultSchema,
  CatalogRecommendedConnectorsListResultSchema,
  CatalogSuggestedBotsHideResultSchema,
  CanopyErrorPayloadSchema,
  type CanopyErrorPayload,
  type CanopyOperationName,
  type CanopyRetryDirective,
  CoreRuntimeInitializeParamsSchema,
  type CatalogRecommendedConnectorsDismissResult,
  type CatalogRecommendedConnectorsListResult,
  type CatalogRecommendedConnectorsUseHereParams,
  type CatalogRecommendedConnectorsUseHereResult,
  type CatalogSuggestedBotsHideParams,
  type CatalogSuggestedBotsHideResult,
  CoreWorkspacePluginsUpdateParamsSchema,
  type CoreWorkspacePluginsUpdateParams,
  VAULT_LEASE_REFUSALS,
} from '@canopy/protocol/canopy-core';
import {
  CAPABILITY_SETUP_RELAY_INSTRUCTION_DEFINITIONS,
  CAPABILITY_SETUP_RELAY_QUERY_DEFINITIONS,
  createCapabilitySetupRelayHandlers,
  type CapabilitySetupRelay,
} from './catalog-capability-setup';
import {
  createDaemonMcpServerRepository,
  createDaemonPendingUninstallServerIdsReader,
} from './mcp-servers';

const WEB_CORE_CONNECTIONS_PATH = '/api/cloud/core/connections';
const CONNECTION_TOKEN_PREFIX = 'cwc_';
const CLOUD_REQUEST_TIMEOUT_MS = 15_000;
const WEB_CORE_CALL_TIMEOUT_MS = 30_000;
export const WEB_CORE_TEARDOWN_TIMEOUT_MS = 5_000;
const WEB_CORE_PROTOCOL_VERSIONS = [1];
const SAFE_PROJECT_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,255}$/;
const PRE_EFFECT_CODE = /\.(?:hostUnattached|accountMismatch)$/;

const AMBIGUOUS_KEYED_WRITE_REPLY: CanopyErrorPayload = {
  kind: 'unavailable',
  message: 'The hosted service refused the write with an ambiguous reply.',
  details: { outcome: 'unknown' },
  retry: { kind: 'same_idempotency_key' },
};

function isControlPlaneLeaseRefusal(payload: CanopyErrorPayload): boolean {
  return VAULT_LEASE_REFUSALS.some(
    ({ kind, message }) => payload.kind === kind && payload.message === message,
  );
}

function hasUntrustedNotSentOutcome(payload: CanopyErrorPayload): boolean {
  return isRecord(payload.details) && payload.details.outcome === 'not_sent';
}

export const DAEMON_RECOMMENDED_CONNECTORS_PEER_GRANT =
  ORGANIZATION_LAYER_PEER_GRANT;

export const CORE_CATALOG_MCP_CURATED_OPERATIONS: readonly string[] = [
  ...Object.keys(CORE_CATALOG_MCP_CURATED_QUERY_DEFINITIONS),
  ...Object.keys(CORE_CATALOG_MCP_CURATED_INSTRUCTION_DEFINITIONS),
  ...Object.keys(CORE_CATALOG_MCP_CURATED_STREAM_DEFINITIONS),
  ...Object.keys(CORE_CATALOG_MCP_REMOVAL_QUERY_DEFINITIONS),
  ...Object.keys(CORE_CATALOG_MCP_REMOVAL_INSTRUCTION_DEFINITIONS),
  ...Object.keys(CORE_CATALOG_MCP_REMOVAL_DAEMON_INSTRUCTION_DEFINITIONS),
  'core.catalog.recommendedConnectors.list',
  'core.catalog.recommendedConnectors.dismiss',
  'core.catalog.suggestedBots.hide',
  ...Object.keys(CORE_CATALOG_INSTALLED_ITEM_QUERIES),
  ...Object.keys(CORE_CATALOG_INSTALLED_ITEM_INSTRUCTIONS),
  ...Object.keys(CORE_CATALOG_ORGANIZATION_LAYER_QUERIES),
  ...Object.keys(CORE_CATALOG_ORGANIZATION_LAYER_INSTRUCTIONS),
  ...Object.keys(CAPABILITY_SETUP_RELAY_QUERY_DEFINITIONS),
  ...Object.keys(CAPABILITY_SETUP_RELAY_INSTRUCTION_DEFINITIONS),
];

export interface DaemonCatalogCloudFence {
  readonly credentialGeneration: number;
  readonly signal: AbortSignal;
  revalidate(): Promise<boolean>;
  release(): void;
}

export interface DaemonCatalogCloudCredentials {
  readonly apiKey: string;
  readonly accountId: string;
  readonly fence?: DaemonCatalogCloudFence;
}

const fenceHolds = new WeakMap<DaemonCatalogCloudFence, Promise<unknown>>();

function holdFenceFor(
  fence: DaemonCatalogCloudFence,
  pending: Promise<unknown>,
): void {
  const settled = pending.then(
    () => undefined,
    () => undefined,
  );
  const held = fenceHolds.get(fence);
  fenceHolds.set(fence, held ? Promise.all([held, settled]) : settled);
}

function releaseFence(fence: DaemonCatalogCloudFence | undefined): void {
  if (!fence) return;
  const held = fenceHolds.get(fence);
  if (!held) {
    fence.release();
    return;
  }
  void held.finally(() => fence.release());
}
export { callWebCoreJsonRpc, keyedLostReplyPayload, releaseFence };

function custodyChanged(dispatched: boolean): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'unauthenticated',
    message: 'The cloud account changed during the call.',
    ...(dispatched ? { details: { outcome: 'unknown' } } : {}),
    retry: { kind: 'never' },
  });
}

export interface DaemonCatalogMcpCuratedOptions {
  readonly installedItemPreferences?: InstalledItemPreferenceReader;
  readonly installedItemIntent?: () => InstalledItemIntentDocument | undefined;
  readonly workspaceContext?: Pick<DaemonWorkspaceContextStore, 'hold'>;
  readonly organizationWorkspace?: OrganizationWorkspaceReader;
  readonly dataRoot: string;
  readonly secureFiles: PlatformSecureFileServices;
  readonly cloud: DaemonCloudEndpoint | null;
  readonly readCloudCredentials?: () => Promise<DaemonCatalogCloudCredentials | null>;
  readonly fetch?: typeof fetch;
  readonly buildVersion?: string;
  readonly webCoreTeardownTimeoutMs?: number;
  readonly useRecommendedConnectorHere?: (
    params: CatalogRecommendedConnectorsUseHereParams,
    context: CanopyHandlerContext,
  ) => Promise<CatalogRecommendedConnectorsUseHereResult>;
  readonly useHereResolvesAccountMcpRefs?: boolean;
  readonly mcpServerRepository?: McpServerDiskRepository;
  readonly removalPreferences?: () => DaemonMcpRemovalPreferences | undefined;
  readonly onMcpServerCustody?: (serverId: string) => void;
  readonly clearMcpServerCredentials?: (serverId: string) => Promise<void>;
  readonly onMcpRemovalHost?: (host: CoreMcpRemovalHost) => void;
  readonly curatedCatalog?: CoreMcpCuratedCatalogService;
  readonly onOrganizationSetupWrite?: () => void;
}

type PluginsUpdateOutcome = {
  readonly written: boolean;
  readonly skipped?: 'alreadySelected' | 'ownerChanged' | 'unresolvedSelection';
};
type PluginsUpdate = (
  params: CoreWorkspacePluginsUpdateParams,
  context: CanopyHandlerContext,
) => PluginsUpdateOutcome | Promise<PluginsUpdateOutcome>;

function useHereError(error: unknown): unknown {
  if (!(error instanceof CanopyOperationError)) return error;
  const { kind, message, details, retry } = error.payload;
  return new CanopyOperationError(
    {
      kind,
      message,
      ...(kind === 'not_found' && {
        code: 'core.catalog.recommendedConnectors.notFound',
      }),
      ...(details !== undefined && { details }),
      retry:
        retry.kind === 'same_idempotency_key'
          ? { kind: 'same_request' }
          : retry,
    },
    error,
  );
}

export function createDaemonRecommendedConnectorUseHere(
  updatePlugins: PluginsUpdate,
): NonNullable<DaemonCatalogMcpCuratedOptions['useRecommendedConnectorHere']> {
  return async (params, context) => {
    const { pluginDefaultsPreimage, expectedCloudAccountId } = context.metadata;
    if (pluginDefaultsPreimage === undefined)
      throw new CanopyOperationError({
        kind: 'invalid_argument',
        message:
          "Couldn't add this connector because the project's chats weren't prepared. Try again.",
        retry: { kind: 'never' },
      });
    const idempotencyKey = randomUUID();
    const nested = CoreWorkspacePluginsUpdateParamsSchema.safeParse({
      workspaceId: params.projectId,
      change: {
        kind: 'addMcpAccount',
        ref: params.ref,
        replaceConfigIds: params.replaceConfigIds,
        onlyIfNoneSelected: true,
        expectedOwner: params.expectedOwner,
      },
      _meta: {
        idempotencyKey,
        pluginDefaultsPreimage,
        ...(expectedCloudAccountId !== undefined && { expectedCloudAccountId }),
      },
    });
    if (!nested.success)
      throw new CanopyOperationError({
        kind: 'invalid_argument',
        message: 'Invalid project id.',
        retry: { kind: 'never' },
      });
    let updated: PluginsUpdateOutcome;
    try {
      updated = await updatePlugins(nested.data, {
        ...context,
        metadata: {
          ...context.metadata,
          idempotencyKey,
          pluginDefaultsPreimage,
        },
      });
    } catch (error) {
      throw useHereError(error);
    }
    return {
      outcome:
        updated.skipped === 'ownerChanged'
          ? 'excluded'
          : updated.skipped === 'unresolvedSelection'
            ? 'unresolved'
            : updated.skipped === 'alreadySelected'
              ? 'skipped'
              : updated.written
                ? 'added'
                : 'unchanged',
    };
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

type PreEffectHostUnattachedCode =
  | 'core.catalog.capabilitySetup.hostUnattached'
  | 'core.catalog.recommendedConnectors.hostUnattached'
  | 'core.catalog.suggestedBots.hostUnattached';

function capabilityUnavailable(
  message: string,
  code: PreEffectHostUnattachedCode = 'core.catalog.recommendedConnectors.hostUnattached',
): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'capability_unavailable',
    code,
    message,
    retry: { kind: 'never' },
  });
}

async function callWebCoreJsonRpc(options: {
  readonly cloud: DaemonCloudEndpoint;
  readonly credentials: DaemonCatalogCloudCredentials;
  readonly method: CanopyOperationName;
  readonly params: Record<string, unknown>;
  readonly fetcher: typeof fetch;
  readonly teardownTimeoutMs: number;
  readonly clientVersion: string;
  readonly notOfferedCode?: PreEffectHostUnattachedCode;
  readonly idempotency: 'keyed' | 'none';
  readonly onDispatch?: () => void;
  readonly probe?: boolean;
  readonly clientName?: string;
  readonly timeoutMs?: number;
  readonly normalizeHostedSpoofs?: boolean;
}): Promise<unknown> {
  const { cloud, credentials, method, params, fetcher, clientVersion } =
    options;
  const origin = new URL(cloud.baseUrl).origin;
  const fence = credentials.fence;
  const deadline = AbortSignal.timeout(
    options.timeoutMs ?? WEB_CORE_CALL_TIMEOUT_MS,
  );
  const signal = fence ? AbortSignal.any([deadline, fence.signal]) : deadline;
  let dispatched = false;
  const assertCurrent = (): void => {
    if (fence?.signal.aborted) throw custodyChanged(dispatched);
  };
  let connectionToken: string | null = null;

  const authedFetch = async (
    path: string,
    init: RequestInit = {},
  ): Promise<Response> => {
    assertCurrent();
    const httpMethod = (init.method ?? 'GET').toUpperCase();
    const isOpen = httpMethod === 'POST' && path === WEB_CORE_CONNECTIONS_PATH;
    const isTeardown =
      httpMethod === 'DELETE' &&
      path.startsWith(`${WEB_CORE_CONNECTIONS_PATH}/`);
    const legSignal = isTeardown
      ? fence
        ? AbortSignal.any([
            AbortSignal.timeout(options.teardownTimeoutMs),
            fence.signal,
          ])
        : AbortSignal.timeout(options.teardownTimeoutMs)
      : signal;
    const token = isOpen ? credentials.apiKey : connectionToken;
    if (token === null) {
      throw new CanopyOperationError({
        kind: 'unauthenticated',
        message: 'The cloud session ended.',
        retry: { kind: 'never' },
      });
    }
    const headers = new Headers(init.headers);
    headers.set('authorization', `Bearer ${token}`);
    if (httpMethod !== 'GET') headers.set('origin', origin);
    const sent = fetcher(new URL(path, origin), {
      ...init,
      method: httpMethod,
      headers,
      redirect: 'error',
      signal: init.signal
        ? AbortSignal.any([init.signal, legSignal])
        : legSignal,
    });
    if (isTeardown && fence) holdFenceFor(fence, sent);
    const response = await sent;
    if (!isOpen || !response.ok) return response;
    const body: unknown = await response.json();
    const connectionId = isRecord(body) ? body.connectionId : undefined;
    const nextToken = isRecord(body) ? body.connectionToken : undefined;
    if (
      typeof nextToken !== 'string' ||
      !nextToken.startsWith(CONNECTION_TOKEN_PREFIX)
    ) {
      throw new CanopyOperationError({
        kind: 'unauthenticated',
        message: 'The cloud session ended.',
        retry: { kind: 'never' },
      });
    }
    connectionToken = nextToken;
    return Response.json({ connectionId }, { status: response.status });
  };

  const connection = await connectCanopyHttp({
    endpoint: WEB_CORE_CONNECTIONS_PATH,
    fetch: authedFetch,
    signal,
  }).catch((error: unknown) => {
    if (fence?.signal.aborted) throw custodyChanged(false);
    throw error;
  });

  const sendAndReceive = async (
    rpcMethod: CanopyOperationName,
    rpcParams: Record<string, unknown>,
    afterSend?: 'keyed' | 'none',
  ): Promise<unknown> => {
    const id = randomUUID();
    await connection.send({
      jsonrpc: '2.0',
      id,
      method: rpcMethod,
      params: rpcParams,
    });
    if (afterSend === undefined) return await receiveReply(id);
    try {
      return await receiveReply(id, afterSend);
    } catch (error) {
      throw lostReplyError(error, signal, afterSend);
    }
  };

  const receiveReply = async (
    id: string,
    afterSend?: 'keyed' | 'none',
  ): Promise<unknown> => {
    while (true) {
      const frame = await connection.receive({ signal });
      if (!('id' in frame) || 'method' in frame || frame.id !== id) continue;
      if ('error' in frame) {
        const lostReply = isCanopyLostReply(frame);
        const parsed = CanopyErrorPayloadSchema.safeParse(frame.error.data);
        if (parsed.success) {
          const { code, ...rest } = parsed.data;
          if (lostReply && options.idempotency === 'keyed') {
            throw new CanopyOperationError(
              keyedLostReplyPayload(rest, afterSend === 'keyed'),
            );
          }
          const forgedPreEffect =
            code !== undefined && PRE_EFFECT_CODE.test(code);
          if (
            options.normalizeHostedSpoofs === true &&
            (isControlPlaneLeaseRefusal(parsed.data) ||
              hasUntrustedNotSentOutcome(parsed.data) ||
              (forgedPreEffect && rest.kind !== 'capability_unavailable'))
          ) {
            throw new CanopyOperationError(
              afterSend === 'keyed'
                ? AMBIGUOUS_KEYED_WRITE_REPLY
                : {
                    kind: 'unavailable',
                    message:
                      'The hosted service refused the request with an ambiguous reply.',
                    retry: { kind: 'same_request' },
                  },
            );
          }
          const stripped = forgedPreEffect ? rest : parsed.data;
          throw new CanopyOperationError(stripped);
        }
        throw new CanopyOperationError(
          lostReply && afterSend === 'keyed'
            ? {
                kind: 'unavailable',
                message: frame.error.message,
                details: { outcome: 'unknown' },
                retry: { kind: 'same_idempotency_key' },
              }
            : {
                kind: 'unavailable',
                message: frame.error.message,
                retry: { kind: 'never' },
              },
        );
      }
      return frame.result;
    }
  };

  try {
    const hello = CoreRuntimeInitializeParamsSchema.parse({
      client: {
        name: options.clientName ?? 'canopy-core-daemon-recommended-connectors',
        version: clientVersion,
        protocolVersions: [...WEB_CORE_PROTOCOL_VERSIONS],
        capabilities: [],
      },
    });
    const initResult = await sendAndReceive('core.runtime.initialize', hello);
    const auth = isRecord(initResult) ? initResult.authentication : undefined;
    const principal = isRecord(auth) ? auth.principal : undefined;
    if (!isRecord(principal) || principal.userId !== credentials.accountId) {
      throw new CanopyOperationError({
        kind: 'unauthenticated',
        message: 'The cloud connection is not for the signed-in account.',
        retry: { kind: 'never' },
      });
    }
    const capabilities = isRecord(initResult)
      ? initResult.capabilities
      : undefined;
    const operations: unknown[] =
      isRecord(capabilities) && Array.isArray(capabilities.operations)
        ? capabilities.operations
        : [];
    if (options.probe) {
      assertCurrent();
      return operations.includes(method);
    }
    if (!operations.includes(method)) {
      throw capabilityUnavailable(
        `The web core does not serve ${method}.`,
        options.notOfferedCode,
      );
    }
    assertCurrent();
    if (fence && !(await fence.revalidate())) throw custodyChanged(false);
    assertCurrent();
    dispatched = true;
    options.onDispatch?.();
    const result = await sendAndReceive(method, params, options.idempotency);
    assertCurrent();
    if (fence && !(await fence.revalidate())) throw custodyChanged(true);
    assertCurrent();
    return result;
  } catch (error) {
    if (fence?.signal.aborted) throw custodyChanged(dispatched);
    throw error;
  } finally {
    connection.close();
  }
}

function keyedLostReplyPayload(
  payload: Omit<CanopyErrorPayload, 'code'>,
  afterSend: boolean,
): CanopyErrorPayload {
  const retry: CanopyRetryDirective =
    payload.retry.kind === 'same_request'
      ? payload.retry.delayMs !== undefined
        ? { kind: 'same_idempotency_key', delayMs: payload.retry.delayMs }
        : { kind: 'same_idempotency_key' }
      : payload.retry;
  return {
    ...payload,
    ...(afterSend
      ? { details: payload.details ?? { outcome: 'unknown' } }
      : {}),
    retry,
  };
}

function lostReplyError(
  error: unknown,
  signal: AbortSignal,
  idempotency: 'keyed' | 'none',
): unknown {
  if (!(error instanceof CanopyTransportError)) return error;
  const kind = signal.aborted ? 'deadline_exceeded' : 'unavailable';
  if (idempotency === 'keyed')
    return new CanopyOperationError({
      kind,
      message:
        'The web core may have applied the request; retry it with the same idempotency key.',
      details: { outcome: 'unknown' },
      retry: { kind: 'same_idempotency_key' },
    });
  return new CanopyOperationError(
    signal.aborted
      ? {
          kind,
          message: 'The web core did not answer in time.',
          retry: { kind: 'same_request' },
        }
      : error.payload,
    error,
  );
}

function daemonCatalogFetch(
  options: Pick<DaemonCatalogMcpCuratedOptions, 'fetch'>,
): typeof fetch {
  return options.fetch ?? globalThis.fetch;
}

export function createDaemonCuratedMcpCatalog(
  options: Pick<DaemonCatalogMcpCuratedOptions, 'dataRoot' | 'cloud' | 'fetch'>,
): CoreMcpCuratedCatalogService {
  const fetcher = daemonCatalogFetch(options);
  return createCoreMcpCuratedCatalogService({
    dataRoot: options.dataRoot,
    fetchRawCatalog: async (): Promise<unknown> => {
      if (!options.cloud) return null;
      const headers = new Headers({ Accept: 'application/json' });
      const response = await fetcher(
        `${options.cloud.baseUrl}/api/v1/mcp-servers/curated`,
        {
          method: 'GET',
          headers,
          redirect: 'error',
          signal: AbortSignal.timeout(CLOUD_REQUEST_TIMEOUT_MS),
        },
      );
      if (!response.ok) {
        await response.body?.cancel().catch(() => undefined);
        return null;
      }
      return response.json();
    },
  });
}

export function createDaemonCatalogMcpCurated(
  options: DaemonCatalogMcpCuratedOptions,
): RuntimeModule {
  const fetcher = daemonCatalogFetch(options);
  const teardownTimeoutMs =
    options.webCoreTeardownTimeoutMs ?? WEB_CORE_TEARDOWN_TIMEOUT_MS;
  const events = createCoreCatalogMcpCuratedEventHub();

  const curatedCatalog =
    options.curatedCatalog ?? createDaemonCuratedMcpCatalog(options);

  const remoteImages = createCoreRemoteImageCache({
    diskCacheDir: join(options.dataRoot, 'remote-image-cache'),
  });

  const readPendingUninstallServerIds =
    createDaemonPendingUninstallServerIdsReader(options.dataRoot);

  const removalHost = createDaemonMcpRemovalHost({
    repository:
      options.mcpServerRepository ??
      createDaemonMcpServerRepository(options.dataRoot, {
        secureFiles: options.secureFiles,
        curatedCatalog,
      }),
    readPendingUninstallServerIds,
    ...(options.removalPreferences && {
      preferences: options.removalPreferences,
    }),
    ...(options.onMcpServerCustody && {
      onCustody: options.onMcpServerCustody,
    }),
    ...(options.clearMcpServerCredentials && {
      clearCredentials: options.clearMcpServerCredentials,
    }),
  });
  options.onMcpRemovalHost?.(removalHost);
  const removalHandlers = createCoreMcpRemovalHandlers(removalHost);

  const requireCloudCredentials = async (
    code?: PreEffectHostUnattachedCode,
  ): Promise<{
    cloud: DaemonCloudEndpoint;
    credentials: DaemonCatalogCloudCredentials;
  }> => {
    if (!options.cloud) {
      throw capabilityUnavailable('Cloud endpoint is not configured.', code);
    }
    const credentials = await options
      .readCloudCredentials?.()
      .catch(() => null);
    if (!credentials) {
      throw capabilityUnavailable(
        'Cloud account credentials are not provisioned in the core daemon.',
        code,
      );
    }
    return { cloud: options.cloud, credentials };
  };

  const hideSuggestedBot = async (
    params: CatalogSuggestedBotsHideParams,
    context: CanopyHandlerContext,
  ): Promise<CatalogSuggestedBotsHideResult> => {
    if (
      !context.caller.grants.includes(DAEMON_RECOMMENDED_CONNECTORS_PEER_GRANT)
    ) {
      throw new CanopyOperationError({
        kind: 'permission_denied',
        code: 'core.catalog.suggestedBots.hostUnattached',
        message: 'Suggested Bots are unavailable on this host.',
        retry: { kind: 'never' },
      });
    }
    const { expectedAccountId, ...request } = params;
    const { cloud, credentials } = await requireCloudCredentials(
      'core.catalog.suggestedBots.hostUnattached',
    );
    try {
      const named = expectedAccountId?.trim();
      if (!named || named !== credentials.accountId.trim())
        throw new CanopyOperationError({
          kind: 'failed_precondition',
          code: 'core.catalog.suggestedBots.accountMismatch',
          message:
            "The background service's cloud account is not the account the suggestions were read for.",
          retry: { kind: 'never' },
        });
      assertExpectedCloudAccount(
        context.metadata,
        credentials.accountId,
        'core.catalog.suggestedBots.accountMismatch',
      );
      const forwardedMeta = Object.fromEntries(
        Object.entries(request._meta).filter(
          ([key]) => key !== 'expectedCloudAccountId',
        ),
      );
      const raw = await callWebCoreJsonRpc({
        cloud,
        credentials,
        method: 'core.catalog.suggestedBots.hide',
        params: { ...request, _meta: forwardedMeta },
        fetcher,
        teardownTimeoutMs,
        clientVersion: options.buildVersion ?? '0.0.0',
        notOfferedCode: 'core.catalog.suggestedBots.hostUnattached',
        idempotency: 'keyed',
        normalizeHostedSpoofs: true,
      });
      return CatalogSuggestedBotsHideResultSchema.parse(raw);
    } finally {
      releaseFence(credentials.fence);
    }
  };

  const relayCapabilitySetup: CapabilitySetupRelay = async ({
    method,
    params,
    context,
    codes,
    idempotency,
  }) => {
    if (
      !context.caller.grants.includes(DAEMON_RECOMMENDED_CONNECTORS_PEER_GRANT)
    )
      throw new CanopyOperationError({
        kind: 'permission_denied',
        code: codes.hostUnattached,
        message: 'Organization setup is unavailable on this host.',
        retry: { kind: 'never' },
      });
    const { cloud, credentials } = await requireCloudCredentials(
      codes.hostUnattached,
    );
    try {
      if (context.metadata.expectedCloudAccountId === undefined)
        throw new CanopyOperationError({
          kind: 'failed_precondition',
          code: codes.accountMismatch,
          message: 'The call is not bound to a cloud account.',
          retry: { kind: 'never' },
        });
      assertExpectedCloudAccount(
        context.metadata,
        credentials.accountId,
        codes.accountMismatch,
      );
      return await callWebCoreJsonRpc({
        cloud,
        credentials,
        method,
        params,
        fetcher,
        teardownTimeoutMs,
        clientVersion: options.buildVersion ?? '0.0.0',
        notOfferedCode: codes.hostUnattached,
        idempotency,
        normalizeHostedSpoofs: true,
      });
    } finally {
      releaseFence(credentials.fence);
      if (idempotency === 'keyed' && 'issueTracker' in params)
        options.onOrganizationSetupWrite?.();
    }
  };
  const capabilitySetupHandlers =
    createCapabilitySetupRelayHandlers(relayCapabilitySetup);

  const organizationLayer = createOrganizationLayerHandlers(
    options,
    DAEMON_RECOMMENDED_CONNECTORS_PEER_GRANT,
    relayCapabilitySetup,
  );
  const curatedHandlers = createCoreCatalogMcpCuratedHandlers({
    listCurated: () => curatedCatalog.list(),
    refreshCurated: () => curatedCatalog.refresh(),
    resolveRemoteImage: async ({ url, enhanced }) => ({
      dataUrl: await remoteImages.resolve(url, enhanced === true),
    }),
    listRecommendedConnectors: async (
      params,
      context,
    ): Promise<CatalogRecommendedConnectorsListResult> => {
      if (
        !context.caller.grants.includes(
          DAEMON_RECOMMENDED_CONNECTORS_PEER_GRANT,
        )
      ) {
        throw new CanopyOperationError({
          kind: 'permission_denied',
          code: 'core.catalog.recommendedConnectors.hostUnattached',
          message: 'Recommended connectors are unavailable on this host.',
          retry: { kind: 'never' },
        });
      }
      const { cloud, credentials } = await requireCloudCredentials();
      try {
        assertExpectedCloudAccount(
          context.metadata,
          credentials.accountId,
          'core.catalog.recommendedConnectors.accountMismatch',
        );
        const raw = await callWebCoreJsonRpc({
          cloud,
          credentials,
          method: 'core.catalog.recommendedConnectors.list',
          params,
          fetcher,
          teardownTimeoutMs,
          clientVersion: options.buildVersion ?? '0.0.0',
          idempotency: 'none',
          normalizeHostedSpoofs: true,
        });
        return CatalogRecommendedConnectorsListResultSchema.parse(raw);
      } finally {
        releaseFence(credentials.fence);
      }
    },
    dismissRecommendedConnector: async (
      params,
      context,
    ): Promise<CatalogRecommendedConnectorsDismissResult> => {
      const { cloud, credentials } = await requireCloudCredentials();
      try {
        assertExpectedCloudAccount(
          context.metadata,
          credentials.accountId,
          'core.catalog.recommendedConnectors.accountMismatch',
        );
        const forwardedMeta = Object.fromEntries(
          Object.entries(params._meta).filter(
            ([key]) => key !== 'expectedCloudAccountId',
          ),
        );
        const raw = await callWebCoreJsonRpc({
          cloud,
          credentials,
          method: 'core.catalog.recommendedConnectors.dismiss',
          params: { ...params, _meta: forwardedMeta },
          fetcher,
          teardownTimeoutMs,
          clientVersion: options.buildVersion ?? '0.0.0',
          idempotency: 'keyed',
          normalizeHostedSpoofs: true,
        });
        return CatalogRecommendedConnectorsDismissResultSchema.parse(raw);
      } finally {
        releaseFence(credentials.fence);
      }
    },
    useRecommendedConnectorHere: async (params, context) => {
      if (
        !context.caller.grants.includes(
          DAEMON_RECOMMENDED_CONNECTORS_PEER_GRANT,
        )
      ) {
        throw new CanopyOperationError({
          kind: 'permission_denied',
          code: 'core.catalog.recommendedConnectors.hostUnattached',
          message: 'Recommended connectors are unavailable on this host.',
          retry: { kind: 'never' },
        });
      }
      if (!SAFE_PROJECT_ID_RE.test(params.projectId)) {
        throw new CanopyOperationError({
          kind: 'invalid_argument',
          message: 'Invalid project id.',
          retry: { kind: 'never' },
        });
      }
      if (!options.useRecommendedConnectorHere) {
        throw capabilityUnavailable(
          'Workspace plugin updates for recommended connectors are not available on this host.',
        );
      }
      return options.useRecommendedConnectorHere(params, context);
    },
    events,
  });

  return defineRuntimeModule({
    name: 'core.catalog.mcpCurated',
    plane: 'core',
    definitions: {
      queries: {
        ...CORE_CATALOG_MCP_CURATED_QUERY_DEFINITIONS,
        ...CORE_CATALOG_MCP_REMOVAL_QUERY_DEFINITIONS,
        'core.catalog.recommendedConnectors.list':
          CORE_CATALOG_RECOMMENDED_CONNECTORS_QUERY_DEFINITIONS[
            'core.catalog.recommendedConnectors.list'
          ],
        ...CORE_CATALOG_INSTALLED_ITEM_QUERIES,
        ...CORE_CATALOG_ORGANIZATION_LAYER_QUERIES,
        ...CAPABILITY_SETUP_RELAY_QUERY_DEFINITIONS,
      },
      instructions: {
        ...CORE_CATALOG_MCP_CURATED_INSTRUCTION_DEFINITIONS,
        'core.catalog.recommendedConnectors.dismiss':
          CORE_CATALOG_RECOMMENDED_CONNECTORS_INSTRUCTION_DEFINITIONS[
            'core.catalog.recommendedConnectors.dismiss'
          ],
        'core.catalog.suggestedBots.hide':
          CORE_CATALOG_CAPABILITY_SETUP_INSTRUCTION_DEFINITIONS[
            'core.catalog.suggestedBots.hide'
          ],
        ...CORE_CATALOG_ORGANIZATION_LAYER_INSTRUCTIONS,
        ...CORE_CATALOG_INSTALLED_ITEM_INSTRUCTIONS,
        ...CAPABILITY_SETUP_RELAY_INSTRUCTION_DEFINITIONS,
        ...CORE_CATALOG_MCP_REMOVAL_INSTRUCTION_DEFINITIONS,
        ...CORE_CATALOG_MCP_REMOVAL_DAEMON_INSTRUCTION_DEFINITIONS,
      },
      streams: CORE_CATALOG_MCP_CURATED_STREAM_DEFINITIONS,
    },
    handlers: {
      queries: {
        ...curatedHandlers.queries,
        ...removalHandlers.queries,
        ...installedItemStatusHandlers(options.installedItemPreferences),
        ...organizationLayer.queries,
        ...capabilitySetupHandlers.queries,
      },
      instructions: {
        ...curatedHandlers.instructions,
        'core.catalog.suggestedBots.hide': hideSuggestedBot,
        ...organizationLayer.instructions,
        ...capabilitySetupHandlers.instructions,
        ...removalHandlers.instructions,
        ...removalHandlers.daemonInstructions,
        ...installedItemSetStatusHandlers({
          preferences: () => options.installedItemIntent?.(),
          workspaceContext: options.workspaceContext,
        }),
      },
      streams: curatedHandlers.streams,
    },
    schemaRevisions: {
      ...CORE_CATALOG_MCP_REMOVAL_SCHEMA_REVISIONS,
      'core.catalog.recommendedConnectors.dismiss': 2,
      'core.catalog.suggestedBots.hide': 2,
      'core.catalog.organizationDefaults.update': 2,
      'core.catalog.projectSetup.update': 2,
      'core.catalog.recommendedConnectors.projects.update': 2,
      ...(options.useRecommendedConnectorHere &&
        options.useHereResolvesAccountMcpRefs === true && {
          'core.catalog.recommendedConnectors.useHere':
            CATALOG_RECOMMENDED_CONNECTORS_USE_HERE_ACCOUNT_MCP_REFS_REVISION,
        }),
    },
  });
}
