import '../../lib/chat-storage-host-ports';
import {
  createCommandOutputSpools,
  type DelegationCommandSpools,
} from '@canopy/core-runtime/node/chat/storage/command-output-spools';
import { getDelegationTranscriptSpoolRootDir } from '../../lib/paths';

export * from '@canopy/core-runtime/node/chat/storage/command-output-spools';

/** Default desktop owner; construction performs no filesystem work. */
export function createDefaultCommandOutputSpools(): DelegationCommandSpools {
  return createCommandOutputSpools({
    root: getDelegationTranscriptSpoolRootDir,
    principal: 'electron_main',
  });
}
