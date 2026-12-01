import { readFileSync } from 'node:fs';
import path from 'node:path';
import { deriveWorktreeUuid } from '../../src/main/lib/__tests__/seeded-worktree-identity-wire.ts';

/**
 * The identity a seeded worktree row reads as: its ID (the row's UUID, which
 * a version 1 row derives from its name and creation time), the storage key
 * its owned files live under, and its name. The renderer and IPC callers name
 * a worktree by its ID; seeded files sit under its storage key.
 */
export function seededWorktreeIdentity(userDataDir, workspaceId, name) {
  const { version, worktrees } = JSON.parse(
    readFileSync(
      path.join(userDataDir, 'workspaces', workspaceId, 'worktrees.json'),
      'utf8',
    ),
  );
  const row = worktrees.find((entry) =>
    version === 2 ? entry.displayName === name : entry.id === name,
  );
  if (!row) throw new Error(`No seeded worktree ${name} in ${workspaceId}.`);
  if (version === 2)
    return {
      id: row.uuid,
      storageKey: row.storageKey ?? row.uuid,
      name: row.displayName,
    };
  return {
    id: row.uuid ?? deriveWorktreeUuid(workspaceId, row.id, row.createdAt),
    storageKey: row.id,
    name: row.displayName ?? row.id,
  };
}
