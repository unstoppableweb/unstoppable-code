import {
  chatStorageDirectorySyncState,
  type ChatStorageDirectorySync,
} from './directory-sync-state';

export type { ChatStorageDirectorySync } from './directory-sync-state';

/**
 * The chat store flushes directories only through the flush its host
 * installed. With none installed every flush refuses, so no manifest or rename
 * is ever reported durable without one.
 */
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

/** Installs the host's flush once; installing the same function again is a no-op. */
export function installChatStorageDirectorySync(
  sync: ChatStorageDirectorySync,
): void {
  const installed = chatStorageDirectorySyncState.installed;
  if (installed === undefined) {
    chatStorageDirectorySyncState.installed = sync;
    return;
  }
  if (installed !== sync) throw new ChatStorageDirectorySyncConflictError();
}

export async function fsyncDirectory(directoryPath: string): Promise<void> {
  const sync = chatStorageDirectorySyncState.installed;
  if (sync === undefined) throw new ChatStorageDirectorySyncUnavailableError();
  await sync(directoryPath);
}
