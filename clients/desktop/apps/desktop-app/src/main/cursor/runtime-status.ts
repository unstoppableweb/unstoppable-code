import type { CursorConnectionStatus } from '@canopy/desktop-shared/types';
import { cursorRuntimeInstalled } from '@canopy/desktop-shared/node/cursor/runtime-status';
import { getCursorRuntimeArtifact } from '@canopy/desktop-shared/node/cursor/runtime-metadata';
import {
  readPreferencesFile,
  readPreferencesFileDetailed,
} from '../lib/preferences-store';
import { hasQueuedDaemonOwnedTurnOff } from '../lib/preference-outbox';
import { commitCursorProbe } from './runtime-availability';
import {
  CursorDaemonUnavailableError,
  queryCursorConnectionOnDaemon,
} from './daemon-cursor-route';

/**
 * Whether Cursor is connected. core-daemon is the one writer of
 * `cursorEnabled` (CAN-9909, RC-10), so its `core.cursor.connection.status.get`
 * answers. Only when the daemon could not take the call (nothing was sent)
 * does main fall back to its own read-only view of the preferences document;
 * any other daemon failure propagates.
 */
async function readCursorEnabled(options?: {
  allowPreferenceRecovery?: boolean;
  requireDaemon?: boolean;
}): Promise<{ enabled: boolean; fromDaemon: boolean }> {
  try {
    const answer = await queryCursorConnectionOnDaemon(
      'core.cursor.connection.status.get',
      {},
    );
    // A Disconnect an earlier version queued and the daemon hasn't taken
    // yet still holds: Cursor reads as off until it lands or a newer
    // committed Connect supersedes it.
    return {
      enabled: answer.enabled && !hasQueuedDaemonOwnedTurnOff('cursorEnabled'),
      fromDaemon: true,
    };
  } catch (error) {
    if (
      options?.requireDaemon === true ||
      !(error instanceof CursorDaemonUnavailableError)
    )
      throw error;
  }
  if (options?.allowPreferenceRecovery === false) {
    const read = await readPreferencesFileDetailed();
    return {
      enabled:
        read.authority !== 'unreadable' &&
        Boolean(read.preferences.cursorEnabled),
      fromDaemon: false,
    };
  }
  return {
    enabled: Boolean((await readPreferencesFile()).cursorEnabled),
    fromDaemon: false,
  };
}

export interface CursorStatusReadOptions {
  allowPreferenceRecovery?: boolean;
  /**
   * Readiness decisions (Remote Control's setup facts) never take the local
   * fallback: without the daemon's answer, Cursor is not ready.
   */
  requireDaemon?: boolean;
}

/**
 * The status and whether core-daemon answered `cursorEnabled`. Only a
 * daemon answer may mark Cursor available (CAN-9909): main's local copy can
 * be shown while the daemon is lost, never trusted.
 */
export async function readCursorConnectionStatus(
  options?: CursorStatusReadOptions,
): Promise<{ status: CursorConnectionStatus; fromDaemon: boolean }> {
  const artifact = getCursorRuntimeArtifact();
  const [state, read] = await Promise.all([
    cursorRuntimeInstalled(),
    readCursorEnabled(options),
  ]);
  const supported = Boolean(artifact) && state.supported;
  const installed = supported && state.installed;
  const { enabled } = read;
  return {
    status: {
      supported,
      installed,
      enabled,
      version: state.version,
      phase: enabled && installed ? 'connected' : 'idle',
      ...(artifact ? { archiveBytes: artifact.archiveBytes } : {}),
    },
    fromDaemon: read.fromDaemon,
  };
}

/**
 * Cheap availability check: no installer, authentication process, hashing, or
 * downloads. Every production reader (model discovery, account usage, the
 * model registry, account changes, the pipeline preflight) goes through the
 * one Cursor generation and commit point, so its answer, a failure included,
 * moves the cached availability and Remote Control's readiness like any
 * other Cursor read (CAN-9909). Same options, result and errors as before.
 */
export async function cursorConnectionStatus(
  options?: CursorStatusReadOptions,
): Promise<CursorConnectionStatus> {
  return (await commitCursorProbe(() => readCursorConnectionStatus(options)))
    .status;
}

// `isCursorRuntimeAvailable` deliberately does NOT live here. Two concurrent
// branches extracted the same helper into different modules and the merge kept
// both, leaving two definitions with split callers: the cached, generation-
// guarded one in `runtime-availability.ts` (which feeds the Portal's
// `providerAvailability.cursor` projection) and an uncached copy here. Every
// caller now uses the canonical one, so an automation or pipeline readiness
// probe refreshes that cache instead of silently bypassing it, and there is
// one definition of what "available" means again.
