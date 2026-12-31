import { type PlatformOperatingSystem } from '@canopy/core-runtime';
import {
  recordScriptDefinitionReadRoute,
  recordScriptDefinitionWriteRoute,
  type ScriptDefinitionReadRouteOperation,
  type ScriptDefinitionWriteRouteOperation,
} from '@canopy/desktop-shared/node/work-counters';
import type { CoreScriptTarget } from '@canopy/protocol/canopy-core';
import type { ElectronDaemonClient } from '../canopy-runtime/electron-daemon-host';
import { markDesktopW5ReadCacheDirty } from '../canopy-runtime/w5-read-cache-server';
import { readFromDaemon, scriptHostSelected } from './daemon-script-read-route';
import { forwardedScriptKey, writeToDaemon } from './daemon-script-write-route';

/**
 * Electron main's script definition reads on the daemon (CAN-7973 / CAN-9907).
 * The daemon reads the same workspace index, workspace manifest, canopy.json
 * and conductor.json, so on a selected host it answers list and get across
 * project, workspace-root and workspace-repo targets on both effective and
 * local layers via main's script session. A daemon that is latched or can't be
 * reached fails the read closed as `unavailable`, and nothing is read in
 * process (CAN-9913); a reached refusal is the answer. Each read is counted in
 * the `route` work counters.
 *
 * `upsert` and `delete` of any target kind go to the daemon on the same hosts,
 * which writes through its hosted W5 settings command over the same commit log,
 * and never write in process there: Electron main's own W5 writes need the
 * daemon too. The daemon's answer, or its loss, is the answer, and a daemon
 * that is latched or can't be reached refuses the write as unavailable, so a
 * retry with the same key reaches the daemon's receipts.
 */

/** Which hosts read script definitions from the daemon. macOS, Linux and Windows. */
export const DAEMON_SCRIPT_DEFINITION_READ_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = {
  darwin: true,
  linux: true,
  win32: true,
};

/** Reads only local state: a selected host (all targets and layers). */
export function selectDaemonScriptDefinitionRead(): boolean {
  return scriptHostSelected(DAEMON_SCRIPT_DEFINITION_READ_PLATFORMS);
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

/** Reads only local state: a selected host (all targets). */
export function selectDaemonScriptDefinitionWrite(): boolean {
  return scriptHostSelected(DAEMON_SCRIPT_DEFINITION_WRITE_PLATFORMS);
}

/**
 * The key a routed write is sent with. Pre-R019 workspace-root and
 * workspace-repo writes routed through this adapter using a principal-bound
 * key, while project writes routed through `core.workspace.scripts.update`
 * using the raw caller key. Keep each target kind's derivation so retries
 * across cutover hit existing W5 receipts.
 */
export function forwardedDefinitionKey(
  operation: `core.script.definition.${ScriptDefinitionWriteRouteOperation}`,
  target: CoreScriptTarget,
  principalId: string,
  idempotencyKey: string,
): string {
  if (target.kind === 'project') return idempotencyKey;
  return forwardedScriptKey(operation, principalId, idempotencyKey);
}

export function writeScriptDefinitionInDaemon<T>(
  operation: ScriptDefinitionWriteRouteOperation,
  selected: boolean,
  send: (session: ElectronDaemonClient) => Promise<T>,
  inProcess: () => Promise<T>,
  workspaceId?: string,
): Promise<T> {
  return writeToDaemon(
    selected,
    async (session) => {
      try {
        return await send(session);
      } finally {
        if (workspaceId)
          markDesktopW5ReadCacheDirty([{ kind: 'manifest', workspaceId }]);
      }
    },
    inProcess,
    (outcome) =>
      recordScriptDefinitionWriteRoute(
        operation,
        outcome === 'daemon.unavailable' ? 'daemon.failed' : outcome,
      ),
  );
}
