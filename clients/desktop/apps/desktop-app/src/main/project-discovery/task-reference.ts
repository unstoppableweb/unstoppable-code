import {
  resolveWorktreeReference,
  worktreeIdOf,
} from '@canopy/protocol/worktree-reference';
import type { ProjectDiscoveryCaller } from './index';
import { isDiscoverableWorktree } from './chats-list';
import { requireAuthorizedProject } from './owner-policy';
import { readProjectWorktrees } from './sources';

/**
 * The task ID a reference to a code project's worktree names: its ID, name
 * or UUID, matched against the project's discoverable worktrees. An exact ID
 * returns at once; anything else is resolved only once the caller is
 * authorized for the project. Cowork Work Entry IDs, unauthorized projects,
 * misses and failed reads come back unchanged, so the boundary that runs next
 * keeps its own refusal and error mapping, and nothing about the project is
 * disclosed.
 */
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
    // Best effort: the boundary repeats these reads and reports their failure.
    return taskId;
  }
}

/** A worktree-valued field and the field naming its project. */
export type WorktreeFieldPair = readonly [
  worktreeKey: string,
  projectKey: string,
];

/**
 * `value` with each listed worktree field canonicalized against its project
 * field. Pairs whose fields are not both strings are skipped; the input
 * object is returned when nothing changes.
 */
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
