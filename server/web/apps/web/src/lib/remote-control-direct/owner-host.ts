import {
  DEVICE_RELAY_TOKEN_ERROR_CODES,
  DeviceRelayTokenClaimsSchema,
  DeviceRelayTokenResponseSchema,
  deviceKindOrDefault,
  type DeviceRelayDeviceInfo,
  type DeviceRelayTokenErrorCode,
  type DeviceRelayTokenResponse,
} from '@canopy/protocol/device-relay';
import {
  AppAdvisorWindowParamsSchema,
  DELIVERY_EDIT_TOKEN_PROTOCOL_VERSION,
  REMOTE_METHODS,
  REMOTE_TRANSPORT_DISCONNECTED_CODE,
  RemoteTransportDisconnectedError,
  UnknownRemoteMethodError,
  type AppAdvisorWindowStateParams,
  type RemoteFilesOnlyFeature,
  type RemoteSurface,
} from '@canopy/protocol/remote-control';
import { REMOTE_IPC_CHANNELS } from '@canopy/protocol/remote-control/channels';
import {
  HandshakeError,
  HostUnsupportedError,
  RelayClient,
  RemoteControllerConnection,
  RemoteSessionError,
  RemoteSessionManager,
  RpcRemoteError,
  createWebSocketRelaySocketFactory,
  decodeBase64Url,
  encodeBase64Url,
  isPeerRefusal,
  pairWithHost,
  restoreDeviceIdentity,
  type DeviceIdentity,
  type PairingResult,
  type RelayConnectionStatus,
  type RelaySocketFactory,
  type SchedulerPort,
  webControllerProfile,
} from '@canopy/remote-session';
import { admitHostFilesOnly } from '../canopy-client/host-origin-ids';
import { describeBrowserDevice, type BrowserDevice } from './browser-device';
import { probeOwnerKeyStorage } from './capabilities';
import {
  createBrowserIdentityStore,
  type BrowserIdentityStore,
} from './identity-store';
import type { DirectOwnerHost } from './leader-tab';
import {
  createPinnedHostStore,
  type PinnedHost,
  type PinnedHostStore,
} from './pinned-host-store';
import {
  DIRECT_PROTOCOL_VERSION,
  TabMessageSchema,
  DIRECT_SECRET_SETTLE_OTHER_TAB_CODE,
  DIRECT_SECRET_SETTLE_OTHER_TAB_MESSAGE,
  type DirectComputer,
  type DirectError,
  type DirectFailureCode,
  type DirectPort,
  type DirectState,
  type OwnerMessage,
  type PairTarget,
  type TabMessage,
} from './protocol';
import { createTabPresence, type TabPresence } from './tab-presence';

export const DIRECT_RELAY_TOKEN_PATH = '/api/v1/device-relay/token';
const RELAY_WAIT_MS = 15_000;
const MAX_COMPUTERS = 64;

export interface DirectOwnerHostOptions {
  appVersion: string;
  origin?: string;
  fetch?: (input: URL, init: RequestInit) => Promise<Response>;
  identityStore?: BrowserIdentityStore;
  pinnedHostStore?: PinnedHostStore;
  createSocket?: RelaySocketFactory;
  device?: BrowserDevice;
  scheduler?: SchedulerPort;
  presence?: { hiddenDisconnectMs?: number; staleMs?: number };
  probeKeyStorage?: () => Promise<boolean>;
  relayWaitMs?: number;
}

export interface DirectOwner extends DirectOwnerHost {
  dispose(): void;
}

export class DirectFailure extends Error {
  constructor(
    readonly code: DirectFailureCode,
    message: string = DIRECT_FAILURE_MESSAGES[code],
  ) {
    super(message);
    this.name = 'DirectFailure';
  }
}

const DIRECT_FAILURE_MESSAGES: Record<DirectFailureCode, string> = {
  browser_unsupported: 'This browser cannot use Remote control.',
  identity_unavailable: 'This browser could not store its Remote control key.',
  relay_unsupported: 'The Remote control service is out of date.',
  host_unsupported: 'That computer needs an update first.',
  unauthorized: 'Log in again to use Remote control.',
  feature_disabled: 'Remote control is unavailable.',
  entitlement_denied: "Remote control isn't available for this account.",
  entitlement_unavailable: 'Remote control could not check this plan.',
  origin_mismatch: 'This page cannot use Remote control.',
  too_many_devices: 'This account has too many devices connected.',
  not_paired: 'Pair this browser with that computer again.',
  offline: 'That computer is offline.',
  pairing_denied: 'That computer did not allow pairing.',
  pairing_expired: 'The pairing request expired.',
  pairing_failed: 'Pairing did not finish.',
  superseded: 'A newer version of this page took over Remote control.',
  protocol: 'Remote control failed.',
};

export class RelayTokenError extends Error {
  constructor(
    readonly code: DirectFailureCode | null,
    readonly retryable: boolean,
    message: string,
  ) {
    super(message);
    this.name = 'RelayTokenError';
  }
}

const TOKEN_FAILURES: Record<
  DeviceRelayTokenErrorCode,
  { code: DirectFailureCode; retryable: boolean }
> = {
  unauthorized: { code: 'unauthorized', retryable: false },
  personal_account_required: { code: 'unauthorized', retryable: false },
  live_share_unavailable: { code: 'unauthorized', retryable: false },
  device_relay_not_configured: { code: 'feature_disabled', retryable: false },
  payload_too_large: { code: 'protocol', retryable: false },
  invalid_request: { code: 'protocol', retryable: false },
  origin_mismatch: { code: 'origin_mismatch', retryable: false },
  entitlement_denied: { code: 'entitlement_denied', retryable: false },
  entitlement_unavailable: {
    code: 'entitlement_unavailable',
    retryable: true,
  },
  busy: { code: 'protocol', retryable: true },
};

function isTokenErrorCode(value: unknown): value is DeviceRelayTokenErrorCode {
  return DEVICE_RELAY_TOKEN_ERROR_CODES.some((code) => code === value);
}

async function responseCode(response: Response): Promise<unknown> {
  try {
    const body: unknown = await response.json();
    return typeof body === 'object' && body !== null
      ? Reflect.get(body, 'code')
      : undefined;
  } catch {
    return undefined;
  }
}

function tokenClaims(
  token: string,
): { userId: string; deviceId: string; kind: string | undefined } | null {
  const [payload] = token.split('.');
  if (!payload) return null;
  try {
    const claims = DeviceRelayTokenClaimsSchema.safeParse(
      JSON.parse(new TextDecoder().decode(decodeBase64Url(payload))),
    );
    return claims.success
      ? {
          userId: claims.data.userId,
          deviceId: claims.data.deviceId,
          kind: claims.data.kind,
        }
      : null;
  } catch {
    return null;
  }
}

export async function mintBrowserRelayToken(
  fetchImpl: NonNullable<DirectOwnerHostOptions['fetch']>,
  origin: string,
  deviceId: string,
  accountKey: string,
): Promise<DeviceRelayTokenResponse> {
  let response: Response;
  try {
    response = await fetchImpl(new URL(DIRECT_RELAY_TOKEN_PATH, origin), {
      method: 'POST',
      credentials: 'same-origin',
      cache: 'no-store',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ deviceId, kind: 'browser' }),
    });
  } catch {
    throw new RelayTokenError(null, true, 'Could not reach the web app.');
  }
  if (response.ok) {
    let body: unknown;
    try {
      body = await response.json();
    } catch {
      body = null;
    }
    const parsed = DeviceRelayTokenResponseSchema.safeParse(body);
    if (!parsed.success)
      throw new RelayTokenError('protocol', false, 'Invalid relay token.');
    const claims = tokenClaims(parsed.data.token);
    if (!claims)
      throw new RelayTokenError('protocol', false, 'Invalid relay token.');
    if (
      claims.userId !== accountKey ||
      claims.deviceId !== deviceId ||
      claims.kind !== 'browser'
    )
      throw new RelayTokenError(
        'unauthorized',
        false,
        'The relay token is for another account.',
      );
    return parsed.data;
  }
  const code = await responseCode(response);
  if (isTokenErrorCode(code)) {
    const failure = TOKEN_FAILURES[code];
    throw new RelayTokenError(failure.code, failure.retryable, code);
  }
  if (response.status >= 500)
    throw new RelayTokenError(null, true, `HTTP ${response.status}`);
  throw new RelayTokenError(
    response.status === 401 ? 'unauthorized' : 'protocol',
    false,
    `HTTP ${response.status}`,
  );
}

function truncate(value: string, max: number): string {
  return value.length > max ? value.slice(0, max) : value;
}

class SecretSettleRefusedError extends Error {
  readonly code = DIRECT_SECRET_SETTLE_OTHER_TAB_CODE;
  constructor() {
    super(DIRECT_SECRET_SETTLE_OTHER_TAB_MESSAGE);
    this.name = 'SecretSettleRefusedError';
  }
}

export function toDirectError(error: unknown): DirectError {
  const shape = (
    name: string,
    message: string,
    code?: string,
    outcome?: DirectError['outcome'],
  ): DirectError => ({
    name: truncate(name, 120),
    message: truncate(message, 2000),
    ...(code === undefined ? {} : { code: truncate(code, 120) }),
    ...(outcome === undefined ? {} : { outcome }),
  });
  if (error instanceof DirectFailure)
    return shape(error.name, error.message, error.code, 'not_run');
  if (error instanceof SecretSettleRefusedError)
    return shape(error.name, error.message, error.code, 'not_run');
  if (error instanceof RemoteTransportDisconnectedError)
    return shape(
      error.name,
      error.message,
      REMOTE_TRANSPORT_DISCONNECTED_CODE,
      'unknown',
    );
  if (error instanceof RemoteSessionError)
    return shape(
      error.name,
      error.message,
      error.code,
      error.code === 'not_connected' || error.code === 'queue_full'
        ? 'not_run'
        : 'unknown',
    );
  if (error instanceof RpcRemoteError)
    return {
      ...shape(error.name, error.message, error.code),
      ...(error.operationFailure
        ? { operationFailure: error.operationFailure }
        : {}),
    };
  if (error instanceof Error) return shape(error.name, error.message);
  return shape('Error', DIRECT_FAILURE_MESSAGES.protocol);
}

function connectFailure(error: unknown): DirectFailure {
  if (error instanceof DirectFailure) return error;
  if (error instanceof HostUnsupportedError)
    return new DirectFailure('host_unsupported');
  if (isPeerRefusal(error)) return new DirectFailure('not_paired');
  if (error instanceof HandshakeError) return new DirectFailure('protocol');
  if (
    error instanceof RemoteSessionError &&
    (error.code === 'not_connected' ||
      error.code === 'handshake_timeout' ||
      error.code === 'admission_refused' ||
      error.code === 'session_ended' ||
      error.code === 'shut_down')
  )
    return new DirectFailure('offline');
  return new DirectFailure('protocol');
}

function pairingFailure(error: unknown): DirectFailure {
  if (error instanceof DirectFailure) return error;
  if (error instanceof HostUnsupportedError)
    return new DirectFailure('host_unsupported');
  if (error instanceof RpcRemoteError && error.code === 'timeout')
    return new DirectFailure('pairing_expired');
  if (isPeerRefusal(error)) return new DirectFailure('pairing_denied');
  if (
    error instanceof RemoteSessionError &&
    (error.code === 'not_connected' ||
      error.code === 'handshake_timeout' ||
      error.code === 'admission_refused')
  )
    return new DirectFailure('offline');
  return new DirectFailure('pairing_failed');
}

interface PortContext {
  readonly id: string;
  readonly port: DirectPort;
  account: AccountContext | null;
  attachment: { accountKey: string; authGeneration: string } | null;
  readonly calls: Map<string, () => void>;
  stopListening: () => void;
}

interface SubscriptionEntry {
  readonly port: PortContext;
  readonly id: string;
  readonly deviceId: string;
  readonly channel: string;
  readonly surface: RemoteSurface;
  unbind: (() => void) | null;
}

interface CoreSubscriptionEntry {
  readonly port: PortContext;
  readonly id: string;
  readonly deviceId: string;
  readonly operation: string;
  readonly version: number;
  readonly params: unknown;
  unbind: (() => void) | null;
}

const NO_APP_ADVISOR_WINDOW: AppAdvisorWindowStateParams = {
  open: false,
  focused: false,
};

function answerHostRequest(method: string, params: unknown): Promise<unknown> {
  if (
    method === REMOTE_METHODS.appAdvisorWindow &&
    AppAdvisorWindowParamsSchema.safeParse(params).success
  ) {
    return Promise.resolve(NO_APP_ADVISOR_WINDOW);
  }
  return Promise.reject(new UnknownRemoteMethodError(method));
}

interface Computer {
  readonly deviceId: string;
  readonly publicKey: string;
  readonly connection: RemoteControllerConnection;
  wanted: boolean;
}

export function connectedFilesOnly(
  connection:
    | Pick<RemoteControllerConnection, 'status' | 'hostInfo'>
    | undefined,
): RemoteFilesOnlyFeature | undefined {
  if (connection?.status !== 'connected') return undefined;
  const filesOnly = connection.hostInfo?.features?.filesOnly;
  if (filesOnly === undefined) return undefined;
  return admitHostFilesOnly(filesOnly);
}

interface AccountContext {
  readonly key: string;
  authGeneration: string;
  phase: 'starting' | 'running' | 'suspended' | 'failed' | 'closed';
  failure: DirectFailureCode | null;
  readonly ports: Set<PortContext>;
  readonly subscriptions: Map<string, SubscriptionEntry>;
  readonly coreSubscriptions: Map<string, CoreSubscriptionEntry>;
  readonly computers: Map<string, Computer>;
  readonly refused: Map<string, 'present' | 'away'>;
  readonly hostSupport: Map<string, 'supported' | 'unsupported'>;
  pins: Map<string, PinnedHost>;
  identity: DeviceIdentity | null;
  relay: RelayClient | null;
  sessions: RemoteSessionManager | null;
  readonly relayWaiters: Set<() => void>;
  readonly presence: TabPresence;
  starting: Promise<void>;
  stateQueued: boolean;
  releaseLock: (() => void) | null;
}

function isClosed(account: AccountContext): boolean {
  return account.phase === 'closed';
}

const ACTIVE_RELAY: ReadonlySet<RelayConnectionStatus> = new Set([
  'connecting',
  'reconnecting',
  'unavailable',
]);

export function createDirectOwnerHost(
  options: DirectOwnerHostOptions,
): DirectOwner {
  const identityStore = options.identityStore ?? createBrowserIdentityStore();
  const pinStore = options.pinnedHostStore ?? createPinnedHostStore();
  const fetchImpl: NonNullable<DirectOwnerHostOptions['fetch']> =
    options.fetch ?? ((input, init) => globalThis.fetch(input, init));
  const origin = options.origin ?? globalThis.location.origin;
  const device = options.device ?? describeBrowserDevice();
  const appVersion = truncate(options.appVersion || 'web', 64);
  const relayWaitMs = options.relayWaitMs ?? RELAY_WAIT_MS;
  const createSocket =
    options.createSocket ?? createWebSocketRelaySocketFactory(WebSocket);
  const profile = webControllerProfile('browser', appVersion);
  const accounts = new Map<string, AccountContext>();
  const ports = new Map<string, PortContext>();
  let keyStorage: Promise<boolean> | null = null;
  let disposed = false;
  let nextPortId = 0;

  function post(port: PortContext, message: OwnerMessage): void {
    try {
      port.port.postMessage(message);
    } catch {
      if (message.type === 'result')
        post(port, {
          v: DIRECT_PROTOCOL_VERSION,
          type: 'error',
          id: message.id,
          error: toDirectError(new DirectFailure('protocol')),
        });
    }
  }

  function settle(
    port: PortContext,
    id: string,
    work: Promise<unknown>,
    stop: () => void = () => undefined,
  ): void {
    port.calls.set(id, stop);
    work.then(
      (value) => {
        if (!port.calls.delete(id)) return;
        post(port, { v: DIRECT_PROTOCOL_VERSION, type: 'result', id, value });
      },
      (error: unknown) => {
        if (!port.calls.delete(id)) return;
        post(port, {
          v: DIRECT_PROTOCOL_VERSION,
          type: 'error',
          id,
          error: toDirectError(error),
        });
      },
    );
  }

  function isOnline(account: AccountContext, deviceId: string): boolean {
    const peer = account.relay?.getPeer(deviceId);
    return (
      peer !== null &&
      peer !== undefined &&
      account.relay?.connectionStatus === 'connected' &&
      deviceKindOrDefault(peer) === 'desktop' &&
      peer.acceptsRemoteControl
    );
  }

  function sessionState(
    account: AccountContext,
    deviceId: string,
  ): DirectComputer['session'] {
    const computer = account.computers.get(deviceId);
    if (!computer) return 'none';
    switch (computer.connection.status) {
      case 'connecting':
        return 'opening';
      case 'connected':
        return 'open';
      case 'error':
        return 'closed';
      case 'idle':
        return computer.wanted ? 'closed' : 'none';
    }
  }

  function secretRequestSupport(
    account: AccountContext,
    deviceId: string,
  ): NonNullable<DirectComputer['secretRequests']> {
    const connection = account.computers.get(deviceId)?.connection;
    if (connection?.status !== 'connected') return 'unknown';
    return connection.hostInfo?.features?.secretRequestSettle === true
      ? 'supported'
      : 'unsupported';
  }

  function botSupport(
    account: AccountContext,
    deviceId: string,
  ): NonNullable<DirectComputer['bots']> {
    const connection = account.computers.get(deviceId)?.connection;
    if (connection?.status !== 'connected') return 'unknown';
    return connection.hostInfo?.features?.bots === true
      ? 'supported'
      : 'unsupported';
  }

  function botArchiveSupport(
    account: AccountContext,
    deviceId: string,
  ): NonNullable<DirectComputer['botsArchive']> {
    const connection = account.computers.get(deviceId)?.connection;
    if (connection?.status !== 'connected') return 'unknown';
    return connection.hostInfo?.features?.botsArchive === true
      ? 'supported'
      : 'unsupported';
  }

  function deliveryEditTokenSupport(
    account: AccountContext,
    deviceId: string,
  ): boolean {
    const connection = account.computers.get(deviceId)?.connection;
    const version = connection?.hostInfo?.version?.protocolVersion;
    return (
      connection?.status === 'connected' &&
      version !== undefined &&
      version >= DELIVERY_EDIT_TOKEN_PROTOCOL_VERSION
    );
  }

  function steerIntentSupport(
    account: AccountContext,
    deviceId: string,
  ): boolean {
    const connection = account.computers.get(deviceId)?.connection;
    return (
      connection?.status === 'connected' &&
      connection.hostInfo?.features?.chatSendSteerIntent === true
    );
  }

  function filesOnlyOf(
    account: AccountContext,
    deviceId: string,
  ): Pick<DirectComputer, 'filesOnly'> {
    const filesOnly = connectedFilesOnly(
      account.computers.get(deviceId)?.connection,
    );
    return filesOnly === undefined ? {} : { filesOnly };
  }

  function computersOf(account: AccountContext): DirectComputer[] {
    const listed = new Map<string, DirectComputer>();
    const ownId = account.identity?.deviceId;
    const peers: ReadonlyArray<DeviceRelayDeviceInfo> =
      account.relay?.connectionStatus === 'connected'
        ? account.relay.peers
        : [];
    const describe = (deviceId: string, name: string): DirectComputer => ({
      deviceId,
      name: truncate(name, 120),
      online: isOnline(account, deviceId),
      paired:
        account.pins.has(deviceId) && !account.refused.has(deviceId)
          ? 'paired'
          : 'unpaired',
      host: account.hostSupport.get(deviceId) ?? 'unknown',
      session: sessionState(account, deviceId),
      secretRequests: secretRequestSupport(account, deviceId),
      bots: botSupport(account, deviceId),
      botsArchive: botArchiveSupport(account, deviceId),
      suggestedBots:
        account.computers.get(deviceId)?.connection?.hostInfo?.features
          ?.suggestedBots === true,
      botTriggers:
        account.computers.get(deviceId)?.connection?.hostInfo?.features
          ?.botTriggers === true,
      botSchedules:
        account.computers.get(deviceId)?.connection?.hostInfo?.features
          ?.botSchedules === true,
      botWork:
        account.computers.get(deviceId)?.connection?.hostInfo?.features
          ?.botWork === true,
      botMode:
        account.computers.get(deviceId)?.connection?.hostInfo?.features
          ?.botMode === true,
      botSignIns:
        account.computers.get(deviceId)?.connection?.hostInfo?.features
          ?.botSignIns === true,
      archiveScheduleImpact:
        account.computers.get(deviceId)?.connection?.hostInfo?.features
          ?.archiveScheduleImpact === true,
      codexPersistentEffort:
        account.computers.get(deviceId)?.connection?.hostInfo?.features
          ?.codexPersistentEffort === true,
      chatWorkflowRuns:
        account.computers.get(deviceId)?.connection?.hostInfo?.features
          ?.chatWorkflowRuns === true,
      chatWorkflowAgentTranscripts:
        account.computers.get(deviceId)?.connection?.hostInfo?.features
          ?.chatWorkflowAgentTranscripts === true,
      slackInterestTerms:
        account.computers.get(deviceId)?.connection?.hostInfo?.features
          ?.slackInterestTerms === true,
      planApprovalRevision:
        account.computers.get(deviceId)?.connection?.hostInfo?.features
          ?.planApprovalRevision === true,
      rootRelativeFiles:
        account.computers.get(deviceId)?.connection?.hostInfo?.features
          ?.rootRelativeFiles === true,
      voiceCall:
        account.computers.get(deviceId)?.connection?.hostInfo?.features
          ?.voiceCall === true,
      deliveryEditTokens: deliveryEditTokenSupport(account, deviceId),
      chatSendSteerIntent: steerIntentSupport(account, deviceId),
      ...filesOnlyOf(account, deviceId),
    });
    for (const peer of peers) {
      if (peer.deviceId === ownId) continue;
      if (deviceKindOrDefault(peer) !== 'desktop') continue;
      if (!peer.acceptsRemoteControl && !account.pins.has(peer.deviceId))
        continue;
      listed.set(peer.deviceId, describe(peer.deviceId, peer.name));
    }
    for (const pin of account.pins.values())
      if (!listed.has(pin.deviceId))
        listed.set(pin.deviceId, describe(pin.deviceId, pin.name));
    return [...listed.values()]
      .sort(
        (left, right) =>
          Number(right.online) - Number(left.online) ||
          left.name.localeCompare(right.name) ||
          left.deviceId.localeCompare(right.deviceId),
      )
      .slice(0, MAX_COMPUTERS);
  }

  function stateOf(account: AccountContext): DirectState {
    let connection: DirectState['connection'];
    switch (account.phase) {
      case 'starting':
        connection = 'connecting';
        break;
      case 'suspended':
        connection = 'suspended';
        break;
      case 'failed':
        connection = 'failed';
        break;
      case 'closed':
        connection = 'idle';
        break;
      case 'running':
        switch (account.relay?.connectionStatus ?? 'stopped') {
          case 'connected':
            connection = 'connected';
            break;
          case 'connecting':
            connection = 'connecting';
            break;
          case 'reconnecting':
          case 'unavailable':
            connection = 'reconnecting';
            break;
          case 'unsupported':
          case 'failed':
            connection = 'failed';
            break;
          case 'stopped':
            connection = 'idle';
            break;
        }
        break;
    }
    return {
      connection,
      failure: account.failure,
      computers:
        account.phase === 'failed' || account.phase === 'closed'
          ? []
          : computersOf(account),
    };
  }

  function publishNow(account: AccountContext): void {
    account.stateQueued = false;
    const state = stateOf(account);
    for (const port of account.ports)
      post(port, { v: DIRECT_PROTOCOL_VERSION, type: 'state', state });
  }

  function publish(account: AccountContext): void {
    if (account.stateQueued) return;
    account.stateQueued = true;
    queueMicrotask(() => {
      if (account.stateQueued) publishNow(account);
    });
  }

  function wakeRelayWaiters(account: AccountContext): void {
    for (const wake of [...account.relayWaiters]) wake();
  }

  function waitForRelay(account: AccountContext): Promise<void> {
    const relay = account.relay;
    if (!relay || !ACTIVE_RELAY.has(relay.connectionStatus))
      return Promise.resolve();
    return new Promise((resolve) => {
      const done = (): void => {
        if (
          account.relay !== relay ||
          !ACTIVE_RELAY.has(relay.connectionStatus) ||
          account.phase !== 'running'
        ) {
          clearTimeout(timer);
          account.relayWaiters.delete(done);
          resolve();
        }
      };
      const timer = setTimeout(() => {
        account.relayWaiters.delete(done);
        resolve();
      }, relayWaitMs);
      account.relayWaiters.add(done);
    });
  }

  function onRelayStatus(
    account: AccountContext,
    relay: RelayClient,
    status: RelayConnectionStatus,
  ): void {
    if (account.relay !== relay) return;
    if (status === 'connected') {
      account.failure = null;
      for (const deviceId of account.refused.keys())
        account.refused.set(deviceId, 'present');
      for (const computer of account.computers.values()) {
        if (!computer.wanted || !isOnline(account, computer.deviceId)) continue;
        if (computer.connection.status === 'idle')
          void computer.connection.connect().catch(() => undefined);
        else computer.connection.retryNow();
      }
    } else if (status === 'unsupported') {
      account.failure = 'relay_unsupported';
    } else if (status === 'failed') {
      const error = relay.lastError;
      account.failure =
        error instanceof RelayTokenError && error.code !== null
          ? error.code
          : 'protocol';
    }
    wakeRelayWaiters(account);
    publish(account);
  }

  function onPeers(account: AccountContext, relay: RelayClient): void {
    if (account.relay !== relay) return;
    for (const [deviceId, support] of [...account.hostSupport])
      if (support === 'unsupported' && relay.getPeer(deviceId) === null)
        account.hostSupport.delete(deviceId);
    for (const [deviceId, seen] of [...account.refused]) {
      if (relay.getPeer(deviceId)?.acceptsRemoteControl !== true)
        account.refused.set(deviceId, 'away');
      else if (seen === 'away') account.refused.delete(deviceId);
    }
    for (const computer of account.computers.values())
      if (
        computer.wanted &&
        computer.connection.status !== 'connected' &&
        isOnline(account, computer.deviceId)
      )
        computer.connection.retryNow();
    publish(account);
  }

  async function startAccount(account: AccountContext): Promise<void> {
    let identity: DeviceIdentity;
    let pins: PinnedHost[];
    try {
      const stored = await identityStore.loadOrCreate(account.key);
      identity = await restoreDeviceIdentity(
        stored.privateKey,
        encodeBase64Url(stored.publicKeyRaw),
      );
      pins = await pinStore.list(account.key);
    } catch {
      if (account.phase === 'closed') return;
      account.phase = 'failed';
      account.failure = 'identity_unavailable';
      publish(account);
      return;
    }
    if (account.phase === 'closed') return;
    await acquireOwnerLock(account);
    if (isClosed(account) || account.phase === 'failed') return;
    account.identity = identity;
    account.pins = new Map(pins.map((pin) => [pin.deviceId, pin]));
    const relay: RelayClient = new RelayClient({
      kind: 'browser',
      mintToken: async () => {
        try {
          return await mintBrowserRelayToken(
            fetchImpl,
            origin,
            identity.deviceId,
            account.key,
          );
        } catch (error) {
          if (
            account.relay === relay &&
            error instanceof RelayTokenError &&
            error.code !== null
          ) {
            account.failure = error.code;
            publish(account);
          }
          throw error;
        }
      },
      deviceInfo: () => ({
        deviceId: identity.deviceId,
        name: truncate(device.name, 120) || 'Browser',
        platform: device.platform,
        appVersion,
        publicKey: identity.publicKey,
        acceptsRemoteControl: false,
      }),
      createSocket,
      scheduler: options.scheduler,
      isRetryableTokenError: (error) =>
        !(error instanceof RelayTokenError) || error.retryable,
      onStatusChange: (status) => onRelayStatus(account, relay, status),
      onPeersChange: () => onPeers(account, relay),
      onRelayError: (code) => {
        if (account.relay !== relay) return;
        if (code === 'too_many_devices') account.failure = 'too_many_devices';
        else if (code === 'unauthorized') account.failure = 'unauthorized';
        else return;
        publish(account);
      },
    });
    account.relay = relay;
    account.sessions = new RemoteSessionManager({
      transport: relay,
      identity: () => identity,
      scheduler: options.scheduler,
    });
    if (account.presence.isSuspended()) {
      account.phase = 'suspended';
    } else {
      account.phase = 'running';
      relay.start();
    }
    publish(account);
  }

  async function acquireOwnerLock(account: AccountContext): Promise<void> {
    const locks =
      typeof navigator === 'undefined' ? undefined : navigator.locks;
    if (!locks || account.releaseLock) return;
    await new Promise<void>((granted) => {
      locks
        .request(
          `canopy-remote-control-owner:${account.key}`,
          { steal: true },
          () => {
            granted();
            return new Promise<void>((release) => {
              account.releaseLock = release;
            });
          },
        )
        .catch(() => {
          granted();
          supersede(account);
        });
    });
  }

  function supersede(account: AccountContext): void {
    account.releaseLock = null;
    if (account.phase === 'closed') return;
    releaseNetwork(account);
    account.phase = 'failed';
    account.failure = 'superseded';
    publish(account);
  }

  function closeComputer(account: AccountContext, computer: Computer): void {
    computer.connection.close('end-streams');
    for (const entry of account.subscriptions.values())
      if (entry.deviceId === computer.deviceId) {
        entry.unbind?.();
        entry.unbind = null;
      }
    account.computers.delete(computer.deviceId);
  }

  function stopNetwork(account: AccountContext): void {
    for (const computer of account.computers.values())
      computer.connection.close();
    account.relay?.stop();
    wakeRelayWaiters(account);
  }

  function releaseNetwork(account: AccountContext): void {
    for (const computer of [...account.computers.values()])
      closeComputer(account, computer);
    for (const entry of [...account.coreSubscriptions.values()])
      endCoreSubscription(account, entry);
    const relay = account.relay;
    account.relay = null;
    relay?.stop();
    account.sessions?.dispose();
    account.sessions = null;
    wakeRelayWaiters(account);
  }

  function suspend(account: AccountContext): void {
    if (account.phase !== 'running') return;
    account.phase = 'suspended';
    stopNetwork(account);
    publish(account);
  }

  function resume(account: AccountContext): void {
    if (account.phase !== 'suspended') return;
    account.phase = 'running';
    account.relay?.start();
    publish(account);
  }

  function createAccount(key: string, authGeneration: string): AccountContext {
    const account: AccountContext = {
      key,
      authGeneration,
      phase: 'starting',
      failure: null,
      ports: new Set(),
      subscriptions: new Map(),
      coreSubscriptions: new Map(),
      computers: new Map(),
      refused: new Map(),
      hostSupport: new Map(),
      pins: new Map(),
      identity: null,
      relay: null,
      sessions: null,
      relayWaiters: new Set(),
      presence: createTabPresence({
        onSuspend: () => suspend(account),
        onResume: () => resume(account),
        onStale: (portId) => {
          const port = ports.get(portId);
          if (port && port.account === account) leaveAccount(port, true);
        },
        hiddenDisconnectMs: options.presence?.hiddenDisconnectMs,
        staleMs: options.presence?.staleMs,
      }),
      starting: Promise.resolve(),
      stateQueued: false,
      releaseLock: null,
    };
    accounts.set(key, account);
    account.starting = startAccount(account);
    return account;
  }

  function teardown(account: AccountContext): void {
    if (account.phase === 'closed') return;
    account.phase = 'closed';
    accounts.delete(account.key);
    account.releaseLock?.();
    account.releaseLock = null;
    account.presence.dispose();
    for (const entry of account.subscriptions.values()) entry.unbind?.();
    account.subscriptions.clear();
    releaseNetwork(account);
    const state = stateOf(account);
    for (const port of [...account.ports]) {
      for (const [id, stop] of port.calls) {
        stop();
        post(port, {
          v: DIRECT_PROTOCOL_VERSION,
          type: 'error',
          id,
          error: toDirectError(new RemoteTransportDisconnectedError(id)),
        });
      }
      port.calls.clear();
      post(port, { v: DIRECT_PROTOCOL_VERSION, type: 'state', state });
      port.account = null;
      port.attachment = null;
    }
    account.ports.clear();
    account.stateQueued = false;
  }

  function dropPortSubscriptions(port: PortContext): void {
    const account = port.account;
    if (!account) return;
    for (const [key, entry] of account.subscriptions)
      if (entry.port === port) {
        entry.unbind?.();
        account.subscriptions.delete(key);
      }
    for (const [key, entry] of account.coreSubscriptions)
      if (entry.port === port) dropCoreSubscription(account, key);
  }

  function coreSubscriptionKey(
    entry: Pick<CoreSubscriptionEntry, 'port' | 'id'>,
  ): string {
    return `${entry.port.id}:${entry.id}`;
  }

  function endCoreSubscription(
    account: AccountContext,
    entry: CoreSubscriptionEntry,
  ): void {
    account.coreSubscriptions.delete(coreSubscriptionKey(entry));
    post(entry.port, {
      v: DIRECT_PROTOCOL_VERSION,
      type: 'core-event',
      id: entry.id,
      event: { kind: 'ended' },
    });
  }

  function bindCore(
    account: AccountContext,
    entry: CoreSubscriptionEntry,
  ): void {
    const computer = account.computers.get(entry.deviceId);
    if (!computer || entry.unbind) return;
    entry.unbind = computer.connection.subscribeCore(
      entry.operation,
      entry.version,
      entry.params,
      (event) => {
        if (event.kind === 'ended') endCoreSubscription(account, entry);
        else
          post(entry.port, {
            v: DIRECT_PROTOCOL_VERSION,
            type: 'core-event',
            id: entry.id,
            event,
          });
      },
    );
  }

  function dropCoreSubscription(account: AccountContext, key: string): void {
    account.coreSubscriptions.get(key)?.unbind?.();
    account.coreSubscriptions.delete(key);
  }

  function leaveAccount(port: PortContext, stale: boolean): void {
    const account = port.account;
    if (!account) return;
    dropPortSubscriptions(port);
    for (const stop of port.calls.values()) stop();
    port.calls.clear();
    account.ports.delete(port);
    if (!stale) account.presence.remove(port.id);
    port.account = null;
    if (!stale) port.attachment = null;
    if (account.ports.size === 0) teardown(account);
  }

  function attach(
    port: PortContext,
    accountKey: string,
    authGeneration: string,
    visible = true,
  ): void {
    if (port.account && port.account.key !== accountKey)
      leaveAccount(port, false);
    for (const other of [...accounts.values()])
      if (other.key !== accountKey) teardown(other);
    let account = accounts.get(accountKey);
    if (!account) {
      account = createAccount(accountKey, authGeneration);
    } else if (
      account.phase === 'failed' &&
      account.failure === 'identity_unavailable'
    ) {
      account.authGeneration = authGeneration;
      account.phase = 'starting';
      account.failure = null;
      account.starting = startAccount(account);
    } else if (account.authGeneration !== authGeneration) {
      account.authGeneration = authGeneration;
      const relay = account.relay;
      if (relay && account.phase === 'running') {
        if (
          relay.connectionStatus === 'failed' ||
          relay.connectionStatus === 'unsupported'
        )
          relay.start();
        else relay.reconnectNow();
      }
    }
    if (port.account !== account) {
      port.account = account;
      account.ports.add(port);
      account.presence.add(port.id, visible);
    }
    port.attachment = { accountKey, authGeneration };
    post(port, {
      v: DIRECT_PROTOCOL_VERSION,
      type: 'attached',
      accountKey,
      coreCalls: true,
      coreStreams: true,
    });
    post(port, {
      v: DIRECT_PROTOCOL_VERSION,
      type: 'state',
      state: stateOf(account),
    });
  }

  function detachPort(port: PortContext): void {
    leaveAccount(port, false);
    port.attachment = null;
    port.stopListening();
    ports.delete(port.id);
    port.port.close();
  }

  function bind(account: AccountContext, entry: SubscriptionEntry): void {
    const computer = account.computers.get(entry.deviceId);
    if (!computer || entry.unbind) return;
    entry.unbind = computer.connection
      .transportFor(entry.surface)
      .on(entry.channel, (...args) =>
        post(entry.port, {
          v: DIRECT_PROTOCOL_VERSION,
          type: 'push',
          id: entry.id,
          args,
        }),
      );
  }

  function computerFor(account: AccountContext, pin: PinnedHost): Computer {
    const existing = account.computers.get(pin.deviceId);
    if (existing && existing.publicKey === pin.publicKey) return existing;
    const sessions = account.sessions;
    if (!sessions) throw new DirectFailure('offline');
    if (existing) closeComputer(account, existing);
    const deviceId = pin.deviceId;
    const connection: RemoteControllerConnection =
      new RemoteControllerConnection({
        sessions,
        host: { deviceId, publicKey: pin.publicKey },
        controller: profile,
        scheduler: options.scheduler,
        autoReconnect: true,
        onHostRequest: answerHostRequest,
        onStatusChange: (status, error) => {
          if (account.computers.get(deviceId)?.connection !== connection)
            return;
          if (status === 'connected')
            account.hostSupport.set(deviceId, 'supported');
          if (status === 'error' && error !== null) {
            let terminal = false;
            if (error instanceof HostUnsupportedError) {
              account.hostSupport.set(deviceId, 'unsupported');
              terminal = true;
            } else if (isPeerRefusal(error)) {
              account.refused.set(
                deviceId,
                account.relay?.getPeer(deviceId)?.acceptsRemoteControl === true
                  ? 'present'
                  : 'away',
              );
              terminal = true;
            } else if (error instanceof HandshakeError) {
              terminal = true;
            }
            if (terminal) {
              const computer = account.computers.get(deviceId);
              if (computer) computer.wanted = false;
              queueMicrotask(() => {
                if (account.computers.get(deviceId)?.connection === connection)
                  connection.close('end-streams');
              });
            }
          }
          publish(account);
        },
      });
    const computer: Computer = {
      deviceId,
      publicKey: pin.publicKey,
      connection,
      wanted: false,
    };
    account.computers.set(deviceId, computer);
    for (const entry of account.subscriptions.values())
      if (entry.deviceId === deviceId) bind(account, entry);
    for (const entry of account.coreSubscriptions.values())
      if (entry.deviceId === deviceId) bindCore(account, entry);
    return computer;
  }

  async function usableAccount(account: AccountContext): Promise<void> {
    await account.starting;
    if (account.phase === 'failed')
      throw new DirectFailure(account.failure ?? 'protocol');
    if (account.phase === 'closed')
      throw new RemoteTransportDisconnectedError('remote-control:account');
    if (account.phase === 'suspended') throw new DirectFailure('offline');
    await waitForRelay(account);
    if (account.phase !== 'running')
      throw new RemoteTransportDisconnectedError('remote-control:account');
    if (account.relay?.connectionStatus !== 'connected')
      throw new DirectFailure(account.failure ?? 'offline');
  }

  async function connectComputer(
    account: AccountContext,
    { deviceId, refresh }: { deviceId: string; refresh?: true },
  ): Promise<void> {
    await account.starting;
    const pin = account.pins.get(deviceId);
    if (!pin || account.refused.has(deviceId))
      throw new DirectFailure('not_paired');
    await usableAccount(account);
    if (!isOnline(account, deviceId)) throw new DirectFailure('offline');
    const computer = computerFor(account, pin);
    computer.wanted = true;
    publish(account);
    try {
      if (refresh && connectedFilesOnly(computer.connection) !== undefined)
        await computer.connection.refreshHello();
      else await computer.connection.connect();
    } catch (error) {
      throw connectFailure(error);
    } finally {
      publish(account);
    }
  }

  async function pairComputer(
    account: AccountContext,
    port: PortContext,
    id: string,
    target: PairTarget,
    signal: AbortSignal,
  ): Promise<{ deviceId: string; name: string }> {
    await usableAccount(account);
    const sessions = account.sessions;
    if (!sessions || !isOnline(account, target.deviceId))
      throw new DirectFailure('offline');
    let result: PairingResult;
    try {
      result = await pairWithHost({
        sessions,
        hostDeviceId: target.deviceId,
        controller: profile,
        request: {
          name: truncate(device.name, 120) || 'Browser',
          platform: device.platform,
        },
        proofSecret:
          target.kind === 'link' ? decodeBase64Url(target.secret) : undefined,
        onShortAuthenticationString:
          target.kind === 'code'
            ? (code) =>
                post(port, {
                  v: DIRECT_PROTOCOL_VERSION,
                  type: 'pair-code',
                  id,
                  code,
                })
            : undefined,
        signal,
        scheduler: options.scheduler,
      });
    } catch (error) {
      throw pairingFailure(error);
    }
    if (!result.approved)
      throw new DirectFailure(
        target.kind === 'link' ? 'pairing_expired' : 'pairing_denied',
      );
    if (result.hostDeviceId !== target.deviceId)
      throw new DirectFailure('pairing_failed');
    const pin: PinnedHost = {
      deviceId: result.hostDeviceId,
      publicKey: result.hostPublicKey,
      name: truncate(result.hostName, 120),
      pairedAt: Date.now(),
    };
    try {
      await pinStore.put(account.key, pin);
    } catch {
      throw new DirectFailure('pairing_failed');
    }
    if (account.phase === 'closed')
      throw new RemoteTransportDisconnectedError('remote-control:pair');
    account.pins.set(pin.deviceId, pin);
    account.refused.delete(pin.deviceId);
    account.hostSupport.set(pin.deviceId, 'supported');
    const existing = account.computers.get(pin.deviceId);
    if (existing && existing.publicKey !== pin.publicKey)
      closeComputer(account, existing);
    publish(account);
    return { deviceId: pin.deviceId, name: pin.name };
  }

  async function resetIdentity(account: AccountContext): Promise<void> {
    await account.starting;
    if (account.phase === 'closed')
      throw new RemoteTransportDisconnectedError('remote-control:reset');
    releaseNetwork(account);
    account.identity = null;
    account.pins = new Map();
    account.refused.clear();
    account.hostSupport.clear();
    account.phase = 'starting';
    account.failure = null;
    publish(account);
    try {
      await identityStore.reset(account.key);
      await pinStore.clear(account.key);
    } catch {
      if (isClosed(account)) return;
      account.phase = 'failed';
      account.failure = 'identity_unavailable';
      publish(account);
      throw new DirectFailure('identity_unavailable');
    }
    if (isClosed(account)) return;
    account.starting = startAccount(account);
    await account.starting;
  }

  function handle(port: PortContext, message: TabMessage): void {
    if (message.type === 'probe') {
      keyStorage ??= (options.probeKeyStorage ?? probeOwnerKeyStorage)().catch(
        () => false,
      );
      void keyStorage.then((ok) =>
        post(port, {
          v: DIRECT_PROTOCOL_VERSION,
          type: 'probe-result',
          id: message.id,
          keyStorage: ok,
        }),
      );
      return;
    }
    if (message.type === 'attach') {
      attach(port, message.accountKey, message.authGeneration);
      return;
    }
    if (message.type === 'detach') {
      detachPort(port);
      return;
    }
    if (!port.account && port.attachment) {
      attach(
        port,
        port.attachment.accountKey,
        port.attachment.authGeneration,
        message.type === 'visibility' && message.visible,
      );
    }
    const account = port.account;
    if (!account) return;
    account.presence.heartbeat(port.id);
    switch (message.type) {
      case 'ping':
        post(port, { v: DIRECT_PROTOCOL_VERSION, type: 'pong' });
        return;
      case 'visibility':
        account.presence.setVisible(port.id, message.visible);
        return;
      case 'invoke': {
        const computer = account.computers.get(message.deviceId);
        const transport =
          account.phase === 'running'
            ? computer?.connection.transportFor(message.surface ?? 'main')
            : undefined;
        const { channel, args, installRefreshToken } = message;
        settle(
          port,
          message.id,
          transport
            ? ((channel === REMOTE_IPC_CHANNELS.pluginsInstallPlugin &&
              installRefreshToken !== undefined
                ? transport.invokeWithInstallRefreshToken?.(
                    channel,
                    args,
                    installRefreshToken,
                  )
                : undefined) ?? transport.invoke(channel, ...args))
            : Promise.reject(
                new RemoteSessionError(
                  'not_connected',
                  `"${message.channel}" was not sent: not connected.`,
                ),
              ),
        );
        return;
      }
      case 'send':
        if (account.phase === 'running')
          account.computers
            .get(message.deviceId)
            ?.connection.transportFor(message.surface ?? 'main')
            .send(message.channel, ...message.args);
        return;
      case 'upload': {
        const computer = account.computers.get(message.deviceId);
        settle(
          port,
          message.id,
          computer && account.phase === 'running'
            ? computer.connection.upload(message.fileName, message.bytes)
            : Promise.reject(
                new RemoteSessionError(
                  'not_connected',
                  `"${REMOTE_METHODS.uploadPut}" was not sent: not connected.`,
                ),
              ),
        );
        return;
      }
      case 'core-lists':
      case 'core-call': {
        const computer = account.computers.get(message.deviceId);
        settle(
          port,
          message.id,
          !computer || account.phase !== 'running'
            ? Promise.reject(
                new RemoteSessionError(
                  'not_connected',
                  `"${REMOTE_METHODS.coreCall}" was not sent: not connected.`,
                ),
              )
            : message.type === 'core-lists'
              ? computer.connection.listsCore(
                  message.operation,
                  message.version,
                )
              : computer.connection.coreCall(
                  message.operation,
                  message.version,
                  message.params,
                  { deadlineMs: message.deadlineMs },
                ),
        );
        return;
      }
      case 'secret-request-settle': {
        const computer = account.computers.get(message.deviceId);
        settle(
          port,
          message.id,
          !port.port.sendsPrivately()
            ? Promise.reject(new SecretSettleRefusedError())
            : computer && account.phase === 'running'
              ? computer.connection.settleSecretRequest(message.params)
              : Promise.reject(
                  new RemoteSessionError(
                    'not_connected',
                    `"${REMOTE_METHODS.secretRequestSettle}" was not sent: not connected.`,
                  ),
                ),
        );
        return;
      }
      case 'subscribe': {
        const key = `${port.id}:${message.id}`;
        account.subscriptions.get(key)?.unbind?.();
        const entry: SubscriptionEntry = {
          port,
          id: message.id,
          deviceId: message.deviceId,
          channel: message.channel,
          surface: message.surface ?? 'main',
          unbind: null,
        };
        account.subscriptions.set(key, entry);
        bind(account, entry);
        return;
      }
      case 'unsubscribe': {
        const key = `${port.id}:${message.id}`;
        account.subscriptions.get(key)?.unbind?.();
        account.subscriptions.delete(key);
        return;
      }
      case 'core-subscribe': {
        const entry: CoreSubscriptionEntry = {
          port,
          id: message.id,
          deviceId: message.deviceId,
          operation: message.operation,
          version: message.version,
          params: message.params,
          unbind: null,
        };
        const key = coreSubscriptionKey(entry);
        const previous = account.coreSubscriptions.get(key);
        account.coreSubscriptions.set(key, entry);
        bindCore(account, entry);
        previous?.unbind?.();
        return;
      }
      case 'core-unsubscribe':
        dropCoreSubscription(
          account,
          coreSubscriptionKey({ port, id: message.id }),
        );
        return;
      case 'cancel': {
        const stop = port.calls.get(message.id);
        if (!stop) return;
        port.calls.delete(message.id);
        stop();
        post(port, {
          v: DIRECT_PROTOCOL_VERSION,
          type: 'error',
          id: message.id,
          error: toDirectError(
            new RemoteSessionError('cancelled', 'Stopped waiting.'),
          ),
        });
        return;
      }
      case 'connect':
        settle(port, message.id, connectComputer(account, message));
        return;
      case 'pair': {
        const abort = new AbortController();
        settle(
          port,
          message.id,
          pairComputer(account, port, message.id, message.target, abort.signal),
          () => abort.abort(),
        );
        return;
      }
      case 'reset-identity':
        settle(port, message.id, resetIdentity(account));
        return;
    }
  }

  return {
    connect(directPort) {
      if (disposed) {
        directPort.close();
        return;
      }
      nextPortId += 1;
      const port: PortContext = {
        id: `port-${nextPortId}`,
        port: directPort,
        account: null,
        attachment: null,
        calls: new Map(),
        stopListening: () => undefined,
      };
      ports.set(port.id, port);
      port.stopListening = directPort.onMessage((data) => {
        if (disposed) return;
        const parsed = TabMessageSchema.safeParse(data);
        if (parsed.success) handle(port, parsed.data);
      });
    },
    dispose() {
      disposed = true;
      for (const account of [...accounts.values()]) teardown(account);
      for (const port of [...ports.values()]) {
        port.stopListening();
        port.port.close();
      }
      ports.clear();
    },
  };
}
