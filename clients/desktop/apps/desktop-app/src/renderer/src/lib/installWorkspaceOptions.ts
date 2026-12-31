import type { SidebarItem } from '@canopy/desktop-shared/types';

export interface InstallWorkspaceOption {
  id: string;
  name: string;
  type: SidebarItem['type'];
  lacksProjectFolder?: boolean;
}

export function toInstallWorkspaceOptions(
  projects: {
    id: string;
    name: string;
    type: SidebarItem['type'];
    sourceRepoPath?: string;
  }[],
): InstallWorkspaceOption[] {
  return projects.map((project) => ({
    id: project.id,
    name: project.name,
    type: project.type,
    ...(project.type === 'multi-repo' && !project.sourceRepoPath
      ? { lacksProjectFolder: true }
      : {}),
  }));
}
