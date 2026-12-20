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
 * Fallback read-only preferences lookup used ONLY when `core-daemon` could
 * not take `core.cursor.connection.runtimeStatus.get` (nothing was sent) and
 * `requireDaemon` is not set.
 */
async function readLocalFallbackEnabled(options?: {
  allowPreferenceRecovery?: boolean;
}): Promise<boolean> {
  if (options?.allowPreferenceRecovery === false) {
    const read = await readPreferencesFileDetailed();
    return (
      read.authority !== 'unreadable' && Boolean(read.preferences.cursorEnabled)
    );
  }
  return Boolean((await readPreferencesFile()).cursorEnabled);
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
 * The status and whether core-daemon answered it. core-daemon serves
 * `core.cursor.connection.runtimeStatus.get` (combining `cursorEnabled` with
 * pinned runtime inspection). Only when the daemon could not take the call
 * (nothing sent) and `requireDaemon` is not set does main fall back to its
 * own read-only view (`fromDaemon: false`), which never marks Cursor
 * available for send preflight or Remote Control.
 */
export async function readCursorConnectionStatus(
  options?: CursorStatusReadOptions,
): Promise<{ status: CursorConnectionStatus; fromDaemon: boolean }> {
  try {
    const answer = await queryCursorConnectionOnDaemon(
      'core.cursor.connection.runtimeStatus.get',
      {},
    );
    // A Disconnect an earlier version queued and the daemon hasn't taken
    // yet still holds: Cursor reads as off until it lands or a newer
    // committed Connect supersedes it.
    const enabled =
      answer.enabled && !hasQueuedDaemonOwnedTurnOff('cursorEnabled');
    return {
      status: {
        supported: answer.supported,
        installed: answer.installed,
        enabled,
        version: answer.version,
        phase: enabled && answer.installed ? 'connected' : 'idle',
        ...(answer.archiveBytes !== undefined
          ? { archiveBytes: answer.archiveBytes }
          : {}),
      },
      fromDaemon: true,
    };
  } catch (error) {
    if (
      options?.requireDaemon === true ||
      !(error instanceof CursorDaemonUnavailableError)
    )
      throw error;
  }
  const artifact = getCursorRuntimeArtifact();
  const [state, enabled] = await Promise.all([
    cursorRuntimeInstalled(),
    readLocalFallbackEnabled(options),
  ]);
  const supported = Boolean(artifact) && state.supported;
  const installed = supported && state.installed;
  return {
    status: {
      supported,
      installed,
      enabled,
      version: state.version,
      phase: enabled && installed ? 'connected' : 'idle',
      ...(artifact ? { archiveBytes: artifact.archiveBytes } : {}),
    },
    fromDaemon: false,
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
