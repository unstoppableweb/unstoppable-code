import { hostPlatformOperatingSystem } from '@canopy/core-platform';
import {
  CanopyOperationError,
  type PlatformOperatingSystem,
} from '@canopy/core-runtime';
import {
  CORE_INTEGRATION_CONNECTIONS_PEER_GRANT,
  type CanopyCallerDescriptor,
  type CoreIntegration,
  type CoreIntegrationGetParams,
  type CoreIntegrationListParams,
  type CoreIntegrationListResult,
  type CoreIntegrationResourceGetParams,
  type CoreIntegrationResourceGetResult,
  type CoreIntegrationResourceListParams,
  type CoreIntegrationResourceListResult,
} from '@canopy/protocol/canopy-core';
import type { LinearPreviewScope } from '@canopy/protocol/reference-previews';
import {
  getElectronDaemonConnections,
  getElectronDaemonFilesContext,
} from './electron-daemon-access';
import { getElectronDaemonHealth } from './electron-daemon-health';
import type { ElectronDaemonClient } from './electron-daemon-host';

/*
 * CAN-9907 L0: `core.integration.get`, `list`, `resource.list` and
 * `resource.get` run on core-daemon (integration-connections.ts there). Main's
 * dispatcher forwards each query on its own peer session and reads no GitHub
 * credential, GitHub CLI, Linear token or Linear API for them. A latched,
 * unreachable or unadvertising daemon answers `unavailable`; nothing is read
 * in process.
 *
 * The daemon reads Linear with the key its vault owns (CAN-10593), so its
 * answer is final: main never seeds the daemon or retries a Linear read.
 */

const GET_QUERY = 'core.integration.get';
const LIST_QUERY = 'core.integration.list';
const RESOURCE_LIST_QUERY = 'core.integration.resource.list';
const RESOURCE_GET_QUERY = 'core.integration.resource.get';
const LINEAR_PREVIEW_SCOPE_QUERY = 'core.integration.linear.preview.scope';

type IntegrationQuery =
  | typeof GET_QUERY
  | typeof LIST_QUERY
  | typeof RESOURCE_LIST_QUERY
  | typeof RESOURCE_GET_QUERY
  | typeof LINEAR_PREVIEW_SCOPE_QUERY;

/** Where core-daemon answers the four queries: every desktop platform. */
export const DAEMON_INTEGRATION_CONNECTIONS_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = { darwin: true, linux: true, win32: true };

/**
 * Covers attach, one `gh auth status` (10 s) and a Linear read (20 s per
 * request), with headroom.
 */
const DAEMON_INTEGRATION_CONNECTIONS_DEADLINE_MS = 45_000;

export interface IntegrationConnectionsClient {
  readonly query: ElectronDaemonClient['query'];
  readonly manifest: Pick<ElectronDaemonClient['manifest'], 'has'>;
}

export interface IntegrationConnectionsRoute {
  /** Main's session to core-daemon; its own peer session by default. */
  readonly client?: () => Promise<IntegrationConnectionsClient>;
  /** Whether main has latched the daemon as unusable; the shared health by default. */
  readonly isLatched?: () => boolean;
  readonly platform?: () => PlatformOperatingSystem | null;
  readonly deadlineMs?: number;
}

const owner = new AbortController();

/** Main's own session: the launching desktop's proven peer. */
async function session(): Promise<IntegrationConnectionsClient> {
  const { authorityId } = await getElectronDaemonFilesContext();
  const caller: CanopyCallerDescriptor = {
    principalId: 'local-desktop-user',
    clientInstanceId: 'electron-main:integration-connections',
    authorityId,
    interfaceKind: 'desktop',
    grants: [CORE_INTEGRATION_CONNECTIONS_PEER_GRANT],
  };
  return (await getElectronDaemonConnections().get(caller, owner.signal))
    .client;
}

function hostPlatform(): PlatformOperatingSystem | null {
  try {
    return hostPlatformOperatingSystem();
  } catch {
    return null;
  }
}

function unavailable(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'unavailable',
    message: 'The background service cannot read integrations now.',
    retry: { kind: 'same_request' },
  });
}

/** Settles with `step`, or rejects as soon as `signal` ends. */
function untilAborted<T>(step: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(unavailable());
  return new Promise<T>((resolve, reject) => {
    const abort = (): void => reject(unavailable());
    signal.addEventListener('abort', abort, { once: true });
    step.then(resolve, reject).finally(() => {
      signal.removeEventListener('abort', abort);
    });
  });
}

/**
 * One forwarded query: platform and latch checks, main's session, the
 * manifest check, and the deadline. `send` names the query, so the census
 * sees each send.
 */
async function forward<R>(
  query: IntegrationQuery,
  route: IntegrationConnectionsRoute,
  signal: AbortSignal | undefined,
  send: (
    client: IntegrationConnectionsClient,
    options: { readonly signal: AbortSignal },
  ) => Promise<R>,
): Promise<R> {
  const platform = (route.platform ?? hostPlatform)();
  if (platform === null || !DAEMON_INTEGRATION_CONNECTIONS_PLATFORMS[platform])
    throw unavailable();
  const latched =
    route.isLatched ?? ((): boolean => getElectronDaemonHealth().isLatched());
  if (latched()) throw unavailable();
  const reply = new AbortController();
  const cancel = (): void => reply.abort(signal?.reason);
  signal?.addEventListener('abort', cancel, { once: true });
  if (signal?.aborted) cancel();
  const deadline = setTimeout(() => {
    reply.abort(new Error('The daemon did not answer in time.'));
  }, route.deadlineMs ?? DAEMON_INTEGRATION_CONNECTIONS_DEADLINE_MS);
  deadline.unref?.();
  try {
    let connected: IntegrationConnectionsClient;
    try {
      connected = await untilAborted((route.client ?? session)(), reply.signal);
    } catch {
      throw unavailable();
    }
    if (!connected.manifest.has('operations', query)) throw unavailable();
    const options = { signal: reply.signal };
    return await untilAborted(send(connected, options), reply.signal);
  } finally {
    clearTimeout(deadline);
    signal?.removeEventListener('abort', cancel);
  }
}

/** `core.integration.get` on core-daemon. */
export function getIntegrationOnDaemon(
  params: CoreIntegrationGetParams,
  signal?: AbortSignal,
  route: IntegrationConnectionsRoute = {},
): Promise<CoreIntegration> {
  return forward(GET_QUERY, route, signal, (client, options) =>
    client.query(GET_QUERY, params, options),
  );
}

/** `core.integration.list` on core-daemon. */
export function listIntegrationsOnDaemon(
  params: CoreIntegrationListParams,
  signal?: AbortSignal,
  route: IntegrationConnectionsRoute = {},
): Promise<CoreIntegrationListResult> {
  return forward(LIST_QUERY, route, signal, (client, options) =>
    client.query(LIST_QUERY, params, options),
  );
}

/** `core.integration.resource.list` on core-daemon. */
export function listIntegrationResourcesOnDaemon(
  params: CoreIntegrationResourceListParams,
  signal?: AbortSignal,
  route: IntegrationConnectionsRoute = {},
): Promise<CoreIntegrationResourceListResult> {
  return forward(RESOURCE_LIST_QUERY, route, signal, (client, options) =>
    client.query(RESOURCE_LIST_QUERY, params, options),
  );
}

/** `core.integration.resource.get` on core-daemon. */
export function getIntegrationResourceOnDaemon(
  params: CoreIntegrationResourceGetParams,
  signal?: AbortSignal,
  route: IntegrationConnectionsRoute = {},
): Promise<CoreIntegrationResourceGetResult> {
  return forward(RESOURCE_GET_QUERY, route, signal, (client, options) =>
    client.query(RESOURCE_GET_QUERY, params, options),
  );
}

/**
 * `core.integration.linear.preview.scope` on core-daemon (CAN-9912 L6 row 102):
 * returns `{ scope: null }` when the daemon is unavailable, latched or refuses,
 * with no in-process fallback, matching `reference-preview:github-scope`.
 */
export function readLinearPreviewScopeOnDaemon(
  signal?: AbortSignal,
  route: IntegrationConnectionsRoute = {},
): Promise<LinearPreviewScope> {
  return forward(LINEAR_PREVIEW_SCOPE_QUERY, route, signal, (client, options) =>
    client.query(LINEAR_PREVIEW_SCOPE_QUERY, {}, options),
  ).catch((): LinearPreviewScope => ({ scope: null }));
}
