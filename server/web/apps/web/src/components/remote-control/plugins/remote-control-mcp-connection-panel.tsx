'use client';

import {
  installedEntryStatusState,
  type InstalledEntryStatusState,
  type UnifiedEntryConnection,
  type MarketplaceShareAction,
} from '@canopy/ui-shared/lib';
import { Fact, FactList, useInAccountRow } from '@canopy/ui-shared/components';

import {
  useEffect,
  useMemo,
  useState,
  useSyncExternalStore,
  type JSX,
  type ReactNode,
} from 'react';
import {
  curatedMcpDesktopOnly,
  curatedMcpProviderOnly,
  curatedMcpRequiresConnection,
  type CuratedMcpServerEntry,
  type CuratedMcpUrlOption,
} from '@canopy/protocol/mcp-catalog';
import type {
  AccountMcpConnection,
  McpServerIndexEntry,
} from '@canopy/protocol/mcp-servers';
import type { RemoteControlMcpConnectionMetadata } from '@canopy/protocol/remote-control/shell';
import {
  findAccountMcpRow,
  mcpAccountProjectsScopeLabel,
  mcpSignInPlacementOutcomeFor,
  McpSignInPlacementPicker,
  McpSignInPlacementNotice,
  useMcpSignInPlacements,
  type McpSignInPlacementChoice as PlacementChoice,
  McpAccountControls,
  MCP_WORKSPACE_SETTINGS_HINT,
  mcpConnectionStatusLabel,
  mcpDesktopInstallNote,
  type McpServerSelectionRef,
  type UnifiedPluginEntry,
} from '@canopy/ui-app/capability';
import {
  Button,
  ConfirmDialog,
  DetailActionBar,
  DialogModal,
  MarketplaceShareButton,
  InstalledItemStatusControl,
  EntrySurfaceIcon,
  McpSignInPendingStatus,
  Notice,
  ErrorBanner,
} from '@canopy/ui-shared/components';
import {
  accountMcpConnectionRequiresAuth,
  AccountMcpConnectionButtons,
  AccountMcpConnectionFields,
  AccountMcpToolsEditor,
  useAccountMcpConnectionStart,
  type AccountMcpConnectionStart,
  type AccountMcpConnectionTarget,
} from '@/components/remote-control/chat/AccountMcpConnection';
import { useWorkspaceContextOrganizations } from '@/components/workspace-context-organizations-context';
import { webMcpSignInPlacements } from '@/lib/remote-control/mcp-sign-in-placement';
import { useWebMcpSignInPlacementScope } from './use-mcp-sign-in-placement';
import {
  accountMcpStartRequestKey,
  type AccountMcpStartRequests,
} from '@/lib/remote-control/mcp-sign-in-page-state';
import {
  accountMcpEndpointPlan,
  accountMcpEndpointTarget,
} from '@/components/remote-control/chat/account-mcp-endpoints';
import { disconnectAccountMcpConnection } from '@/lib/remote-control/cloud-mcp-service';
import {
  useMcpSavedAdd,
  useRemoteControlMcpAccountActions,
} from './use-remote-control-mcp-account-actions';
import {
  CloudMcpWorkspaceDefaults,
  type McpWorkspaceTarget,
} from './mcp-workspace-default';
import {
  ACCOUNT_MCP_TRY_IT_SOURCE_ID,
  buildTryItPrompt,
  CURATED_MCP_TRY_IT_SOURCE_ID,
} from '@canopy/protocol/try-it';
import dynamic from 'next/dynamic';

const NO_ACCOUNTS: readonly AccountMcpConnection[] = [];

// The panel is in the signed-in layout (Getting started), so a static import
// put the whole Try it launcher on every route's first load (CAN-4359).
const WebTryItPrimaryCta = dynamic(
  () =>
    import('./web-try-it-primary-cta').then(
      (module) => module.WebTryItPrimaryCta,
    ),
  { ssr: false },
);

// Editing is opened explicitly; keep its custom-server form off first load.
const RemoteControlMcpConnectionEditDialog = dynamic(
  () =>
    import('./remote-control-mcp-connection-edit-dialog').then(
      (module) => module.RemoteControlMcpConnectionEditDialog,
    ),
  { ssr: false },
);

/** One MCP server the Marketplace manages at the account level. */
export interface RemoteControlMcpPanelServer {
  /** Stable identity: the unified entry id the row rendered. */
  key: string;
  name: string;
  description: string;
  curated: CuratedMcpServerEntry | null;
  connection: AccountMcpConnection | null;
  accountConnections?: readonly AccountMcpConnection[];
  /** Desktop installs of the same server, shown read-only. */
  deviceCopies: McpServerIndexEntry[];
  connections?: readonly UnifiedEntryConnection[];
}

/**
 * Whether a Marketplace row opens this panel instead of a desktop detail
 * route: curated catalog rows and account connection rows, neither of which
 * the desktop relay can serve.
 */
export function opensMcpConnectionPanel(
  entry: UnifiedPluginEntry,
  rows: readonly McpServerIndexEntry[],
): boolean {
  return (
    entry.ref.type === 'curated-mcp' ||
    (entry.ref.type === 'local-mcp' &&
      findAccountMcpRow(rows, entry.ref.serverId, entry.ref.configId) !==
        undefined)
  );
}

/**
 * Resolves a Marketplace row against the merged MCP rows and the curated
 * catalog. Null when the row is not an account-level server or has gone.
 */
export function resolveRemoteControlMcpPanelServer(
  entry: Pick<UnifiedPluginEntry, 'id' | 'ref' | 'integration'>,
  rows: readonly McpServerIndexEntry[],
  curatedServers: readonly CuratedMcpServerEntry[],
): RemoteControlMcpPanelServer | null {
  const ref = entry.ref;
  if (ref.type === 'curated-mcp') {
    const curated = curatedServers.find((server) => server.key === ref.key);
    if (!curated) return null;
    const account = rows.find(
      (row) => row.scope === 'account' && row.curatedKey === ref.key,
    );
    return {
      accountConnections: rows.flatMap((row) =>
        row.scope === 'account' &&
        row.curatedKey === ref.key &&
        row.accountConnection
          ? [row.accountConnection]
          : [],
      ),
      connections: entry.integration?.connections,
      key: entry.id,
      name: curated.name,
      description: curated.shortDescription,
      curated,
      connection: account?.accountConnection ?? null,
      deviceCopies:
        account?.deviceCopies ??
        rows.filter(
          (row) => row.scope !== 'account' && row.curatedKey === ref.key,
        ),
    };
  }
  if (ref.type !== 'local-mcp') return null;
  const account = findAccountMcpRow(rows, ref.serverId, ref.configId);
  if (!account?.accountConnection) return null;
  const serverKey = account.accountConnection.serverKey;
  return {
    // Every account of this connector, so Add to project replaces the others
    // (CAN-6229) and the account controls see them all.
    accountConnections: rows.flatMap((row) =>
      row.scope === 'account' && row.accountConnection?.serverKey === serverKey
        ? [row.accountConnection]
        : [],
    ),
    key: entry.id,
    name: account.name,
    description: account.description,
    curated:
      curatedServers.find((server) => server.key === account.curatedKey) ??
      null,
    connection: account.accountConnection,
    deviceCopies: account.deviceCopies ?? [],
  };
}

type McpConnectionState = NonNullable<
  RemoteControlMcpConnectionMetadata['connectionState']
>;

function connectionState(
  server: RemoteControlMcpPanelServer,
): McpConnectionState {
  if (server.curated && curatedMcpDesktopOnly(server.curated))
    return 'desktop_only';
  switch (server.connection?.status) {
    case 'CONNECTED':
      return 'connected';
    case 'REAUTH_REQUIRED':
      return 'reauth_required';
    default:
      return 'not_connected';
  }
}

function statusLabel(name: string, state: McpConnectionState): string {
  switch (state) {
    case 'connected':
      return mcpConnectionStatusLabel(name, 'account-connected');
    case 'reauth_required':
      return mcpConnectionStatusLabel(name, 'account-reauth');
    case 'not_connected':
      return mcpConnectionStatusLabel(name, 'account-not-connected');
    case 'desktop_only':
      return 'Desktop only';
  }
}

const DISCONNECT_FAILED = 'Couldn’t disconnect. Try again.';

/**
 * Where a desktop-only server connects (REG-3035): a provider connector links
 * through the user's Claude or Codex account; a server the catalog marks
 * desktop only signs in from the desktop app itself.
 */
function desktopOnlyNotice(
  curated: CuratedMcpServerEntry | null,
  connection: AccountMcpConnection | null,
): string {
  // A connection made before the server was marked desktop only still holds a
  // credential; cloud chats no longer use it, but the user can revoke it.
  if (hasLiveConnection(connection))
    return 'Cloud chats can’t use this server anymore. Connect it from the desktop app, or disconnect it here.';
  return curated && curatedMcpProviderOnly(curated)
    ? 'Connect this server from the desktop app with your Claude or Codex account.'
    : 'Connect this server from the desktop app.';
}

/** A connection that still holds or awaits a credential the user can revoke. */
function hasLiveConnection(
  connection: AccountMcpConnection | null,
): connection is AccountMcpConnection {
  return connection !== null && connection.status !== 'DISCONNECTED';
}

export function connectionTargetOf(
  key: string,
  curated: CuratedMcpServerEntry | null,
  connection: AccountMcpConnection | null,
  state: McpConnectionState,
): AccountMcpConnectionTarget {
  return {
    key,
    serverKey: connection?.serverKey ?? curated?.key ?? '',
    configId: connection?.configId ?? 'default',
    connectionState: state,
    connectionRequiresAuth: accountMcpConnectionRequiresAuth({
      ...(connection === null
        ? {}
        : { connectionId: connection.id, authMode: connection.authMode }),
      connectionRequiresAuth: curated
        ? curatedMcpRequiresConnection(curated)
        : connection?.authMode !== 'NONE',
    }),
    authMode: connection?.authMode,
    ...(connection?.kind === 'CUSTOM'
      ? {}
      : accountMcpEndpointTarget(curated?.urlOptions, connection)),
  };
}

interface McpPanelDetailsProps {
  name: string;
  state: McpConnectionState;
  connection: AccountMcpConnection | null;
  /** The catalog endpoint the connection uses, when the panel can name it. */
  endpoint: CuratedMcpUrlOption | null;
  /** Sign-in was handed to a new tab and has not come back yet. */
  signInPending: boolean;
  providerStatus?: InstalledEntryStatusState;
  versions?: ReactNode;
}

function McpPanelDetails({
  name,
  state,
  connection,
  endpoint,
  signInPending,
  providerStatus,
  versions,
}: McpPanelDetailsProps): JSX.Element | null {
  const inAccountRow = useInAccountRow();
  const status =
    providerStatus?.kind === 'fixed' ? (
      <span className="inline-flex items-center gap-1">
        <InstalledItemStatusControl
          itemName={name}
          state={providerStatus}
          pendingKeys={new Set()}
          testId="remote-control-mcp-panel-provider-status"
        />
        <EntrySurfaceIcon
          surface="desktop"
          testId="remote-control-mcp-panel-provider-surface"
        />
      </span>
    ) : signInPending ? (
      <McpSignInPendingStatus />
    ) : state === 'not_connected' ? (
      mcpConnectionStatusLabel(
        name,
        'account-not-connected',
        hasLiveConnection(connection),
      )
    ) : (
      statusLabel(name, state)
    );
  // In an account's row, as on desktop: no label column, and only a status
  // the row doesn't already say (CAN-8552). The connection's endpoint, server
  // and headers are in Edit, and Other versions on the page.
  if (inAccountRow)
    return state === 'connected' &&
      !signInPending &&
      providerStatus?.kind !== 'fixed' ? null : (
      <p
        className="text-pretty text-s fg-secondary"
        data-testid="remote-control-mcp-panel-status"
      >
        {status}
      </p>
    );
  return (
    <FactList size="s" rowGap="2">
      <Fact label="Status" dataTestId="remote-control-mcp-panel-status">
        {status}
      </Fact>
      {endpoint && (
        <Fact
          label="Endpoint"
          valueTone="secondary"
          dataTestId="remote-control-mcp-panel-endpoint"
        >
          {endpoint.label}
        </Fact>
      )}
      {connection?.upstreamHost && (
        <Fact label="Server" mono valueTone="secondary">
          {connection.upstreamHost}
        </Fact>
      )}
      {connection?.hasExtraHeaders && (
        <Fact
          label="Headers"
          valueTone="secondary"
          dataTestId="remote-control-mcp-panel-custom-headers"
        >
          Custom headers
        </Fact>
      )}
      {versions}
    </FactList>
  );
}

interface McpPanelProjectsProps {
  serverRef: McpServerSelectionRef;
  workspaces: readonly McpWorkspaceTarget[];
  state: McpConnectionState;
  /** The account connection shown, if any. */
  connectionId: string | null;
  /** The person's other accounts of this connector, by configuration. */
  otherAccountConfigIds: readonly string[];
}

/**
 * Signing in never adds the server to a project; this says where it is on
 * and offers to add it, ahead of the tools once it is signed in.
 */
function McpPanelProjects({
  serverRef,
  workspaces,
  state,
  connectionId,
  otherAccountConfigIds,
}: McpPanelProjectsProps): JSX.Element | null {
  if (serverRef.serverId === '') return null;
  if (workspaces.length > 0)
    return (
      <CloudMcpWorkspaceDefaults
        workspaces={workspaces}
        serverRef={serverRef}
        signedIn={state === 'connected'}
        connectionId={connectionId}
        otherAccountConfigIds={otherAccountConfigIds}
      />
    );
  if (state !== 'connected') return null;
  return (
    <p
      className="text-s fg-secondary"
      data-testid="remote-control-mcp-panel-projects-hint"
    >
      {MCP_WORKSPACE_SETTINGS_HINT}
    </p>
  );
}

interface McpPanelConnectProps {
  server: RemoteControlMcpPanelServer;
  target: AccountMcpConnectionTarget;
  start: AccountMcpConnectionStart;
  projects: JSX.Element;
}

function McpPanelConnect({
  server,
  target,
  start,
  projects,
}: McpPanelConnectProps): JSX.Element {
  const needsDesktopSetup =
    (server.curated?.requiredConfigFields?.length ?? 0) > 0;
  return (
    <>
      <AccountMcpConnectionFields
        connection={start}
        target={target}
        serverName={server.name}
        tokenHint={
          needsDesktopSetup ? (
            <p
              className="text-xs fg-secondary"
              data-testid="remote-control-mcp-panel-desktop-setup"
            >
              Enter an access token, or finish setup in the desktop app to log
              in with your own OAuth app.
            </p>
          ) : undefined
        }
      />
      {projects}
    </>
  );
}

interface McpPanelAccountProps {
  server: RemoteControlMcpPanelServer;
  state: McpConnectionState;
  canConnect: boolean;
  target: AccountMcpConnectionTarget;
  start: AccountMcpConnectionStart;
  projects: JSX.Element;
  onRefresh: () => Promise<void>;
}

function McpPanelAccount({
  server,
  state,
  canConnect,
  target,
  start,
  projects,
  onRefresh,
}: McpPanelAccountProps): JSX.Element {
  const connection = server.connection;
  if (state === 'desktop_only')
    return (
      <Notice role="none" data-testid="remote-control-mcp-panel-desktop-only">
        {desktopOnlyNotice(server.curated, connection)}
      </Notice>
    );
  if (!canConnect)
    return (
      <Notice role="none">Create an account to connect MCP servers.</Notice>
    );
  if (state === 'connected' && connection)
    return (
      <>
        {projects}
        <AccountMcpToolsEditor
          key={connection.id}
          entry={{
            connectionState: 'connected',
            connectionId: connection.id,
            enabledTools: connection.enabledTools,
          }}
          onRefresh={onRefresh}
        />
      </>
    );
  return (
    <McpPanelConnect
      server={server}
      target={target}
      start={start}
      projects={projects}
    />
  );
}

/** Disconnect state for the panel's header action and its body error. */
function useMcpPanelDisconnect(
  connectionId: string | undefined,
  onRefresh: () => Promise<unknown>,
): {
  disconnecting: boolean;
  error: string | null;
  clearError: () => void;
  disconnect: () => Promise<void>;
} {
  const [disconnecting, setDisconnecting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const disconnect = async (): Promise<void> => {
    if (connectionId === undefined) return;
    setDisconnecting(true);
    setError(null);
    try {
      if (!(await disconnectAccountMcpConnection(connectionId))) {
        setError(DISCONNECT_FAILED);
        return;
      }
      await onRefresh().catch(() => undefined);
    } finally {
      setDisconnecting(false);
    }
  };
  return {
    disconnecting,
    error,
    clearError: (): void => setError(null),
    disconnect,
  };
}

const subscribeWithoutStartRequests = (): (() => void) => () => undefined;
const noPendingAdd = (): boolean => false;

interface RemoteControlMcpConnectionPanelProps {
  versions?: ReactNode;
  signIn?: AccountMcpConnectionStart;
  startRequests?: AccountMcpStartRequests;
  shareAction?: MarketplaceShareAction;
  server: RemoteControlMcpPanelServer;
  /** The synced desktop's name, when the store reported one. */
  desktopName: string | null;
  /** False for guests, who have no account to connect with. */
  canConnect: boolean;
  onRefresh: () => Promise<void>;
  onClose: () => void;
  /**
   * Cloud projects the server can be added to, the last open one first.
   * Signing in never adds it to one; the panel offers that separately.
   */
  workspaces?: readonly McpWorkspaceTarget[];
}

/**
 * Connect, manage, or disconnect one account MCP server from the web
 * Marketplace (REG-3007). Connecting only signs in: the connection lives on
 * the account, and chats use the server once it is in a project's default
 * plugins or turned on in the chat. A server with more than one endpoint asks
 * which one before it connects (REG-3034). Setup only the desktop can collect
 * (an OAuth app of the user's own) points there instead of being asked for
 * here.
 */
export function RemoteControlMcpConnectionPanel(
  props: RemoteControlMcpConnectionPanelProps,
): JSX.Element {
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const server = useMemo(
    () => ({
      ...props.server,
      connection:
        props.server.accountConnections?.find(
          (connection) => connection.id === selectedId,
        ) ?? props.server.connection,
    }),
    [props.server, selectedId],
  );
  return (
    <RemoteControlMcpConnectionDetail
      key={`${server.key}:${selectedId ?? 'primary'}`}
      {...props}
      server={server}
      signIn={
        server.connection?.id === props.server.connection?.id
          ? props.signIn
          : undefined
      }
      onSelectAccount={setSelectedId}
    />
  );
}

function RemoteControlMcpConnectionDetail({
  shareAction,
  server,
  desktopName,
  canConnect,
  onRefresh,
  onClose,
  workspaces = [],
  versions,
  startRequests,
  signIn,
  onSelectAccount,
}: RemoteControlMcpConnectionPanelProps & {
  /** Shows another of the person's accounts in this panel. */
  onSelectAccount: (connectionId: string) => void;
}): JSX.Element {
  const state = connectionState(server);
  const connection = server.connection;
  const [editing, setEditing] = useState(false);
  const endpointPlan = accountMcpEndpointPlan(
    connection?.kind === 'CUSTOM' ? undefined : server.curated?.urlOptions,
    connection,
  );
  const target = useMemo(
    (): AccountMcpConnectionTarget =>
      connectionTargetOf(server.key, server.curated, connection, state),
    [connection, server.curated, server.key, state],
  );
  const targets = useMemo(
    (): readonly AccountMcpConnectionTarget[] => [target],
    [target],
  );
  const disconnecting = useMcpPanelDisconnect(connection?.id, onRefresh);
  const ownedStart = useAccountMcpConnectionStart(targets, onRefresh, {
    onAttemptStarted: disconnecting.clearError,
    cancelOnUnmount: startRequests !== undefined,
    startRequests,
  });
  const baseStart = signIn ?? ownedStart;
  // Where a new account goes once signed in (CAN-8552): beside the first
  // account's sign-in, and in Add another account.
  const placementScope = useWebMcpSignInPlacementScope(
    canConnect && server.curated && state !== 'desktop_only'
      ? target.serverKey
      : null,
    server.accountConnections ?? NO_ACCOUNTS,
  );
  const [firstPlacement, setFirstPlacement] = useState<PlacementChoice>('all');
  const firstPlacementScope =
    placementScope !== null &&
    (server.accountConnections ?? []).length === 0 &&
    connection === null
      ? placementScope
      : null;
  const start = useMemo(
    (): AccountMcpConnectionStart =>
      firstPlacementScope === null
        ? baseStart
        : {
            ...baseStart,
            start: (startTarget, credentials) => {
              const placementAttemptId =
                startTarget.key === target.key
                  ? firstPlacementScope.begin(
                      startTarget.configId,
                      firstPlacement,
                    )
                  : null;
              return baseStart.start(
                placementAttemptId === null
                  ? startTarget
                  : { ...startTarget, placementAttemptId },
                credentials,
              );
            },
          },
    [baseStart, firstPlacement, firstPlacementScope, target.key],
  );
  const {
    accountId: placementAccountId,
    organizations: placementOrganizations,
  } = useWorkspaceContextOrganizations();
  const placementOutcome = mcpSignInPlacementOutcomeFor(
    useMcpSignInPlacements(webMcpSignInPlacements),
    placementAccountId === null ? null : String(placementAccountId),
    target.serverKey,
    server.accountConnections ?? NO_ACCOUNTS,
  );
  const resetInjectedSignIn = signIn?.reset;
  useEffect(
    () => (): void => {
      resetInjectedSignIn?.(target.key);
    },
    [resetInjectedSignIn, target.key],
  );
  const signsIn =
    canConnect && state !== 'desktop_only' && state !== 'connected';
  const rowState = start.stateFor(target);
  const signInPending = signsIn && rowState.pending;
  const serverRef = useMemo(
    () => ({ serverId: target.serverKey, configId: target.configId }),
    [target.configId, target.serverKey],
  );
  // Desktop only blocks new sign-ins, never revoking one made before it.
  const disconnectable =
    state === 'connected' ||
    state === 'reauth_required' ||
    (state === 'desktop_only' && hasLiveConnection(connection));
  const editableConnection =
    canConnect && state !== 'desktop_only' ? connection : null;
  const canDisconnect = canConnect && connection !== null && disconnectable;
  const [confirmingDisconnect, setConfirmingDisconnect] = useState(false);
  // Add another account, Rename and Make default (CAN-6226), for a curated
  // connector the person already holds an account of.
  const addTemplate = useMemo(
    (): AccountMcpConnectionTarget | null =>
      canConnect &&
      server.curated &&
      state !== 'desktop_only' &&
      (server.accountConnections ?? []).length > 0
        ? connectionTargetOf(server.key, server.curated, null, 'not_connected')
        : null,
    [canConnect, server.accountConnections, server.curated, server.key, state],
  );
  // A row's Sign in runs on the open account through the panel's own
  // controller and target, so the row and the panel share one sign-in, and
  // opens any other account first.
  const rowSignIn = useMemo(
    () =>
      canConnect && server.curated && state !== 'desktop_only'
        ? {
            start,
            target,
            openConnectionId: connection?.id ?? null,
            openAccount: onSelectAccount,
          }
        : null,
    [
      canConnect,
      connection?.id,
      onSelectAccount,
      server.curated,
      start,
      state,
      target,
    ],
  );
  // Remove, Rename and Make default stay offered where Add isn't, such as a
  // connector only the desktop signs in to.
  const accountActions = useRemoteControlMcpAccountActions({
    manageable:
      canConnect &&
      Boolean(server.curated) &&
      (server.accountConnections ?? []).length > 0,
    template: addTemplate,
    signIn: rowSignIn,
    startRequests,
    placement: placementScope,
    onRefresh,
  });
  const addKey = accountMcpStartRequestKey({
    serverKey: target.serverKey,
    addAccount: true,
  });
  const addBusy = useSyncExternalStore(
    startRequests?.subscribe ?? subscribeWithoutStartRequests,
    () => startRequests?.getSnapshot().has(addKey) ?? false,
    noPendingAdd,
  );
  const { savedAdd, recovery, connectionRecovery } = useMcpSavedAdd(
    startRequests,
    target.serverKey,
    // The exact-link panel has no account list.
    server.accountConnections === undefined ? target.configId : undefined,
  );
  const accountConnections = server.accountConnections ?? [];
  const pendingSavedAccount = accountConnections.find(
    (account) =>
      account.serverKey === target.serverKey &&
      account.configId === savedAdd?.configId &&
      account.status === 'PENDING',
  );
  const stalePendingId =
    pendingSavedAccount &&
    connectionRecovery?.isPending(pendingSavedAccount.configId)
      ? pendingSavedAccount.id
      : undefined;
  const awaitingAccountRead =
    savedAdd !== undefined &&
    (accountConnections.length === 0 ||
      (stalePendingId !== undefined && connection?.id === stalePendingId));
  // Adding an account to a project replaces the connector's other accounts
  // there (CAN-6229).
  const otherAccountConfigIds = useMemo(
    (): readonly string[] =>
      (server.accountConnections ?? []).flatMap((account) =>
        account.kind === 'CURATED' && account.configId !== serverRef.configId
          ? [account.configId]
          : [],
      ),
    [server.accountConnections, serverRef.configId],
  );
  const projects = (
    <McpPanelProjects
      serverRef={serverRef}
      workspaces={workspaces}
      state={state}
      connectionId={connection?.id ?? null}
      otherAccountConfigIds={otherAccountConfigIds}
    />
  );

  // With an accounts list, these describe the account it shows and sit in
  // its row; otherwise they are the panel's own.
  const details = (
    <McpPanelDetails
      name={server.name}
      versions={versions}
      state={state}
      connection={connection}
      endpoint={endpointPlan.kind === 'fixed' ? endpointPlan.option : null}
      signInPending={signInPending}
      providerStatus={
        server.curated
          ? installedEntryStatusState(
              { type: 'curated-mcp', key: server.curated.key },
              {
                kind: 'unsupported',
                reason: 'Status is unavailable here.',
              },
              server.connections,
            )
          : undefined
      }
    />
  );
  const account = (
    <McpPanelAccount
      server={server}
      state={state}
      canConnect={canConnect}
      target={target}
      start={start}
      projects={projects}
      onRefresh={onRefresh}
    />
  );
  const deviceCopyNote =
    server.deviceCopies.length > 0 ? (
      <p
        className="text-s fg-secondary"
        data-testid="remote-control-mcp-panel-device-copy"
      >
        {mcpDesktopInstallNote(
          server.name,
          desktopName,
          !canConnect || state !== 'not_connected',
        )}
      </p>
    ) : null;

  return (
    <>
      <DialogModal
        onClose={onClose}
        title={server.name}
        // The standard action bar in the title bar, before close:
        // [Disconnect] [Edit] [Share] [Sign in].
        topRightActions={
          <DetailActionBar
            dataTestId="remote-control-mcp-panel-actions"
            secondary={
              canDisconnect || editableConnection ? (
                <>
                  {canDisconnect && (
                    <Button
                      variant="destructive"
                      size="compact"
                      disabled={rowState.busy || disconnecting.disconnecting}
                      onClick={() => setConfirmingDisconnect(true)}
                      data-testid="remote-control-mcp-panel-disconnect"
                    >
                      {disconnecting.disconnecting
                        ? 'Disconnecting…'
                        : 'Disconnect'}
                    </Button>
                  )}
                  {editableConnection && (
                    <Button
                      variant="secondary"
                      size="compact"
                      disabled={
                        rowState.busy ||
                        signInPending ||
                        disconnecting.disconnecting
                      }
                      onClick={() => setEditing(true)}
                      data-testid="remote-control-mcp-panel-edit"
                    >
                      Edit
                    </Button>
                  )}
                </>
              ) : undefined
            }
            share={
              shareAction ? (
                <MarketplaceShareButton
                  action={shareAction}
                  name={server.name}
                  placement="detail"
                  dataTestId="remote-control-mcp-panel-share"
                />
              ) : undefined
            }
            // An account that can connect keeps the connect flow, with its
            // endpoint choice and waiting state, as the Install primary.
            // Everyone else gets Try it (CAN-4359).
            primary={
              awaitingAccountRead ? undefined : signsIn ? (
                <AccountMcpConnectionButtons
                  connection={start}
                  target={target}
                  serverName={server.name}
                  size="compact"
                  renderPrimaryAction={({
                    onInstall,
                    disabled,
                    busy,
                    busyLabel,
                  }) => (
                    <WebTryItPrimaryCta
                      capability={{
                        kind: 'mcp',
                        sourceId: server.curated
                          ? CURATED_MCP_TRY_IT_SOURCE_ID
                          : ACCOUNT_MCP_TRY_IT_SOURCE_ID,
                        catalogId: server.curated?.key ?? target.serverKey,
                        name: server.name,
                      }}
                      prompt={buildTryItPrompt({
                        kind: 'mcp',
                        name: server.name,
                        description: server.description,
                        tryNowPrompt: server.curated?.tryNowPrompt,
                      })}
                      installation="not-installed"
                      onInstall={onInstall}
                      installDisabled={disabled}
                      installBusy={busy}
                      installBusyLabel={busyLabel}
                    />
                  )}
                />
              ) : (
                <WebTryItPrimaryCta
                  capability={{
                    kind: 'mcp',
                    sourceId: server.curated
                      ? CURATED_MCP_TRY_IT_SOURCE_ID
                      : ACCOUNT_MCP_TRY_IT_SOURCE_ID,
                    catalogId: server.curated?.key ?? target.serverKey,
                    name: server.name,
                  }}
                  prompt={buildTryItPrompt({
                    kind: 'mcp',
                    name: server.name,
                    description: server.description,
                    tryNowPrompt: server.curated?.tryNowPrompt,
                  })}
                  runtimeSelections={
                    state === 'connected'
                      ? {
                          skillRefs: [],
                          pluginRefs: [],
                          mcpServerRefs: [serverRef],
                        }
                      : undefined
                  }
                  // Connecting happens above for an account that can; a
                  // guest or a desktop-only server tries with the catalog
                  // identity, never a silent connect.
                  installation={
                    state === 'connected' || connection?.status === 'CONNECTED'
                      ? 'installed'
                      : 'not-installed'
                  }
                  installDisabled={!canConnect || state === 'desktop_only'}
                  onInstall={(): void => {
                    void start.start(target);
                  }}
                />
              )
            }
          />
        }
        maxWidth="md"
        headerBorder={false}
        dataTestId="remote-control-mcp-connection-panel"
        trapFocus
      >
        <div className="flex flex-col gap-5">
          {server.description && (
            <p className="text-s fg-secondary">{server.description}</p>
          )}
          {accountConnections.length > 0 || recovery || connectionRecovery ? (
            <>
              {versions ? (
                <FactList size="s" rowGap="2">
                  {versions}
                </FactList>
              ) : null}
              <McpAccountControls
                serverName={server.name}
                connections={accountConnections}
                selected={
                  connection ? { kind: 'account', id: connection.id } : null
                }
                actions={accountActions}
                addPending={
                  pendingSavedAccount !== undefined &&
                  !stalePendingId &&
                  !savedAdd?.authorizationEnded
                }
                addBusy={addBusy}
                addRecovery={recovery && { ...recovery, stalePendingId }}
                connectionRecovery={connectionRecovery}
                addPlacement={placementScope}
                placementNotice={
                  placementOutcome ? (
                    <McpSignInPlacementNotice
                      outcome={placementOutcome.outcome}
                      scopeLabel={mcpAccountProjectsScopeLabel(
                        placementOutcome.scopeKey,
                        placementOrganizations,
                      )}
                      onDismiss={(): void =>
                        webMcpSignInPlacements.dismiss(
                          placementOutcome.attemptId,
                        )
                      }
                    />
                  ) : null
                }
                onSelect={(selection): void => {
                  if (selection.kind === 'account')
                    onSelectAccount(selection.id);
                }}
                details={
                  awaitingAccountRead ? null : (
                    <div className="flex min-w-0 flex-col gap-5">
                      {details}
                      {account}
                    </div>
                  )
                }
                disabled={
                  rowState.busy || signInPending || disconnecting.disconnecting
                }
              />
              {deviceCopyNote}
            </>
          ) : (
            <>
              {details}
              {deviceCopyNote}
              {firstPlacementScope && signsIn ? (
                <McpSignInPlacementPicker
                  // A first account replaces no one.
                  offer={{
                    scopeLabel: firstPlacementScope.scopeLabel,
                    holderName: null,
                    choice: firstPlacement,
                    onChoice: setFirstPlacement,
                  }}
                  disabled={rowState.busy || signInPending}
                  testId="remote-control-mcp-panel-placement"
                />
              ) : null}
              {account}
            </>
          )}
          <ErrorBanner
            errorSource="portal-mcp-connection-detail-disconnecting"
            className=""
            error={disconnecting.error}
          />
        </div>
      </DialogModal>
      {confirmingDisconnect && (
        <ConfirmDialog
          title={`Disconnect ${server.name}?`}
          message="Cloud chats stop using this server until you connect it again."
          confirmLabel="Disconnect"
          busyLabel="Disconnecting…"
          busy={disconnecting.disconnecting}
          destructive
          onConfirm={() => {
            start.cancelAuthorization(target.key);
            start.reset(target.key);
            void disconnecting
              .disconnect()
              .finally(() => setConfirmingDisconnect(false));
          }}
          onCancel={() => setConfirmingDisconnect(false)}
          dataTestId="remote-control-mcp-panel-disconnect-confirm"
        />
      )}
      {editableConnection && editing && (
        <RemoteControlMcpConnectionEditDialog
          open={editing}
          connection={editableConnection}
          onOpenChange={setEditing}
          onSaved={() => void onRefresh().catch(() => undefined)}
        />
      )}
    </>
  );
}
