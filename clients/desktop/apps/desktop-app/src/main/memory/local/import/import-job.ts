import { randomUUID } from 'node:crypto';
import type {
  MemoryImportAutomaticParams,
  MemoryTarget,
} from '@canopy/protocol/canopy-core';
import type {
  LocalMemoryImportResult,
  LocalMemoryScopeRequest,
} from '@canopy/desktop-shared/types';
import { broadcastLocalMemoryChanged } from '../change-events';

function scopeOf(target: MemoryTarget): LocalMemoryScopeRequest {
  return target.scope === 'user'
    ? { scope: 'user' }
    : { scope: 'workspace', workspaceId: target.workspaceId };
}

async function runOnDaemon(
  params: MemoryImportAutomaticParams,
): Promise<LocalMemoryImportResult> {
  const { importMemoryAutomaticInDaemon } =
    await import('../../../lib/daemon-memory-maintenance-read-route');
  const result = await importMemoryAutomaticInDaemon(params);
  for (const target of result.changed)
    broadcastLocalMemoryChanged(scopeOf(target));
  return {
    disabled: result.disabled,
    staged: result.staged,
    skipped: result.skipped,
    deferred: result.deferred,
    errors: result.errors,
  };
}

const key = (trigger: string): { idempotencyKey: string } => ({
  idempotencyKey: `memory-import:${trigger}:${randomUUID()}`,
});

export function enqueueStartupLocalMemoryImportBatch(): Promise<LocalMemoryImportResult> {
  return runOnDaemon({ trigger: 'startup', _meta: key('startup') });
}

export function enqueueWorkspaceLocalMemoryImportBatch(
  workspaceId: string,
): Promise<LocalMemoryImportResult> {
  return runOnDaemon({
    trigger: 'workspace',
    workspaceId,
    _meta: key('workspace'),
  });
}

export function settleConfirmedImport(
  workspaceId: string | undefined,
  result: LocalMemoryImportResult,
): Promise<void> {
  if (result.disabled) return Promise.resolve();
  const scopes: Array<
    Extract<LocalMemoryScopeRequest, { scope: 'user' | 'workspace' }>
  > = [
    { scope: 'user' },
    ...(workspaceId === undefined
      ? []
      : [{ scope: 'workspace' as const, workspaceId }]),
  ];
  if (result.staged > 0)
    for (const scope of scopes) broadcastLocalMemoryChanged(scope);
  return Promise.resolve();
}
