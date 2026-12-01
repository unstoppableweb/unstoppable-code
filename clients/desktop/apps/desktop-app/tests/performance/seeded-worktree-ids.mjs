import { deriveWorktreeUuid } from '../../../../packages/core-runtime/src/node/w5/worktree-identity.ts';

const DEMO_WORKSPACE_ID = 'demo-ts-pnpm-vite';
const DEMO_WORKTREE_NAME = 'demo-main';
const DEMO_WORKTREE_CREATED_AT = '2026-06-02T00:00:00.000Z';

export const DEMO_WORKTREE_ID = deriveWorktreeUuid(
  DEMO_WORKSPACE_ID,
  DEMO_WORKTREE_NAME,
  DEMO_WORKTREE_CREATED_AT,
);

export function seededWorktreeId(workspaceId, name, createdAt) {
  return deriveWorktreeUuid(workspaceId, name, createdAt);
}
