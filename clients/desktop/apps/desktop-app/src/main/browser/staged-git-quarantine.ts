import type { ArchivedGitStagedDescriptor } from '../lib/archived-container-git';

export async function readWorktreeStagedGitQuarantine(
  projectId: string,
  worktreeId: string,
  ownerCreatedAt: string,
): Promise<ArchivedGitStagedDescriptor | null | 'unresolved'> {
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
