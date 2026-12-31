import {
  IPC_CHANNELS,
  type DesktopOrgProjectCatalogSnapshot,
} from '@canopy/desktop-shared/types';
import { logMainProcessWarn } from '../lib/main-process-logging';
import { readAllSidebarItems } from '../lib/sidebar-items';
import { recordOrganizationPrivateMemory } from '../lib/workspace-private-memory';
import { sendToAllWindows } from '../lib/window-send';

export async function reconcileOrgProjectPrivateMemory(
  snapshot: DesktopOrgProjectCatalogSnapshot,
): Promise<void> {
  if (snapshot.error !== null) return;
  const projects = new Map(
    snapshot.projects
      .filter(
        (project) =>
          project.organizationId !== null &&
          typeof project.privateMemory === 'boolean',
      )
      .map((project) => [project.id, project]),
  );
  if (projects.size === 0) return;
  try {
    const items = (await readAllSidebarItems()).items;
    for (const item of items) {
      const owner = item.owner;
      if (owner?.type !== 'organization') continue;
      const project = projects.get(owner.projectId);
      if (
        !project ||
        owner.organizationId !== project.organizationId ||
        typeof project.privateMemory !== 'boolean'
      )
        continue;
      const changed = await recordOrganizationPrivateMemory({
        workspaceId: item.id,
        organizationId: owner.organizationId,
        projectId: owner.projectId,
        privateMemory: project.privateMemory,
      }).catch((error: unknown): boolean => {
        logMainProcessWarn(
          '[org-projects] private memory reconciliation failed for workspace',
          { workspaceId: item.id, error },
        );
        return false;
      });
      if (changed) {
        sendToAllWindows(IPC_CHANNELS.workspacePrivateMemoryChanged, item.id);
      }
    }
  } catch (error) {
    logMainProcessWarn(
      '[org-projects] private memory reconciliation failed',
      error,
    );
  }
}
