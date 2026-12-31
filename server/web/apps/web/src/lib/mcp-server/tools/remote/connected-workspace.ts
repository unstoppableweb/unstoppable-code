import { isHostedExpectedCreatedAt } from '@canopy/protocol/remote-control/channels';
import type { ResolvedRemote } from '../../remotes/types';
import type { ToolError } from '../../tool-errors';
import { readDirectHost } from './direct-reads';
import { openDirectSession } from './target';

type Read<T> = { ok: true; value: T } | { ok: false; error: ToolError };

export type ConnectedWorkspaceFacts = {
  type: 'single-repo' | 'multi-repo' | 'cowork' | null;
  worktreeCreatedAt: string | null;
};

function workspaceType(value: unknown): ConnectedWorkspaceFacts['type'] {
  return value === 'single-repo' || value === 'multi-repo' || value === 'cowork'
    ? value
    : null;
}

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

export async function isMultiRepositoryWorkspace(
  remote: ResolvedRemote,
  localWorkspaceId: string,
): Promise<Read<boolean>> {
  const facts = await readConnectedWorkspaceFacts(remote, localWorkspaceId);
  return facts.ok
    ? { ok: true, value: facts.value.type === 'multi-repo' }
    : facts;
}
