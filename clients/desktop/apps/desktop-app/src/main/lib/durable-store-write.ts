import { isStorageOutcomeUnknownError } from '@canopy/core-runtime/storage';
import {
  writeFileAtomically,
  type AtomicFileWriteOptions,
} from './atomic-file';
import { logMainProcessWarn } from './main-process-logging';

export async function writeStoreFileDurably(
  targetPath: string,
  data: string | Uint8Array,
  options: Omit<AtomicFileWriteOptions, 'durable'> = {},
): Promise<void> {
  try {
    await writeFileAtomically(targetPath, data, { ...options, durable: true });
  } catch (error) {
    if (!isStorageOutcomeUnknownError(error)) throw error;
    logMainProcessWarn(
      '[storage] Store file installed, but its folder flush failed',
      error,
    );
  }
}
