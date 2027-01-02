import { CanopyClientError } from '@canopy/core-client';
import { type PlatformOperatingSystem } from '@canopy/core-runtime';
import { CanopyOperationError } from '@canopy/core-runtime/runtime/errors';
import { markIpcOperationPayload } from '@canopy/desktop-shared/ipc/operation-failure';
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
import {
  forwardedScriptKey,
  writeToDaemon,
  type DaemonScriptRouteModule,
} from './daemon-script-write-route';

export const DAEMON_SCRIPT_DEFINITION_READ_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = {
  darwin: true,
  linux: true,
  win32: true,
};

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

export const DAEMON_SCRIPT_DEFINITION_WRITE_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = {
  darwin: true,
  linux: true,
  win32: true,
};

export function selectDaemonScriptDefinitionWrite(): boolean {
  return scriptHostSelected(DAEMON_SCRIPT_DEFINITION_WRITE_PLATFORMS);
}

export function forwardedDefinitionKey(
  operation: `core.script.definition.${ScriptDefinitionWriteRouteOperation}`,
  target: CoreScriptTarget,
  principalId: string,
  idempotencyKey: string,
): string {
  if (target.kind === 'project') return idempotencyKey;
  return forwardedScriptKey(operation, principalId, idempotencyKey);
}

function isUnprovenAppRefusal(error: unknown): boolean {
  return (
    error instanceof CanopyClientError &&
    error.payload.code === undefined &&
    (error.payload.kind === 'capability_unavailable' ||
      error.payload.kind === 'permission_denied')
  );
}

function restartToSaveScripts(): CanopyOperationError {
  const error = new CanopyOperationError({
    kind: 'unavailable',
    message:
      "Couldn't save this script because the background service doesn't recognize this app. Restart the app and try again.",
    retry: { kind: 'never' },
  });
  return markIpcOperationPayload(error, {
    ...error.payload,
    code: 'core.script.definition.daemonUnavailable',
    details: { effects: 'none' },
    retry: { kind: 'same_request' },
  });
}

export function writeScriptDefinitionInDaemon<T>(
  operation: ScriptDefinitionWriteRouteOperation,
  selected: boolean,
  send: (session: ElectronDaemonClient) => Promise<T>,
  inProcess: () => Promise<T>,
  workspaceId?: string,
): Promise<T> {
  let route: DaemonScriptRouteModule | undefined;
  const sendProven = async (session: ElectronDaemonClient): Promise<T> => {
    try {
      return await send(session);
    } catch (error) {
      if (!isUnprovenAppRefusal(error)) throw error;
    }
    const proven = await route?.provenDaemonScriptDefinitionSession(
      `core.script.definition.${operation}`,
    );
    if (!proven) throw restartToSaveScripts();
    try {
      return await send(proven);
    } catch (error) {
      throw isUnprovenAppRefusal(error) ? restartToSaveScripts() : error;
    }
  };
  return writeToDaemon(
    selected,
    async (session) => {
      try {
        return await sendProven(session);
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
    undefined,
    (loaded) => {
      route = loaded;
      return loaded.daemonScriptDefinitionSession();
    },
  );
}
