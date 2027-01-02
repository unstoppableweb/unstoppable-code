import { DesktopMcpManagementSections } from '../mcp/DesktopMcpManagementSections';
import { useCurrentUiStateReporter } from '@/hooks/useCurrentUiStateReporter';
import {
  useCallback,
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type JSX,
  type ReactNode,
} from 'react';
import {
  curatedMcpDesktopOnly,
  curatedMcpSignsInOnDevice,
  curatedMcpProviderOnly,
  type CuratedMcpServerEntry,
} from '@canopy/protocol/mcp-catalog';
import type { AccountMcpClientSetup } from '@canopy/protocol/mcp-servers';
import { flattenMcpServerRows } from '@canopy/desktop-shared/lib/mcp-server-rows';
import { getMcpHttpAuthDefault } from '@canopy/execution-engine/lib/mcp-http-auth';
import { useMarketplaceOAuth } from '@/hooks/useMarketplaceOAuth';
import { mcpSignInTargetKey } from '@canopy/app-state/mcp-sign-in';
import type {
  AccountMcpConnection,
  McpHttpAuthHandler,
  McpServerDataView,
  McpServerIndexEntry,
  McpServerStatusEntry,
} from '@canopy/execution-engine/types/mcp-servers';
import {
  Button,
  MCP_SIGN_IN_WAITING_LABEL,
  MCP_SIGN_IN_CANCEL_LABEL,
  PluginAccountConnection,
  PluginConnectionNotice,
  type UnifiedEntryFoldedPlugin,
} from '@canopy/ui-shared';
import {
  DetailFactError,
  DetailPageActions,
  PluginConfigurationButton,
  ErrorBanner,
  Notice,
} from '@canopy/ui-shared/components';
import {
  McpAccountProjectsSection,
  McpSignInPlacementPicker,
  type McpSignInPlacementOffer,
} from '@canopy/ui-app';
import {
  hasMcpServerRef,
  mcpSignInPlacementBesideConnect,
} from '@canopy/ui-app/capability';
import {
  MCP_CONNECTS_ON_THIS_COMPUTER,
  MCP_SHARED_ACROSS_HARNESSES,
  MCP_WORKSPACE_SETTINGS_HINT,
  McpConnectActionButton,
  McpProviderOnlyGuidance,
  McpServerConfigurationSection,
  curatedMcpAddTarget,
  mcpAppRouteDescription,
  mcpAppRouteTitle,
  mcpConnectionStatusLabel,
  mcpConnectToAccountDescription,
  mcpCustomSetupStaysDescription,
  mcpFoldedPluginSkillsNote,
  useMcpSignInSession,
  type CuratedMcpDeviceServer,
  type CuratedMcpReplacedDeviceServer,
  type McpConnectionCopyState,
  type McpServerConfigurationSummary,
} from '@canopy/ui-app/capability';
import { formatDateOrEmpty } from '@canopy/ui-shared/lib/format-date';
import { REPLAY_BLOCK_CLASS } from '@canopy/ui-shared/lib/replay-privacy';
import { useCloudAccountAvailable } from '@/lib/cloud-account';
import { AccountMcpDetails } from '../mcp/AccountMcpControls';
import {
  useAccountMcpActions,
  accountMcpConnectionKey,
  accountMcpConfigurationKey,
  type AccountMcpConnectOutcome,
} from '@/hooks/useAccountMcpActions';
import { accountMcpCatalogConnectStep } from '../mcp/accountMcpConnectSteps';
import type { AccountMcpDetailSignIn } from '../mcp/useAccountMcpActionRequests';
import { useLoginEnded } from './useLoginEnded';
import { CuratedDetail } from '../mcp/McpBrowseDialog';
import {
  McpServerDialog,
  curatedInitialUrl,
  curatedRequiresProviderAuth,
  oauthFromCuratedHints,
  validateCuratedSetup,
} from '../pages/McpServersTab';
import { useCanopyCloudAccountState } from '@/hooks/useCanopyCloudAccountState';
import { readRemoteControlContext } from '@/stores/remoteControlStore';
import {
  desktopMcpSignIn,
  type DesktopMcpSaveReceipt,
} from '@/lib/desktopMcpSignIn';
import { useSettledSetUpHarnesses } from '@/hooks/useSetUpHarnesses';
import { toAppError, type AppError } from '@canopy/protocol/app-errors';
import { reportClientAppError } from '@canopy/desktop-instrumentation/client';
import { useCustomizeDiscoveryEnabled } from '@canopy/ui-app/customize-discovery';
import { pointRefsAt } from '@/lib/mcpServerRefs';
import {
  loadMcpServerUnlessGone,
  presentMcpRewriteFailure,
  sendMcpRetire,
} from '@/lib/mcpRewriteFailure';
import { stableStringify } from '@canopy/desktop-shared/lib/stable-hash';
import {
  matchesStockCuratedServer,
  stockCuratedServerData,
} from './curatedStockServer';
import {
  useDesktopMcpAccountProjectsScope,
  useMcpAccountProjectInputs,
  useOtherAccountConfigIds,
} from '@/lib/workspaceDefaultMcp';
import { PluginHarnessStatus } from './PluginHarnessStatus';
import {
  useFoldedPluginInstall,
  type FoldedPluginInstallState,
} from './useFoldedPluginInstall';
import { brandText } from '@/lib/brand';

const LOGIN_CANCELLED = 'Login was cancelled. Connect again to retry.';
const LOGIN_FAILED = 'Couldn’t connect to this server. Connect again to retry.';

type McpConnectionSource =
  | { entry: CuratedMcpServerEntry; localServer?: McpServerIndexEntry }
  | { entry?: undefined; localServer: McpServerIndexEntry };

type CuratedMcpConnectionDetailProps = McpConnectionSource & {
  installedServerId: string | null;
  mcpServers: readonly McpServerIndexEntry[];
  mcpAuthDefault: McpHttpAuthHandler | null;
  autoConnect?: boolean;
  accountConnectionsAvailable?: boolean;
  accountSignIn?: AccountMcpDetailSignIn;
  foldedPlugin?: UnifiedEntryFoldedPlugin;
  installFoldedPluginRequest?: number;
  accountConnection?: AccountMcpConnection;
  accountConnectionBehindDevice?: AccountMcpConnection;
  providerConnections?: ReactNode;
  statusContent?: ReactNode;
  otherVersions?: ReactNode;
  renderAccounts?: (accountDetails: ReactNode) => ReactNode;
  signInPlacement?: {
    readonly offer: McpSignInPlacementOffer;
    readonly begin: (configId: string) => string | null;
  } | null;
  renderPrimaryAction?: (input: CuratedMcpPrimaryActionInput) => ReactNode;
  onServersChanged: () => Promise<void>;
  onEditorOpenChange?: (open: boolean) => void;
  onBusyChange?: (busy: boolean) => void;
  onDeleted?: () => void;
  onLoginEnded?: (reason: string) => void;
  onHoldReturn?: (held: boolean) => void;
  identity?: { logo: ReactNode; publisher: ReactNode; worksWith?: ReactNode };
};

export interface CuratedMcpPrimaryActionInput {
  installation: 'pending' | 'installed' | 'not-installed';
  onInstall: () => void;
  installLabel: 'Install' | 'Add' | 'Connect' | 'Reconnect';
  installBusy: boolean;
  installDisabled?: boolean;
  secondaryInstallAction: ReactNode;
  mcpServerRef: { serverId: string; configId: string } | null;
}

interface AccountSetupRequest {
  entry: CuratedMcpServerEntry;
  configId: string;
  clientSetup?: AccountMcpClientSetup;
  endpointUrl?: string;
  replaces?: DeviceReplacement;
  placementAttemptId?: string;
  accountId: string;
}

const SIGN_IN_TO_CONNECT = 'Log in to connect account servers.';

const NO_OTHER_ACCOUNTS: readonly string[] = [];

const REPLACE_DEVICE_FAILED =
  "Connected to your account, but couldn't remove the copy on this desktop. Try again.";

function deviceSetupChangedMessage(name: string): string {
  return `${name} is connected to your account. Its setup on this desktop changed while you signed in, so it wasn't removed.`;
}

function connectionCopyState(input: {
  accountConnection: AccountMcpConnection | undefined;
  connected: boolean;
  installed: boolean;
  accountReady: boolean;
  replacesDevice: boolean;
  accountBehindConnected: boolean;
}): McpConnectionCopyState {
  if (input.accountConnection) {
    if (input.connected) return 'account-connected';
    return input.accountConnection.status === 'REAUTH_REQUIRED'
      ? 'account-reauth'
      : 'account-not-connected';
  }
  if (!input.installed)
    return input.accountReady
      ? 'account-not-connected'
      : 'device-not-connected';
  if (input.accountBehindConnected) return 'account-connected';
  if (input.connected)
    return input.replacesDevice ? 'device-connected-only' : 'device-connected';
  return input.replacesDevice
    ? 'account-not-connected'
    : 'device-not-connected';
}

type DeviceAccountRoute =
  | {
      readonly kind: 'reuse';
      readonly replaces: DeviceReplacement;
      readonly connection: AccountMcpConnection;
    }
  | {
      readonly kind: 'sign-in';
      readonly entry: CuratedMcpServerEntry;
      readonly configId: string;
      readonly replaces: DeviceReplacement;
    };

interface DeviceReplacement extends CuratedMcpReplacedDeviceServer {
  readonly fingerprint: string;
}

type ReplacingConnection = Pick<AccountMcpConnection, 'serverKey' | 'configId'>;

interface PendingRetire {
  readonly replaced: DeviceReplacement;
  readonly connection: ReplacingConnection;
  readonly accountId: string | null | undefined;
}

function deviceServerOf(
  entry: CuratedMcpServerEntry,
  server: McpServerDataView,
): CuratedMcpDeviceServer {
  return {
    id: server.definition.id,
    type: server.definition.type,
    configIds: server.configs.map((config): string => config.id),
    ...(server.definition.httpAuthHandler
      ? { httpAuthHandler: server.definition.httpAuthHandler }
      : {}),
    matchesCatalogDefaults: matchesStockCuratedServer(entry, server),
  };
}

export function CuratedMcpConnectionDetail(
  props: CuratedMcpConnectionDetailProps,
): JSX.Element {
  if (props.entry && curatedMcpProviderOnly(props.entry)) {
    return (
      <ProviderOnlyConnectionDetail
        entry={props.entry}
        statusContent={props.statusContent}
        foldedPlugin={props.foldedPlugin}
        installFoldedPluginRequest={props.installFoldedPluginRequest ?? 0}
        providerConnections={props.providerConnections}
        renderPrimaryAction={props.renderPrimaryAction}
        identity={props.identity}
      />
    );
  }
  return <AppMcpConnectionDetail {...props} />;
}

function ProviderOnlyConnectionDetail({
  entry,
  statusContent,
  foldedPlugin,
  installFoldedPluginRequest,
  providerConnections,
  renderPrimaryAction,
  identity,
}: {
  identity?: CuratedMcpConnectionDetailProps['identity'];
  entry: CuratedMcpServerEntry;
  statusContent: ReactNode;
  foldedPlugin: UnifiedEntryFoldedPlugin | undefined;
  installFoldedPluginRequest: number;
  providerConnections: ReactNode;
  renderPrimaryAction?: (input: CuratedMcpPrimaryActionInput) => ReactNode;
}): JSX.Element {
  const { pluginInstall, installFoldedPlugin } = useFoldedPluginInstall(
    foldedPlugin,
    installFoldedPluginRequest,
  );
  const secondary =
    foldedPlugin && pluginInstall.status !== 'installed' ? (
      <InstallSkillsButton
        pluginInstall={pluginInstall}
        onInstall={installFoldedPlugin}
      />
    ) : undefined;
  const primary = renderPrimaryAction?.({
    installation: 'installed',
    onInstall: (): void => {},
    installLabel: 'Install',
    installBusy: false,
    secondaryInstallAction: undefined,
    mcpServerRef: null,
  });
  return (
    <>
      {(secondary || primary) && (
        <DetailPageActions secondary={secondary} primary={primary} />
      )}
      <CuratedDetail
        flush
        entry={entry}
        installedServerId={null}
        statusContent={statusContent}
        {...identity}
        routes={{
          others: (
            <>
              <FoldedPluginStatus
                foldedPlugin={foldedPlugin}
                pluginInstall={pluginInstall}
              />
              {providerConnections ?? <McpProviderOnlyGuidance entry={entry} />}
            </>
          ),
        }}
      />
    </>
  );
}

function InstallSkillsButton({
  pluginInstall,
  onInstall,
}: {
  pluginInstall: FoldedPluginInstallState;
  onInstall: () => Promise<void>;
}): JSX.Element {
  return (
    <Button
      variant="secondary"
      size="compact"
      data-testid="mcp-browse-detail-install-skills"
      disabled={pluginInstall.status === 'installing'}
      onClick={() => void onInstall()}
    >
      {pluginInstall.status === 'installing'
        ? 'Installing skills…'
        : 'Install skills only'}
    </Button>
  );
}

function FoldedPluginStatus({
  foldedPlugin,
  pluginInstall,
}: {
  foldedPlugin: UnifiedEntryFoldedPlugin | undefined;
  pluginInstall: FoldedPluginInstallState;
}): JSX.Element | null {
  if (foldedPlugin && pluginInstall.status === 'installed')
    return (
      <p
        className="text-xs fg-secondary"
        data-testid="mcp-browse-detail-skills-installed"
      >
        {`${foldedPlugin.name} skills are installed.`}
      </p>
    );
  if (pluginInstall.status === 'error' && pluginInstall.message)
    return (
      <ErrorBanner
        errorSource="mcp-browse-detail-skills-error"
        errorRecordingDisabled={pluginInstall.recorded === true}
        className=""
        error={pluginInstall.message}
        testId="mcp-browse-detail-skills-error"
      />
    );
  return null;
}

function AppMcpConnectionDetail({
  entry,
  localServer,
  installedServerId,
  mcpServers,
  mcpAuthDefault,
  autoConnect = false,
  accountConnectionsAvailable,
  accountSignIn,
  foldedPlugin,
  installFoldedPluginRequest = 0,
  accountConnection: givenAccountConnection,
  accountConnectionBehindDevice,
  providerConnections,
  renderPrimaryAction,
  onServersChanged,
  onEditorOpenChange,
  onBusyChange,
  onDeleted,
  onLoginEnded,
  onHoldReturn,
  statusContent,
  otherVersions,
  identity,
  renderAccounts,
  signInPlacement = null,
}: CuratedMcpConnectionDetailProps): JSX.Element {
  const desktopOnly = entry !== undefined && curatedMcpDesktopOnly(entry);
  const signsInOnDevice =
    entry !== undefined && curatedMcpSignsInOnDevice(entry);
  const accountConnection = desktopOnly ? undefined : givenAccountConnection;
  const cloudLeftover =
    desktopOnly && givenAccountConnection?.status !== 'DISCONNECTED'
      ? givenAccountConnection
      : undefined;
  const accountConnectionsEnabled = useCloudAccountAvailable();
  const accountActions = useAccountMcpActions(onServersChanged);
  const [accountSetup, setAccountSetup] = useState<AccountSetupRequest | null>(
    null,
  );
  const accountSetupRef = useRef(accountSetup);
  accountSetupRef.current = accountSetup;
  const accountFlowKey = accountConnection
    ? accountMcpConnectionKey(accountConnection)
    : (localServer?.id ??
      installedServerId ??
      (entry ? accountMcpConfigurationKey(entry.key) : undefined));
  const pageOwnedSignIn = foldedPlugin ? undefined : accountSignIn;
  const reportDetailPending = accountSignIn?.reportDetailPending;
  const detailPending = accountActions.pending;
  const detailSetupKey = accountSetup ? accountFlowKey : undefined;
  const { pluginInstall, installFoldedPlugin } = useFoldedPluginInstall(
    foldedPlugin,
    installFoldedPluginRequest,
  );
  const [deviceRead, setDeviceRead] = useState<{
    scope: string;
    run: number;
    probe: boolean;
    connect: boolean;
    server: McpServerDataView;
    statuses: McpServerStatusEntry[];
  }>();
  const [accountStatus, setAccountStatus] = useState<McpServerStatusEntry>();
  const [editorOpen, setEditorOpen] = useState(false);
  const [moveConnection, setMoveConnection] = useState<AccountMcpConnection>();
  const [moveEditorOpen, setMoveEditorOpen] = useState(false);
  const [managementBusy, setManagementBusy] = useState(false);
  useEffect(() => {
    onEditorOpenChange?.(editorOpen || moveEditorOpen);
    return (): void => onEditorOpenChange?.(false);
  }, [editorOpen, moveEditorOpen, onEditorOpenChange]);
  const [saving, setSaving] = useState(false);
  const [capturingSetup, setCapturingSetup] = useState(false);
  const setupCapturePending = useRef(false);
  const mounted = useRef(true);
  const onManagementBusyChange = useCallback(
    (busy: boolean): void => {
      if (!mounted.current) return;
      setManagementBusy(busy);
      reportDetailPending?.(
        new Set([
          ...detailPending,
          ...(busy && accountFlowKey ? [accountFlowKey] : []),
        ]),
      );
    },
    [accountFlowKey, detailPending, reportDetailPending],
  );
  useEffect((): (() => void) | undefined => {
    if (!reportDetailPending) return undefined;
    reportDetailPending(
      new Set([
        ...Array.from(detailPending),
        ...(detailSetupKey ? [detailSetupKey] : []),
        ...((saving || managementBusy || capturingSetup) && accountFlowKey
          ? [accountFlowKey]
          : []),
      ]),
    );
    return (): void => reportDetailPending(new Set());
  }, [
    accountFlowKey,
    capturingSetup,
    detailPending,
    detailSetupKey,
    managementBusy,
    reportDetailPending,
    saving,
  ]);
  const [error, setError] = useState('');
  const [refreshError, setRefreshError] = useState('');
  const [guidance, setGuidance] = useState<string>();
  const [harnessInstallFailure, setHarnessInstallFailure] = useState<{
    readonly reason: string;
  }>();
  const [moveNotice, setMoveNotice] = useState<string>();
  const [moveFailure, setMoveFailure] = useState<AppError>();
  const [pendingRetire, setPendingRetire] = useState<PendingRetire>();
  const [retryingRetire, setRetryingRetire] = useState(false);
  const [replacingDevice, setReplacingDevice] = useState(false);
  const statusGeneration = useRef(0);
  const { account } = useCanopyCloudAccountState();
  const catalogSessionKey = entry
    ? JSON.stringify(['catalog', entry.key])
    : undefined;
  const accountId = account ? (account.account?.id ?? null) : undefined;
  const accountIdRef = useRef(accountId);
  accountIdRef.current = accountId;
  const [firstAccountId, setFirstAccountId] = useState(accountId);
  if (firstAccountId === undefined && accountId !== undefined)
    setFirstAccountId(accountId);
  const savedInstallController = useRef<AbortController | undefined>(undefined);
  const abortSavedInstall = useCallback((): void => {
    const controller = savedInstallController.current;
    savedInstallController.current = undefined;
    controller?.abort();
  }, []);
  useLayoutEffect(
    () => abortSavedInstall,
    [abortSavedInstall, accountId, catalogSessionKey, accountConnection?.id],
  );
  const installation = useMcpSignInSession(
    desktopMcpSignIn,
    accountId,
    accountConnection ? undefined : catalogSessionKey,
  );
  const savedTarget = installation.state?.target;
  const deviceId = accountConnection
    ? undefined
    : (installedServerId ?? savedTarget?.serverId);
  const server =
    deviceRead?.server.definition.id === deviceId
      ? (deviceRead?.server ?? null)
      : null;
  const persistedRow = useMemo(
    () =>
      flattenMcpServerRows(mcpServers).find(
        (row) => row.id === deviceId && row.updatedAt !== '',
      ),
    [deviceId, mcpServers],
  );
  const handler =
    server?.definition.type === 'http'
      ? getMcpHttpAuthDefault(server.definition, persistedRow, mcpAuthDefault)
      : undefined;
  const activeConfig = server?.configs.find((config) => config.enabled);
  const target = server &&
    activeConfig && {
      serverId: server.definition.id,
      configId: activeConfig.id,
    };
  const savedKey = savedTarget && mcpSignInTargetKey(savedTarget);
  const deviceKey = target
    ? mcpSignInTargetKey(target)
    : deviceId
      ? savedTarget?.serverId === deviceId
        ? savedKey
        : JSON.stringify(['definition', deviceId])
      : undefined;
  const device = useMcpSignInSession(
    desktopMcpSignIn,
    accountId,
    deviceKey !== savedKey ? deviceKey : undefined,
    deviceId,
  );
  const login = deviceKey && deviceKey !== savedKey ? device : installation;
  const definitionRevision = login.state?.definitionRevision ?? 0;
  const readScope = JSON.stringify({
    deviceId,
    accountId,
    accountConnectionId: accountConnection?.id,
    definitionRevision,
    mcpAuthDefault,
    updatedAt: persistedRow?.updatedAt,
    scope: persistedRow?.scope,
    authHandler: persistedRow?.authHandler,
  });
  const currentScope = useRef(readScope);
  currentScope.current = readScope;
  const session = login.session;
  const definitionIsCurrent = useCallback(
    (): boolean =>
      mounted.current &&
      deviceRead?.scope === currentScope.current &&
      deviceRead?.run === statusGeneration.current &&
      (session?.store.getState().definitionRevision ?? 0) ===
        definitionRevision,
    [deviceRead, session, definitionRevision],
  );
  const freshDefinition = definitionIsCurrent();
  const queuedConnectRun =
    freshDefinition && deviceRead?.connect ? deviceRead.run : undefined;
  const consumedConnectRun = useRef<number | undefined>(undefined);
  const deviceLogin =
    !accountConnection &&
    (handler === 'canopy' ||
      (!server && (!deviceId || savedTarget?.serverId === deviceId)));
  const devicePending =
    deviceLogin && login.state !== undefined && login.state.phase !== 'idle';
  const oauth = useMarketplaceOAuth();
  const {
    cancel: cancelProvider,
    finish,
    start: startProvider,
    waiting,
  } = oauth;
  const startingProviderRead = useRef(0);
  const startingErrorRevision = useRef<string | undefined>(undefined);
  const pending = devicePending || oauth.pending;
  const loginOutcome = deviceLogin ? login.state?.outcome.kind : undefined;
  const loginError =
    loginOutcome === 'uncertain'
      ? 'Couldn’t confirm that login started. Connect again to check.'
      : loginOutcome === 'failed'
        ? LOGIN_FAILED
        : loginOutcome === 'unavailable'
          ? 'This connection is unavailable. Reopen its settings to try again.'
          : loginOutcome === 'cancelled'
            ? LOGIN_CANCELLED
            : undefined;
  const pageLoginPending =
    accountFlowKey !== undefined &&
    pageOwnedSignIn?.isPending(accountFlowKey) === true;
  const pageLoginOperation =
    accountFlowKey && pageOwnedSignIn?.errorOperationFor(accountFlowKey);
  const pageLoginError =
    accountFlowKey &&
    pageLoginOperation !== 'disconnect' &&
    pageLoginOperation !== 'promote'
      ? pageOwnedSignIn?.errorFor(accountFlowKey)
      : undefined;
  const { start: startLogin, end: endLogin } = useLoginEnded({
    pending: pending || pageLoginPending,
    reason:
      (loginOutcome === 'failed' || loginOutcome === 'cancelled'
        ? loginError
        : undefined) ||
      oauth.error ||
      pageLoginError,
    onLoginEnded,
  });
  const onAccountOutcome = useCallback(
    (outcome: AccountMcpConnectOutcome): void => {
      if (outcome.kind === 'cancelled') endLogin(LOGIN_CANCELLED);
      else if (outcome.kind === 'failed')
        endLogin(outcome.message ?? LOGIN_FAILED);
    },
    [endLogin],
  );
  const managementSignIn = useMemo(
    () =>
      pageOwnedSignIn && {
        ...pageOwnedSignIn,
        cancel: (targetKey: string): void => {
          pageOwnedSignIn.cancel(targetKey);
          endLogin(LOGIN_CANCELLED);
        },
      },
    [endLogin, pageOwnedSignIn],
  );
  const detailBusy =
    saving ||
    managementBusy ||
    capturingSetup ||
    accountSetup !== null ||
    detailPending.size > 0 ||
    pending;
  useEffect(() => {
    onBusyChange?.(detailBusy);
    return (): void => onBusyChange?.(false);
  }, [detailBusy, onBusyChange]);
  const managementErrorClearer = useRef<(() => void) | undefined>(undefined);
  const registerManagementErrorClearer = useCallback(
    (clear: () => void): (() => void) => {
      managementErrorClearer.current = clear;
      return (): void => {
        if (managementErrorClearer.current === clear)
          managementErrorClearer.current = undefined;
      };
    },
    [],
  );
  const clearLocalErrors = useRef((): void => undefined);
  clearLocalErrors.current = (): void => {
    setError('');
    setRefreshError('');
    setGuidance(undefined);
    setHarnessInstallFailure(undefined);
    setMoveNotice(undefined);
    setMoveFailure(undefined);
    accountActions.clearError();
    oauth.clearError();
    managementErrorClearer.current?.();
  };
  const registerErrorClearer = accountSignIn?.registerErrorClearer;
  useEffect(
    (): (() => void) | undefined =>
      accountFlowKey
        ? registerErrorClearer?.(accountFlowKey, (): void =>
            clearLocalErrors.current(),
          )
        : undefined,
    [accountFlowKey, registerErrorClearer],
  );
  const clearErrors = useCallback((): void => {
    clearLocalErrors.current();
    if (accountFlowKey) accountSignIn?.clearError(accountFlowKey);
  }, [accountFlowKey, accountSignIn]);
  const serverRef = useRef(server);
  serverRef.current = server;
  const inFlight = useRef(false);
  const discoveryEnabled = useCustomizeDiscoveryEnabled();
  const settledHarnesses = useSettledSetUpHarnesses(discoveryEnabled);
  const installForSetUpHarnesses = useCallback(
    async (
      { target, harnessInstallReceipt }: DesktopMcpSaveReceipt,
      uiSignal: AbortSignal | undefined,
    ): Promise<void> => {
      if (
        !discoveryEnabled ||
        harnessInstallReceipt === undefined ||
        window.mcpServers.installForHarnesses === undefined
      )
        return;
      try {
        const { harnesses, pendingHarnesses } = await settledHarnesses();
        await window.mcpServers.installForHarnesses({
          ...target,
          harnessInstallReceipt,
          harnesses,
          ...(pendingHarnesses.length > 0 ? { pendingHarnesses } : {}),
        });
        if (uiSignal && !uiSignal.aborted) await onServersChanged();
      } catch (cause) {
        const reason = toAppError(cause)?.detail.message.trim() ?? '';
        if (uiSignal && !uiSignal.aborted && mounted.current)
          setHarnessInstallFailure({ reason });
      }
    },
    [discoveryEnabled, onServersChanged, settledHarnesses],
  );
  const replacedServerIds = useRef(new Set<string>());
  useEffect(() => {
    mounted.current = true;
    return (): void => {
      mounted.current = false;
    };
  }, []);

  const refresh = useCallback(
    async (probe = true, connect = false): Promise<void> => {
      if (!mounted.current || currentScope.current !== readScope) return;
      const run = ++statusGeneration.current;
      const current = (): boolean =>
        mounted.current &&
        currentScope.current === readScope &&
        run === statusGeneration.current;
      try {
        if (accountConnection) {
          const statuses = await window.mcpServers.listStatus();
          if (!current()) return;
          setAccountStatus(
            statuses.find(
              (item) =>
                item.serverId === accountConnection.serverKey &&
                item.handler === 'account' &&
                item.configs.some(
                  (config) => config.configId === accountConnection.configId,
                ),
            ),
          );
        } else {
          if (!deviceId || replacedServerIds.current.has(deviceId)) return;
          const { server } = await window.mcpServers.loadServer(deviceId);
          if (!current() || replacedServerIds.current.has(deviceId)) return;
          const statuses = await window.mcpServers.listStatus();
          if (!current() || replacedServerIds.current.has(deviceId)) return;
          setDeviceRead({
            scope: readScope,
            run,
            probe,
            connect,
            server,
            statuses,
          });
        }
        setRefreshError('');
      } catch {
        if (current())
          setRefreshError(
            accountConnection
              ? 'Could not refresh connection health. Reopen the detail to try again.'
              : 'Couldn’t load the connection details. Try again.',
          );
      }
    },
    [accountConnection, deviceId, readScope],
  );
  const closeSetupIfAccountChanged = useCallback((): void => {
    const open = accountSetupRef.current;
    if (!open) return;
    void window.api
      ?.loadCanopyCloudAccount?.()
      .then((state): void => {
        if (!mounted.current || !accountSetupRef.current) return;
        if (state.account?.id === open.accountId) return;
        setAccountSetup(null);
      })
      .catch((): void => {
        if (mounted.current) setAccountSetup(null);
      });
  }, []);
  const refreshForAuthChange = useEffectEvent((): void => {
    const state = login.session?.store.getState();
    void refresh(!inFlight.current && (!state || state.phase === 'idle'));
    closeSetupIfAccountChanged();
  });
  useEffect(() => {
    void refresh(true);
    const unsubscribe = window.mcpServers.onAuthChanged?.(() =>
      refreshForAuthChange(),
    );
    return (): void => {
      statusGeneration.current += 1;
      unsubscribe?.();
    };
  }, [refresh]);
  const status = accountConnection
    ? accountStatus
    : deviceRead?.statuses.find(
        (item) =>
          item.serverId === deviceId &&
          item.handler === handler &&
          (!activeConfig ||
            item.configs.some((config) => config.configId === activeConfig.id)),
      );
  const auth = status?.configs.find(
    (config) => config.configId === activeConfig?.id,
  );
  const pairedWindow = readRemoteControlContext().mode === 'remote';
  const connected = accountConnection
    ? accountConnection.status === 'CONNECTED'
    : freshDefinition &&
      (handler === 'canopy' && !pairedWindow
        ? loginOutcome === 'usable'
        : auth?.authStatus === 'connected');
  const shownPlacement = mcpSignInPlacementBesideConnect(signInPlacement, {
    connected: connected === true,
    accountConnection: accountConnection !== undefined,
  });
  useEffect(() => {
    if (
      !waiting ||
      !freshDefinition ||
      !deviceRead ||
      deviceRead.run <= startingProviderRead.current
    )
      return;
    if (connected) finish();
    else if (
      auth?.authStatus === 'error' &&
      (auth.authErrorRevision === undefined ||
        auth.authErrorRevision !== startingErrorRevision.current)
    )
      finish(auth.lastError ?? 'Login failed. Connect again to retry.');
  }, [auth, connected, finish, freshDefinition, deviceRead, waiting]);
  const started = useRef(false);
  const probedRead = useRef<number>(0);
  const probeServerId = target?.serverId;
  const probeConfigId = target?.configId;
  useEffect(() => {
    if (
      pairedWindow ||
      !deviceRead?.probe ||
      !definitionIsCurrent() ||
      probedRead.current === deviceRead.run ||
      handler !== 'canopy' ||
      !session ||
      !probeServerId ||
      !probeConfigId
    )
      return;
    probedRead.current = deviceRead.run;
    const outcome = session.store.getState().outcome.kind;
    if (
      session.store.getState().phase === 'idle' &&
      outcome !== 'cancelled' &&
      outcome !== 'failed' &&
      outcome !== 'unavailable' &&
      !inFlight.current &&
      queuedConnectRun === undefined &&
      !(autoConnect && !started.current)
    )
      void session.run({
        kind: 'probe',
        target: { serverId: probeServerId, configId: probeConfigId },
      });
  }, [
    pairedWindow,
    deviceRead,
    definitionIsCurrent,
    handler,
    session,
    queuedConnectRun,
    autoConnect,
    probeServerId,
    probeConfigId,
  ]);
  useEffect(() => {
    const expiresAt = auth?.expiresAt ? Date.parse(auth.expiresAt) : NaN;
    if (!Number.isFinite(expiresAt) || expiresAt <= Date.now()) return;
    let timer: ReturnType<typeof setTimeout>;
    const schedule = (): void => {
      const remaining = expiresAt - Date.now();
      if (remaining <= 0) {
        void refresh(true);
        return;
      }
      timer = setTimeout(schedule, Math.min(2_147_483_647, remaining));
    };
    schedule();
    return (): void => clearTimeout(timer);
  }, [auth?.expiresAt, refresh]);

  const openAccountSetup = useCallback(
    async (request: Omit<AccountSetupRequest, 'accountId'>): Promise<void> => {
      setupCapturePending.current = true;
      setCapturingSetup(true);
      let accountId: string | undefined;
      try {
        accountId = (await window.api?.loadCanopyCloudAccount?.())?.account?.id;
      } catch {
        accountId = undefined;
      }
      setupCapturePending.current = false;
      if (!mounted.current) return;
      setCapturingSetup(false);
      if (!accountId) {
        setError(SIGN_IN_TO_CONNECT);
        return;
      }
      const open = { ...request, accountId };
      accountSetupRef.current = open;
      setAccountSetup(open);
    },
    [],
  );

  const retireDeviceServer = useCallback(
    async (request: PendingRetire, unconfirmed: boolean): Promise<void> => {
      const { replaced, connection } = request;
      replacedServerIds.current.add(replaced.serverId);
      statusGeneration.current += 1;
      const reply = await sendMcpRetire(
        () =>
          pointRefsAt(
            [{ serverId: replaced.serverId, configId: replaced.configId }],
            { serverId: connection.serverKey, configId: connection.configId },
            { serverId: replaced.serverId, fingerprint: replaced.fingerprint },
          ),
        unconfirmed,
      );
      const reloaded =
        reply.kind !== 'answered'
          ? undefined
          : reply.retired === 'removed'
            ? 'gone'
            : await loadMcpServerUnlessGone(replaced.serverId);
      const untouched =
        typeof reloaded === 'object' &&
        stableStringify(reloaded) === replaced.fingerprint;
      const pending =
        reply.kind === 'unconfirmed' ||
        (reply.kind === 'answered' &&
          (reloaded === undefined || (reply.resent && untouched)));
      if (mounted.current && reply.kind !== 'failed')
        setPendingRetire(pending ? request : undefined);
      if (reply.kind === 'failed') {
        replacedServerIds.current.delete(replaced.serverId);
        if (!mounted.current) return;
        await presentMcpRewriteFailure(reply.cause, {
          showTyped: setMoveFailure,
          showUntyped: (): void => setError(REPLACE_DEVICE_FAILED),
          reload: onServersChanged,
        });
        return;
      }
      if (reloaded === undefined || pending) {
        replacedServerIds.current.delete(replaced.serverId);
        try {
          await onServersChanged();
        } catch (reloadFailure) {
          reportClientAppError(reloadFailure);
        }
        return;
      }
      if (reloaded !== 'gone') {
        replacedServerIds.current.delete(replaced.serverId);
        if (untouched) return;
        if (mounted.current)
          setMoveNotice(deviceSetupChangedMessage(reloaded.definition.name));
        await onServersChanged();
        return;
      }
      if (mounted.current) {
        serverRef.current = null;
        setDeviceRead(undefined);
      }
      await onServersChanged();
    },
    [onServersChanged],
  );
  const replaceDeviceServer = useCallback(
    async (
      replaced: DeviceReplacement,
      connection: ReplacingConnection,
    ): Promise<void> => {
      try {
        const startedUnder = accountIdRef.current;
        const reloaded = await loadMcpServerUnlessGone(replaced.serverId);
        const accountId = accountIdRef.current;
        if (startedUnder !== undefined && accountId !== startedUnder) return;
        if (typeof reloaded !== 'object') {
          if (mounted.current) setError(REPLACE_DEVICE_FAILED);
          return;
        }
        if (stableStringify(reloaded) !== replaced.fingerprint) {
          if (mounted.current)
            setMoveNotice(deviceSetupChangedMessage(reloaded.definition.name));
          await onServersChanged();
          return;
        }
        await retireDeviceServer({ replaced, connection, accountId }, false);
      } finally {
        if (mounted.current) setReplacingDevice(false);
      }
    },
    [onServersChanged, retireDeviceServer],
  );
  const connectOnDevice = useCallback(
    async (catalogEntry: CuratedMcpServerEntry): Promise<void> => {
      if (pairedWindow) return;
      const form = oauthFromCuratedHints(catalogEntry);
      const setupError = validateCuratedSetup(
        catalogEntry,
        curatedInitialUrl(catalogEntry),
        form,
      );
      if (curatedRequiresProviderAuth(catalogEntry) || setupError) {
        setGuidance(
          discoveryEnabled
            ? 'Choose Edit to complete this service’s connection setup.'
            : 'Choose Advanced configuration to complete this service’s connection setup.',
        );
        setError(
          setupError ??
            (discoveryEnabled
              ? 'This service requires a provider-managed connection. Choose Edit to set it up.'
              : 'This service requires a provider-managed connection. Choose Advanced configuration to set it up.'),
        );
        return;
      }
      const stock = stockCuratedServerData(catalogEntry);
      if ('error' in stock) throw new Error(stock.error);
      if (!installation.session)
        throw new Error('Couldn’t open this connection. Try again.');
      abortSavedInstall();
      const lifetime = new AbortController();
      savedInstallController.current = lifetime;
      const uiSignal = lifetime.signal;
      await installation.session.run({
        kind: 'install',
        input: {
          catalogKey: catalogEntry.key,
          desktopOnly,
          defaults: stock.server,
          async onNewSave(receipt) {
            await Promise.all([
              !uiSignal.aborted ? onServersChanged() : undefined,
              installFoldedPlugin({ uiSignal, canApply: receipt.canApply }),
              installForSetUpHarnesses(receipt, uiSignal),
            ]);
          },
        },
      });
    },
    [
      abortSavedInstall,
      desktopOnly,
      discoveryEnabled,
      installFoldedPlugin,
      installForSetUpHarnesses,
      installation.session,
      onServersChanged,
      pairedWindow,
    ],
  );
  const connectAccount = useCallback(
    async (
      catalogEntry: CuratedMcpServerEntry,
      configId: string,
      replaces: DeviceReplacement | undefined,
      placementAttemptId: string | null,
    ): Promise<void> => {
      const placement =
        placementAttemptId === null ? {} : { placementAttemptId };
      const step = accountMcpCatalogConnectStep(catalogEntry, configId);
      if (step.kind === 'setup') {
        await openAccountSetup({
          entry: step.entry,
          configId: step.configId,
          ...(replaces ? { replaces } : {}),
          ...placement,
        });
        return;
      }
      let signInOnDevice = false;
      await accountActions.connect(step.serverKey, step.configId, {
        ...(accountFlowKey ? { pendingKey: accountFlowKey } : {}),
        onOutcome: onAccountOutcome,
        ...placement,
        onStarted: () => installFoldedPlugin(),
        ...(replaces || accountConnection || pairedWindow
          ? {}
          : {
              onDeviceSignInRequired: (): void => {
                signInOnDevice = true;
              },
            }),
        onOAuthClientRequired: (clientSetup): void =>
          void openAccountSetup({
            entry: catalogEntry,
            configId,
            clientSetup,
            ...(replaces ? { replaces } : {}),
            ...placement,
          }),
        ...(replaces
          ? {
              onConnected: (connection): Promise<void> =>
                replaceDeviceServer(replaces, connection),
            }
          : {}),
      });
      if (!mounted.current) return;
      if (signInOnDevice) await connectOnDevice(catalogEntry);
      else await onServersChanged();
    },
    [
      accountConnection,
      accountFlowKey,
      accountActions,
      connectOnDevice,
      installFoldedPlugin,
      onServersChanged,
      onAccountOutcome,
      openAccountSetup,
      pairedWindow,
      replaceDeviceServer,
    ],
  );
  const deviceAccountRoute = useCallback(
    (current: McpServerDataView): DeviceAccountRoute | null => {
      if (!entry) return null;
      const target = curatedMcpAddTarget(entry, {
        accountConnectionsEnabled,
        accountConnectionsAvailable,
        deviceServer: deviceServerOf(entry, current),
        ...(accountConnectionBehindDevice
          ? { configId: accountConnectionBehindDevice.configId }
          : {}),
      });
      if (target.kind !== 'account' || !target.replacesDeviceServer)
        return null;
      const replaces: DeviceReplacement = {
        ...target.replacesDeviceServer,
        fingerprint: stableStringify(current),
      };
      return accountConnectionBehindDevice?.status === 'CONNECTED'
        ? { kind: 'reuse', replaces, connection: accountConnectionBehindDevice }
        : { kind: 'sign-in', entry, configId: target.configId, replaces };
    },
    [
      accountConnectionBehindDevice,
      accountConnectionsAvailable,
      accountConnectionsEnabled,
      entry,
    ],
  );
  const signInThroughAccount = useCallback(
    async (
      route: DeviceAccountRoute,
      placementAttemptId: string | null,
    ): Promise<void> => {
      if (route.kind === 'reuse')
        await replaceDeviceServer(route.replaces, route.connection);
      else
        await connectAccount(
          route.entry,
          route.configId,
          route.replaces,
          placementAttemptId,
        );
    },
    [connectAccount, replaceDeviceServer],
  );

  const connect = useCallback(async (): Promise<void> => {
    if (inFlight.current) return;
    inFlight.current = true;
    startLogin();
    setSaving(true);
    setReplacingDevice(false);
    clearErrors();
    try {
      const current = serverRef.current;
      if (accountFlowKey && accountSignIn?.isPending(accountFlowKey)) {
        setGuidance('Finish the current login first.');
        return;
      }
      if (!current && accountConnection && pageOwnedSignIn) {
        if (accountConnection.status === 'CONNECTED') return;
        const started = pageOwnedSignIn.start(accountConnection);
        if (started.kind === 'blocked') setGuidance(started.reason);
        else if (started.kind === 'unsupported') setError(started.message);
        return;
      }
      if (accountFlowKey) reportDetailPending?.(new Set([accountFlowKey]));
      if (!current && entry && accountConnection) {
        if (accountConnection.status !== 'CONNECTED')
          await connectAccount(
            entry,
            accountConnection.configId,
            undefined,
            null,
          );
        return;
      }
      if (deviceId && (!current || !definitionIsCurrent())) {
        void refresh(true, true);
        return;
      }
      const route = current ? deviceAccountRoute(current) : null;
      if (route) {
        setReplacingDevice(true);
        await signInThroughAccount(
          route,
          route.kind === 'sign-in'
            ? (shownPlacement?.begin(route.configId) ?? null)
            : null,
        );
        return;
      }
      if (!current) {
        if (!entry)
          throw new Error(
            'Unable to load this server. Reopen its details to retry.',
          );
        const target = curatedMcpAddTarget(entry, {
          accountConnectionsEnabled,
          accountConnectionsAvailable,
        });
        if (target.kind === 'account') {
          await connectAccount(
            entry,
            target.configId,
            undefined,
            shownPlacement?.begin(target.configId) ?? null,
          );
          return;
        }
        await connectOnDevice(entry);
        return;
      }
      if (current.definition.type === 'command') return;
      if (
        current.definition.httpAuthHandler === 'provider' ||
        handler === 'account'
      ) {
        setError(
          discoveryEnabled
            ? 'This connection is managed by another account. Choose Edit to change it.'
            : 'This connection is managed by another account. Choose Advanced configuration to change it.',
        );
        return;
      }
      const config = current.configs.find((item) => item.enabled);
      if (!config)
        throw new Error(
          discoveryEnabled
            ? 'Choose Edit and enable a configuration to connect.'
            : 'Enable a configuration in Advanced configuration to connect.',
        );
      if (!deviceRead || !definitionIsCurrent()) return;
      if (handler === 'provider') {
        const statuses = await window.mcpServers.listStatus();
        if (!definitionIsCurrent()) return;
        const freshStatus = statuses.find(
          (item) =>
            item.serverId === current.definition.id &&
            item.handler === 'provider',
        );
        const fresh = freshStatus?.configs.find(
          (item) => item.configId === config.id,
        );
        startingErrorRevision.current = fresh?.authErrorRevision;
        startingProviderRead.current = deviceRead.run;
        await startProvider({
          serverId: current.definition.id,
          configId: config.id,
          force:
            fresh?.canRefresh !== true &&
            (fresh?.authStatus === 'error' ||
              fresh?.authStatus === 'expired' ||
              (current.configs.length === 1 &&
                freshStatus?.connectionStatus === 'auth_required')),
        });
        if (mounted.current) void refresh(false);
        return;
      }
      if (handler === 'canopy' && pairedWindow) return;
      if (handler !== 'canopy' || !login.session)
        throw new Error('Couldn’t open this connection. Try again.');
      await login.session.run({
        kind: 'connect',
        target: { serverId: current.definition.id, configId: config.id },
      });
      if (mounted.current) void refresh(false);
    } catch (cause) {
      if (mounted.current)
        setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      inFlight.current = false;
      if (mounted.current) {
        if (!accountSetupRef.current && !setupCapturePending.current)
          setReplacingDevice(false);
        reportDetailPending?.(
          new Set([
            ...accountActions.pending,
            ...((accountSetupRef.current || setupCapturePending.current) &&
            accountFlowKey
              ? [accountFlowKey]
              : []),
          ]),
        );
        setSaving(false);
      }
    }
  }, [
    accountConnection,
    accountConnectionsAvailable,
    accountConnectionsEnabled,
    accountActions,
    accountFlowKey,
    accountSignIn,
    clearErrors,
    connectAccount,
    connectOnDevice,
    discoveryEnabled,
    entry,
    login.session,
    deviceId,
    definitionIsCurrent,
    deviceRead,
    handler,
    pairedWindow,
    startProvider,
    pageOwnedSignIn,
    deviceAccountRoute,
    shownPlacement,
    signInThroughAccount,
    refresh,
    reportDetailPending,
    startLogin,
  ]);
  const moveToAccount = useCallback(async (): Promise<void> => {
    const current = serverRef.current;
    if (inFlight.current || !current) return;
    if (accountFlowKey && accountSignIn?.isPending(accountFlowKey)) return;
    inFlight.current = true;
    if (accountFlowKey) reportDetailPending?.(new Set([accountFlowKey]));
    setSaving(true);
    clearErrors();
    try {
      const route = deviceAccountRoute(current);
      if (route) await signInThroughAccount(route, null);
    } catch (cause) {
      if (mounted.current)
        setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      inFlight.current = false;
      if (mounted.current) {
        if (!accountSetupRef.current && !setupCapturePending.current)
          reportDetailPending?.(new Set());
        setSaving(false);
      }
    }
  }, [
    accountFlowKey,
    accountSignIn,
    clearErrors,
    deviceAccountRoute,
    reportDetailPending,
    signInThroughAccount,
  ]);
  const retireAccountId =
    pendingRetire?.accountId === undefined
      ? firstAccountId
      : pendingRetire.accountId;
  const shownRetire = retireAccountId === accountId ? pendingRetire : undefined;
  const retryRetire = useCallback(async (): Promise<void> => {
    const request = shownRetire;
    if (inFlight.current || !request) return;
    inFlight.current = true;
    if (accountFlowKey) reportDetailPending?.(new Set([accountFlowKey]));
    setSaving(true);
    setRetryingRetire(true);
    clearErrors();
    try {
      await retireDeviceServer(request, true);
    } catch (cause) {
      reportClientAppError(cause);
      if (mounted.current)
        setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      inFlight.current = false;
      if (mounted.current) {
        if (!accountSetupRef.current && !setupCapturePending.current)
          reportDetailPending?.(new Set());
        setSaving(false);
        setRetryingRetire(false);
      }
    }
  }, [
    accountFlowKey,
    clearErrors,
    reportDetailPending,
    retireDeviceServer,
    shownRetire,
  ]);
  const deviceTarget =
    entry && server && !accountConnection
      ? curatedMcpAddTarget(entry, {
          accountConnectionsEnabled,
          accountConnectionsAvailable,
          deviceServer: deviceServerOf(entry, server),
        })
      : undefined;
  const replacesDevice =
    deviceTarget?.kind === 'account'
      ? deviceTarget.replacesDeviceServer
      : undefined;
  const loadingInstalledTarget =
    Boolean(deviceId) &&
    (!server ||
      !freshDefinition ||
      (server.definition.type === 'http' && !handler));
  const needsDeviceSession =
    !accountConnection &&
    !replacesDevice &&
    (server
      ? handler === 'canopy' && Boolean(activeConfig)
      : entry &&
        curatedMcpAddTarget(entry, {
          accountConnectionsEnabled,
          accountConnectionsAvailable,
        }).kind === 'device');
  const deviceActionDisabled = pairedWindow && Boolean(needsDeviceSession);
  useEffect(() => {
    const queuedConnect =
      queuedConnectRun !== undefined &&
      queuedConnectRun !== consumedConnectRun.current &&
      definitionIsCurrent();
    if (
      (queuedConnect || (autoConnect && !started.current)) &&
      !deviceActionDisabled &&
      (!needsDeviceSession || login.session) &&
      !loadingInstalledTarget
    ) {
      started.current = true;
      if (queuedConnect) consumedConnectRun.current = queuedConnectRun;
      void connect();
    }
  }, [
    needsDeviceSession,
    autoConnect,
    connect,
    definitionIsCurrent,
    queuedConnectRun,
    deviceActionDisabled,
    loadingInstalledTarget,
    login.session,
  ]);
  const accountActionError =
    accountActions.error ||
    (accountFlowKey ? accountSignIn?.errorFor(accountFlowKey) : undefined);
  const accountErrorOperation = accountActions.error
    ? accountActions.errorOperation
    : accountFlowKey
      ? accountSignIn?.errorOperationFor(accountFlowKey)
      : null;
  const showAccountActionError =
    !error &&
    !loginError &&
    !oauth.error &&
    accountActionError &&
    (accountErrorOperation === 'disconnect' ||
      accountErrorOperation === 'promote');
  const actionError = error || loginError || oauth.error;
  const connectionError =
    actionError ||
    accountActionError ||
    refreshError ||
    (!pending && auth?.authStatus === 'error' ? auth.lastError : undefined);
  const accountPending = accountFlowKey
    ? accountActions.pending.has(accountFlowKey) ||
      accountSignIn?.isPending(accountFlowKey) === true
    : false;
  const pageSignInCancellable =
    accountConnection?.status === 'PENDING' &&
    pageOwnedSignIn?.isConnectingConnection(accountConnection) === true &&
    !accountActions.isConnectingConnection(accountConnection);
  const noAuth =
    accountConnection === undefined &&
    ((server?.definition.type ?? localServer?.type) === 'command' ||
      (!pending &&
        !actionError &&
        freshDefinition &&
        (handler === 'canopy' && !pairedWindow
          ? login.state?.outcome.kind === 'usable' &&
            login.state.outcome.authorization === 'no_auth_needed'
          : handler != null &&
            !server?.definition.oauth &&
            auth?.authStatus === 'not_configured')));
  const installed =
    savedTarget !== undefined ||
    server !== null ||
    installedServerId !== null ||
    accountConnection !== undefined;
  const serviceName =
    entry?.name ?? server?.definition.name ?? localServer?.name ?? '';
  const accountReady =
    entry !== undefined &&
    !desktopOnly &&
    !signsInOnDevice &&
    accountConnectionsEnabled &&
    accountConnectionsAvailable === true;
  const keepsDeviceSetup =
    deviceTarget?.kind === 'device' && deviceTarget.keepsDeviceSetup === true;
  const accountBehindConnected =
    replacesDevice !== undefined &&
    accountConnectionBehindDevice?.status === 'CONNECTED';
  const holdsReturn =
    replacingDevice ||
    accountBehindConnected ||
    retryingRetire ||
    shownRetire !== undefined ||
    moveFailure !== undefined ||
    moveNotice !== undefined ||
    error === REPLACE_DEVICE_FAILED;
  useEffect(() => {
    if (!holdsReturn) return;
    onHoldReturn?.(true);
    return (): void => onHoldReturn?.(false);
  }, [holdsReturn, onHoldReturn]);
  const copyState = connectionCopyState({
    accountConnection,
    connected,
    installed,
    accountReady,
    replacesDevice: replacesDevice !== undefined,
    accountBehindConnected,
  });
  const signInPending =
    pending || accountPending || accountConnection?.status === 'PENDING';
  const connection = signInPending
    ? MCP_SIGN_IN_WAITING_LABEL
    : noAuth
      ? 'Not required'
      : mcpConnectionStatusLabel(serviceName, copyState, installed);
  const usableHere = connected || accountBehindConnected;
  const retrySignIn =
    installed &&
    !accountConnection &&
    Boolean(actionError) &&
    (deviceLogin || server?.definition.type === 'http');
  const statusConnected = !signInPending && !noAuth && usableHere;
  const offersMove =
    !noAuth && usableHere && replacesDevice !== undefined && !pending;
  const serverId = accountConnection?.serverKey ?? server?.definition.id;
  const configId =
    accountConnection?.configId ?? activeConfig?.id ?? server?.configs[0]?.id;
  const selectionRef = useMemo(
    () =>
      serverId !== undefined && configId !== undefined
        ? { serverId, configId }
        : null,
    [configId, serverId],
  );
  const projectInputs = useMcpAccountProjectInputs();
  const otherAccountConfigIds = useOtherAccountConfigIds(selectionRef);
  const accountConnectionId = accountConnection?.id ?? null;
  const projectsTarget = useMemo(
    () =>
      selectionRef === null
        ? null
        : {
            ref: selectionRef,
            connectionId: accountConnectionId,
            otherAccountConfigIds: otherAccountConfigIds ?? NO_OTHER_ACCOUNTS,
          },
    [accountConnectionId, otherAccountConfigIds, selectionRef],
  );
  const projectsScope = useDesktopMcpAccountProjectsScope(
    projectsTarget,
    projectInputs,
    accountConnectionId !== null && connected,
  );
  const usable = !pending && (connected || noAuth);
  const showWorkspaces =
    selectionRef !== null &&
    (usable ||
      projectInputs.some((input) =>
        hasMcpServerRef(input.defaults, selectionRef),
      ));
  const skillsNote =
    foldedPlugin && !installed
      ? mcpFoldedPluginSkillsNote(foldedPlugin.name)
      : undefined;
  const connectedDescription = providerConnections
    ? undefined
    : MCP_SHARED_ACROSS_HARNESSES;
  const notConnectedDescription = signsInOnDevice
    ? [MCP_CONNECTS_ON_THIS_COMPUTER, skillsNote].filter(Boolean).join(' ')
    : skillsNote;
  const connectAction = (variant: 'primary' | 'secondary'): JSX.Element => (
    <McpConnectActionButton
      size="compact"
      variant={variant}
      data-testid="mcp-browse-detail-add"
      serviceName={serviceName}
      action={
        !installed
          ? 'add'
          : copyState === 'account-reauth'
            ? 'reconnect'
            : 'connect'
      }
      phase={
        oauth.pending ||
        (deviceLogin && login.state?.phase === 'authorizing') ||
        accountPending
          ? 'waiting'
          : saving || pending || (loadingInstalledTarget && !refreshError)
            ? 'connecting'
            : 'idle'
      }
      disabled={
        deviceActionDisabled ||
        managementBusy ||
        (loadingInstalledTarget && !refreshError)
      }
      onClick={() => void connect()}
    />
  );
  const moveAction = (variant: 'primary' | 'secondary'): JSX.Element => (
    <McpConnectActionButton
      size="compact"
      variant={variant}
      data-testid="mcp-browse-detail-connect-account"
      serviceName={serviceName}
      action={accountBehindConnected ? 'use-account' : 'connect-to-account'}
      phase={accountPending ? 'waiting' : saving ? 'connecting' : 'idle'}
      disabled={managementBusy}
      onClick={() => void moveToAccount()}
    />
  );
  const primaryAction = renderPrimaryAction
    ? renderPrimaryAction({
        installation: signInPending
          ? 'pending'
          : !retrySignIn && (usableHere || noAuth)
            ? 'installed'
            : 'not-installed',
        onInstall: (): void => void connect(),
        installLabel: !installed
          ? discoveryEnabled
            ? 'Add'
            : 'Install'
          : copyState === 'account-reauth'
            ? 'Reconnect'
            : 'Connect',
        installBusy:
          saving || managementBusy || (loadingInstalledTarget && !refreshError),
        installDisabled: deviceActionDisabled,
        secondaryInstallAction: connectAction('secondary'),
        mcpServerRef: selectionRef,
      })
    : (retrySignIn || !usableHere) &&
        !noAuth &&
        (entry !== undefined || accountConnection === undefined)
      ? connectAction('primary')
      : offersMove
        ? moveAction('primary')
        : undefined;
  useCurrentUiStateReporter('plugins.connection', {
    pending,
    browserOpen: false,
    connected: statusConnected,
    authRequired: connection !== 'Not required',
    errorVisible: Boolean(connectionError),
  });
  return (
    <>
      <DetailPageActions
        secondary={
          <>
            <PluginConfigurationButton
              size="compact"
              onConfigure={(): void => {
                clearErrors();
                setEditorOpen(true);
              }}
              disabled={saving || pending || accountPending || managementBusy}
            />
            {waiting && (
              <Button
                variant="secondary"
                size="compact"
                onClick={(): void => cancelProvider(LOGIN_CANCELLED)}
              >
                {MCP_SIGN_IN_CANCEL_LABEL}
              </Button>
            )}
            {foldedPlugin && pluginInstall.status !== 'installed' && (
              <InstallSkillsButton
                pluginInstall={pluginInstall}
                onInstall={installFoldedPlugin}
              />
            )}
            {renderPrimaryAction && offersMove && moveAction('secondary')}
            {(devicePending || loginOutcome === 'uncertain') && (
              <Button
                variant="secondary"
                size="sm"
                data-testid="mcp-browse-detail-sign-in-cancel"
                onClick={() => {
                  abortSavedInstall();
                  login.session?.cancel();
                }}
              >
                {MCP_SIGN_IN_CANCEL_LABEL}
              </Button>
            )}
          </>
        }
        primary={primaryAction}
      />
      <div>
        {actionError && (
          <PluginConnectionNotice
            error={actionError}
            guidance={
              guidance ??
              (error.includes('Advanced configuration') ||
              error.includes('Choose Edit')
                ? error
                : undefined)
            }
          />
        )}
        <CuratedDetail
          flush
          entry={
            entry ?? {
              name: server?.definition.name ?? localServer.name,
              shortDescription:
                server?.definition.description ?? localServer.description ?? '',
              key: localServer.curatedKey,
              logoUrl: localServer.logoUrl,
            }
          }
          installedServerId={server?.definition.id ?? installedServerId}
          toolsRevision={deviceRead?.run ?? 0}
          {...(identity && {
            ...identity,
            ...(server
              ? {
                  updated: formatDateOrEmpty(server.definition.updatedAt),
                  configuration: (
                    <McpServerConfigurationSection
                      summary={mcpConfigurationSummary(server.definition)}
                      appAuthHandlerLabel={brandText.appName}
                    />
                  ),
                }
              : {}),
          })}
          routes={
            providerConnections
              ? {
                  own: {
                    title: mcpAppRouteTitle(brandText.appName),
                    description: mcpAppRouteDescription(brandText.appName),
                  },
                  others: providerConnections,
                }
              : undefined
          }
          statusContent={statusContent}
          otherVersions={otherVersions}
          renderAccounts={renderAccounts}
          availability={
            identity?.worksWith === undefined ? (
              <PluginHarnessStatus installed={installed} />
            ) : undefined
          }
          renderManagement={
            server || accountConnection
              ? (): ReactNode => (
                  <div>
                    <DesktopMcpManagementSections
                      key={accountConnection?.id ?? server?.definition.id}
                      server={accountConnection ? null : server}
                      status={status}
                      connection={accountConnection}
                      row={localServer}
                      actions={accountActions}
                      accountSignIn={managementSignIn}
                      onActionStart={clearErrors}
                      registerErrorClearer={registerManagementErrorClearer}
                      accountEnabled={accountConnectionsEnabled}
                      busy={
                        saving ||
                        (accountPending && !pageSignInCancellable) ||
                        pending ||
                        editorOpen ||
                        moveEditorOpen
                      }
                      onChanged={async (): Promise<void> => {
                        await onServersChanged();
                        await refresh();
                      }}
                      onDeleted={onDeleted}
                      onMoveToDevice={(connection): void => {
                        setMoveConnection(connection);
                        setMoveEditorOpen(true);
                      }}
                      onBusyChange={onManagementBusyChange}
                    />
                  </div>
                )
              : undefined
          }
          connectionContent={
            <div>
              <PluginAccountConnection
                status={connection}
                connected={statusConnected}
                description={
                  noAuth
                    ? 'No account connection is needed.'
                    : offersMove
                      ? mcpConnectToAccountDescription(
                          serviceName,
                          accountBehindConnected,
                        )
                      : keepsDeviceSetup
                        ? mcpCustomSetupStaysDescription(serviceName)
                        : connected
                          ? connectedDescription
                          : notConnectedDescription
                }
              >
                <FoldedPluginStatus
                  foldedPlugin={foldedPlugin}
                  pluginInstall={pluginInstall}
                />
                {shownPlacement ? (
                  <McpSignInPlacementPicker
                    offer={shownPlacement.offer}
                    disabled={saving || accountPending}
                    testId="mcp-browse-detail-placement"
                  />
                ) : null}
                {showWorkspaces &&
                  projectsTarget &&
                  (projectInputs.length > 0 ? (
                    <McpAccountProjectsSection
                      target={projectsTarget}
                      projects={projectsScope.projects}
                      scope={projectsScope.scope}
                      scopeLabel={projectsScope.scopeLabel}
                      loading={
                        otherAccountConfigIds === null || projectsScope.loading
                      }
                      writer={projectsScope.writer}
                      onSaved={projectsScope.reload}
                      testId="mcp-browse-detail-projects"
                    />
                  ) : (
                    <p
                      className="text-xs fg-secondary"
                      data-testid="mcp-browse-detail-projects-hint"
                    >
                      {MCP_WORKSPACE_SETTINGS_HINT}
                    </p>
                  ))}
                {moveNotice && (
                  <p
                    className="text-xs fg-secondary"
                    role="status"
                    data-testid="mcp-browse-detail-move-notice"
                  >
                    {moveNotice}
                  </p>
                )}
                <ErrorBanner
                  className=""
                  errorSource="mcp-browse-detail-move"
                  error={shownRetire ? REPLACE_DEVICE_FAILED : moveFailure}
                  blockMessageFromReplay={false}
                  onRetry={
                    shownRetire ? (): void => void retryRetire() : undefined
                  }
                  retrying={retryingRetire}
                  testId="mcp-browse-detail-move-failure"
                />
                {cloudLeftover && (
                  <div
                    className="flex flex-wrap items-center gap-2"
                    data-testid="mcp-browse-detail-cloud-connection"
                  >
                    <p className="text-xs fg-secondary">
                      Cloud chats can’t use this server anymore. You can
                      disconnect its cloud connection.
                    </p>
                    <Button
                      size="sm"
                      variant="ghost"
                      data-testid="mcp-browse-detail-cloud-disconnect"
                      onClick={(): void => {
                        clearErrors();
                        void accountActions.disconnect(cloudLeftover.id);
                      }}
                    >
                      Disconnect
                    </Button>
                  </div>
                )}
                {!connectionError && guidance && (
                  <Notice intent="neutral">{guidance}</Notice>
                )}
                {!connectionError && harnessInstallFailure && (
                  <Notice
                    intent="neutral"
                    {...(harnessInstallFailure.reason
                      ? {
                          detail: (
                            <span className={REPLAY_BLOCK_CLASS}>
                              {harnessInstallFailure.reason}
                            </span>
                          ),
                        }
                      : {})}
                  >
                    Added. Couldn’t install it for every harness.
                  </Notice>
                )}
                {showAccountActionError && discoveryEnabled ? (
                  <DetailFactError
                    error={accountActionError}
                    testId="app-mcp-connection-detail-account-action-error"
                  />
                ) : showAccountActionError ? (
                  <ErrorBanner
                    errorSource="app-mcp-connection-detail-account-action"
                    error={accountActionError}
                    blockMessageFromReplay
                  />
                ) : (
                  !actionError &&
                  connectionError && (
                    <PluginConnectionNotice
                      error={connectionError}
                      checkingStatus={Boolean(refreshError)}
                      guidance={guidance}
                    />
                  )
                )}
              </PluginAccountConnection>
            </div>
          }
        />
      </div>
      {editorOpen && accountConnection && (
        <AccountMcpDetails
          key={accountConnection.id}
          connection={accountConnection}
          onClose={() => setEditorOpen(false)}
          onSaved={onServersChanged}
        />
      )}
      {editorOpen && !accountConnection && (
        <McpServerDialog
          serverId={server?.definition.id ?? installedServerId}
          initialCurated={installed ? undefined : entry}
          curatedEntries={entry ? [entry] : []}
          onClose={() => setEditorOpen(false)}
          onSaved={onServersChanged}
        />
      )}
      {moveEditorOpen && moveConnection && (
        <McpServerDialog
          serverId={server?.definition.id ?? null}
          accountConnection={moveConnection}
          entryAction="move-to-device"
          onClose={() => setMoveEditorOpen(false)}
          onSaved={onServersChanged}
        />
      )}
      {accountSetup && (
        <McpServerDialog
          key={`account:${accountSetup.entry.key}:${accountSetup.configId}`}
          serverId={null}
          mode="account"
          initialCurated={accountSetup.entry}
          curatedEntries={[accountSetup.entry]}
          {...(accountSetup.clientSetup
            ? {
                requiresOAuthClient: true,
                clientSetup: accountSetup.clientSetup,
              }
            : {})}
          {...(accountSetup.endpointUrl
            ? { initialEndpointUrl: accountSetup.endpointUrl }
            : {})}
          onAccountConnect={(options): void => {
            clearErrors();
            const {
              entry: catalogEntry,
              configId,
              accountId,
              replaces,
              placementAttemptId,
            } = accountSetup;
            const placement =
              placementAttemptId === undefined ? {} : { placementAttemptId };
            setAccountSetup(null);
            void (async (): Promise<void> => {
              await accountActions.connect(catalogEntry.key, configId, {
                ...options,
                ...(accountFlowKey ? { pendingKey: accountFlowKey } : {}),
                ...placement,
                expectedAccountId: accountId,
                onStarted: () => installFoldedPlugin(),
                onOutcome: onAccountOutcome,
                onOAuthClientRequired: (clientSetup): void =>
                  void openAccountSetup({
                    entry: catalogEntry,
                    configId,
                    ...(clientSetup ? { clientSetup } : {}),
                    ...(options.endpointUrl
                      ? { endpointUrl: options.endpointUrl }
                      : {}),
                    ...(replaces ? { replaces } : {}),
                    ...placement,
                  }),
                ...(replaces
                  ? {
                      onConnected: (connection): Promise<void> =>
                        replaceDeviceServer(replaces, connection),
                    }
                  : {}),
              });
              await onServersChanged();
            })();
          }}
          onClose={(): void => {
            clearErrors();
            setReplacingDevice(false);
            setAccountSetup(null);
          }}
          onSaved={onServersChanged}
        />
      )}
    </>
  );
}

function mcpConfigurationSummary(
  definition: McpServerDataView['definition'],
): McpServerConfigurationSummary {
  const oauth = definition.oauth;
  return {
    type: definition.type,
    ...(definition.command !== undefined
      ? { command: definition.command }
      : {}),
    ...(definition.args !== undefined
      ? { argCount: definition.args.length }
      : {}),
    ...(definition.url !== undefined ? { url: definition.url } : {}),
    ...(definition.headers !== undefined
      ? { headerNames: Object.keys(definition.headers) }
      : {}),
    ...(definition.httpAuthHandler !== undefined
      ? { httpAuthHandler: definition.httpAuthHandler }
      : {}),
    ...(oauth
      ? {
          oauth: {
            hasClientId: Boolean(oauth.clientId),
            hasClientSecret: Boolean(oauth.clientSecret),
            ...(oauth.authorizationUrl !== undefined
              ? { authorizationUrl: oauth.authorizationUrl }
              : {}),
            ...(oauth.tokenUrl !== undefined
              ? { tokenUrl: oauth.tokenUrl }
              : {}),
            ...(oauth.scopes !== undefined ? { scopes: oauth.scopes } : {}),
            ...(oauth.audience !== undefined
              ? { audience: oauth.audience }
              : {}),
          },
        }
      : {}),
  };
}
