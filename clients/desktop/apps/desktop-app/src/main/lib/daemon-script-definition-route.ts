import { createHash } from 'node:crypto';
import { CanopyClientError } from '@canopy/core-client';
import { hostPlatformOperatingSystem } from '@canopy/core-platform';
import {
  CanopyOperationError,
  type PlatformOperatingSystem,
} from '@canopy/core-runtime';
import {
  recordScriptDefinitionReadRoute,
  recordScriptDefinitionWriteRoute,
  type ScriptDefinitionReadRouteOperation,
  type ScriptDefinitionWriteRouteOperation,
} from '@canopy/desktop-shared/node/work-counters';
import type { CoreScriptTarget } from '@canopy/protocol/canopy-core';
import type { ElectronDaemonClient } from '../canopy-runtime/electron-daemon-host';
import { getElectronDaemonHealth } from '../canopy-runtime/electron-daemon-health';

/**
 * Electron main's script definition reads on the daemon (CAN-7973). The daemon
 * reads the same workspace manifest, canopy.json and conductor.json, so on a
 * selected host it answers a resolved list or get of a workspace target on
 * main's script session. Project targets and the local settings layer read
 * Electron main's own records and stay in process. An unreachable daemon
 * reads in process; a reached refusal is the answer. Each read is counted in
 * the `route` work counters, where it ran.
 *
 * `upsert` and `delete` of a workspace target go to the daemon on the same
 * hosts, which writes through its hosted W5 settings command over the same
 * commit log, and never write in process there: Electron main's own W5 writes
 * need the daemon too. The daemon's answer, or its loss, is the answer, and a
 * daemon that is latched or can't be reached refuses the write as
 * unavailable, so a retry with the same key reaches the daemon's receipts.
 */

/** Which hosts read script definitions from the daemon. Windows stays in process. */
export const DAEMON_SCRIPT_DEFINITION_READ_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = {
  darwin: true,
  linux: true,
  win32: false,
};

function hostPlatform(): PlatformOperatingSystem | null {
  try {
    return hostPlatformOperatingSystem();
  } catch {
    return null;
  }
}

/** Reads only local state: a selected host, a workspace target, the resolved layer. */
export function selectDaemonScriptDefinitionRead(
  target: CoreScriptTarget,
  layer: 'effective' | 'local' | undefined,
): boolean {
  const platform = hostPlatform();
  return (
    platform !== null &&
    DAEMON_SCRIPT_DEFINITION_READ_PLATFORMS[platform] === true &&
    target.kind !== 'project' &&
    layer !== 'local' &&
    !getElectronDaemonHealth().isLatched()
  );
}

/** One script definition read: the daemon's answer when selected, else `inProcess`. */
export async function readScriptDefinitionsInDaemon<T>(
  operation: ScriptDefinitionReadRouteOperation,
  selected: boolean,
  read: (session: ElectronDaemonClient) => Promise<T>,
  inProcess: () => Promise<T>,
): Promise<T> {
  if (!selected) {
    recordScriptDefinitionReadRoute(operation, 'direct');
    return inProcess();
  }
  const route = await import('./daemon-script-route');
  let answer: T;
  try {
    answer = await route.onDaemonScriptSession(read);
  } catch (error) {
    if (route.noteDaemonScriptFallback(error)) {
      recordScriptDefinitionReadRoute(operation, 'daemon.fallback');
      return inProcess();
    }
    recordScriptDefinitionReadRoute(operation, 'daemon.refused');
    throw error instanceof CanopyClientError
      ? new CanopyOperationError(error.payload, error)
      : error;
  }
  recordScriptDefinitionReadRoute(operation, 'daemon.served');
  return answer;
}

/** Which hosts write script definitions on the daemon. Windows stays in process. */
export const DAEMON_SCRIPT_DEFINITION_WRITE_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = {
  darwin: true,
  linux: true,
  win32: false,
};

/** Reads only local state: a selected host and a workspace target. */
export function selectDaemonScriptDefinitionWrite(
  target: CoreScriptTarget,
): boolean {
  const platform = hostPlatform();
  return (
    platform !== null &&
    DAEMON_SCRIPT_DEFINITION_WRITE_PLATFORMS[platform] === true &&
    target.kind !== 'project'
  );
}

/**
 * The key a routed write is sent with. The daemon scopes keys per peer, and
 * every routed write shares main's script session, so the caller's key is
 * bound to its principal, as the in-process receipts are.
 */
export function forwardedDefinitionKey(
  operation: `core.script.definition.${ScriptDefinitionWriteRouteOperation}`,
  principalId: string,
  idempotencyKey: string,
): string {
  return createHash('sha256')
    .update(`${operation}\0${principalId}\0${idempotencyKey}`)
    .digest('hex');
}

function writeUnavailable(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'unavailable',
    message:
      "The background service isn't reachable, so this change wasn't confirmed. Try again.",
    retry: { kind: 'same_idempotency_key' },
  });
}

/**
 * One script definition write: the daemon's answer when selected, else
 * `inProcess`. A selected write never runs in process.
 */
export async function writeScriptDefinitionInDaemon<T>(
  operation: ScriptDefinitionWriteRouteOperation,
  selected: boolean,
  send: (session: ElectronDaemonClient) => Promise<T>,
  inProcess: () => Promise<T>,
): Promise<T> {
  if (!selected) {
    recordScriptDefinitionWriteRoute(operation, 'direct');
    return inProcess();
  }
  if (getElectronDaemonHealth().isLatched()) {
    recordScriptDefinitionWriteRoute(operation, 'daemon.failed');
    throw writeUnavailable();
  }
  const route = await import('./daemon-script-route');
  let session: ElectronDaemonClient;
  try {
    session = await route.daemonScriptSession();
  } catch (error) {
    recordScriptDefinitionWriteRoute(operation, 'daemon.failed');
    throw route.noteDaemonScriptFallback(error) ? writeUnavailable() : error;
  }
  let answer: T;
  try {
    answer = await send(session);
  } catch (error) {
    recordScriptDefinitionWriteRoute(operation, 'daemon.failed');
    throw error instanceof CanopyClientError
      ? new CanopyOperationError(error.payload, error)
      : error;
  }
  recordScriptDefinitionWriteRoute(operation, 'daemon.served');
  return answer;
}
