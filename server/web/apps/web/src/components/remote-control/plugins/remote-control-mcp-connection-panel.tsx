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

const WebTryItPrimaryCta = dynamic(
  () =>
    import('./web-try-it-primary-cta').then(
      (module) => module.WebTryItPrimaryCta,
    ),
  { ssr: false },
);

const RemoteControlMcpConnectionEditDialog = dynamic(
  () =>
    import('./remote-control-mcp-connection-edit-dialog').then(
      (module) => module.RemoteControlMcpConnectionEditDialog,
    ),
  { ssr: false },
);

export interface RemoteControlMcpPanelServer {
  key: string;
  name: string;
  description: string;
  curated: CuratedMcpServerEntry | null;
  connection: AccountMcpConnection | null;
  accountConnections?: readonly AccountMcpConnection[];
  deviceCopies: McpServerIndexEntry[];
  connections?: readonly UnifiedEntryConnection[];
}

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

function desktopOnlyNotice(
  curated: CuratedMcpServerEntry | null,
  connection: AccountMcpConnection | null,
): string {
  if (hasLiveConnection(connection))
    return 'Cloud chats can’t use this server anymore. Connect it from the desktop app, or disconnect it here.';
  return curated && curatedMcpProviderOnly(curated)
    ? 'Connect this server from the desktop app with your Claude or Codex account.'
    : 'Connect this server from the desktop app.';
}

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
  endpoint: CuratedMcpUrlOption | null;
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
  connectionId: string | null;
  otherAccountConfigIds: readonly string[];
}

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
  desktopName: string | null;
  canConnect: boolean;
  onRefresh: () => Promise<void>;
  onClose: () => void;
  workspaces?: readonly McpWorkspaceTarget[];
}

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
  const disconnectable =
    state === 'connected' ||
    state === 'reauth_required' ||
    (state === 'desktop_only' && hasLiveConnection(connection));
  const editableConnection =
    canConnect && state !== 'desktop_only' ? connection : null;
  const canDisconnect = canConnect && connection !== null && disconnectable;
  const [confirmingDisconnect, setConfirmingDisconnect] = useState(false);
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
