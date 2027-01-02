import { installIntoChatSlot } from '../install-slot';
import {
  chatStorageDirectorySyncState,
  type ChatStorageDirectorySync,
} from './directory-sync-state';

export type { ChatStorageDirectorySync } from './directory-sync-state';

export class ChatStorageDirectorySyncUnavailableError extends Error {
  readonly code = 'chat_storage_directory_sync_unavailable';

  constructor() {
    super('No directory flush is installed for chat storage');
    this.name = 'ChatStorageDirectorySyncUnavailableError';
  }
}

export class ChatStorageDirectorySyncConflictError extends Error {
  readonly code = 'chat_storage_directory_sync_conflict';

  constructor() {
    super('A different directory flush is already installed for chat storage');
    this.name = 'ChatStorageDirectorySyncConflictError';
  }
}

export function installChatStorageDirectorySync(
  sync: ChatStorageDirectorySync,
): () => void {
  return installIntoChatSlot(chatStorageDirectorySyncState, sync, {
    conflict: () => new ChatStorageDirectorySyncConflictError(),
  });
}

export async function fsyncDirectory(directoryPath: string): Promise<void> {
  const sync = chatStorageDirectorySyncState.installed;
  if (sync === undefined) throw new ChatStorageDirectorySyncUnavailableError();
  await sync(directoryPath);
}
