/**
 * Electron main's read-only `core.config.get` query on the core daemon
 * (CAN-3166).
 *
 * On macOS, Linux, and Windows, main opens a lazy read-only peer session
 * holding `core.config.read` and asks the daemon, which reads the same
 * `preferences.json` and `app-workspaces/app-advisor/settings.json` under the
 * same data root with `readMayRecover: () => false` (never writing to disk).
 *
 * Pre-send fallbacks only: unselected host, daemon latched
 * unreachable, a data root main spells differently from the daemon's canonical
 * root, an unreachable session open (noted once on `config_reads`), or an older
 * daemon whose manifest does not advertise the operation. A connection lost
 * mid-read, a lapsed lease (`not_found` without `core.config.notFound`),
 * `permission_denied` (for example an unproven peer attaching on Windows), or
 * `capability_unavailable` (such as `git` namespace in `github` prefix mode)
 * also falls back to in-process. Every other refusal (`core.config.notFound`,
 * `invalid_argument`, `core.config.invalidState`) stands as the answer.
 *
 * This computer's own windows (their window IPC and renderer relay callers,
 * and the preferences reads main makes for a window that is not a Remote
 * Control bridge) take {@link readConfigNamespaceInDaemonFailClosed} instead
 * (CAN-9913 PR 7.11n, Ruling 17:00 option b): a latched daemon, one found
 * unreachable (its host setup included), a session lost under the read, a
 * lapsed lease and a stopping daemon (`core.runtime.notAdmitted`, CAN-9913 L7
 * C1) refuse as `unavailable` (retry `same_request`), and nothing is read in
 * process. Only a daemon that doesn't serve the read (another data root, an
 * unadvertised operation, `permission_denied`, any other
 * `capability_unavailable`) still reads in process there. A Remote Control
 * bridge keeps the path above unchanged (CAN-8398).
 */
import type { z } from 'zod';
import { CanopyClientError } from '@canopy/core-client';
import { hostPlatformOperatingSystem } from '@canopy/core-platform';
import {
  CanopyOperationError,
  type PlatformOperatingSystem,
} from '@canopy/core-runtime';
import {
  CANOPY_NOT_ADMITTED_CODE,
  CONFIG_GRANTS,
  type CanopyCallerDescriptor,
  type ConfigGetParamsSchema,
  type ConfigGetResult,
} from '@canopy/protocol/canopy-core';
import { getDataDir, isSameDataRoot } from '../lib/paths';
import {
  getElectronDaemonConnections,
  getElectronDaemonFilesContext,
} from './electron-daemon-access';
import {
  daemonUnreachableReason,
  markUnreachable,
} from './electron-daemon-connection';
import { getElectronDaemonHealth } from './electron-daemon-health';
import { daemonWorktreeReadUnavailable } from './electron-daemon-worktree-access';
import type { ElectronDaemonClient } from './electron-daemon-host';

/** Which hosts route `core.config.*` reads to the daemon. */
export const DAEMON_CONFIG_READ_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = {
  darwin: true,
  linux: true,
  win32: true,
};

type ConfigReadOperation = 'core.config.get';

function hostPlatform(): PlatformOperatingSystem | null {
  try {
    return hostPlatformOperatingSystem();
  } catch {
    return null;
  }
}

/** Reads only local state: whether this host routes config reads at all. */
function isConfigReadHost(): boolean {
  const platform = hostPlatform();
  return platform !== null && DAEMON_CONFIG_READ_PLATFORMS[platform] === true;
}

// Process-lifetime controller: its signal is intentionally never aborted, so
// `session.signal.aborted && !owner.signal.aborted` unambiguously detects a
// dropped daemon connection rather than a caller-initiated cancellation.
const owner = new AbortController();
const IN_PROCESS = Symbol('in process');

async function askDaemon<T>(
  operation: ConfigReadOperation,
  ask: (session: ElectronDaemonClient) => Promise<T>,
): Promise<T | typeof IN_PROCESS> {
  getElectronDaemonHealth().setConsumerEnabled('config_reads', true);
  const dataDir = getDataDir();
  let context: { authorityId: string; canonicalDataRoot: string };
  try {
    context = await getElectronDaemonFilesContext();
  } catch (error) {
    // Without a trusted host no daemon can start.
    throw markUnreachable(error, 'host_unavailable');
  }
  if (!(await isSameDataRoot(context.canonicalDataRoot, dataDir)))
    return IN_PROCESS;
  const caller: CanopyCallerDescriptor = {
    principalId: 'local-desktop-user',
    clientInstanceId: 'electron-main:config-reads',
    authorityId: context.authorityId,
    interfaceKind: 'desktop',
    grants: [CONFIG_GRANTS.read],
  };
  const session = (
    await getElectronDaemonConnections().get(caller, owner.signal)
  ).client;
  if (!session.manifest.has('operations', operation)) return IN_PROCESS;
  try {
    return await ask(session);
  } catch (error) {
    throw session.signal.aborted && !owner.signal.aborted
      ? markUnreachable(error, 'connection_lost')
      : error;
  }
}

function refusalPayload(
  error: unknown,
): CanopyClientError['payload'] | undefined {
  return error instanceof CanopyClientError ||
    error instanceof CanopyOperationError
    ? error.payload
    : undefined;
}

/** An unproven-peer grant refusal, or an operation/mode the daemon doesn't serve. */
function notServedByDaemon(error: unknown): boolean {
  const payload = refusalPayload(error);
  return (
    payload?.kind === 'capability_unavailable' ||
    payload?.kind === 'permission_denied'
  );
}

/**
 * A lapsed lease (`not_found` that is never `core.config.notFound`), or a
 * stopping daemon that admitted nothing.
 */
function refusedBeforeRead(error: unknown): boolean {
  const payload = refusalPayload(error);
  return (
    (payload?.kind === 'not_found' &&
      payload.code !== 'core.config.notFound') ||
    payload?.code === CANOPY_NOT_ADMITTED_CODE
  );
}

/** What a selected read does on a daemon outage: read in process, or refuse. */
type OnOutage<T> = () => Promise<T>;

async function readOnDaemon<T>(
  operation: ConfigReadOperation,
  ask: (session: ElectronDaemonClient) => Promise<T>,
  inProcess: () => Promise<T>,
  onOutage: OnOutage<T>,
): Promise<T> {
  if (!isConfigReadHost()) return inProcess();
  if (getElectronDaemonHealth().isLatched()) return onOutage();
  // The in-process read runs after the try, so its failure is never
  // classified as a daemon error.
  let answer: T | typeof IN_PROCESS;
  try {
    answer = await askDaemon(operation, ask);
  } catch (error) {
    const reason = daemonUnreachableReason(error);
    if (reason !== null) {
      getElectronDaemonHealth().noteFallback('config_reads', reason);
      return onOutage();
    }
    if (refusedBeforeRead(error)) return onOutage();
    if (notServedByDaemon(error)) return inProcess();
    throw error instanceof CanopyClientError
      ? new CanopyOperationError(error.payload, error)
      : error;
  }
  return answer === IN_PROCESS ? inProcess() : answer;
}

export type DaemonConfigGetParams = z.input<typeof ConfigGetParamsSchema>;

/** Namespaced desktop config read: the daemon's answer when selected, else `inProcess`. */
export function readConfigNamespaceInDaemon(
  params: DaemonConfigGetParams,
  inProcess: () => Promise<ConfigGetResult>,
): Promise<ConfigGetResult> {
  return readOnDaemon(
    'core.config.get',
    (session) => session.query('core.config.get', params),
    inProcess,
    inProcess,
  );
}

/**
 * This computer's own window's namespaced config read (CAN-9913 PR 7.11n): as
 * {@link readConfigNamespaceInDaemon}, except that a daemon outage (latched,
 * unreachable, a lost session, a lapsed lease or a stopping daemon) refuses
 * as `unavailable` with retry `same_request`, and nothing is read in process.
 */
export function readConfigNamespaceInDaemonFailClosed(
  params: DaemonConfigGetParams,
  inProcess: () => Promise<ConfigGetResult>,
): Promise<ConfigGetResult> {
  return readOnDaemon(
    'core.config.get',
    (session) => session.query('core.config.get', params),
    inProcess,
    () => Promise.reject(daemonWorktreeReadUnavailable()),
  );
}
