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
import { isReadLeaseLost } from '../canopy-runtime/daemon-read-lease';
import { getElectronDaemonHealth } from '../canopy-runtime/electron-daemon-health';
import { isDaemonRoutableCaller } from '../canopy-runtime/daemon-routable-caller';
import { LOCAL_DESKTOP_AUTHORITY_ID } from '../canopy-runtime/desktop-runtime-identity';
import type * as DaemonScriptRoute from './daemon-script-route';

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

export function scriptRouteError(error: unknown): unknown {
  return error instanceof CanopyClientError
    ? new CanopyOperationError(error.payload, error)
    : error;
}

type ReadOutcome = Parameters<typeof recordScriptReadRoute>[1];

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
      if (!route.noteDaemonScriptFallback(error) && !isReadLeaseLost(error)) {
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
