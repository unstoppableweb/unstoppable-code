import { chatStorageDirectorySyncState } from './directory-sync-state';

/** Test code only: production never uninstalls the host's flush. */
export function resetChatStorageDirectorySyncForTests(): void {
  chatStorageDirectorySyncState.installed = undefined;
}
