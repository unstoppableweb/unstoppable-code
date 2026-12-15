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

/**
 * Electron main's clear of a finished script run on the daemon (CAN-7663).
 * Both hosts change the run logs under the same cross-process lock
 * (CAN-5839), so on a selected host the daemon removes the run, sent with the
 * caller's key. A daemon that is latched or can't be reached before the send
 * fails the clear closed as `unavailable`, so a retry with the same key
 * reaches the daemon, and nothing is cleared in process (CAN-9913); once
 * sent, the daemon's answer, or its loss, is the answer. Each clear is
 * counted in the `route` work counters.
 */

/** Which hosts clear script runs on the daemon. macOS, Linux and Windows. */
export const DAEMON_SCRIPT_WRITE_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = {
  darwin: true,
  linux: true,
  win32: true,
};

/**
 * The key a routed clear is sent with. The daemon scopes keys per peer, and
 * every routed clear shares main's script session, so the caller's key is
 * bound to its principal, as the in-process handler scopes it.
 */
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

/**
 * A write may only report a pre-send outage until it has a session.
 * After that point a lost response must never cause a local replay.
 */
export async function writeToDaemon<T>(
  selected: boolean,
  send: (session: ElectronDaemonClient) => Promise<T>,
  inProcess: () => Promise<T>,
  record: (outcome: Parameters<typeof recordScriptWriteRoute>[1]) => void,
  scope?: WorkerScriptExecutionClearParams['scope'],
): Promise<T> {
  const route = await selectedScriptRoute(selected, scope);
  if (!route) {
    record('direct');
    return inProcess();
  }
  let session: ElectronDaemonClient | undefined;
  try {
    if (!getElectronDaemonHealth().isLatched()) {
      session = await route.daemonScriptSession();
      const result = await send(session);
      record('daemon.served');
      return result;
    }
  } catch (error) {
    if (session || !route.noteDaemonScriptFallback(error)) {
      record('daemon.failed');
      // Definition writes preserve a non-outage session acquisition error.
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
