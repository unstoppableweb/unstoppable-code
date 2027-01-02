import { useWorkspaceContextStore } from '@/stores/workspaceContextStore';
import { openOrgProjectDeepLink } from '@/lib/openOrgProjectDeepLink';
import { startOrgProjectSetupWithGitHubOffer } from '@/lib/orgProjectConnectOffer';
import type { OrgProjectRelationship } from '@canopy/desktop-shared/types';
import type { OrgProjectRelationshipActions } from '../worktree/OrgProjectRelationshipNotice';
import { useCurrentUiStateReporter } from '@/hooks/useCurrentUiStateReporter';
import { useProjectsStore } from '@/stores/projectsStore';
import {
  createElement,
  useCallback,
  useEffect,
  useMemo,
  useState,
  useRef,
  type ReactNode,
} from 'react';
import { OrgProjectSetupDialog } from '../worktree/OrgProjectSetupDialog';
import { useShallow } from 'zustand/react/shallow';
import {
  selectPlaceholderRows,
  useOrgProjectsStoreApi,
  useOrgProjectsStore,
  type OrgProjectsStoreState,
} from '@canopy/app-state';
import {
  deriveOrgProjectPlaceholderState,
  isOrgProjectCatalogSetupSupported,
  type OrgProjectPlaceholderState,
  type OrgProjectSummary,
  type OrgProjectSetupProgress,
} from '@canopy/protocol/org-projects';
import { serializeWorkspaceContext } from '@canopy/protocol/workspace-context';
import type {
  OrgProjectCatalogError,
  SidebarItem,
  WorkspaceContext,
} from '@canopy/desktop-shared/types';

const EMPTY_PROJECTS: OrgProjectSummary[] = [];
const EMPTY_WORKSPACE_IDS: readonly string[] = [];

function isProjectEligibleForSetup(
  project: OrgProjectSummary,
  organizationId: string | undefined,
): boolean {
  return (
    project.organizationId === organizationId &&
    project.listed &&
    project.state === 'ACTIVE' &&
    project.capabilities.use &&
    isOrgProjectCatalogSetupSupported(project)
  );
}

export interface SidebarOrgProjectPlaceholder {
  relationship?: OrgProjectRelationshipActions;
  project: OrgProjectSummary;
  state: OrgProjectPlaceholderState;
  progress?: OrgProjectSetupProgress;
  unfinished?: boolean;
}

function snapshotError(snapshot: unknown): OrgProjectCatalogError | null {
  if (
    typeof snapshot !== 'object' ||
    snapshot === null ||
    !('error' in snapshot)
  )
    return null;
  const error = snapshot.error;
  return error === 'unavailable' ||
    error === 'offline' ||
    error === 'access-changed'
    ? error
    : null;
}

const RELATIONSHIP_FOCUS_REFRESH_MIN_MS = 5_000;

export const RELATIONSHIP_RETRY_DELAYS_MS: readonly number[] = [
  1_000, 2_000, 5_000, 15_000,
];

export function useSidebarOrgProjectPlaceholders(
  projects: SidebarItem[],
  context: WorkspaceContext | undefined,
): {
  setupDialog: ReactNode;
  placeholderRows: SidebarOrgProjectPlaceholder[];
  catalogUnavailable: boolean;
  linkedPersonalWorkspaceIds: readonly string[];
  linkedProjectIds: readonly string[];
  linksResolvedOrganizationId: string | null;
  startPlaceholderSetup: (
    projectId: string,
    restoreFocusTarget?: HTMLElement | null,
  ) => Promise<void>;
  cancelPlaceholderSetup: (projectId: string) => Promise<void>;
} {
  const orgStore = useOrgProjectsStoreApi();
  const [relationshipState, setRelationshipState] = useState<{
    organizationId: string | undefined;
    accountEpoch: number;
    links: OrgProjectRelationship[];
  } | null>(null);
  const [setupProjectId, setSetupProjectId] = useState<string | null>(null);
  const restoreFocusRef = useRef<HTMLElement | null>(null);
  const closeSetup = useCallback((): void => setSetupProjectId(null), []);
  const load = useOrgProjectsStore((store) => store.load);
  const setupProgress = useOrgProjectsStore(
    useShallow((store) => store.setupProgress),
  );
  const startSetup = useOrgProjectsStore((store) => store.startSetup);
  const setupRequest = useOrgProjectsStore(
    (store): OrgProjectsStoreState['setupRequest'] => store.setupRequest,
  );
  const clearSetupRequest = useOrgProjectsStore(
    (store): OrgProjectsStoreState['clearSetupRequest'] =>
      store.clearSetupRequest,
  );
  const cancelSetup = useOrgProjectsStore((store) => store.cancelSetup);
  const terminalRevision = useOrgProjectsStore((store) =>
    Object.values(store.setupProgress)
      .filter(
        (progress) =>
          progress.state === 'ready' ||
          progress.state === 'failed' ||
          progress.state === 'cancelled',
      )
      .map((progress) => `${progress.projectId}:${progress.updatedAt}`)
      .join(','),
  );
  useEffect((): void => {
    if (terminalRevision)
      void useProjectsStore
        .getState()
        .loadProjects({ silent: true })
        .catch((): void => {});
  }, [terminalRevision]);
  const organizationId =
    context?.kind === 'organization' ? context.organizationId : undefined;
  const relationshipMember = useWorkspaceContextStore((store): boolean =>
    store.state.organizations.some(
      (organization): boolean => organization.id === organizationId,
    ),
  );
  const contextKey =
    context?.kind === 'organization'
      ? serializeWorkspaceContext(context)
      : undefined;
  const snapshot = useOrgProjectsStore((store) =>
    contextKey === undefined ? undefined : store.snapshots[contextKey],
  );
  const catalogError = snapshotError(snapshot);
  const catalogBlocked =
    catalogError === 'access-changed' || catalogError === 'unavailable';
  const setupProject = snapshot?.projects.find(
    (project) =>
      project.id === setupProjectId &&
      isProjectEligibleForSetup(project, organizationId),
  );
  useEffect((): void => {
    if (setupProjectId === null) return;
    const setupState = setupProgress[setupProjectId]?.state;
    if (
      setupProject === undefined ||
      setupState === 'claiming' ||
      setupState === 'materializing'
    )
      setSetupProjectId(null);
  }, [setupProjectId, setupProject, setupProgress]);
  const listedPlaceholders = useOrgProjectsStore(
    useShallow((store) =>
      context?.kind === 'organization'
        ? selectPlaceholderRows(store, context)
        : EMPTY_PROJECTS,
    ),
  );
  const accountEpoch = useOrgProjectsStore((store) => store.accountEpoch);
  useEffect((): void => {
    setSetupProjectId(null);
  }, [organizationId, accountEpoch]);
  useEffect((): void => {
    if (organizationId !== undefined)
      void load({ kind: 'organization', organizationId });
  }, [organizationId, accountEpoch, load]);
  const relationshipKey = useMemo(
    (): string =>
      [
        (snapshot?.projects ?? [])
          .map((project): string =>
            [
              project.id,
              project.state,
              project.listed ? 'listed' : 'unlisted',
              project.instance === null
                ? 'no-instance'
                : `${project.instance.id}/${project.instance.state}`,
              project.capabilities.use ? 'use' : 'no-use',
              project.repository === null
                ? 'no-repository'
                : [
                    project.repository.provider,
                    project.repository.host,
                    project.repository.owner,
                    project.repository.name,
                    project.repository.providerRepoId ?? '',
                    project.repository.verification,
                  ].join('/'),
            ].join('~'),
          )
          .sort()
          .join(','),
        projects
          .flatMap((item): string[] =>
            item.type === 'single-repo' && item.owner?.type === undefined
              ? [`${item.id}~${item.repoPath}`]
              : [],
          )
          .sort()
          .join(','),
      ].join('|'),
    [snapshot, projects],
  );
  useEffect((): void => {
    setRelationshipState(null);
  }, [organizationId, accountEpoch]);
  useEffect(() => {
    let active = true;
    if (
      catalogBlocked ||
      !relationshipMember ||
      typeof organizationId !== 'string' ||
      !window.api?.orgProjects?.linksList
    ) {
      setRelationshipState(null);
      return;
    }
    let refreshGeneration = 0;
    let retryAttempt = 0;
    let retryTimer: ReturnType<typeof setTimeout> | undefined;
    const cancelRetry = (): void => {
      if (retryTimer === undefined) return;
      clearTimeout(retryTimer);
      retryTimer = undefined;
    };
    const scheduleRetry = (): void => {
      if (!active || retryTimer !== undefined) return;
      const delay = RELATIONSHIP_RETRY_DELAYS_MS[retryAttempt];
      if (delay === undefined) return;
      retryAttempt += 1;
      retryTimer = setTimeout((): void => {
        retryTimer = undefined;
        refresh();
      }, delay);
    };
    const refresh = (): void => {
      cancelRetry();
      const generation = ++refreshGeneration;
      const current = (): boolean => active && generation === refreshGeneration;
      void window.api.orgProjects
        .linksList()
        .then((result): void => {
          if (!current()) return;
          if (result.status === 'resolved') {
            retryAttempt = 0;
            setRelationshipState({
              organizationId,
              accountEpoch,
              links: result.links,
            });
            return;
          }
          scheduleRetry();
        })
        .catch((): void => {
          if (current()) scheduleRetry();
        });
    };
    refresh();
    let lastFocusRefreshAt = 0;
    const onFocus = (): void => {
      const now = Date.now();
      if (now - lastFocusRefreshAt < RELATIONSHIP_FOCUS_REFRESH_MIN_MS) return;
      lastFocusRefreshAt = now;
      retryAttempt = 0;
      refresh();
    };
    window.addEventListener('focus', onFocus);
    return (): void => {
      active = false;
      cancelRetry();
      window.removeEventListener('focus', onFocus);
    };
  }, [
    relationshipMember,
    organizationId,
    accountEpoch,
    relationshipKey,
    catalogBlocked,
  ]);
  const relationships = useMemo((): OrgProjectRelationship[] => {
    if (
      catalogBlocked ||
      !relationshipMember ||
      !relationshipState ||
      relationshipState.organizationId !== organizationId ||
      relationshipState.accountEpoch !== accountEpoch
    )
      return [];
    const catalogIds = new Set(
      (snapshot?.projects ?? [])
        .filter((project) => project.organizationId === organizationId)
        .map((project) => project.id),
    );
    const personalIds = new Set(
      projects
        .filter((project) => project.owner === undefined)
        .map((project) => project.id),
    );
    return relationshipState.links.filter(
      (link) =>
        catalogIds.has(link.projectId) &&
        personalIds.has(link.personalWorkspaceId),
    );
  }, [
    catalogBlocked,
    relationshipMember,
    relationshipState,
    organizationId,
    accountEpoch,
    snapshot,
    projects,
  ]);
  const linkedPersonalWorkspaceKey = useMemo((): string => {
    const listedIds = new Set(listedPlaceholders.map((project) => project.id));
    const projectsByCheckout = new Map<string, string[]>();
    for (const link of relationships) {
      if (!listedIds.has(link.projectId)) continue;
      const linked = projectsByCheckout.get(link.personalWorkspaceId) ?? [];
      linked.push(link.projectId);
      projectsByCheckout.set(link.personalWorkspaceId, linked);
    }
    const shown = new Set<string>();
    const admitted: string[] = [];
    for (const item of projects) {
      const linked = projectsByCheckout.get(item.id);
      if (linked === undefined) continue;
      if (linked.every((projectId): boolean => shown.has(projectId))) continue;
      for (const projectId of linked) shown.add(projectId);
      admitted.push(item.id);
    }
    return admitted.join('\n');
  }, [relationships, listedPlaceholders, projects]);
  const linkedPersonalWorkspaceIds = useMemo(
    (): readonly string[] =>
      linkedPersonalWorkspaceKey === ''
        ? EMPTY_WORKSPACE_IDS
        : linkedPersonalWorkspaceKey.split('\n'),
    [linkedPersonalWorkspaceKey],
  );
  const linkedProjectKey = useMemo(
    (): string =>
      Array.from(new Set(relationships.map((link): string => link.projectId)))
        .sort()
        .join('\n'),
    [relationships],
  );
  const linksResolvedOrganizationId =
    organizationId === undefined
      ? null
      : catalogBlocked ||
          !relationshipMember ||
          !window.api?.orgProjects?.linksList ||
          (relationshipState !== null &&
            relationshipState.organizationId === organizationId &&
            relationshipState.accountEpoch === accountEpoch)
        ? organizationId
        : null;
  const linkedProjectIds = useMemo(
    (): readonly string[] =>
      linkedProjectKey === ''
        ? EMPTY_WORKSPACE_IDS
        : linkedProjectKey.split('\n'),
    [linkedProjectKey],
  );
  const relationshipActions = useCallback(
    (projectId: string): OrgProjectRelationshipActions | undefined => {
      const relationship = relationships.find(
        (link): boolean => link.projectId === projectId,
      );
      if (relationship === undefined) return undefined;
      return {
        dismiss: async (): Promise<void> => {
          await window.api.orgProjects.linksDecide({
            ...relationship,
            decision: 'dismiss',
          });
          if (orgStore.getState().accountEpoch === accountEpoch)
            setRelationshipState((previous) =>
              previous === null
                ? null
                : {
                    ...previous,
                    links: previous.links.filter(
                      (link): boolean =>
                        (link.projectId === projectId &&
                          link.personalWorkspaceId ===
                            relationship.personalWorkspaceId) === false,
                    ),
                  },
            );
        },
        view: async (): Promise<void> => {
          const event = await window.api.orgProjects.linksDecide({
            ...relationship,
            decision: 'view',
          });
          if (event && orgStore.getState().accountEpoch === accountEpoch) {
            setSetupProjectId(null);
            await openOrgProjectDeepLink(event, orgStore);
          }
        },
      };
    },
    [relationships, accountEpoch, orgStore],
  );
  const placeholderRows = useMemo((): SidebarOrgProjectPlaceholder[] => {
    if (context?.kind !== 'organization') return [];
    const error = snapshotError(snapshot);
    if (error === 'unavailable') return [];
    const bound = new Set(
      projects.flatMap((item) =>
        item.owner?.type === 'organization' ? [item.owner.projectId] : [],
      ),
    );
    return (snapshot?.projects ?? [])
      .filter((project) => {
        if (
          project.organizationId !== context.organizationId ||
          project.state !== 'ACTIVE' ||
          project.instance?.state === 'READY'
        )
          return false;
        const progress = setupProgress[project.id];
        const actionableSetup =
          progress?.state === 'claiming' ||
          progress?.state === 'materializing' ||
          progress?.state === 'failed';
        const unfinished = bound.has(project.id) && project.instance !== null;
        return actionableSetup || unfinished;
      })
      .map((project) => ({
        project,
        relationship: relationshipActions(project.id),
        progress: setupProgress[project.id],
        state: deriveOrgProjectPlaceholderState({
          snapshotError: error,
          project,
        }),
        ...(bound.has(project.id) ? { unfinished: true } : {}),
      }));
  }, [snapshot, context, projects, setupProgress, relationshipActions]);
  const reportedRows = useMemo(
    () =>
      context?.kind === 'organization'
        ? {
            rows: placeholderRows.map(
              ({ project, state, progress, unfinished }) => ({
                projectId: project.id,
                name: project.name,
                state,
                ...(unfinished === true ? { unfinished: true } : {}),
                ...(progress === undefined
                  ? {}
                  : {
                      setupState: progress.state,
                      ...(progress.percent === null ||
                      progress.percent === undefined
                        ? {}
                        : { setupPercent: progress.percent }),
                    }),
              }),
            ),
          }
        : null,
    [context?.kind, placeholderRows],
  );
  useCurrentUiStateReporter('sidebar.orgProjects', reportedRows);
  const startPlaceholderSetup = useCallback(
    (
      projectId: string,
      restoreFocusTarget?: HTMLElement | null,
    ): Promise<void> => {
      const project = snapshot?.projects.find(
        (item): boolean =>
          item.id === projectId &&
          isProjectEligibleForSetup(item, organizationId),
      );
      const bound = projects.some(
        (item) =>
          item.owner?.type === 'organization' &&
          item.owner.projectId === projectId,
      );
      if (project && !bound) {
        restoreFocusRef.current =
          restoreFocusTarget ??
          document.querySelector<HTMLButtonElement>(
            '[data-testid="sidebar-section-code-add"]',
          ) ??
          document.querySelector<HTMLButtonElement>(
            '[data-testid="sidebar-context-row"]',
          ) ??
          document.querySelector<HTMLButtonElement>(
            '[data-testid="sidebar-account-row"]',
          );
        setSetupProjectId(projectId);
        return Promise.resolve();
      }
      if (project && bound) return startSetup(projectId);
      return Promise.resolve();
    },
    [snapshot, organizationId, projects, startSetup],
  );
  useEffect((): void => {
    if (setupRequest === null) return;
    if (setupRequest.organizationId === organizationId) {
      const row = document.querySelector(
        `[data-testid="sidebar-org-project-placeholder-${setupRequest.projectId}"]`,
      );
      void startPlaceholderSetup(
        setupRequest.projectId,
        row instanceof HTMLElement ? row : null,
      );
    }
    clearSetupRequest();
  }, [setupRequest, organizationId, startPlaceholderSetup, clearSetupRequest]);
  return {
    catalogUnavailable:
      context?.kind === 'organization' &&
      (catalogError === 'unavailable' || catalogError === 'offline'),
    setupDialog:
      setupProject &&
      context?.kind === 'organization' &&
      context.organizationId === setupProject.organizationId
        ? createElement(OrgProjectSetupDialog, {
            key: setupProject.id,
            project: setupProject,
            relationship: relationshipActions(setupProject.id),
            state: deriveOrgProjectPlaceholderState({
              snapshotError: snapshotError(snapshot),
              project: setupProject,
            }),
            restoreFocusRef,
            unfinished: projects.some(
              (item) =>
                item.owner?.type === 'organization' &&
                item.owner.projectId === setupProject.id,
            ),
            onStart: (projectId, destinationRoot): Promise<void> => {
              restoreFocusRef.current?.focus();
              return startOrgProjectSetupWithGitHubOffer(
                orgStore,
                projectId,
                destinationRoot,
              );
            },
            onStartFromFolder: async (projectId, path): Promise<void> => {
              restoreFocusRef.current?.focus();
              const epoch = orgStore.getState().accountEpoch;
              const progress = await window.api.orgProjects.setupFromFolder({
                projectId,
                path,
              });
              if (orgStore.getState().accountEpoch === epoch)
                orgStore.getState().applySetupProgress(progress);
            },
            onClose: closeSetup,
          })
        : null,
    placeholderRows,
    linkedPersonalWorkspaceIds,
    linkedProjectIds,
    linksResolvedOrganizationId,
    startPlaceholderSetup,
    cancelPlaceholderSetup: cancelSetup,
  };
}
