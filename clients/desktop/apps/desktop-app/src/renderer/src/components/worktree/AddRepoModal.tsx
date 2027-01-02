import {
  useCallback,
  useEffect,
  useLayoutEffect,
  type DragEvent,
  useMemo,
  useRef,
  useState,
  type JSX,
} from 'react';
import { useShallow } from 'zustand/shallow';
import type {
  AdhocMultiRepoJoinOption,
  GitHubRepoSummary,
  LocalRepoSelection,
  OrgMemberFolderInspection,
  OrgRepositoryOwnerLookup,
  OrgRepositoryOwnerRequest,
  RepoSelection,
  SidebarItem,
  WorkspaceContext,
  WorkspaceContextOrganization,
} from '@canopy/desktop-shared/types';
import {
  IPC_CHANNELS,
  MAX_CHECKED_REPOSITORIES,
  WORKSPACE_ROOT_REPO_ID,
} from '@canopy/desktop-shared/types';
import {
  reportClientAppError,
  resolveClientAppError,
} from '@canopy/desktop-instrumentation/client';
import { POSTHOG_REPLAY_BLOCK_CLASS } from '@canopy/desktop-instrumentation/posthog-replay-privacy';
import { toAppError, type AppError } from '@canopy/protocol/app-errors';
import {
  AddProjectDialog,
  RepositoryImageContext,
  Inline,
  ProjectNameInput,
  clearProjectAppearance,
  saveProjectAppearance,
  type ProjectAppearance,
  ProjectFolderField,
  inspectProjectFolderDrag,
  type ProjectFolderDrag,
  type FolderDropRejection,
  ProjectRepositoryInput,
  ProjectRepositoryRows,
  ProjectRepositoryPicker,
  projectRepositoryKey,
  type ProjectRepository,
  RepositoryCloneError,
  Stack,
  Surface,
} from '@canopy/ui-shared/components';
import { DesktopErrorBanner } from '@/components/shared/DesktopErrorBanner';
import { DesktopReportThisAction } from '@/components/shared/DesktopReportThisAction';
import { resolveIpcOperationFailure } from '@/lib/ipc-operation-failure';
import { rendererAppErrorDisplayPolicy } from '@/lib/renderer-app-error';
import { brandText } from '@/lib/brand';
import { inlineFailure, type InlineFailure } from '@/lib/inline-app-error';
import {
  trackAddProjectDialogCancel,
  trackAddProjectDialogOpen,
  trackAddProjectMethodClick,
} from '../../lib/addProjectTelemetry';
import { trackProductEvent } from '@canopy/ui-app/product-events';
import {
  normalizeRepositoryCloneUrl,
  repositoryCloneErrorMessage,
  REPOSITORY_CLONE_FAILURE_MESSAGE,
} from '@canopy/protocol/remote-control/shell';
import { workspaceOwnerMatchesContext } from '@canopy/execution-engine/lib/workspace-owner';
import { PROJECT_COLORS } from '@canopy/protocol/project-colors';
import {
  canCombineProject,
  checkoutKey,
  inspectProjectFolder,
  projectRepository,
  readProjectOrigin,
  resolveProjectFolder,
  type ProjectSourceFolder,
} from './projectRepositories';
import { useCloneJobsStore } from '@/stores/cloneJobsStore';
import { useProjectsStore } from '@/stores/projectsStore';
import { useChatStore } from '@/stores/chatStore';
import { useStandaloneChatStore } from '@/stores/standaloneChatStore';
import {
  useNavigationStore,
  type WorkspaceCreationIntent,
} from '@/stores/navigationStore';
import { useHomeComposerStore } from '@/stores/homeComposerStore';
import { useGitHubStore } from '@/stores/githubStore';
import {
  navigateAfterRepositoryWorkspaceCreated,
  openCreatedMultiRepoWorkspaceSettings,
} from '@/lib/postWorkspaceCreateNavigation';
import { offerCursorRulesReview } from '@/lib/cursorRulesOffer';
import { formatUnresolvedCapabilitiesNotice } from '@/lib/unresolvedCapabilities';
import { waitForCloneHandoff } from '@/lib/cloneHandoff';
import { useGitHubPermissions } from '@/hooks/useGitHubPermissions';
import {
  GITHUB_CONNECTION_CHANGED_EVENT,
  subscribeToConnectionChange,
} from '@/lib/integrationConnectionEvents';
import { useNavigationMode } from '@/stores/navigationModeStore';
import { useSidebarScopingContext } from '@/components/sidebar/useSidebarScopingContext';
import { useBlueprintCatalog } from '@/hooks/useBlueprintCatalog';
import { BlueprintPicker } from './BlueprintPicker';
import { GitHubRepoPicker } from '../shared';
import { DesktopRepositoryImage } from '../shared/GitHubRepoPicker';
import {} from '@canopy/ui-shared/icons/AppIcons';
import { FolderIcon } from '@canopy/ui-shared/icons';
import { WorkspaceMultiSelectPicker } from './WorkspaceMultiSelectPicker';
import { AddOrgProjectCatalog } from './AddOrgProjectCatalog';
import { AddCloudProjectSetup } from './AddCloudProjectSetup';
import { useCanopyProjectIdentityAvailable } from '@/hooks/useCanopyCloudConnected';
import { useOrgProjectCreationEligibility } from './useOrgProjectCreationEligibility';
import { useOrgCatalogSession } from './orgCatalogSession';
import {
  OrgRepositoryOwnerNotice,
  orgRepositoryOwnerSwitchFailure,
} from '@canopy/ui-app';
import {
  OrgProjectChooser,
  useOrgProjectCatalogWithheld,
} from '@canopy/ui-app/org-project-catalog';
import {
  OrgCloneRefusalNotice,
  OrgFolderOutcome,
  OrgProjectCreateErrorNotice,
  OrgProjectOwnershipNotice,
  type AddOrgProjectCreateError,
} from './AddOrgProjectNotices';
import {
  orgCreateFolderRefusalText,
  orgFolderNeedsConfirmation,
  resolveOrgCreateFolderKind,
  resolveOrgFolderProjectKind,
  type OrgCreateFolderCheck,
  type OrgCreateProjectKind,
} from '@/lib/orgCreateProject';
import { MEMBER_ORG_PROJECT_LIMIT } from '@canopy/protocol/org-projects';
import {
  backgroundProjectClone,
  forgetProjectClone,
  dismissProjectClone,
  resumeProjectClone,
  updateProjectClone,
  useProjectCloneDrafts,
} from '@/stores/projectCloneDrafts';
import {
  useAutomationInstallContinuationStore,
  recordAutomationCreatedProject,
} from '@/stores/automationInstallContinuationStore';
import { useWorkspaceContextStore } from '@/stores/workspaceContextStore';
import { serializeWorkspaceContext } from '@canopy/protocol/workspace-context';
import { useCurrentUiStateReporter } from '@/hooks/useCurrentUiStateReporter';
import {
  Button,
  FormField,
  Notice,
  NoticeButton,
  PrivateMemoryInlineToggle,
  SegmentedControl,
  TextInput,
} from '@canopy/ui-shared';
import {
  orgOutsideRepositoriesText,
  orgRepositoryCheckFailedText,
} from '@canopy/desktop-shared/lib/org-multi-repo-copy';
import { saveWorkspacePrivateMemory } from '@/lib/privateMemory';
import { useOrgProjectsStore, useOrgProjectsStoreApi } from '@canopy/app-state';
import { openOrgProject } from '@/lib/openOrgProjectDeepLink';
import {
  resolveOrgFolderConflict,
  type OrgFolderConflict,
} from '@/lib/orgProjectFolderConflict';
import {
  OrgFolderConflictNotice,
  type OrgFolderConflictShown,
} from './OrgFolderConflictNotice';
import { useCanopyOrgProjectsEnabled } from '@/hooks/useCanopyOrgProjectsEnabled';

function usePersonalProjectsEnabled(enabled: boolean): boolean {
  const [sharing, setSharing] = useState(false);
  useEffect(() => {
    if (!enabled) {
      setSharing(false);
      return;
    }
    let generation = 0;
    const refresh = (): void => {
      const current = ++generation;
      void window.api
        .loadPreferences()
        .then((preferences): void => {
          if (current !== generation) return;
          setSharing(
            !preferences.__error &&
              !preferences.__preferencesUnconfirmed &&
              preferences.personalWorkspaceCatalogSync === 'private',
          );
        })
        .catch((cause: unknown): void => {
          if (current !== generation) return;
          setSharing(false);
          reportClientAppError(cause, { surface: 'inline' });
        });
    };
    refresh();
    const unsubscribe = window.api.onPreferencesChanged(refresh);
    const unsubscribeSynced = window.api.onPreferencesSynced(refresh);
    return (): void => {
      generation++;
      unsubscribe();
      unsubscribeSynced();
    };
  }, [enabled]);
  return enabled && sharing;
}

type AddWorkspaceMode = 'catalog' | 'existing' | 'remote' | 'create';

const addedProjectsTracked = new Set<string>();
type GitSetup = 'none' | 'initialize' | 'configure';
type RemoteSource = 'github' | 'url';
type RepoFetchState = 'idle' | 'loading' | 'loaded' | 'error';
const REPO_LIST_MAX_AGE_MS = 60_000;
type OrgCreateSource = 'existing' | 'remote' | 'create';

type OrgFolderOrigin =
  | { readonly source: 'existing' }
  | {
      readonly source: 'remote';
      readonly remoteUrl: string;
      readonly destinationDir: string;
    };

function remoteWorkspaceFailureMessage(error: unknown): string {
  const message: unknown = error instanceof Error ? error.message : error;
  if (typeof message !== 'string') return repositoryCloneErrorMessage(message);
  const prefix = [
    `Error invoking remote method '${IPC_CHANNELS.workspaceAddFromRemote}': Error: `,
    `Error invoking remote method '${IPC_CHANNELS.workspaceAddFromRemote}': W5CommitRefusedError: `,
  ].find((candidate) => message.startsWith(candidate));
  return repositoryCloneErrorMessage(
    prefix ? message.slice(prefix.length) : message,
  );
}

function failureMessage(failure: InlineFailure): string {
  return typeof failure.error === 'string'
    ? failure.error
    : failure.error.copy.title;
}

function isBackgroundServiceRefusal(failure: InlineFailure): boolean {
  return (
    typeof failure.error !== 'string' &&
    failure.error.code === 'external.background_service_unavailable'
  );
}

function orgFailure(
  kind: 'failed' | 'setup-failed',
  failure: InlineFailure,
): AddOrgProjectCreateError {
  const { error } = failure;
  if (
    typeof error !== 'string' &&
    error.code === 'external.background_service_unavailable'
  ) {
    const { title, description } = error.copy;
    return description === undefined
      ? { kind, message: title, recovery: 'restart_app' }
      : { kind, title, message: description, recovery: 'restart_app' };
  }
  return { kind, message: failureMessage(failure) };
}

function remoteAddFailure(appError: AppError): InlineFailure {
  const message = appError.detail.message;
  if (
    appError.kind === 'defect' &&
    appError.recordedBy === undefined &&
    repositoryCloneErrorMessage(message) === message
  )
    return { error: message };
  return inlineFailure(appError, "Couldn't clone the repository.");
}

function folderNameFromPath(path: string): string {
  const parts = path
    .split(path.startsWith('/') ? '/' : /[\\/]+/)
    .filter((part): boolean => part !== '');
  return parts[parts.length - 1] ?? path;
}

function sharedTemplateSelectionId(externalId: string): string {
  return `shared:${externalId}`;
}

interface OrgCreateRequest {
  readonly repoPaths?: readonly string[];
  readonly source: OrgCreateSource;
  readonly kind: OrgCreateProjectKind;
  readonly name: string;
  readonly privateMemory?: boolean;
  readonly folderPath: string | null;
  readonly linked: boolean;
  readonly blueprint: {
    readonly externalId: string;
    readonly contentHash: string;
  } | null;
  readonly organizationProjectId: string | null;
  readonly localWorkspaceId: string | null;
}

type OrgRepositoryOwner = Extract<
  OrgRepositoryOwnerLookup,
  { kind: 'organization' }
>;

interface OrgOwnerNudge {
  readonly owner: OrgRepositoryOwner;
  readonly pending:
    | { readonly kind: 'existing'; readonly folder: RepoSelection }
    | {
        readonly kind: 'remote';
        readonly remoteUrl: string;
        readonly destinationDir: string;
      };
}

type AddWorkspaceHandoff =
  | { readonly kind: 'existing'; readonly folder: RepoSelection }
  | {
      readonly kind: 'remote';
      readonly projectId: string;
      readonly destinationDir: string;
    };

function addWorkspaceDraftIdentity(
  accountEpoch: number,
  context: WorkspaceContext | undefined,
): string {
  return `${accountEpoch}:${context === undefined ? 'personal' : serializeWorkspaceContext(context)}`;
}

let pendingHandoff: {
  readonly identity: string;
  readonly handoff: AddWorkspaceHandoff;
} | null = null;

function hasAddWorkspaceHandoff(identity: string): boolean {
  return pendingHandoff?.identity === identity;
}

function takeAddWorkspaceHandoff(identity: string): AddWorkspaceHandoff | null {
  if (pendingHandoff?.identity !== identity) return null;
  const { handoff } = pendingHandoff;
  pendingHandoff = null;
  return handoff;
}

function dropAddWorkspaceHandoff(identity?: string): void {
  if (identity === undefined || pendingHandoff?.identity === identity)
    pendingHandoff = null;
}

interface OrgFolderConflictState {
  readonly conflict: OrgFolderConflict;
  readonly resolution: OrgFolderConflictShown;
  readonly switchFailed: boolean;
}

interface CompleteWorkspaceOptions {
  readonly cowork: boolean;
  readonly openSettings?: boolean;
  readonly worktreeId?: string;
}

interface PendingPrivateProject {
  readonly workspaceId: string;
  readonly options: CompleteWorkspaceOptions;
  readonly onOpened?: () => void;
}

function ChosenFolderPath({
  path,
  testId,
  onChange,
  changeDisabled = false,
  label,
  changeTestId = 'add-workspace-choose-folder',
  changeLabel = 'Change folder',
}: {
  readonly path: string;
  readonly testId: string;
  readonly onChange?: () => void;
  readonly changeDisabled?: boolean;
  readonly label?: string;
  readonly changeTestId?: string;
  readonly changeLabel?: string;
}): JSX.Element {
  return (
    <div
      className="flex min-w-0 items-center gap-1.5 text-xs fg-secondary"
      data-testid={testId}
    >
      {label !== undefined && <span className="shrink-0">{label}</span>}
      {path ? (
        <span
          className={`min-w-0 truncate font-mono ${POSTHOG_REPLAY_BLOCK_CLASS}`}
          title={path}
          dir="rtl"
        >
          <bdi dir="ltr">{path}</bdi>
        </span>
      ) : (
        <span className="min-w-0 truncate">No folder chosen</span>
      )}
      {onChange !== undefined && (
        <Button
          variant="ghost"
          size="sm"
          aria-label={changeLabel}
          data-testid={changeTestId}
          onClick={onChange}
          disabled={changeDisabled}
        >
          Change
        </Button>
      )}
    </div>
  );
}

interface AddRepoModalProps {
  sidebarAnchor?: HTMLButtonElement | null;
  isOpen: boolean;
  onClose: () => void;
  onWorkspaceCreated?: (
    workspaceId: string,
    opts?: { openSettings?: boolean },
  ) => void;
  initialRepoUrl?: string | null;
  initialProjectType?: WorkspaceCreationIntent | null;
}

function ensureWorkspaceAvailableInProjects(
  projects: SidebarItem[],
  workspace: SidebarItem,
): SidebarItem[] {
  let foundWorkspace = false;
  const nextProjects = projects.map((project) => {
    if (project.id !== workspace.id) {
      return project;
    }
    foundWorkspace = true;
    return {
      ...project,
      order: project.order,
      collapsed: false,
    };
  });

  if (foundWorkspace) {
    return nextProjects;
  }

  return [
    ...nextProjects,
    {
      ...workspace,
      order: nextProjects.length,
      collapsed: false,
    },
  ];
}

function orgCreateFailure(
  code: 'unavailable' | 'create-failed' | 'limit-reached' | 'setup-failed',
  name: string,
  organizationName: string,
  linked: boolean,
): AddOrgProjectCreateError {
  switch (code) {
    case 'setup-failed':
      return {
        kind: 'setup-failed',
        message: linked
          ? `Couldn't set up ${name} on this computer. Try again.`
          : `${name} was created in ${organizationName}, but couldn't be set up on this computer. Try again.`,
      };
    case 'limit-reached':
      return {
        kind: 'limit-reached',
        message: `You've reached the limit of ${MEMBER_ORG_PROJECT_LIMIT} private projects in ${organizationName}. Delete one to make another.`,
      };
    case 'unavailable':
      return {
        kind: 'failed',
        message: `You can't create projects in ${organizationName} right now.`,
      };
    case 'create-failed':
      return {
        kind: 'failed',
        message: `Couldn't create ${name} in ${organizationName}. Try again.`,
      };
  }
}

function orgFolderRequest(
  folder: RepoSelection,
  kind: OrgCreateProjectKind,
  linkedProjectName: string | null,
  privateMemory: boolean,
  source: Exclude<OrgCreateSource, 'create'>,
): OrgCreateRequest {
  return {
    source,
    kind,
    name: linkedProjectName ?? folder.name,
    folderPath: folder.path,
    linked: linkedProjectName !== null,
    ...(linkedProjectName === null && privateMemory
      ? { privateMemory: true }
      : {}),
    blueprint: null,
    organizationProjectId: null,
    localWorkspaceId: null,
  };
}

export function AddRepoModal(props: AddRepoModalProps): JSX.Element | null {
  useEffect((): void => {
    if (!props.isOpen) dropAddWorkspaceHandoff();
    else {
      trackAddProjectDialogOpen();
      if (
        props.initialProjectType === 'single-repo' ||
        props.initialProjectType === 'combine' ||
        props.initialProjectType === 'multi-repo'
      )
        trackAddProjectMethodClick('create');
    }
  }, [props.isOpen, props.initialProjectType]);
  const currentId = useProjectCloneDrafts((state) => state.currentId);
  const pendingIds = useProjectCloneDrafts(
    useShallow((state) => state.rows.map((row) => row.id)),
  );
  useEffect(
    () =>
      useWorkspaceContextStore.subscribe((next, prev) => {
        if (
          next.accountEpoch !== prev.accountEpoch ||
          next.state.revision !== prev.state.revision ||
          serializeWorkspaceContext(next.state.context) !==
            serializeWorkspaceContext(prev.state.context)
        ) {
          useProjectCloneDrafts.setState({ rows: [] });
        }
      }),
    [],
  );
  const ids = props.isOpen ? [...pendingIds, currentId] : pendingIds;
  return (
    <>
      {ids.map((id) => (
        <AddRepoModalContext
          {...props}
          key={id}
          draftId={id}
          isOpen={id === currentId}
        />
      ))}
    </>
  );
}

const NO_REPOSITORIES: readonly ProjectRepository[] = [];

interface ProjectDraftProps extends AddRepoModalProps {
  draftId: string;
}

function AddRepoModalContext(props: ProjectDraftProps): JSX.Element {
  const dialogAlive = useRef(true);
  useEffect((): (() => void) => {
    dialogAlive.current = true;
    return (): void => {
      dialogAlive.current = false;
    };
  }, []);
  const context = useSidebarScopingContext();
  const accountEpoch = useWorkspaceContextStore(
    (store): number => store.accountEpoch,
  );
  const identity = addWorkspaceDraftIdentity(accountEpoch, context);
  const [draftIdentity, setDraftIdentity] = useState({
    identity,
    changed: false,
    handedOff: false,
  });
  if (draftIdentity.identity !== identity) {
    const handedOff = hasAddWorkspaceHandoff(identity);
    setDraftIdentity({ identity, changed: !handedOff, handedOff });
  }
  const contextChanged = draftIdentity.changed;
  return (
    <AddRepoModalDraft
      {...props}
      key={identity}
      dialogAlive={dialogAlive}
      context={context}
      identity={identity}
      contextChanged={contextChanged}
      coworkOnly={props.initialProjectType === 'cowork'}
      initialProjectType={
        contextChanged || draftIdentity.handedOff
          ? null
          : props.initialProjectType
      }
      initialRepoUrl={
        contextChanged || draftIdentity.handedOff ? null : props.initialRepoUrl
      }
    />
  );
}

function AddRepoModalDraft({
  draftId,
  isOpen,
  onClose,
  onWorkspaceCreated,
  initialRepoUrl,
  initialProjectType,
  coworkOnly,
  sidebarAnchor,
  context,
  identity,
  contextChanged = false,
  dialogAlive,
}: ProjectDraftProps & {
  coworkOnly: boolean;
  context: WorkspaceContext | undefined;
  identity?: string;
  contextChanged?: boolean;
  dialogAlive?: { readonly current: boolean };
}): JSX.Element | null {
  const alive = useRef(false);
  const submitting = useRef(false);
  const [browsingExisting, setBrowsingExisting] = useState(false);
  const preAddPending = useRef(false);
  const catalogAddsInFlight = useRef(0);
  const projectCreated = useRef(false);
  useEffect((): (() => void) => {
    alive.current = true;
    return (): void => {
      alive.current = false;
    };
  }, []);
  type Submission = {
    accountEpoch: number;
    contextKey: string;
    revision: number;
  };
  const captureSubmission = (): Submission => {
    const current = useWorkspaceContextStore.getState();
    return {
      accountEpoch: current.accountEpoch,
      contextKey: serializeWorkspaceContext(current.state.context),
      revision: current.state.revision,
    };
  };
  const matchesSubmission = (submission: Submission): boolean => {
    const current = captureSubmission();
    return (
      current.accountEpoch === submission.accountEpoch &&
      current.contextKey === submission.contextKey &&
      current.revision === submission.revision
    );
  };
  const isCurrent = (submission: Submission): boolean =>
    alive.current && matchesSubmission(submission);
  const beginSubmission = (): Submission | null => {
    if (submitting.current || browsingExisting || !alive.current) return null;
    submitting.current = true;
    setIsSubmitting(true);
    setError('');
    return captureSubmission();
  };
  const endSubmission = (): void => {
    preAddPending.current = false;
    if (!alive.current) return;
    submitting.current = false;
    setIsSubmitting(false);
  };
  const orgProjectsStore = useOrgProjectsStoreApi();
  const [orgConflict, setOrgConflict] = useState<OrgFolderConflictState | null>(
    null,
  );
  const conflictOrganization = useWorkspaceContextStore((store) =>
    store.state.organizations.find(
      (item) => item.id === orgConflict?.conflict.owner.organizationId,
    ),
  );
  const conflictCatalogKey = `org:${orgConflict?.conflict.owner.organizationId}`;
  const conflictCatalog = useOrgProjectsStore(
    (store) => store.snapshots[conflictCatalogKey],
  );
  const conflictCatalogError = useOrgProjectsStore(
    (store) => store.errors[conflictCatalogKey],
  );
  const conflictFeatureEnabled = useCanopyOrgProjectsEnabled();
  const conflictResolution = useMemo((): OrgFolderConflictShown => {
    const saved = orgConflict?.resolution ?? null;
    if (saved === null) return null;
    if (!conflictFeatureEnabled)
      return {
        status: 'denied',
        reason: 'feature-disabled',
        organizationName: null,
      };
    if (conflictOrganization === undefined)
      return { status: 'denied', reason: 'not-member', organizationName: null };
    if (saved.status === 'denied') {
      if (saved.reason !== 'unavailable') return { status: 'unknown' };
      return { ...saved, organizationName: conflictOrganization.name };
    }
    if (saved.status === 'unknown') return saved;
    if (conflictCatalog === undefined || conflictCatalogError !== undefined)
      return { status: 'unknown' };
    const project = conflictCatalog.projects.find(
      (item) =>
        item.id === saved.projectId &&
        item.organizationId === saved.organizationId,
    );
    if (
      project === undefined ||
      project.state !== 'ACTIVE' ||
      !project.capabilities.use
    )
      return {
        status: 'denied',
        reason: 'unavailable',
        organizationName: conflictOrganization.name,
      };
    return {
      ...saved,
      organizationName: conflictOrganization.name,
      projectName: project.name,
    };
  }, [
    orgConflict,
    conflictFeatureEnabled,
    conflictOrganization,
    conflictCatalog,
    conflictCatalogError,
  ]);
  useEffect((): void => {
    if (
      orgConflict !== null &&
      conflictResolution !== null &&
      orgConflict.resolution?.status !== conflictResolution.status
    )
      setOrgConflict({ ...orgConflict, resolution: conflictResolution });
  }, [orgConflict, conflictResolution]);
  const conflictRequest = useRef(0);
  const dismissed = useRef(false);
  const [orgRequiresActivitySharing, setOrgRequiresActivitySharing] =
    useState(false);
  const [orgFolder, setOrgFolder] = useState<RepoSelection | null>(null);
  const [orgFolderOrigin, setOrgFolderOrigin] = useState<OrgFolderOrigin>({
    source: 'existing',
  });
  const [orgFolderCheck, setOrgFolderCheck] =
    useState<OrgCreateFolderCheck | null>(null);
  const [orgCloneRecheck, setOrgCloneRecheck] = useState<Extract<
    OrgMemberFolderInspection,
    { kind: 'refused' }
  > | null>(null);
  const [orgError, setOrgError] = useState<{
    readonly source: OrgCreateSource;
    readonly error: AddOrgProjectCreateError;
  } | null>(null);
  const [orgResume, setOrgResume] = useState<OrgCreateRequest | null>(null);
  const [orgOwnerNudge, setOrgOwnerNudge] = useState<OrgOwnerNudge | null>(
    null,
  );
  const [catalogHandoff, setCatalogHandoff] = useState<{
    readonly projectId: string;
    readonly destinationDir: string;
  } | null>(null);
  const catalogHandoffClaimed = useRef(false);
  const existingHandoff = useRef<RepoSelection | null>(null);
  const handoffTaken = useRef(false);
  const continueExistingHandoff = useRef<
    ((organizationId: string, folder: RepoSelection) => Promise<void>) | null
  >(null);
  const organizationId =
    context?.kind === 'organization' ? context.organizationId : null;
  useEffect((): (() => void) | undefined => {
    if (organizationId === null || !isOpen) return undefined;
    let active = true;
    setOrgRequiresActivitySharing(false);
    void window.api
      .loadCanopyCloudAccount()
      .then((account): void => {
        if (!active) return;
        const settings = account?.enforcedSettings?.find(
          (item): boolean => item.organizationId === organizationId,
        );
        const requiresTranscripts = settings?.policies.some(
          (policy): boolean =>
            policy.kind === 'telemetry-sync' &&
            policy.scopes.transcripts === true &&
            policy.prohibitedScopes?.transcripts !== true,
        );
        setOrgRequiresActivitySharing(requiresTranscripts === true);
      })
      .catch((error: unknown): void => {
        reportClientAppError(error);
        if (active) setOrgRequiresActivitySharing(false);
      });
    return (): void => {
      active = false;
    };
  }, [organizationId, isOpen]);
  const inOrganization = context?.kind === 'organization';
  const {
    pending: eligibilityPending,
    orgCreateAvailable,
    orgCodeAvailable,
  } = useOrgProjectCreationEligibility(isOpen ? organizationId : null);
  const existingAvailable = !inOrganization || orgCreateAvailable;
  const navigationMode = useNavigationMode();
  const [selectedMode, setMode] = useState<AddWorkspaceMode>(
    initialRepoUrl?.trim()
      ? 'remote'
      : sidebarAnchor && inOrganization
        ? 'catalog'
        : 'create',
  );
  const organization = useWorkspaceContextStore(
    (store): WorkspaceContextOrganization | undefined =>
      store.state.organizations.find(
        (item): boolean =>
          context?.kind === 'organization' &&
          item.id === context.organizationId,
      ),
  );
  const orgCatalogSession = useOrgCatalogSession(
    context?.kind === 'organization' && isOpen ? context : null,
  );
  const catalogWithheld = useOrgProjectCatalogWithheld({
    sessionKey: inOrganization && isOpen ? (identity ?? null) : null,
    knownEmpty: orgCatalogSession.knownEmpty,
    role: organization?.role,
    otherOptionsAvailable: orgCreateAvailable,
  });
  const projectIdentityAvailable = useCanopyProjectIdentityAvailable();
  const cloudSetupAvailable = usePersonalProjectsEnabled(
    isOpen && !inOrganization && projectIdentityAvailable === true,
  );
  const orgModeAvailable = (candidate: AddWorkspaceMode): boolean =>
    candidate === 'catalog'
      ? !catalogWithheld
      : candidate === 'remote'
        ? orgCodeAvailable
        : orgCreateAvailable;
  if (inOrganization && catalogWithheld && selectedMode === 'catalog')
    setMode('create');
  const mode: AddWorkspaceMode = inOrganization
    ? orgModeAvailable(selectedMode)
      ? selectedMode
      : catalogWithheld
        ? 'create'
        : 'catalog'
    : selectedMode === 'catalog'
      ? 'create'
      : selectedMode;
  useEffect((): void => {
    if (mode === 'existing') return;
    conflictRequest.current += 1;
    setOrgConflict(null);
  }, [mode]);
  const temporary =
    mode === 'create' && !inOrganization && initialProjectType === 'combine';
  const canUseRepositories = !inOrganization || orgCodeAvailable;
  const emptyGitRepo =
    canUseRepositories && initialProjectType === 'single-repo';
  const emptyMultiRepo =
    canUseRepositories && initialProjectType === 'multi-repo';
  const naming = mode === 'create' && !temporary;
  const projectForm = naming && !emptyGitRepo && !emptyMultiRepo;
  const [selectedBlueprintId, setSelectedBlueprintId] = useState<string | null>(
    null,
  );
  const [folders, setFolders] = useState<readonly ProjectSourceFolder[]>([]);
  const folder = folders[0];
  const plainFolder = folder?.git === false;
  const localKeys = new Set(
    folders.flatMap((item) => (item.repositoryKey ? [item.repositoryKey] : [])),
  );
  const [repositoryDraft, setRepositories] = useState<
    readonly ProjectRepository[]
  >([]);
  const [urlDraft, setRemoteUrl] = useState('');
  const [initializeGit, setInitializeGit] = useState(false);
  const showAttachments = projectForm && !selectedBlueprintId;
  const showGitTabs = showAttachments && canUseRepositories && !coworkOnly;
  const creatingGit = showGitTabs && !folder && initializeGit;
  const canAddMoreFolders = canUseRepositories && !coworkOnly && !plainFolder;
  const repositories = creatingGit ? NO_REPOSITORIES : repositoryDraft;
  const remoteUrl = creatingGit ? '' : urlDraft;
  const hasSources = Boolean(folder || repositories.length);
  const gitSetup: GitSetup = emptyMultiRepo
    ? 'configure'
    : emptyGitRepo || creatingGit
      ? 'initialize'
      : 'none';
  const orgFolderInspection =
    orgFolderCheck?.status === 'checked' ? orgFolderCheck.inspection : null;
  const orgLinkedProject =
    orgFolderInspection?.kind === 'code' && orgFolderInspection.target !== 'new'
      ? orgFolderInspection.target
      : null;
  const orgFolderKind =
    orgFolder === null
      ? null
      : resolveOrgFolderProjectKind({
          codeEligible: orgCodeAvailable,
          folderCheck: orgFolderCheck,
        });
  const orgRetrying =
    inOrganization &&
    orgResume !== null &&
    (projectForm || orgResume.source === mode);
  const orgErrorShown =
    inOrganization &&
    orgError !== null &&
    (projectForm || orgError.source === mode)
      ? orgError.error
      : null;
  const organizationName = organization?.name ?? 'your organization';
  const orgFolderAddOffered =
    inOrganization &&
    orgFolder !== null &&
    (orgFolderKind !== null || orgRetrying);
  useCurrentUiStateReporter(
    'addWorkspace.modal',
    isOpen
      ? {
          mode: inOrganization
            ? naming
              ? 'organization-create'
              : mode === 'existing'
                ? 'organization-existing'
                : 'organization'
            : 'personal',
          contextChanged,
          ...(orgOwnerNudge === null
            ? {}
            : {
                orgOwnerNudge: {
                  organizationId: orgOwnerNudge.owner.organizationId,
                },
              }),
          ...(!inOrganization && orgConflict !== null
            ? {
                folderConflict:
                  conflictResolution?.status === 'ready' ||
                  conflictResolution?.status === 'unfinished'
                    ? {
                        status: conflictResolution.status,
                        organizationId: conflictResolution.organizationId,
                        projectId: conflictResolution.projectId,
                      }
                    : {
                        status: conflictResolution?.status ?? 'resolving',
                      },
              }
            : {}),
          ...(inOrganization && naming
            ? { projectKind: gitSetup === 'none' ? 'cowork' : 'code' }
            : {}),
          ...(inOrganization && mode === 'existing'
            ? {
                ...(orgFolderKind === null
                  ? {}
                  : {
                      projectKind:
                        orgFolderKind === 'multi-repo' ? 'code' : orgFolderKind,
                    }),
                folderKind: resolveOrgCreateFolderKind({
                  codeEligible: orgCodeAvailable,
                  folderPath: orgFolder?.path ?? null,
                  folderCheck: orgFolderCheck,
                }),
              }
            : {}),
          ...(context?.kind === 'organization'
            ? {
                organizationId: context.organizationId,
                name: organization?.name ?? '',
              }
            : {}),
        }
      : null,
  );
  const browseForRepo = useProjectsStore((state) => state.browseForRepo);
  const addLocalRepo = useProjectsStore((state) => state.addLocalRepo);
  const addRemoteRepo = useProjectsStore((state) => state.addRemoteRepo);
  const initLocalRepo = useProjectsStore((state) => state.initLocalRepo);
  const createOrgMemberMultiRepoProject = useProjectsStore(
    (state) => state.createOrgMemberMultiRepoProject,
  );
  const createOrgMemberCodeProject = useProjectsStore(
    (state) => state.createOrgMemberCodeProject,
  );
  const createWorkspace = useProjectsStore((state) => state.createWorkspace);
  const attachRepo = useProjectsStore((state) => state.addRepoToWorkspace);
  const loadProjects = useProjectsStore((state) => state.loadProjects);
  const projects = useProjectsStore((state) => state.projects);
  const registerCreatedWorkspaceWorktree = useProjectsStore(
    (state) => state.registerCreatedWorkspaceWorktree,
  );
  const createChatProject = useStandaloneChatStore(
    (state) => state.createChatProject,
  );
  const createChatProjectFromBlueprint = useStandaloneChatStore(
    (state) => state.createChatProjectFromBlueprint,
  );
  const createChatProjectFromSharedTemplate = useStandaloneChatStore(
    (state) => state.createChatProjectFromSharedTemplate,
  );
  const createOrgCoworkProject = useStandaloneChatStore(
    (state) => state.createOrgCoworkProject,
  );
  const activateCreatedCoworkWorkspace = useStandaloneChatStore(
    (state) => state.activateCreatedCoworkWorkspace,
  );
  const navigate = useNavigationStore((state) => state.navigate);
  const addToast = useGitHubStore((state) => state.addToast);

  const [folderDrag, setFolderDrag] = useState<ProjectFolderDrag>();
  const [folderRejection, setFolderRejection] = useState<FolderDropRejection>();
  const [browsingCloneDir, setBrowsingCloneDir] = useState(false);
  const [reuseChoice, setReuseChoice] = useState<'new' | 'existing' | null>(
    null,
  );
  const blueprintPickerVisible =
    navigationMode === 'work' && naming && gitSetup === 'none';
  const blueprintCatalog = useBlueprintCatalog(blueprintPickerVisible);
  const selectedBlueprint =
    selectedBlueprintId === null
      ? null
      : (blueprintCatalog.blueprints.find(
          (blueprint) => blueprint.externalId === selectedBlueprintId,
        ) ?? null);
  const selectedSharedTemplate =
    inOrganization || selectedBlueprintId === null
      ? null
      : (blueprintCatalog.sharedTemplates.find(
          (template) =>
            sharedTemplateSelectionId(template.externalId) ===
            selectedBlueprintId,
        ) ?? null);
  const [remoteSource, setRemoteSource] = useState<RemoteSource>('url');
  const [remoteSourceManuallySelected, setRemoteSourceManuallySelected] =
    useState(false);
  const [permissionsRefreshKey, setPermissionsRefreshKey] = useState(0);
  const [destinationDir, setDestinationDir] = useState('');
  const [customName, setWorkspaceName] = useState<string>();
  const [appearance, setAppearance] = useState<ProjectAppearance>({});
  const { color } = appearance;
  const [picking, setPicking] = useState(false);
  const sourceFocus = useRef<HTMLElement | null>(null);
  const beginSourceCheck = (): void => {
    if (!picking) {
      const active = document.activeElement;
      sourceFocus.current =
        active instanceof HTMLElement && active.closest('fieldset')
          ? active
          : null;
    }
    setBrowsingExisting(true);
  };
  useLayoutEffect(() => {
    if (browsingExisting || picking) return;
    const target = sourceFocus.current;
    sourceFocus.current = null;
    if (target && document.activeElement === document.body) {
      const control = target.isConnected
        ? target
        : document.getElementById('add-workspace-remote-url-input');
      control?.focus({ preventScroll: true });
    }
  }, [browsingExisting, picking]);
  const [failedUrl, setFailedUrl] = useState<string>();
  const [activeUrl, setActiveUrl] = useState<string>();
  const [jobId, setJobId] = useState<string>();
  const { percent, cancellable, cancelling } = useCloneJobsStore(
    useShallow((state) => {
      const job = jobId
        ? state.jobs.find((item) => item.id === jobId)
        : undefined;
      return {
        percent: job?.percent,
        cancellable: job?.cancellable,
        cancelling: job?.status === 'cancelling',
      };
    }),
  );
  const [copies, setCopies] = useState(new Map<string, string>());
  const [newCopies, setNewCopies] = useState(new Set<string>());
  const batch = projectForm && repositories.length + folders.length > 1;
  const workspaceName =
    customName ?? folder?.name ?? repositories[0]?.name ?? '';
  const needsDestination =
    mode === 'remote' || (projectForm && repositories.length > 0);

  const [error, setErrorFailure] = useState<InlineFailure | null>(null);
  const setError = (message: string): void =>
    setErrorFailure(message ? { error: message } : null);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [repos, setRepos] = useState<GitHubRepoSummary[] | null>(null);
  const [repoFetchState, setRepoFetchState] = useState<RepoFetchState>('idle');
  const [reposError, setReposError] = useState('');
  const [repoSearch, setRepoSearch] = useState('');
  const [selectedRepoFullName, setSelectedRepoFullName] = useState<
    string | null
  >(null);
  const [selectedTemporaryWorkspaceIds, setSelectedTemporaryWorkspaceIds] =
    useState<string[]>([]);
  const [temporaryWorkspaceSearch, setTemporaryWorkspaceSearch] = useState('');
  const repoFetchRequestRef = useRef(0);
  const repoRefreshRequestRef = useRef(0);
  const reposLoadedAtRef = useRef(0);
  const coworkCreateSubmissionRef = useRef<{
    name: string;
    id: string;
  } | null>(null);
  const seededInitialRepoUrlRef = useRef(false);
  const [reuseClonePrompt, setReuseClonePrompt] = useState<{
    remoteUrl: string;
    destinationDir: string;
    reusablePath: string;
  } | null>(null);
  const [privateMemoryDraft, setPrivateMemoryDraft] = useState(false);
  const [privateMemoryPending, setPrivateMemoryPending] =
    useState<PendingPrivateProject | null>(null);
  const privateMemorySelected = !inOrganization && privateMemoryDraft;

  const permissions = useGitHubPermissions('any', permissionsRefreshKey);
  const canListRepos = permissions?.canListRepos === true;
  const usesRemoteRepoPicker = mode === 'remote';
  const listsGitHubRepos =
    (showAttachments && canUseRepositories) ||
    (usesRemoteRepoPicker && remoteSource === 'github');

  useEffect(() => {
    if (!isOpen) return;
    setPermissionsRefreshKey((key) => key + 1);
  }, [isOpen]);

  useEffect(() => {
    if (!isOpen) {
      seededInitialRepoUrlRef.current = false;
      return;
    }
    if (seededInitialRepoUrlRef.current) return;
    seededInitialRepoUrlRef.current = true;
    const seedUrl = initialRepoUrl?.trim();
    if (!seedUrl) return;
    setMode('remote');
    setRemoteSource('url');
    setRemoteSourceManuallySelected(true);
    setRemoteUrl(seedUrl);
  }, [isOpen, initialRepoUrl]);

  useEffect(() => {
    setReuseClonePrompt(null);
  }, [remoteUrl, destinationDir, selectedRepoFullName, remoteSource, mode]);
  useEffect((): void => {
    setOrgOwnerNudge(null);
  }, [remoteUrl, destinationDir, selectedRepoFullName, remoteSource, mode]);

  useEffect((): void => {
    coworkCreateSubmissionRef.current = null;
  }, [mode, gitSetup, hasSources, selectedBlueprintId]);

  useEffect((): void => {
    if (handoffTaken.current || identity === undefined) return;
    handoffTaken.current = true;
    const handoff = takeAddWorkspaceHandoff(identity);
    if (handoff === null) return;
    if (handoff.kind === 'remote') {
      setMode('catalog');
      setCatalogHandoff({
        projectId: handoff.projectId,
        destinationDir: handoff.destinationDir,
      });
      return;
    }
    setMode('existing');
    existingHandoff.current = handoff.folder;
  }, [identity]);
  useEffect((): void => {
    const folder = existingHandoff.current;
    if (folder === null || organizationId === null || eligibilityPending)
      return;
    existingHandoff.current = null;
    if (!orgCodeAvailable) {
      setMode('catalog');
      return;
    }
    void continueExistingHandoff.current?.(organizationId, folder);
  }, [organizationId, eligibilityPending, orgCodeAvailable]);

  const loadGitHubRepos = useCallback((): void => {
    const requestId = repoFetchRequestRef.current + 1;
    repoFetchRequestRef.current = requestId;
    setRepoFetchState('loading');
    setReposError('');

    void window.api
      .listUserGitHubRepos()
      .then((result) => {
        if (!alive.current || repoFetchRequestRef.current !== requestId) {
          return;
        }
        reposLoadedAtRef.current = Date.now();
        setRepos(result);
        setRepoFetchState('loaded');
      })
      .catch((cause: unknown) => {
        if (!alive.current || repoFetchRequestRef.current !== requestId) {
          return;
        }
        const appError = toAppError(resolveClientAppError(cause));
        if (appError)
          setReposError(
            failureMessage(
              inlineFailure(
                appError,
                "Couldn't load repositories from GitHub.",
              ),
            ),
          );
        setRepoFetchState('error');
      });
  }, []);

  const refreshGitHubRepos = useCallback((): void => {
    if (
      repoRefreshRequestRef.current === repoFetchRequestRef.current ||
      Date.now() - reposLoadedAtRef.current < REPO_LIST_MAX_AGE_MS
    ) {
      return;
    }
    const requestId = repoFetchRequestRef.current + 1;
    repoFetchRequestRef.current = requestId;
    repoRefreshRequestRef.current = requestId;

    void window.api
      .listUserGitHubRepos()
      .then((result) => {
        if (!alive.current || repoFetchRequestRef.current !== requestId) {
          return;
        }
        repoRefreshRequestRef.current = 0;
        reposLoadedAtRef.current = Date.now();
        setRepos((current) =>
          JSON.stringify(current) === JSON.stringify(result) ? current : result,
        );
      })
      .catch((cause: unknown) => {
        if (!alive.current || repoFetchRequestRef.current !== requestId) {
          reportClientAppError(cause);
          return;
        }
        repoRefreshRequestRef.current = 0;
        const appError = toAppError(resolveClientAppError(cause));
        if (appError?.code !== 'external.sign_in_required') {
          reportClientAppError(cause);
          return;
        }
        setRepos(null);
        setSelectedRepoFullName(null);
        setReposError(
          failureMessage(
            inlineFailure(appError, "Couldn't load repositories from GitHub."),
          ),
        );
        setRepoFetchState('error');
      });
  }, []);

  useEffect(
    () =>
      subscribeToConnectionChange(GITHUB_CONNECTION_CHANGED_EVENT, () => {
        repoFetchRequestRef.current += 1;
        setRepos(null);
        setSelectedRepoFullName(null);
        setReposError('');
        setRepoFetchState('idle');
      }),
    [],
  );

  const handleRemoteSourceSelect = useCallback((source: RemoteSource): void => {
    setRemoteSource(source);
    setRemoteSourceManuallySelected(true);
  }, []);

  useEffect(() => {
    if (!isOpen || !usesRemoteRepoPicker || permissions === null) {
      return;
    }
    if (canListRepos && !remoteSourceManuallySelected && !remoteUrl.trim()) {
      setRemoteSource('github');
    }
  }, [
    canListRepos,
    isOpen,
    permissions,
    remoteSourceManuallySelected,
    remoteUrl,
    usesRemoteRepoPicker,
  ]);

  useEffect(() => {
    if (
      !isOpen ||
      !(picking || listsGitHubRepos) ||
      !canListRepos ||
      repoFetchState !== 'idle'
    ) {
      return;
    }

    loadGitHubRepos();
  }, [
    canListRepos,
    isOpen,
    listsGitHubRepos,
    loadGitHubRepos,
    picking,
    repoFetchState,
  ]);

  useEffect(() => {
    if (!isOpen || picking || (listsGitHubRepos && canListRepos)) {
      return;
    }
    repoFetchRequestRef.current += 1;
    setReposError('');
    setRepoSearch('');
    setSelectedRepoFullName(null);
    if (repoFetchState !== 'loaded') {
      setRepoFetchState('idle');
    }
  }, [canListRepos, isOpen, listsGitHubRepos, repoFetchState, picking]);

  useEffect(() => {
    if (
      !isOpen ||
      permissions === null ||
      canListRepos ||
      remoteSource !== 'github'
    ) {
      return;
    }
    repoFetchRequestRef.current += 1;
    setRemoteSource('url');
    setRepos(null);
    setRepoSearch('');
    setSelectedRepoFullName(null);
    setReposError('');
    setRepoFetchState('idle');
  }, [canListRepos, isOpen, permissions, remoteSource]);

  const filteredRepos = useMemo((): GitHubRepoSummary[] => {
    if (!repos) return [];
    const query = repoSearch.trim().toLowerCase();
    if (!query) return repos;
    return repos.filter((repo) => {
      if (repo.fullName.toLowerCase().includes(query)) return true;
      if (repo.description?.toLowerCase().includes(query)) return true;
      return false;
    });
  }, [repos, repoSearch]);

  const selectedRepo = useMemo((): GitHubRepoSummary | null => {
    if (!repos || !selectedRepoFullName) return null;
    return repos.find((r) => r.fullName === selectedRepoFullName) ?? null;
  }, [repos, selectedRepoFullName]);

  const temporaryWorkspaceOptions = useMemo<AdhocMultiRepoJoinOption[]>(() => {
    if (!temporary) return [];
    return projects
      .filter(
        (project) =>
          canCombineProject(project) &&
          workspaceOwnerMatchesContext(project.owner, context),
      )
      .map((project) => ({
        id: project.id,
        name: project.name,
        color: project.color,
        isMultiRepo: project.type === 'multi-repo',
        repoCount:
          project.type === 'multi-repo'
            ? project.repos.filter((repo) => repo.id !== WORKSPACE_ROOT_REPO_ID)
                .length
            : 1,
        temporary: project.type === 'multi-repo' && project.temporary === true,
        repoPath: project.type === 'single-repo' ? project.repoPath : undefined,
      }));
  }, [projects, context, temporary]);

  const handleToggleTemporaryWorkspace = useCallback(
    (workspaceId: string): void => {
      setSelectedTemporaryWorkspaceIds((current) =>
        current.includes(workspaceId)
          ? current.filter((id) => id !== workspaceId)
          : [...current, workspaceId],
      );
    },
    [],
  );

  useEffect(() => {
    if (!isOpen || !needsDestination || destinationDir.trim()) {
      return;
    }

    let canceled = false;
    const loadDefaultCloneDir = async (): Promise<void> => {
      try {
        const defaultCloneDir = await window.api.getDefaultCloneDirectory();
        if (!canceled) {
          setDestinationDir(defaultCloneDir);
        }
      } catch (cause) {
        const appError = toAppError(resolveClientAppError(cause));
        if (!canceled && appError) {
          setErrorFailure(
            inlineFailure(
              appError,
              "Couldn't find the default download folder.",
            ),
          );
        }
      }
    };

    void loadDefaultCloneDir();
    return (): void => {
      canceled = true;
    };
  }, [destinationDir, isOpen, needsDestination]);

  useEffect(() => {
    if (isOpen) return;
    if (isSubmitting) {
      const statusText = !activeUrl
        ? 'Creating project…'
        : repositories.length > 1
          ? `Cloning ${repositories.findIndex((repo) => repo.url === activeUrl) + 1} of ${repositories.length}…`
          : percent
            ? `Cloning… ${percent}%`
            : 'Cloning…';
      updateProjectClone(draftId, {
        status: cancelling ? 'cancelling' : 'cloning',
        statusText: cancelling ? 'Cancelling…' : statusText,
        onCancel:
          jobId && cancellable
            ? (): Promise<void> => window.api.cancelCloneJob(jobId)
            : undefined,
      });
      return;
    }
    const failed = repositories.find((repo) => repo.url === failedUrl);
    updateProjectClone(draftId, {
      status: 'failed',
      message: failed
        ? `Couldn't clone ${failed.name}. Review your repositories and try again.`
        : 'Review your project to finish setup.',
      onCancel: undefined,
      onRetry: () => resumeProjectClone(draftId),
      onDismiss: () => dismissProjectClone(draftId),
    });
  }, [
    isOpen,
    cancelling,
    draftId,
    isSubmitting,
    activeUrl,
    jobId,
    cancellable,
    percent,
    repositories,
    failedUrl,
  ]);

  const browseProjects =
    cloudSetupAvailable &&
    showAttachments &&
    !orgRetrying &&
    !hasSources &&
    !remoteUrl;
  useEffect(() => {
    if (!canListRepos && !browseProjects) setPicking(false);
  }, [canListRepos, browseProjects]);
  if (!isOpen || eligibilityPending) {
    return null;
  }

  const isBackgroundClone = (): boolean =>
    useProjectCloneDrafts.getState().rows.some((row) => row.id === draftId);

  const trackProjectAdded = (
    workspaceId: string | null,
    options: CompleteWorkspaceOptions,
  ): void => {
    if (
      workspaceId === null ||
      projects.some((project) => project.id === workspaceId) ||
      addedProjectsTracked.has(workspaceId)
    )
      return;
    addedProjectsTracked.add(workspaceId);
    trackProductEvent('Project added', {
      add_method: mode,
      project_kind: options.cowork ? 'cowork' : 'code',
      in_organization: inOrganization,
      batch,
    });
  };

  const completeWorkspace = async (
    workspaceId: string | null,
    submission: Submission,
    options: CompleteWorkspaceOptions,
  ): Promise<boolean> => {
    if (!isCurrent(submission)) return false;
    trackProjectAdded(workspaceId, options);
    const detached = isBackgroundClone();
    if (!workspaceId) {
      if (detached) forgetProjectClone(draftId);
      else onClose();
      return false;
    }
    if (
      inOrganization &&
      projectForm &&
      !orgFolderLinked &&
      !projects.some((project) => project.id === workspaceId)
    ) {
      if (appearance.glyph)
        saveProjectAppearance(workspaceId, { glyph: appearance.glyph });
      else clearProjectAppearance(workspaceId);
      if (color) {
        try {
          await window.api.updateWorkspaceMetadata({ workspaceId, color });
          await loadProjects({ silent: true });
        } catch (cause) {
          reportClientAppError(cause);
          addToast(
            'Project added. Update the color in project settings.',
            'warning',
          );
        }
        if (!isCurrent(submission)) return false;
      }
    }
    if (detached) {
      dismissProjectClone(draftId);
      if (options.openSettings) return true;
      addToast(`Added ${workspaceName.trim()}`, 'success', undefined, {
        forceInApp: true,
        blockMessageFromReplay: true,
      });
      void offerCursorRulesReview([{ workspaceId }], 'add-project');
      return true;
    }
    const { cowork } = options;
    if (!cowork) onClose();
    if (cowork) {
      const opened = await activateCreatedCoworkWorkspace(workspaceId);
      if (!opened) return false;
      if (!matchesSubmission(submission)) return false;
      if (!alive.current) return false;
      recordAutomationCreatedProject(workspaceId);
      onClose();
      navigate('chat');
    } else {
      if (options?.worktreeId) {
        useChatStore.getState().selectWorktree(workspaceId, options.worktreeId);
        navigate('main');
      }
      if (options?.openSettings)
        onWorkspaceCreated?.(workspaceId, { openSettings: true });
      else onWorkspaceCreated?.(workspaceId);
    }
    return matchesSubmission(submission);
  };

  const reportPrivateMemoryNotApplied = (): void => {
    addToast(
      "Couldn't turn on Private memory for the project you added. Turn it on in the project's settings before you start a chat.",
      'error',
      undefined,
      { forceInApp: true, title: 'Private memory is off' },
    );
  };

  const finishWorkspace = async (
    workspaceId: string | null,
    submission: Submission,
    options: CompleteWorkspaceOptions,
    onOpened?: () => void,
  ): Promise<void> => {
    if (workspaceId !== null) projectCreated.current = true;
    trackProjectAdded(workspaceId, options);
    const rename = hasSources && customName !== undefined && !batch;
    const newPersonalProject =
      !inOrganization &&
      projectForm &&
      workspaceId &&
      !projects.some((project) => project.id === workspaceId);
    if (newPersonalProject) {
      if (appearance.glyph)
        saveProjectAppearance(workspaceId, { glyph: appearance.glyph });
      else clearProjectAppearance(workspaceId);
    }
    if (newPersonalProject && (color || rename)) {
      try {
        await window.api.updateWorkspaceMetadata({
          workspaceId,
          ...(rename ? { name: workspaceName.trim() } : {}),
          ...(color ? { color } : {}),
        });
        await loadProjects({ silent: true });
      } catch (cause) {
        reportClientAppError(cause);
        addToast(
          'Project added. Update the name or color in project settings.',
          'warning',
        );
      }
    }
    if (
      workspaceId !== null &&
      privateMemorySelected &&
      !useProjectsStore
        .getState()
        .projects.some(
          (item) => item.id === workspaceId && item.privateMemory === true,
        )
    ) {
      try {
        await saveWorkspacePrivateMemory(workspaceId, true);
      } catch (cause) {
        reportClientAppError(cause);
        if (isCurrent(submission))
          setPrivateMemoryPending({
            workspaceId,
            options,
            ...(onOpened ? { onOpened } : {}),
          });
        else reportPrivateMemoryNotApplied();
        return;
      }
    }
    const completed = await completeWorkspace(workspaceId, submission, options);
    if (completed) onOpened?.();
  };

  const handleRetryPrivateMemory = async (): Promise<void> => {
    const pending = privateMemoryPending;
    if (pending === null) return;
    const submission = beginSubmission();
    if (!submission) return;
    try {
      const saved = await saveWorkspacePrivateMemory(
        pending.workspaceId,
        true,
      ).then(
        (): boolean => true,
        (): boolean => false,
      );
      if (!saved || !isCurrent(submission)) return;
      setPrivateMemoryPending(null);
      const completed = await completeWorkspace(
        pending.workspaceId,
        submission,
        pending.options,
      );
      if (completed) pending.onOpened?.();
    } catch (cause) {
      const appError = toAppError(resolveClientAppError(cause));
      if (appError && isCurrent(submission))
        setErrorFailure(inlineFailure(appError, "Couldn't open the project."));
    } finally {
      endSubmission();
    }
  };

  const runOrgCreate = async (
    draft: OrgCreateRequest,
    submission: Submission,
  ): Promise<void> => {
    if (context?.kind !== 'organization') return;
    const request =
      projectForm &&
      !draft.linked &&
      draft.folderPath !== null &&
      customName?.trim() &&
      !orgRetrying
        ? { ...draft, name: customName.trim() }
        : draft;
    const fail = (error: AddOrgProjectCreateError): void =>
      setOrgError({ source: request.source, error });
    let createdProjectId = request.organizationProjectId;
    const resumeWith = (organizationProjectId: string): void => {
      createdProjectId = organizationProjectId;
      setOrgResume({ ...request, organizationProjectId });
    };
    setOrgError(null);
    try {
      if (request.kind === 'multi-repo') {
        const result = await createOrgMemberMultiRepoProject({
          organizationId: context.organizationId,
          name: request.name,
          ...(request.privateMemory === true ? { privateMemory: true } : {}),
          ...(request.localWorkspaceId !== null
            ? { localWorkspaceId: request.localWorkspaceId }
            : request.folderPath !== null
              ? { folderPath: request.folderPath }
              : {}),
        });
        if (!isCurrent(submission)) return;
        if (result.ok) {
          setOrgResume(null);
          if (request.repoPaths) {
            await attachRepositories(
              result.localWorkspaceId,
              request.repoPaths,
              submission,
            );
            return;
          }
          await completeWorkspace(result.localWorkspaceId, submission, {
            cowork: false,
            ...(request.folderPath === null ? { openSettings: true } : {}),
          });
          return;
        }
        if (result.code === 'refused') {
          if (request.folderPath === null)
            fail({
              kind: 'failed',
              message: orgCreateFolderRefusalText(
                result.reason,
                organizationName,
                result.repositories,
              ),
            });
          else
            setOrgFolderCheck({
              status: 'checked',
              inspection: {
                kind: 'refused',
                reason: result.reason,
                ...(result.repositories
                  ? { repositories: result.repositories }
                  : {}),
              },
            });
          return;
        }
        if (result.code === 'setup-failed') {
          setOrgResume({
            ...request,
            localWorkspaceId: result.localWorkspaceId,
          });
          fail(
            orgCreateFailure(
              'setup-failed',
              request.name,
              organizationName,
              true,
            ),
          );
          return;
        }
        fail(
          orgCreateFailure(result.code, request.name, organizationName, false),
        );
        return;
      }
      if (request.kind === 'code') {
        const result = await createOrgMemberCodeProject({
          organizationId: context.organizationId,
          name: request.name,
          ...(request.privateMemory === true ? { privateMemory: true } : {}),
          ...(request.folderPath === null
            ? {}
            : { folderPath: request.folderPath }),
          ...(request.organizationProjectId === null
            ? {}
            : { organizationProjectId: request.organizationProjectId }),
        });
        if (!isCurrent(submission)) return;
        if (result.ok) {
          resumeWith(result.organizationProjectId);
          await completeWorkspace(result.localWorkspaceId, submission, {
            cowork: false,
          });
          return;
        }
        if (result.code === 'refused') {
          if (request.folderPath === null)
            fail({
              kind: 'failed',
              message: orgCreateFolderRefusalText(
                result.reason,
                organizationName,
              ),
            });
          else
            setOrgFolderCheck({
              status: 'checked',
              inspection: { kind: 'refused', reason: result.reason },
            });
          return;
        }
        if (result.code === 'setup-failed')
          resumeWith(result.organizationProjectId);
        fail(
          orgCreateFailure(
            result.code,
            request.name,
            organizationName,
            request.linked,
          ),
        );
        return;
      }
      const result = await createOrgCoworkProject({
        organizationId: context.organizationId,
        name: request.name,
        ...(request.privateMemory === true ? { privateMemory: true } : {}),
        ...(request.folderPath === null
          ? {}
          : { folderPath: request.folderPath }),
        ...(request.blueprint === null ? {} : { blueprint: request.blueprint }),
        ...(request.organizationProjectId === null
          ? {}
          : { organizationProjectId: request.organizationProjectId }),
      });
      if (!isCurrent(submission)) return;
      if (result.ok) {
        resumeWith(result.organizationProjectId);
        await loadProjects({ silent: true }).catch((error: unknown) => {
          reportClientAppError(error);
        });
        await completeWorkspace(result.localWorkspaceId, submission, {
          cowork: true,
        });
        return;
      }
      if (result.code === 'setup-failed')
        resumeWith(result.organizationProjectId);
      fail(
        orgCreateFailure(result.code, request.name, organizationName, false),
      );
    } catch (cause) {
      const appError = toAppError(resolveClientAppError(cause));
      if (appError && isCurrent(submission))
        fail(
          orgFailure(
            createdProjectId === null ? 'failed' : 'setup-failed',
            inlineFailure(
              appError,
              createdProjectId === null
                ? "Couldn't create the project."
                : "Couldn't set up the project.",
            ),
          ),
        );
    }
  };

  const addOrgFolder = async (
    organizationId: string,
    folder: RepoSelection,
    submission: Submission,
    origin: OrgFolderOrigin = { source: 'existing' },
  ): Promise<void> => {
    preAddPending.current = true;
    setOrgError(null);
    setOrgFolder(folder);
    setOrgFolderOrigin(origin);
    if (!orgCodeAvailable) {
      setOrgFolderCheck(null);
      preAddPending.current = false;
      await runOrgCreate(
        orgFolderRequest(
          folder,
          'cowork',
          null,
          privateMemoryDraft,
          origin.source,
        ),
        submission,
      );
      return;
    }
    setOrgFolderCheck({ status: 'checking' });
    const inspection = await window.api.orgProjects
      .inspectFolder({ organizationId, path: folder.path })
      .catch((error: unknown): OrgMemberFolderInspection => {
        reportClientAppError(error);
        return { kind: 'refused', reason: 'unreadable' };
      });
    if (!isCurrent(submission)) return;
    setOrgFolderCheck({ status: 'checked', inspection });
    if (inspection.kind === 'refused' || orgFolderNeedsConfirmation(inspection))
      return;
    preAddPending.current = false;
    await runOrgCreate(
      orgFolderRequest(
        folder,
        inspection.kind,
        null,
        privateMemoryDraft,
        origin.source,
      ),
      submission,
    );
  };

  const findRepositoryOwner = async (
    request: OrgRepositoryOwnerRequest,
  ): Promise<OrgRepositoryOwner | null> => {
    if (context === undefined) return null;
    try {
      const owner = await window.api.orgProjects.findRepositoryOwner(request);
      if (owner.kind !== 'organization') return null;
      if (
        context.kind === 'organization' &&
        owner.organizationId.toLowerCase() ===
          context.organizationId.toLowerCase()
      )
        return null;
      return owner;
    } catch (error) {
      reportClientAppError(error);
      return null;
    }
  };

  const addExistingFolder = async (
    selected: RepoSelection,
    submission: Submission,
  ): Promise<void> => {
    if (context?.kind === 'organization') {
      await addOrgFolder(context.organizationId, selected, submission);
      return;
    }
    const workspace = await addLocalRepo(selected.path, {
      activate: false,
    });
    await finishWorkspace(workspace?.id ?? null, submission, {
      cowork: workspace?.type === 'cowork',
    });
  };

  const reportExistingFailure = (
    appError: AppError,
    submission: Submission,
  ): void => {
    if (!isCurrent(submission)) return;
    const failure = inlineFailure(appError, "Couldn't add this folder.");
    if (inOrganization)
      setOrgError({
        source: 'existing',
        error: orgFailure('failed', failure),
      });
    else setErrorFailure(failure);
  };

  const resolveConflict = async (
    conflict: OrgFolderConflict,
    submission: Submission,
    refresh: boolean,
  ): Promise<void> => {
    conflictRequest.current += 1;
    const request = conflictRequest.current;
    const live = (): boolean =>
      isCurrent(submission) && request === conflictRequest.current;
    setOrgConflict({ conflict, resolution: null, switchFailed: false });
    const resolution = await resolveOrgFolderConflict(
      conflict,
      orgProjectsStore,
      { isCurrent: live, refresh },
    );
    if (resolution.status === 'superseded' || !live()) return;
    setOrgConflict({ conflict, resolution, switchFailed: false });
  };

  const handleExistingFolder = async (
    pick: () => Promise<RepoSelection | null>,
  ): Promise<void> => {
    const submission = beginSubmission();
    if (!submission) return;
    preAddPending.current = true;
    conflictRequest.current += 1;
    const request = conflictRequest.current;
    const live = (): boolean =>
      isCurrent(submission) && request === conflictRequest.current;
    setOrgConflict(null);
    setOrgOwnerNudge(null);
    try {
      const selected = await pick();
      if (!live() || !selected) return;
      if (context?.kind === 'organization') {
        const owner = await findRepositoryOwner({ path: selected.path });
        if (!live()) return;
        if (owner !== null) {
          setOrgFolder(null);
          setOrgFolderCheck(null);
          setOrgError(null);
          setOrgOwnerNudge({
            owner,
            pending: { kind: 'existing', folder: selected },
          });
          return;
        }
        await addOrgFolder(context.organizationId, selected, submission);
        return;
      }
      const check = await window.api
        .checkAddWorkspaceFromFolder({ repoPath: selected.path })
        .catch((error: unknown): null => {
          reportClientAppError(error);
          return null;
        });
      if (!live()) return;
      if (check?.status === 'already-tracked' && check.owner !== null) {
        await resolveConflict(
          { workspaceId: check.workspaceId, owner: check.owner },
          submission,
          false,
        );
        return;
      }
      const owner = await findRepositoryOwner({ path: selected.path });
      if (!live()) return;
      if (owner !== null) {
        setOrgFolder(null);
        setOrgFolderCheck(null);
        setOrgError(null);
        setOrgOwnerNudge({
          owner,
          pending: { kind: 'existing', folder: selected },
        });
        return;
      }
      preAddPending.current = false;
      await addExistingFolder(selected, submission);
    } catch (cause) {
      const appError = toAppError(resolveClientAppError(cause));
      if (appError && live()) reportExistingFailure(appError, submission);
    } finally {
      endSubmission();
    }
  };

  const resetOrgFolder = (): void => {
    setOrgFolder(null);
    setOrgFolderCheck(null);
    setOrgError(null);
    setOrgCloneRecheck(null);
  };
  const resetSourceState = (): void => {
    conflictRequest.current += 1;
    setOrgConflict(null);
    resetOrgFolder();
    setReuseClonePrompt(null);
    setOrgOwnerNudge(null);
    setError('');
    setFolderRejection(undefined);
    setFolderDrag(undefined);
    if (!customName?.trim()) setWorkspaceName(undefined);
  };
  const selectLocalGit = (selected: boolean): void => {
    if (
      selected === creatingGit ||
      hasSources ||
      browsingExisting ||
      browsingCloneDir ||
      picking
    )
      return;
    resetSourceState();
    setFailedUrl(undefined);
    setInitializeGit(selected);
  };
  const exceedsSourceLimit = (count: number): boolean => {
    if (!inOrganization || count <= MAX_CHECKED_REPOSITORIES) return false;
    setError(
      `You can add up to ${MAX_CHECKED_REPOSITORIES} repositories to an organization project.`,
    );
    return true;
  };
  const changeSources = (
    local: readonly ProjectSourceFolder[],
    next: readonly ProjectRepository[],
  ): void => {
    resetSourceState();
    setFailedUrl((current) =>
      next.some((repo) => repo.url === current) ? current : undefined,
    );
    setInitializeGit(false);
    setFolders(local);
    setRepositories(next);
  };
  const refreshFolders = async (): Promise<ProjectSourceFolder[]> => {
    const current: ProjectSourceFolder[] = [];
    for (const selected of folders) {
      if (!alive.current) break;
      current.push(await inspectProjectFolder(selected));
    }
    return current;
  };
  const withCurrentOrigins = async (
    apply: (current: readonly ProjectSourceFolder[]) => void,
  ): Promise<void> => {
    if (browsingExisting || submitting.current || plainFolder) return;
    if (!folders.length) {
      apply(folders);
      return;
    }
    beginSourceCheck();
    try {
      const current = await refreshFolders();
      if (!alive.current) return;
      setFolders(current);
      apply(current);
    } catch (cause) {
      reportClientAppError(cause);
      if (alive.current)
        setError('Couldn’t check the Git folders. Check access and try again.');
    } finally {
      setBrowsingExisting(false);
    }
  };
  const addUrl = (input: string): void => {
    const repo = projectRepository(input);
    if (!repo) {
      setError('Enter an HTTPS or SSH repository URL without credentials.');
      return;
    }
    if (exceedsSourceLimit(folders.length + repositories.length + 1)) return;
    void withCurrentOrigins((current) => {
      const key = projectRepositoryKey(repo);
      if (
        current.some((item) => item.repositoryKey === key) ||
        repositories.some((item) => projectRepositoryKey(item) === key)
      ) {
        setError('This repository is already attached.');
        return;
      }
      changeSources(current, [...repositories, repo]);
      setRemoteUrl('');
    });
  };
  const openRepositoryPicker = (): void => {
    void withCurrentOrigins(() => {
      if (canListRepos) {
        if (repoFetchState === 'error') loadGitHubRepos();
        if (repoFetchState === 'loaded') refreshGitHubRepos();
      }
      setError('');
      setPicking(true);
    });
  };
  const confirmRepositories = (next: readonly ProjectRepository[]): void => {
    setPicking(false);
    if (exceedsSourceLimit(folders.length + next.length)) return;
    const attached = new Set(repositories.map(projectRepositoryKey));
    const added = new Set(
      next.map(projectRepositoryKey).filter((key) => !attached.has(key)),
    );
    if (!added.size) {
      changeSources(folders, next);
      return;
    }
    void withCurrentOrigins((current) => {
      if (
        current.some(
          (item) => item.repositoryKey && added.has(item.repositoryKey),
        )
      ) {
        setError('This repository is already attached.');
        return;
      }
      changeSources(current, next);
    });
  };
  const checkSelectedFolder = async (
    picked: RepoSelection,
    dropped: boolean,
  ): Promise<ProjectSourceFolder> => {
    if (!canUseRepositories) return { ...picked, git: false };
    let resolved: LocalRepoSelection;
    try {
      resolved = await resolveProjectFolder(picked, dropped, hasSources);
    } catch (cause) {
      const failure = resolveIpcOperationFailure(cause);
      if (failure?.code === 'core.workspace.localRepository.notGitRepository')
        return { ...picked, git: false };
      const olderHost =
        failure?.status === 'failed_precondition' &&
        failure.retry.kind === 'never' &&
        failure.effects === 'unknown' &&
        !failure.code;
      if (
        !olderHost &&
        !(
          dropped &&
          failure?.code === 'core.workspace.localRepository.checkFailed'
        )
      )
        throw cause;
      reportClientAppError(cause);
      return { ...picked, git: false, gitCheckFailed: true };
    }
    if (resolved.checkoutRoot === null) return { ...resolved, git: false };
    if (!hasSources) return { ...resolved, git: true };
    return readProjectOrigin(resolved);
  };
  const chooseFolder = async (dropped?: RepoSelection): Promise<void> => {
    if (
      browsingExisting ||
      submitting.current ||
      (folder && !canAddMoreFolders)
    )
      return;
    if (exceedsSourceLimit(folders.length + repositories.length + 1)) return;
    setFolderRejection(undefined);
    beginSourceCheck();
    setError('');
    try {
      const picked =
        dropped ??
        (await window.api.browseForRepo({
          allowNonGit: true,
          includeOrigin: canUseRepositories && hasSources,
        }));
      if (!picked || !alive.current) return;
      const local = await checkSelectedFolder(picked, Boolean(dropped));
      if (!alive.current) return;
      if (!local.git) {
        if (hasSources || remoteUrl.trim()) {
          setError(
            'Choose a folder that uses Git or remove the other sources first.',
          );
        } else {
          changeSources([local], repositories);
        }
        return;
      }
      const current = await refreshFolders();
      if (!alive.current) return;
      setFolders(current);
      const key = checkoutKey(local);
      if (
        current.some(
          (item) =>
            item.path === local.path ||
            checkoutKey(item) === key ||
            (local.repositoryKey && item.repositoryKey === local.repositoryKey),
        ) ||
        repositories.some(
          (repo) => projectRepositoryKey(repo) === local.repositoryKey,
        )
      ) {
        setError('This repository is already attached.');
        return;
      }
      for (const repo of repositories) {
        const path = copies.get(repo.url);
        if (!path) continue;
        const copy = await window.api.addLocalRepo(path);
        if (!alive.current) return;
        if (checkoutKey(copy) === key) {
          setError('This repository is already attached.');
          return;
        }
      }
      changeSources(
        [...current, { ...local, name: folderNameFromPath(local.path) }],
        repositories,
      );
    } catch (cause) {
      reportClientAppError(cause);
      if (alive.current)
        setError('Couldn’t open the folder. Check access and try again.');
    } finally {
      setBrowsingExisting(false);
    }
  };
  const handleBrowseExisting = (): Promise<void> =>
    handleExistingFolder(async () => {
      setBrowsingExisting(true);
      try {
        return await browseForRepo();
      } finally {
        setBrowsingExisting(false);
      }
    });

  const isFolderDrag = (event: DragEvent<HTMLElement>): boolean =>
    existingAvailable && event.dataTransfer.types.includes('Files');
  const folderLimitReached = showAttachments && folder && !canAddMoreFolders;
  const folderDropLocked =
    temporary ||
    emptyMultiRepo ||
    isSubmitting ||
    browsingExisting ||
    picking ||
    folderLimitReached ||
    (projectForm && (!showAttachments || creatingGit || browsingCloneDir)) ||
    privateMemoryPending !== null ||
    orgRetrying;

  const handleFolderDragOver = (event: DragEvent<HTMLElement>): void => {
    if (!isFolderDrag(event)) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = folderDropLocked ? 'none' : 'copy';
    if (folderDropLocked) {
      if (folderLimitReached) setFolderDrag('blocked');
      return;
    }
    const drag = showAttachments
      ? inspectProjectFolderDrag(event.dataTransfer)
      : 'unknown';
    if (drag !== folderDrag) {
      setFolderRejection(undefined);
      setFolderDrag(drag);
    }
  };

  const handleFolderDragLeave = (event: DragEvent<HTMLElement>): void => {
    const next = event.relatedTarget;
    const box = event.currentTarget.getBoundingClientRect();
    const inside =
      next instanceof Node
        ? event.currentTarget.contains(next)
        : event.clientX > box.left &&
          event.clientX < box.right &&
          event.clientY > box.top &&
          event.clientY < box.bottom;
    if (inside) return;
    setFolderDrag(undefined);
  };

  const handleFolderDrop = (event: DragEvent<HTMLElement>): void => {
    if (!isFolderDrag(event)) return;
    event.preventDefault();
    setFolderDrag(folderLimitReached ? 'blocked' : undefined);
    if (folderDropLocked) return;
    const item = Array.from(event.dataTransfer.items).find(
      (candidate): boolean => candidate.kind === 'file',
    );
    const file = item?.getAsFile();
    if (!item || !file) return;
    const multiple = event.dataTransfer.files.length !== 1;
    if (multiple || item.webkitGetAsEntry()?.isDirectory !== true) {
      if (showAttachments) {
        setFolderRejection(multiple ? 'multiple' : 'file');
      } else {
        setError(
          multiple
            ? 'Drop one folder at a time.'
            : 'Drop a folder, not a file.',
        );
      }
      return;
    }
    const path = window.api.getPathForFile(file);
    if (!path) {
      setError(
        "Couldn't read that folder. Select it from your computer instead.",
      );
      return;
    }
    const name = folderNameFromPath(path);
    if (showAttachments) {
      void chooseFolder({ name, path });
      return;
    }
    setMode('existing');
    void handleExistingFolder((): Promise<RepoSelection> =>
      Promise.resolve({ name, path }),
    );
  };

  continueExistingHandoff.current = async (
    targetOrganizationId: string,
    folder: RepoSelection,
  ): Promise<void> => {
    const submission = beginSubmission();
    if (!submission) return;
    try {
      await addOrgFolder(targetOrganizationId, folder, submission);
    } catch (cause) {
      const appError = toAppError(resolveClientAppError(cause));
      if (appError) reportExistingFailure(appError, submission);
    } finally {
      endSubmission();
    }
  };

  const handleOrgConflictRetry = async (): Promise<void> => {
    if (orgConflict === null) return;
    const submission = beginSubmission();
    if (!submission) return;
    preAddPending.current = true;
    try {
      await resolveConflict(orgConflict.conflict, submission, true);
    } finally {
      endSubmission();
    }
  };

  const handleOrgConflictAction = async (): Promise<void> => {
    const shown = orgConflict;
    const expected = shown?.resolution?.status;
    if (shown === null || (expected !== 'ready' && expected !== 'unfinished'))
      return;
    const submission = beginSubmission();
    if (!submission) return;
    conflictRequest.current += 1;
    const request = conflictRequest.current;
    const live = (): boolean =>
      isCurrent(submission) && request === conflictRequest.current;
    const { conflict } = shown;
    try {
      const fresh = await resolveOrgFolderConflict(conflict, orgProjectsStore, {
        isCurrent: live,
        refresh: true,
      });
      if (fresh.status === 'superseded' || !live()) return;
      setOrgConflict({ conflict, resolution: fresh, switchFailed: false });
      if (fresh.status !== expected) return;
      if (fresh.status !== 'ready' && fresh.status !== 'unfinished') return;
      const wasDismissed = dismissed;
      let closed = false;
      const close = (): void => {
        if (closed) return;
        closed = true;
        onClose();
      };
      const accountEpoch = useWorkspaceContextStore.getState().accountEpoch;
      const catalogEpoch = orgProjectsStore.getState().accountEpoch;
      let switchSuperseded = false;
      const stopSwitchGuard = useWorkspaceContextStore.subscribe(
        (current, previous): void => {
          if (current.accountEpoch !== accountEpoch) switchSuperseded = true;
          const key = serializeWorkspaceContext(current.state.context);
          if (key === serializeWorkspaceContext(previous.state.context)) return;
          if (key !== `org:${fresh.organizationId}`) switchSuperseded = true;
          else if (
            !switchSuperseded &&
            !wasDismissed.current &&
            dialogAlive?.current !== false &&
            request === conflictRequest.current
          )
            close();
        },
      );
      try {
        const result = await useWorkspaceContextStore.getState().setContext({
          kind: 'organization',
          organizationId: fresh.organizationId,
        });
        if (
          useWorkspaceContextStore.getState().state.revision !== result.revision
        )
          return;
      } catch (cause) {
        const appError = toAppError(resolveClientAppError(cause));
        if (appError && live())
          setOrgConflict({ conflict, resolution: fresh, switchFailed: true });
        return;
      } finally {
        stopSwitchGuard();
      }
      const switched = useWorkspaceContextStore.getState();
      if (
        switchSuperseded ||
        (!closed && (wasDismissed.current || dialogAlive?.current === false)) ||
        request !== conflictRequest.current ||
        switched.accountEpoch !== accountEpoch ||
        orgProjectsStore.getState().accountEpoch !== catalogEpoch ||
        switched.state.context.kind !== 'organization' ||
        switched.state.context.organizationId !== fresh.organizationId
      )
        return;
      close();
      if (fresh.status !== 'ready') return;
      const outcome = await openOrgProject(
        {
          organizationId: fresh.organizationId,
          projectId: fresh.projectId,
          workspaceId: conflict.workspaceId,
          expectedBinding: conflict.owner,
        },
        orgProjectsStore,
      );
      if (outcome === 'unavailable')
        addToast("It isn't available to you any more.", 'error', undefined, {
          title: "Couldn't open the project",
          forceInApp: true,
          suppressOsNotification: true,
        });
    } finally {
      endSubmission();
    }
  };

  const selectMode = (next: AddWorkspaceMode): void => {
    if (next !== 'create') trackAddProjectMethodClick(next);
    setError('');
    setMode(next);
  };

  const dismiss = (): void => {
    if (
      (!submitting.current || preAddPending.current) &&
      catalogAddsInFlight.current === 0 &&
      !projectCreated.current &&
      privateMemoryPending === null &&
      orgResume === null
    )
      trackAddProjectDialogCancel(mode);
    dismissed.current = true;
    onClose();
  };

  const handleAddOrgFolder = async (): Promise<void> => {
    if (orgFolder === null) return;
    const { source } = orgFolderOrigin;
    const request =
      orgResume?.source === source
        ? orgResume
        : orgFolderKind === null
          ? null
          : orgFolderRequest(
              orgFolder,
              orgFolderKind,
              orgLinkedProject?.projectName ?? null,
              privateMemoryDraft,
              source,
            );
    if (request === null) return;
    const submission = beginSubmission();
    if (!submission) return;
    try {
      await runOrgCreate(request, submission);
    } finally {
      endSubmission();
    }
  };

  const handleCreateOrgProject = async (): Promise<void> => {
    const resume = orgResume?.source === 'create' ? orgResume : null;
    const name = workspaceName.trim();
    if (resume === null && !name) {
      setOrgError({
        source: 'create',
        error: { kind: 'failed', message: 'Project name is required' },
      });
      return;
    }
    const multiRepo = gitSetup === 'configure';
    const submission = beginSubmission();
    if (!submission) return;
    try {
      const cowork = gitSetup === 'none';
      await runOrgCreate(
        resume ?? {
          source: 'create',
          kind: cowork ? 'cowork' : multiRepo ? 'multi-repo' : 'code',
          name,
          ...(privateMemoryDraft ? { privateMemory: true } : {}),
          folderPath: null,
          linked: false,
          blueprint:
            cowork && selectedBlueprint !== null
              ? {
                  externalId: selectedBlueprint.externalId,
                  contentHash: selectedBlueprint.contentHash,
                }
              : null,
          organizationProjectId: null,
          localWorkspaceId: null,
        },
        submission,
      );
    } finally {
      endSubmission();
    }
  };

  const startBackgroundClone = (nativeJobId?: string): void => {
    if (
      !projectForm ||
      useHomeComposerStore.getState().pendingCreateFromReference !== null ||
      useAutomationInstallContinuationStore.getState().state.status ===
        'creating'
    )
      return;
    backgroundProjectClone({
      id: draftId,
      ...(nativeJobId ? { nativeJobId } : {}),
      name: workspaceName.trim(),
      status: 'cloning',
      multiRepo: batch,
      appearance: {
        ...appearance,
        color: color ?? PROJECT_COLORS[projects.length % PROJECT_COLORS.length],
      },
    });
    if (nativeJobId)
      void window.api
        .backgroundCloneJob(nativeJobId)
        .catch(reportClientAppError);
    onClose();
  };

  const performCloneRemote = async (
    normalizedUrl: string,
    normalizedDestination: string,
    submission: Submission,
  ): Promise<void> => {
    if (context?.kind === 'organization') {
      if (projectForm) {
        startBackgroundClone();
        setActiveUrl(normalizedUrl);
        setFailedUrl(undefined);
      }
      const folder = await window.api
        .addRemoteRepo({
          remoteUrl: normalizedUrl,
          destinationDir: normalizedDestination,
        })
        .catch(() => {
          if (projectForm && isCurrent(submission)) setFailedUrl(normalizedUrl);
          throw new Error(REPOSITORY_CLONE_FAILURE_MESSAGE);
        })
        .finally(() => {
          if (projectForm && isCurrent(submission)) setActiveUrl(undefined);
        });
      if (!isCurrent(submission)) return;
      if (projectForm)
        setCopies((prev) => new Map(prev).set(normalizedUrl, folder.path));
      await addOrgFolder(context.organizationId, folder, submission, {
        source: 'remote',
        remoteUrl: normalizedUrl,
        destinationDir: normalizedDestination,
      });
      return;
    }
    const jobId = crypto.randomUUID();
    const clone = addRemoteRepo(normalizedUrl, normalizedDestination, {
      jobId,
      privateMemory: privateMemorySelected,
    }).catch((error: unknown) => {
      throw new Error(remoteWorkspaceFailureMessage(error));
    });
    if (projectForm) {
      setActiveUrl(normalizedUrl);
      setJobId(jobId);
      startBackgroundClone(jobId);
      setFailedUrl(undefined);
      try {
        const id = await clone;
        await finishWorkspace(id, submission, { cowork: false });
      } catch (cause) {
        setFailedUrl(normalizedUrl);
        throw cause;
      } finally {
        setActiveUrl(undefined);
        setJobId(undefined);
      }
      return;
    }
    const settledFirst = await Promise.race([
      clone.then(
        () => true,
        () => true,
      ),
      waitForCloneHandoff().then(() => false),
    ]);
    if (!settledFirst) {
      const handedOff = await window.api
        .backgroundCloneJob(jobId)
        .catch((error: unknown): boolean => {
          reportClientAppError(error);
          return false;
        });
      if (handedOff) {
        void clone.then(
          async (workspaceId): Promise<void> => {
            if (workspaceId)
              void offerCursorRulesReview([{ workspaceId }], 'add-project');
            if (!workspaceId || !privateMemorySelected) return;
            await saveWorkspacePrivateMemory(workspaceId, true).catch(
              reportPrivateMemoryNotApplied,
            );
          },
          (): void => undefined,
        );
        if (isCurrent(submission)) onClose();
        return;
      }
    }
    const workspaceId = await clone;
    await finishWorkspace(workspaceId, submission, { cowork: false });
  };

  const probeAndClone = async (
    normalizedUrl: string,
    normalizedDestination: string,
    submission: Submission,
  ): Promise<void> => {
    const probe = await window.api.probeCloneDestination({
      remoteUrl: normalizedUrl,
      destinationDir: normalizedDestination,
    });
    if (!isCurrent(submission)) return;
    if (probe.reusablePath) {
      setReuseChoice(null);
      setReuseClonePrompt({
        remoteUrl: normalizedUrl,
        destinationDir: normalizedDestination,
        reusablePath: probe.reusablePath,
      });
      return;
    }
    preAddPending.current = false;
    await performCloneRemote(normalizedUrl, normalizedDestination, submission);
  };

  const handleCloneRemote = async (attachedUrl?: string): Promise<void> => {
    if (submitting.current) return;
    setError('');
    let normalizedUrl = attachedUrl ?? normalizeRepositoryCloneUrl(remoteUrl);
    if (!attachedUrl && remoteSource === 'github') {
      if (!selectedRepo) {
        setError('Choose a repository.');
        return;
      }
      normalizedUrl = normalizeRepositoryCloneUrl(selectedRepo.cloneUrl);
    }
    if (!normalizedUrl) {
      setError('Enter a repository URL.');
      return;
    }
    const normalizedDestination = destinationDir.trim();
    if (!normalizedDestination) {
      setError('Choose a folder to download to.');
      return;
    }
    const submission = beginSubmission();
    if (!submission) return;
    preAddPending.current = true;
    setOrgOwnerNudge(null);
    try {
      const owner = await findRepositoryOwner({ remoteUrl: normalizedUrl });
      if (!isCurrent(submission)) return;
      if (owner !== null) {
        setOrgOwnerNudge({
          owner,
          pending: {
            kind: 'remote',
            remoteUrl: normalizedUrl,
            destinationDir: normalizedDestination,
          },
        });
        return;
      }
      await probeAndClone(normalizedUrl, normalizedDestination, submission);
    } catch (cause) {
      const appError = toAppError(resolveClientAppError(cause));
      if (appError && isCurrent(submission))
        setErrorFailure(remoteAddFailure(appError));
    } finally {
      endSubmission();
    }
  };

  const handleContinueHere = async (): Promise<void> => {
    const nudge = orgOwnerNudge;
    if (nudge === null) return;
    const submission = beginSubmission();
    if (!submission) return;
    setOrgOwnerNudge(null);
    if (nudge.pending.kind === 'remote') preAddPending.current = true;
    try {
      if (nudge.pending.kind === 'existing')
        await addExistingFolder(nudge.pending.folder, submission);
      else
        await probeAndClone(
          nudge.pending.remoteUrl,
          nudge.pending.destinationDir,
          submission,
        );
    } catch (cause) {
      const appError = toAppError(resolveClientAppError(cause));
      if (!appError) return;
      if (nudge.pending.kind === 'existing')
        reportExistingFailure(appError, submission);
      else if (isCurrent(submission))
        setErrorFailure(remoteAddFailure(appError));
    } finally {
      endSubmission();
    }
  };

  const handleAddToOrganization = async (): Promise<void> => {
    const nudge = orgOwnerNudge;
    if (nudge === null) return;
    const submission = beginSubmission();
    if (!submission) return;
    const target: WorkspaceContext = {
      kind: 'organization',
      organizationId: nudge.owner.organizationId,
    };
    const targetIdentity = addWorkspaceDraftIdentity(
      submission.accountEpoch,
      target,
    );
    pendingHandoff = {
      identity: targetIdentity,
      handoff:
        nudge.pending.kind === 'existing'
          ? { kind: 'existing', folder: nudge.pending.folder }
          : {
              kind: 'remote',
              projectId: nudge.owner.projectId,
              destinationDir: nudge.pending.destinationDir,
            },
    };
    try {
      await useWorkspaceContextStore.getState().setContext(target);
    } catch (cause) {
      dropAddWorkspaceHandoff(targetIdentity);
      const appError = toAppError(resolveClientAppError(cause));
      if (appError && alive.current)
        setErrorFailure(
          inlineFailure(
            appError,
            orgRepositoryOwnerSwitchFailure(nudge.owner.organizationName),
          ),
        );
    } finally {
      endSubmission();
    }
  };

  const ownerNudgeNotice =
    orgOwnerNudge === null ? null : (
      <OrgRepositoryOwnerNotice
        repositoryName={
          orgOwnerNudge.pending.kind === 'existing'
            ? orgOwnerNudge.pending.folder.name
            : orgOwnerNudge.owner.repositoryName
        }
        organizationName={orgOwnerNudge.owner.organizationName}
        currentScopeName={inOrganization ? organizationName : 'Personal'}
        pending={isSubmitting}
        onAddToOrganization={(): void => {
          void handleAddToOrganization();
        }}
        onContinue={(): void => {
          void handleContinueHere();
        }}
      />
    );
  const existingNudgeFolder =
    orgOwnerNudge?.pending.kind === 'existing'
      ? orgOwnerNudge.pending.folder
      : null;

  const handleReuseExistingClone = async (): Promise<void> => {
    if (!reuseClonePrompt) return;
    if (batch) {
      const { remoteUrl, reusablePath } = reuseClonePrompt;
      setCopies((prev) => new Map(prev).set(remoteUrl, reusablePath));
      setReuseClonePrompt(null);
      return;
    }
    const submission = beginSubmission();
    if (!submission) return;
    try {
      if (context?.kind === 'organization') {
        const reused = reuseClonePrompt;
        setReuseClonePrompt(null);
        await addOrgFolder(
          context.organizationId,
          {
            path: reused.reusablePath,
            name: folderNameFromPath(reused.reusablePath),
          },
          submission,
          {
            source: 'remote',
            remoteUrl: reused.remoteUrl,
            destinationDir: reused.destinationDir,
          },
        );
        return;
      }
      const workspace = await addLocalRepo(reuseClonePrompt.reusablePath, {
        activate: false,
      });
      await finishWorkspace(workspace?.id ?? null, submission, {
        cowork: workspace?.type === 'cowork',
      });
    } catch (cause) {
      const appError = toAppError(resolveClientAppError(cause));
      if (appError && isCurrent(submission))
        setErrorFailure(inlineFailure(appError, "Couldn't add this copy."));
    } finally {
      endSubmission();
    }
  };

  const handleCloneNewCopy = async (): Promise<void> => {
    if (!reuseClonePrompt) return;
    if (batch) {
      setNewCopies((prev) => new Set(prev).add(reuseClonePrompt.remoteUrl));
      setReuseClonePrompt(null);
      return;
    }
    const submission = beginSubmission();
    if (!submission) return;
    try {
      if (inOrganization) setReuseClonePrompt(null);
      await performCloneRemote(
        reuseClonePrompt.remoteUrl,
        reuseClonePrompt.destinationDir,
        submission,
      );
    } catch (cause) {
      const appError = toAppError(resolveClientAppError(cause));
      if (appError && isCurrent(submission))
        setErrorFailure(remoteAddFailure(appError));
    } finally {
      endSubmission();
    }
  };

  const handleCheckOrgCloneAgain = async (): Promise<void> => {
    if (context?.kind !== 'organization' || orgFolder === null) return;
    const submission = beginSubmission();
    if (!submission) return;
    setOrgCloneRecheck(
      orgFolderInspection?.kind === 'refused' ? orgFolderInspection : null,
    );
    try {
      await addOrgFolder(
        context.organizationId,
        orgFolder,
        submission,
        orgFolderOrigin,
      );
    } catch (cause) {
      const appError = toAppError(resolveClientAppError(cause));
      if (appError && isCurrent(submission))
        setErrorFailure(inlineFailure(appError, "Couldn't add this copy."));
    } finally {
      if (alive.current) setOrgCloneRecheck(null);
      endSubmission();
    }
  };

  const handleBrowseCloneDir = async (): Promise<void> => {
    const submission = beginSubmission();
    if (!submission) return;
    setBrowsingCloneDir(true);
    try {
      const result = await window.api.browseForCloneDirectory();
      if (isCurrent(submission) && !result.canceled && result.directoryPath) {
        if (result.directoryPath !== destinationDir) {
          if (projectForm) resetOrgFolder();
          setError('');
          setCopies(new Map());
          setNewCopies(new Set());
          setFailedUrl(undefined);
        }
        setDestinationDir(result.directoryPath);
      }
    } catch (cause) {
      const appError = toAppError(resolveClientAppError(cause));
      if (appError && isCurrent(submission))
        setErrorFailure(
          inlineFailure(appError, "Couldn't open the folder picker."),
        );
    } finally {
      if (alive.current) setBrowsingCloneDir(false);
      endSubmission();
    }
  };

  const handleCreateTemporaryWorkspace = async (): Promise<void> => {
    if (submitting.current) return;
    setError('');

    if (selectedTemporaryWorkspaceIds.length === 0) {
      setError('Choose at least one project');
      return;
    }

    const submission = beginSubmission();
    if (!submission) return;

    try {
      const response =
        await window.api.createTemporaryWorkspaceWorktreeFromWorkspaces({
          workspaceIds: selectedTemporaryWorkspaceIds,
        });
      if (!isCurrent(submission)) return;
      if ('needsRepair' in response.worktree && response.worktree.needsRepair) {
        await loadProjects();
        if (!isCurrent(submission)) return;
        setError(
          response.worktree.repairIssues
            .map((issue) => issue.message)
            .join('\n'),
        );
        return;
      }
      useProjectsStore.setState((state) => ({
        projects: ensureWorkspaceAvailableInProjects(
          state.projects,
          response.workspace,
        ),
      }));
      const finalized = await registerCreatedWorkspaceWorktree(
        response.workspace.id,
        {
          id: response.worktree.id,
          displayName: response.worktree.displayName,
          branchName: response.worktree.branchName,
          createdAt: response.worktree.createdAt,
          setupPhase: response.worktree.setupPhase ?? 'git-ready',
          ...('trackedBaseBranch' in response.worktree &&
          response.worktree.trackedBaseBranch != null
            ? {
                trackedBaseBranch: response.worktree.trackedBaseBranch,
              }
            : {}),
          ...('trackedRepoBaseBranches' in response.worktree &&
          response.worktree.trackedRepoBaseBranches
            ? {
                trackedRepoBaseBranches:
                  response.worktree.trackedRepoBaseBranches,
              }
            : {}),
        },
        {
          select: false,
        },
      );
      if (!isCurrent(submission)) return;
      if (!finalized) {
        await loadProjects();
        if (!isCurrent(submission)) return;
        setError("Couldn't create the temporary worktree.");
        return;
      }
      void loadProjects({ silent: true });
      await completeWorkspace(response.workspace.id, submission, {
        cowork: false,
        worktreeId: finalized.uuid,
      });
    } catch (cause) {
      const appError = toAppError(resolveClientAppError(cause));
      if (appError && isCurrent(submission))
        setErrorFailure(
          inlineFailure(appError, "Couldn't create the temporary worktree."),
        );
    } finally {
      endSubmission();
    }
  };

  const createFromRepositories = async (
    name: string,
    submission: Submission,
  ): Promise<void> => {
    const paths: string[] = [];
    const pending: ProjectRepository[] = [];
    const keys = new Set(repositories.map(projectRepositoryKey));
    const checkouts = new Set<string>();
    for (const selected of folders) {
      if (!isCurrent(submission)) return;
      const local = await inspectProjectFolder(selected);
      if (!isCurrent(submission)) return;
      const key = checkoutKey(local);
      if (
        checkouts.has(key) ||
        (local.repositoryKey && keys.has(local.repositoryKey))
      ) {
        setError('This repository is already attached.');
        return;
      }
      checkouts.add(key);
      if (local.repositoryKey) keys.add(local.repositoryKey);
      const check = await window.api.checkAddWorkspaceFromFolder({
        repoPath: local.path,
      });
      if (
        (check.status === 'already-tracked' &&
          check.owner !== null &&
          check.owner.organizationId.toLowerCase() !==
            organizationId?.toLowerCase()) ||
        (await findRepositoryOwner({ path: local.path }))
      ) {
        setError(
          'This folder belongs to an organization. Add it separately to review ownership.',
        );
        return;
      }
      paths.push(local.path);
    }
    for (const repo of repositories) {
      if (!isCurrent(submission)) return;
      const owner = await findRepositoryOwner({ remoteUrl: repo.url });
      if (owner) {
        setError(
          `Add ${repo.name} separately to review ownership by ${owner.organizationName}.`,
        );
        return;
      }
      const existing = copies.get(repo.url);
      if (existing) {
        const key = checkoutKey(await window.api.addLocalRepo(existing));
        if (!isCurrent(submission)) return;
        if (checkouts.has(key)) {
          setError('This repository is already attached.');
          return;
        }
        checkouts.add(key);
        paths.push(existing);
        continue;
      }
      if (!newCopies.has(repo.url)) {
        const probe = await window.api.probeCloneDestination({
          remoteUrl: repo.url,
          destinationDir,
        });
        if (probe.reusablePath) {
          const key = checkoutKey(
            await window.api.addLocalRepo(probe.reusablePath),
          );
          if (!isCurrent(submission)) return;
          if (checkouts.has(key)) {
            setError('This repository is already attached.');
            return;
          }
          setReuseClonePrompt({
            remoteUrl: repo.url,
            destinationDir,
            reusablePath: probe.reusablePath,
          });
          return;
        }
      }
      pending.push(repo);
    }
    if (!isCurrent(submission)) return;
    if (context?.kind === 'organization') {
      const eligibility = await window.api.orgProjects
        .checkRepositories({
          organizationId: context.organizationId,
          repoPaths: paths,
          remoteUrls: pending.map((repo) => repo.url),
        })
        .catch((cause: unknown) => {
          reportClientAppError(cause);
          return null;
        });
      if (!isCurrent(submission)) return;
      if (eligibility?.kind !== 'checked') {
        setError(orgRepositoryCheckFailedText(organizationName));
        return;
      }
      const candidates = [
        ...paths.map((path) => ({
          key: path,
          name: path.split(/[\\/]/).pop() || 'Repository',
        })),
        ...pending.map((repo) => ({ key: repo.url, name: repo.name })),
      ];
      const refused = candidates.filter(
        ({ key }) => eligibility.repositories[key] === 'outside',
      );
      if (refused.length) {
        setError(
          orgOutsideRepositoriesText(
            refused.map((row) => row.name),
            eligibility.organizationName,
          ),
        );
        return;
      }
      if (candidates.some(({ key }) => !eligibility.repositories[key])) {
        setError(orgRepositoryCheckFailedText(organizationName));
        return;
      }
    }
    if (pending.length) startBackgroundClone();
    for (const repo of pending) {
      if (!isCurrent(submission)) return;
      setActiveUrl(repo.url);
      try {
        const copy = await window.api.addRemoteRepo({
          remoteUrl: repo.url,
          destinationDir,
        });
        paths.push(copy.path);
        setCopies((prev) => new Map(prev).set(repo.url, copy.path));
      } catch (cause) {
        reportClientAppError(cause);
        setFailedUrl(repo.url);
        setError(REPOSITORY_CLONE_FAILURE_MESSAGE);
        return;
      } finally {
        setActiveUrl(undefined);
      }
    }
    if (!isCurrent(submission)) return;
    if (inOrganization) {
      await runOrgCreate(
        {
          source: 'create',
          kind: 'multi-repo',
          name,
          privateMemory: privateMemoryDraft,
          repoPaths: paths,
          folderPath: null,
          linked: false,
          blueprint: null,
          organizationProjectId: null,
          localWorkspaceId: null,
        },
        submission,
      );
      return;
    }
    const id = await createWorkspace(name, privateMemorySelected);
    await attachRepositories(id, paths, submission);
  };

  const attachRepositories = async (
    id: string,
    paths: readonly string[],
    submission: Submission,
  ): Promise<void> => {
    let openSettings = false;
    try {
      for (const path of paths) await attachRepo(id, path, false);
    } catch (cause) {
      reportClientAppError(cause);
      addToast(
        'Project created. Some repositories couldn’t be attached. Add them in project settings.',
        'warning',
        undefined,
        isBackgroundClone()
          ? {
              forceInApp: true,
              action: {
                label: 'Open repositories',
                onClick: (): void =>
                  useNavigationStore.getState().openWorkspaceSettings({
                    workspaceId: id,
                    initialTab: 'repositories',
                  }),
              },
            }
          : undefined,
      );
      openSettings = true;
    }
    const options = { cowork: false, openSettings };
    if (inOrganization) await completeWorkspace(id, submission, options);
    else await finishWorkspace(id, submission, options);
  };

  const handleCreateWorkspace = async (): Promise<void> => {
    if (submitting.current) return;
    setError('');

    if (
      inOrganization &&
      (!orgCreateAvailable || (repositories.length && !orgCodeAvailable))
    )
      return;
    if (orgRetrying && orgResume?.source === 'create') {
      await handleCreateOrgProject();
      return;
    }
    if (projectForm && inOrganization && orgFolder) {
      await handleAddOrgFolder();
      return;
    }

    if (temporary) {
      await handleCreateTemporaryWorkspace();
      return;
    }

    if (projectForm) {
      if (repositories.length && !destinationDir.trim()) {
        setError('Choose a folder to download to.');
        return;
      }
      trackAddProjectMethodClick(
        repositories.length ? 'remote' : folder ? 'existing' : 'create',
      );
      if (!batch && folder) {
        await handleExistingFolder(() => Promise.resolve(folder));
        return;
      }
      if (!batch && repositories.length) {
        const repo = repositories[0];
        const path = copies.get(repo.url);
        if (path) {
          await handleExistingFolder(() =>
            Promise.resolve({ path, name: repo.name }),
          );
        } else {
          await handleCloneRemote(repo.url);
        }
        return;
      }
    }
    if (inOrganization && !batch) {
      await handleCreateOrgProject();
      return;
    }
    const name = workspaceName.trim();
    if (!name) {
      setError('Project name is required');
      return;
    }

    const submission = beginSubmission();
    if (!submission) return;

    try {
      if (batch) {
        setFailedUrl(undefined);
        await createFromRepositories(name, submission);
      } else if (gitSetup === 'configure') {
        const createdWorkspaceId = await createWorkspace(
          name,
          privateMemorySelected,
        );
        await finishWorkspace(createdWorkspaceId, submission, {
          cowork: false,
          openSettings: true,
        });
      } else if (gitSetup === 'none') {
        const seeded = selectedSharedTemplate
          ? await createChatProjectFromSharedTemplate(
              selectedSharedTemplate,
              name,
            )
          : selectedBlueprint
            ? await createChatProjectFromBlueprint(selectedBlueprint, name)
            : null;
        let coworkSubmissionId: string | undefined;
        if (!seeded) {
          if (coworkCreateSubmissionRef.current?.name !== name) {
            coworkCreateSubmissionRef.current = {
              name,
              id: crypto.randomUUID(),
            };
          }
          coworkSubmissionId = coworkCreateSubmissionRef.current.id;
        }
        const project = seeded
          ? seeded.project
          : await createChatProject(name, coworkSubmissionId);
        coworkCreateSubmissionRef.current = null;
        projectCreated.current = true;
        if (!isCurrent(submission)) return;
        await loadProjects({ silent: true });
        const unresolvedRefCount = seeded ? seeded.unresolvedRefs.length : 0;
        await finishWorkspace(
          project.id,
          submission,
          { cowork: true },
          unresolvedRefCount > 0
            ? (): void => {
                addToast(
                  formatUnresolvedCapabilitiesNotice(unresolvedRefCount),
                  'warning',
                  undefined,
                  {
                    category: 'Chat',
                    forceInApp: true,
                    title: 'Project added',
                  },
                );
              }
            : undefined,
        );
      } else {
        const createdWorkspaceId = await initLocalRepo(name);
        await finishWorkspace(createdWorkspaceId, submission, {
          cowork: false,
        });
      }
    } catch (cause) {
      if (
        batch &&
        isCurrent(submission) &&
        resolveIpcOperationFailure(cause)?.code ===
          'core.workspace.localRepository.notGitRepository'
      ) {
        setError('To combine sources, choose folders that use Git.');
        return;
      }
      const appError = toAppError(resolveClientAppError(cause));
      if (appError && isCurrent(submission))
        setErrorFailure(
          inlineFailure(appError, "Couldn't create the project."),
        );
    } finally {
      endSubmission();
    }
  };

  const remoteTargetUrl = normalizeRepositoryCloneUrl(
    remoteSource === 'github' ? (selectedRepo?.cloneUrl ?? '') : remoteUrl,
  );
  const orgFolderForMode =
    !inOrganization || orgFolder === null
      ? null
      : projectForm ||
          (mode === 'existing' && orgFolderOrigin.source === 'existing')
        ? orgFolder
        : mode === 'remote' &&
            orgFolderOrigin.source === 'remote' &&
            orgFolderOrigin.remoteUrl === remoteTargetUrl &&
            orgFolderOrigin.destinationDir === destinationDir.trim()
          ? orgFolder
          : null;
  const orgFolderLinked =
    orgFolderForMode !== null && orgLinkedProject !== null;
  const orgCloneRechecking =
    orgCloneRecheck !== null && orgFolderCheck?.status === 'checking';
  const orgCloneRefusedInspection =
    orgFolderInspection?.kind === 'refused'
      ? orgFolderInspection
      : orgCloneRechecking
        ? orgCloneRecheck
        : null;
  const orgCloneRefusal =
    (mode === 'remote' ||
      (projectForm && orgFolderOrigin.source === 'remote')) &&
    orgFolderForMode !== null &&
    !orgRetrying
      ? orgCloneRefusedInspection
      : null;
  const orgCloneRefusalNotice =
    reuseClonePrompt === null && orgOwnerNudge?.pending.kind !== 'remote'
      ? orgCloneRefusal
      : null;
  const orgFolderOutcome =
    orgFolderForMode === null ? null : (
      <Stack gap="inline">
        {!projectForm && (
          <ChosenFolderPath
            path={orgFolderForMode.path}
            testId="add-workspace-org-folder-path"
            {...(mode === 'existing'
              ? {
                  onChange: (): void => void handleBrowseExisting(),
                  changeDisabled: isSubmitting || orgRetrying,
                }
              : {})}
          />
        )}
        {orgFolderCheck !== null && orgCloneRefusal === null && (
          <OrgFolderOutcome
            organizationName={organizationName}
            folderCheck={orgFolderCheck}
            personalProjectName={
              (orgFolderInspection?.kind === 'code' ||
                orgFolderInspection?.kind === 'multi-repo') &&
              orgFolderInspection.personalWorkspaceId !== undefined
                ? (projects.find(
                    (project): boolean =>
                      project.id === orgFolderInspection.personalWorkspaceId,
                  )?.name ?? null)
                : null
            }
          />
        )}
      </Stack>
    );
  const orgFolderAddButton =
    orgFolderForMode !== null && orgFolderAddOffered ? (
      <Button
        variant="primary"
        size="sm"
        data-testid={
          orgRetrying
            ? 'add-workspace-org-retry'
            : 'add-workspace-org-folder-add'
        }
        onClick={() => void handleAddOrgFolder()}
        disabled={isSubmitting || orgErrorShown?.kind === 'limit-reached'}
      >
        {isSubmitting
          ? orgRetrying
            ? 'Setting up…'
            : 'Adding…'
          : orgRetrying || failedUrl
            ? 'Try again'
            : 'Add project'}
      </Button>
    ) : null;

  const formLocked = isSubmitting || privateMemoryPending !== null;
  const privateMemoryField =
    inOrganization && (mode === 'catalog' || orgFolderLinked) ? null : (
      <PrivateMemoryInlineToggle
        checked={privateMemoryDraft}
        onChange={setPrivateMemoryDraft}
        disabled={orgRetrying || formLocked}
        dataTestId="add-workspace-private-memory"
      />
    );
  const scopeName = inOrganization ? organizationName : 'Personal';
  const existingFolderPending =
    orgFolderForMode !== null ||
    existingNudgeFolder !== null ||
    orgConflict !== null;

  if (mode === 'catalog' && context?.kind === 'organization') {
    return (
      <OrgProjectChooser
        anchor={sidebarAnchor}
        key={JSON.stringify([
          context.organizationId,
          catalogHandoff?.projectId,
        ])}
        initialProjectId={catalogHandoff?.projectId}
        organizationName={organizationName}
        dataTestId="add-workspace-modal"
        onClose={dismiss}
        onCreate={orgCreateAvailable ? () => selectMode('create') : undefined}
      >
        {(selection) => (
          <AddOrgProjectCatalog
            selection={
              catalogHandoff
                ? { ...selection, cancel: () => setCatalogHandoff(null) }
                : selection
            }
            context={context}
            organization={organization}
            session={orgCatalogSession}
            onClose={onClose}
            onAddActivityChange={(delta): void => {
              catalogAddsInFlight.current += delta;
            }}
            {...(catalogHandoff === null
              ? {}
              : {
                  initialAddProjectId: catalogHandoff.projectId,
                  claimInitialAdd: (): boolean => {
                    if (catalogHandoffClaimed.current) return false;
                    catalogHandoffClaimed.current = true;
                    return true;
                  },
                  initialDestination: catalogHandoff.destinationDir,
                })}
          />
        )}
      </OrgProjectChooser>
    );
  }
  const stepTitle = temporary
    ? 'Combine projects'
    : emptyMultiRepo
      ? 'New multi-repo project'
      : emptyGitRepo
        ? 'New Git project'
        : naming
          ? inOrganization
            ? `New project in ${organizationName}`
            : 'New project'
          : mode === 'existing'
            ? 'Use a folder'
            : mode === 'remote'
              ? 'Clone a repository'
              : undefined;
  const canCreate =
    !formLocked &&
    (!inOrganization || orgCreateAvailable) &&
    (!orgFolderForMode || orgFolderAddOffered) &&
    !browsingExisting &&
    !picking &&
    (!projectForm ||
      (!remoteUrl.trim() &&
        !reuseClonePrompt &&
        !orgOwnerNudge &&
        !orgConflict)) &&
    orgErrorShown?.kind !== 'limit-reached' &&
    (temporary
      ? selectedTemporaryWorkspaceIds.length > 0
      : workspaceName.trim().length > 0);
  const cloneNotice = reuseClonePrompt ? (
    <Notice
      intent="attention"
      data-testid="add-workspace-reuse-clone"
      title="This repository is already cloned here."
      actionsPlacement="below"
      actions={
        <>
          <NoticeButton
            data-testid="add-workspace-reuse-clone-new"
            disabled={isSubmitting}
            onClick={() => {
              setReuseChoice('new');
              void handleCloneNewCopy();
            }}
          >
            {isSubmitting && !browsingCloneDir && reuseChoice === 'new'
              ? 'Cloning…'
              : 'Create a new copy'}
          </NoticeButton>
          <NoticeButton
            variant="primary"
            data-testid="add-workspace-reuse-clone-existing"
            disabled={isSubmitting}
            onClick={() => {
              setReuseChoice('existing');
              void handleReuseExistingClone();
            }}
          >
            {isSubmitting && !browsingCloneDir && reuseChoice === 'existing'
              ? 'Adding…'
              : 'Use this copy'}
          </NoticeButton>
        </>
      }
    >
      <span
        className={`break-all font-mono text-xs ${POSTHOG_REPLAY_BLOCK_CLASS}`}
      >
        {reuseClonePrompt.reusablePath}
      </span>
    </Notice>
  ) : orgOwnerNudge?.pending.kind === 'remote' ? (
    ownerNudgeNotice
  ) : null;
  const createFormId = 'add-workspace-create-form';
  const footerMemory = temporary ? null : privateMemoryField;
  const createFooter = (
    <Inline className="w-full" justify={footerMemory ? 'between' : 'end'} wrap>
      {footerMemory}
      <Inline className="ml-auto">
        <Button
          type="button"
          variant="secondary"
          size="compact"
          disabled={isSubmitting && !jobId}
          onClick={() => {
            if (jobId)
              void window.api.cancelCloneJob(jobId).catch(reportClientAppError);
            else dismiss();
          }}
        >
          Cancel
        </Button>
        <Button
          type="submit"
          form={createFormId}
          variant="primary"
          size="compact"
          data-testid={
            orgRetrying
              ? 'add-workspace-org-retry'
              : 'add-workspace-create-submit'
          }
          disabled={!canCreate}
        >
          {activeUrl
            ? 'Cloning…'
            : isSubmitting
              ? orgRetrying
                ? 'Setting up…'
                : 'Creating…'
              : orgRetrying || failedUrl
                ? 'Try again'
                : orgFolderLinked
                  ? 'Add project'
                  : temporary
                    ? 'Create worktree'
                    : 'Create project'}
        </Button>
      </Inline>
    </Inline>
  );

  const form = (
    <>
      {privateMemoryPending !== null && (
        <div>
          <Notice
            intent="attention"
            data-testid="add-workspace-private-memory-failed"
            actions={
              <NoticeButton
                variant="primary"
                data-testid="add-workspace-private-memory-retry"
                disabled={isSubmitting}
                onClick={() => void handleRetryPrivateMemory()}
              >
                {isSubmitting ? 'Saving…' : 'Try again'}
              </NoticeButton>
            }
          >
            The project was added, but Private memory isn&apos;t on yet. Try
            again before you open it.
          </Notice>
        </div>
      )}
      <fieldset
        disabled={
          formLocked || (projectForm && (orgRetrying || browsingExisting))
        }
        className="flex min-h-0 min-w-0 flex-col gap-4 text-s"
        data-testid="add-workspace-drop-target"
        onDragOver={handleFolderDragOver}
        onDragLeave={handleFolderDragLeave}
        onDrop={handleFolderDrop}
      >
        {contextChanged && (
          <Notice data-testid="add-workspace-context-changed">
            {`You're now in ${scopeName}, so this form was cleared.`}
          </Notice>
        )}
        {inOrganization && (
          <OrgProjectOwnershipNotice
            organizationName={organizationName}
            requiresActivitySharing={orgRequiresActivitySharing}
          />
        )}
        {orgErrorShown !== null && (
          <OrgProjectCreateErrorNotice error={orgErrorShown} />
        )}

        {(mode === 'existing' ||
          (!inOrganization && projectForm && existingFolderPending)) && (
          <Stack gap="item" data-testid="add-workspace-existing-panel">
            {inOrganization && !orgCodeAvailable && (
              <p
                className="text-xs fg-secondary"
                data-testid="add-workspace-existing-description"
              >
                Your files stay where they are. Git features aren’t available
                for this folder.
              </p>
            )}
            {mode === 'existing' &&
              !inOrganization &&
              navigationMode === 'work' && (
                <p
                  className="text-xs fg-secondary"
                  data-testid="add-workspace-existing-description"
                >
                  Your files stay where they are.
                </p>
              )}
            {!existingFolderPending && (
              <Surface
                variant="dashed"
                selected={Boolean(folderDrag)}
                data-testid="add-workspace-folder-drop"
                data-drag-active={folderDrag ? true : undefined}
              >
                <div className="flex flex-col items-center justify-center gap-3 px-4 py-8 text-center">
                  <p className="text-s fg-secondary">
                    Drop a folder here, or choose one from this computer
                  </p>
                  <Button
                    variant="secondary"
                    size="sm"
                    data-testid="add-workspace-choose-folder"
                    onClick={() => void handleBrowseExisting()}
                    disabled={isSubmitting || orgRetrying}
                  >
                    <FolderIcon className="shrink-0" />
                    {browsingExisting
                      ? 'Opening…'
                      : isSubmitting
                        ? 'Adding…'
                        : 'Choose folder'}
                  </Button>
                </div>
              </Surface>
            )}
            {!inOrganization && orgConflict !== null && (
              <OrgFolderConflictNotice
                resolution={conflictResolution}
                switchFailedOrganizationName={
                  orgConflict.switchFailed &&
                  (conflictResolution?.status === 'ready' ||
                    conflictResolution?.status === 'unfinished')
                    ? conflictResolution.organizationName
                    : null
                }
                busy={isSubmitting}
                onOpen={() => void handleOrgConflictAction()}
                onRetry={() => void handleOrgConflictRetry()}
                onChooseAnother={() =>
                  void (projectForm ? chooseFolder() : handleBrowseExisting())
                }
              />
            )}
            {orgFolderOutcome}
            {existingNudgeFolder !== null && (
              <>
                {!projectForm && (
                  <ChosenFolderPath
                    path={existingNudgeFolder.path}
                    testId="add-workspace-org-owner-folder-path"
                    onChange={() => void handleBrowseExisting()}
                    changeDisabled={isSubmitting}
                  />
                )}
                {ownerNudgeNotice}
              </>
            )}
            {orgConflict === null &&
              existingNudgeFolder === null &&
              (privateMemoryField !== null || orgFolderAddButton !== null) && (
                <div className="flex items-center justify-between gap-4">
                  {privateMemoryField ?? <span />}
                  {orgFolderAddButton}
                </div>
              )}
          </Stack>
        )}

        {mode === 'remote' && (
          <Stack data-testid="add-workspace-remote-panel" gap="item">
            {canListRepos && (
              <SegmentedControl
                label="Source"
                width="content"
                value={remoteSource}
                onChange={handleRemoteSourceSelect}
                dataTestId="add-workspace-remote-source"
                options={[
                  {
                    value: 'github',
                    label: 'GitHub',
                    dataTestId: 'add-workspace-remote-source-github',
                  },
                  {
                    value: 'url',
                    label: 'URL',
                    dataTestId: 'add-workspace-remote-source-url',
                  },
                ]}
              />
            )}

            {remoteSource === 'github' && canListRepos ? (
              <GitHubRepoPicker
                repos={filteredRepos}
                totalCount={repos?.length ?? 0}
                loading={repoFetchState === 'loading'}
                error={reposError}
                search={repoSearch}
                onSearchChange={setRepoSearch}
                selectedFullName={selectedRepoFullName}
                onSelect={setSelectedRepoFullName}
                onRetry={() => setRepoFetchState('idle')}
                testId="add-workspace-github-repo-list"
              />
            ) : (
              <FormField
                label="Repository URL"
                id="add-workspace-remote-url-input"
              >
                <TextInput
                  id="add-workspace-remote-url-input"
                  data-testid="add-workspace-remote-url-input"
                  value={remoteUrl}
                  onChange={(event) => setRemoteUrl(event.target.value)}
                  placeholder="https://github.com/org/repo.git"
                />
              </FormField>
            )}

            <ChosenFolderPath
              label="Downloads to"
              path={destinationDir}
              testId="add-workspace-clone-destination"
              onChange={() => void handleBrowseCloneDir()}
              changeDisabled={isSubmitting}
              changeTestId="add-workspace-clone-destination-change"
              changeLabel="Change download folder"
            />

            {orgFolderOutcome}

            {cloneNotice ??
              (orgCloneRefusal !== null ? null : (
                <div className="flex items-center justify-between gap-4">
                  {privateMemoryField ?? <span />}
                  {orgFolderAddButton ?? (
                    <Button
                      variant="primary"
                      size="sm"
                      data-testid="add-workspace-clone-submit"
                      onClick={() => void handleCloneRemote()}
                      disabled={
                        isSubmitting ||
                        (remoteSource === 'github' && !selectedRepoFullName)
                      }
                    >
                      {isSubmitting && !browsingCloneDir
                        ? 'Cloning…'
                        : 'Clone and add'}
                    </Button>
                  )}
                </div>
              ))}
          </Stack>
        )}

        {(naming || temporary) && (
          <form
            id={createFormId}
            onSubmit={(event) => {
              event.preventDefault();
              if (canCreate) void handleCreateWorkspace();
            }}
          >
            {temporary ? (
              <Stack gap="item">
                <p className="text-s text-pretty fg-secondary">
                  Work across existing projects. The temporary project is
                  removed when you delete its last worktree.
                </p>
                <WorkspaceMultiSelectPicker
                  options={temporaryWorkspaceOptions}
                  selectedWorkspaceIds={selectedTemporaryWorkspaceIds}
                  onToggleWorkspace={handleToggleTemporaryWorkspace}
                  searchQuery={temporaryWorkspaceSearch}
                  onSearchQueryChange={setTemporaryWorkspaceSearch}
                  label="Projects"
                  emptyMessage="No matching projects"
                  testIdPrefix="add-temporary-workspace-picker"
                />
              </Stack>
            ) : (
              <Stack gap="group">
                <ProjectNameInput
                  id="add-workspace-name-input"
                  testId="add-workspace-name-input"
                  value={
                    orgFolderLinked
                      ? orgLinkedProject.projectName
                      : workspaceName
                  }
                  disabled={orgFolderLinked || orgRetrying || formLocked}
                  color={
                    PROJECT_COLORS[projects.length % PROJECT_COLORS.length]
                  }
                  appearance={projectForm ? appearance : undefined}
                  onAppearanceChange={projectForm ? setAppearance : undefined}
                  maxLength={
                    inOrganization
                      ? 256
                      : projectForm && !hasSources
                        ? 512
                        : undefined
                  }
                  onChange={(name) => {
                    coworkCreateSubmissionRef.current = null;
                    setWorkspaceName(name);
                    if (
                      orgError?.source === 'create' &&
                      orgError.error.kind === 'failed'
                    )
                      setOrgError(null);
                  }}
                />
                {showAttachments && (
                  <>
                    <ProjectFolderField
                      folders={folders}
                      canAddMore={canAddMoreFolders}
                      requiresGit={repositories.length > 0}
                      disabled={
                        creatingGit ||
                        browsingExisting ||
                        browsingCloneDir ||
                        formLocked
                      }
                      drag={folderDrag}
                      rejection={folderRejection}
                      choose={() => void chooseFolder()}
                      remove={(path) =>
                        changeSources(
                          folders.filter((item) => item.path !== path),
                          repositories,
                        )
                      }
                    />
                    {canUseRepositories ? (
                      <ProjectRepositoryInput
                        id="add-workspace-remote-url-input"
                        label="Git"
                        localGit={
                          showGitTabs
                            ? {
                                selected: creatingGit,
                                plainFolder,
                                gitCheckFailed: Boolean(folder?.gitCheckFailed),
                                hasSources,
                                onChange: selectLocalGit,
                              }
                            : undefined
                        }
                        value={remoteUrl}
                        placeholder={
                          repositories.length
                            ? 'Paste a Git URL to add another repo'
                            : undefined
                        }
                        disabled={formLocked || plainFolder}
                        onChange={(value) => {
                          setError('');
                          setRemoteUrl(value);
                        }}
                        onAdd={() => addUrl(remoteUrl)}
                        browseTestId="add-workspace-browse-repositories"
                        onBrowse={
                          canListRepos || browseProjects
                            ? openRepositoryPicker
                            : undefined
                        }
                      >
                        <ProjectRepositoryRows
                          disabled={formLocked || browsingExisting}
                          repositories={repositories}
                          clone={{
                            completed: Array.from(copies.keys()),
                            active: activeUrl,
                            failed: failedUrl,
                            percent,
                          }}
                          remove={(url) =>
                            changeSources(
                              folders,
                              repositories.filter((repo) => repo.url !== url),
                            )
                          }
                          retry={() => {
                            if (canCreate) void handleCreateWorkspace();
                          }}
                          destination={destinationDir}
                          chooseDestination={() => void handleBrowseCloneDir()}
                        />
                      </ProjectRepositoryInput>
                    ) : (
                      folder && (
                        <p className="text-xs fg-secondary">
                          Your files stay where they are. Git features aren’t
                          available for this folder.
                        </p>
                      )
                    )}
                  </>
                )}
                {emptyMultiRepo && (
                  <p className="text-xs fg-secondary">
                    Add repositories in project settings after you create the
                    project.
                  </p>
                )}
                {!hasSources && !remoteUrl && blueprintPickerVisible && (
                  <BlueprintPicker
                    blueprints={blueprintCatalog.blueprints}
                    sharedTemplates={
                      inOrganization ? [] : blueprintCatalog.sharedTemplates
                    }
                    loading={blueprintCatalog.loading}
                    unavailable={blueprintCatalog.unavailable}
                    selectedExternalId={selectedBlueprintId}
                    onSelect={setSelectedBlueprintId}
                    onRetry={blueprintCatalog.refresh}
                    disabled={isSubmitting || orgRetrying}
                  />
                )}
              </Stack>
            )}
          </form>
        )}

        {projectForm && inOrganization && orgFolderOutcome}
        {projectForm &&
          inOrganization &&
          existingNudgeFolder &&
          ownerNudgeNotice}
        {projectForm && cloneNotice}
        {error && mode === 'remote' && !isBackgroundServiceRefusal(error) ? (
          <RepositoryCloneError
            message={error.error}
            {...(error.details === undefined ? {} : { details: error.details })}
            displayPolicy={rendererAppErrorDisplayPolicy}
            reportAction={(defect): JSX.Element => (
              <DesktopReportThisAction
                error={defect}
                appName={brandText.appName}
              />
            )}
            testId="add-workspace-error"
          />
        ) : (
          <DesktopErrorBanner
            errorSource="add-workspace-error"
            className=""
            error={error?.error}
            details={error?.details}
            blockMessageFromReplay
            testId="add-workspace-error"
          />
        )}
      </fieldset>
      {orgCloneRefusalNotice !== null && (
        <div
          className="min-w-0 text-s"
          onDragOver={handleFolderDragOver}
          onDragLeave={handleFolderDragLeave}
          onDrop={handleFolderDrop}
        >
          <OrgCloneRefusalNotice
            organizationName={organizationName}
            inspection={orgCloneRefusalNotice}
            busy={formLocked || browsingExisting}
            checking={orgCloneRechecking}
            onChooseFolder={() => void handleBrowseCloneDir()}
            onCheckAgain={() => void handleCheckOrgCloneAgain()}
          />
        </div>
      )}
      {picking && (canListRepos || browseProjects) && (
        <AddCloudProjectSetup
          enabled={browseProjects}
          onClose={onClose}
          onWorkspaceCreated={(workspaceId): void =>
            onWorkspaceCreated?.(workspaceId)
          }
          cancel={() => setPicking(false)}
        >
          {(otherComputers) => (
            <ProjectRepositoryPicker
              githubAvailable={canListRepos}
              otherComputers={otherComputers}
              attached={repositories}
              localKeys={localKeys}
              repositories={(repos ?? []).map((repo) => ({
                url: repo.cloneUrl,
                fullName: repo.fullName,
                name: repo.name,
                github: true,
                isPrivate: repo.isPrivate,
              }))}
              loading={
                repoFetchState === 'loading' || repoFetchState === 'idle'
              }
              failed={repoFetchState === 'error'}
              retry={loadGitHubRepos}
              cancel={() => setPicking(false)}
              confirm={confirmRepositories}
            />
          )}
        </AddCloudProjectSetup>
      )}
    </>
  );

  return (
    <AddProjectDialog
      projectForm={naming}
      onClose={dismiss}
      busy={isSubmitting && !preAddPending.current}
      scopeName={scopeName}
      titleId="add-workspace-title"
      dataTestId="add-workspace-modal"
      stepTitle={stepTitle}
      back={
        stepTitle &&
        !naming &&
        !temporary &&
        !preAddPending.current &&
        privateMemoryPending === null &&
        !orgRetrying
          ? {
              testId: 'add-workspace-back',
              onSelect: () => selectMode('create'),
            }
          : undefined
      }
      footer={naming || temporary ? createFooter : undefined}
    >
      <RepositoryImageContext.Provider value={DesktopRepositoryImage}>
        {form}
      </RepositoryImageContext.Provider>
    </AddProjectDialog>
  );
}

export function AddWorkspaceModalHost(): JSX.Element {
  const isOpen = useNavigationStore((state) => state.addWorkspaceModalOpen);
  const sidebarAnchor = useNavigationStore(
    (state) => state.addWorkspaceSidebarAnchor,
  );
  const initialRepoUrl = useNavigationStore(
    (state) => state.addWorkspaceInitialRepoUrl,
  );
  const initialProjectType = useNavigationStore(
    (state) => state.addWorkspaceInitialProjectType,
  );
  const closeAddWorkspaceModal = useNavigationStore(
    (state) => state.closeAddWorkspaceModal,
  );

  const workspaceCreatedRef = useRef(false);
  const prevOpenRef = useRef(isOpen);
  useEffect(() => {
    const wasOpen = prevOpenRef.current;
    prevOpenRef.current = isOpen;
    if (!wasOpen || isOpen) {
      return;
    }
    if (!workspaceCreatedRef.current) {
      useHomeComposerStore.getState().setPendingCreateFromReference(null);
    }
    workspaceCreatedRef.current = false;
  }, [isOpen]);

  const handleWorkspaceCreated = useCallback(
    (workspaceId: string, opts?: { openSettings?: boolean }): void => {
      workspaceCreatedRef.current = true;
      if (opts?.openSettings) {
        openCreatedMultiRepoWorkspaceSettings(workspaceId);
        return;
      }
      recordAutomationCreatedProject(workspaceId);

      navigateAfterRepositoryWorkspaceCreated(workspaceId, { explicit: true });
      void offerCursorRulesReview([{ workspaceId }], 'add-project');
    },
    [],
  );

  return (
    <AddRepoModal
      isOpen={isOpen}
      sidebarAnchor={sidebarAnchor}
      onClose={closeAddWorkspaceModal}
      onWorkspaceCreated={handleWorkspaceCreated}
      initialRepoUrl={initialRepoUrl}
      initialProjectType={initialProjectType}
    />
  );
}
