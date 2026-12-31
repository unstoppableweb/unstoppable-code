import type { WorkspaceContext } from '@canopy/protocol/workspace-context';
import type { CoreCoworkProject } from '@canopy/app-state/core-cowork';
import { webCoreScopeId } from '@/lib/chat-authority';

export function cloudWorkspaceOwner(
  projects: readonly CoreCoworkProject[],
  projectId: string,
): string | null | undefined {
  return projects.find(
    (project) => webCoreScopeId(project.workspaceId) === projectId,
  )?.ownerOrganizationId;
}

export function navigationOwnsCloudWorkspace(
  owner: string | null | undefined,
  context: WorkspaceContext | undefined,
): boolean {
  if (owner === undefined || context === undefined) return false;
  if (owner === null) return context.kind === 'personal';
  return (
    context.kind === 'organization' &&
    context.organizationId.toLowerCase() === owner.toLowerCase()
  );
}
