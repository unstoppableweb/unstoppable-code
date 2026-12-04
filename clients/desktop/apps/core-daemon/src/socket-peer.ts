import { posix } from 'node:path';
import {
  loadSocketPeer,
  OwnedChildError,
  type SocketPeer,
} from '@canopy/core-platform';
import { hostOperatingSystem } from '@canopy/core-platform/host-platform';
import type { PlatformOperatingSystem } from '@canopy/core-runtime';
import { companionDirectory, daemonHostLocation } from './companion-paths';
import { DAEMON_W5_CONFINEMENT_ADDON_FILE } from './w5-worker-file';

/**
 * macOS and Linux: the owned-child addon staged beside the daemon, for local
 * socket peer credentials (CAN-6986); absent on Windows. Never a path from a
 * launcher: the daemon trusts only its own install layout.
 */
export function daemonSocketPeerAddon(
  os: PlatformOperatingSystem | null = hostOperatingSystem(),
  location = daemonHostLocation(),
): string | undefined {
  if (os === null || os === 'win32') return undefined;
  return posix.join(
    companionDirectory(posix, location),
    DAEMON_W5_CONFINEMENT_ADDON_FILE,
  );
}

/** The staged addon's peer read, or why there is none (fixed text, no path). */
export type DaemonSocketPeer =
  | { readonly read: (fd: number) => SocketPeer | null }
  | { readonly unavailable: string };

/**
 * The staged owned-child addon's socket peer read (CAN-6986). Without it the
 * daemon composes no owner handover, so a reopened desktop fails closed; the
 * reason names the loader's refusal with the addon path redacted.
 */
export function loadDaemonSocketPeer(
  os: PlatformOperatingSystem,
  addon: string | undefined,
): DaemonSocketPeer {
  if (os === 'win32') return { unavailable: 'unsupported platform' };
  if (addon === undefined) return { unavailable: 'no addon location' };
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
