import {
  resolveWorktreeReference,
  type WorktreeReferenceResult,
  type WorktreeReferenceRow,
} from '@canopy/protocol/worktree-reference';
import type { AgentActionCall } from '../surface/family';
import type { AgentEnvironmentPort } from './environment-port';

export interface ListedWorktreeReference extends WorktreeReferenceRow {
  worktreeId: string;
}

export async function resolveWorkspaceWorktreeReference<H>(
  port: Pick<AgentEnvironmentPort<H>, 'query'>,
  workspaceId: string,
  reference: string,
  call: AgentActionCall<H>,
): Promise<WorktreeReferenceResult<ListedWorktreeReference>> {
  const rows: ListedWorktreeReference[] = [];
  let cursor: string | undefined;
  do {
    const page = await port.query(
      'core.worktree.list',
      {
        scope: { workspaceId },
        pageSize: 500,
        ...(cursor ? { cursor } : {}),
      },
      call,
    );
    for (const item of page.items) {
      if (item.workspaceId !== workspaceId || item.state === 'archived') {
        continue;
      }
      rows.push({
        worktreeId: item.worktreeId,
        uuid: item.uuid ?? item.worktreeId,
        displayName: item.displayName ?? item.worktreeId,
      });
    }
    cursor = page.nextCursor ?? undefined;
  } while (cursor);
  return resolveWorktreeReference(rows, reference);
}
