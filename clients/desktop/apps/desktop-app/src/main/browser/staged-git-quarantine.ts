import type { ArchivedGitStagedDescriptor } from '../lib/archived-container-git';

/**
 * The staged Git quarantine of an archive of this worktree incarnation, read
 * from the container the archive staged it in: one started before the UUID
 * switch staged it under the row's old name. As the archive does, an
 * unfinished destructive journal of this incarnation names the container;
 * otherwise `archivedContainerIdOfWorktree` looks it up. `'unresolved'` when
 * the journal cannot be read, where the archive refuses too: the caller keeps
 * the task fenced.
 */
export async function readWorktreeStagedGitQuarantine(
  projectId: string,
  worktreeId: string,
  ownerCreatedAt: string,
): Promise<ArchivedGitStagedDescriptor | null | 'unresolved'> {
  // Deferred: only retirement recovery needs the Git/archive modules.
  const [
    { readArchivedGitStagedDescriptor },
    { archivedContainerIdOfWorktree },
    { readDestructiveRecovery },
  ] = await Promise.all([
    import('../lib/archived-container-git'),
    import('../lib/archived-container-of-worktree'),
    import('../lib/w5-destructive-recovery'),
  ]);
  let journal: Awaited<ReturnType<typeof readDestructiveRecovery>>;
  try {
    journal = await readDestructiveRecovery(projectId, worktreeId);
  } catch {
    return 'unresolved';
  }
  const resumed =
    journal &&
    journal.state !== 'completed' &&
    journal.createdAt !== undefined &&
    journal.createdAt === ownerCreatedAt
      ? journal
      : null;
  return readArchivedGitStagedDescriptor(
    projectId,
    await archivedContainerIdOfWorktree(projectId, worktreeId, resumed),
  );
}
