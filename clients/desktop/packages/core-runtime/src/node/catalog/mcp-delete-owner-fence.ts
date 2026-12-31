import { join } from 'node:path';
import type { CatalogMcpServerDeleteProjectOwner } from '@canopy/protocol/canopy-core';
import { classifyPersistedWorkspaceOwner } from '@canopy/protocol/workspace-owner';
import { readNodeW5File } from '../w5/file-store';
import { createW5RecordImageReaders } from '../w5/record-image-repositories';
import type { WorkspaceManifestRead } from '../w5/workspace-manifest-repository';
import { McpRemovalRefusedError } from './mcp-server-repository';

export function mcpDeleteProjectOwnerHolds(
  read: WorkspaceManifestRead,
  expected: CatalogMcpServerDeleteProjectOwner['owner'],
): boolean {
  if (read.authority !== 'ok') return false;
  const recorded = classifyPersistedWorkspaceOwner(read.document.owner);
  if (recorded.kind === 'malformed') return false;
  if (recorded.kind === 'personal' || expected.kind === 'personal')
    return recorded.kind === expected.kind;
  return (
    recorded.owner.organizationId.toLowerCase() ===
    expected.organizationId.toLowerCase()
  );
}

export function createMcpDeleteProjectOwnerCheck(
  dataRoot: string,
): (project: CatalogMcpServerDeleteProjectOwner) => Promise<void> {
  const manifests = createW5RecordImageReaders({
    root: () => join(dataRoot, 'workspaces'),
    store: { read: readNodeW5File },
  }).manifest();
  return async (project) => {
    const read = await manifests
      .read(project.projectId)
      .catch((): WorkspaceManifestRead => ({ authority: 'unreadable' }));
    if (!mcpDeleteProjectOwnerHolds(read, project.owner))
      throw new McpRemovalRefusedError('scope_changed');
  };
}
