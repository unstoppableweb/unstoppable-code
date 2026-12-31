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

type OrganizationContext = Extract<WorkspaceContext, { kind: 'organization' }>;

const SETUP_FAILED = "Couldn't set up the project.";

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
  session: OrgCatalogSession;
  onClose: () => void;
  onAddActivityChange: (delta: 1 | -1) => void;
  initialAddProjectId?: string;
  claimInitialAdd?: () => boolean;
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
  const linksResolved = useLinkedPersonalWorkspacesStore(
    (store): boolean => store.resolvedOrganizationId === context.organizationId,
  );
  const progress = useOrgProjectsStore(
    (store): OrgProjectsStoreState['setupProgress'] => store.setupProgress,
  );
  const [error, setError] = useState('');
  const [pending, setPending] = useState<string | null>(null);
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
  const [linkedAfterListing, setLinkedAfterListing] = useState<
    readonly string[]
  >([]);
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
  const { stale, unauthorized, githubRefreshFailed, githubNotConnected } =
    deriveOrgCatalogReadState(snapshot, loadError);
  const connection: OrgProjectCatalogGithubConnection = !session.settled
    ? 'checking'
    : githubNotConnected
      ? 'not-connected'
      : 'unavailable';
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
    else if (outcome.kind === 'linked')
      setLinkedAfterListing((previous): readonly string[] => [
        ...previous,
        project.id,
      ]);
    else if (outcome.kind === 'setup-failed')
      setError(setupFailureText(outcome.cause));
    else if (outcome.kind === 'setup-requested') onClose();
  };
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
