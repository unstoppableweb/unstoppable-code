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

/** All platforms serve shared-plugin ops: HTTP cloud calls, not local reads. */
export const DAEMON_PLUGIN_SHARED_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = { darwin: true, linux: true, win32: true };

export type PluginSharedRoutedOutcome<TDaemon, TInProcess> =
  | { readonly routed: true; readonly result: TDaemon }
  | { readonly routed: false; readonly result: TInProcess };

const CONSUMER = 'catalog_plugin_shared' as const;
const OP_PREFIX = 'core.catalog.plugin.shared.' as const;
const owner = new AbortController();

/**
 * A hosted share family this route serves (CAN-9911 S2: shared skills too).
 * Its peer-only grants are `<prefix>read` and `<prefix>write`.
 */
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

/**
 * A window's call the daemon could not take before anything was sent
 * (CAN-9913 7.11aq): code-free, retryable `unavailable`. The IPC handlers
 * answer it as a failed result (create and update as a retryable,
 * not-committed share failure), never as a rejection.
 */
export class PluginSharedOutageError extends CanopyOperationError {}

function wrapError(error: unknown): unknown {
  return error instanceof CanopyClientError
    ? new CanopyOperationError(error.payload, error)
    : error;
}

/**
 * The only daemon failures main may re-run in process: exact typed codes the
 * daemon returns before any cloud request (`true`), or a lease that lapsed
 * before the op ran (`'outage'`). Anything else may follow a sent write, and
 * re-running it would write to the cloud twice (CAN-9911).
 */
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
    // The daemon's cloud account is not main's; nothing was sent.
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

/**
 * CAN-9911: main's signed-in account changed (switch or sign-out) between the
 * call starting and its send. Thrown before any daemon send or in-process run,
 * so nothing reaches the cloud under an account the caller did not start on.
 */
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

/**
 * The account a call starts on (CAN-9911): main's snapshot when it holds one,
 * else one read of the stored account (the read in-process credential
 * resolution makes), so the call never adopts an account that settles later.
 * An unreadable account store reads as signed out.
 */
async function initiatingCloudAccount(): Promise<string | null> {
  const held = peekCanopyCloudAccountId();
  if (held !== undefined) return held;
  try {
    return (await loadCanopyCloudAccount())?.account?.id ?? null;
  } catch {
    return null;
  }
}

/**
 * Main's cloud account now, read as a call's initiating account is read
 * (CAN-10585): an in-process send's last check that its captured credentials
 * are still main's account. Signed out reads as null.
 *
 * It deliberately trusts main's held snapshot, exactly as the initiating
 * read does, instead of reading the store again: the in-process and daemon
 * paths then judge "same account" from the same source. Main replaces the
 * snapshot on every sign-in, sign-out and switch, and main's other cached
 * account reads also keep a held account when the store turns unreadable.
 */
export function currentCloudAccountId(): Promise<string | null> {
  return initiatingCloudAccount();
}

/**
 * Whether main is still on the call's initiating account. A snapshot that is
 * not loaded (undefined) is no other account: the daemon call carries the
 * initiating account and every in-process credential is bound to it.
 */
function onInitiatingAccount(initiating: string | null): boolean {
  const current = peekCanopyCloudAccountId();
  return current === undefined || current === initiating;
}

/** Adds main's expected cloud account to a call's `_meta` (CAN-9911). */
function bound<P extends { readonly _meta?: object }>(
  params: P,
  expectedCloudAccountId: string,
): P & { _meta: { expectedCloudAccountId: string } } {
  return { ...params, _meta: { ...params._meta, expectedCloudAccountId } };
}

/**
 * Routes one shared-plugin op. Every write (`write: true`) is cloud-write
 * tracked: a daemon success, or a failure that may follow a sent request,
 * marks the enclosing `trackCloudWrites` scope, as the in-process client does
 * for every non-GET request (CAN-9911).
 *
 * CAN-9913 PR 7.11aq: `windowGate` marks a call from this computer's own
 * windows. A daemon outage before anything is sent (latched, unreachable, a
 * dropped read session, a lapsed lease) then refuses as retryable
 * `unavailable` with no operation code, nothing runs in process, and the
 * gate (main's authenticated capability check) never runs: it runs only once
 * the daemon has admitted the call, just before the send, or inside the
 * in-process run's account binding. Remote Control keeps the in-process
 * fallback and checks capability before routing.
 */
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
  /** Main's pre-send checks, given the account the send will carry. */
  beforeDaemonSend?: (expectedCloudAccountId: string) => Promise<void>,
  windowGate?: () => Promise<void>,
): Promise<PluginSharedRoutedOutcome<unknown, TInProcess>> {
  // CAN-9911: the account the call started on is authoritative end to end.
  // Never re-derived: after every await before the send it must still be
  // main's account, the daemon call carries it, and every in-process run is
  // bound to it, so a switch, sign-out or sign-in never moves the call onto
  // another account.
  const initiatingCloudAccountId = await initiatingCloudAccount();
  const changed = (): CanopyOperationError => accountChangedError(spec.prefix);
  // A window's gate runs at most once: a pre-effect decline after it ran
  // falls back without checking again.
  let gate = windowGate;
  const runGate = (): Promise<void> | undefined => {
    const pending = gate;
    gate = undefined;
    return pending?.();
  };
  // Every in-process run stays on the initiating account: refused when main
  // is already on another, and every credential it resolves must be that
  // account's (or none, when the call started signed out).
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
  // A daemon outage before anything was sent: refused for a window,
  // otherwise run in process.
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
  // Null when the call stays in process (another data root, or no daemon
  // operation): that fallback runs after the try, so its failure is never
  // classified as a daemon error.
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
        // Both grants are peer-only: the daemon gives them to this proven
        // desktop peer alone, so another peer sees the op unadvertised.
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
  // CAN-6997 / CAN-9911: wait for any in-flight cloud-account custody
  // provisioning or account-switch reconciliation on this session before
  // binding the signed-in account and sending to the daemon.
  const cloudAccountRoute = getDaemonDomainRoute<CloudAccountDaemonRoute>(
    DAEMON_DOMAIN_IDS.cloudAccount,
  );
  if (cloudAccountRoute) {
    await cloudAccountRoute.admissionIdentity(client).catch(() => undefined);
  }
  // CAN-9911: the admission wait never moves the call onto another account.
  if (!onInitiatingAccount(initiatingCloudAccountId)) {
    throw changed();
  }
  // Signed out at the start: no account to bind, so the call runs in process
  // (bound to signed out).
  if (initiatingCloudAccountId === null) return fallback();
  // The daemon refuses before any cloud call when its credential is not the
  // initiating account's.
  const expectedCloudAccountId = initiatingCloudAccountId;
  await runGate();
  await beforeDaemonSend?.(expectedCloudAccountId);
  if (!onInitiatingAccount(expectedCloudAccountId)) {
    throw changed();
  }
  // CAN-10540: the gate and the pre-send checks awaited, so ask the
  // connection service again for the session's client before sending. Its
  // getter refuses once the session ended, or while the lease replaces a lost
  // connection, and a client it replaced is not the one this call was
  // admitted on. Either way nothing was sent. The session lifetime's reason,
  // else the getter's, tells why. A lost connection or lease is tagged
  // unreachable: a pre-send outage, refused for a window and run in process
  // for Remote Control. A deliberate end (a W5 recovery hold, quit, a close)
  // is untagged and passed on, as the connection service's own refusals are:
  // nothing runs in process.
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
