import type { SidebarItemsFile } from './types';

/**
 * The revisions a desktop project load publishes beside its rows (CAN-3798):
 * the workspaces collection's and each workspace's, only where the canonical
 * `core.workspace.list` read would publish them. Path-free.
 */
export interface WorkspaceReadRevisions {
  readonly collection?: number;
  readonly workspaces: Readonly<Record<string, number>>;
}

/** `projects:load`'s answer: the rows, and on a non-stale answer the revisions. */
export interface ProjectsLoadResult extends SidebarItemsFile {
  readonly revisions?: WorkspaceReadRevisions;
}
