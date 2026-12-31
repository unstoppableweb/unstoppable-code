import type { FolderEntryCommit } from '@canopy/core-platform';

/**
 * How a Bot memory commit (a rename, hard link or removal below a Bot's
 * memory folder) reaches the disk (CAN-7392):
 *
 * - a {@link FolderEntryCommit}: through checked folder handles, so a folder
 *   swapped or relinked after its check is refused and the operation never
 *   lands in another folder. The Electron host registers it on macOS and
 *   Linux.
 * - `unavailable`: the host has the handle commit on this platform but could
 *   not load it; every Bot memory commit is refused rather than run by path.
 * - none registered: by path, after the identity checks the callers run
 *   right before it. Node has no `renameat`, `linkat` or `unlinkat`, so a
 *   window between that last check and the call remains. This is the path on
 *   Windows, which has no `*at` calls, and in a host that composes this
 *   package without registering one.
 */
export type BotMemoryFolderCommit = FolderEntryCommit | 'unavailable';

let registered: BotMemoryFolderCommit | null = null;

/** Sets, or with null clears, how Bot memory commits reach the disk. */
export function registerBotMemoryFolderCommit(
  commit: BotMemoryFolderCommit | null,
): void {
  registered = commit;
}

/** The registered Bot memory commit, or null for the by-path commit. */
export function registeredBotMemoryFolderCommit(): BotMemoryFolderCommit | null {
  return registered;
}
