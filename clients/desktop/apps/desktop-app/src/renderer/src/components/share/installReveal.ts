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

/**
 * Where a finished install of a shared resource lands (CAN-3710): the install
 * review closes, the result opens with it marked, and a short notice says
 * what happened. Automations keep their own Library notice, which follows the
 * copy's enabled state.
 */

/**
 * Same literal the Plugins page listens for, so a collection installed while
 * it is mounted is listed before its detail opens.
 */
export const COLLECTIONS_CHANGED_EVENT = 'canopy:collections-changed';

export interface InstallReveal {
  target: PublicShareInstalledTarget;
  outcome: InstallRevealOutcome;
  /** The install's own terminal status, when it has one. */
  status?: string;
  /** Part of the share did not land, so the notice warns. */
  partial?: boolean;
}

/**
 * Opens an installed item where it lives, with it marked where the page can
 * mark it. Every page change goes through the store's guarded navigation, so
 * a dirty editor may still keep the user where they are.
 */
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
      // An existing copy: announce only a context switch, open in place
      // silently.
      void revealInstalledProject({ projectId: target.projectId });
      break;
  }
}

/** A fresh install's own facts, for the reveal that follows it. */
interface ProjectInstallFacts {
  readonly status: string;
  readonly partial: boolean;
}

interface ProjectRevealRequest {
  readonly projectId: string;
  /** Set when the reveal follows a fresh install of this copy. */
  readonly install?: ProjectInstallFacts;
}

/**
 * The project's name and owner as the current listing knows them, for a
 * notice that did not go through a reveal. An unresolved owner names no
 * context; the Personal creation default never stands in for it.
 */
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

/**
 * Opens a project copy in the context that owns it (CAN-9810) and owns the
 * reveal's single notice. A superseded reveal stays silent: it neither moved
 * the user nor failed. A genuine open failure warns once and offers to retry
 * opening the same copy; it never installs again.
 */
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
      // The user moved on. A fresh install is still news, so say it landed
      // without switching or claiming that anything opened.
      if (install !== undefined) {
        announceProjectInstall(projectId, install);
      }
      return;
    }
    // The copy exists but could not be opened: record why, then warn once.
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
            // A retry never crosses into another account.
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

/**
 * Lands on a finished install: the result opens, then a short notice says
 * what happened. The item is installed whether or not a guarded navigation
 * lets the page change, so the notice shows either way. An automation lands
 * on its Library row, whose own notice follows the copy's enabled state.
 */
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
    // The reveal owns the project's one notice, so the generic one below
    // would duplicate it.
    void revealInstalledProject({
      projectId: target.projectId,
      install: { status, partial },
    });
    return;
  }
  openInstalledResult(target);
  announceInstall({ target, outcome, status, partial });
}

/**
 * The finished install's notice alone, for a landing that must not move the
 * user: they left for other work while it installed (CAN-5219).
 */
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
