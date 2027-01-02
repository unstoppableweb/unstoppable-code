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
  requireDaemon?: boolean;
}

export async function readCursorConnectionStatus(
  options?: CursorStatusReadOptions,
): Promise<{ status: CursorConnectionStatus; fromDaemon: boolean }> {
  try {
    const answer = await queryCursorConnectionOnDaemon(
      'core.cursor.connection.runtimeStatus.get',
      {},
    );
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

export async function cursorConnectionStatus(): Promise<CursorConnectionStatus> {
  return (await commitCursorProbe(() => readCursorConnectionStatus())).status;
}
