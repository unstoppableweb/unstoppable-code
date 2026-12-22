'use client';

// ---------------------------------------------------------------------------
// Desktop and web share the sidebar project picker and confirmation.
// Hosts provide catalog data, available destinations and setup operations.

import { useMemo, useState, type JSX, type ReactNode } from 'react';
import { Button, EmptyState, ErrorBanner, Notice } from '@canopy/ui-shared';
import {
  AddProjectDialog,
  ConfirmDialog,
  DialogModal,
  Divider,
  Inline,
  PickerOption,
  PickerOptionContent,
  PickerOptionCheck,
  PickerOptionLabel,
  PickerOptionLeading,
  PickerOptionTrailing,
  PickerSearchList,
  Popover,
  ProjectAvatarBadge,
  ProjectRepositorySummary,
  Stack,
  DelayedLoadingPlaceholder,
} from '@canopy/ui-shared/components';
import {
  deriveOrgProjectPlaceholderState,
  isOrgProjectCatalogSetupSupported,
  ORG_PROJECT_STATE_TEXT,
  type OrgProjectPlaceholderState,
  type OrgProjectSummary,
  type OrgProjectSetupProgress,
} from '@canopy/protocol/org-projects';
import { pendingProjectAppearance } from './pendingProjectAppearance';
import { PlusMediumIcon } from '@canopy/ui-shared/icons/AppIcons';
import { REPLAY_MASK_CLASS } from '@canopy/ui-shared/lib/replay-privacy';
import {
  OrgProjectCatalogRowsSkeleton,
  OrgProjectCatalogSetupSkeleton,
} from './org-project-catalog-skeletons';

/** GitHub's last update as a sortable time; unknown sorts last. */
function updatedTime(project: OrgProjectSummary): number {
  const time = Date.parse(project.repository?.updatedAt ?? '');
  return Number.isFinite(time) ? time : Number.NEGATIVE_INFINITY;
}

/**
 * Most recently updated first, as GitHub lists repositories. Ties, including
 * rows GitHub has not dated yet (last), keep the catalog's order.
 */
function byLastUpdate(a: OrgProjectSummary, b: OrgProjectSummary): number {
  const later = updatedTime(b);
  const earlier = updatedTime(a);
  if (later === earlier) return 0;
  return later > earlier ? 1 : -1;
}

/**
 * A project the host already has: a workspace is bound to it or a Personal
 * checkout of its repository is linked to it (the host's ids, CAN-3469). A
 * READY instance is also sufficient for Code, but Cowork must be present in
 * the host's own index: its server instance can become READY before the
 * staged workspace is published.
 */
export function isOrgProjectAdded(
  project: OrgProjectSummary,
  addedProjectIds: ReadonlySet<string>,
): boolean {
  return (
    addedProjectIds.has(project.id) ||
    (project.kind === 'CODE' && project.instance?.state === 'READY')
  );
}

/**
 * Case-insensitive match on the project name and the repository name, never
 * the owner (CAN-3469): every project of one organization usually shares the
 * owner, so matching it made a short query match them all.
 */
function matchesSearch(project: OrgProjectSummary, query: string): boolean {
  if (query === '') return true;
  return [project.name, project.repository?.name ?? ''].some((value): boolean =>
    value.toLowerCase().includes(query),
  );
}

/**
 * Whether a project's own state lets Add run, before the host says whether it
 * can add at all. The row's button and a host that runs Add for the member
 * (the portal's organization owner nudge) share this one rule.
 */
export function isOrgProjectAddAllowed(
  project: OrgProjectSummary,
  stale: boolean,
): boolean {
  if (stale) return false;
  const state = deriveOrgProjectPlaceholderState({
    project,
    snapshotError: null,
  });
  return (
    state === 'ready-to-set-up' ||
    state === 'choose-folder' ||
    state === 'needs-github-access'
  );
}

/** The catalog projects a member can add in this organization. */
export function selectOrgProjectCatalogProjects(
  projects: readonly OrgProjectSummary[],
  organizationId: string,
  addedProjectIds: ReadonlySet<string>,
): OrgProjectSummary[] {
  return projects.filter(
    (project): boolean =>
      project.organizationId === organizationId &&
      project.capabilities.use &&
      project.state === 'ACTIVE' &&
      // The organization's default Chats is provisioned automatically, never
      // added from here.
      project.purpose !== 'default-chats' &&
      // A converted multi-repo project (CAN-3532) cannot be set up from the
      // catalog: it is listed only where the host already has it.
      (isOrgProjectCatalogSetupSupported(project) ||
        isOrgProjectAdded(project, addedProjectIds)),
  );
}

/**
 * What the host knows of the organization's GitHub connection (CAN-3984).
 * `unavailable` is a check that did not succeed, or a host that cannot ask:
 * it is not a confirmed connection, but Choose projects handles setup too.
 */
export type OrgProjectCatalogGithubConnection =
  | 'checking'
  | 'connected'
  | 'not-connected'
  | 'unavailable';

/** A single-repository Code project with a repository can run in the cloud. */
export function isOrgProjectCloudAddSupported(
  project: OrgProjectSummary,
): boolean {
  return (
    project.kind === 'CODE' &&
    project.topology !== 'multi-repo' &&
    project.repository !== null &&
    isOrgProjectCatalogSetupSupported(project)
  );
}

/** A host's cloud copies of catalog projects (REG-3091). */
export interface OrgProjectCatalogCloud {
  /** False while the host cannot take an Add to Cloud (one in flight). */
  readonly available: boolean;
  /** Ids of the projects the host already has a cloud copy of. */
  readonly copies: ReadonlySet<string>;
  readonly onAdd: (project: OrgProjectSummary) => void;
  readonly onOpen: (project: OrgProjectSummary) => void;
}

/** Setup actions an owner or admin gets on an empty catalog (CAN-3984). */
export interface OrgProjectCatalogManagement {
  readonly connection: OrgProjectCatalogGithubConnection;
  readonly onConnectGithub: () => void;
  readonly onChooseProjects: () => void;
}

export interface OrgProjectSelection {
  readonly projectId: string | null;
  readonly select: (projectId: string) => void;
  readonly create: (() => void) | undefined;
  readonly dataTestId: string;
  readonly cancel: () => void;
  readonly close: () => void;
}

// Sidebar opens are anchored. An explicit handoff or a keyboard shortcut
// without a trigger can still browse in the dialog.
export function OrgProjectChooser({
  anchor,
  initialProjectId,
  organizationName,
  onCreate,
  onClose,
  dataTestId,
  children,
}: {
  readonly anchor: HTMLButtonElement | null | undefined;
  readonly initialProjectId?: string | undefined;
  readonly organizationName: string;
  readonly onCreate: (() => void) | undefined;
  readonly onClose: () => void;
  readonly dataTestId: string;
  readonly children: (selection: OrgProjectSelection) => ReactNode;
}): JSX.Element {
  const anchorRef = useMemo(() => ({ current: anchor ?? null }), [anchor]);
  // A handoff already chose its project. Switching from the picker wrapper
  // after setup starts would remount the catalog and lose the in-flight add.
  const [projectId, select] = useState<string | null>(initialProjectId ?? null);
  const catalog = children({
    projectId,
    select,
    dataTestId,
    create: onCreate,
    cancel: () => select(null),
    close: onClose,
  });
  if (projectId) return <>{catalog}</>;
  const title = 'Add project from ' + organizationName;
  if (anchor?.isConnected) {
    return (
      <Popover
        open
        anchorRef={anchorRef}
        width="md"
        inset="flush"
        aria-label={title}
        data-testid="org-project-picker"
        onOpenChange={(open) => {
          if (!open) onClose();
        }}
      >
        {catalog}
      </Popover>
    );
  }
  return (
    <AddProjectDialog
      projectForm
      dataTestId={dataTestId}
      busy={false}
      stepTitle={title}
      onClose={onClose}
    >
      {catalog}
    </AddProjectDialog>
  );
}

export interface OrgProjectCatalogListProps {
  readonly selection: OrgProjectSelection;
  readonly organizationId: string;
  /** Display name for the empty state; `undefined` reads "your organization". */
  readonly organizationName: string | undefined;
  /** The host's catalog, or `undefined` until its first read lands. */
  readonly projects: readonly OrgProjectSummary[] | undefined;
  /** The list is the cached one: rows stay visible, Add is unavailable. */
  readonly stale: boolean;
  /** The member's access to the catalog changed; no rows are shown. */
  readonly unauthorized: boolean;
  readonly onRetry: () => void;
  readonly retrying: boolean;
  /** The open's GitHub re-read failed or ran long (CAN-3489). */
  readonly githubRefreshFailed?: boolean;
  /** The host's failure for the last Add, or '' when there is none. */
  readonly error?: string;
  /** Projects already bound on this device. Cloud copies are tracked separately. */
  readonly addedProjectIds: ReadonlySet<string>;
  /** Awaiting an Add result, before cancellable setup progress takes over. */
  readonly adding?: boolean;
  /** Host readiness, optionally per project when setup capabilities differ. */
  readonly addAvailable: boolean | ((project: OrgProjectSummary) => boolean);
  /**
   * False hides Add and Added: the host has nowhere to set a project up
   * right now (the portal with no paired desktop but with `cloud`). Rows the
   * cloud cannot take then say Desktop only. Defaults to true.
   */
  readonly addOffered?: boolean;
  /** A setup the host is running for this project, shown in place of Add. */
  readonly setupProgress?: Readonly<Record<string, OrgProjectSetupProgress>>;
  readonly onCancelSetup?: (projectId: string) => void;
  /** When supplied, ready repositories can clone directly to this folder. */
  readonly destination?: ReactNode;
  /**
   * Present only for someone who can manage the organization's projects:
   * the empty catalog then offers setup instead of waiting on admins.
   */
  readonly management?: OrgProjectCatalogManagement;
  /** Present only where the host can add projects to the cloud. */
  readonly cloud?: OrgProjectCatalogCloud;
  readonly onAdd: (
    project: OrgProjectSummary,
    state: OrgProjectPlaceholderState,
  ) => void;
}

export function OrgProjectCatalogList({
  selection,
  organizationId,
  organizationName,
  projects: catalog,
  stale,
  unauthorized,
  onRetry,
  retrying,
  githubRefreshFailed = false,
  error = '',
  addedProjectIds,
  adding = false,
  addAvailable,
  addOffered = true,
  setupProgress,
  onCancelSetup,
  destination,
  management,
  cloud,
  onAdd,
}: OrgProjectCatalogListProps): JSX.Element {
  // The picker highlights its first result before the user navigates.
  const [keyboardNavigation, setKeyboardNavigation] = useState(false);
  const projects = selectOrgProjectCatalogProjects(
    catalog ?? [],
    organizationId,
    addedProjectIds,
  );
  const shownProjects = projects.sort(byLastUpdate);
  const rows = [
    ...shownProjects.filter(
      (project) => !isOrgProjectAdded(project, addedProjectIds),
    ),
    ...shownProjects.filter((project) =>
      isOrgProjectAdded(project, addedProjectIds),
    ),
  ];
  const organizationLabel = organizationName ?? 'your organization';
  if (selection.projectId) {
    const project = projects.find(({ id }) => id === selection.projectId);
    if (!project || unauthorized) {
      return (
        <AddProjectDialog
          projectForm
          dataTestId={selection.dataTestId}
          busy={false}
          stepTitle={'Add project from ' + organizationLabel}
          onClose={selection.cancel}
        >
          {!unauthorized && catalog === undefined ? (
            <OrgProjectCatalogRowsSkeleton addLabel="Select" />
          ) : (
            <EmptyState
              title="Project unavailable"
              action={
                <Button
                  size="compact"
                  variant="secondary"
                  onClick={selection.cancel}
                >
                  Browse
                </Button>
              }
            />
          )}
        </AddProjectDialog>
      );
    }
    const state = deriveOrgProjectPlaceholderState({
      project,
      snapshotError: stale ? 'offline' : null,
    });
    const added = isOrgProjectAdded(project, addedProjectIds);
    const setup = setupProgress?.[project.id];
    const running =
      setup?.state === 'claiming' || setup?.state === 'materializing';
    const failed =
      !added && (setup?.state === 'failed' || setup?.state === 'cancelled');
    const canAdd =
      (typeof addAvailable === 'function'
        ? addAvailable(project)
        : addAvailable) && isOrgProjectAddAllowed(project, stale);
    const clone =
      destination && project.repository && state === 'ready-to-set-up';
    const cloudAction =
      cloud && isOrgProjectCloudAddSupported(project) ? cloud : undefined;
    const name = (
      <span
        data-testid="org-project-name"
        className={REPLAY_MASK_CLASS + ' wrap-anywhere'}
      >
        {project.name}
      </span>
    );
    const repositories =
      project.topology === 'multi-repo'
        ? (project.repositories ?? [])
        : project.repository
          ? [project.repository]
          : [];
    // Setup can be stopped after confirmation. Keep its progress and completion
    // on the same compact surface with just the action for the current state.
    if (running || (added && !cloudAction)) {
      return (
        <DialogModal
          variant="confirm"
          dataTestId={selection.dataTestId}
          title={running ? <>Adding “{name}”</> : <>Added “{name}”</>}
          onClose={selection.close}
          trapFocus
          footer={
            <Inline justify="end">
              {running && onCancelSetup ? (
                <Button
                  size="compact"
                  variant="secondary"
                  onClick={() => onCancelSetup(project.id)}
                >
                  Cancel
                </Button>
              ) : (
                <Button
                  size="compact"
                  variant="primary"
                  onClick={selection.close}
                >
                  {running ? 'Close' : 'Done'}
                </Button>
              )}
            </Inline>
          }
        >
          <div className="pt-2">
            <Stack gap="inline">
              {repositories.length > 0 && (
                <ProjectRepositorySummary
                  repositories={repositories}
                  progress={running ? 'running' : 'done'}
                  percent={running ? setup.percent : null}
                />
              )}
              {running && clone && destination}
              {running && setup.percent == null && setup.message && (
                <span role="status" className="text-xs fg-secondary">
                  {setup.message}
                </span>
              )}
              {error && <Notice>{error}</Notice>}
            </Stack>
          </div>
        </DialogModal>
      );
    }

    const openCloud = cloudAction?.copies.has(project.id);
    const offerDesktop = addOffered && !added;
    const addToDesktop = (): void => onAdd(project, state);
    const desktopTestId = 'add-workspace-org-catalog-add-' + project.id;
    const desktopLabel = failed
      ? 'Try again'
      : clone
        ? 'Clone'
        : cloud
          ? 'Add to desktop'
          : 'Add project';
    const title = openCloud ? (
      <>Open “{name}”?</>
    ) : cloudAction && !offerDesktop ? (
      <>Add “{name}” to the cloud?</>
    ) : clone ? (
      <>Clone “{name}”?</>
    ) : (
      <>Add “{name}”?</>
    );
    const repo = project.repository && (
      <span className={REPLAY_MASK_CLASS + ' wrap-anywhere'}>
        {project.repository.owner}/{project.repository.name}
      </span>
    );
    const message = clone ? (
      <>This creates a local copy of {repo}.</>
    ) : openCloud ? (
      <>You already have a cloud copy of {repo}.</>
    ) : cloudAction && offerDesktop ? (
      <>Choose where to add {repo}.</>
    ) : cloudAction ? (
      <>This creates a cloud copy of {repo}.</>
    ) : state !== 'ready-to-set-up' ? (
      ORG_PROJECT_STATE_TEXT[state]
    ) : (
      <>
        This adds the project from{' '}
        <span className={REPLAY_MASK_CLASS}>{organizationLabel}</span> to your
        sidebar.
      </>
    );
    return (
      <ConfirmDialog
        dataTestId={selection.dataTestId}
        title={title}
        message={message}
        errorSource="org-project-add"
        errorMessage={
          failed
            ? setup.message || 'Couldn’t add the project.'
            : error || undefined
        }
        busy={adding}
        onCancel={selection.cancel}
        confirmLabel={
          cloudAction ? (openCloud ? 'Open' : 'Add to Cloud') : desktopLabel
        }
        confirmTestId={
          cloudAction
            ? 'add-workspace-org-catalog-' +
              (openCloud ? 'open-cloud-' : 'add-cloud-') +
              project.id
            : desktopTestId
        }
        confirmDisabled={
          cloudAction
            ? !openCloud && (!cloudAction.available || stale)
            : !offerDesktop || !canAdd
        }
        onConfirm={
          cloudAction
            ? () =>
                openCloud
                  ? cloudAction.onOpen(project)
                  : cloudAction.onAdd(project)
            : addToDesktop
        }
        {...(cloudAction && offerDesktop
          ? {
              secondaryAction: {
                label: desktopLabel,
                onSelect: addToDesktop,
                disabled: !canAdd,
                testId: desktopTestId,
              },
            }
          : {})}
      >
        {repositories.length > 1 ? (
          <Stack gap="inline">
            <ProjectRepositorySummary repositories={repositories} />
            {clone && destination}
          </Stack>
        ) : clone ? (
          destination
        ) : null}
      </ConfirmDialog>
    );
  }
  const actionFor = (
    project: OrgProjectSummary,
  ): 'added' | 'desktop-only' | 'select' => {
    const canUseCloud = cloud && isOrgProjectCloudAddSupported(project);
    if (!addOffered && !canUseCloud) return 'desktop-only';
    return isOrgProjectAdded(project, addedProjectIds) && !canUseCloud
      ? 'added'
      : 'select';
  };
  const loadFailed = unauthorized || stale;
  const create = selection.create && (
    <>
      <div className="py-1">
        <PickerOption
          onClick={selection.create}
          data-testid="org-project-create"
        >
          <PickerOptionLeading>
            <PlusMediumIcon />
          </PickerOptionLeading>
          <PickerOptionContent>
            <PickerOptionLabel>Create new project…</PickerOptionLabel>
          </PickerOptionContent>
        </PickerOption>
      </div>
      <Divider />
    </>
  );
  return (
    <div
      className="px-1"
      data-testid="add-workspace-org-catalog"
      onKeyDownCapture={(event) =>
        setKeyboardNavigation(
          event.key === 'ArrowDown' || event.key === 'ArrowUp',
        )
      }
      onPointerMoveCapture={
        keyboardNavigation ? () => setKeyboardNavigation(false) : undefined
      }
    >
      <PickerSearchList
        items={unauthorized ? [] : rows}
        getKey={(project) => project.id}
        getLabel={(project) => project.name}
        filter={(project, query) =>
          matchesSearch(project, query.trim().toLowerCase())
        }
        listLabel="Organization projects"
        searchLabel="Search projects"
        placeholder={'Search ' + organizationLabel + ' projects'}
        searchTestId="add-workspace-org-catalog-search"
        listMaxHeight="lg"
        loading={!loadFailed && catalog === undefined}
        loadingLabel="Loading projects…"
        header={create}
        isItemDisabled={(project) => stale || actionFor(project) !== 'select'}
        optionTestId={(project) =>
          'add-workspace-org-catalog-' + actionFor(project) + '-' + project.id
        }
        onPick={(project) => selection.select(project.id)}
        emptyLabel={
          unauthorized ||
          (stale && !projects.length) ? null : projects.length ? (
            <span data-testid="add-workspace-org-catalog-no-match">
              No matching projects
            </span>
          ) : (
            'No projects yet'
          )
        }
        renderItem={(project, { active }) => {
          const action = actionFor(project);
          const alreadyAdded =
            isOrgProjectAdded(project, addedProjectIds) ||
            cloud?.copies.has(project.id);
          return (
            <>
              <PickerOptionLeading>
                <ProjectAvatarBadge
                  size="sm"
                  {...pendingProjectAppearance(project)}
                />
              </PickerOptionLeading>
              <PickerOptionContent>
                <PickerOptionLabel
                  data-testid={'add-workspace-org-catalog-name-' + project.id}
                >
                  <span className={REPLAY_MASK_CLASS}>{project.name}</span>
                </PickerOptionLabel>
              </PickerOptionContent>
              {/* Keep the absolute screen-reader label inside its scrolling
                  row so offscreen results don't inflate the popover height. */}
              <PickerOptionTrailing tone="tertiary" className="relative">
                {action === 'desktop-only' ? (
                  'Desktop only'
                ) : alreadyAdded ? (
                  <>
                    <span className="sr-only">Added</span>
                    <PickerOptionCheck selected />
                  </>
                ) : (
                  <span
                    className={
                      keyboardNavigation
                        ? active
                          ? ''
                          : 'opacity-0 pointer-coarse:opacity-100'
                        : 'opacity-0 group-hover/picker-option:opacity-100 group-focus-visible/picker-option:opacity-100 pointer-coarse:opacity-100'
                    }
                  >
                    Add
                  </span>
                )}
              </PickerOptionTrailing>
            </>
          );
        }}
      />
      {loadFailed ? (
        <div className="p-1">
          <ErrorBanner
            className="w-full"
            error="Couldn’t load projects"
            errorSource="org-project-catalog"
            onRetry={onRetry}
            retrying={retrying}
          />
        </div>
      ) : (
        (error ||
          githubRefreshFailed ||
          (catalog && !projects.length && management)) && (
          <div className="flex flex-col gap-2 p-3">
            {error && <Notice>{error}</Notice>}
            {githubRefreshFailed && (
              <span
                data-testid="add-workspace-org-catalog-github-refresh-failed"
                className="text-xs fg-tertiary"
              >
                Couldn't refresh from GitHub. New repositories may be missing.
              </span>
            )}
            {!error && catalog && !projects.length && management && (
              <OrgProjectCatalogSetup
                management={management}
                organizationLabel={organizationLabel}
              />
            )}
          </div>
        )
      )}
    </div>
  );
}

/** An owner's or admin's empty catalog: set the organization's projects up. */
function OrgProjectCatalogSetup({
  management,
  organizationLabel,
}: {
  readonly management: OrgProjectCatalogManagement;
  readonly organizationLabel: string;
}): JSX.Element {
  if (management.connection === 'checking')
    return (
      <div data-testid="add-workspace-org-catalog-setup-checking">
        <DelayedLoadingPlaceholder slowNote="Still checking GitHub connection…">
          <OrgProjectCatalogSetupSkeleton
            organizationLabel={organizationLabel}
          />
        </DelayedLoadingPlaceholder>
      </div>
    );
  if (management.connection === 'not-connected')
    return (
      <EmptyState
        testId="add-workspace-org-catalog-setup"
        title="Connect GitHub to add projects"
        subtitle={`Connect ${organizationLabel} to GitHub, then pick the repos your team can add here.`}
        action={
          <Button
            size="sm"
            variant="primary"
            data-testid="add-workspace-org-catalog-connect-github"
            onClick={management.onConnectGithub}
          >
            Connect GitHub
          </Button>
        }
      />
    );
  return (
    <EmptyState
      testId="add-workspace-org-catalog-setup"
      title={`No projects in ${organizationLabel} yet`}
      subtitle="Choose which repos your team can add as projects."
      action={
        <Button
          size="sm"
          variant="primary"
          data-testid="add-workspace-org-catalog-choose-projects"
          onClick={management.onChooseProjects}
        >
          Choose projects
        </Button>
      }
    />
  );
}
