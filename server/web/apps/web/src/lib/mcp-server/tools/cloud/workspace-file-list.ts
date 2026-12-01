import { listCloudWorkspaceFiles } from '@/lib/cloud/cloud-workspace-files';
import type { OwnedWorkspace } from '@/lib/cloud/cloud-service';
import { cloudSafeName } from './common';
import type { SafeCloudFileListingEntry } from './file-helpers';

/** Reuse the project catalog's ownership, paging and historical-file repair. */
export async function listProjectFiles(
  workspace: OwnedWorkspace,
  userId: number,
): Promise<SafeCloudFileListingEntry[]> {
  if (workspace.coreSandboxId === null) return [];
  const { items } = await listCloudWorkspaceFiles({
    userId,
    workspaceId: workspace.externalId,
  });
  return items
    .filter((row) => row.removedAt === null)
    .map((row) => ({
      localId: row.id,
      name: cloudSafeName(row.name, 'file', 255),
      kind: 'file',
      sizeBytes: row.version.size,
    }));
}
