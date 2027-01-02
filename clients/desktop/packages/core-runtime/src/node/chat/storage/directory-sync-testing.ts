import { clearChatInstallSlot } from '../install-slot';
import { chatStorageDirectorySyncState } from './directory-sync-state';

export function resetChatStorageDirectorySyncForTests(): void {
  clearChatInstallSlot(chatStorageDirectorySyncState);
}
