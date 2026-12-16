import { homedir } from 'node:os';
import { rename } from 'node:fs/promises';
import { syncDirectory } from '@canopy/execution-engine/node/lib/atomic-file';
import type {
  LifecycleJournalEntryMatch,
  LifecycleJournalInspection,
  LifecycleJournalQuarantineResult,
} from '@canopy/protocol/remote-control/shell/lifecycle-journal';
import { LifecycleJournalQuarantineRequestSchema } from '@canopy/protocol/remote-control/shell/lifecycle-journal';

import {
  type SetAsideHost,
  inspectLifecycleJournal as inspect,
  LifecycleJournalQuarantineRefusedError,
  type LifecycleJournalMoveProgress,
  type LifecycleJournalLocationProjector,
  portableLifecycleJournalLocationLabel as portable,
  lifecycleJournalLocationLabel as local,
} from '@canopy/core-runtime/node/w5/destructive-journal-move-aside';
import { moveJournalEntry } from '../canopy-runtime/daemon-destructive-journal-client';
import { hostOperatingSystem } from '@canopy/core-platform/host-platform';
import {
  getDataDir,
  getW5DestructiveLifecycleDir,
  getW5QuarantinedLifecycleDir,
} from './paths';
import { logMainProcessWarn } from './main-process-logging';
import { readWorkspaceIndexEntries } from './sidebar-items';
import { readWorkspaceWorktrees } from './workspace-persistence';
import {
  setAsideLifecycleJournalPrefix,
  setAsideRecordFolderName,
  SET_ASIDE_RECORD_FILE,
  lifecycleJournalSlotName,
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
/**
 * Hashed slots of listed projects and worktrees. Best effort: an unreadable
 * index only loses names, since a name is shown on a positive match alone.
 */
async function listedSlots(): Promise<Map<string, LifecycleJournalEntryMatch>> {
  const slots = new Map<string, LifecycleJournalEntryMatch>();
  let workspaces;
  try {
    workspaces = await readWorkspaceIndexEntries();
  } catch {
    return slots;
  }
  for (const workspace of workspaces) {
    slots.set(lifecycleJournalSlotName(workspace.id), {
      kind: 'project',
      workspaceId: workspace.id,
      projectName: workspace.name,
    });
    if (workspace.type === 'cowork') continue;
    const worktrees = await readWorkspaceWorktrees(workspace.id, {
      persistRemovalCleanup: false,
    }).catch(() => []);
    for (const worktree of worktrees)
      slots.set(lifecycleJournalSlotName(workspace.id, worktree.uuid), {
        kind: 'worktree',
        workspaceId: workspace.id,
        worktreeId: worktree.uuid,
        projectName: workspace.name,
        worktreeName: worktree.label ?? worktree.branchName,
      });
  }
  return slots;
}

export function inspectLifecycleJournal(
  label: LifecycleJournalLocationProjector = portableLifecycleJournalLocationLabel,
): Promise<LifecycleJournalInspection> {
  return inspect(label, {
    directory: getW5DestructiveLifecycleDir(),
    quarantine: getW5QuarantinedLifecycleDir(),
    listedSlots,
    withSharedLifecycleJournalAccess,
    warn: logMainProcessWarn,
  });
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
