import {
  useCallback,
  useEffect,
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
import { rendererAppErrorDisplayPolicy } from '@/lib/renderer-app-error';
import { brandText } from '@/lib/brand';
import { inlineFailure, type InlineFailure } from '@/lib/inline-app-error';
import {
  trackAddProjectDialogCancel,
  trackAddProjectDialogOpen,
  trackAddProjectMethodClick,
} from '../../lib/addProjectTelemetry';
import {
  normalizeRepositoryCloneUrl,
  repositoryCloneErrorMessage,
  REPOSITORY_CLONE_FAILURE_MESSAGE,
} from '@canopy/protocol/remote-control/shell';
import { workspaceOwnerMatchesContext } from '@canopy/execution-engine/lib/workspace-owner';
import { PROJECT_COLORS } from '@canopy/protocol/project-colors';
import { canCombineProject, projectRepository } from './projectRepositories';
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

/** `catalog` is the organization's own option; Personal never offers it. */
type AddWorkspaceMode = 'catalog' | 'existing' | 'remote' | 'create';
type GitSetup = 'none' | 'initialize' | 'configure';
type RemoteSource = 'github' | 'url';
type RepoFetchState = 'idle' | 'loading' | 'loaded' | 'error';
/** The option that makes a member's organization project. */
type OrgCreateSource = 'existing' | 'remote' | 'create';

/**
 * Where the organization folder being checked came from: a pick, or a clone
 * (or reused clone) of the Remote option's URL into its destination.
 */
type OrgFolderOrigin =
  | { readonly source: 'existing' }
  | {
      readonly source: 'remote';
      readonly remoteUrl: string;
      readonly destinationDir: string;
    };

/** Preserve controlled recovery outcomes without exposing arbitrary Git diagnostics. */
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

/** The sentence a failure leads with, for surfaces that show only text. */
function failureMessage(failure: InlineFailure): string {
  return typeof failure.error === 'string'
    ? failure.error
    : failure.error.copy.title;
}

/** A write refused while the background service is unavailable (CAN-7137). */
function isBackgroundServiceRefusal(failure: InlineFailure): boolean {
  return (
    typeof failure.error !== 'string' &&
    failure.error.code === 'external.background_service_unavailable'
  );
}

/**
 * An organization create or add failure as the organization notice shows
 * it. A background-service refusal (CAN-7137) keeps its catalog title and
 * description and offers Restart app; anything else leads with one sentence.
 */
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

/**
 * A Remote add's failure. The clone path already rethrows safe clone copy
 * (`remoteWorkspaceFailureMessage`), which leads as it is; anything else
 * leads with the action's own sentence.
 */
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

/** A folder's name from its path, on either platform's separators. */
function folderNameFromPath(path: string): string {
  const parts = path.split(/[\\/]+/).filter((part): boolean => part !== '');
  return parts[parts.length - 1] ?? path;
}

function sharedTemplateSelectionId(externalId: string): string {
  return `shared:${externalId}`;
}

/** One request to create, resume or link a member's organization project. */
interface OrgCreateRequest {
  readonly repoPaths?: readonly string[];
  readonly source: OrgCreateSource;
  readonly kind: OrgCreateProjectKind;
  readonly name: string;
  readonly privateMemory?: boolean;
  /** Existing folder to bind in place; `null` makes a new one. */
  readonly folderPath: string | null;
  /** The folder is bound to a project the organization already had. */
  readonly linked: boolean;
  readonly blueprint: {
    readonly externalId: string;
    readonly contentHash: string;
  } | null;
  /** The project a failed setup already created; resuming never makes another. */
  readonly organizationProjectId: string | null;
  /** Multi-repo: the local project a failed setup already made. */
  readonly localWorkspaceId: string | null;
}

/** An organization that holds the repository the member is about to add. */
type OrgRepositoryOwner = Extract<
  OrgRepositoryOwnerLookup,
  { kind: 'organization' }
>;

/**
 * The create-time nudge (hybrid model): the add the member started, held
 * while the dialog suggests the organization that owns the repository.
 */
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

/** The add continued in the organization after "Add to <organization>". */
type AddWorkspaceHandoff =
  /** Check and add the same folder with the organization's Existing folder. */
  | { readonly kind: 'existing'; readonly folder: RepoSelection }
  /** Add the organization's project for the repository from its catalog. */
  | {
      readonly kind: 'remote';
      readonly projectId: string;
      readonly destinationDir: string;
    };

/**
 * The draft's identity: a context or account change remounts the draft
 * (`AddRepoModalContext`), so nothing typed for one scope lands in another.
 */
function addWorkspaceDraftIdentity(
  accountEpoch: number,
  context: WorkspaceContext | undefined,
): string {
  return `${accountEpoch}:${context === undefined ? 'personal' : serializeWorkspaceContext(context)}`;
}

/**
 * "Add to <organization>" switches the sidebar scope, which remounts the
 * draft. This one-shot seed carries the add across that remount and marks the
 * switch as the member's own, so the new draft continues it instead of saying
 * the context changed. It is keyed by the target draft's identity, so no
 * other scope or account ever consumes it, and the dialog drops it on close.
 * It lives at module scope because the draft that reads it is a new mount;
 * that is safe while each renderer has one Add project dialog
 * (`AddWorkspaceModalHost`), which a second dialog surface would have to
 * revisit.
 */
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

/**
 * Personal → Existing folder picked an organization's checkout (CAN-3648).
 * `resolution` is `null` while the check runs.
 */
interface OrgFolderConflictState {
  readonly conflict: OrgFolderConflict;
  readonly resolution: OrgFolderConflictShown;
  /** A scope switch failed for an ordinary reason; the action stays. */
  readonly switchFailed: boolean;
}

/** How a project this dialog added is opened once it is ready. */
interface CompleteWorkspaceOptions {
  readonly cowork: boolean;
  readonly openSettings?: boolean;
  readonly worktreeId?: string;
}

/**
 * A project that was added while its Private memory choice could not be
 * saved. It stays closed until the save succeeds: Try again only ever targets
 * this project, and never creates another one.
 */
interface PendingPrivateProject {
  readonly workspaceId: string;
  readonly options: CompleteWorkspaceOptions;
  /** Runs once the project has been opened. */
  readonly onOpened?: () => void;
}

/**
 * A chosen folder as a quiet line with its Change action (CAN-3909): the
 * Existing folder pick, and Clone's destination. A path's tail identifies it,
 * so a long one truncates from the left like the catalog's clone folder.
 */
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
  /** Omitted where the folder can't be changed, such as a finished clone. */
  readonly onChange?: () => void;
  readonly changeDisabled?: boolean;
  /** Words before the path, such as `Downloads to`. */
  readonly label?: string;
  readonly changeTestId?: string;
  /** The Change button's accessible name; its visible text is only `Change`. */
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
  /**
   * Optional repo URL to seed the Remote → URL clone flow with when the modal
   * opens (ECW-8121). Used by the Home branch picker's "Add {owner}/{repo} as a
   * workspace…" offer row so the existing local-reuse-or-clone machinery takes
   * over pre-filled. Seeded once on open; later user edits win.
   */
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

/**
 * The message for an organization create that did not finish. `linked` is a
 * folder bound to a project the organization already had: nothing was
 * created, so the setup failure must not say it was.
 */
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

/** What an organization's Existing folder or Remote option adds from a folder. */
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
    // A folder linked to a project the organization already has takes that
    // project's name; any other folder names its project, as in Personal.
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
  // A handoff never outlives the dialog that started it.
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
  // Submission callbacks already stop on an account or scope change. Drop
  // their drafts at the same boundary so the next account never sees them.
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
  // Keep the same keyed form through handoff and recovery. A newly opened
  // dialog has its own draft and can't be closed by the previous submission.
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

interface ProjectDraftProps extends AddRepoModalProps {
  draftId: string;
}

function AddRepoModalContext(props: ProjectDraftProps): JSX.Element {
  // This lifetime survives the intended context draft remount, but ends when
  // the parent closes or removes the dialog.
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
    // A switch the member chose ("Add to <organization>") continues their
    // add in the new scope instead of resetting it.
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
  sidebarAnchor,
  context,
  identity,
  contextChanged = false,
  dialogAlive,
}: ProjectDraftProps & {
  context: WorkspaceContext | undefined;
  /** The draft's identity; a handoff seeded for it is continued on mount. */
  identity?: string;
  contextChanged?: boolean;
  dialogAlive?: { readonly current: boolean };
}): JSX.Element | null {
  const alive = useRef(false);
  const submitting = useRef(false);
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
    if (submitting.current || !alive.current) return null;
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
  // Personal → Existing folder's organization-owned checkout (CAN-3648). Every
  // new pick, option change, retry, or action bumps the request, so a late
  // answer for an older one never lands in the notice.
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
  // A settled notice is also a disclosure surface. Keep its names, action and
  // Advisor identity tied to current access while no submission is running.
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
      // Persist invalidation so restoring cached access cannot restore an old
      // action. Try again (or a new pick) must resolve the binding afresh.
      setOrgConflict({ ...orgConflict, resolution: conflictResolution });
  }, [orgConflict, conflictResolution]);
  const conflictRequest = useRef(0);
  // Set when the member dismisses this dialog; an action that already
  // switched scope then neither closes nor opens anything.
  const dismissed = useRef(false);
  const [orgRequiresActivitySharing, setOrgRequiresActivitySharing] =
    useState(false);
  // The Existing folder option's pick, and its check: the folder decides the
  // kind (CAN-3534), so it is checked before anything is created.
  const [orgFolder, setOrgFolder] = useState<RepoSelection | null>(null);
  const [orgFolderOrigin, setOrgFolderOrigin] = useState<OrgFolderOrigin>({
    source: 'existing',
  });
  const [orgFolderCheck, setOrgFolderCheck] =
    useState<OrgCreateFolderCheck | null>(null);
  // A refused clone's notice stays up while Try again checks it.
  const [orgCloneRecheck, setOrgCloneRecheck] = useState<Extract<
    OrgMemberFolderInspection,
    { kind: 'refused' }
  > | null>(null);
  const [orgError, setOrgError] = useState<{
    readonly source: OrgCreateSource;
    readonly error: AddOrgProjectCreateError;
  } | null>(null);
  // Kept once the project exists in the organization, so Try again only sets
  // up that same project instead of creating a second one.
  const [orgResume, setOrgResume] = useState<OrgCreateRequest | null>(null);
  // The create-time nudge, while it waits for the member's choice.
  const [orgOwnerNudge, setOrgOwnerNudge] = useState<OrgOwnerNudge | null>(
    null,
  );
  // An add handed over from another scope: the catalog project to add, or
  // the folder to check once the organization's options are known.
  const [catalogHandoff, setCatalogHandoff] = useState<{
    readonly projectId: string;
    readonly destinationDir: string;
  } | null>(null);
  // The chooser remounts its catalog when switching between list and review.
  // Only the owning dialog can claim a handed-over clone exactly once.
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
  // Both entry points use the same draft. The selected scope owns every add.
  const inOrganization = context?.kind === 'organization';
  const {
    pending: eligibilityPending,
    orgCreateAvailable,
    orgCodeAvailable,
  } = useOrgProjectCreationEligibility(isOpen ? organizationId : null);
  // Existing folder adds to Personal, or to an organization that takes
  // member projects.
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
  // The catalog is read for the whole open, shown or not (CAN-3984): a
  // member whose organization has nothing to add yet goes straight to an
  // option that can add something, and keeps it for this open even if the
  // catalog fills in meanwhile. Owners, admins, and an unresolved role keep
  // the catalog, as does a member with nothing else to choose.
  const orgCatalogSession = useOrgCatalogSession(
    context?.kind === 'organization' && isOpen ? context : null,
  );
  const catalogWithheld = useOrgProjectCatalogWithheld({
    sessionKey: inOrganization && isOpen ? (identity ?? null) : null,
    knownEmpty: orgCatalogSession.knownEmpty,
    role: organization?.role,
    otherOptionsAvailable: orgCreateAvailable,
  });
  // CAN-5192: a Personal project from the user's other computers.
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
  // Leave a withheld catalog for the project form; a seeded or chosen option
  // stays. Offering the catalog again later then never takes the form away.
  if (inOrganization && catalogWithheld && selectedMode === 'catalog')
    setMode('create');
  // Read-only members can still add a project from their catalog.
  const mode: AddWorkspaceMode = inOrganization
    ? orgModeAvailable(selectedMode)
      ? selectedMode
      : catalogWithheld
        ? 'create'
        : 'catalog'
    : selectedMode === 'catalog'
      ? 'create'
      : selectedMode;
  // Another option invalidates the folder conflict and any answer in flight.
  useEffect((): void => {
    if (mode === 'existing') return;
    conflictRequest.current += 1;
    setOrgConflict(null);
  }, [mode]);
  // The sidebar's dedicated flows never change the ordinary blank-project default.
  const temporary =
    mode === 'create' && !inOrganization && initialProjectType === 'combine';
  const canUseRepositories = !inOrganization || orgCodeAvailable;
  const emptyGitRepo =
    canUseRepositories && initialProjectType === 'single-repo';
  const emptyMultiRepo =
    canUseRepositories && initialProjectType === 'multi-repo';
  const naming = mode === 'create' && !temporary;
  const projectForm = naming && !emptyGitRepo && !emptyMultiRepo;
  // Imports use the selected source's Git metadata. Only an explicit
  // sidebar action creates an empty repository.
  const gitSetup: GitSetup = emptyMultiRepo
    ? 'configure'
    : emptyGitRepo
      ? 'initialize'
      : 'none';
  const orgFolderInspection =
    orgFolderCheck?.status === 'checked' ? orgFolderCheck.inspection : null;
  // The organization project this folder's repository already belongs to.
  const orgLinkedProject =
    orgFolderInspection?.kind === 'code' && orgFolderInspection.target !== 'new'
      ? orgFolderInspection.target
      : null;
  // What the chosen folder becomes; `null` while unchecked or refused.
  const orgFolderKind =
    orgFolder === null
      ? null
      : resolveOrgFolderProjectKind({
          codeEligible: orgCodeAvailable,
          folderCheck: orgFolderCheck,
        });
  // A project that already exists in the organization locks its option's
  // fields: the only way forward is to finish setting that project up.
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
  // Add project shows once the chosen folder's check allows it, and stays as
  // Try again for a project a failed setup already created.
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

  // A folder dragged over Existing folder's drop area (CAN-3909).
  const [folderDrag, setFolderDrag] = useState<ProjectFolderDrag>();
  const [folderRejection, setFolderRejection] = useState<FolderDropRejection>();
  // Clone's destination picker is open (it locks the form like a submission).
  const [browsingCloneDir, setBrowsingCloneDir] = useState(false);
  // Existing folder's picker is open; a dropped folder never opens one.
  const [browsingExisting, setBrowsingExisting] = useState(false);
  // Which found-clone action is running, so only its button says so.
  const [reuseChoice, setReuseChoice] = useState<'new' | 'existing' | null>(
    null,
  );
  // Curated Blueprints (CAN-2964) seed a new cowork project's instructions and
  // starter prompts in Work mode.
  // Two states (§9.2): `null` is nothing selected and NOTHING is pre-checked,
  // a string is a Blueprint. Not picking one IS the empty project, so there is
  // no separate "explicitly empty" state to keep apart from untouched.
  const blueprintPickerVisible =
    navigationMode === 'work' && naming && gitSetup === 'none';
  const [selectedBlueprintId, setSelectedBlueprintId] = useState<string | null>(
    null,
  );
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
  const [remoteUrl, setRemoteUrl] = useState('');
  const [destinationDir, setDestinationDir] = useState('');
  const [customName, setWorkspaceName] = useState<string>();
  const [appearance, setAppearance] = useState<ProjectAppearance>({});
  const { color } = appearance;
  const [folder, setFolder] = useState<RepoSelection>();
  const [repositories, setRepositories] = useState<ProjectRepository[]>([]);
  const [picking, setPicking] = useState(false);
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
  const hasSources = Boolean(folder || repositories.length);
  const batch = projectForm && repositories.length + (folder ? 1 : 0) > 1;
  const workspaceName =
    customName ?? folder?.name ?? repositories[0]?.name ?? '';
  const showAttachments = projectForm && !selectedBlueprintId;
  const needsDestination =
    mode === 'remote' || (projectForm && repositories.length > 0);

  const [error, setErrorFailure] = useState<InlineFailure | null>(null);
  /** An authored sentence (validation, a known outcome); `''` clears it. */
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
  // Per-submission retry identity for an empty Cowork create (CAN-9912 L6 S2):
  // kept across retries of the same failed submission with the same trimmed
  // name, cleared on success, name change, mode/type change or modal close.
  const coworkCreateSubmissionRef = useRef<{
    name: string;
    id: string;
  } | null>(null);
  // Guards the one-time `initialRepoUrl` seed so it fires once per open and
  // never fights the user's later edits to the URL/source inputs.
  const seededInitialRepoUrlRef = useRef(false);
  const [reuseClonePrompt, setReuseClonePrompt] = useState<{
    remoteUrl: string;
    destinationDir: string;
    reusablePath: string;
  } | null>(null);
  // Private memory (CAN-3562) is off for a Personal create until chosen. An
  // organization's projects inherit the organization's value, so its options
  // never offer a local choice, and a temporary project reuses existing ones.
  const [privateMemoryDraft, setPrivateMemoryDraft] = useState(false);
  const [privateMemoryPending, setPrivateMemoryPending] =
    useState<PendingPrivateProject | null>(null);
  const privateMemorySelected = !inOrganization && privateMemoryDraft;

  const permissions = useGitHubPermissions('any', permissionsRefreshKey);
  const canListRepos = permissions?.canListRepos === true;
  const usesRemoteRepoPicker = mode === 'remote';

  // Closing an ordinary draft unmounts it. Hidden drafts keep their source
  // choices, completed checkouts and recovery state until resumed or dismissed.
  useEffect(() => {
    if (!isOpen) return;
    setPermissionsRefreshKey((key) => key + 1);
  }, [isOpen]);

  // Seed the Remote → URL clone flow from `initialRepoUrl` exactly once per
  // open (ECW-8121). Marking the source manually selected keeps the
  // auto-`github`-source effect from flipping it back. The ref prevents
  // re-seeding over later edits.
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

  // Clear the reuse/clone prompt when the user changes inputs so they are
  // not acting on stale probe data.
  useEffect(() => {
    setReuseClonePrompt(null);
  }, [remoteUrl, destinationDir, selectedRepoFullName, remoteSource, mode]);
  // The nudge is about one pick: a new input withdraws it.
  useEffect((): void => {
    setOrgOwnerNudge(null);
  }, [remoteUrl, destinationDir, selectedRepoFullName, remoteSource, mode]);

  // Switching creation mode or project type starts a fresh Cowork submission.
  useEffect((): void => {
    coworkCreateSubmissionRef.current = null;
  }, [mode, gitSetup, hasSources, selectedBlueprintId]);

  // Continue an add the member handed over from another scope (the
  // create-time nudge's "Add to <organization>"), once.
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
  // The folder is checked once the organization says what it can take.
  useEffect((): void => {
    const folder = existingHandoff.current;
    if (folder === null || organizationId === null || eligibilityPending)
      return;
    existingHandoff.current = null;
    // Only a Code project can be the organization's repository; where the
    // member cannot create one the dialog goes back to the catalog, which
    // lists the organization's project for this repository.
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
      !(picking || (usesRemoteRepoPicker && remoteSource === 'github')) ||
      !canListRepos ||
      repoFetchState !== 'idle'
    ) {
      return;
    }

    loadGitHubRepos();
  }, [
    canListRepos,
    isOpen,
    loadGitHubRepos,
    picking,
    remoteSource,
    repoFetchState,
    usesRemoteRepoPicker,
  ]);

  useEffect(() => {
    if (
      !isOpen ||
      picking ||
      (usesRemoteRepoPicker && remoteSource === 'github' && canListRepos)
    ) {
      return;
    }
    repoFetchRequestRef.current += 1;
    setReposError('');
    setRepoSearch('');
    setSelectedRepoFullName(null);
    if (repoFetchState !== 'loaded') {
      setRepoFetchState('idle');
    }
  }, [
    canListRepos,
    isOpen,
    remoteSource,
    repoFetchState,
    picking,
    usesRemoteRepoPicker,
  ]);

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
  // Wait for the scoped form choice before mounting either dialog body.
  if (!isOpen || eligibilityPending) {
    return null;
  }

  const isBackgroundClone = (): boolean =>
    useProjectCloneDrafts.getState().rows.some((row) => row.id === draftId);

  // Import owns creation; completion owns the context switch and selection.
  // After the intentional switch, only captured callbacks run. Draft state is
  // never updated across the context-key remount.
  const completeWorkspace = async (
    workspaceId: string | null,
    submission: Submission,
    options: CompleteWorkspaceOptions,
  ): Promise<boolean> => {
    if (!isCurrent(submission)) return false;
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
      // Attachment recovery has its own action. Foreground completion can
      // consume an unrelated automation started while the clone was running.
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

  // A failed Private memory save after this dialog is gone has no notice to
  // land in, so it is reported where the user will still see it.
  const reportPrivateMemoryNotApplied = (): void => {
    addToast(
      "Couldn't turn on Private memory for the project you added. Turn it on in the project's settings before you start a chat.",
      'error',
      undefined,
      { forceInApp: true, title: 'Private memory is off' },
    );
  };

  // Opens a Personal project this dialog added. A selected Private memory is
  // saved first, against the project this submission created and no other, so
  // the project never opens (and its first chat never starts) without it. Off
  // writes nothing: a new project is already off, and a folder that was
  // already a project keeps the value it has. If the save fails the project
  // stays in the sidebar, unopened, and the dialog offers to try again.
  const finishWorkspace = async (
    workspaceId: string | null,
    submission: Submission,
    options: CompleteWorkspaceOptions,
    onOpened?: () => void,
  ): Promise<void> => {
    if (workspaceId !== null) projectCreated.current = true;
    // Import can open an existing project. Never overwrite its identity.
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
    // A current desktop host publishes a new clone with this choice already
    // applied. Existing folders and older paired hosts still need the update.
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
        // The pending notice (or the toast below) tells the person; the
        // failure itself is recorded.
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
      // A failed save keeps the notice: the project is still waiting for it.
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

  // Creates, resumes or links a member's organization project, then opens it
  // like the Personal create of the same kind.
  const runOrgCreate = async (
    draft: OrgCreateRequest,
    submission: Submission,
  ): Promise<void> => {
    if (context?.kind !== 'organization') return;
    // A linked project keeps its organization name. Setup retries keep the
    // original request even if the draft has since been remounted.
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
            // A new project opens its settings to add repositories.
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
          // A Code project lands like a Personal repository create: the
          // dialog closes and the caller opens the new project.
          await completeWorkspace(result.localWorkspaceId, submission, {
            cowork: false,
          });
          return;
        }
        if (result.code === 'refused') {
          // Main checks the folder again at create time. With a folder the
          // refusal replaces its outcome line, which also withdraws Add.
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
        // Creation already succeeded. A stale sidebar is recoverable and must
        // not turn the next click into a second create request.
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

  // An organization's folder pick. A routine outcome is added at once, as in
  // Personal; one that moves a Personal project or links to a project the
  // organization already has waits for the member to confirm it, and a
  // refused folder adds nothing.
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
      // Without the Code capability a folder is attached as Cowork without
      // being checked, as before CAN-3534.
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
      // A check that cannot answer refuses the folder: guessing Cowork would
      // attach a repository without its git features.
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

  // The create-time nudge (hybrid model): the member's organization that
  // holds this repository, other than the scope being added to. Advisory:
  // no organization projects (no scoping context), a failure or an ambiguous answer
  // adds exactly as before.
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
      // Advisory: the add goes ahead as if no other owner were found.
      reportClientAppError(error);
      return null;
    }
  };

  // Existing folder's add in this scope: Personal imports the folder; an
  // organization checks it first.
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

  // Checks whether the organization project behind a conflicting folder can
  // be opened, and shows the answer unless a newer request replaced it.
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

  // A folder from the picker or dropped on the dialog (CAN-3909): both run
  // the same checks before anything is added.
  const handleExistingFolder = async (
    pick: () => Promise<RepoSelection | null>,
  ): Promise<void> => {
    const submission = beginSubmission();
    if (!submission) return;
    preAddPending.current = true;
    // A new pick, even a cancelled one, invalidates the previous notice.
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
      // An already tracked checkout gets its existing conflict flow. A failed
      // check remains advisory; the import is still the final authority.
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
  const changeSources = (
    local: RepoSelection | undefined,
    next: ProjectRepository[],
  ): void => {
    conflictRequest.current += 1;
    setOrgConflict(null);
    resetOrgFolder();
    setReuseClonePrompt(null);
    setOrgOwnerNudge(null);
    setError('');
    setFailedUrl((current) =>
      next.some((repo) => repo.url === current) ? current : undefined,
    );
    if (!customName?.trim()) setWorkspaceName(undefined);
    setFolderRejection(undefined);
    setFolder(local);
    setRepositories(next);
  };
  const addUrl = (input: string): void => {
    const repo = projectRepository(input);
    if (!repo) {
      setError('Enter an HTTPS or SSH repository URL without credentials.');
      return;
    }
    if (
      repositories.some(
        (item) => projectRepositoryKey(item) === projectRepositoryKey(repo),
      )
    ) {
      setError('This repository is already attached.');
      return;
    }
    changeSources(folder, [...repositories, repo]);
    setRemoteUrl('');
  };
  const chooseFolder = async (): Promise<void> => {
    if (browsingExisting || submitting.current) return;
    setFolderRejection(undefined);
    setBrowsingExisting(true);
    try {
      const picked = await browseForRepo();
      if (picked && alive.current) changeSources(picked, repositories);
    } catch (cause) {
      reportClientAppError(cause);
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

  // A folder dropped anywhere on the dialog opens Existing folder (CAN-3909).
  // Other drags, such as text into the URL field, keep their default.
  const isFolderDrag = (event: DragEvent<HTMLElement>): boolean =>
    existingAvailable && event.dataTransfer.types.includes('Files');
  // A drop is a pick, so it waits whenever Choose folder would: while the
  // form is busy, or while an organization folder's setup awaits Try again.
  const folderDropLocked =
    temporary ||
    emptyMultiRepo ||
    isSubmitting ||
    browsingExisting ||
    picking ||
    (projectForm && (!showAttachments || Boolean(folder))) ||
    privateMemoryPending !== null ||
    orgRetrying;

  const handleFolderDragOver = (event: DragEvent<HTMLElement>): void => {
    if (!isFolderDrag(event)) return;
    event.preventDefault();
    // A folder named e.g. "Next.js" can advertise a file MIME type. Keep
    // drop enabled so the actual entry, rather than its extension, decides.
    event.dataTransfer.dropEffect = folderDropLocked ? 'none' : 'copy';
    if (folderDropLocked) return;
    const drag = showAttachments
      ? inspectProjectFolderDrag(event.dataTransfer)
      : 'unknown';
    if (drag !== folderDrag) {
      setFolderRejection(undefined);
      setFolderDrag(drag);
    }
  };

  const handleFolderDragLeave = (event: DragEvent<HTMLElement>): void => {
    // Moving onto a child also fires dragleave; only leaving the dialog counts.
    // Chromium can leave relatedTarget null for file drags, so then the
    // pointer decides.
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
    setFolderDrag(undefined);
    if (folderDropLocked) return;
    // The entry and the file come from the same item, the first file one.
    const item = Array.from(event.dataTransfer.items).find(
      (candidate): boolean => candidate.kind === 'file',
    );
    const file = item?.getAsFile();
    if (!item || !file) return;
    // Only the entry on drop can confirm a directory, regardless of the drag MIME type.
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
      changeSources({ name, path }, repositories);
      return;
    }
    setMode('existing');
    void handleExistingFolder(
      (): Promise<RepoSelection> => Promise.resolve({ name, path }),
    );
  };

  // The organization's Existing folder, continuing a folder handed over from
  // another scope: the same check and add as a pick here.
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
    // Refreshing the conflict only validates access; no project add has begun.
    preAddPending.current = true;
    try {
      await resolveConflict(orgConflict.conflict, submission, true);
    } finally {
      endSubmission();
    }
  };

  // Open (ready) or Show (unfinished). Readiness is checked again first: a
  // changed answer replaces the notice instead of acting on it. After the
  // scope switch this draft remounts, so only captured callbacks and the
  // independent account/context guards decide what happens next.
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
      // Observe the switch itself: returning to the intended organization after
      // an unrelated context change must not revive this old continuation.
      const stopSwitchGuard = useWorkspaceContextStore.subscribe(
        (current, previous): void => {
          if (current.accountEpoch !== accountEpoch) switchSuperseded = true;
          const key = serializeWorkspaceContext(current.state.context);
          if (key === serializeWorkspaceContext(previous.state.context)) return;
          if (key !== `org:${fresh.organizationId}`) switchSuperseded = true;
          // Main broadcasts the committed switch before it answers, and that
          // remounts this draft into the organization's cleared form. Close in
          // the same update so the form never paints while the reply is due.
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
        // An account change or another switch supersedes this one silently;
        // an ordinary failure keeps the action so the member can retry.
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
        // Once this switch closed the dialog, its lifetime no longer applies.
        (!closed && (wasDismissed.current || dialogAlive?.current === false)) ||
        request !== conflictRequest.current ||
        switched.accountEpoch !== accountEpoch ||
        orgProjectsStore.getState().accountEpoch !== catalogEpoch ||
        switched.state.context.kind !== 'organization' ||
        switched.state.context.organizationId !== fresh.organizationId
      )
        return;
      close();
      // Show reveals the organization without selecting its unfinished row.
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
      if (outcome === 'unavailable') addToast('Project not available', 'error');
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
    // Closing before an add begins is cancellation, including during validation.
    // A running add or an already created project is not abandoned.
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

  // Adds the chosen organization folder once the member confirms it, or sets
  // up again the project a failed attempt already created.
  const handleAddOrgFolder = async (): Promise<void> => {
    if (orgFolder === null) return;
    // A confirmed clone resumes with the folder already cloned; nothing is
    // cloned again.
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
          // Starting points seed a Cowork project; a Code project has none.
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
    // These entry points must select the resulting project to resume their
    // originating action, so they keep their existing foreground lifecycle.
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
      // An organization's clone (CAN-3984) only clones; the organization's
      // own create then checks and registers the folder, as Existing folder
      // does. A failed registration leaves the checkout available for retry.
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
        // A cancel request can be refused during finishing. Only the native
        // job snapshots can confirm cancellation and release the draft.
        setFailedUrl(normalizedUrl);
        throw cause;
      } finally {
        setActiveUrl(undefined);
        setJobId(undefined);
      }
      return;
    }
    // A clone that outlives the hand-off delay moves to the sidebar's clone
    // progress pill so a large repository never holds this dialog hostage.
    // Its outcome is then announced by the clone progress dialog; this
    // dialog closes without selecting or navigating. The hand-off happens
    // even if the user already dismissed the dialog, so the clone stays
    // visible and cancellable.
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
          // The clone stays in this dialog instead.
          reportClientAppError(error);
          return false;
        });
      if (handedOff) {
        // The clone outlives this dialog, so the choice made here is saved
        // when the project lands. Nothing opens it automatically.
        void clone.then(
          async (workspaceId): Promise<void> => {
            // A handed-off clone never reaches onWorkspaceCreated, so the
            // Cursor rules offer (CAN-2053) that AddWorkspaceModalHost makes
            // for every other new project is made here when it lands.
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

  // Remote's add: reuse a matching clone at the destination, or clone.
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
        // Nothing is probed or cloned until the member chooses where.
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

  // "Add to <current scope>": exactly the add the member started,
  // without asking again for this pick.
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

  // "Add to <organization>": switch the sidebar scope and continue the same
  // add there. A refused switch keeps this draft and adds nothing.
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
        // A folder is named as the member sees it; a clone's folder name is
        // only decided once it is cloned, so it keeps `owner/name`.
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

  // Checks a refused clone's copy again: nothing is cloned or removed, and
  // the copy is added at most once.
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
    // The picker locks the form, but nothing is cloning yet.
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

  // Validate all sources before writing. Copy first, then register one project,
  // so a failed clone can resume without creating a second project.
  const createFromRepositories = async (
    name: string,
    submission: Submission,
  ): Promise<void> => {
    const paths: string[] = [];
    const pending: ProjectRepository[] = [];
    if (folder) {
      const local = await window.api
        .addLocalRepo(folder.path)
        .catch((cause: unknown) => {
          reportClientAppError(cause);
          return null;
        });
      if (!local) {
        setError(
          'To combine sources, select a Git repository as the source folder.',
        );
        return;
      }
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
      const { remoteUrl: origin } = await window.api.getRemoteUrl({
        repoPath: local.path,
      });
      const source = origin && projectRepository(origin);
      if (
        source &&
        repositories.some(
          (item) => projectRepositoryKey(item) === projectRepositoryKey(source),
        )
      ) {
        setError(
          'The source folder already contains one of the selected repositories.',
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
        paths.push(existing);
        continue;
      }
      if (!newCopies.has(repo.url)) {
        const probe = await window.api.probeCloneDestination({
          remoteUrl: repo.url,
          destinationDir,
        });
        if (probe.reusablePath) {
          if (probe.reusablePath === folder?.path) {
            setError('This repository is already the source folder.');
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
      // Check reused checkouts by their actual origin and new clones by URL.
      // Attachment still enforces the rule if the catalog changes mid-clone.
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
      // Creation is durable. Recover in its settings instead of submitting again.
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
        // After removing a failed source, the last remaining checkout can
        // be imported directly, with the same checks as a picked folder.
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
        // A curated seed is not an install: it stamps
        // `seededFromBlueprintExternalId` and never claims install lineage, so
        // the same Blueprint can start as many projects as the user likes.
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
          // A Blueprint's plugin and skill refs are applied on the way in, and
          // a ref this device cannot resolve is reported, never fatal: the
          // project already landed with everything that did resolve, so this
          // warns after the navigation rather than blocking the create.
          unresolvedRefCount > 0
            ? (): void => {
                // `forceInApp` is exactly the documented case for this meta
                // flag: the modal that started the create is already gone, so
                // without it the only report of a half-applied Blueprint could
                // be suppressed by the in-app master toggle and the user would
                // never learn anything was missing.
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
      const appError = toAppError(resolveClientAppError(cause));
      if (appError && isCurrent(submission))
        setErrorFailure(
          inlineFailure(appError, "Couldn't create the project."),
        );
    } finally {
      endSubmission();
    }
  };

  // The organization folder this option chose or cloned. A clone shows only
  // while the Remote inputs still name it: other inputs clone afresh.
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
  // A refused clone takes the place of Clone and add (CAN-8418).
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
  // The reuse prompt and the owner nudge take the footer first.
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
  // New organization definitions use the same choice, which the server then
  // owns. A linked definition already has its authoritative value.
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
  // The drop area waits for a folder; a chosen one shows its path instead.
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
  const createFooter = (
    <Inline className="w-full" justify={temporary ? 'end' : 'between'} wrap>
      {!temporary ? privateMemoryField : null}
      <Inline>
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
        // A project waiting on its Private memory save locks the form, so the
        // only way forward is to finish that project rather than add another.
        disabled={formLocked || (projectForm && orgRetrying)}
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
            {/* The conflict and the nudge carry their own choices. */}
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
                  {/* A cloned folder waiting on the member, or a set up to try
                    again: finish it rather than clone again. */}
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
                  // Organization names and personal Cowork submissions have
                  // different server limits.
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
                      folder={folder}
                      disabled={browsingExisting || formLocked}
                      drag={folderDrag}
                      rejection={folderRejection}
                      choose={() => void chooseFolder()}
                      remove={() => changeSources(undefined, repositories)}
                    />
                    {canUseRepositories ? (
                      <Stack gap="inline">
                        <ProjectRepositoryInput
                          id="add-workspace-remote-url-input"
                          value={remoteUrl}
                          disabled={formLocked}
                          onChange={(value) => {
                            setError('');
                            setRemoteUrl(value);
                          }}
                          onAdd={() => addUrl(remoteUrl)}
                          browseTestId="add-workspace-browse-repositories"
                          onBrowse={
                            canListRepos || browseProjects
                              ? (): void => {
                                  setPicking(true);
                                }
                              : undefined
                          }
                        />
                        <ProjectRepositoryRows
                          disabled={formLocked}
                          repositories={repositories}
                          clone={{
                            completed: Array.from(copies.keys()),
                            active: activeUrl,
                            failed: failedUrl,
                            percent,
                          }}
                          remove={(url) =>
                            changeSources(
                              folder,
                              repositories.filter((repo) => repo.url !== url),
                            )
                          }
                          retry={() => {
                            if (canCreate) void handleCreateWorkspace();
                          }}
                          destination={destinationDir}
                          chooseDestination={() => void handleBrowseCloneDir()}
                        />
                      </Stack>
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
        {/* A failure can name folders and quote git output. A background
            service refusal (CAN-7137) takes the desktop banner on every
            option, for its Restart app action. */}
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
        // Outside the fieldset: disabling it blurs a focused Try again in
        // Chromium, so busy stands in for the lock.
        <div
          className="min-w-0 text-s"
          onDragOver={handleFolderDragOver}
          onDragLeave={handleFolderDragLeave}
          onDrop={handleFolderDrop}
        >
          <OrgCloneRefusalNotice
            organizationName={organizationName}
            inspection={orgCloneRefusalNotice}
            busy={formLocked}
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
              confirm={(next) => {
                changeSources(folder, next);
                setPicking(false);
              }}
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

/**
 * App-level host for the Add Workspace ({@link AddRepoModal}) flow.
 *
 * Previously the modal was rendered inside `WorktreeManager` (under
 * `MainPage`), so `openAddWorkspaceModal` had to force `activePage: 'main'` to
 * make it visible — which yanked the user off Home (or any other page) before
 * the modal even appeared. Hosting it here, alongside the other App-level
 * modal hosts (`ImportPlanModalHost`, `WatcherModalHost`, …), lets the modal
 * overlay whatever page is active while the underlying page stays put. The
 * `DialogModal` portals itself to `document.body`, so mounting point does not
 * affect stacking.
 *
 * The `onWorkspaceCreated` follow-through mirrors what `WorktreeManager` used
 * to do (multi-repo drafts open workspace settings on their Repositories tab;
 * a fresh empty single-repo workspace auto-creates its first worktree), and
 * additionally selects the new workspace in the Home composer picker so a
 * create-from-Home flow lands on it (Task H1 item 2 picker follow-up).
 */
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

  // Tracks whether a workspace was created during the current open session so
  // the close-transition effect below can distinguish a real creation (the
  // picker's resume effect will consume the `pendingCreateFromReference` stash)
  // from an abandoned modal (the stash must be cleared). Every creation path
  // calls `onClose()` before `onWorkspaceCreated()` synchronously, so this flag
  // is already set by the time the `[isOpen]` effect observes the close.
  const workspaceCreatedRef = useRef(false);
  const prevOpenRef = useRef(isOpen);
  useEffect(() => {
    const wasOpen = prevOpenRef.current;
    prevOpenRef.current = isOpen;
    if (!wasOpen || isOpen) {
      return;
    }
    if (!workspaceCreatedRef.current) {
      // Modal closed without creating a workspace — drop any pending
      // create-from resume handoff so it can never reopen the picker later.
      useHomeComposerStore.getState().setPendingCreateFromReference(null);
    }
    workspaceCreatedRef.current = false;
  }, [isOpen]);

  const handleWorkspaceCreated = useCallback(
    (workspaceId: string, opts?: { openSettings?: boolean }): void => {
      workspaceCreatedRef.current = true;
      if (opts?.openSettings) {
        // Multi-repo draft: route to the workspace settings Repositories tab
        // (which lives under MainPage and legitimately navigates there). The
        // created flag above skips the closed-without-create cleanup of the
        // pending create-from stash that the helper drops.
        openCreatedMultiRepoWorkspaceSettings(workspaceId);
        return;
      }
      recordAutomationCreatedProject(workspaceId);

      // Preselect the new workspace in the Home composer picker regardless of
      // where the add flow was triggered from — harmless off Home, and the
      // required behavior when triggered from the Home picker's
      // "New project" row. The person made it, so it counts as their pick:
      // nothing that finishes later (a first-run import) takes the composer
      // away from it.
      navigateAfterRepositoryWorkspaceCreated(workspaceId, { explicit: true });
      // A repository brought over from Cursor gets its rules review offered
      // right away instead of waiting in Settings (CAN-2053). Clones handed
      // off to the background make the same offer in AddRepoModal instead.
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
