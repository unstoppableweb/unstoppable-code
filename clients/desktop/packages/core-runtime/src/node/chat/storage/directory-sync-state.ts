export type ChatStorageDirectorySync = (directoryPath: string) => Promise<void>;

/** The one installed flush, shared by the port and its test-only reset. */
export const chatStorageDirectorySyncState: {
  installed: ChatStorageDirectorySync | undefined;
} = { installed: undefined };
