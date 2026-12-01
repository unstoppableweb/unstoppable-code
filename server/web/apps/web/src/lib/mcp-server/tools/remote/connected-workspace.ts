import { isHostedExpectedCreatedAt } from '@canopy/protocol/remote-control/channels';
import type { ResolvedRemote } from '../../remotes/types';
import type { ToolError } from '../../tool-errors';
import { readDirectHost } from './direct-reads';
import { openDirectSession } from './target';

type Read<T> = { ok: true; value: T } | { ok: false; error: ToolError };

/** A workspace's kind and one worktree's own `createdAt`, from a live read. */
export type ConnectedWorkspaceFacts = {
  /** `null` when the snapshot doesn't list the workspace or its kind. */
  type: 'single-repo' | 'multi-repo' | 'cowork' | null;
  /**
   * The computer's own `createdAt` string for the named worktree, unchanged,
   * when it is one the hosted archive policy admits. Never re-serialized: the
   * computer compares it exactly.
   */
  worktreeCreatedAt: string | null;
};

function workspaceType(value: unknown): ConnectedWorkspaceFacts['type'] {
  return value === 'single-repo' || value === 'multi-repo' || value === 'cowork'
    ? value
    : null;
}

/**
 * The workspace's kind and, when `localWorktreeId` is given, that worktree's
 * `createdAt`, from a live `session.snapshot` read as `task_diff_get` checks
 * the kind.
 */
export async function readConnectedWorkspaceFacts(
  remote: ResolvedRemote,
  localWorkspaceId: string,
  localWorktreeId?: string,
): Promise<Read<ConnectedWorkspaceFacts>> {
  return readDirectHost(
    () => openDirectSession(remote),
    async (session) => {
      const snapshot = await session.client.query('session.snapshot', {
        workspaceLocalId: localWorkspaceId,
      });
      const workspace = snapshot.workspaces.find(
        (candidate) => candidate.localId === localWorkspaceId,
      );
      const worktree =
        localWorktreeId === undefined
          ? undefined
          : snapshot.worktrees.find(
              (candidate) =>
                candidate.localId === localWorktreeId &&
                candidate.workspaceLocalId === localWorkspaceId,
            );
      const createdAt: unknown = worktree?.createdAt;
      return {
        type: workspaceType(workspace?.type),
        worktreeCreatedAt:
          typeof createdAt === 'string' && isHostedExpectedCreatedAt(createdAt)
            ? createdAt
            : null,
      };
    },
  );
}

/**
 * Whether the task's project has several repositories, from a live
 * `session.snapshot` read. The desktop reads a base branch per repository in
 * those projects.
 */
export async function isMultiRepositoryWorkspace(
  remote: ResolvedRemote,
  localWorkspaceId: string,
): Promise<Read<boolean>> {
  const facts = await readConnectedWorkspaceFacts(remote, localWorkspaceId);
  return facts.ok
    ? { ok: true, value: facts.value.type === 'multi-repo' }
    : facts;
}
