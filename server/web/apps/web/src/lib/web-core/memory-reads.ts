import 'server-only';
import { CORE_MEMORY_QUERY_DEFINITIONS as Q } from '@canopy/protocol/canopy-core';
import {
  searchCloudMemory,
  readCloudMemory,
} from '@/lib/memory-sync/cloud-read-service';
import { cloudMemoryOperationAvailable } from '@/lib/memory-sync/cloud-memory-gate';
import { cloudMemoryKind } from '@/lib/memory-sync/cloud-memory-kind';
import { defineWebCoreOperation, refuse, WebCoreError } from './operations';

/** Never forward database/decryption failures, which can contain private text. */
async function guarded<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    if (error instanceof WebCoreError) throw error;
    throw refuse('unavailable', 'Cloud memory could not be read.', {
      code: 'core.memory.policyUnavailable',
    });
  }
}

export const WEB_CORE_MEMORY_READ_OPERATIONS = {
  'core.memory.search': defineWebCoreOperation(
    'core.memory.search',
    Q['core.memory.search'],
    ({ session, params }) =>
      guarded(() =>
        searchCloudMemory(
          { session, scope: params.scope },
          params.query,
          params.cursor,
        ),
      ),
    (session) => cloudMemoryOperationAvailable(session, 'reads'),
  ),
  'core.memory.entry.get': defineWebCoreOperation(
    'core.memory.entry.get',
    Q['core.memory.entry.get'],
    ({ session, params }) =>
      guarded(() =>
        readCloudMemory(
          { session, scope: params.scope },
          cloudMemoryKind(params.memory),
          params.fileKey,
          params.cursor,
        ),
      ),
    (session) => cloudMemoryOperationAvailable(session, 'reads'),
  ),
};
