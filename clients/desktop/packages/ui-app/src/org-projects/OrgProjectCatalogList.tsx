'use client';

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

function updatedTime(project: OrgProjectSummary): number {
  const time = Date.parse(project.repository?.updatedAt ?? '');
  return Number.isFinite(time) ? time : Number.NEGATIVE_INFINITY;
}

function byLastUpdate(a: OrgProjectSummary, b: OrgProjectSummary): number {
  const later = updatedTime(b);
  const earlier = updatedTime(a);
  if (later === earlier) return 0;
  return later > earlier ? 1 : -1;
}

export function isOrgProjectAdded(
  project: OrgProjectSummary,
  addedProjectIds: ReadonlySet<string>,
): boolean {
  return (
    addedProjectIds.has(project.id) ||
    (project.kind === 'CODE' && project.instance?.state === 'READY')
  );
}

function matchesSearch(project: OrgProjectSummary, query: string): boolean {
  if (query === '') return true;
  return [project.name, project.repository?.name ?? ''].some((value): boolean =>
    value.toLowerCase().includes(query),
  );
}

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
      project.purpose !== 'default-chats' &&
      (isOrgProjectCatalogSetupSupported(project) ||
        isOrgProjectAdded(project, addedProjectIds)),
  );
}

export type OrgProjectCatalogGithubConnection =
  | 'checking'
  | 'connected'
  | 'not-connected'
  | 'unavailable';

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

export interface OrgProjectCatalogCloud {
  readonly available: boolean;
  readonly copies: ReadonlySet<string>;
  readonly onAdd: (project: OrgProjectSummary) => void;
  readonly onOpen: (project: OrgProjectSummary) => void;
}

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
  readonly organizationName: string | undefined;
  readonly projects: readonly OrgProjectSummary[] | undefined;
  readonly stale: boolean;
  readonly unauthorized: boolean;
  readonly onRetry: () => void;
  readonly retrying: boolean;
  readonly githubRefreshFailed?: boolean;
  readonly error?: string;
  readonly addedProjectIds: ReadonlySet<string>;
  readonly adding?: boolean;
  readonly addAvailable: boolean | ((project: OrgProjectSummary) => boolean);
  readonly addOffered?: boolean;
  readonly setupProgress?: Readonly<Record<string, OrgProjectSetupProgress>>;
  readonly onCancelSetup?: (projectId: string) => void;
  readonly destination?: ReactNode;
  readonly management?: OrgProjectCatalogManagement;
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
