import { useEffect, useState } from 'react';
import {
  useOrgProjectsStore,
  type OrgProjectsStoreState,
} from '@canopy/app-state';
import { isOrgProjectCatalogKnownEmpty } from '@canopy/ui-app/org-project-catalog';
import {
  serializeWorkspaceContext,
  type WorkspaceContext,
} from '@canopy/protocol/workspace-context';

type OrganizationContext = Extract<WorkspaceContext, { kind: 'organization' }>;
type CatalogSnapshot = OrgProjectsStoreState['snapshots'][string] | undefined;

export interface OrgCatalogReadState {
  readonly stale: boolean;
  readonly unauthorized: boolean;
  readonly githubRefreshFailed: boolean;
  readonly githubNotConnected: boolean;
}

export function deriveOrgCatalogReadState(
  snapshot: CatalogSnapshot,
  loadError: string | undefined,
): OrgCatalogReadState {
  const catalogError = snapshot && 'error' in snapshot ? snapshot.error : null;
  const repositoriesRefresh =
    snapshot !== undefined && 'repositoriesRefresh' in snapshot
      ? snapshot.repositoriesRefresh
      : undefined;
  return {
    stale:
      loadError !== undefined ||
      catalogError !== null ||
      (snapshot !== undefined &&
        'stale' in snapshot &&
        snapshot.stale === true),
    unauthorized:
      catalogError === 'access-changed' || catalogError === 'unavailable',
    githubRefreshFailed: repositoriesRefresh === 'failed',
    githubNotConnected: repositoriesRefresh === 'not-connected',
  };
}

export interface OrgCatalogSession {
  readonly snapshot: CatalogSnapshot;
  readonly refreshing: boolean;
  readonly refresh: () => void;
  readonly loadError: string | undefined;
  readonly settled: boolean;
  readonly knownEmpty: boolean;
}

export function useOrgCatalogSession(
  context: OrganizationContext | null,
): OrgCatalogSession {
  const key = context === null ? null : serializeWorkspaceContext(context);
  const accountEpoch = useOrgProjectsStore(
    (store): number => store.accountEpoch,
  );
  const load = useOrgProjectsStore(
    (store): OrgProjectsStoreState['load'] => store.load,
  );
  const storedSnapshot = useOrgProjectsStore((store): CatalogSnapshot =>
    key === null ? undefined : store.snapshots[key],
  );
  const snapshot = storedSnapshot?.context === key ? storedSnapshot : undefined;
  const loadError = useOrgProjectsStore((store): string | undefined =>
    key === null ? undefined : store.errors[key],
  );
  const refreshing = useOrgProjectsStore(
    (store): boolean => key !== null && store.loading[key] === true,
  );
  const session = key === null ? null : `${accountEpoch}:${key}`;
  const [completion, setCompletion] = useState<{
    readonly session: string;
    readonly failed: boolean;
  } | null>(null);
  useEffect((): (() => void) | undefined => {
    if (context === null || session === null) return undefined;
    let active = true;
    const read = async (): Promise<void> => {
      await load(context).catch((): void => undefined);
      if (!active) return;
      let failed = false;
      try {
        await load(context, { refresh: true, repositories: true });
      } catch {
        failed = true;
      }
      if (active) setCompletion({ session, failed });
    };
    void read();
    return (): void => {
      active = false;
    };
  }, [context, session, load]);
  const settled = session !== null && completion?.session === session;
  const read = deriveOrgCatalogReadState(snapshot, loadError);
  return {
    snapshot,
    refreshing,
    refresh: (): void => {
      if (context !== null)
        void load(context, { refresh: true, repositories: true });
    },
    loadError,
    settled,
    knownEmpty:
      settled &&
      context !== null &&
      isOrgProjectCatalogKnownEmpty({
        organizationId: context.organizationId,
        projects: snapshot?.projects,
        stale: read.stale || read.githubRefreshFailed,
        unauthorized: read.unauthorized,
        loadFailed: loadError !== undefined || completion?.failed === true,
      }),
  };
}
