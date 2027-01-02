import { useEffect } from 'react';
import {
  useOrgProjectsStoreApi,
  type OrgProjectsStoreState,
} from '@canopy/app-state';
import type {
  OrgProjectPlaceholderState,
  OrgProjectSummary,
} from '@canopy/protocol/org-projects';
import type { WorkspaceContext } from '@canopy/protocol/workspace-context';
import { useLinkedPersonalWorkspacesStore } from '@/stores/linkedPersonalWorkspacesStore';
import { startOrgProjectSetupWithGitHubOffer } from './orgProjectConnectOffer';

type OrganizationContext = Extract<WorkspaceContext, { kind: 'organization' }>;

export type OrgProjectAddStore = {
  getState(): Pick<
    OrgProjectsStoreState,
    | 'setPreference'
    | 'requestSetup'
    | 'startSetup'
    | 'setupProgress'
    | 'accountEpoch'
  >;
  subscribe(listener: () => void): () => void;
};

export function isOrgProjectAddableState(
  state: OrgProjectPlaceholderState,
): boolean {
  return (
    state === 'ready-to-set-up' ||
    state === 'choose-folder' ||
    state === 'needs-github-access'
  );
}

export function orgProjectAddDestination(
  project: Pick<OrgProjectSummary, 'kind'>,
  state: OrgProjectPlaceholderState,
  folder: string,
): string | null {
  return project.kind === 'CODE' && state === 'ready-to-set-up' && folder !== ''
    ? folder
    : null;
}

export type OrgProjectAddOutcome =
  | { kind: 'listing-failed' }
  | { kind: 'links-unknown' }
  | { kind: 'cancelled' }
  | { kind: 'linked' }
  | { kind: 'setup-requested'; dialogOpened: boolean }
  | { kind: 'setup-started' }
  | { kind: 'setup-failed'; message: string; cause: unknown };

async function isLinkedOnThisComputer(
  projectId: string,
): Promise<boolean | null> {
  const fresh = await window.api.orgProjects
    .linksList()
    .catch((): null => null);
  if (fresh?.status !== 'resolved') return null;
  return fresh.links.some((link): boolean => link.projectId === projectId);
}

async function startOrgProjectSetup(
  store: OrgProjectAddStore,
  projectId: string,
  destination: string,
  offerGitHubConnect: boolean,
): Promise<OrgProjectAddOutcome> {
  try {
    if (offerGitHubConnect)
      await startOrgProjectSetupWithGitHubOffer(store, projectId, destination);
    else await store.getState().startSetup(projectId, destination);
    return { kind: 'setup-started' };
  } catch (cause: unknown) {
    return {
      kind: 'setup-failed',
      message: cause instanceof Error ? cause.message : 'Project setup failed',
      cause,
    };
  }
}

export async function addOrgProjectToComputer(
  store: OrgProjectAddStore,
  {
    context,
    project,
    destination,
    onPending,
    onBeforeSetup,
    signal,
    offerGitHubConnect = false,
    openSetupDialog = true,
  }: {
    context: OrganizationContext;
    project: OrgProjectSummary;
    destination: string | null;
    onPending?: (pending: boolean) => void;
    onBeforeSetup?: () => void;
    signal?: AbortSignal;
    offerGitHubConnect?: boolean;
    openSetupDialog?: boolean;
  },
): Promise<OrgProjectAddOutcome> {
  let setupDestination = destination;
  if (project.listed === false) {
    onPending?.(true);
    try {
      await store.getState().setPreference(context, project.id, 'ADDED');
    } catch {
      return { kind: 'listing-failed' };
    } finally {
      onPending?.(false);
    }
  }
  if (signal?.aborted) return { kind: 'cancelled' };
  const links = useLinkedPersonalWorkspacesStore.getState();
  if (links.resolvedOrganizationId !== context.organizationId)
    return { kind: 'links-unknown' };
  if (links.projectIds.includes(project.id)) return { kind: 'linked' };
  if (setupDestination !== null && project.kind === 'CODE') {
    onPending?.(true);
    const linked = await isLinkedOnThisComputer(project.id);
    onPending?.(false);
    if (linked === true) return { kind: 'linked' };
    if (linked === null) setupDestination = null;
  }
  if (signal?.aborted) return { kind: 'cancelled' };
  onBeforeSetup?.();
  if (setupDestination === null || project.kind === 'COWORK') {
    if (openSetupDialog)
      store.getState().requestSetup(context.organizationId, project.id);
    return { kind: 'setup-requested', dialogOpened: openSetupDialog };
  }
  return startOrgProjectSetup(
    store,
    project.id,
    setupDestination,
    offerGitHubConnect,
  );
}

let advisorStore: OrgProjectAddStore | null = null;

export function getOrgProjectAddStore(): OrgProjectAddStore | null {
  return advisorStore;
}

export function OrgProjectAddStoreBridge(): null {
  const store = useOrgProjectsStoreApi();
  useEffect((): (() => void) => {
    advisorStore = store;
    return (): void => {
      if (advisorStore === store) advisorStore = null;
    };
  }, [store]);
  return null;
}
