import { join } from 'node:path';
import type { CatalogMcpServerDeleteProjectOwner } from '@canopy/protocol/canopy-core';
import { classifyPersistedWorkspaceOwner } from '@canopy/protocol/workspace-owner';
import { readNodeW5File } from '../w5/file-store';
import { createW5RecordImageReaders } from '../w5/record-image-repositories';
import type { WorkspaceManifestRead } from '../w5/workspace-manifest-repository';
import { McpRemovalRefusedError } from './mcp-server-repository';

/**
 * Whether a project's manifest still records the owner a delete's fence names
 * (CAN-10242), compared as main's own check compares it: Personal, or the
 * same organization id in any case. A manifest that is absent, unreadable or
 * records a malformed owner does not hold, as main's check fails closed.
 */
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

/**
 * A delete's project owner check over `<dataRoot>/workspaces` (CAN-10242):
 * it reads the project's `workspace.json` and throws
 * `McpRemovalRefusedError('scope_changed')` unless it still records the
 * fenced owner. Run it in the delete's write guard, inside whatever
 * serializes the manifest's commits, so the owner it reads holds through the
 * delete's writes.
 */
export function createMcpDeleteProjectOwnerCheck(
  dataRoot: string,
): (project: CatalogMcpServerDeleteProjectOwner) => Promise<void> {
  const manifests = createW5RecordImageReaders({
    root: () => join(dataRoot, 'workspaces'),
    store: { read: readNodeW5File },
  }).manifest();
  return async (project) => {
    // A read that throws (an unusable id or root) holds no owner either.
    const read = await manifests
      .read(project.projectId)
      .catch((): WorkspaceManifestRead => ({ authority: 'unreadable' }));
    if (!mcpDeleteProjectOwnerHolds(read, project.owner))
      throw new McpRemovalRefusedError('scope_changed');
  };
}
