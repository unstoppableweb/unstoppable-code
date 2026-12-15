import { CanopyClientError } from '@canopy/core-client';
import { hostPlatformOperatingSystem } from '@canopy/core-platform';
import {
  CanopyOperationError,
  canopyUnavailableError,
} from '@canopy/core-runtime/runtime/errors';
import { type PlatformOperatingSystem } from '@canopy/core-runtime';
import {
  recordScriptReadRoute,
  type ScriptReadRouteOperation,
} from '@canopy/desktop-shared/node/work-counters';
import {
  CANOPY_IN_PROCESS_WORKER_TARGET_ID,
  type CanopyCallerDescriptor,
  type WorkerScriptScope,
} from '@canopy/protocol/canopy-core';
import { markIpcOperationPayload } from '@canopy/desktop-shared/ipc/operation-failure';
import type { ElectronDaemonClient } from '../canopy-runtime/electron-daemon-host';
import { getElectronDaemonHealth } from '../canopy-runtime/electron-daemon-health';
import { isDaemonRoutableCaller } from '../canopy-runtime/daemon-routable-caller';
import { LOCAL_DESKTOP_AUTHORITY_ID } from '../canopy-runtime/desktop-runtime-identity';
import type * as DaemonScriptRoute from './daemon-script-route';

/**
 * Electron main's script run reads on the daemon (CAN-7663). The daemon reads
 * the same run logs and process table, so on a selected host it answers them
 * on main's script session for main's own windows. A daemon that is latched
 * or can't be reached, or a session that closes under the read, fails the
 * read closed as `unavailable`, and nothing is read in process (CAN-9913); a
 * reached refusal is the answer. Like the code-graph status reads, these send
 * no route telemetry event; each read is counted in the `route` work counters.
 */

/** Which hosts read script runs from the daemon. macOS, Linux and Windows. */
export const DAEMON_SCRIPT_READ_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = {
  darwin: true,
  linux: true,
  win32: true,
};

export function scriptHostSelected(
  platforms: Readonly<Record<PlatformOperatingSystem, boolean>>,
): boolean {
  try {
    return platforms[hostPlatformOperatingSystem()];
  } catch {
    return false;
  }
}

/**
 * Whether `scope` names this desktop's own worktree on its bundled worker:
 * no authority or this desktop's own, and no target or the bundled worker,
 * which both script workers treat alike (CAN-9913).
 */
export function selectsScriptRuns(
  platforms: Readonly<Record<PlatformOperatingSystem, boolean>>,
  scope: WorkerScriptScope,
  caller: CanopyCallerDescriptor,
): boolean {
  return (
    isDaemonRoutableCaller(caller) &&
    scriptHostSelected(platforms) &&
    (scope.authorityId === undefined ||
      scope.authorityId === LOCAL_DESKTOP_AUTHORITY_ID) &&
    (scope.targetId === undefined ||
      scope.targetId === CANOPY_IN_PROCESS_WORKER_TARGET_ID)
  );
}

/**
 * `params` as the daemon takes them: this desktop's own authority dropped,
 * since the daemon serves the worktree under its own (CAN-9913). The target
 * is kept for the daemon to check.
 */
export function forDaemonScriptScope<T extends { scope: WorkerScriptScope }>(
  params: T,
): T {
  const { authorityId, ...scope } = params.scope;
  return authorityId === LOCAL_DESKTOP_AUTHORITY_ID
    ? { ...params, scope }
    : params;
}

export async function selectedScriptRoute(
  selected: boolean,
  scope?: WorkerScriptScope,
): Promise<typeof DaemonScriptRoute | undefined> {
  if (!selected) return;
  const route = await import('./daemon-script-route');
  if (!scope || route.isDaemonScriptRunLogPlace(scope)) return route;
}

const LEASE_REQUIRED_MESSAGE =
  'This operation requires a live client lease on this connection.';

function isLeaseRefusal(error: unknown): boolean {
  const payload =
    error instanceof CanopyClientError || error instanceof CanopyOperationError
      ? error.payload
      : undefined;
  return (
    payload?.kind === 'not_found' &&
    payload.code === undefined &&
    payload.message === LEASE_REQUIRED_MESSAGE
  );
}

export function scriptRouteError(error: unknown): unknown {
  return error instanceof CanopyClientError
    ? new CanopyOperationError(error.payload, error)
    : error;
}

type ReadOutcome = Parameters<typeof recordScriptReadRoute>[1];

/**
 * Run and definition reads use the same session and outage contract. Only
 * the IPC marker carries a presentation code. The protocol declares neither
 * code. A session loss can happen after the daemon has begun reading.
 */
export async function readFromDaemon<T>(
  selected: boolean,
  read: (session: ElectronDaemonClient) => Promise<T>,
  inProcess: () => Promise<T>,
  record: (outcome: ReadOutcome) => void,
  code:
    | 'worker.script.read.daemonUnavailable'
    | 'core.script.definition.daemonUnavailable',
  scope?: WorkerScriptScope,
): Promise<T> {
  const route = await selectedScriptRoute(selected, scope);
  if (!route) {
    record('direct');
    return inProcess();
  }
  const latched = getElectronDaemonHealth().isLatched();
  if (!latched) {
    try {
      const result = await route.onDaemonScriptSession(read);
      record('daemon.served');
      return result;
    } catch (error) {
      if (!route.noteDaemonScriptFallback(error) && !isLeaseRefusal(error)) {
        record('daemon.refused');
        throw scriptRouteError(error);
      }
    }
  }
  record('daemon.unavailable');
  const error = canopyUnavailableError();
  throw markIpcOperationPayload(error, {
    ...error.payload,
    code,
    details: { effects: latched ? 'none' : 'unknown' },
  });
}

export function readScriptRunsInDaemon<T>(
  operation: ScriptReadRouteOperation,
  scope: WorkerScriptScope,
  caller: CanopyCallerDescriptor,
  read: (session: ElectronDaemonClient) => Promise<T>,
  inProcess: () => Promise<T>,
): Promise<T> {
  return readFromDaemon(
    selectsScriptRuns(DAEMON_SCRIPT_READ_PLATFORMS, scope, caller),
    read,
    inProcess,
    (outcome) => recordScriptReadRoute(operation, outcome),
    'worker.script.read.daemonUnavailable',
    scope,
  );
}
