import { createHash } from 'node:crypto';
import { canopyUnavailableError } from '@canopy/core-runtime/runtime/errors';
import { type PlatformOperatingSystem } from '@canopy/core-runtime';
import { recordScriptWriteRoute } from '@canopy/desktop-shared/node/work-counters';
import type {
  CanopyCallerDescriptor,
  WorkerScriptExecutionClearParams,
  WorkerScriptExecutionClearResult,
} from '@canopy/protocol/canopy-core';
import type { ElectronDaemonClient } from '../canopy-runtime/electron-daemon-host';
import { getElectronDaemonHealth } from '../canopy-runtime/electron-daemon-health';
import {
  forDaemonScriptScope,
  selectsScriptRuns,
  selectedScriptRoute,
  scriptRouteError,
} from './daemon-script-read-route';
import type * as DaemonScriptRoute from './daemon-script-route';

export type DaemonScriptRouteModule = typeof DaemonScriptRoute;

export const DAEMON_SCRIPT_WRITE_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = {
  darwin: true,
  linux: true,
  win32: true,
};

export function forwardedClearKey(
  principalId: string,
  idempotencyKey: string,
): string {
  return forwardedScriptKey(
    'worker.script.execution.clear',
    principalId,
    idempotencyKey,
  );
}

export function forwardedScriptKey(
  operation: string,
  principalId: string,
  idempotencyKey: string,
): string {
  return createHash('sha256')
    .update(`${operation}\0${principalId}\0${idempotencyKey}`)
    .digest('hex');
}

export async function writeToDaemon<T>(
  selected: boolean,
  send: (session: ElectronDaemonClient) => Promise<T>,
  inProcess: () => Promise<T>,
  record: (outcome: Parameters<typeof recordScriptWriteRoute>[1]) => void,
  scope?: WorkerScriptExecutionClearParams['scope'],
  connect: (route: DaemonScriptRouteModule) => Promise<ElectronDaemonClient> = (
    route,
  ) => route.daemonScriptSession(),
): Promise<T> {
  const route = await selectedScriptRoute(selected, scope);
  if (!route) {
    record('direct');
    return inProcess();
  }
  let session: ElectronDaemonClient | undefined;
  try {
    if (!getElectronDaemonHealth().isLatched()) {
      session = await connect(route);
      const result = await send(session);
      record('daemon.served');
      return result;
    }
  } catch (error) {
    if (session || !route.noteDaemonScriptFallback(error)) {
      record('daemon.failed');
      throw session || scope ? scriptRouteError(error) : error;
    }
  }
  record('daemon.unavailable');
  throw canopyUnavailableError(
    scope
      ? undefined
      : "The background service isn't reachable, so this change wasn't confirmed. Try again.",
    { kind: 'same_idempotency_key' },
  );
}

export function clearScriptRunInDaemon(
  params: WorkerScriptExecutionClearParams,
  caller: CanopyCallerDescriptor,
  idempotencyKey: string,
  inProcess: () => Promise<WorkerScriptExecutionClearResult>,
): Promise<WorkerScriptExecutionClearResult> {
  return writeToDaemon(
    selectsScriptRuns(DAEMON_SCRIPT_WRITE_PLATFORMS, params.scope, caller),
    (session) =>
      session.instruction(
        'worker.script.execution.clear',
        forDaemonScriptScope(params),
        {
          metadata: { idempotencyKey },
        },
      ),
    inProcess,
    (outcome) => recordScriptWriteRoute('clear', outcome),
    params.scope,
  );
}
