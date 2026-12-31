import { loadFolderEntryCommit } from '@canopy/core-platform';
import { hostOperatingSystem } from '@canopy/core-platform/host-platform';
import { registerBotMemoryFolderCommit } from '@canopy/memory-store/bot-memory-commit';
import { logMainProcessWarn } from '../../lib/main-process-logging';
import { hostOwnedChildAddon } from '../../w5-commit-log/confinement-addon';

export function installBotMemoryFolderCommit(): void {
  const os = hostOperatingSystem();
  if (os !== 'darwin' && os !== 'linux') return;
  const addon = hostOwnedChildAddon();
  try {
    if (addon === undefined) throw new Error('The addon location is unknown');
    registerBotMemoryFolderCommit(loadFolderEntryCommit(os, addon));
  } catch (error) {
    registerBotMemoryFolderCommit('unavailable');
    logMainProcessWarn(
      'Bot memory commits are unavailable: the folder handle helper did not load',
      { error: error instanceof Error ? error.message : String(error) },
    );
  }
}
