import { join } from 'node:path';
import type { AgentProcessUse } from '@canopy/core-runtime/node/agent/process-pid-files';
import { readNodeW5File } from '@canopy/core-runtime/node/w5/file-store';
import { createW5RecordImageReaders } from '@canopy/core-runtime/node/w5/record-image-repositories';
import { worktreeCheckoutNameOfRow } from '@canopy/core-runtime/node/w5/worktree-storage-keys';
import { readWorktreeList } from '@canopy/core-runtime/node/workspace/read-formats';
import { worktreeCheckoutRootOfManifest } from '@canopy/core-runtime/node/workspace/worktree-checkout-location';

export interface DaemonAgentChat {
  readonly projectId: string;
  readonly worktreeId: string;
  readonly chatId: string;
}

export type DaemonAgentWorktree = Omit<AgentProcessUse, 'chatId'>;

type EndSessions = (
  ends: (chat: DaemonAgentChat, working: boolean) => boolean,
) => Promise<unknown>;

const enders = new Set<EndSessions>();

export function registerDaemonAgentSessionEnder(end: EndSessions): () => void {
  enders.add(end);
  return () => void enders.delete(end);
}

export async function endDaemonAgentSessions(
  ends: Parameters<EndSessions>[0],
): Promise<void> {
  await Promise.allSettled([...enders].map((end) => end(ends)));
}

export type DaemonWorktreeClosing =
  | { readonly state: 'closed'; readonly release: () => void }
  | { readonly state: 'working' }
  | { readonly state: 'left'; readonly programs: readonly string[] };

export interface DaemonWorktreeClosingRequest {
  readonly worktree: DaemonAgentWorktree;
  readonly stopsWork: boolean;
  readonly stopTurns: (
    scope: { readonly projectId: string; readonly worktreeId: string },
    chatIds: ReadonlySet<string>,
  ) => Promise<unknown>;
}

export type CloseDaemonWorktreeAgents = (
  request: DaemonWorktreeClosingRequest,
) => Promise<DaemonWorktreeClosing>;

export function createDaemonWorktreeFolders(
  dataRoot: string,
): (scope: {
  readonly projectId: string;
  readonly worktreeId: string;
}) => Promise<string | null> {
  const workspaces = join(dataRoot, 'workspaces');
  const manifests = createW5RecordImageReaders({
    root: () => workspaces,
    store: { read: readNodeW5File },
  }).manifest();
  return async ({ projectId, worktreeId }) => {
    try {
      const list = readWorktreeList(
        await readNodeW5File(join(workspaces, projectId, 'worktrees.json')),
        projectId,
      );
      const row =
        list.authority === 'ok'
          ? list.worktrees.find(({ uuid }) => uuid === worktreeId)
          : undefined;
      if (!row) return null;
      const manifest = await manifests.read(projectId);
      return join(
        workspaces,
        projectId,
        worktreeCheckoutRootOfManifest(
          manifest.authority === 'ok' ? manifest.document : null,
        ),
        worktreeCheckoutNameOfRow(row),
      );
    } catch {
      return null;
    }
  };
}
