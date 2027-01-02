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

export const DAEMON_INTEGRATION_CONNECTIONS_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = { darwin: true, linux: true, win32: true };

const DAEMON_INTEGRATION_CONNECTIONS_DEADLINE_MS = 45_000;

export interface IntegrationConnectionsClient {
  readonly query: ElectronDaemonClient['query'];
  readonly manifest: Pick<ElectronDaemonClient['manifest'], 'has'>;
}

const owner = new AbortController();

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

async function forward<R>(
  query: IntegrationQuery,
  signal: AbortSignal | undefined,
  send: (
    client: IntegrationConnectionsClient,
    options: { readonly signal: AbortSignal },
  ) => Promise<R>,
): Promise<R> {
  const platform = hostPlatform();
  if (platform === null || !DAEMON_INTEGRATION_CONNECTIONS_PLATFORMS[platform])
    throw unavailable();
  if (getElectronDaemonHealth().isLatched()) throw unavailable();
  const reply = new AbortController();
  const cancel = (): void => reply.abort(signal?.reason);
  signal?.addEventListener('abort', cancel, { once: true });
  if (signal?.aborted) cancel();
  const deadline = setTimeout(() => {
    reply.abort(new Error('The daemon did not answer in time.'));
  }, DAEMON_INTEGRATION_CONNECTIONS_DEADLINE_MS);
  deadline.unref?.();
  try {
    let connected: IntegrationConnectionsClient;
    try {
      connected = await untilAborted(session(), reply.signal);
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

export function getIntegrationOnDaemon(
  params: CoreIntegrationGetParams,
  signal?: AbortSignal,
): Promise<CoreIntegration> {
  return forward(GET_QUERY, signal, (client, options) =>
    client.query(GET_QUERY, params, options),
  );
}

export function listIntegrationsOnDaemon(
  params: CoreIntegrationListParams,
  signal?: AbortSignal,
): Promise<CoreIntegrationListResult> {
  return forward(LIST_QUERY, signal, (client, options) =>
    client.query(LIST_QUERY, params, options),
  );
}

export function listIntegrationResourcesOnDaemon(
  params: CoreIntegrationResourceListParams,
  signal?: AbortSignal,
): Promise<CoreIntegrationResourceListResult> {
  return forward(RESOURCE_LIST_QUERY, signal, (client, options) =>
    client.query(RESOURCE_LIST_QUERY, params, options),
  );
}

export function getIntegrationResourceOnDaemon(
  params: CoreIntegrationResourceGetParams,
  signal?: AbortSignal,
): Promise<CoreIntegrationResourceGetResult> {
  return forward(RESOURCE_GET_QUERY, signal, (client, options) =>
    client.query(RESOURCE_GET_QUERY, params, options),
  );
}

export function readLinearPreviewScopeOnDaemon(
  signal?: AbortSignal,
): Promise<LinearPreviewScope> {
  return forward(LINEAR_PREVIEW_SCOPE_QUERY, signal, (client, options) =>
    client.query(LINEAR_PREVIEW_SCOPE_QUERY, {}, options),
  ).catch((): LinearPreviewScope => ({ scope: null }));
}
