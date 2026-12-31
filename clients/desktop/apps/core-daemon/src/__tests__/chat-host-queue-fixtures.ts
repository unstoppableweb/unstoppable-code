import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { CanopyHandlerContext } from '@canopy/core-runtime';

export const WORKSPACE_ID = 'ws-s29a-queue';
export const WORKTREE_UUID = '00000000-0000-4000-8000-000000002901';
export const WORKTREE_KEY = 'wt-s29a-main';
export const SCOPE = {
  projectId: WORKSPACE_ID,
  worktreeId: WORKTREE_UUID,
} as const;
export const WIRE_SCOPE = {
  workspaceId: WORKSPACE_ID,
  worktreeId: WORKTREE_UUID,
} as const;

export async function seedWorkspace(
  root: string,
  workspaceId: string,
  type: 'single-repo' | 'cowork' = 'single-repo',
): Promise<void> {
  const wsDir = join(root, 'workspaces', workspaceId);
  await mkdir(wsDir, { recursive: true });
  await writeFile(
    join(wsDir, 'workspace.json'),
    JSON.stringify({ version: 1, id: workspaceId, type }),
    'utf8',
  );
  if (type === 'single-repo') {
    await writeFile(
      join(wsDir, 'worktrees.json'),
      JSON.stringify({
        version: 2,
        worktrees: [
          {
            uuid: WORKTREE_UUID,
            storageKey: WORKTREE_KEY,
            displayName: WORKTREE_KEY,
            branchName: 'main',
            createdAt: '2026-12-11T00:00:00.000Z',
          },
        ],
      }),
      'utf8',
    );
  }
}

export function peerContext(commandId: string): CanopyHandlerContext {
  return {
    requestId: `req-${commandId}`,
    caller: {
      principalId: 'local-desktop-user',
      clientInstanceId: 's29a-test-peer',
      authorityId: 'daemon',
      interfaceKind: 'desktop',
      grants: ['core.chat.write'],
    },
    metadata: { idempotencyKey: commandId },
    signal: new AbortController().signal,
  };
}
