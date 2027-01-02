import { CanopyClientError } from '@canopy/core-client';
import { hostPlatformOperatingSystem } from '@canopy/core-platform';
import {
  CanopyOperationError,
  DAEMON_LEASE_REQUIRED_MESSAGE,
  type PlatformOperatingSystem,
} from '@canopy/core-runtime';
import {
  type CanopyCallerDescriptor,
  type PluginSharedCreateParams,
  type PluginSharedDeleteParams,
  type PluginSharedGetParams,
  type PluginSharedListParams,
  type PluginSharedPublishToPublicParams,
  type PluginSharedRevokePublicParams,
  type PluginSharedUpdateParams,
} from '@canopy/protocol/canopy-core';
import {
  getElectronDaemonConnections,
  getElectronDaemonFilesContext,
} from '../canopy-runtime/electron-daemon-access';
import {
  daemonUnreachableReason,
  markUnreachable,
} from '../canopy-runtime/electron-daemon-connection';
import { getElectronDaemonHealth } from '../canopy-runtime/electron-daemon-health';
import type { ElectronDaemonClient } from '../canopy-runtime/electron-daemon-host';
import type { CloudAccountDaemonRoute } from '../canopy-runtime/daemon-cloud-account-cutover';
import {
  DAEMON_DOMAIN_IDS,
  getDaemonDomainRoute,
} from '../canopy-runtime/electron-daemon-runtime-client';
import { runWithCanopyCloudAccountBinding } from '../canopy-cloud/client';
import { noteCloudWriteSent } from '../canopy-cloud/cloud-write-tracking';
import {
  loadCanopyCloudAccount,
  peekCanopyCloudAccountId,
} from './canopy-cloud-account-store';
import { daemonUnavailableError } from './daemon-mcp-curated-route';
import { getDataDir, isSameDataRoot } from './paths';

export const DAEMON_PLUGIN_SHARED_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = { darwin: true, linux: true, win32: true };

export type PluginSharedRoutedOutcome<TDaemon, TInProcess> =
  | { readonly routed: true; readonly result: TDaemon }
  | { readonly routed: false; readonly result: TInProcess };

const CONSUMER = 'catalog_plugin_shared' as const;
const OP_PREFIX = 'core.catalog.plugin.shared.' as const;
const owner = new AbortController();

export interface SharedCloudRouteSpec {
  readonly prefix: `core.${string}.`;
  readonly platforms: Readonly<Record<PlatformOperatingSystem, boolean>>;
  readonly clientIds: readonly [read: string, write: string];
}

const PLUGIN: SharedCloudRouteSpec = {
  prefix: OP_PREFIX,
  platforms: DAEMON_PLUGIN_SHARED_PLATFORMS,
  clientIds: [
    'electron-main:plugin-shared-read',
    'electron-main:plugin-shared-write',
  ],
};

export class PluginSharedOutageError extends CanopyOperationError {}

function wrapError(error: unknown): unknown {
  return error instanceof CanopyClientError
    ? new CanopyOperationError(error.payload, error)
    : error;
}

function isPreEffectDecline(
  error: unknown,
  prefix: string,
): boolean | 'outage' {
  if (!(error instanceof CanopyClientError)) return false;
  const { kind, code, message } = error.payload;
  if (
    kind === 'not_found' &&
    code === undefined &&
    message === DAEMON_LEASE_REQUIRED_MESSAGE
  ) {
    return 'outage';
  }
  return (
    code === `${prefix}accountMismatch` ||
    (kind === 'capability_unavailable' && code === `${prefix}hostUnattached`)
  );
}

function mayHaveSentHttpRequest(error: unknown): boolean {
  if (!(error instanceof CanopyClientError)) return true;
  const { kind, details } = error.payload;
  const hasHttpStatus =
    typeof details === 'object' &&
    details !== null &&
    !Array.isArray(details) &&
    typeof details['httpStatus'] === 'number';
  if (hasHttpStatus) {
    return kind !== 'unauthenticated' && kind !== 'permission_denied';
  }
  return (
    kind !== 'invalid_argument' &&
    kind !== 'capability_unavailable' &&
    kind !== 'permission_denied' &&
    kind !== 'unauthenticated'
  );
}

function accountChangedError(
  prefix: SharedCloudRouteSpec['prefix'],
): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'failed_precondition',
    code: `${prefix}accountMismatch`,
    message: 'The signed-in Canopy account changed. Try again.',
    retry: { kind: 'never' },
  });
}

async function initiatingCloudAccount(): Promise<string | null> {
  const held = peekCanopyCloudAccountId();
  if (held !== undefined) return held;
  try {
    return (await loadCanopyCloudAccount())?.account?.id ?? null;
  } catch {
    return null;
  }
}

export function currentCloudAccountId(): Promise<string | null> {
  return initiatingCloudAccount();
}

function onInitiatingAccount(initiating: string | null): boolean {
  const current = peekCanopyCloudAccountId();
  return current === undefined || current === initiating;
}

function bound<P extends { readonly _meta?: object }>(
  params: P,
  expectedCloudAccountId: string,
): P & { _meta: { expectedCloudAccountId: string } } {
  return { ...params, _meta: { ...params._meta, expectedCloudAccountId } };
}

export async function routeShared<TInProcess>(
  spec: SharedCloudRouteSpec,
  opSuffix: string,
  write: boolean,
  send: (
    client: ElectronDaemonClient,
    signal: AbortSignal,
    expectedCloudAccountId: string,
  ) => Promise<unknown>,
  inProcess: () => Promise<TInProcess>,
  beforeDaemonSend?: (expectedCloudAccountId: string) => Promise<void>,
  windowGate?: () => Promise<void>,
): Promise<PluginSharedRoutedOutcome<unknown, TInProcess>> {
  const initiatingCloudAccountId = await initiatingCloudAccount();
  const changed = (): CanopyOperationError => accountChangedError(spec.prefix);
  let gate = windowGate;
  const runGate = (): Promise<void> | undefined => {
    const pending = gate;
    gate = undefined;
    return pending?.();
  };
  const fallback = async (): Promise<
    PluginSharedRoutedOutcome<unknown, TInProcess>
  > => {
    if (!onInitiatingAccount(initiatingCloudAccountId)) {
      throw changed();
    }
    return {
      routed: false,
      result: await runWithCanopyCloudAccountBinding(
        initiatingCloudAccountId,
        changed,
        async () => {
          await runGate();
          return inProcess();
        },
      ),
    };
  };
  let platform: PlatformOperatingSystem;
  try {
    platform = hostPlatformOperatingSystem();
  } catch {
    return fallback();
  }
  const health = getElectronDaemonHealth();
  const outage = (
    reason?: ReturnType<typeof daemonUnreachableReason>,
  ): Promise<PluginSharedRoutedOutcome<unknown, TInProcess>> => {
    if (reason) health.noteFallback(CONSUMER, reason);
    return windowGate
      ? Promise.reject(
          new PluginSharedOutageError(daemonUnavailableError().payload),
        )
      : fallback();
  };
  if (!spec.platforms[platform]) return fallback();
  if (health.isLatched()) return outage();
  health.setConsumerEnabled(CONSUMER, true);
  let daemon: {
    session: { readonly client: ElectronDaemonClient };
    client: ElectronDaemonClient;
    signal: AbortSignal;
  } | null;
  try {
    let context: Awaited<ReturnType<typeof getElectronDaemonFilesContext>>;
    try {
      context = await getElectronDaemonFilesContext();
    } catch (error) {
      throw markUnreachable(error, 'host_unavailable');
    }
    if (!(await isSameDataRoot(context.canonicalDataRoot, getDataDir()))) {
      daemon = null;
    } else {
      const caller: CanopyCallerDescriptor = {
        principalId: 'local-desktop-user',
        clientInstanceId: spec.clientIds[write ? 1 : 0],
        authorityId: context.authorityId,
        interfaceKind: 'desktop',
        grants: [`${spec.prefix}${write ? 'write' : 'read'}`],
      };
      const conn = await getElectronDaemonConnections().get(
        caller,
        owner.signal,
      );
      daemon = conn.client.manifest.has(
        'operations',
        `${spec.prefix}${opSuffix}`,
      )
        ? { session: conn, client: conn.client, signal: conn.signal }
        : null;
    }
  } catch (error) {
    const reason = daemonUnreachableReason(error);
    if (reason !== null) return outage(reason);
    throw wrapError(error);
  }
  if (daemon === null) return fallback();
  const { session, client, signal } = daemon;
  const cloudAccountRoute = getDaemonDomainRoute<CloudAccountDaemonRoute>(
    DAEMON_DOMAIN_IDS.cloudAccount,
  );
  if (cloudAccountRoute) {
    await cloudAccountRoute.admissionIdentity(client).catch(() => undefined);
  }
  if (!onInitiatingAccount(initiatingCloudAccountId)) {
    throw changed();
  }
  if (initiatingCloudAccountId === null) return fallback();
  const expectedCloudAccountId = initiatingCloudAccountId;
  await runGate();
  await beforeDaemonSend?.(expectedCloudAccountId);
  if (!onInitiatingAccount(expectedCloudAccountId)) {
    throw changed();
  }
  let live: ElectronDaemonClient | undefined;
  let ended: unknown;
  try {
    live = signal.aborted ? undefined : session.client;
  } catch (error) {
    ended = error;
  }
  if (live !== client) {
    if (signal.aborted) ended = signal.reason;
    if (ended !== undefined && daemonUnreachableReason(ended) === null)
      throw wrapError(ended);
    return outage(
      daemonUnreachableReason(ended) ??
        daemonUnreachableReason(
          markUnreachable(new Error('session closed'), 'connection_lost'),
        ),
    );
  }
  try {
    const result = await send(client, signal, expectedCloudAccountId);
    if (write) noteCloudWriteSent();
    return { routed: true, result };
  } catch (error) {
    const declined = isPreEffectDecline(error, spec.prefix);
    if (declined) return declined === 'outage' ? outage() : fallback();
    if (!write) {
      const reason = daemonUnreachableReason(
        client.signal.aborted && !owner.signal.aborted
          ? markUnreachable(error, 'connection_lost')
          : error,
      );
      if (reason !== null) return outage(reason);
    } else if (mayHaveSentHttpRequest(error)) {
      noteCloudWriteSent();
    }
    throw wrapError(error);
  }
}

export function daemonPluginSharedList<TInProcess>(
  params: PluginSharedListParams,
  inProcess: () => Promise<TInProcess>,
  windowGate?: () => Promise<void>,
): Promise<PluginSharedRoutedOutcome<unknown, TInProcess>> {
  return routeShared(
    PLUGIN,
    'list',
    false,
    (c, signal, account) =>
      c.query('core.catalog.plugin.shared.list', bound(params, account), {
        signal,
      }),
    inProcess,
    undefined,
    windowGate,
  );
}

export function daemonPluginSharedGet<TInProcess>(
  params: PluginSharedGetParams,
  inProcess: () => Promise<TInProcess>,
  windowGate?: () => Promise<void>,
): Promise<PluginSharedRoutedOutcome<unknown, TInProcess>> {
  return routeShared(
    PLUGIN,
    'get',
    false,
    (c, signal, account) =>
      c.query('core.catalog.plugin.shared.get', bound(params, account), {
        signal,
      }),
    inProcess,
    undefined,
    windowGate,
  );
}

export function daemonPluginSharedCreate<TInProcess>(
  params: PluginSharedCreateParams,
  inProcess: () => Promise<TInProcess>,
  windowGate?: () => Promise<void>,
): Promise<PluginSharedRoutedOutcome<unknown, TInProcess>> {
  return routeShared(
    PLUGIN,
    'create',
    true,
    (c, signal, account) =>
      c.instruction(
        'core.catalog.plugin.shared.create',
        bound(params, account),
        { signal },
      ),
    inProcess,
    undefined,
    windowGate,
  );
}

export function daemonPluginSharedUpdate<TInProcess>(
  params: PluginSharedUpdateParams,
  inProcess: () => Promise<TInProcess>,
  beforeDaemonSend?: () => Promise<void>,
  windowGate?: () => Promise<void>,
): Promise<PluginSharedRoutedOutcome<unknown, TInProcess>> {
  return routeShared(
    PLUGIN,
    'update',
    true,
    (c, signal, account) =>
      c.instruction(
        'core.catalog.plugin.shared.update',
        bound(params, account),
        { signal },
      ),
    inProcess,
    beforeDaemonSend,
    windowGate,
  );
}

export function daemonPluginSharedDelete<TInProcess>(
  params: PluginSharedDeleteParams,
  inProcess: () => Promise<TInProcess>,
  beforeDaemonSend?: () => Promise<void>,
  windowGate?: () => Promise<void>,
): Promise<PluginSharedRoutedOutcome<unknown, TInProcess>> {
  return routeShared(
    PLUGIN,
    'delete',
    true,
    (c, signal, account) =>
      c.instruction(
        'core.catalog.plugin.shared.delete',
        bound(params, account),
        { signal },
      ),
    inProcess,
    beforeDaemonSend,
    windowGate,
  );
}

export function daemonPluginSharedPublishToPublic<TInProcess>(
  params: PluginSharedPublishToPublicParams,
  inProcess: () => Promise<TInProcess>,
  beforeDaemonSend?: () => Promise<void>,
  windowGate?: () => Promise<void>,
): Promise<PluginSharedRoutedOutcome<unknown, TInProcess>> {
  return routeShared(
    PLUGIN,
    'publishToPublic',
    true,
    (c, signal, account) =>
      c.instruction(
        'core.catalog.plugin.shared.publishToPublic',
        bound(params, account),
        {
          signal,
        },
      ),
    inProcess,
    beforeDaemonSend,
    windowGate,
  );
}

export function daemonPluginSharedRevokePublic<TInProcess>(
  params: PluginSharedRevokePublicParams,
  inProcess: () => Promise<TInProcess>,
  beforeDaemonSend?: () => Promise<void>,
  windowGate?: () => Promise<void>,
): Promise<PluginSharedRoutedOutcome<unknown, TInProcess>> {
  return routeShared(
    PLUGIN,
    'revokePublic',
    true,
    (c, signal, account) =>
      c.instruction(
        'core.catalog.plugin.shared.revokePublic',
        bound(params, account),
        {
          signal,
        },
      ),
    inProcess,
    beforeDaemonSend,
    windowGate,
  );
}
