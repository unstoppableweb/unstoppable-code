import { posix, win32 } from 'node:path';
import {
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

/**
 * The addon that reads a local connection's peer identity (CAN-6986), staged
 * beside the daemon. macOS and Linux: the owned-child addon, for the kernel's
 * socket peer credentials. Windows: the named-pipe security addon the daemon
 * already serves its pipe with, which records the client after first input. Never a
 * path from a launcher: the daemon trusts only its own install layout.
 */
export function daemonSocketPeerAddon(
  os: PlatformOperatingSystem | null = hostOperatingSystem(),
  location = daemonHostLocation(),
): string | undefined {
  if (os === null) return undefined;
  if (os === 'win32')
    // The same file main.ts gives the daemon as its pipe security module.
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

/**
 * The staged addon's peer read, or why there is none (fixed text, no path).
 * POSIX reads the kernel's credentials from the accepted socket's fd. Windows
 * pipes have no usable fd, so the identity rides on the stream instead: the
 * pipe addon read it from the client's impersonation token after first input.
 */
export type DaemonSocketPeer =
  | { readonly read: (fd: number) => SocketPeer | null }
  | {
      readonly stream: (stream: PlatformByteStream) => PlatformPipePeer | null;
    }
  | { readonly unavailable: string };

/** The post-input identity of a Windows pipe stream; null on any other stream. */
export function windowsStreamPeer(
  stream: PlatformByteStream,
): PlatformPipePeer | null {
  return stream.pipePeer?.() ?? null;
}

/**
 * The staged addon's peer read (CAN-6986). Without it the daemon composes no
 * owner handover, so a reopened desktop fails closed; the reason names the
 * loader's refusal with the addon path redacted.
 */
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
    // An addon staged before CAN-6986 delivers no peer: nothing to trust.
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
