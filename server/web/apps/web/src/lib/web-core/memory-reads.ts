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

/**
 * A pinned project's memory is a desktop Bot's read (BOTS-25 phase 03); the
 * web has no Bots, so a `projectId` is refused before any admission or read,
 * the same way as another scope it cannot serve.
 */
function refuseOtherProject(projectId: string | undefined): void {
  if (projectId !== undefined)
    throw refuse('failed_precondition', 'This memory scope is unavailable.', {
      code: 'core.memory.scopeUnavailable',
    });
}

/** `replicaAccountId` names a desktop account's replica (CAN-9910): none here. */
export function refuseReplicaAccount(accountId: string | undefined): void {
  if (accountId !== undefined)
    throw refuse('capability_unavailable', 'No named memory account here.');
}

export const WEB_CORE_MEMORY_READ_OPERATIONS = {
  'core.memory.search': defineWebCoreOperation(
    'core.memory.search',
    Q['core.memory.search'],
    ({ session, params }) =>
      guarded(() => {
        refuseReplicaAccount(params.replicaAccountId);
        return searchCloudMemory(
          { session, scope: params.scope },
          params.query,
          params.cursor,
        );
      }),
    (session) => cloudMemoryOperationAvailable(session, 'reads'),
  ),
  'core.memory.entry.get': defineWebCoreOperation(
    'core.memory.entry.get',
    Q['core.memory.entry.get'],
    ({ session, params }) =>
      guarded(() => {
        refuseReplicaAccount(params.replicaAccountId);
        refuseOtherProject(params.projectId);
        return readCloudMemory(
          { session, scope: params.scope },
          cloudMemoryKind(params.memory),
          params.fileKey,
          params.cursor,
        );
      }),
    (session) => cloudMemoryOperationAvailable(session, 'reads'),
  ),
  // The memory Explorer's Bot scopes are on the desktop the Bots run on.
  'core.memory.scopes.list': defineWebCoreOperation(
    'core.memory.scopes.list',
    Q['core.memory.scopes.list'],
    async () => {
      throw refuse(
        'capability_unavailable',
        'Bot memory scopes are served by the desktop core.',
        { retry: { kind: 'never' } },
      );
    },
    () => false,
  ),
};
