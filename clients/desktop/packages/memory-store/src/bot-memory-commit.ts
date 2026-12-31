import type { FolderEntryCommit } from '@canopy/core-platform';

export type BotMemoryFolderCommit = FolderEntryCommit | 'unavailable';

let registered: BotMemoryFolderCommit | null = null;

export function registerBotMemoryFolderCommit(
  commit: BotMemoryFolderCommit | null,
): void {
  registered = commit;
}

export function registeredBotMemoryFolderCommit(): BotMemoryFolderCommit | null {
  return registered;
}
