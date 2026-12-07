import type { CanopyCallerDescriptor } from '@canopy/protocol/canopy-core';
import { remoteBridgeOfCaller } from './desktop-ipc-caller';
import { LOCAL_DESKTOP_AUTHORITY_ID } from './desktop-runtime-identity';

/**
 * Which callers may take a daemon route (CAN-8983). Only Electron main's own
 * windows do: the window IPC caller main derives for a tracked window
 * (desktop-ipc-caller.ts deriveDesktopIpcCaller) and the renderer relay's
 * caller for the main and App Advisor surfaces (renderer-relay/relay.ts
 * rendererCaller). Every other caller, including a Remote Control bridge and
 * an agent action, is served in process as before the route existed; nothing
 * is refused.
 *
 * Routes over daemon-held records keep grant-only routing and do not use this
 * guard, because main's in-process path cannot see those records:
 * worker.pipeline.execution.get and .list for daemon-spawned runs (CAN-8769),
 * and worker.script.execution.stop of a daemon-owned run (CAN-7663).
 */

const LOCAL_WINDOW_CLIENT_INSTANCE_PREFIX = 'electron-web-contents:';
const RENDERER_RELAY_CLIENT_INSTANCE_PREFIX = 'renderer-relay:';

/** The relay surfaces of main's own windows. */
const MAIN_RELAY_PRINCIPALS: ReadonlySet<string> = new Set([
  'local-desktop-renderer:main',
  'local-desktop-renderer:app-advisor',
]);

function isLocalDesktopShape(caller: CanopyCallerDescriptor): boolean {
  return (
    caller.interfaceKind === 'desktop' &&
    caller.authorityId === LOCAL_DESKTOP_AUTHORITY_ID &&
    remoteBridgeOfCaller(caller) === null
  );
}

function isWindowIpcCaller(caller: CanopyCallerDescriptor): boolean {
  return (
    caller.principalId === 'local-desktop-user' &&
    caller.clientInstanceId.startsWith(LOCAL_WINDOW_CLIENT_INSTANCE_PREFIX)
  );
}

function isMainRelayCaller(caller: CanopyCallerDescriptor): boolean {
  return (
    MAIN_RELAY_PRINCIPALS.has(caller.principalId) &&
    caller.clientInstanceId.startsWith(RENDERER_RELAY_CLIENT_INSTANCE_PREFIX)
  );
}

/**
 * Whether `caller` may take a daemon route: one of main's own windows, by
 * window IPC or by its renderer relay surface. A principal counts only with
 * the client id its own issuer mints.
 */
export function isDaemonRoutableCaller(
  caller: CanopyCallerDescriptor | undefined,
): caller is CanopyCallerDescriptor {
  if (caller === undefined || !isLocalDesktopShape(caller)) return false;
  return isWindowIpcCaller(caller) || isMainRelayCaller(caller);
}

/**
 * The window IPC caller main derived for this exact sender. Routes that
 * receive the IPC event's sender bind to it; relay calls carry no sender and
 * never match.
 */
export function isDaemonRoutableWindowSender(
  caller: CanopyCallerDescriptor,
  senderId: number,
): boolean {
  return (
    isLocalDesktopShape(caller) &&
    caller.principalId === 'local-desktop-user' &&
    caller.clientInstanceId ===
      `${LOCAL_WINDOW_CLIENT_INSTANCE_PREFIX}${senderId}`
  );
}

/**
 * A window IPC caller main derived for one of its windows, never a relay
 * surface: the window-only rule for writes whose route sees only the caller
 * main built from the IPC event, not the event's sender (CAN-4413).
 */
export function isDaemonRoutableWindowCaller(
  caller: CanopyCallerDescriptor | undefined,
): caller is CanopyCallerDescriptor {
  return (
    caller !== undefined &&
    isLocalDesktopShape(caller) &&
    isWindowIpcCaller(caller)
  );
}
