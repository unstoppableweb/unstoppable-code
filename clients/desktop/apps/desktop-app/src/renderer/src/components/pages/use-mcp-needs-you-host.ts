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

/** The organization projects the host reads recommendations for. */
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

/** Projects Use here writes at once. */
const USE_HERE_CONCURRENCY = 4;
/** Accounts per connector the recommendation read lists, and Use here sends. */
const RECOMMENDED_ACCOUNTS_LIMIT = 64;

/** A write the signed-in account no longer owns: stop the rest. */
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
  /** Why account connections are off: a failed read is `'unavailable'`. */
  accountConnectionsUnavailableReason?: 'sign-in-required' | 'unavailable';
  hasConnectTarget: (serverKey: string) => boolean;
  openConnect: McpNeedsYouHost['openConnect'];
  openAccount: McpNeedsYouHost['openAccount'];
  signIn: McpNeedsYouHost['signIn'];
  addAnotherAccount: McpNeedsYouHost['addAnotherAccount'];
  /** Whether Needs you is shown: the per-project reads run only then. */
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
  // What each organization project here still recommends, from the member
  // read filtered to it: a project that switched a recommendation off or
  // serves it another way leaves it out, which the organization-wide read
  // can't show. Read again when the projects or the account change, when the
  // window regains focus, and after a Use here.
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
  // One batch of reads at a time, until its reads settle: a refresh asked
  // for while one runs (or a change of tab, projects or account) waits for
  // it, and several such asks make one more batch.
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
      // Its reads still run; its results, if any, are for before this
      // change and are dropped. Read again once they settle.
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
          // The scopes each recommendation still reaches the project
          // through. A project's read sets an inherited organization scope
          // aside after a Not now for the project, so this is what Use here
          // checks before it writes; Not now and Undo read it again.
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
          // Unknown for this project: it keeps counting, as before a read.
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
  // A refresh keeps the last reads of the same projects and account until
  // its own land, so the rows don't flicker while it runs.
  const recommendedHere =
    listings?.base === listingBase ? listings.byProject : undefined;
  // Until the first batch for these projects and account lands, whether a
  // project still needs a connector isn't known: a row decided without it
  // would show, then vanish when the reads arrive (CAN-10195).
  const listingsPending =
    active &&
    port !== undefined &&
    recommendedHere === undefined &&
    listingTargets(targetsKey).length > 0;
  const host = useMemo((): McpNeedsYouHost => {
    const catalogReady = !curatedLoading && curatedError === null;
    const rows = flattenMcpServerRows(servers);
    // Curated accounts sign in through their catalog entry: Sign in waits
    // until a loaded catalog still lists the connector.
    const curatedAccounts = new Set<string>();
    // A failed inventory read is unknown, which keeps recommendations the
    // member has an account for; while it loads there is nothing to show.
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
                        : // A refresh error the resolver recovers from leaves
                          // the account connected, as on web.
                          connection.status === 'CONNECTED'
                          ? 'connected'
                          : 'unusable',
                // Still signing in only while its authorization is pending: one
                // refused, denied or disconnected has ended, and a Connect waiting
                // on it stops rather than wait for a later sign-in.
                signingIn:
                  connection.status === 'PENDING' &&
                  isAccountMcpAuthorizationPending(connection),
              },
            ];
          });
    // The inventory failed, or the hosted account read did: unknown. Signed
    // out has no accounts to show.
    const accounts =
      (error !== null && accountConnectionsAvailable === true) ||
      (accountConnectionsAvailable === false &&
        accountConnectionsUnavailableReason === 'unavailable')
        ? 'unknown'
        : listed;
    // Whether project selections can be answered at all: a failed project
    // read is unknown, so the row stays; while the inventory first loads,
    // Use here simply isn't offered yet.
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
    // This computer's projects bound to the organization (and its project),
    // both IDs matched; temporary workspaces are no one's defaults.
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
      // A project that shares the organization's connection of the server is
      // served: the recommendation doesn't ask anything of it. A stored
      // organization ref proves that only while the project's own read
      // leaves the recommendation out; once the organization stops sharing
      // it there, the read lists it again and the ref no longer counts.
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
      // With none of this server's accounts chosen, an unresolved legacy
      // account ref may be this server: the write guard leaves the project
      // alone, so the row opens it rather than Use here. The guard checks
      // a chosen account first, and so does this.
      if (personal.length === 0)
        return hasLegacyAccountMcpRefs({ mcpServerRefs: refs })
          ? 'unknown'
          : false;
      // One of their accounts is selected; Use here would leave it. If it no
      // longer works, the row opens it instead (unknown), never Use here.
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
        // Projects whose own read doesn't reach the recommendation through
        // this organization scope (switched off, served another way or
        // recommended only for the project) don't count: the row asks only
        // about projects Use here would write for it.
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
            // Connect finishes the setup only after this window's own sign-in
            // connected the account (CAN-8460 phase 04d).
            signedInHere: (account, since): boolean =>
              accountMcpConnectedHereSince(account.connectionId, since),
            // Signed out: account connections are unavailable for a reason
            // other than a failed read.
            signedOut:
              accountConnectionsAvailable === false &&
              accountConnectionsUnavailableReason !== 'unavailable',
            // Connect's finish waits for a successful project read: after a
            // failed one, which projects qualify is unknown, and the row
            // offers Use here once the account connects.
            useHereReady: inventoryStatus === 'ready',
            useHere: async ({ serverKey, account, scopes, isCurrent }) => {
              // Their other accounts of the connector give way there (CAN-6229).
              // Within the request's limit: the add only happens where none of
              // their accounts is chosen, so there is rarely anything to drop.
              const replaceConfigIds = (listed ?? [])
                .flatMap((other) =>
                  other.serverKey === serverKey &&
                  other.configId !== account.configId
                    ? [other.configId]
                    : [],
                )
                .slice(0, RECOMMENDED_ACCOUNTS_LIMIT);
              // Each project once, both IDs verified: a project scope names
              // exactly one, an organization scope every one of it here. Each
              // keeps the scopes that named it, so its fresh read must still
              // list one of exactly those.
              const destinations = new Map<
                string,
                { project: OrganizationProject; scopeKeys: Set<string> }
              >();
              // Projects whose workspace couldn't be read are left alone,
              // and counted as not turned on.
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
              // Nothing here to turn it on in: no project of the scope on this
              // computer yet. Said as such, not as a withdrawn recommendation.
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
                    // The member read for this project, as the signed-in
                    // account sees it now: it must still list one of the
                    // exact scopes that named the project, not set aside,
                    // and still list this account as theirs.
                    const read = await port.list({ projectId });
                    // Another worker may have stopped the run meanwhile;
                    // checked with no await before the write below.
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
                    // The read lists at most this many accounts per
                    // connector: past it, an account it leaves out may still
                    // be theirs and connected, as the inventory says.
                    const listedAll =
                      item.accounts.length < RECOMMENDED_ACCOUNTS_LIMIT;
                    if (fresh === undefined && listedAll) {
                      // The account is gone from the member's read: removed,
                      // so they connect it again. A sign-in to another
                      // account is refused by main as an account change.
                      accountRemoved = true;
                      stopped = true;
                      continue;
                    }
                    // Past the read's limit, the inventory is the only word on
                    // the account: it must still say connected.
                    const state =
                      fresh?.state ??
                      listed?.find(
                        (theirs) =>
                          theirs.connectionId === account.connectionId,
                      )?.state;
                    if (state !== 'connected') {
                      // Turned off or signed out since the row was read: the
                      // member fixes the account first.
                      accountNeedsAttention = true;
                      stopped = true;
                      continue;
                    }
                    // The rows came from the read that started this run: if
                    // the account behind the recommendations changed since,
                    // stop rather than write for the new one.
                    if (port.accountSession?.() !== runSession) {
                      stopped = true;
                      continue;
                    }
                    // A newer action superseded this run: write no more.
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
                      // The account changed: main refused the key, or the
                      // client saw the identity change. A `cancelled` read
                      // (a timeout) counts as a failed project instead.
                      stopped = true;
                    } else {
                      // The row reports the count; the cause goes to reports.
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
              // What each project recommends may have changed: read again.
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
