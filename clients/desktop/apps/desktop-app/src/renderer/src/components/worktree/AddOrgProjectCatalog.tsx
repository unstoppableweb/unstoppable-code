import { useEffect, useMemo, useRef, useState, type JSX } from 'react';
import {
  reportClientAppError,
  resolveClientAppError,
} from '@canopy/desktop-instrumentation/client';
import { toAppError } from '@canopy/protocol/app-errors';
import {
  useOrgProjectsStore,
  useOrgProjectsStoreApi,
  type OrgProjectsStoreState,
} from '@canopy/app-state';
import {
  isOrgProjectAdded,
  OrgProjectCatalogList,
  type OrgProjectCatalogGithubConnection,
  type OrgProjectCatalogManagement,
  type OrgProjectSelection,
} from '@canopy/ui-app/org-project-catalog';
import { ProjectCloneDestination } from '@canopy/ui-shared/components';
import { useOrgCloneDestination } from './useOrgCloneDestination';
import {
  canManageOrganizationProjects,
  deriveOrgProjectPlaceholderState,
  organizationIntegrationsPath,
  organizationProjectsPath,
  type OrgProjectSummary,
} from '@canopy/protocol/org-projects';
import type {
  WorkspaceContext,
  WorkspaceContextOrganizationRole,
} from '@canopy/protocol/workspace-context';
import type { SidebarItem } from '@canopy/desktop-shared/types';
import type { OrgProjectLocalStatus } from '@canopy/ui-app/settings/organization/organization-settings-slots';
import { openSettingsPathOrWebReported } from '@/lib/navigation/settings-destinations';
import {
  inlineFailureText,
  inlineFailureWithMainSentence,
} from '@/lib/inline-app-error';
import { useProjectsStore } from '@/stores/projectsStore';
import { useLinkedPersonalWorkspacesStore } from '@/stores/linkedPersonalWorkspacesStore';
import {
  addOrgProjectToComputer,
  isOrgProjectAddableState,
  orgProjectAddDestination,
} from '@/lib/orgProjectCatalogAdd';
import { deriveOrgProjectLocalStatuses } from '@/lib/orgProjectLocalState';
import {
  deriveOrgCatalogReadState,
  type OrgCatalogSession,
} from './orgCatalogSession';

// The desktop host of the shared organization catalog (CAN-3537): the list
// itself is `OrgProjectCatalogList` from `@canopy/ui-app`, the same component
// the web portal renders. This adapter supplies the catalog the dialog reads
// from the org projects store, what is on this computer, setup progress, the
// remembered clone folder, what Add does here (set the project up on this
// computer), and an owner's or admin's setup pages (CAN-3984).

type OrganizationContext = Extract<WorkspaceContext, { kind: 'organization' }>;

const SETUP_FAILED = "Couldn't set up the project.";

/**
 * The catalog's one-line error for a refused setup start: main's own
 * sentence when it wrote one, otherwise ours; raw text never leads.
 */
function setupFailureText(cause: unknown): string {
  const appError = toAppError(resolveClientAppError(cause));
  if (!appError) return SETUP_FAILED;
  return (
    inlineFailureText(inlineFailureWithMainSentence(appError, SETUP_FAILED)) ??
    SETUP_FAILED
  );
}

interface AddOrgProjectCatalogProps {
  selection: OrgProjectSelection;
  context: OrganizationContext;
  organization:
    | { name: string; role: WorkspaceContextOrganizationRole }
    | undefined;
  /** The dialog's read of this catalog; the list loads nothing itself. */
  session: OrgCatalogSession;
  onClose: () => void;
  onAddActivityChange: (delta: 1 | -1) => void;
  /**
   * A project to add once, as its Add would, as soon as the catalog lists it
   * and Add is available: the create-time nudge's "Add to <organization>"
   * continuing a clone the member started in Personal.
   */
  initialAddProjectId?: string;
  claimInitialAdd?: () => boolean;
  /** Where that add clones; the remembered folder when absent. */
  initialDestination?: string;
}

export function AddOrgProjectCatalog({
  selection,
  context,
  organization,
  session,
  onClose,
  onAddActivityChange,
  initialAddProjectId,
  claimInitialAdd,
  initialDestination,
}: AddOrgProjectCatalogProps): JSX.Element {
  const { snapshot, loadError } = session;
  const localProjects = useProjectsStore(
    (store): SidebarItem[] => store.projects,
  );
  const orgProjectsStore = useOrgProjectsStoreApi();
  const linkedProjectIds = useLinkedPersonalWorkspacesStore(
    (store): readonly string[] => store.projectIds,
  );
  // Links arrive asynchronously. Until they are answered for this
  // organization, a project that is linked looks like one that is not, so
  // Add stays unavailable rather than risk a second checkout (CAN-3469).
  const linksResolved = useLinkedPersonalWorkspacesStore(
    (store): boolean => store.resolvedOrganizationId === context.organizationId,
  );
  const progress = useOrgProjectsStore(
    (store): OrgProjectsStoreState['setupProgress'] => store.setupProgress,
  );
  const [error, setError] = useState('');
  const [pending, setPending] = useState<string | null>(null);
  // An Add that settles after this dialog closed must not close the next one,
  // which shares the same close callback.
  const mounted = useRef(true);
  useEffect((): (() => void) => {
    mounted.current = true;
    return (): void => {
      mounted.current = false;
    };
  }, []);
  const selectedProject = snapshot?.projects.find(
    ({ id }) => id === selection.projectId,
  );
  const folder = useOrgCloneDestination(
    Boolean(selectedProject?.repository || initialAddProjectId),
    initialDestination,
  );
  const { destination } = folder;
  // Projects found linked by the fresh check after listing, until the sidebar
  // publishes the same answer.
  const [linkedAfterListing, setLinkedAfterListing] = useState<
    readonly string[]
  >([]);
  // One derivation with the organization Projects page, so "Added" here and
  // "Ready" there cannot disagree.
  const localStatuses = useMemo(
    (): ReadonlyMap<string, OrgProjectLocalStatus> =>
      deriveOrgProjectLocalStatuses({
        organizationId: context.organizationId,
        localProjects,
        linkedProjectIds,
        linkedAfterListing,
        setupProgress: progress,
      }),
    [
      context.organizationId,
      localProjects,
      linkedProjectIds,
      linkedAfterListing,
      progress,
    ],
  );
  const localProjectIds = useMemo(
    (): ReadonlySet<string> =>
      new Set(
        Array.from(localStatuses).flatMap(([projectId, status]): string[] =>
          status.state === 'ready' ? [projectId] : [],
        ),
      ),
    [localStatuses],
  );
  // The open's GitHub re-read failed or ran long: the list is the cached one
  // and may miss repositories created since (CAN-3489).
  const { stale, unauthorized, githubRefreshFailed, githubNotConnected } =
    deriveOrgCatalogReadState(snapshot, loadError);
  // An owner or admin is offered setup on an empty catalog (CAN-3984). Only
  // a confirmed missing connection offers Connect GitHub; a failed or
  // unsupported check offers Choose projects, whose page handles setup too.
  const connection: OrgProjectCatalogGithubConnection = !session.settled
    ? 'checking'
    : githubNotConnected
      ? 'not-connected'
      : 'unavailable';
  // Organization Settings → Integrations or Projects, inside Settings when
  // hosted settings are openable here, otherwise on the web.
  const openOrganizationPage = async (path: string): Promise<void> => {
    setError('');
    const opened = await openSettingsPathOrWebReported(path);
    if (opened !== 'failed') onClose();
    else setError("Couldn't open the page in your browser.");
  };
  const management: OrgProjectCatalogManagement | undefined =
    organization !== undefined &&
    canManageOrganizationProjects(organization.role)
      ? {
          connection,
          onConnectGithub: (): void => {
            void openOrganizationPage(
              organizationIntegrationsPath(context.organizationId),
            );
          },
          onChooseProjects: (): void => {
            void openOrganizationPage(
              organizationProjectsPath(context.organizationId),
            );
          },
        }
      : undefined;
  // Add sets up this one project on demand (CAN-3386, CAN-3469) through the
  // routine App Advisor's add shares (CAN-3592).
  const addProject = async (
    project: OrgProjectSummary,
    requestedDestination: string | null,
  ): Promise<void> => {
    setError('');
    setPending(project.id);
    onAddActivityChange(1);
    const outcome = await addOrgProjectToComputer(orgProjectsStore, {
      context,
      project,
      destination: requestedDestination,
      offerGitHubConnect: true,
    }).finally((): void => {
      onAddActivityChange(-1);
      if (mounted.current) setPending(null);
    });
    if (!mounted.current) return;
    if (outcome.kind === 'links-unknown')
      setError('Couldn’t check for an existing checkout. Try again.');
    else if (outcome.kind === 'listing-failed')
      setError("Couldn't add the project.");
    // Found linked by the fresh check: its row re-renders without Add.
    else if (outcome.kind === 'linked')
      setLinkedAfterListing((previous): readonly string[] => [
        ...previous,
        project.id,
      ]);
    else if (outcome.kind === 'setup-failed')
      setError(setupFailureText(outcome.cause));
    // Accepted clones keep their progress in the review. Only a separate
    // consent step (such as binding a local folder) takes over the dialog.
    else if (outcome.kind === 'setup-requested') onClose();
  };
  // Add the handed-over project once, through the same Add as its row, when
  // the row would offer it. Already on this computer, or not addable: nothing.
  const initialProject =
    initialAddProjectId === undefined
      ? undefined
      : snapshot?.projects.find(
          (candidate): boolean => candidate.id === initialAddProjectId,
        );
  useEffect((): void => {
    if (
      selection.projectId !== initialAddProjectId ||
      initialProject === undefined ||
      !linksResolved ||
      folder.busy ||
      pending !== null ||
      stale ||
      unauthorized
    )
      return;
    if (isOrgProjectAdded(initialProject, localProjectIds)) return;
    const state = deriveOrgProjectPlaceholderState({
      project: initialProject,
      snapshotError: null,
    });
    if (!isOrgProjectAddableState(state)) return;
    const root = orgProjectAddDestination(initialProject, state, destination);
    if (state === 'ready-to-set-up' && initialProject.kind === 'CODE' && !root)
      return;
    if (!claimInitialAdd?.()) return;
    void addProject(initialProject, root);
  });
  const changing =
    folder.busy ||
    pending !== null ||
    snapshot?.projects.some(
      ({ id }) => localStatuses.get(id)?.state === 'setting-up',
    ) === true;
  const destinationLine = (
    <ProjectCloneDestination
      testId="add-workspace-org-catalog-destination"
      destination={destination}
      disabled={changing}
      chooseDestination={() => {
        setError('');
        void folder.chooseDestination();
      }}
    />
  );
  return (
    <OrgProjectCatalogList
      selection={selection}
      organizationId={context.organizationId}
      organizationName={organization?.name}
      projects={snapshot?.projects}
      stale={stale}
      unauthorized={unauthorized}
      onRetry={session.refresh}
      retrying={session.refreshing}
      githubRefreshFailed={githubRefreshFailed}
      error={error || folder.error}
      addedProjectIds={localProjectIds}
      adding={pending !== null}
      addAvailable={(project) =>
        linksResolved &&
        pending === null &&
        (project.kind !== 'CODE' ||
          !project.repository ||
          (!folder.busy && Boolean(destination)))
      }
      setupProgress={progress}
      onCancelSetup={(id) => {
        setError('');
        void orgProjectsStore
          .getState()
          .cancelSetup(id)
          .catch((cause: unknown): void => {
            reportClientAppError(cause, { surface: 'inline' });
            setError('Couldn’t cancel setup. Try again.');
          });
      }}
      destination={destinationLine}
      {...(management === undefined ? {} : { management })}
      onAdd={(project, state): void => {
        void addProject(
          project,
          orgProjectAddDestination(project, state, destination),
        );
      }}
    />
  );
}
