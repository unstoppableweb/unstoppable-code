import {
  resolveWorktreeReference,
  worktreeIdOf,
} from '@canopy/protocol/worktree-reference';
import type { ProjectDiscoveryCaller } from './index';
import { isDiscoverableWorktree } from './chats-list';
import { requireAuthorizedProject } from './owner-policy';
import { readProjectWorktrees } from './sources';

export async function canonicalProjectTaskId(
  projectId: string,
  taskId: string,
  caller: ProjectDiscoveryCaller,
): Promise<string> {
  try {
    const rows = (await readProjectWorktrees(projectId)).filter(
      isDiscoverableWorktree,
    );
    if (rows.some((row) => row.uuid === taskId)) return taskId;
    const project = await requireAuthorizedProject(projectId, caller);
    if (project.type !== 'code') return taskId;
    const resolved = resolveWorktreeReference(
      rows.map(({ uuid: id, uuid, displayName }) => ({
        id,
        uuid,
        displayName,
      })),
      taskId,
    );
    return resolved.kind === 'match' ? worktreeIdOf(resolved.row) : taskId;
  } catch {
    return taskId;
  }
}

export type WorktreeFieldPair = readonly [
  worktreeKey: string,
  projectKey: string,
];

export async function canonicalWorktreeFields<T extends object>(
  value: T,
  pairs: readonly WorktreeFieldPair[],
  caller: ProjectDiscoveryCaller,
): Promise<T> {
  let result = value;
  for (const [worktreeKey, projectKey] of pairs) {
    const worktreeId: unknown = Reflect.get(result, worktreeKey);
    const projectId: unknown = Reflect.get(result, projectKey);
    if (typeof worktreeId !== 'string' || typeof projectId !== 'string') {
      continue;
    }
    const canonical = await canonicalProjectTaskId(
      projectId,
      worktreeId,
      caller,
    );
    if (canonical !== worktreeId) {
      result = { ...result, [worktreeKey]: canonical };
    }
  }
  return result;
}
