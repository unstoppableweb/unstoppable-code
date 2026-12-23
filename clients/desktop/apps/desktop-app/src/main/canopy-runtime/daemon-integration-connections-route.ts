import { CanopyClientError } from '@canopy/core-client';
import { hostPlatformOperatingSystem } from '@canopy/core-platform';
import {
  CanopyOperationError,
  type PlatformOperatingSystem,
} from '@canopy/core-runtime';
import {
  CORE_INTEGRATION_CONNECTIONS_PEER_GRANT,
  LINEAR_INTEGRATION_ID,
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
import { readStoredLinearTokenWithStatus } from '../lib/linear-auth';
import { LINEAR_TOKEN_OWNED_CUSTODY } from '../lib/linear-token-owned-custody';
import { daemonCredentialRoute } from './daemon-credential-route';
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
 * The daemon reads Linear with its copy of the token. Until the token's
 * owned custody (CAN-10593) that copy mirrors main's file, so a Linear read
 * answered `core.integration.notAuthenticated` while main's file holds a key
 * (a mirror the file outran, or one never seeded) seeds the copy once and
 * asks again, as Linear issue search does. Owned custody never seeds.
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
 * Covers attach, one `gh auth status` (10 s), a seed retry and a Linear read
 * (20 s per request), with headroom.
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
  /** Seeds the daemon's Linear copy from main's file; the credential route's by default. */
  readonly seedLinear?: () => Promise<void>;
  /** Whether main's Linear file holds a key; read from it by default. */
  readonly linearFileHoldsKey?: () => Promise<boolean>;
  /** Test seam; defaults to `LINEAR_TOKEN_OWNED_CUSTODY`. */
  readonly ownedCustody?: boolean;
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

async function defaultLinearFileHoldsKey(): Promise<boolean> {
  const read = await readStoredLinearTokenWithStatus();
  return read.status === 'ok' && Boolean(read.value?.trim());
}

function operationCode(error: unknown): string | undefined {
  if (error instanceof CanopyOperationError) return error.payload.code;
  if (error instanceof CanopyClientError) return error.payload.code;
  return undefined;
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
 * sees each send. `linear` marks a Linear resource read (which seeds and
 * retries once on `notAuthenticated` while main's file holds a key) or a
 * Linear preview scope read (which seeds and retries once when the daemon
 * reports `credentialStale`).
 */
async function forward<R>(
  query: IntegrationQuery,
  route: IntegrationConnectionsRoute,
  signal: AbortSignal | undefined,
  linear: false | 'resource' | 'scope',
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
    try {
      return await untilAborted(send(connected, options), reply.signal);
    } catch (error) {
      const ownedCustody = route.ownedCustody ?? LINEAR_TOKEN_OWNED_CUSTODY;
      if (linear === false || ownedCustody) throw error;
      const code = operationCode(error);
      const shouldSeed =
        linear === 'scope'
          ? code === 'core.integration.linear.credentialStale'
          : code === 'core.integration.notAuthenticated' &&
            (await untilAborted(
              (route.linearFileHoldsKey ?? defaultLinearFileHoldsKey)(),
              reply.signal,
            ));
      if (!shouldSeed) throw error;
      await untilAborted(
        (
          route.seedLinear ??
          ((): Promise<void> => daemonCredentialRoute.seed())
        )(),
        reply.signal,
      );
      return await untilAborted(send(connected, options), reply.signal);
    }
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
  return forward(GET_QUERY, route, signal, false, (client, options) =>
    client.query(GET_QUERY, params, options),
  );
}

/** `core.integration.list` on core-daemon. */
export function listIntegrationsOnDaemon(
  params: CoreIntegrationListParams,
  signal?: AbortSignal,
  route: IntegrationConnectionsRoute = {},
): Promise<CoreIntegrationListResult> {
  return forward(LIST_QUERY, route, signal, false, (client, options) =>
    client.query(LIST_QUERY, params, options),
  );
}

/** `core.integration.resource.list` on core-daemon. */
export function listIntegrationResourcesOnDaemon(
  params: CoreIntegrationResourceListParams,
  signal?: AbortSignal,
  route: IntegrationConnectionsRoute = {},
): Promise<CoreIntegrationResourceListResult> {
  return forward(
    RESOURCE_LIST_QUERY,
    route,
    signal,
    params.integrationId === LINEAR_INTEGRATION_ID ? 'resource' : false,
    (client, options) => client.query(RESOURCE_LIST_QUERY, params, options),
  );
}

/** `core.integration.resource.get` on core-daemon. */
export function getIntegrationResourceOnDaemon(
  params: CoreIntegrationResourceGetParams,
  signal?: AbortSignal,
  route: IntegrationConnectionsRoute = {},
): Promise<CoreIntegrationResourceGetResult> {
  return forward(
    RESOURCE_GET_QUERY,
    route,
    signal,
    params.integrationId === LINEAR_INTEGRATION_ID ? 'resource' : false,
    (client, options) => client.query(RESOURCE_GET_QUERY, params, options),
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
  return forward(
    LINEAR_PREVIEW_SCOPE_QUERY,
    route,
    signal,
    'scope',
    (client, options) => client.query(LINEAR_PREVIEW_SCOPE_QUERY, {}, options),
  ).catch((): LinearPreviewScope => ({ scope: null }));
}
