import { clearChatInstallSlot } from '../install-slot';
import { chatStorageDirectorySyncState } from './directory-sync-state';

/** Test code only: production never uninstalls the host's flush. */
export function resetChatStorageDirectorySyncForTests(): void {
  clearChatInstallSlot(chatStorageDirectorySyncState);
}
