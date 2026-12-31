import { emptyChatInstallSlot, type ChatInstallSlot } from '../install-slot';

export type ChatStorageDirectorySync = (directoryPath: string) => Promise<void>;

export const chatStorageDirectorySyncState: ChatInstallSlot<ChatStorageDirectorySync> =
  emptyChatInstallSlot<ChatStorageDirectorySync>();
