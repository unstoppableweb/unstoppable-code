import { create } from 'zustand';
import { isDefaultCoworkWorkspaceId } from '@canopy/protocol/ui-labels';
import type { OrgProjectMoveErrorCode } from '@canopy/desktop-shared/types';
import { useGitHubStore } from './githubStore';
import { useProjectsStore } from './projectsStore';
import { useWorkspaceContextStore } from './workspaceContextStore';
import { organizationProjectsAvailable } from '@/hooks/useCanopyOrgProjectsEnabled';

export interface MoveToOrganizationModalTarget {
  workspaceId: string;
}

export interface MoveToOrganizationModalError {
  code: OrgProjectMoveErrorCode;
  organizationId: string;
}

interface MoveToOrganizationModalStore {
  target: MoveToOrganizationModalTarget | null;
  busy: boolean;
  error: MoveToOrganizationModalError | null;
}

export const useMoveToOrganizationModalStore =
  create<MoveToOrganizationModalStore>(() => ({
    target: null,
    busy: false,
    error: null,
  }));

export function canMoveToOrganization(workspaceId: string): boolean {
  if (!organizationProjectsAvailable()) return false;
  const { context, organizations } = useWorkspaceContextStore.getState().state;
  if (context.kind !== 'personal' || organizations.length === 0) return false;
  if (isDefaultCoworkWorkspaceId(workspaceId)) return false;
  const project = useProjectsStore
    .getState()
    .projects.find((candidate) => candidate.id === workspaceId);
  return project !== undefined && project.owner === undefined;
}

export function openMoveToOrganizationModal(workspaceId: string): boolean {
  if (useMoveToOrganizationModalStore.getState().busy) return false;
  if (!canMoveToOrganization(workspaceId)) return false;
  useMoveToOrganizationModalStore.setState({
    target: { workspaceId },
    error: null,
  });
  return true;
}

export function closeMoveToOrganizationModal(): void {
  if (useMoveToOrganizationModalStore.getState().busy) return;
  useMoveToOrganizationModalStore.setState({ target: null, error: null });
}

export async function moveToOrganization(
  organizationId: string,
): Promise<void> {
  const { target, busy } = useMoveToOrganizationModalStore.getState();
  if (busy || target === null) return;
  const { workspaceId } = target;
  const projectName =
    useProjectsStore
      .getState()
      .projects.find((candidate) => candidate.id === workspaceId)?.name ??
    workspaceId;
  useMoveToOrganizationModalStore.setState({ busy: true, error: null });
  let code: OrgProjectMoveErrorCode | null;
  try {
    const result = await window.api.orgProjects.moveWorkspace({
      workspaceId,
      organizationId,
    });
    code = result.ok ? null : result.code;
  } catch {
    code = 'move-failed';
  }
  if (code !== null) {
    useMoveToOrganizationModalStore.setState({
      busy: false,
      error: { code, organizationId },
    });
    return;
  }
  useMoveToOrganizationModalStore.setState({
    target: null,
    busy: false,
    error: null,
  });
  const organizationName =
    useWorkspaceContextStore
      .getState()
      .state.organizations.find(
        (organization) => organization.id === organizationId,
      )?.name ?? 'the organization';
  useGitHubStore
    .getState()
    .addToast(`Moved ${projectName} to ${organizationName}.`, 'success');
}
