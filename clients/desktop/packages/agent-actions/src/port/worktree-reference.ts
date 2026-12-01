import {
  resolveWorktreeReference,
  type WorktreeReferenceResult,
  type WorktreeReferenceRow,
} from '@canopy/protocol/worktree-reference';
import type { AgentActionCall } from '../surface/family';
import type { AgentEnvironmentPort } from './environment-port';

/** A listed worktree: what a reference matches, and the ID the host uses. */
export interface ListedWorktreeReference extends WorktreeReferenceRow {
  worktreeId: string;
}

/**
 * Matches a worktree name or UUID against the workspace's active worktrees.
 * Reads every `core.worktree.list` page; callers run it only after the exact
 * ID missed, so the common path reads nothing extra.
 */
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
      // Hosts without UUIDs (cloud tasks) match their worktree ID instead.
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
