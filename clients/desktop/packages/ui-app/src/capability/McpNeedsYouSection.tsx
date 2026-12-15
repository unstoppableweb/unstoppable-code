import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type ComponentType,
  type JSX,
} from 'react';
import {
  useCanopyClient,
  useCapabilities,
  useOptionalCanopyClient,
} from '@canopy/app-state';
import type {
  CatalogRecommendedConnectorsListResult,
  RecommendedConnectorScopeEntry,
} from '@canopy/protocol/canopy-core';
import {
  CustomizeRowFailureStatus,
  type CustomizeRowFailure,
  type CustomizeRowSplitAction,
  ErrorBanner,
  type McpServerLogoProps,
} from '@canopy/ui-shared/components';
import { recordSurfacedError } from '@canopy/ui-shared/lib';
import { WORKSPACE_LABEL, WORKSPACE_LABEL_PLURAL } from '@canopy/protocol';
import { REPLAY_BLOCK_CLASS } from '@canopy/ui-shared/lib/replay-privacy';
import {
  buildMcpNeedsYouModel,
  recommendedScopeKey,
  type McpNeedsYouAccount,
  type McpNeedsYouAccounts,
  type McpNeedsYouRow,
  type ProjectSelection,
} from './mcp-needs-you-model';
import {
  cachedRecommendedConnectors,
  keepRecommendedConnectors,
  recommendedConnectorsReadGeneration,
} from './recommended-connectors-read-cache';
import {
  RecommendedConnectorsBand,
  RecommendedConnectorsSetAside,
  RecommendedConnectorTile,
  type RecommendedConnectorEntryFor,
} from './RecommendedConnectorTile';
import type { McpNeedsYouConnectFinish } from './mcp-needs-you-connect-finish';

/** What a Use here wrote, project by project. */
export interface McpNeedsYouUseHereResult {
  /** Projects it turned the account on in. */
  readonly added: number;
  /** Projects where one of the member's accounts was already selected. */
  readonly skipped: number;
  readonly failed: number;
  /**
   * Projects no longer recommended there (switched off, served another way)
   * or no longer that organization project, left alone.
   */
  readonly excluded: number;
  /** Projects with an older account choice it couldn't resolve, left alone. */
  readonly unresolved: number;
  /** The run stopped early, so the remaining projects were left. */
  readonly stopped: boolean;
  /** It stopped because the account was turned off or needs signing in. */
  readonly accountNeedsAttention: boolean;
  /** It stopped because the member signed out. */
  readonly signedOut?: boolean;
  /** It stopped because the account isn't connected any more. */
  readonly accountRemoved?: boolean;
  /**
   * It stopped because the server it reached doesn't serve Use here yet
   * (a deploy still rolling out); a later try can finish.
   */
  readonly notServedYet?: boolean;
  /**
   * Nothing to turn it on in: the member has no projects the recommendation
   * covers here yet. The recommendation still stands.
   */
  readonly noDestinations?: boolean;
}

export interface McpNeedsYouHost {
  readonly accounts: McpNeedsYouAccounts;
  /** The current inventory shows a device install. It doesn't prove sign-in. */
  readonly hasDeviceCopy?: (serverKey: string) => boolean;
  /** Restrictions from the catalog snapshot used by the connection detail. */
  readonly catalogDesktopOnlyKeys?: ReadonlySet<string>;
  /**
   * Whether the member's own defaults for the project select one of
   * `usableConnectionIds` (usable after the server's account check) for the
   * server; see {@link ProjectSelection}.
   */
  readonly selectsUsableAccount: (
    projectId: string,
    serverKey: string,
    usableConnectionIds: ReadonlySet<string>,
    /** The recommendation's organization; the project must belong to it. */
    organizationId?: string,
  ) => ProjectSelection;
  /**
   * The same for an organization recommendation: whether every project of
   * that organization the host tracks selects a usable account. Absent
   * where the host tracks no organization projects.
   */
  readonly selectsUsableAccountInOrganization?: (
    organizationId: string,
    serverKey: string,
    usableConnectionIds: ReadonlySet<string>,
  ) => ProjectSelection;
  /** A false result leaves a retry on the row. A superseded open settles without one. */
  readonly openConnect: (
    serverKey: string,
    desktopOnly?: { readonly isCurrent: () => boolean },
  ) => void | Promise<boolean | undefined>;
  /**
   * Whether `openConnect` would open something now, such as once the
   * catalog has loaded the server. Absent means always.
   */
  readonly canConnect?: (serverKey: string, desktopOnly: boolean) => boolean;
  /**
   * Whether the connector catalog `canConnect` checks has loaded. Once it
   * has, a false `canConnect` means this app doesn't offer the connector,
   * which a row says instead of leaving Connect disabled. Absent: unknown.
   */
  readonly connectorsLoaded?: boolean;
  /** Always opens an account in `accounts`; any other may do nothing. */
  readonly openAccount: (serverKey: string, connectionId: string) => void;
  /**
   * Turns `account` on in every project the scopes cover, in one step, never
   * replacing a choice. Absent where the host can't write project defaults;
   * Use here then opens the account instead.
   */
  readonly useHere?: (request: {
    readonly serverKey: string;
    readonly account: McpNeedsYouAccount;
    readonly scopes: readonly RecommendedConnectorScopeEntry[];
    /**
     * Whether the action that asked is still the latest: checked after each
     * awaited read and just before each write, so a superseded run writes
     * nothing more.
     */
    readonly isCurrent?: () => boolean;
  }) => Promise<McpNeedsYouUseHereResult>;
  /**
   * Whether `signIn` would start now, such as once the catalog confirms the
   * account's connector. Absent means always.
   */
  readonly canSignIn?: (connectionId: string) => boolean;
  /**
   * For an account in `accounts`, starts its sign-in, or opens the account
   * where one can't start: never nothing. The server can ask for a sign-in
   * this list doesn't show a need for, such as a pending, disconnected or
   * stale connection.
   */
  readonly signIn: (connectionId: string) => void;
  readonly addAnotherAccount: (serverKey: string) => void;
  /** Called when a Not now or Undo lands, for hosts that keep their own reads. */
  readonly onRecommendationsChanged?: () => void;
  /**
   * Connect finishes the setup (phase 04d): present where the host can Use
   * here, kept by the host's page so it outlives this section.
   */
  readonly connectFinish?: McpNeedsYouConnectFinish;
  /**
   * Whether this page's own sign-in connected `account` at or after `since`
   * (epoch ms). Without it a Connect never finishes the setup by itself:
   * the row offers Use here once the account connects.
   */
  readonly signedInHere?: (
    account: McpNeedsYouAccount,
    since: number,
  ) => boolean;
  /** Whether `useHere` can write a scope; absent means every scope. */
  readonly canUseHereIn?: (scope: RecommendedConnectorScopeEntry) => boolean;
  /** False while `useHere`'s destinations are still loading. */
  readonly useHereReady?: boolean;
  /**
   * The member signed out, where the host's session outlives it (desktop):
   * a Connect's pending setup and its last result end with the account.
   */
  readonly signedOut?: boolean;
}

export interface McpNeedsYouSectionProps {
  readonly host: McpNeedsYouHost;
  /** Kept mounted but out of view, such as while a search is active. */
  readonly hidden?: boolean;
  readonly onVisibleChange?: (visible: boolean) => void;
  readonly McpServerLogoComponent?: ComponentType<McpServerLogoProps>;
  /** The connector's own catalog entry, whose page the card opens. */
  readonly entryFor?: RecommendedConnectorEntryFor;
}

const PROJECT = WORKSPACE_LABEL.toLowerCase();
const PROJECTS = WORKSPACE_LABEL_PLURAL.toLowerCase();

function projects(count: number): string {
  return `${String(count)} ${count === 1 ? PROJECT : PROJECTS}`;
}

/** What a Use here did, after the connector's name. */
export function summarizeUseHere(result: McpNeedsYouUseHereResult): string {
  if (result.noDestinations === true)
    return `isn’t on yet: you have no ${PROJECTS} it’s recommended for here.`;
  // "Already on" only for projects confirmed to have one of their accounts.
  const onlyExcluded =
    result.added === 0 &&
    result.skipped === 0 &&
    result.failed === 0 &&
    !result.stopped &&
    result.unresolved === 0;
  const parts =
    result.added > 0
      ? [`is on in ${projects(result.added)}.`]
      : result.skipped > 0
        ? // Chosen, not necessarily usable: an expired choice is kept too.
          [`already had one of your accounts in ${projects(result.skipped)}.`]
        : onlyExcluded
          ? [`isn’t recommended for those ${PROJECTS} any more.`]
          : ['isn’t on yet.'];
  if (result.added > 0 && result.skipped > 0)
    parts.push(`${projects(result.skipped)} already had one of your accounts.`);
  // Projects no longer recommended are counted whenever something else
  // happened too; alone, the first sentence already says so.
  if (result.excluded > 0 && !onlyExcluded)
    parts.push(
      `Left out ${projects(result.excluded)} it isn’t recommended for any more.`,
    );
  if (result.unresolved > 0)
    parts.push(
      `${projects(result.unresolved)} ${result.unresolved === 1 ? 'has' : 'have'} an older account choice to check first.`,
    );
  if (result.failed > 0)
    parts.push(`Couldn’t turn it on in ${projects(result.failed)}.`);
  if (result.accountNeedsAttention)
    parts.push(
      'Your account needs attention first: open it to log in or turn it on.',
    );
  else if (result.accountRemoved)
    parts.push('That account isn’t connected any more. Connect it again.');
  else if (result.notServedYet)
    parts.push('Use here isn’t available yet. Try again in a few minutes.');
  else if (result.signedOut)
    parts.push('Stopped because you signed out. Log in again to finish.');
  else if (result.stopped)
    parts.push('Stopped because you signed out or switched accounts.');
  return parts.join(' ');
}

/**
 * The sections reading through each port. A Not now that outlives its
 * section (another tab, then back) tells the sections mounted since to read
 * again once it settles, so they show what was saved.
 */
const readers = new WeakMap<object, Set<() => void>>();

/** A card's failure, on its status line. */
const FAILURES = {
  dismiss: {
    label: 'Couldn’t set aside',
    reason: 'Couldn’t set this connector aside. Try Not now again.',
  },
  undo: {
    label: 'Couldn’t undo',
    reason: 'Couldn’t undo Not now. Try Undo again.',
  },
  'open-connection': {
    label: 'Couldn’t open',
    reason: 'Couldn’t load connection details.',
  },
} as const;

export function McpNeedsYouSection(
  props: McpNeedsYouSectionProps,
): JSX.Element | null {
  const client = useOptionalCanopyClient();
  return client ? <McpNeedsYouConnected {...props} /> : null;
}

function McpNeedsYouConnected({
  host,
  hidden = false,
  onVisibleChange,
  McpServerLogoComponent,
  entryFor,
}: McpNeedsYouSectionProps): JSX.Element | null {
  const client = useCanopyClient();
  const enabled = useCapabilities().recommendedConnectors === true;
  const port = enabled ? client.recommendedConnectors : undefined;
  // One session per client and port; it also holds the idempotency key of
  // each Not now intent, so a retry of the same intent reuses its key.
  const session = useMemo(
    () => ({ client, port, intents: new Map<string, string>() }),
    [client, port],
  );
  const current = useRef<object>(session);
  current.current = session;
  const [read, setRead] = useState<{
    session: object;
    value: CatalogRecommendedConnectorsListResult;
  } | null>(null);
  const [pending, setPending] = useState<{
    session: object;
    id: string;
    openingConnection?: true;
  } | null>(null);
  const [failure, setFailure] = useState<{
    session: object;
    id: string;
    action: 'dismiss' | 'undo' | 'open-connection';
  } | null>(null);
  const busy = useRef(false);
  // The last Use here's outcome, shown after its row leaves the list.
  const [usedHere, setUsedHere] = useState<{
    session: object;
    name: string;
    result: McpNeedsYouUseHereResult | null;
  } | null>(null);
  // Reads and applied writes share one revision: a read applies only if
  // nothing newer started or landed since it began, and a write landing
  // under a read in flight starts a fresh one.
  const revision = useRef(0);
  const reading = useRef(0);
  const reload = useRef<(() => void) | null>(null);
  useEffect(() => {
    let active = true;
    current.current = session;
    busy.current = false;
    if (!port)
      return (): void => {
        active = false;
        current.current = {};
      };
    const load = (first: boolean): void => {
      const seq = ++revision.current;
      reading.current = seq;
      const generation = recommendedConnectorsReadGeneration(port);
      const settle = (): boolean => {
        if (reading.current === seq) reading.current = 0;
        return active && seq === revision.current;
      };
      void port.list().then(
        (value) => {
          if (!settle()) return;
          keepRecommendedConnectors(port, 'list', undefined, generation, value);
          setRead({ session, value });
        },
        () => {
          // A failed reread keeps what is shown.
          if (!settle() || !first) return;
          keepRecommendedConnectors(port, 'list', undefined, generation, null);
          setRead(null);
        },
      );
    };
    load(true);
    const reread = (): void => load(false);
    reload.current = reread;
    const set = readers.get(port) ?? new Set<() => void>();
    readers.set(port, set);
    set.add(reread);
    return (): void => {
      active = false;
      current.current = {};
      set.delete(reread);
      if (reload.current === reread) reload.current = null;
    };
  }, [port, session]);
  // Until this mount's read lands, what the port last answered (All's read
  // too), so switching tabs doesn't blank the section (CAN-10195).
  const kept =
    port && read?.session !== session
      ? cachedRecommendedConnectors(port, 'list', undefined)
      : null;
  const value = port && read?.session === session ? read.value : kept;
  const model = buildMcpNeedsYouModel(
    value,
    host.accounts,
    host.selectsUsableAccount,
    host.selectsUsableAccountInOrganization,
    host.hasDeviceCopy,
    host.catalogDesktopOnlyKeys,
  );
  const visible = !hidden && (model.count > 0 || model.setAside.length > 0);
  useEffect(() => {
    onVisibleChange?.(visible);
    return (): void => onVisibleChange?.(false);
  }, [onVisibleChange, visible]);
  const pendingId = pending?.session === session ? pending.id : null;
  const openingConnectionId = pending?.openingConnection ? pendingId : null;
  const failed =
    failure?.session === session &&
    (failure.action !== 'open-connection' ||
      model.rows.some(
        (row) => row.id === failure.id && row.deviceState === 'desktop-only',
      ))
      ? failure
      : null;
  const applyDismissal = (
    serverKey: string,
    scopeKey: string,
    dismissed: boolean,
  ): void =>
    setRead((previous) => {
      const base =
        previous?.session === session
          ? previous.value
          : port
            ? cachedRecommendedConnectors(port, 'list', undefined)
            : null;
      return base === null
        ? previous
        : {
            session,
            value: {
              ...base,
              items: base.items.map((item) =>
                item.serverKey !== serverKey
                  ? item
                  : {
                      ...item,
                      scopes: item.scopes.map((scope) =>
                        recommendedScopeKey(scope) === scopeKey
                          ? { ...scope, dismissed }
                          : scope,
                      ),
                    },
              ),
            },
          };
    });
  const changeDismissal = async (
    row: McpNeedsYouRow,
    dismissed: boolean,
  ): Promise<void> => {
    if (!port || busy.current) return;
    busy.current = true;
    setPending({ session, id: row.id });
    setFailure(null);
    // Not now also stops a Connect's setup for this connector still writing.
    if (dismissed) host.connectFinish?.stop(row.serverKey);
    try {
      for (const scope of row.scopes) {
        const scopeKey = recommendedScopeKey(scope);
        const intent = `${row.serverKey}:${scopeKey}:${dismissed}`;
        let idempotencyKey = session.intents.get(intent);
        if (!idempotencyKey) {
          idempotencyKey = crypto.randomUUID();
          session.intents.set(intent, idempotencyKey);
        }
        await port.dismiss({
          // The read's scope entry carries names and the Not now flag; the
          // dismissal takes only the scope's identity.
          scope:
            scope.kind === 'project'
              ? { kind: 'project', projectId: scope.projectId }
              : { kind: 'organization', organizationId: scope.organizationId },
          serverKey: row.serverKey,
          dismissed,
          idempotencyKey,
        });
        host.onRecommendationsChanged?.();
        // Each scope's change is its own write, so show it as it lands.
        // The remaining scopes are still sent after the section unmounts
        // (another tab); a changed account refuses them on both hosts.
        if (current.current === session) {
          applyDismissal(row.serverKey, scopeKey, dismissed);
          const stale = reading.current !== 0;
          revision.current++;
          if (stale) reload.current?.();
        }
        // Either direction landing settles the scope: a later Not now or
        // Undo is a new intent with a new key.
        session.intents.delete(`${row.serverKey}:${scopeKey}:true`);
        session.intents.delete(`${row.serverKey}:${scopeKey}:false`);
      }
    } catch {
      if (current.current !== session) return;
      setFailure({
        session,
        id: row.id,
        action: dismissed ? 'dismiss' : 'undo',
      });
      // A refused scope may be gone or already changed: read again so the
      // row shows what was saved.
      // Held busy until it settles, so a retry can't race it.
      try {
        const seq = ++revision.current;
        const generation = recommendedConnectorsReadGeneration(port);
        const value = await port.list();
        if (current.current !== session || seq !== revision.current) return;
        keepRecommendedConnectors(port, 'list', undefined, generation, value);
        setRead({ session, value });
        const landed = value.items.find(
          (item) => item.serverKey === row.serverKey,
        );
        for (const scope of landed?.scopes ?? [])
          if (scope.dismissed === dismissed) {
            const scopeKey = recommendedScopeKey(scope);
            session.intents.delete(`${row.serverKey}:${scopeKey}:true`);
            session.intents.delete(`${row.serverKey}:${scopeKey}:false`);
          }
      } catch {
        // The row keeps its last known state and the failure message.
      }
    } finally {
      if (current.current === session) {
        busy.current = false;
        setPending(null);
      } else for (const reread of readers.get(port) ?? []) reread();
    }
  };

  // A Connect that finished on the host's page wrote: read what it saved.
  const finishedId = host.connectFinish?.result?.id;
  useEffect(() => {
    if (finishedId !== undefined) reload.current?.();
  }, [finishedId]);

  const runUseHere = async (
    row: McpNeedsYouRow,
    writeAccount: NonNullable<McpNeedsYouHost['useHere']>,
    account: McpNeedsYouAccount,
  ): Promise<void> => {
    if (busy.current) return;
    busy.current = true;
    setPending({ session, id: row.id });
    setFailure(null);
    setUsedHere(null);
    host.connectFinish?.clear();
    let result: McpNeedsYouUseHereResult | null = null;
    try {
      result = await writeAccount({
        serverKey: row.serverKey,
        account,
        scopes: row.scopes,
      });
    } catch {
      result = null;
    }
    if (current.current !== session) return;
    busy.current = false;
    setPending(null);
    setUsedHere({ session, name: row.name, result });
    // The list now reads what was written.
    reload.current?.();
  };

  const openDesktopOnly = async (row: McpNeedsYouRow): Promise<void> => {
    if (busy.current) return;
    busy.current = true;
    setPending({ session, id: row.id, openingConnection: true });
    const isCurrent = (): boolean => current.current === session;
    const opened = await host.openConnect(row.serverKey, { isCurrent });
    if (!isCurrent()) return;
    busy.current = false;
    setPending(null);
    setFailure(
      opened === false
        ? { session, id: row.id, action: 'open-connection' }
        : null,
    );
    reload.current?.();
  };
  const open = (row: McpNeedsYouRow): void => {
    if (row.action === 'use-here' && row.account && host.useHere) {
      void runUseHere(row, host.useHere, row.account);
      return;
    }
    if (row.action === 'sign-in' && row.account)
      host.signIn(row.account.connectionId);
    else if (
      (row.action === 'use-here' ||
        row.action === 'open' ||
        row.action === 'review') &&
      row.account
    )
      host.openAccount(row.serverKey, row.account.connectionId);
    else if (row.deviceState === 'desktop-only') void openDesktopOnly(row);
    else {
      // With no usable account yet, the sign-in Connect starts can finish
      // the setup: the host's page turns the new account on here.
      if (row.action === 'connect' && host.connectFinish) {
        // The latest action's result is the one shown.
        setUsedHere(null);
        host.connectFinish.begin({
          serverKey: row.serverKey,
          name: row.name,
          scopes: row.scopes,
        });
      }
      void host.openConnect(row.serverKey);
    }
  };
  // A failure shows on its card's status line, recorded as the banner was.
  useEffect(() => {
    if (failed === null) return;
    recordSurfacedError({
      chokePoint: 'notice',
      surface: 'inline',
      identifier: 'mcp-needs-you',
      text: FAILURES[failed.action].reason,
      textIsSensitive: false,
    });
  }, [failed]);

  const actionFor = (
    row: McpNeedsYouRow,
    aside: boolean,
  ): CustomizeRowSplitAction => {
    const opening = openingConnectionId === row.id;
    const retryingOpen =
      failed?.id === row.id && failed.action === 'open-connection';
    const disabled =
      !opening &&
      (pendingId !== null ||
        (!aside &&
          row.action === 'connect' &&
          host.canConnect?.(
            row.serverKey,
            row.deviceState === 'desktop-only',
          ) === false) ||
        // Without the host's accounts there is no account to open; Not now
        // still works.
        (!aside && row.action === 'open' && host.accounts === 'unknown') ||
        (!aside &&
          row.action === 'sign-in' &&
          row.account !== null &&
          host.canSignIn?.(row.account.connectionId) === false));
    const run = (): void => {
      if (aside) void changeDismissal(row, false);
      else open(row);
    };
    const base = ((): Omit<CustomizeRowSplitAction, 'onPrimary'> => {
      if (aside)
        return {
          label: 'Undo',
          accessibleName: `Undo Not now for ${row.name}`,
          primaryTestId: 'mcp-needs-you-undo',
        };
      switch (row.action) {
        case 'sign-in':
          return {
            label: 'Log in',
            accessibleName: `Log in to ${row.name}`,
            tone: 'sign-in',
            primaryTestId: 'mcp-needs-you-log-in',
          };
        // Neither host's account detail can turn an account back on yet,
        // and an unread project selection can't say whether Use here
        // applies, so these rows only open it.
        case 'review':
        case 'open':
          return {
            label: 'Open',
            accessibleName: `Open ${row.name}`,
            primaryTestId: 'mcp-needs-you-open',
          };
        case 'use-here':
          return {
            label: 'Use here',
            accessibleName: `Use ${row.name} here`,
            tone: 'add',
            primaryTestId: 'mcp-needs-you-use-here',
          };
        case 'connect':
          return retryingOpen
            ? {
                label: 'Try again',
                accessibleName: `Try opening ${row.name} again`,
                primaryTestId: 'mcp-needs-you-connect',
              }
            : row.deviceState
              ? {
                  label: 'View connection',
                  accessibleName: `View the ${row.name} connection`,
                  primaryTestId: 'mcp-needs-you-connect',
                }
              : {
                  label: 'Connect',
                  accessibleName: `Connect ${row.name}`,
                  tone: 'add',
                  primaryTestId: 'mcp-needs-you-connect',
                };
        default: {
          const unhandled: never = row.action;
          return unhandled;
        }
      }
    })();
    return {
      ...base,
      onPrimary: run,
      disabled,
      ...(opening
        ? {
            busy: true,
            label: retryingOpen ? 'Trying again…' : 'Opening connection…',
          }
        : pendingId === row.id
          ? { busy: true, label: 'Saving…' }
          : {}),
    };
  };

  // A connector can be in both lists (some scopes set aside), so each list
  // keeps its own ids.
  const sectionOf = (aside: boolean): string =>
    aside ? 'needs-you-set-aside' : 'needs-you';

  const statusFor = (
    row: McpNeedsYouRow,
    aside: boolean,
  ): JSX.Element | undefined => {
    if (failed?.id === row.id) {
      const copy = FAILURES[failed.action];
      const failure: CustomizeRowFailure = {
        ...copy,
        tone: 'attention',
        // Opening a connection retries from the card's own Try again.
        ...(failed.action === 'open-connection'
          ? {}
          : {
              retry: (): void => {
                void changeDismissal(row, failed.action === 'dismiss');
              },
            }),
      };
      return (
        <CustomizeRowFailureStatus
          entryId={`${sectionOf(aside)}:${row.serverKey}`}
          name={row.name}
          failure={failure}
        />
      );
    }
    const note =
      row.deviceState === 'desktop-only'
        ? 'Desktop only: no account connections'
        : row.deviceState === 'device-copy' && row.action === 'connect'
          ? // The existing detail decides if the local setup can move or
            // needs a separate account connection (REG-3052).
            'Installed on desktop only'
          : null;
    const label = row.account?.label;
    const parts = [
      row.action === 'sign-in' ? 'Expired' : null,
      row.action === 'review' ? 'Your account is turned off' : null,
      note,
    ].filter((part): part is string => part !== null);
    if (!label && parts.length === 0) return undefined;
    return (
      <span className="min-w-0 truncate">
        {label && <span className={REPLAY_BLOCK_CLASS}>{label}</span>}
        {label && parts.length > 0 && ' · '}
        {parts.join(' · ')}
      </span>
    );
  };

  const renderTile = (row: McpNeedsYouRow, aside: boolean): JSX.Element => (
    <RecommendedConnectorTile
      sectionId={sectionOf(aside)}
      serverKey={row.serverKey}
      name={row.name}
      logoUrl={
        value?.items.find((item) => item.serverKey === row.serverKey)?.logoUrl
      }
      desktopOnly={row.deviceState === 'desktop-only'}
      scopes={row.scopes}
      entry={entryFor?.(row.serverKey)}
      McpServerLogoComponent={McpServerLogoComponent}
      testId="mcp-needs-you-row"
      menuTestId="mcp-needs-you-menu"
      status={statusFor(row, aside)}
      action={actionFor(row, aside)}
      menuItems={
        !aside && row.scopes.length > 0
          ? [
              {
                id: 'not-now',
                label: 'Not now',
                disabled: pendingId !== null,
                onSelect: (): void => {
                  void changeDismissal(row, true);
                },
              },
            ]
          : []
      }
    />
  );
  const used =
    (usedHere?.session === session ? usedHere : null) ??
    host.connectFinish?.result ??
    null;
  if (model.count === 0 && model.setAside.length === 0 && used === null)
    return null;
  return (
    <section
      data-testid="mcp-needs-you"
      aria-labelledby="customize-section-needs-you-heading"
      hidden={hidden}
    >
      <RecommendedConnectorsBand
        domId="customize-section-needs-you"
        sectionId="needs-you"
        owners={model.rows.length > 0 ? model.rows : model.setAside}
        count={model.count}
        description="Use a recommended connector in your own chats in the listed projects, with your own account."
        items={model.rows}
        renderTile={(row) => renderTile(row, false)}
      >
        {used &&
          (used.result ? (
            <p role="status" className="pt-3 text-xs fg-secondary text-pretty">
              <span className={REPLAY_BLOCK_CLASS}>{used.name}</span>{' '}
              {summarizeUseHere(used.result)}
            </p>
          ) : (
            <div className="pt-3">
              <ErrorBanner
                errorSource="mcp-needs-you"
                error="Couldn’t turn this connector on. Try Use here again."
              />
            </div>
          ))}
        <RecommendedConnectorsSetAside
          sectionId="needs-you-set-aside"
          testId="mcp-needs-you-set-aside"
          items={model.setAside}
          renderTile={(row) => renderTile(row, true)}
        />
      </RecommendedConnectorsBand>
    </section>
  );
}
