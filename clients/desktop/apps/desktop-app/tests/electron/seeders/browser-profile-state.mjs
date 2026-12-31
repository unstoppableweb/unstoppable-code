export async function seedBrowserProfileEntryOwners(userDataDir) {
  const { readFile, writeFile, mkdir } = await import('node:fs/promises');
  const { join } = await import('node:path');
  const createdAt = '2026-09-01T00:00:00.000Z';
  const owners = [
    { projectId: 'profile-data-cowork', worktreeId: 'profile-cowork-entry' },
    { projectId: 'app-advisor', worktreeId: 'profile-advisor-entry' },
  ];
  const indexPath = join(userDataDir, 'workspaces', 'index.json');
  const index = JSON.parse(await readFile(indexPath, 'utf8'));
  index.workspaces.push({
    id: owners[0].projectId,
    name: 'Profile data work',
    type: 'cowork',
    color: '#7C3AED',
    order: 99,
    collapsed: false,
    cowork: { createdAt, archiveRetentionDays: 7 },
  });
  await writeFile(indexPath, JSON.stringify(index));
  for (const owner of owners) {
    const directory =
      owner.projectId === 'app-advisor'
        ? join(userDataDir, 'app-workspaces', owner.projectId)
        : join(userDataDir, 'workspaces', owner.projectId);
    await mkdir(directory, { recursive: true });
    await writeFile(
      join(directory, 'work-entries.json'),
      JSON.stringify({
        version: 1,
        entries: [
          { id: owner.worktreeId, title: 'Browser data task', createdAt },
        ],
      }),
    );
    if (owner.projectId !== 'app-advisor')
      await writeFile(
        join(directory, 'workspace.json'),
        JSON.stringify({
          version: 1,
          type: 'cowork',
          repos: [],
          cowork: { createdAt, archiveRetentionDays: 7 },
        }),
      );
  }
  return owners;
}
