import type { SidebarItemsFile } from './types';

export interface WorkspaceReadRevisions {
  readonly collection?: number;
  readonly workspaces: Readonly<Record<string, number>>;
}

export interface ProjectsLoadResult extends SidebarItemsFile {
  readonly revisions?: WorkspaceReadRevisions;
}
