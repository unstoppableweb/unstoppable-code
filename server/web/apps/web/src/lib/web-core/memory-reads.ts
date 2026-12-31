import 'server-only';
import { CORE_MEMORY_QUERY_DEFINITIONS as Q } from '@canopy/protocol/canopy-core';
import {
  searchCloudMemory,
  readCloudMemory,
} from '@/lib/memory-sync/cloud-read-service';
import { cloudMemoryOperationAvailable } from '@/lib/memory-sync/cloud-memory-gate';
import { cloudMemoryKind } from '@/lib/memory-sync/cloud-memory-kind';
import { defineWebCoreOperation, refuse, WebCoreError } from './operations';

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

function refuseOtherProject(projectId: string | undefined): void {
  if (projectId !== undefined)
    throw refuse('failed_precondition', 'This memory scope is unavailable.', {
      code: 'core.memory.scopeUnavailable',
    });
}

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
