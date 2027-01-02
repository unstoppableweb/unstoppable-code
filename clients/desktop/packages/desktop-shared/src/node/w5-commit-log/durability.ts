import type { W5DurabilityPort } from '@canopy/core-runtime/node/w5/commit-log';
import {
  syncDirectory,
  writeFileAtomically,
} from '@canopy/execution-engine/node/lib/atomic-file';

export const desktopW5Durability: W5DurabilityPort = {
  syncDirectory,
  writeFileDurably: (path: string, contents: string): Promise<void> =>
    writeFileAtomically(path, contents, { encoding: 'utf8', durable: true }),
};
