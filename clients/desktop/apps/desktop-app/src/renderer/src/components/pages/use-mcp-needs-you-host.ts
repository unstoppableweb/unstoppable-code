import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  isAccountMcpAuthorizationPending,
  isDefaultAccountMcpConnection,
  resolveAccountMcpRef,
  type McpServerIndexEntry,
} from '@canopy/protocol/mcp-servers';
import {
  curatedMcpDesktopOnly,
  type CuratedMcpServerEntry,
} from '@canopy/protocol/mcp-catalog';
import { flattenMcpServerRows } from '@canopy/desktop-shared/lib/mcp-server-rows';
import { hasLegacyAccountMcpRefs } from '@canopy/desktop-shared/lib/effective-plugin-selections';
import {
  recommendedScopeKey,
  type McpNeedsYouAccount,
  type McpNeedsYouHost,
  type ProjectSelection,
  useMcpNeedsYouConnectFinish,
} from '@canopy/ui-app/capability';
import { reportClientAppError } from '@canopy/desktop-instrumentation/client';
import { useOptionalCanopyClient } from '@canopy/app-state';
import type { RecommendedConnectorsClient } from '@canopy/app-core/client';
import { useProjectsStore } from '@/stores/projectsStore';
import { accountMcpConnectedHereSince } from '@/lib/accountMcpConnectedHere';

function listingTargets(
  targetsKey: string,
): { id: string; projectId: string }[] {
  const parsed: unknown = JSON.parse(targetsKey);
  if (!Array.isArray(parsed)) return [];
  return parsed.flatMap((entry: unknown) =>
    typeof entry === 'object' &&
    entry !== null &&
    'id' in entry &&
    'projectId' in entry &&
    typeof entry.id === 'string' &&
    typeof entry.projectId === 'string'
      ? [{ id: entry.id, projectId: entry.projectId }]
      : [],
  );
}

const USE_HERE_CONCURRENCY = 4;
const RECOMMENDED_ACCOUNTS_LIMIT = 64;

function errorKind(error: unknown): unknown {
  if (typeof error !== 'object' || error === null || !('payload' in error))
    return undefined;
  const { payload } = error;
  return typeof payload === 'object' && payload !== null && 'kind' in payload
    ? payload.kind
    : undefined;
}

type DesktopProject = ReturnType<
  typeof useProjectsStore.getState
>['projects'][number];
type OrganizationProject = DesktopProject & {
  owner: NonNullable<DesktopProject['owner']>;
};

export function useMcpNeedsYouHost({
  servers,
  curatedServers,
  curatedLoading,
  curatedError,
  loading,
  error,
  accountConnectionsAvailable,
  accountConnectionsUnavailableReason,
  hasConnectTarget,
  openConnect,
  openAccount,
  signIn,
  addAnotherAccount,
  active = true,
}: {
  servers: readonly McpServerIndexEntry[];
  curatedServers: readonly CuratedMcpServerEntry[];
  curatedLoading: boolean;
  curatedError: string | null;
  loading: boolean;
  error: string | null;
  accountConnectionsAvailable: boolean | undefined;
  accountConnectionsUnavailableReason?: 'sign-in-required' | 'unavailable';
  hasConnectTarget: (serverKey: string) => boolean;
  openConnect: McpNeedsYouHost['openConnect'];
  openAccount: McpNeedsYouHost['openAccount'];
  signIn: McpNeedsYouHost['signIn'];
  addAnotherAccount: McpNeedsYouHost['addAnotherAccount'];
  active?: boolean;
}): McpNeedsYouHost {
  const projects = useProjectsStore((state) => state.projects);
  const inventoryStatus = useProjectsStore(
    (state) => state.projectInventoryStatus,
  );
  const failedWorkspaceIds = useProjectsStore(
    (state) => state.failedWorkspaceIds,
  );
  const client = useOptionalCanopyClient();
  const port: RecommendedConnectorsClient | undefined =
    client?.capabilities.recommendedConnectors === true
      ? client.recommendedConnectors
      : undefined;
  const targetsKey = useMemo(
    (): string =>
      JSON.stringify(
        projects.flatMap((project) =>
          project.owner?.type === 'organization' &&
          !(project.type === 'multi-repo' && project.temporary === true)
            ? [{ id: project.id, projectId: project.owner.projectId }]
            : [],
        ),
      ),
    [projects],
  );
  const accountsKey = useMemo(
    (): string =>
      flattenMcpServerRows(servers)
        .flatMap((row) =>
          row.scope === 'account' && row.accountConnection
            ? [row.accountConnection.id]
            : [],
        )
        .sort()
        .join(','),
    [servers],
  );
  const [listingRefresh, setListingRefresh] = useState(0);
  const [listings, setListings] = useState<{
    base: string;
    byProject: ReadonlyMap<string, ReadonlyMap<string, ReadonlySet<string>>>;
  } | null>(null);
  const listingBase = `${targetsKey}|${accountsKey}`;
  const listingKey = `${listingBase}|${String(listingRefresh)}`;
  const listingBatch = useRef<{ queued: boolean } | null>(null);
  const refreshListings = useCallback((): void => {
    const batch = listingBatch.current;
    if (batch === null) setListingRefresh((count) => count + 1);
    else batch.queued = true;
  }, []);
  useEffect(() => {
    if (!active) return;
    window.addEventListener('focus', refreshListings);
    return (): void => window.removeEventListener('focus', refreshListings);
  }, [active, refreshListings]);
  useEffect(() => {
    const queue =
      active && port !== undefined ? listingTargets(targetsKey) : [];
    if (port === undefined || queue.length === 0) return;
    const pending = listingBatch.current;
    if (pending !== null) {
      pending.queued = true;
      return;
    }
    let current = true;
    const batch = { queued: false };
    listingBatch.current = batch;
    const byProject = new Map<
      string,
      ReadonlyMap<string, ReadonlySet<string>>
    >();
    const readNext = async (): Promise<void> => {
      for (
        let target = queue.shift();
        target !== undefined && current;
        target = queue.shift()
      ) {
        try {
          const read = await port.list({ projectId: target.projectId });
          byProject.set(
            target.id,
            new Map(
              read.items.map((item) => [
                item.serverKey,
                new Set(
                  item.scopes
                    .filter((scope) => !scope.dismissed)
                    .map(recommendedScopeKey),
                ),
              ]),
            ),
          );
        } catch (error) {
          reportClientAppError(error);
        }
      }
    };
    void Promise.all(
      Array.from(
        { length: Math.min(USE_HERE_CONCURRENCY, queue.length) },
        readNext,
      ),
    ).then(() => {
      if (current) setListings({ base: listingBase, byProject });
      if (listingBatch.current !== batch) return;
      listingBatch.current = null;
      if (batch.queued) setListingRefresh((count) => count + 1);
    });
    return (): void => {
      current = false;
    };
  }, [active, port, targetsKey, listingBase, listingKey]);
  const recommendedHere =
    listings?.base === listingBase ? listings.byProject : undefined;
  const listingsPending =
    active &&
    port !== undefined &&
    recommendedHere === undefined &&
    listingTargets(targetsKey).length > 0;
  const host = useMemo((): McpNeedsYouHost => {
    const catalogReady = !curatedLoading && curatedError === null;
    const rows = flattenMcpServerRows(servers);
    const curatedAccounts = new Set<string>();
    const listed: readonly McpNeedsYouAccount[] | null =
      loading || error !== null || accountConnectionsAvailable !== true
        ? null
        : rows.flatMap((row): McpNeedsYouAccount[] => {
            const connection =
              row.scope === 'account' ? row.accountConnection : undefined;
            if (!connection) return [];
            if (connection.kind === 'CURATED')
              curatedAccounts.add(connection.id);
            const curated = curatedServers.find(
              (entry): boolean => entry.key === connection.serverKey,
            );
            return [
              {
                connectionId: connection.id,
                serverKey: connection.serverKey,
                configId: connection.configId,
                name: connection.displayName,
                label: connection.label ?? null,
                isDefault: isDefaultAccountMcpConnection(connection),
                state:
                  (connection.kind === 'CURATED' &&
                    !curatedLoading &&
                    curatedError === null &&
                    !curated) ||
                  (curated && curatedMcpDesktopOnly(curated))
                    ? 'unavailable'
                    : connection.enabled === false
                      ? 'disabled'
                      : connection.status === 'REAUTH_REQUIRED'
                        ? 'expired'
                        : connection.status === 'CONNECTED'
                          ? 'connected'
                          : 'unusable',
                signingIn:
                  connection.status === 'PENDING' &&
                  isAccountMcpAuthorizationPending(connection),
              },
            ];
          });
    const accounts =
      (error !== null && accountConnectionsAvailable === true) ||
      (accountConnectionsAvailable === false &&
        accountConnectionsUnavailableReason === 'unavailable')
        ? 'unknown'
        : listed;
    const selectionKnown = (): true | 'unknown' | null =>
      listed === null
        ? accounts === 'unknown'
          ? 'unknown'
          : null
        : inventoryStatus === 'error'
          ? 'unknown'
          : inventoryStatus === 'ready' && !listingsPending
            ? true
            : null;
    const organizationProjects = (
      organizationId: string | undefined,
      projectId?: string,
    ): OrganizationProject[] =>
      projects.filter(
        (project): project is OrganizationProject =>
          project.owner?.type === 'organization' &&
          (organizationId === undefined ||
            project.owner.organizationId.toLowerCase() ===
              organizationId.toLowerCase()) &&
          (projectId === undefined || project.owner.projectId === projectId) &&
          !(project.type === 'multi-repo' && project.temporary === true),
      );
    const projectSelects = (
      project: OrganizationProject,
      serverKey: string,
      usableConnectionIds: ReadonlySet<string>,
    ): ProjectSelection => {
      if (failedWorkspaceIds.has(project.id)) return 'unknown';
      const refs = project.defaultPluginSelections?.mcpServerRefs ?? [];
      const stillRecommended =
        (recommendedHere?.get(project.id)?.get(serverKey)?.size ?? 0) > 0;
      if (
        !stillRecommended &&
        refs.some(
          (ref): boolean =>
            ref.owner !== undefined && ref.serverId === serverKey,
        )
      )
        return true;
      const personal = refs.filter(
        (ref): boolean => ref.owner === undefined && ref.serverId === serverKey,
      );
      if (personal.length === 0)
        return hasLegacyAccountMcpRefs({ mcpServerRefs: refs })
          ? 'unknown'
          : false;
      return personal.some((ref): boolean => {
        const selected = resolveAccountMcpRef(listed ?? [], ref);
        return (
          selected !== undefined &&
          usableConnectionIds.has(selected.connectionId)
        );
      })
        ? true
        : 'unknown';
    };
    return {
      accounts,
      selectsUsableAccount: (
        projectId,
        serverKey,
        usableConnectionIds,
        organizationId,
      ): ProjectSelection => {
        const known = selectionKnown();
        if (known !== true) return known;
        const matches = organizationProjects(organizationId, projectId);
        const [project] = matches;
        if (matches.length !== 1 || project === undefined) return null;
        return projectSelects(project, serverKey, usableConnectionIds);
      },
      selectsUsableAccountInOrganization: (
        organizationId,
        serverKey,
        usableConnectionIds,
      ): ProjectSelection => {
        const known = selectionKnown();
        if (known !== true) return known;
        const scopeKey = recommendedScopeKey({
          kind: 'organization',
          organizationId,
          organizationName: '',
          dismissed: false,
        });
        const answers = organizationProjects(organizationId)
          .filter((project) => {
            const listed = recommendedHere?.get(project.id);
            return (
              listed === undefined ||
              listed.get(serverKey)?.has(scopeKey) === true
            );
          })
          .map((project) =>
            projectSelects(project, serverKey, usableConnectionIds),
          );
        if (answers.length === 0) return null;
        if (answers.includes(false)) return false;
        return answers.includes('unknown') ? 'unknown' : true;
      },
      onRecommendationsChanged: refreshListings,
      ...(port?.useHere === undefined
        ? {}
        : {
            signedInHere: (account, since): boolean =>
              accountMcpConnectedHereSince(account.connectionId, since),
            signedOut:
              accountConnectionsAvailable === false &&
              accountConnectionsUnavailableReason !== 'unavailable',
            useHereReady: inventoryStatus === 'ready',
            useHere: async ({ serverKey, account, scopes, isCurrent }) => {
              const replaceConfigIds = (listed ?? [])
                .flatMap((other) =>
                  other.serverKey === serverKey &&
                  other.configId !== account.configId
                    ? [other.configId]
                    : [],
                )
                .slice(0, RECOMMENDED_ACCOUNTS_LIMIT);
              const destinations = new Map<
                string,
                { project: OrganizationProject; scopeKeys: Set<string> }
              >();
              const unreadable = new Set<string>();
              for (const scope of scopes) {
                const matches =
                  scope.kind === 'project'
                    ? organizationProjects(
                        scope.organizationId,
                        scope.projectId,
                      )
                    : organizationProjects(scope.organizationId);
                if (scope.kind === 'project' && matches.length !== 1) continue;
                for (const project of matches) {
                  if (failedWorkspaceIds.has(project.id)) {
                    unreadable.add(project.id);
                    continue;
                  }
                  const entry = destinations.get(project.id) ?? {
                    project,
                    scopeKeys: new Set<string>(),
                  };
                  entry.scopeKeys.add(recommendedScopeKey(scope));
                  destinations.set(project.id, entry);
                }
              }
              if (destinations.size === 0 && unreadable.size === 0)
                return {
                  added: 0,
                  skipped: 0,
                  failed: 0,
                  excluded: 0,
                  unresolved: 0,
                  stopped: false,
                  accountNeedsAttention: false,
                  noDestinations: true,
                };
              const queue = [...destinations.values()];
              let added = 0;
              let skipped = 0;
              let failed = unreadable.size;
              let excluded = 0;
              let stopped = false;
              let signedOut = false;
              let accountRemoved = false;
              let accountNeedsAttention = false;
              let unresolved = 0;
              const exclude = (): void => {
                excluded += 1;
              };
              const runSession = port.accountSession?.();
              const writeNext = async (): Promise<void> => {
                for (
                  let next = queue.shift();
                  next !== undefined && !stopped;
                  next = queue.shift()
                ) {
                  const { project, scopeKeys } = next;
                  const { organizationId, projectId } = project.owner;
                  try {
                    const read = await port.list({ projectId });
                    if (stopped) continue;
                    const item = read.items.find(
                      (candidate) => candidate.serverKey === serverKey,
                    );
                    if (item === undefined) {
                      exclude();
                      continue;
                    }
                    const fresh = item.accounts.find(
                      (theirs) => theirs.connectionId === account.connectionId,
                    );
                    const listedAll =
                      item.accounts.length < RECOMMENDED_ACCOUNTS_LIMIT;
                    if (fresh === undefined && listedAll) {
                      accountRemoved = true;
                      stopped = true;
                      continue;
                    }
                    const state =
                      fresh?.state ??
                      listed?.find(
                        (theirs) =>
                          theirs.connectionId === account.connectionId,
                      )?.state;
                    if (state !== 'connected') {
                      accountNeedsAttention = true;
                      stopped = true;
                      continue;
                    }
                    if (port.accountSession?.() !== runSession) {
                      stopped = true;
                      continue;
                    }
                    if (isCurrent !== undefined && !isCurrent()) {
                      stopped = true;
                      continue;
                    }
                    if (
                      !item.scopes.some(
                        (scope) =>
                          !scope.dismissed &&
                          scopeKeys.has(recommendedScopeKey(scope)),
                      )
                    ) {
                      exclude();
                      continue;
                    }
                    const reply = await port.useHere?.({
                      projectId: project.id,
                      ref: {
                        serverId: serverKey,
                        configId: fresh?.configId ?? account.configId,
                      },
                      replaceConfigIds,
                      expectedOwner: { organizationId, projectId },
                    });
                    if (reply === undefined)
                      throw new Error('Use here is unavailable');
                    if (reply.outcome === 'added') added += 1;
                    else if (reply.outcome === 'excluded') exclude();
                    else if (reply.outcome === 'unresolved') unresolved += 1;
                    else skipped += 1;
                  } catch (error) {
                    const kind = errorKind(error);
                    if (kind === 'unauthenticated') {
                      signedOut = true;
                      stopped = true;
                    } else if (kind === 'failed_precondition') {
                      stopped = true;
                    } else {
                      reportClientAppError(error);
                      failed += 1;
                    }
                  }
                }
              };
              await Promise.all(
                Array.from(
                  { length: Math.min(USE_HERE_CONCURRENCY, queue.length) },
                  writeNext,
                ),
              );
              refreshListings();
              await useProjectsStore.getState().loadProjects({ silent: true });
              return {
                added,
                skipped,
                failed,
                excluded,
                unresolved,
                signedOut,
                accountRemoved,
                stopped,
                accountNeedsAttention,
              };
            },
          }),
      openConnect,
      catalogDesktopOnlyKeys: new Set(
        curatedServers.filter(curatedMcpDesktopOnly).map((entry) => entry.key),
      ),
      hasDeviceCopy: (serverKey): boolean =>
        !loading &&
        error === null &&
        rows.some(
          (row): boolean =>
            row.scope !== 'account' && row.curatedKey === serverKey,
        ),
      canConnect: (serverKey, desktopOnly): boolean =>
        !curatedLoading &&
        (desktopOnly ||
          (curatedError === null &&
            curatedServers.some((entry): boolean => entry.key === serverKey) &&
            hasConnectTarget(serverKey))),
      connectorsLoaded: catalogReady,
      openAccount,
      canSignIn: (connectionId): boolean => {
        if (!curatedAccounts.has(connectionId)) return true;
        const serverKey = listed?.find(
          (account): boolean => account.connectionId === connectionId,
        )?.serverKey;
        return (
          catalogReady &&
          curatedServers.some((entry): boolean => entry.key === serverKey)
        );
      },
      signIn,
      addAnotherAccount,
    };
  }, [
    servers,
    curatedServers,
    curatedLoading,
    curatedError,
    loading,
    error,
    accountConnectionsAvailable,
    accountConnectionsUnavailableReason,
    hasConnectTarget,
    projects,
    inventoryStatus,
    failedWorkspaceIds,
    port,
    recommendedHere,
    listingsPending,
    openConnect,
    openAccount,
    signIn,
    addAnotherAccount,
  ]);
  return useMcpNeedsYouConnectFinish(host);
}
