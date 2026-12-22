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
import { readFile } from 'node:fs/promises';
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
import { createCoreMcpRemovalHandlers } from '@canopy/core-runtime/node/catalog/mcp-removal-handlers';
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
import { readPreferencesEnvelopeRecord } from '@canopy/protocol/preferences';
import {
  CAPABILITY_SETUP_RELAY_INSTRUCTION_DEFINITIONS,
  CAPABILITY_SETUP_RELAY_QUERY_DEFINITIONS,
  createCapabilitySetupRelayHandlers,
  type CapabilitySetupRelay,
} from './catalog-capability-setup';
import { createDaemonMcpServerRepository } from './mcp-servers';

const WEB_CORE_CONNECTIONS_PATH = '/api/cloud/core/connections';
const CONNECTION_TOKEN_PREFIX = 'cwc_';
const CLOUD_REQUEST_TIMEOUT_MS = 15_000;
const WEB_CORE_CALL_TIMEOUT_MS = 30_000;
/**
 * The connection's teardown DELETE has its own bound (CAN-6997 follow-up):
 * it never inherits what is left of the exchange's deadline.
 */
export const WEB_CORE_TEARDOWN_TIMEOUT_MS = 5_000;
/**
 * The protocol versions this relay offers the hosted web core, which serves
 * version 1 (apps/web/src/lib/web-core/connections.ts PROTOCOL_VERSIONS).
 */
const WEB_CORE_PROTOCOL_VERSIONS = [1];
const SAFE_PROJECT_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,255}$/;
/** Codes a caller may treat as "nothing was sent" (CAN-9911). */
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

/**
 * Daemon-only peer marker grant admitting authenticated cloud reads for
 * `core.catalog.recommendedConnectors.list`. Granted solely to the launching
 * desktop's proven peer (`peer && window === null`), never to windows, CLI,
 * remote bridge, or ordinary same-user peers.
 */
export const DAEMON_RECOMMENDED_CONNECTORS_PEER_GRANT =
  ORGANIZATION_LAYER_PEER_GRANT;

export const CORE_CATALOG_MCP_CURATED_OPERATIONS: readonly string[] = [
  ...Object.keys(CORE_CATALOG_MCP_CURATED_QUERY_DEFINITIONS),
  ...Object.keys(CORE_CATALOG_MCP_CURATED_INSTRUCTION_DEFINITIONS),
  ...Object.keys(CORE_CATALOG_MCP_CURATED_STREAM_DEFINITIONS),
  ...Object.keys(CORE_CATALOG_MCP_REMOVAL_QUERY_DEFINITIONS),
  // CAN-10223: forced removal and its confirm step (MCP_REMOVAL_GRANT).
  ...Object.keys(CORE_CATALOG_MCP_REMOVAL_INSTRUCTION_DEFINITIONS),
  ...Object.keys(CORE_CATALOG_MCP_REMOVAL_DAEMON_INSTRUCTION_DEFINITIONS),
  'core.catalog.recommendedConnectors.list',
  'core.catalog.recommendedConnectors.dismiss',
  'core.catalog.suggestedBots.hide',
  // CAN-9911: the organization capability setup relays.
  ...Object.keys(CORE_CATALOG_INSTALLED_ITEM_QUERIES),
  ...Object.keys(CORE_CATALOG_INSTALLED_ITEM_INSTRUCTIONS),
  ...Object.keys(CORE_CATALOG_ORGANIZATION_LAYER_QUERIES),
  ...Object.keys(CORE_CATALOG_ORGANIZATION_LAYER_INSTRUCTIONS),
  ...Object.keys(CAPABILITY_SETUP_RELAY_QUERY_DEFINITIONS),
  ...Object.keys(CAPABILITY_SETUP_RELAY_INSTRUCTION_DEFINITIONS),
];

/**
 * CAN-6997: the custody generation a web-core exchange was admitted under.
 * Its signal aborts when custody changes, is invalidated or that generation
 * is evicted; the exchange stops at its next leg.
 */
export interface DaemonCatalogCloudFence {
  readonly credentialGeneration: number;
  readonly signal: AbortSignal;
  /** True only while custody still holds this generation, unexpired. */
  revalidate(): Promise<boolean>;
  /** Ends the fence's subscriptions; idempotent. */
  release(): void;
}

export interface DaemonCatalogCloudCredentials {
  readonly apiKey: string;
  readonly accountId: string;
  readonly fence?: DaemonCatalogCloudFence;
}

/** Teardowns still in flight per fence; release waits for them. */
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

/**
 * Releases a web-core exchange's fence, after its connection teardown when
 * one is still in flight (bounded by WEB_CORE_TEARDOWN_TIMEOUT_MS).
 */
function releaseFence(fence: DaemonCatalogCloudFence | undefined): void {
  if (!fence) return;
  const held = fenceHolds.get(fence);
  if (!held) {
    fence.release();
    return;
  }
  void held.finally(() => fence.release());
}
export { callWebCoreJsonRpc, keyedLostReplyPayload, releaseFence }; // CAN-9911: shared connections relay

/**
 * Once the operation itself was dispatched, the web core may have applied it
 * under the earlier account: the outcome is reported unknown, never refused.
 */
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
  /** `installed-items:set-status`'s fenced intent commits (CAN-9911). */
  readonly installedItemIntent?: () => InstalledItemIntentDocument | undefined;
  readonly workspaceContext?: Pick<DaemonWorkspaceContextStore, 'hold'>;
  readonly organizationWorkspace?: OrganizationWorkspaceReader;
  readonly dataRoot: string;
  readonly secureFiles: PlatformSecureFileServices;
  readonly cloud: DaemonCloudEndpoint | null;
  readonly readCloudCredentials?: () => Promise<DaemonCatalogCloudCredentials | null>;
  readonly fetch?: typeof fetch;
  readonly buildVersion?: string;
  /** WEB_CORE_TEARDOWN_TIMEOUT_MS unless set; injectable for tests. */
  readonly webCoreTeardownTimeoutMs?: number;
  /**
   * The W5 host's guarded account add (CAN-9911); absent where the daemon
   * has no W5 host, so the operation refuses before any effect.
   */
  readonly useRecommendedConnectorHere?: (
    params: CatalogRecommendedConnectorsUseHereParams,
    context: CanopyHandlerContext,
  ) => Promise<CatalogRecommendedConnectorsUseHereResult>;
  /**
   * That add resolves legacy account refs from the daemon's own account
   * list (CAN-10590): advertised as useHere revision 2.
   */
  readonly useHereResolvesAccountMcpRefs?: boolean;
  /**
   * The `core.catalog.mcpServer` module's locked repository (CAN-10223), so
   * removal and the server writes share one instance and lock. Without it
   * (tests), this module builds its own locked one.
   */
  readonly mcpServerRepository?: McpServerDiskRepository;
  /** The daemon's preference document, once composed (removal pointers). */
  readonly removalPreferences?: () => DaemonMcpRemovalPreferences | undefined;
  /** After a forced removal's custody: drop the server's cached health. */
  readonly onMcpServerCustody?: (serverId: string) => void;
  /** The catalog the MCP server writes also read; built here when absent. */
  readonly curatedCatalog?: CoreMcpCuratedCatalogService;
}

type PluginsUpdateOutcome = {
  readonly written: boolean;
  readonly skipped?: 'alreadySelected' | 'ownerChanged' | 'unresolvedSelection';
};
type PluginsUpdate = (
  params: CoreWorkspacePluginsUpdateParams,
  context: CanopyHandlerContext,
) => PluginsUpdateOutcome | Promise<PluginsUpdateOutcome>;

/**
 * A W5 refusal in the useHere error schema: its own codes only (a project
 * gone is `notFound`), and an inherent operation's retries. A keyed replay
 * becomes asking again: each call is its own decision.
 */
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

/**
 * `core.catalog.recommendedConnectors.useHere` over the W5 host's
 * `core.workspace.plugins.update` (CAN-9911): one guarded `addMcpAccount`
 * of the person's account, skipped when the project already picks one of
 * their accounts of the server, holds an unresolved legacy account ref, or
 * is no longer the organization project the recommendation was read for.
 * Main normalized the project's chats against the manifest preimage it
 * sends; a manifest changed since is refused. No cloud call is made, and
 * `accountKey` stays main's: main holds the signed-in account fence across
 * the call. The account main names (`expectedCloudAccountId`) goes on to the
 * plugins update, which resolves stored legacy account refs from that
 * account's list where the host has one (CAN-10590).
 */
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
    // An inherent instruction carries no key: each call is its own decision.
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
    // A project id the plugins update cannot carry, refused before any effect.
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

/**
 * A recommended-connectors decline before anything was sent (CAN-9911): main
 * runs the operation in process only on this explicit code.
 */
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
  /** The pre-effect decline when the web core does not serve `method`. */
  readonly notOfferedCode?: PreEffectHostUnattachedCode;
  /**
   * `keyed`: `method` is a keyed instruction, so a reply lost after it was
   * sent is an unknown outcome retried with the same idempotency key.
   */
  readonly idempotency: 'keyed' | 'none';
  /** Called once the operation itself is sent (a keyed handler's markDispatched). */
  readonly onDispatch?: () => void;
  /**
   * CAN-9909: answer only whether the web core serves `method` to this
   * account, after the hello; `method` is never sent.
   */
  readonly probe?: boolean;
  /** The hello's client name; the recommended connectors relay's by default. */
  readonly clientName?: string;
  /** The exchange's deadline; WEB_CORE_CALL_TIMEOUT_MS unless set. */
  readonly timeoutMs?: number;
  /**
   * CAN-9913: normalize hosted control-plane lease spoofs, forged
   * non-capability_unavailable pre-effect codes, and untrusted `not_sent`
   * claims on the catalog relays without altering other callers.
   */
  readonly normalizeHostedSpoofs?: boolean;
}): Promise<unknown> {
  const { cloud, credentials, method, params, fetcher, clientVersion } =
    options;
  const origin = new URL(cloud.baseUrl).origin;
  const fence = credentials.fence;
  const deadline = AbortSignal.timeout(
    options.timeoutMs ?? WEB_CORE_CALL_TIMEOUT_MS,
  );
  // CAN-6997: the whole exchange (connect, initialize, dispatch) runs under
  // the custody generation it was admitted with.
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
    // The transport's close: bounded on its own, still stopped by a custody
    // change (assertCurrent above), whatever the exchange's deadline left.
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
    // The transport does not await its close: the fence is released only
    // once this teardown settles, so a custody change still stops it.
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
          // CAN-9911: once the web core has the call, a pre-effect code it
          // returns must not read as this core's own decline, or Electron
          // main would run the call again in process.
          const { code, ...rest } = parsed.data;
          if (lostReply && options.idempotency === 'keyed') {
            throw new CanopyOperationError(
              keyedLostReplyPayload(rest, afterSend === 'keyed'),
            );
          }
          const forgedPreEffect =
            code !== undefined && PRE_EFFECT_CODE.test(code);
          // CAN-9913: once the web core has the call, hosted replies must not
          // impersonate daemon control-plane lease refusals, pre-effect codes
          // (aside from capability_unavailable stripped below for CAN-9911
          // compatibility), or untrusted `details.outcome: 'not_sent'` claims.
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
    // The hosted web core's hello (core.runtime.initialize): it refuses one
    // without the client's protocol versions and capabilities.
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
    // The web core lists the operations it serves this connection as names
    // under capabilities.operations.
    const capabilities = isRecord(initResult)
      ? initResult.capabilities
      : undefined;
    const operations: unknown[] =
      isRecord(capabilities) && Array.isArray(capabilities.operations)
        ? capabilities.operations
        : [];
    if (options.probe) {
      // A hello read across a custody change answers for no account.
      assertCurrent();
      return operations.includes(method);
    }
    if (!operations.includes(method)) {
      throw capabilityUnavailable(
        `The web core does not serve ${method}.`,
        options.notOfferedCode,
      );
    }
    // Before the effect: custody must still hold the admitted generation.
    assertCurrent();
    if (fence && !(await fence.revalidate())) throw custodyChanged(false);
    assertCurrent();
    dispatched = true;
    options.onDispatch?.();
    const result = await sendAndReceive(method, params, options.idempotency);
    // And after it: a result is never handed back across a custody change
    // that landed while the call was in flight.
    assertCurrent();
    if (fence && !(await fence.revalidate())) throw custodyChanged(true);
    assertCurrent();
    return result;
  } catch (error) {
    // Whatever leg the custody change interrupted, the answer is the same.
    if (fence?.signal.aborted) throw custodyChanged(dispatched);
    throw error;
  } finally {
    connection.close();
  }
}

/**
 * CAN-9911: a transport-generated lost reply (such as a gateway HTTP 429 or
 * 5xx, or a single dropped POST) for a keyed operation. The HTTP binding
 * delivers `retry.kind: 'same_request'` with any `Retry-After` delay; keyed
 * error schemas allow only `same_idempotency_key`, so normalize the retry
 * while preserving `delayMs`, omit any code so main never falls back in
 * process, and mark the outcome unknown once the operation was sent.
 */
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

/**
 * CAN-9911: a transport failure once the call was sent. The web core may
 * have applied it, so a keyed instruction's outcome is unknown and it is
 * retried with the same idempotency key, never replayed fresh or in
 * process. A read gets the transport's own typed answer (this relay's
 * deadline as deadline_exceeded) instead of an internal error.
 */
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
  );
}

function daemonCatalogFetch(
  options: Pick<DaemonCatalogMcpCuratedOptions, 'fetch'>,
): typeof fetch {
  return options.fetch ?? globalThis.fetch;
}

/**
 * The daemon's curated MCP catalog cache over Cloud's anonymous listing.
 * Also the MCP server writes' provider-auth policy source (CAN-10242).
 */
export function createDaemonCuratedMcpCatalog(
  options: Pick<DaemonCatalogMcpCuratedOptions, 'dataRoot' | 'cloud' | 'fetch'>,
): CoreMcpCuratedCatalogService {
  const fetcher = daemonCatalogFetch(options);
  return createCoreMcpCuratedCatalogService({
    dataRoot: options.dataRoot,
    fetchRawCatalog: async (): Promise<unknown> => {
      if (!options.cloud) return null;
      // CAN-6997: always the anonymous, brand-scoped catalog. Any same-user
      // peer may list it, so it never presents the daemon's Cloud account.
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

/**
 * CAN-3166 S11b: core-daemon module for MCP curated catalog, remote image
 * resolution, device MCP removal reads, recommended connectors, and the
 * `core.catalog.mcpServer.curated.events` stream.
 */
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

  const extractPendingUninstallServerIds = (
    raw: string,
  ): Set<string> | null => {
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return null;
    }
    const preferences = readPreferencesEnvelopeRecord(parsed);
    if (preferences === null) return null;
    const serverIds = new Set<string>();
    if (Array.isArray(preferences.pendingInstalledItemUninstalls)) {
      for (const intent of preferences.pendingInstalledItemUninstalls) {
        if (
          isRecord(intent) &&
          isRecord(intent.target) &&
          intent.target.kind === 'mcp-server' &&
          typeof intent.target.serverId === 'string'
        ) {
          serverIds.add(intent.target.serverId);
        }
      }
    }
    return serverIds;
  };

  const errorCode = (error: unknown): string | undefined =>
    typeof error === 'object' && error !== null && 'code' in error
      ? String(error.code)
      : undefined;

  const readLastGoodHints = async (): Promise<{
    readonly serverIds: ReadonlySet<string>;
    readonly absent: boolean;
  }> => {
    try {
      const lastGoodRaw = await readFile(
        join(options.dataRoot, 'preferences.last-good.json'),
        'utf8',
      );
      return {
        serverIds: extractPendingUninstallServerIds(lastGoodRaw) ?? new Set(),
        absent: false,
      };
    } catch (error) {
      return {
        serverIds: new Set(),
        absent: errorCode(error) === 'ENOENT',
      };
    }
  };

  const readPendingUninstallServerIds = async (): Promise<{
    readonly serverIds: ReadonlySet<string>;
    readonly incomplete: boolean;
  }> => {
    let primaryAbsent = false;
    try {
      const raw = await readFile(
        join(options.dataRoot, 'preferences.json'),
        'utf8',
      );
      const serverIds = extractPendingUninstallServerIds(raw);
      if (serverIds !== null) {
        return { serverIds, incomplete: false };
      }
    } catch (error) {
      primaryAbsent = errorCode(error) === 'ENOENT';
    }
    // Primary is absent or unreadable (malformed JSON, unsupported envelope, or
    // non-ENOENT read error). Read last-good for surviving uninstall hints;
    // discovery is complete only when both primary and last-good are confirmed
    // absent (ENOENT), matching readPreferencesFileDetailed.
    const lastGood = await readLastGoodHints();
    if (primaryAbsent && lastGood.absent) {
      return { serverIds: lastGood.serverIds, incomplete: false };
    }
    return { serverIds: lastGood.serverIds, incomplete: true };
  };

  const removalHandlers = createCoreMcpRemovalHandlers(
    createDaemonMcpRemovalHost({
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
    }),
  );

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

  /**
   * CAN-9911: a member's own Hide of a suggested Bot (CAN-9818 rule A), sent
   * to the organization's hosted web core with the daemon's cloud credential.
   * Only the launching desktop's proven peer, which checked the Labs gate
   * and the selected organization, may send it. Refused before any cloud
   * call unless the credential is the account the list was read for.
   */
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
    // CAN-6997: the exchange is fenced to the custody generation read here.
    try {
      // Rule A: never without the account the list was read for, and never
      // with another account's credential.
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
      // The binding is host-reserved: the web core gets only the request's own
      // idempotency key, and serves its session's account without the name.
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

  /**
   * CAN-9911: the organization capability setup relays. Only the launching
   * desktop's proven peer is served, and only for the account main bound the
   * call to. The daemon adds no authority and keeps no role: the web core
   * checks membership and admin rights on every call, as it does for main.
   */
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
      // Never unbound: main labels the answer with the account it named.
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
        // CAN-9911: before any cloud call, refuse unless the daemon's
        // credential is the account main labels the result with.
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
        // CAN-9911: before any cloud call, never dismiss for another account.
        assertExpectedCloudAccount(
          context.metadata,
          credentials.accountId,
          'core.catalog.recommendedConnectors.accountMismatch',
        );
        // The binding is host-reserved: the web core gets only the request's
        // own idempotency key.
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
      // A project write main attests (chats normalized, account fenced):
      // only the launching desktop's proven peer.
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
        // Both removal reads (CAN-9911 T15a).
        ...CORE_CATALOG_MCP_REMOVAL_QUERY_DEFINITIONS,
        'core.catalog.recommendedConnectors.list':
          CORE_CATALOG_RECOMMENDED_CONNECTORS_QUERY_DEFINITIONS[
            'core.catalog.recommendedConnectors.list'
          ],
        // CAN-9911: the organization capability setup reads.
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
        // CAN-9911: the member's Hide, relayed like dismiss.
        'core.catalog.suggestedBots.hide':
          CORE_CATALOG_CAPABILITY_SETUP_INSTRUCTION_DEFINITIONS[
            'core.catalog.suggestedBots.hide'
          ],
        // CAN-9911: the organization-admin capability setup writes.
        ...CORE_CATALOG_ORGANIZATION_LAYER_INSTRUCTIONS,
        ...CORE_CATALOG_INSTALLED_ITEM_INSTRUCTIONS,
        ...CAPABILITY_SETUP_RELAY_INSTRUCTION_DEFINITIONS,
        // CAN-10223: forced removal (custody) and its daemon-only confirm
        // step, under MCP_REMOVAL_GRANT. No credential is cleared here:
        // Electron main clears the OAuth tokens it holds between the two.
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
    // Removal inspection revision 2 carries main's force-preparation pin.
    // Relayed write revision 2 advertises hosted DAEMON_LEASE_REQUIRED_MESSAGE
    // neutralization (CAN-9913).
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
