import {
  CanopyOperationError,
  defineRuntimeModule,
  type CanopyHandlerContext,
  type RuntimeModule,
} from '@canopy/core-runtime';
import {
  hasCloudAccountCredential,
  type DaemonCloudAccountServices,
  type DaemonCloudEndpoint,
} from '@canopy/core-runtime/node/cloud-account/daemon';
import {
  CORE_INTEGRATION_ORGANIZATION_CONNECTION_INSTRUCTION_DEFINITIONS as INSTRUCTIONS,
  CORE_INTEGRATION_SHARED_CONNECTION_QUERY_DEFINITIONS as QUERIES,
  type CanopyErrorKind,
  type CanopyOperationName,
} from '@canopy/protocol/canopy-core';
import { CanopyTransportError } from '@canopy/core-transport';
import {
  callWebCoreJsonRpc,
  DAEMON_RECOMMENDED_CONNECTORS_PEER_GRANT,
  keyedLostReplyPayload,
  releaseFence,
  WEB_CORE_TEARDOWN_TIMEOUT_MS,
  type DaemonCatalogCloudCredentials,
} from './catalog-mcp-curated';

/**
 * CAN-9911: the org Settings Connectors page's eight calls (CAN-6245), relayed
 * to the hosted web core. `sharedConnection.session.issue` stays with Lane 3.
 */
export interface DaemonIntegrationSharedConnectionsOptions {
  readonly cloud: DaemonCloudEndpoint | null;
  readonly readCloudCredentials?: () => Promise<DaemonCatalogCloudCredentials | null>;
  readonly fetch?: typeof fetch;
  readonly buildVersion?: string;
  readonly webCoreTeardownTimeoutMs?: number;
}

/**
 * The daemon's credential fenced to the generation read (CAN-6997), as the
 * MCP curated relay reads it: a custody change aborts the exchange.
 */
export async function readFencedCloudCredentials(
  authority: DaemonCloudAccountServices['authority'],
): Promise<DaemonCatalogCloudCredentials | null> {
  const changed = new AbortController();
  const invalidate = (): void => changed.abort();
  const offChanged = authority.onAccountChanged(invalidate);
  const offCustody = authority.onCustodyInvalidated?.(invalidate);
  let released = false;
  const release = (): void => {
    if (released) return;
    released = true;
    offChanged();
    offCustody?.();
  };
  const read = await authority.read().catch((error: unknown) => {
    release();
    throw error;
  });
  if (
    changed.signal.aborted ||
    read.kind !== 'ok' ||
    !hasCloudAccountCredential(read.record) ||
    read.sessionExpired ||
    !read.record.accountId
  ) {
    release();
    return null;
  }
  const { credentialGeneration } = read;
  return {
    apiKey: read.record.apiKey,
    accountId: read.record.accountId,
    fence: {
      credentialGeneration,
      signal: changed.signal,
      revalidate: async (): Promise<boolean> => {
        const latest = await authority.read().catch(() => null);
        return (
          !changed.signal.aborted &&
          latest?.kind === 'ok' &&
          latest.credentialGeneration === credentialGeneration &&
          hasCloudAccountCredential(latest.record) &&
          !latest.sessionExpired
        );
      },
      release,
    },
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** A decline before any cloud call; the schemas take only the web core's codes. */
function declined(kind: CanopyErrorKind, text: string): CanopyOperationError {
  return new CanopyOperationError({
    kind,
    message: text,
    retry: { kind: 'never' },
  });
}

/**
 * Schema-valid errors only: the relay's own catalog decline code is not this
 * domain's, and a refused connection open or hello (a transport error the
 * dispatcher would answer `internal`) keeps its kind, with a keyed retry.
 */
function normalized(error: unknown, keyed: boolean): unknown {
  const transport = error instanceof CanopyTransportError;
  if (!transport && !(error instanceof CanopyOperationError)) return error;
  const { code, ...payload } = error.payload;
  if (!transport && !code?.startsWith('core.catalog.')) return error;
  return new CanopyOperationError(
    keyed ? keyedLostReplyPayload(payload, false) : payload,
    error,
  );
}

export function createDaemonIntegrationSharedConnections(
  options: DaemonIntegrationSharedConnectionsOptions,
): RuntimeModule {
  /**
   * Proven peer only: every token holder has core.integration.write (q-20), so
   * windows, Remote Control and the CLI are refused here, before any cloud
   * call. The web core keeps every membership and admin check.
   */
  const relay = async (
    method: CanopyOperationName,
    params: Readonly<Record<string, unknown>>,
    context: CanopyHandlerContext,
  ): Promise<unknown> => {
    if (
      !context.caller.grants.includes(DAEMON_RECOMMENDED_CONNECTORS_PEER_GRANT)
    )
      throw declined(
        'permission_denied',
        'Organization connections are unavailable on this host.',
      );
    if (!options.cloud)
      throw declined('capability_unavailable', 'This build has no cloud.');
    const credentials = await options
      .readCloudCredentials?.()
      .catch(() => null);
    if (!credentials)
      throw declined(
        'unauthenticated',
        'The background service is not signed in to the cloud.',
      );
    // The caller's admission ends the exchange like a custody change: nothing
    // is sent after it, and a write already sent is an unknown outcome.
    const { fence: held } = credentials;
    const fence = {
      credentialGeneration: held?.credentialGeneration ?? 0,
      signal: held
        ? AbortSignal.any([held.signal, context.signal])
        : context.signal,
      revalidate: async (): Promise<boolean> =>
        !context.signal.aborted && (held ? await held.revalidate() : true),
      release: (): void => held?.release(),
    };
    const keyed = isRecord(params._meta);
    try {
      // Never unbound: main labels the answer with the account it named.
      const expected = context.metadata.expectedCloudAccountId?.trim();
      if (!expected || expected !== credentials.accountId.trim())
        throw declined(
          'failed_precondition',
          "The background service's cloud account is not the signed-in account.",
        );
      // The binding is host-reserved: the web core gets the rest of _meta.
      const meta = Object.entries(isRecord(params._meta) ? params._meta : {});
      return await callWebCoreJsonRpc({
        cloud: options.cloud,
        credentials: { ...credentials, fence },
        method,
        params: keyed
          ? {
              ...params,
              _meta: Object.fromEntries(
                meta.filter(([key]) => key !== 'expectedCloudAccountId'),
              ),
            }
          : params,
        fetcher: options.fetch ?? globalThis.fetch,
        teardownTimeoutMs:
          options.webCoreTeardownTimeoutMs ?? WEB_CORE_TEARDOWN_TIMEOUT_MS,
        clientVersion: options.buildVersion ?? '0.0.0',
        idempotency: keyed ? 'keyed' : 'none',
        onDispatch: context.markDispatched,
      });
    } catch (error) {
      throw normalized(error, keyed);
    } finally {
      releaseFence(fence);
    }
  };
  /** One operation's handler: the web core's answer, checked by its schema. */
  const via =
    <R>(method: CanopyOperationName, result: { parse(value: unknown): R }) =>
    async (
      params: Readonly<Record<string, unknown>>,
      context: CanopyHandlerContext,
    ): Promise<R> =>
      result.parse(await relay(method, params, context));
  const [LIST, USAGE, TOOLS] = [
    'core.integration.sharedConnection.list',
    'core.integration.sharedConnection.usage.list',
    'core.integration.sharedConnection.tools',
  ] as const;
  const [CONNECT, RECONNECT, DISCONNECT, REMOVE, PROJECTS] = [
    'core.integration.sharedConnection.connect',
    'core.integration.sharedConnection.reconnect',
    'core.integration.sharedConnection.disconnect',
    'core.integration.sharedConnection.remove',
    'core.integration.sharedConnection.projects.update',
  ] as const;
  return defineRuntimeModule({
    name: 'core.integration.sharedConnections',
    plane: 'core',
    definitions: { queries: QUERIES, instructions: INSTRUCTIONS, streams: {} },
    handlers: {
      queries: {
        [LIST]: via(LIST, QUERIES[LIST].result),
        [USAGE]: via(USAGE, QUERIES[USAGE].result),
        [TOOLS]: via(TOOLS, QUERIES[TOOLS].result),
      },
      instructions: {
        [CONNECT]: via(CONNECT, INSTRUCTIONS[CONNECT].result),
        [RECONNECT]: via(RECONNECT, INSTRUCTIONS[RECONNECT].result),
        [DISCONNECT]: via(DISCONNECT, INSTRUCTIONS[DISCONNECT].result),
        [REMOVE]: via(REMOVE, INSTRUCTIONS[REMOVE].result),
        [PROJECTS]: via(PROJECTS, INSTRUCTIONS[PROJECTS].result),
      },
      streams: {},
    },
  });
}
