import { homedir } from 'node:os';
import { rename } from 'node:fs/promises';
import { syncDirectory } from '@canopy/execution-engine/node/lib/atomic-file';
import type {
  LifecycleJournalEntryMatch,
  LifecycleJournalInspection,
  LifecycleJournalQuarantineResult,
  LifecycleJournalUnreadableEntry,
} from '@canopy/protocol/remote-control/shell/lifecycle-journal';
import { LifecycleJournalQuarantineRequestSchema } from '@canopy/protocol/remote-control/shell/lifecycle-journal';
import type {
  CoreWorktreeRecoveryJournalReadEntry,
  CoreWorktreeRecoveryJournalReadResult,
} from '@canopy/protocol/canopy-core';

import {
  type SetAsideHost,
  LifecycleJournalQuarantineRefusedError,
  type LifecycleJournalMoveProgress,
  type LifecycleJournalLocationProjector,
  portableLifecycleJournalLocationLabel as portable,
  lifecycleJournalLocationLabel as local,
} from '@canopy/core-runtime/node/w5/destructive-journal-move-aside';
import {
  inspectJournalEntries,
  journalInspectionDrained,
  moveJournalEntry,
} from '../canopy-runtime/daemon-destructive-journal-client';
import { hostOperatingSystem } from '@canopy/core-platform/host-platform';
import {
  getDataDir,
  getW5DestructiveLifecycleDir,
  getW5QuarantinedLifecycleDir,
} from './paths';
import { logMainProcessWarn } from './main-process-logging';
import { isWorkspaceWorktreeRecentlyRemoved } from './workspace-persistence';
import {
  setAsideLifecycleJournalPrefix,
  setAsideRecordFolderName,
  SET_ASIDE_RECORD_FILE,
  withExclusiveLifecycleJournalAccess,
  withSharedLifecycleJournalAccess,
} from './w5-destructive-recovery';
export {
  LifecycleJournalQuarantineRefusedError,
  type LifecycleJournalLocationProjector,
  type LifecycleJournalMoveProgress,
};
export function portableLifecycleJournalLocationLabel(path: string): string {
  return portable(path, getDataDir());
}
export function lifecycleJournalLocationLabel(path: string): string {
  return local(path, homedir(), hostOperatingSystem() === 'win32');
}

function projectReadEntry(
  entry: CoreWorktreeRecoveryJournalReadEntry,
): LifecycleJournalUnreadableEntry {
  const { match } = entry;
  if (!match) {
    return {
      name: entry.name,
      kind: entry.kind,
      identity: entry.identity,
      identityVerified: entry.identityVerified,
    };
  }
  if (match.kind === 'worktree') {
    if (
      isWorkspaceWorktreeRecentlyRemoved(
        match.workspaceId,
        match.worktreeId,
        match.worktreeCreatedAt,
      )
    ) {
      return {
        name: entry.name,
        kind: entry.kind,
        identity: entry.identity,
        identityVerified: entry.identityVerified,
      };
    }
    const projectedMatch: LifecycleJournalEntryMatch = {
      kind: 'worktree',
      workspaceId: match.workspaceId,
      worktreeId: match.worktreeId,
      projectName: match.projectName,
      worktreeName: match.worktreeName,
    };
    return {
      name: entry.name,
      kind: entry.kind,
      identity: entry.identity,
      identityVerified: entry.identityVerified,
      match: projectedMatch,
    };
  }
  return {
    name: entry.name,
    kind: entry.kind,
    identity: entry.identity,
    identityVerified: entry.identityVerified,
    match,
  };
}

/**
 * Runs the daemon inspection under main's shared journal access. A failure
 * reaches the caller at once, but when the daemon never answered the
 * dispatched scan the access stays held until core-daemon confirms that scan
 * drained, so no main exclusive writer (D3-3b-2 set-aside) enters while it
 * may still run.
 */
function inspectUnderSharedAccess(): Promise<CoreWorktreeRecoveryJournalReadResult> {
  return new Promise((resolve, reject) => {
    withSharedLifecycleJournalAccess(async () => {
      try {
        resolve(await inspectJournalEntries());
      } catch (error) {
        reject(
          error instanceof Error
            ? error
            : new Error(
                'The worktree recovery journal could not be inspected.',
              ),
        );
        await journalInspectionDrained(error);
      }
    }).catch(reject);
  });
}

export async function inspectLifecycleJournal(
  label: LifecycleJournalLocationProjector = portableLifecycleJournalLocationLabel,
): Promise<LifecycleJournalInspection> {
  const result = await inspectUnderSharedAccess();
  const locationLabel = label(getW5DestructiveLifecycleDir());
  if (result.status === 'clear') {
    return { status: 'clear', locationLabel };
  }
  if (result.status === 'directory-unreadable') {
    return { status: 'directory-unreadable', locationLabel };
  }
  return {
    status: 'unreadable-entries',
    locationLabel,
    quarantineLocationLabel: label(getW5QuarantinedLifecycleDir()),
    entries: result.entries.map(projectReadEntry),
  };
}

export async function quarantineLifecycleJournalEntry(
  request: unknown,
  label: LifecycleJournalLocationProjector = portableLifecycleJournalLocationLabel,
): Promise<LifecycleJournalQuarantineResult> {
  const parsed = LifecycleJournalQuarantineRequestSchema.safeParse(request);
  if (!parsed.success) throw new Error('Invalid operation record request.');
  const { name, identity } = parsed.data;
  const result = await withExclusiveLifecycleJournalAccess(() =>
    moveJournalEntry(name, identity),
  ).catch((error: unknown) => {
    logMainProcessWarn('W5 move unconfirmed', { name, error });
    return null;
  });
  const refusal = result?.refusal;
  if (refusal || !result?.quarantinedName)
    throw new LifecycleJournalQuarantineRefusedError(
      refusal?.reason ?? 'unconfirmed',
      refusal?.message ??
        "Couldn't confirm the move. Review the record again before you continue.",
      refusal?.reservationName,
    );
  return {
    status: 'quarantined',
    name,
    quarantinedName: result.quarantinedName,
    quarantineLocationLabel: label(getW5QuarantinedLifecycleDir()),
  };
}

// D3-3b-2 moves these remaining readable-copy writes off main.
export function setAsideHost(): SetAsideHost {
  return {
    dataRoot: getDataDir(),
    windows: hostOperatingSystem() === 'win32',
    rename,
    flushDirectory: syncDirectory,
    warn: logMainProcessWarn,
    prefix: setAsideLifecycleJournalPrefix,
    folder: setAsideRecordFolderName,
    recordFile: SET_ASIDE_RECORD_FILE,
  };
}
export {
  createSetAsideRecordFolder,
  moveReadableLifecycleJournalFileIntoRecord,
  setAsideReadableLifecycleJournalFile,
} from '@canopy/core-runtime/node/w5/destructive-journal-move-aside';
