import { type PlatformOperatingSystem } from '@canopy/core-runtime';
import {
  recordScriptDefinitionReadRoute,
  recordScriptDefinitionWriteRoute,
  type ScriptDefinitionReadRouteOperation,
  type ScriptDefinitionWriteRouteOperation,
} from '@canopy/desktop-shared/node/work-counters';
import type { CoreScriptTarget } from '@canopy/protocol/canopy-core';
import type { ElectronDaemonClient } from '../canopy-runtime/electron-daemon-host';
import { readFromDaemon, scriptHostSelected } from './daemon-script-read-route';
import { forwardedScriptKey, writeToDaemon } from './daemon-script-write-route';

/**
 * Electron main's script definition reads on the daemon (CAN-7973). The daemon
 * reads the same workspace manifest, canopy.json and conductor.json, so on a
 * selected host it answers a resolved list or get of a workspace target on
 * main's script session. Project targets and the local settings layer read
 * Electron main's own records and stay in process. A daemon that is latched
 * or can't be reached fails the read closed as `unavailable`, and nothing is
 * read in process (CAN-9913); a reached refusal is the answer. Each read is
 * counted in the `route` work counters.
 *
 * `upsert` and `delete` of a workspace target go to the daemon on the same
 * hosts, which writes through its hosted W5 settings command over the same
 * commit log, and never write in process there: Electron main's own W5 writes
 * need the daemon too. The daemon's answer, or its loss, is the answer, and a
 * daemon that is latched or can't be reached refuses the write as
 * unavailable, so a retry with the same key reaches the daemon's receipts.
 */

/** Which hosts read script definitions from the daemon. macOS, Linux and Windows. */
export const DAEMON_SCRIPT_DEFINITION_READ_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = {
  darwin: true,
  linux: true,
  win32: true,
};

/** Reads only local state: a selected host, a workspace target, the resolved layer. */
export function selectDaemonScriptDefinitionRead(
  target: CoreScriptTarget,
  layer: 'effective' | 'local' | undefined,
): boolean {
  return (
    scriptHostSelected(DAEMON_SCRIPT_DEFINITION_READ_PLATFORMS) &&
    target.kind !== 'project' &&
    layer !== 'local'
  );
}

export function readScriptDefinitionsInDaemon<T>(
  operation: ScriptDefinitionReadRouteOperation,
  selected: boolean,
  read: (session: ElectronDaemonClient) => Promise<T>,
  inProcess: () => Promise<T>,
): Promise<T> {
  return readFromDaemon(
    selected,
    read,
    inProcess,
    (outcome) => recordScriptDefinitionReadRoute(operation, outcome),
    'core.script.definition.daemonUnavailable',
  );
}

/** Which hosts write script definitions on the daemon. macOS, Linux and Windows. */
export const DAEMON_SCRIPT_DEFINITION_WRITE_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = {
  darwin: true,
  linux: true,
  win32: true,
};

/** Reads only local state: a selected host and a workspace target. */
export function selectDaemonScriptDefinitionWrite(
  target: CoreScriptTarget,
): boolean {
  return (
    scriptHostSelected(DAEMON_SCRIPT_DEFINITION_WRITE_PLATFORMS) &&
    target.kind !== 'project'
  );
}

/**
 * The key a routed write is sent with. The daemon scopes keys per peer, and
 * every routed write shares main's script session, so the caller's key is
 * bound to its principal, as the in-process receipts are.
 */
export const forwardedDefinitionKey: (
  operation: `core.script.definition.${ScriptDefinitionWriteRouteOperation}`,
  principalId: string,
  idempotencyKey: string,
) => string = forwardedScriptKey;

export function writeScriptDefinitionInDaemon<T>(
  operation: ScriptDefinitionWriteRouteOperation,
  selected: boolean,
  send: (session: ElectronDaemonClient) => Promise<T>,
  inProcess: () => Promise<T>,
): Promise<T> {
  return writeToDaemon(selected, send, inProcess, (outcome) =>
    recordScriptDefinitionWriteRoute(
      operation,
      outcome === 'daemon.unavailable' ? 'daemon.failed' : outcome,
    ),
  );
}
