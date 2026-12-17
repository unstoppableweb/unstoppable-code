import 'server-only';
import { CORE_MEMORY_INSTRUCTION_DEFINITIONS as I } from '@canopy/protocol/canopy-core';
import { saveCloudMemory } from '@/lib/memory-sync/cloud-save-service';
import { cloudMemoryOperationAvailable } from '@/lib/memory-sync/cloud-memory-gate';
import { refuseReplicaAccount } from './memory-reads';
import {
  defineWebCoreOperation,
  refuse,
  WebCoreError,
  WEB_CORE_KEY_REUSED_MESSAGE,
} from './operations';

export const WEB_CORE_MEMORY_WRITE_OPERATIONS = {
  'core.memory.entry.append': defineWebCoreOperation(
    'core.memory.entry.append',
    I['core.memory.entry.append'],
    async ({ session, params }) => {
      refuseReplicaAccount(params.replicaAccountId);
      try {
        return await saveCloudMemory(session, params);
      } catch (error) {
        if (
          error instanceof WebCoreError &&
          error.payload.kind === 'invalid_argument' &&
          error.payload.message === WEB_CORE_KEY_REUSED_MESSAGE
        )
          throw refuse(
            'conflict',
            'The memory save key was used with other content.',
          );
        if (error instanceof WebCoreError) throw error;
        // Crypto/database errors may contain the note. Never forward them.
        throw refuse('unavailable', 'Cloud memory could not be saved.', {
          code: 'core.memory.policyUnavailable',
        });
      }
    },
    (session) => cloudMemoryOperationAvailable(session, 'writes'),
  ),
};
