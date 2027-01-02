import { flushDirectory } from '@canopy/core-platform/directory-flush';
import { recordChatStorageDirectorySync } from '@canopy/desktop-shared/node/work-counters';

export async function fsyncDirectory(directoryPath: string): Promise<void> {
  await flushDirectory(directoryPath);
  recordChatStorageDirectorySync(directoryPath);
}
