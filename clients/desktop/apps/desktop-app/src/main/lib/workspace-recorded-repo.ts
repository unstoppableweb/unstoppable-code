import {
  WORKSPACE_ROOT_REPO_ID,
  type WorkspaceConfigFile,
} from '@canopy/desktop-shared/types';
import { getWorkspaceIndexRepository } from './sidebar-items';
import { readWorkspaceConfig } from './workspace-persistence';

export function recordedRepositoryPath(
  config: WorkspaceConfigFile,
  repoId?: string,
): string | null {
  if (repoId === undefined || repoId === WORKSPACE_ROOT_REPO_ID) {
    if (config.type === 'single-repo') return config.repoPath || null;
    if (config.type === 'multi-repo') return config.sourceRepoPath || null;
    return null;
  }
  if (config.type !== 'multi-repo') return null;
  return config.repos.find((repo) => repo.id === repoId)?.repoPath || null;
}

export interface RecordedRepository {
  workspaceId: string;
  repoId?: string;
}

export async function findRecordedRepository(
  repoPath: string,
): Promise<RecordedRepository | null> {
  const { entries } = await getWorkspaceIndexRepository().read();
  const configs = await Promise.all(
    entries.map(async ({ id }) => ({
      workspaceId: id,
      config: await readWorkspaceConfig(id).catch(() => null),
    })),
  );
  for (const { workspaceId, config } of configs) {
    if (config === null) continue;
    if (recordedRepositoryPath(config) === repoPath) return { workspaceId };
    if (config.type !== 'multi-repo') continue;
    const member = config.repos.find((repo) => repo.repoPath === repoPath);
    if (member) return { workspaceId, repoId: member.id };
  }
  return null;
}
