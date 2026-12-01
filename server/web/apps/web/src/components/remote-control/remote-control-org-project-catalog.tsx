'use client';

// ---------------------------------------------------------------------------
// The portal host of the shared organization catalog (CAN-3537).
//
// The list is `OrgProjectCatalogList` from `@canopy/ui-app`, the component the
// desktop Add project dialog renders, so the two look and behave the same.
// This adapter supplies what only the portal knows: the member catalog it
// polls, which projects the paired desktop already has, and what Add can do
// from a browser. The Add command and the "set up on the desktop" projection
// live in `@/lib/remote-control/org-project-add-command`. With no paired desktop there
// is nowhere to set a project up, so Add stays unavailable and the list points
// at pairing instead. With `cloudAdd` (REG-3091) a single-repository Code
// project can also be added to the cloud, under the organization, without a
// desktop; that command lives in `@/lib/remote-control/org-project-cloud-add-command`.
// The cloud still takes a project with no desktop paired, so then the desktop
// Add is not offered at all and pairing is a quiet line under the list.
// ---------------------------------------------------------------------------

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
  isOrgProjectAdded,
  selectOrgProjectCatalogProjects,
  type OrgProjectCatalogManagement,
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

/**
 * One request to run a catalog project's Add for the member (CAN-3591): the
 * Add project dialog's "Add to <organization>" after it switched here.
 *
 * The request id is what makes two attempts at the same project distinct, and
 * what a consumption names, so an older attempt cannot clear a newer one.
 */
export interface RemoteControlOrgProjectAddHandoff {
  readonly requestId: string;
  readonly organizationId: string;
  readonly projectId: string;
  /** The direct computer that was live when the member chose (CAN-7433). */
  readonly authorityId: string;
  readonly dialogIdentity: string;
}

/**
 * The selected direct computer as the catalog reads it (CAN-7433).
 * `authorityId` is set only while that computer's leg is live and may take
 * commands. `knownUnpaired` is true when no computer is selected and that is
 * known, not merely still loading.
 */
export interface RemoteControlOrgProjectCatalogComputer {
  readonly authorityId: string | null;
  readonly knownUnpaired: boolean;
}

export interface RemoteControlOrgProjectCatalogProps {
  readonly organizationName: string;
  readonly onClose: () => void;
  /** The selected direct computer; decides whether Add can run on it. */
  readonly computer: RemoteControlOrgProjectCatalogComputer;
  /** Opens the pairing dialog; offered while no desktop is paired. */
  readonly onConnectDevice?: () => void;
  /** Opens the desktop deep link. Defaults to navigating this tab to it. */
  readonly openDesktopLink?: (url: string) => void;
  /**
   * The Add to run once this organization's catalog is ready. The host passes
   * it only while the dialog that asked is still the current one, and clears
   * it when {@link onHandoffConsumed} names it. It runs only on the computer
   * it was made for.
   */
  readonly handoff?: RemoteControlOrgProjectAddHandoff | null;
  readonly dialogIdentity?: string;
  /**
   * The request was taken, before its Add starts, or dropped because the
   * project cannot be added. Either way it must not run again.
   */
  readonly onHandoffConsumed?: (requestId: string) => void;
  /**
   * The host's catalog read for this open of the dialog: `null` until the
   * host asks for it. Absent, the list asks for one itself when it mounts.
   */
  readonly refreshRevision?: number | null;
  /** The selected organization's role; `undefined` while unresolved. */
  readonly role?: WorkspaceContextOrganizationRole;
  /** The host's current read says the organization has nothing to add. */
  readonly catalogKnownEmpty?: boolean;
  /**
   * Opens an organization page in this app. Without it the empty catalog
   * offers no setup, whatever the role (CAN-3984).
   */
  readonly onNavigate?: (path: string) => void;
  /** Host-owned for the whole dialog, including while another form is shown. */
  readonly management?: OrgProjectCatalogManagement | null;
  /** Present where the host can create cloud projects (REG-3091). */
  readonly cloudAdd?: RemoteControlOrgProjectCloudAdd;
}

/** The host's cloud create for catalog projects (REG-3091). */
export interface RemoteControlOrgProjectCloudAdd {
  /** The organization's GitHub installation; null offers no Add to Cloud. */
  readonly installationId: string | null;
  /** The organization's cloud repository projects. */
  readonly copies: readonly OrgProjectCloudCopy[];
  /** Creates the project; never lands on it (the catalog calls `open`). */
  readonly create: (
    project: OrgProjectSummary,
  ) => Promise<CloudWorkspaceCreateOutcome>;
  /** Opens a cloud project by its workspace local id. */
  readonly open: (workspaceLocalId: string) => void;
  /**
   * Whether the host lists a cloud project, refreshing its list first when
   * it does not: `open` lands only on a listed one.
   */
  readonly ensureListed: (workspaceLocalId: string) => Promise<boolean>;
}

function navigateToDesktopLink(url: string): void {
  window.location.assign(url);
}

export function RemoteControlOrgProjectCatalog({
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
  // A selected direct computer with a live leg; Portal's paired desktop is
  // retired (CAN-5986), so the browser session no longer says (CAN-7433).
  const computerId = computer.authorityId;
  const paired = computerId !== null;
  const knownUnpaired = !paired && computer.knownUnpaired;
  const cloudOnly = knownUnpaired && cloudAdd !== undefined;
  const [error, setError] = useState('');
  // A failed Cancel setup, shown under the setup notice.
  const [cancelError, setCancelError] = useState('');
  const [adding, setAdding] = useState(false);
  const setupClient = useOptionalCanopyClient()?.sharedMultiRepo;
  const startSetup = setupClient?.startSetup;
  // Pairing is discovered before the remote client finishes hydrating. A
  // supported desktop without its client yet is pending, not incompatible.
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
  // A fresh list each time the dialog opens, as desktop re-reads its catalog.
  // Retained rows can already be loaded when an organization is revisited.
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
  // One Add at a time, whoever started it: the synchronous half of
  // `addAvailable`, so two clicks in one tick, or a click beside a handoff,
  // cannot both pass.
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
        if (progress.state === 'failed' || progress.state === 'cancelled')
          setError(
            'The shared project exists, but setup didn’t finish. Try Add again on this desktop.',
          );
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
          if (
            outcome.progress.state === 'failed' ||
            outcome.progress.state === 'cancelled'
          )
            setError(
              'The shared project exists, but setup didn’t finish. Try Add again on this desktop.',
            );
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
      startSetup,
      setupClientPending,
      addOrigin,
      onClose,
      openDesktopLink,
      organizationId,
      setPreference,
    ],
  );

  // Add to Cloud (REG-3091) shares the one-Add-at-a-time guard; the command
  // lands only while this Add is still current.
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

  // A handed-off Add (CAN-3591) is the row's own Add, started for the member.
  // It waits for THIS organization's catalog and the desktop's set-up
  // projects, and runs only where the row's button would be enabled. Each
  // request is claimed once, before anything asynchronous, and reported to
  // the host then: a failed Add is the member's to retry from its row.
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
    // Gone, already set up, not addable, or no desktop to set it up on: the
    // catalog stays open and says so in its own rows.
    if (
      project === undefined ||
      !paired ||
      isOrgProjectAdded(project, addedProjectIds) ||
      !isOrgProjectAddAllowed(project, catalogStale)
    )
      return;
    const generation = currentAddOrigin.current.generation;
    // The request is already consumed; start its command after this render's
    // effects, checking that no intervening context change invalidated it.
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
    dialogIdentity,
    computerId,
    onHandoffConsumed,
    organizationId,
    paired,
  ]);
  if (context === null) return null;
  return (
    <Stack gap="group">
      {(setupPending || setupProgress?.state === 'ready') && (
        <Notice
          intent="neutral"
          role="status"
          // A failed cancel matters only while setup is still running.
          {...(cancelError === '' || !setupPending
            ? {}
            : { detail: cancelError, announceDetail: true })}
          actions={
            setupPending && organizationId && setupProgress ? (
              <NoticeButton
                onClick={() => {
                  setCancelError('');
                  void setupClient
                    ?.cancelSetup(organizationId, setupProgress.projectId)
                    .catch(() =>
                      setCancelError(
                        'Couldn’t cancel setup. Reconnect to the selected desktop and try again.',
                      ),
                    );
                }}
              >
                Cancel setup
              </NoticeButton>
            ) : undefined
          }
        >
          {setupProgress?.state === 'ready'
            ? 'Your shared project is ready on the selected desktop.'
            : 'Setting up every repository on the selected desktop. You can close this view while setup continues.'}
        </Notice>
      )}
      {knownUnpaired && !cloudOnly && (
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
        organizationId={context.organizationId}
        organizationName={organizationName}
        projects={catalog.loaded ? catalog.projects : undefined}
        stale={catalog.degraded}
        unauthorized={false}
        error={error}
        addedProjectIds={addedProjectIds}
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
      {cloudOnly && onConnectDevice !== undefined && (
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
