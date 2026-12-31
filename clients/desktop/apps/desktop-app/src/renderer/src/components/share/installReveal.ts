import { reportClientAppError } from '@canopy/desktop-instrumentation/client';
import { localCollectionEntryId } from '@canopy/ui-app/capability';
import { shareInstallActionLabel } from '@canopy/ui-app/sharing/share-install-copy';
import { getSidebarScopingContext } from '@/components/sidebar/useSidebarScopingContext';
import { workspaceOwnerContext } from '@/lib/automationContextScope';
import {
  openProjectInOwningContext,
  RevealSupersededError,
} from '@/lib/open-project-in-owning-context';
import { useGitHubStore } from '@/stores/githubStore';
import { useNavigationStore } from '@/stores/navigationStore';
import { useProjectsStore } from '@/stores/projectsStore';
import { useWorkspaceContextStore } from '@/stores/workspaceContextStore';
import type { PublicShareInstalledTarget } from './usePublicShareLanding';
import {
  installRevealNotice,
  projectInstallDestination,
  projectOpenedNotice,
  projectOpenFailureNotice,
  type InstallRevealOutcome,
  type ProjectRevealNotice,
} from './installRevealNotice';

export const COLLECTIONS_CHANGED_EVENT = 'canopy:collections-changed';

export interface InstallReveal {
  target: PublicShareInstalledTarget;
  outcome: InstallRevealOutcome;
  status?: string;
  partial?: boolean;
}

export function openInstalledResult(target: PublicShareInstalledTarget): void {
  const navigation = useNavigationStore.getState();
  switch (target.entity) {
    case 'automation':
      navigation.openAutomationEdit({ activityId: target.activityId });
      break;
    case 'skill':
      navigation.openSkillViewer({
        kind: 'installed',
        sourceId: target.sourceId,
        skillName: target.skillName,
      });
      break;
    case 'plugin':
      navigation.openPluginsNavigation({
        kind: 'entry-detail',
        entryId: target.entryId,
      });
      break;
    case 'collection':
      window.dispatchEvent(new Event(COLLECTIONS_CHANGED_EVENT));
      navigation.openPluginsNavigation({
        kind: 'entry-detail',
        entryId: localCollectionEntryId(target.collectionId),
      });
      break;
    case 'pipeline':
      navigation.openPipelineReveal({ pipelineId: target.pipelineId });
      break;
    case 'agent':
      navigation.openAgentReveal({
        agentId: target.agentId,
        mode: 'highlight',
      });
      break;
    case 'workspace':
      void revealInstalledProject({ projectId: target.projectId });
      break;
  }
}

interface ProjectInstallFacts {
  readonly status: string;
  readonly partial: boolean;
}

interface ProjectRevealRequest {
  readonly projectId: string;
  readonly install?: ProjectInstallFacts;
}

function listedProjectFacts(projectId: string): {
  projectName: string;
  destination: ReturnType<typeof projectInstallDestination>;
} {
  const project = useProjectsStore
    .getState()
    .projects.find((item) => item.id === projectId);
  const scoped = getSidebarScopingContext() !== undefined;
  return {
    projectName: project?.name ?? '',
    destination: projectInstallDestination(
      scoped && project !== undefined ? workspaceOwnerContext(project) : null,
      useWorkspaceContextStore.getState().state.organizations,
    ),
  };
}

function showProjectNotice(
  notice: ProjectRevealNotice,
  warning: boolean,
  meta: { action?: { label: string; onClick: () => unknown } } = {},
): void {
  useGitHubStore
    .getState()
    .addToast(notice.message, warning ? 'warning' : 'success', undefined, {
      ...(notice.blockMessageFromReplay
        ? { blockMessageFromReplay: true }
        : {}),
      ...meta,
    });
}

export async function revealInstalledProject({
  projectId,
  install,
}: ProjectRevealRequest): Promise<void> {
  const accountEpoch = useWorkspaceContextStore.getState().accountEpoch;
  const partial = install?.partial === true;
  try {
    const result = await openProjectInOwningContext(projectId);
    if (useWorkspaceContextStore.getState().accountEpoch !== accountEpoch) {
      return;
    }
    const notice = projectOpenedNotice({
      projectName: result.projectName,
      destination: projectInstallDestination(
        result.owner,
        useWorkspaceContextStore.getState().state.organizations,
      ),
      switched: result.switchedTo !== null,
      added: install !== undefined,
      status: install?.status ?? '',
    });
    if (notice !== null) {
      showProjectNotice(notice, partial);
    }
  } catch (error) {
    if (useWorkspaceContextStore.getState().accountEpoch !== accountEpoch) {
      return;
    }
    if (error instanceof RevealSupersededError) {
      if (install !== undefined) {
        announceProjectInstall(projectId, install);
      }
      return;
    }
    reportClientAppError(error);
    const facts = listedProjectFacts(projectId);
    showProjectNotice(
      projectOpenFailureNotice({
        ...facts,
        added: install !== undefined,
        status: install?.status ?? '',
      }),
      true,
      {
        action: {
          label: shareInstallActionLabel('workspace', 'open'),
          onClick: (): unknown => {
            if (
              useWorkspaceContextStore.getState().accountEpoch !== accountEpoch
            ) {
              return undefined;
            }
            return revealInstalledProject({ projectId, install });
          },
        },
      },
    );
  }
}

function announceProjectInstall(
  projectId: string,
  { status, partial }: ProjectInstallFacts,
): void {
  const notice = projectOpenedNotice({
    ...listedProjectFacts(projectId),
    switched: false,
    added: true,
    status,
  });
  if (notice !== null) {
    showProjectNotice(notice, partial);
  }
}

export function openInstallReveal({
  target,
  outcome,
  status = '',
  partial = false,
}: InstallReveal): void {
  if (target.entity === 'automation') {
    useNavigationStore
      .getState()
      .openAutomationReveal({ activityId: target.activityId, outcome });
    return;
  }
  if (target.entity === 'workspace') {
    void revealInstalledProject({
      projectId: target.projectId,
      install: { status, partial },
    });
    return;
  }
  openInstalledResult(target);
  announceInstall({ target, outcome, status, partial });
}

export function announceInstall({
  target,
  outcome,
  status = '',
  partial = false,
}: InstallReveal): void {
  if (target.entity === 'automation') return;
  if (target.entity === 'workspace') {
    announceProjectInstall(target.projectId, { status, partial });
    return;
  }
  useGitHubStore
    .getState()
    .addToast(
      installRevealNotice(target.entity, outcome, status),
      partial ? 'warning' : 'success',
    );
}
