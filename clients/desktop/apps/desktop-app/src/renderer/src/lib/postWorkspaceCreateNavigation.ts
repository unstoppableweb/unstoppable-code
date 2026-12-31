import { recordAutomationCreatedProject } from '@/stores/automationInstallContinuationStore';
import { useHomeComposerStore } from '@/stores/homeComposerStore';
import { useNavigationStore } from '@/stores/navigationStore';
import { useProjectsStore } from '@/stores/projectsStore';

export function navigateAfterRepositoryWorkspaceCreated(
  workspaceId: string,
  options?: {
    readonly explicit?: boolean;
  },
): void {
  const homeComposer = useHomeComposerStore.getState();
  homeComposer.selectWorkspace(workspaceId, {
    explicit: options?.explicit === true,
  });
  if (homeComposer.pendingCreateFromReference) {
    return;
  }
  const workspace = useProjectsStore
    .getState()
    .projects.find((project) => project.id === workspaceId);
  if (
    !workspace ||
    workspace.type === 'cowork' ||
    workspace.worktrees.length > 0
  ) {
    return;
  }
  useNavigationStore.getState().navigate('home');
}

export function openCreatedMultiRepoWorkspaceSettings(
  workspaceId: string,
): void {
  recordAutomationCreatedProject(workspaceId);
  useHomeComposerStore.getState().setPendingCreateFromReference(null);
  useNavigationStore.getState().openWorkspaceSettings({
    workspaceId,
    initialTab: 'repositories',
  });
}
