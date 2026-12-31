'use client';

import { Stack } from '@canopy/ui-shared/components';
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type JSX,
} from 'react';
import {
  OrgProjectCatalogList,
  isOrgProjectAddAllowed,
  isOrgProjectCloudAddSupported,
  isOrgProjectAdded,
  selectOrgProjectCatalogProjects,
  type OrgProjectCatalogManagement,
  type OrgProjectSelection,
} from '@canopy/ui-app/org-project-catalog';
import { useOptionalCanopyClient } from '@canopy/app-state';
import { REMOTE_CONTROL_CAPABILITY_SHARED_MULTI_REPO } from '@canopy/protocol/remote-control/shell';
import { Button, Notice, NoticeButton } from '@canopy/ui-shared';
import {
  canManageOrganizationProjects,
  type OrgProjectSummary,
  type OrgProjectSetupProgress,
} from '@canopy/protocol/org-projects';
import type { WorkspaceContextOrganizationRole } from '@canopy/protocol/workspace-context';
import { useOrgProjectCatalogManagement } from './use-org-project-catalog-management';
import type { CloudWorkspaceCreateOutcome } from '@/components/chat/cloud-workspace-create-payload';
import {
  findOrgProjectCloudCopy,
  type OrgProjectCloudCopy,
} from '@/lib/remote-control/org-project-cloud-source';
import {
  addOrgProjectFromRemoteControl,
  orgProjectIdsSetUpOnDesktop,
} from '@/lib/remote-control/org-project-add-command';
import { addOrgProjectToCloud } from '@/lib/remote-control/org-project-cloud-add-command';
import { useBrand } from '@/components/brand-provider';
import { CONNECT_DEVICE_LABEL } from '@/components/chat/connect-device-label';
import { useRemoteControlOrgProjectCatalog } from './org-project-catalog-context';
import { useRemoteControlBrowserSession } from './use-remote-control-browser-session';
import { useSidebarSnapshot } from './sidebar/use-sidebar-live-source';

export interface RemoteControlOrgProjectAddHandoff {
  readonly requestId: string;
  readonly organizationId: string;
  readonly projectId: string;
  readonly authorityId: string;
  readonly dialogIdentity: string;
}

export interface RemoteControlOrgProjectCatalogComputer {
  readonly authorityId: string | null;
  readonly knownUnpaired: boolean;
}

export interface RemoteControlOrgProjectCatalogProps {
  readonly selection: OrgProjectSelection;
  readonly organizationName: string;
  readonly onClose: () => void;
  readonly computer: RemoteControlOrgProjectCatalogComputer;
  readonly onConnectDevice?: () => void;
  readonly openDesktopLink?: (url: string) => void;
  readonly handoff?: RemoteControlOrgProjectAddHandoff | null;
  readonly dialogIdentity?: string;
  readonly onHandoffConsumed?: (requestId: string) => void;
  readonly refreshRevision?: number | null;
  readonly role?: WorkspaceContextOrganizationRole;
  readonly catalogKnownEmpty?: boolean;
  readonly onNavigate?: (path: string) => void;
  readonly management?: OrgProjectCatalogManagement | null;
  readonly cloudAdd?: RemoteControlOrgProjectCloudAdd;
}

export interface RemoteControlOrgProjectCloudAdd {
  readonly installationId: string | null;
  readonly copies: readonly OrgProjectCloudCopy[];
  readonly create: (
    project: OrgProjectSummary,
  ) => Promise<CloudWorkspaceCreateOutcome>;
  readonly open: (workspaceLocalId: string) => void;
  readonly ensureListed: (workspaceLocalId: string) => Promise<boolean>;
}

function navigateToDesktopLink(url: string): void {
  window.location.assign(url);
}

export function RemoteControlOrgProjectCatalog({
  selection,
  organizationName,
  onClose,
  computer,
  onConnectDevice,
  openDesktopLink = navigateToDesktopLink,
  handoff = null,
  dialogIdentity,
  onHandoffConsumed,
  refreshRevision,
  role,
  catalogKnownEmpty = false,
  onNavigate,
  management: providedManagement,
  cloudAdd,
}: RemoteControlOrgProjectCatalogProps): JSX.Element | null {
  const brand = useBrand();
  const { context, catalog } = useRemoteControlOrgProjectCatalog();
  const session = useRemoteControlBrowserSession();
  const snapshot = useSidebarSnapshot();
  const computerId = computer.authorityId;
  const paired = computerId !== null;
  const knownUnpaired = !paired && computer.knownUnpaired;
  const cloudOnly = knownUnpaired && cloudAdd !== undefined;
  const [error, setError] = useState('');
  const [cancelError, setCancelError] = useState('');
  const [adding, setAdding] = useState(false);
  const setupClient = useOptionalCanopyClient()?.sharedMultiRepo;
  const startSetup = setupClient?.startSetup;
  const setupClientPending =
    startSetup === undefined &&
    (session.loading ||
      (session.connectionStatus === 'active' &&
        session.sessionCapabilities?.[
          REMOTE_CONTROL_CAPABILITY_SHARED_MULTI_REPO
        ] === true));
  const [setupProgress, setSetupProgress] =
    useState<OrgProjectSetupProgress | null>(null);
  const setupPending =
    setupProgress?.state === 'claiming' ||
    setupProgress?.state === 'materializing';

  const organizationId = context?.organizationId ?? null;
  const refresh = catalog.refresh;
  const catalogRefresh = useRef<{
    organizationId: string;
    revision: number;
  } | null>(null);
  useEffect((): void => {
    if (organizationId === null || refreshRevision === null)
      catalogRefresh.current = null;
    else
      catalogRefresh.current = {
        organizationId,
        revision: refreshRevision ?? refresh(),
      };
  }, [organizationId, refresh, refreshRevision]);
  const localManagement = useOrgProjectCatalogManagement({
    organizationId,
    sessionKey: JSON.stringify([organizationId, computerId, dialogIdentity]),
    manages:
      providedManagement === undefined &&
      role !== undefined &&
      canManageOrganizationProjects(role) &&
      onNavigate !== undefined,
    knownEmpty: catalogKnownEmpty,
    onOpen: (path): void => {
      onClose();
      onNavigate?.(path);
    },
  });
  const management =
    providedManagement === undefined
      ? localManagement
      : (providedManagement ?? undefined);
  const addedProjectIds = useMemo(
    (): ReadonlySet<string> =>
      orgProjectIdsSetUpOnDesktop(snapshot, organizationId),
    [snapshot, organizationId],
  );
  const addInFlight = useRef(false);
  const addOrigin = JSON.stringify([
    organizationId,
    computerId,
    dialogIdentity,
  ]);
  const currentAddOrigin = useRef({
    key: addOrigin,
    generation: 0,
    active: true,
  });
  useLayoutEffect(() => {
    const origin = currentAddOrigin.current;
    if (origin.key !== addOrigin) {
      setSetupProgress(null);
      origin.key = addOrigin;
      origin.generation += 1;
    }
    origin.active = true;
    return (): void => {
      origin.active = false;
    };
  }, [addOrigin]);
  const setPreference = catalog.setPreference;
  useEffect(() => {
    const projectId = setupProgress?.projectId;
    const readProgress = setupClient?.setupProgress;
    if (!projectId || !setupPending || !readProgress || !organizationId) return;
    let active = true;
    const generation = currentAddOrigin.current.generation;
    let reading = false;
    const poll = async (): Promise<void> => {
      if (reading) return;
      reading = true;
      try {
        const progress = await readProgress(organizationId, projectId);
        if (
          !active ||
          !progress ||
          currentAddOrigin.current.key !== addOrigin ||
          currentAddOrigin.current.generation !== generation
        )
          return;
        setSetupProgress(progress);
        if (progress.state === 'ready') void refresh();
      } catch {
        if (active)
          setError(
            'Couldn’t check setup on the selected desktop. Reconnect and try again.',
          );
      } finally {
        reading = false;
      }
    };
    void poll();
    const timer = setInterval(() => {
      void poll();
    }, 2000);
    return (): void => {
      active = false;
      clearInterval(timer);
    };
  }, [
    setupClient,
    setupProgress?.projectId,
    setupPending,
    organizationId,
    refresh,
    addOrigin,
  ]);

  const addProject = useCallback(
    async (project: OrgProjectSummary): Promise<void> => {
      if (
        organizationId === null ||
        (project.topology === 'multi-repo' && setupClientPending) ||
        addInFlight.current ||
        currentAddOrigin.current.key !== addOrigin ||
        !currentAddOrigin.current.active
      )
        return;
      const generation = currentAddOrigin.current.generation;
      const isCurrent = (): boolean =>
        currentAddOrigin.current.active &&
        currentAddOrigin.current.key === addOrigin &&
        currentAddOrigin.current.generation === generation;
      addInFlight.current = true;
      setError('');
      setCancelError('');
      setAdding(true);
      try {
        const outcome = await addOrgProjectFromRemoteControl(
          project,
          organizationId,
          {
            desktopScheme: brand.internalName,
            setupOnPairedDesktop: startSetup
              ? (projectId) => startSetup(organizationId, projectId)
              : undefined,
            listProject: (projectId): Promise<boolean> =>
              setPreference(projectId, 'ADDED'),
            openDesktopLink: (url): void => {
              if (!isCurrent()) return;
              onClose();
              openDesktopLink(url);
            },
          },
        );
        if (isCurrent() && outcome.status === 'setup-started') {
          setSetupProgress(outcome.progress);
          if (outcome.progress.state === 'ready') void refresh();
        }
        if (isCurrent() && outcome.status === 'setup-unavailable')
          setError(
            'Reconnect to a desktop that supports complete shared multi-repo setup.',
          );
        if (isCurrent() && outcome.status === 'listing-failed')
          setError("Couldn't add the project.");
      } catch {
        if (isCurrent()) setError("Couldn't add the project.");
      } finally {
        addInFlight.current = false;
        setAdding(false);
      }
    },
    [
      brand.internalName,
      refresh,
      startSetup,
      setupClientPending,
      addOrigin,
      onClose,
      openDesktopLink,
      organizationId,
      setPreference,
    ],
  );

  const addProjectToCloud = useCallback(
    async (project: OrgProjectSummary): Promise<void> => {
      if (
        cloudAdd === undefined ||
        addInFlight.current ||
        !currentAddOrigin.current.active
      )
        return;
      const generation = currentAddOrigin.current.generation;
      addInFlight.current = true;
      setError('');
      setAdding(true);
      try {
        const outcome = await addOrgProjectToCloud(project, {
          create: cloudAdd.create,
          ensureListed: cloudAdd.ensureListed,
          listProject: (projectId): Promise<boolean> =>
            setPreference(projectId, 'ADDED'),
          isCurrent: (): boolean =>
            currentAddOrigin.current.active &&
            currentAddOrigin.current.generation === generation,
          land: (workspaceLocalId): void => {
            onClose();
            if (workspaceLocalId !== null) cloudAdd.open(workspaceLocalId);
          },
        });
        if (outcome.status === 'failed') setError(outcome.message);
      } finally {
        addInFlight.current = false;
        setAdding(false);
      }
    },
    [cloudAdd, onClose, setPreference],
  );
  const cloudCopies = cloudAdd?.copies;
  const cloudCopyIds = useMemo((): ReadonlyMap<string, string> => {
    const ids = new Map<string, string>();
    if (cloudCopies === undefined) return ids;
    for (const project of catalog.projects) {
      const copy =
        project.repository === null
          ? undefined
          : findOrgProjectCloudCopy(project.repository, cloudCopies);
      if (copy !== undefined) ids.set(project.id, copy);
    }
    return ids;
  }, [catalog.projects, cloudCopies]);

  const claimedHandoffs = useRef<Set<string>>(new Set());
  const catalogReady = catalog.loaded && snapshot !== null && !session.loading;
  const catalogSettledRefresh = catalog.settledRefresh;
  const catalogProjects = catalog.projects;
  const catalogStale = catalog.degraded;
  const catalogPending = catalog.pending;
  useEffect((): void => {
    if (handoff === null || organizationId === null) return;
    if (handoff.organizationId !== organizationId) return;
    if (
      handoff.authorityId !== computerId ||
      handoff.dialogIdentity !== dialogIdentity
    )
      return;
    const refreshed = catalogRefresh.current;
    if (
      refreshed === null ||
      refreshed.organizationId !== organizationId ||
      catalogSettledRefresh < refreshed.revision ||
      !catalogReady ||
      catalogPending ||
      adding ||
      addInFlight.current
    )
      return;
    if (claimedHandoffs.current.has(handoff.requestId)) return;
    const project = selectOrgProjectCatalogProjects(
      catalogProjects,
      organizationId,
      addedProjectIds,
    ).find((candidate): boolean => candidate.id === handoff.projectId);
    if (project?.topology === 'multi-repo' && setupClientPending) return;
    claimedHandoffs.current.add(handoff.requestId);
    onHandoffConsumed?.(handoff.requestId);
    if (
      project === undefined ||
      selection.projectId !== project.id ||
      !paired ||
      isOrgProjectAdded(project, addedProjectIds) ||
      !isOrgProjectAddAllowed(project, catalogStale)
    )
      return;
    const generation = currentAddOrigin.current.generation;
    void Promise.resolve().then(async (): Promise<void> => {
      if (currentAddOrigin.current.generation !== generation) return;
      await addProject(project);
    });
  }, [
    addProject,
    addedProjectIds,
    adding,
    catalogPending,
    catalogProjects,
    catalogReady,
    setupClientPending,
    catalogSettledRefresh,
    catalogStale,
    handoff,
    selection.projectId,
    dialogIdentity,
    computerId,
    onHandoffConsumed,
    organizationId,
    paired,
  ]);
  if (context === null) return null;
  return (
    <Stack gap="group">
      {!selection.projectId && knownUnpaired && !cloudOnly && (
        <Notice
          data-testid="remote-control-org-catalog-unpaired"
          title="No device connected"
          actions={
            onConnectDevice === undefined ? undefined : (
              <NoticeButton
                variant="primary"
                data-testid="remote-control-org-catalog-connect-device"
                onClick={(): void => {
                  onClose();
                  onConnectDevice();
                }}
              >
                {CONNECT_DEVICE_LABEL}
              </NoticeButton>
            )
          }
        >
          Projects are set up on your desktop.
        </Notice>
      )}
      <OrgProjectCatalogList
        selection={selection}
        {...(setupProgress && organizationId
          ? {
              setupProgress: { [setupProgress.projectId]: setupProgress },
              onCancelSetup: (id: string) => {
                setCancelError('');
                void setupClient
                  ?.cancelSetup(organizationId, id)
                  .catch(() =>
                    setCancelError(
                      'Couldn’t cancel setup. Reconnect to the selected desktop and try again.',
                    ),
                  );
              },
            }
          : {})}
        organizationId={context.organizationId}
        organizationName={organizationName}
        projects={catalog.loaded ? catalog.projects : undefined}
        stale={catalog.degraded}
        unauthorized={false}
        onRetry={refresh}
        retrying={catalog.refreshing}
        error={
          (setupPending && cancelError) ||
          error ||
          (selection.projectId &&
          cloudAdd?.installationId === null &&
          !cloudCopyIds.has(selection.projectId) &&
          catalog.projects.some(
            (project) =>
              project.id === selection.projectId &&
              isOrgProjectCloudAddSupported(project),
          )
            ? 'Your organization needs a GitHub connection to add this project to the cloud.'
            : '')
        }
        addedProjectIds={addedProjectIds}
        adding={adding}
        addAvailable={(project): boolean =>
          paired &&
          !(project.topology === 'multi-repo' && setupClientPending) &&
          adding === false &&
          !setupPending &&
          catalog.pending === false
        }
        addOffered={!cloudOnly}
        {...(management === undefined ? {} : { management })}
        {...(cloudAdd === undefined
          ? {}
          : {
              cloud: {
                available:
                  cloudAdd.installationId !== null &&
                  adding === false &&
                  catalog.pending === false,
                copies: new Set(cloudCopyIds.keys()),
                onAdd: (project: OrgProjectSummary): void => {
                  void addProjectToCloud(project);
                },
                onOpen: (project: OrgProjectSummary): void => {
                  const copy = cloudCopyIds.get(project.id);
                  if (copy === undefined) return;
                  onClose();
                  cloudAdd.open(copy);
                },
              },
            })}
        onAdd={(project): void => {
          void addProject(project);
        }}
      />
      {!selection.projectId && cloudOnly && onConnectDevice !== undefined && (
        <p
          data-testid="remote-control-org-catalog-connect-hint"
          className="text-xs fg-secondary"
        >
          Want a project on your computer?{' '}
          <Button
            type="button"
            variant="link"
            data-testid="remote-control-org-catalog-connect-device"
            onClick={(): void => {
              onClose();
              onConnectDevice();
            }}
          >
            {CONNECT_DEVICE_LABEL}
          </Button>
          .
        </p>
      )}
    </Stack>
  );
}
