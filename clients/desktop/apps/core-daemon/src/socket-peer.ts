import { posix, win32 } from 'node:path';
import {
  loadLivingSocketPeer,
  loadSocketPeer,
  loadWindowsPipeSecurity,
  OwnedChildError,
  WINDOWS_PIPE_SECURITY_FILE,
  windowsPipePeerCapture,
  type SocketPeer,
  type WindowsPipeSecurity,
} from '@canopy/core-platform';
import { hostOperatingSystem } from '@canopy/core-platform/host-platform';
import type {
  PlatformByteStream,
  PlatformOperatingSystem,
  PlatformPipePeer,
} from '@canopy/core-runtime';
import {
  companionDirectory,
  daemonHostLocation,
  isWindowsLocalDrivePath,
} from './companion-paths';
import { DAEMON_W5_CONFINEMENT_ADDON_FILE } from './w5-worker-file';

export function daemonSocketPeerAddon(
  os: PlatformOperatingSystem | null = hostOperatingSystem(),
  location = daemonHostLocation(),
): string | undefined {
  if (os === null) return undefined;
  if (os === 'win32')
    return isWindowsLocalDrivePath(location.execPath)
      ? win32.join(
          win32.dirname(win32.normalize(location.execPath)),
          WINDOWS_PIPE_SECURITY_FILE,
        )
      : undefined;
  return posix.join(
    companionDirectory(posix, location),
    DAEMON_W5_CONFINEMENT_ADDON_FILE,
  );
}

export type DaemonSocketPeer =
  | { readonly read: (fd: number) => SocketPeer | null }
  | {
      readonly stream: (stream: PlatformByteStream) => PlatformPipePeer | null;
    }
  | { readonly unavailable: string };

export function loadDaemonLivingSocketPeer(
  os: PlatformOperatingSystem,
  addon: string | undefined,
): ((fd: number) => SocketPeer | null) | undefined {
  if (os !== 'linux' || addon === undefined) return undefined;
  try {
    return loadLivingSocketPeer(addon);
  } catch {
    return undefined;
  }
}

export function windowsStreamPeer(
  stream: PlatformByteStream,
): PlatformPipePeer | null {
  return stream.pipePeer?.() ?? null;
}

export function loadDaemonSocketPeer(
  os: PlatformOperatingSystem,
  addon: string | undefined,
  loadPipeSecurity: (
    file: string,
  ) => WindowsPipeSecurity = loadWindowsPipeSecurity,
): DaemonSocketPeer {
  if (addon === undefined) return { unavailable: 'no addon location' };
  if (os === 'win32') {
    let native: WindowsPipeSecurity;
    try {
      native = loadPipeSecurity(addon);
    } catch {
      return { unavailable: 'load failed' };
    }
    return windowsPipePeerCapture(native)
      ? { stream: windowsStreamPeer }
      : { unavailable: 'pipe addon records no peer' };
  }
  try {
    return { read: loadSocketPeer(os, addon) };
  } catch (error) {
    if (!(error instanceof OwnedChildError))
      return { unavailable: 'load failed' };
    return {
      unavailable: [error.code, error.reason, error.loadDiagnostic]
        .filter((part) => part !== undefined)
        .join(': '),
    };
  }
}
