import { getSecureStorageFailure } from '../lib/secure-storage-policy';
import {
  getAccountProxyOptOutRevision,
  getAccountProxyPreferenceCommitRevision,
  registerAccountProxyConnectionCommitFencer,
} from './preference-commits';

import { createHash } from 'node:crypto';
import { daemonAccountProxy } from '../lib/daemon-account-proxy-route';
import { CanopyClientError } from '@canopy/core-client';
import { CanopyOutcomeUnknownError } from '@canopy/core-client/outcome';
import { isStorageOutcomeUnknownError } from '@canopy/core-runtime/storage';
import {
  isUnknownKeyedWriteOutcome,
  accountProxySettings,
  type AccountProxyDesktopSettings,
} from '@canopy/protocol/canopy-core';
import {
  accountProxyNoUsableAccountsMessage,
  countReadyAccountProxyAccounts,
  type AccountProxyHarness,
  normalizeAccountProxyUrl,
  parseAccountProxyConfigAccounts,
  parseAccountProxyCredentials,
  parseAccountProxyPassiveUsage,
  parseAccountProxyRouting,
  sortAccountProxyAccounts,
  accountProxyAccountKey,
} from '@canopy/desktop-shared/lib/account-proxy';
import { IPC_CHANNELS } from '@canopy/desktop-shared/types';
import type {
  AccountProxyAccount,
  AccountProxyConnectRequest,
  AccountProxyConnectResult,
  AccountProxyConnection,
  AccountProxyError,
  AccountProxyErrorCode,
  AccountProxyLocalControlRequest,
  AccountProxyRouting,
  AccountProxyRoutingStrategy,
  AccountProxySignIn,
  AccountProxySignInProvider,
  AccountProxySignInRequest,
  AccountProxyStatus,
} from '@canopy/desktop-shared/types/account-proxy';
import {
  AccountProxyStorageUnavailableError,
  deleteAccountProxyCredentials,
  loadAccountProxyCredentials,
  markAccountProxyKeyRejected,
  restoreAccountProxyCredentials,
  saveAccountProxyCredentials,
} from '../lib/account-proxy-credential-store';
import type { AccountProxyKeyRejection } from '../lib/account-proxy-credentials-persisted';
import {
  revealLocalAccountProxyKey,
  type LocalAccountProxyKey,
} from '@canopy/core-runtime/node/account-proxy/local-launch-keys';
import {
  readPreferencesFile,
  readPreferencesFileDetailed,
  updatePreferencesFile,
} from '../lib/preferences-store';
import { logMainProcessInfo } from '../lib/main-process-logging';
import { openExternalGuarded } from '../lib/open-external';
import { sendToAllWindows } from '../lib/window-send';
import type {
  AccountProxyRemoteSignInTarget,
  AccountProxySignInCallback,
} from './remote-sign-in';
import {
  ACCOUNT_PROXY_SIGN_IN_STATE_PATTERN,
  ACCOUNT_PROXY_SIGN_IN_TIMEOUT_MS,
  accountProxySignInPage,
  sameAccountProxySignInState,
} from './sign-in-pages';
import {
  AccountProxyClientKeyCheckCancelled,
  accountProxyClientKeyFingerprint,
  ensureAccountProxyClientKey,
  revokeAccountProxyClientKey,
} from './client-key';
import {
  AccountProxyManagementError,
  requestAccountProxyManagement,
  type AccountProxyManagementKey,
} from './management-client';
import {
  parseClaudeOAuthProfilePlanType,
  parseAccountProxyUsageResponse,
  type AccountProxyUsageInventoryEntry,
  type AccountProxyUsageReadResult,
} from './usage';
import type { AccountProxyRouteFacts } from './pin-route-facts';
import {
  clearLocalAccountProxyLeftovers,
  getLocalAccountProxyLaunch,
  getLocalAccountProxyPort,
  getLocalAccountProxyRuntime,
  isLocalAccountProxyStarting,
  LocalAccountProxyError,
  onLocalAccountProxyChanged,
  pickLocalAccountProxyPort,
  startLocalAccountProxy,
  stopLocalAccountProxy,
} from './local-host';

const KEY_REJECTED_CODES: ReadonlySet<AccountProxyErrorCode> =
  new Set<AccountProxyErrorCode>(['unauthorized', 'blocked']);

const PROXY_BLOCK_MS = 30 * 60_000;

export type AccountProxyClientKey = string | LocalAccountProxyKey;

interface ConnectionKeys {
  readonly managementKey: AccountProxyManagementKey;
  readonly clientKey: AccountProxyClientKey | null;
  readonly keyRejection?: AccountProxyKeyRejection | null;
}

const fencedStagedConnections = new Set<string>();

async function loadConnectionKeys(
  connection: AccountProxyConnection,
): Promise<ConnectionKeys | null> {
  if (fencedStagedConnections.has(connection.id)) return null;
  if (connection.kind !== 'local') {
    const credentials = await loadAccountProxyCredentials(connection.id);
    return fencedStagedConnections.has(connection.id) ? null : credentials;
  }
  const launch = getLocalAccountProxyLaunch();
  if (!launch || launch.port !== portOf(connection)) return null;
  return {
    managementKey: launch.keys.management,
    clientKey: launch.keys.client,
    keyRejection: null,
  };
}

export async function loadAccountProxyClientKey(
  connection: AccountProxyConnection,
): Promise<AccountProxyClientKey | null | undefined> {
  const keys = await loadConnectionKeys(connection).catch(() => null);
  return keys ? keys.clientKey : undefined;
}

export function revealAccountProxyClientKey(
  key: AccountProxyClientKey,
): string | null {
  return typeof key === 'string' ? key : revealLocalAccountProxyKey(key);
}

export function accountProxyClientKeyVersion(
  key: AccountProxyClientKey,
): string {
  return typeof key === 'string'
    ? accountProxyClientKeyFingerprint(key)
    : key.fingerprint;
}

function keyRejectionOf(
  error: unknown,
): AccountProxyKeyRejection['code'] | null {
  if (!(error instanceof AccountProxyManagementError)) return null;
  return error.code === 'unauthorized' || error.code === 'blocked'
    ? error.code
    : null;
}

function activeKeyRejection(
  rejection: AccountProxyKeyRejection | null | undefined,
): AccountProxyKeyRejection | null {
  if (!rejection) return null;
  if (
    rejection.code === 'blocked' &&
    Date.now() - rejection.at > PROXY_BLOCK_MS
  )
    return null;
  return rejection;
}

interface Snapshot {
  readonly connectionId: string;
  readonly version: string | null;
  readonly accounts: readonly AccountProxyAccount[];
  readonly usageInventory: readonly AccountProxyUsageInventoryEntry[];
  readonly routing: AccountProxyRouting | null;
  readonly routeFacts?: AccountProxyRouteFacts;
  readonly error: AccountProxyError | null;
  readonly refreshedAt: number | null;
}

let snapshot: Snapshot | null = null;
let refreshing: Promise<void> | null = null;
let generation = 0;
let refreshAttemptAt: number | null = null;
let refreshFailures = 0;

let generationAbort = new AbortController();

const usageInventoryListeners = new Set<() => void>();
const usageInventoryEntryGeneration = new WeakMap<object, number>();
const usageInventoryCodexAccountId = new WeakMap<object, string>();
let usageInventoryGeneration = -1;

function notifyUsageInventoryChanged(): void {
  for (const listener of Array.from(usageInventoryListeners)) {
    try {
      listener();
    } catch {}
  }
}

export function onAccountProxyInventoryChanged(
  listener: () => void,
): () => void {
  usageInventoryListeners.add(listener);
  return (): void => {
    usageInventoryListeners.delete(listener);
  };
}

function startNewGeneration(options?: { readonly notify?: boolean }): void {
  generation += 1;
  refreshAttemptAt = null;
  refreshFailures = 0;
  refreshing = null;
  usageInventoryGeneration = -1;
  generationAbort.abort();
  generationAbort = new AbortController();
  if (options?.notify !== false) {
    notifyUsageInventoryChanged();
  }
}

let accountMutationEpoch = 0;

let connectionEpoch = 0;

export function getAccountProxyUsageGeneration(): number {
  return generation;
}

let clientKeyRotationEpoch: number | null = null;

export function getAccountProxyConnectionEpoch(): number {
  return connectionEpoch;
}

export function isAccountProxyKeyEpochCurrent(epoch: number): boolean {
  return epoch === connectionEpoch && clientKeyRotationEpoch === null;
}

registerAccountProxyConnectionCommitFencer(() => {
  accountMutationEpoch += 1;
  connectionEpoch += 1;
  snapshot = null;
  lastSettings = null;
  startNewGeneration();
});

let servingAbort = new AbortController();

export function accountProxyServingSignal(): AbortSignal {
  return servingAbort.signal;
}

function cancelServedRequests(): void {
  startNewGeneration();
  servingAbort.abort();
  servingAbort = new AbortController();
}

let localLifecycle = 0;
let localControlAttempt = 0;

let localStartWanted: 'with-app' | 'user' | null = null;
let localAutoStart: {
  readonly start: Promise<void>;
  readonly lifecycle: number;
} | null = null;

type LocalStopReason =
  | 'user-stop'
  | 'restart'
  | 'disconnect'
  | 'replaced-by-server'
  | 'turned-off'
  | 'not-the-connection'
  | 'turned-off-while-starting';

async function releaseLocalProxy(reason: LocalStopReason): Promise<number> {
  localLifecycle += 1;
  const lifecycle = localLifecycle;
  logMainProcessInfo('[account-proxy] Stopping the proxy on this device', {
    reason,
  });
  cancelServedRequests();
  await stopLocalAccountProxy();
  return lifecycle;
}

let connectAttempt = 0;
let persistence: Promise<void> = Promise.resolve();

function withPersistenceLock<T>(task: () => Promise<T>): Promise<T> {
  const run = persistence.then(task);
  persistence = run.then(
    () => undefined,
    () => undefined,
  );
  return run;
}

let rejectedAt = 0;

function keyRejected(): boolean {
  const code = snapshot?.error?.code;
  if (code === 'unauthorized') return true;
  return code === 'blocked' && Date.now() - rejectedAt <= PROXY_BLOCK_MS;
}

function errorOf(error: unknown): AccountProxyError {
  if (error instanceof AccountProxyManagementError) {
    return { code: error.code, message: error.message };
  }
  const secureStorageFailure = getSecureStorageFailure(error);
  if (secureStorageFailure) {
    return {
      code: 'storage-unavailable',
      message: 'Secure storage unavailable',
      secureStorageFailure,
    };
  }
  if (error instanceof AccountProxyStorageUnavailableError) {
    return { code: 'storage-unavailable', message: error.message };
  }
  if (error instanceof LocalAccountProxyError) {
    return { code: error.code, message: error.message };
  }
  return { code: 'unexpected', message: 'unexpected' };
}

type Settings = Readonly<AccountProxyDesktopSettings>;

let lastSettings: Settings | null = null;

async function readSettings(options?: {
  allowRecovery?: boolean;
}): Promise<Settings> {
  let preferences;
  if (options?.allowRecovery === false) {
    const read = await readPreferencesFileDetailed();
    if (read.authority === 'unreadable') {
      return {
        optedIn: false,
        connection: null,
        keepChatOnOneAccount: true,
        routeClaude: true,
        routeCodex: true,
        startWithApp: true,
        localRoutingStrategy: null,
      };
    }
    preferences = read.preferences;
  } else {
    preferences = await readPreferencesFile();
  }
  const nextSettings = accountProxySettings(preferences);
  if (options?.allowRecovery === false) return nextSettings;
  const previous = lastSettings;
  const previousConnection = previous?.connection;
  const nextConnection = nextSettings.connection;
  const connectionChanged =
    previous !== null &&
    (previousConnection?.id !== nextConnection?.id ||
      previousConnection?.kind !== nextConnection?.kind ||
      previousConnection?.url !== nextConnection?.url);
  const availabilityChanged =
    previous !== null && previous.optedIn !== nextSettings.optedIn;
  const providerRoutingChanged =
    previous !== null &&
    (previous.routeClaude !== nextSettings.routeClaude ||
      previous.routeCodex !== nextSettings.routeCodex);
  lastSettings = nextSettings;
  if (connectionChanged || availabilityChanged) startNewGeneration();
  else if (providerRoutingChanged) notifyUsageInventoryChanged();
  return lastSettings;
}

function isTurnedOff(settings: Settings): boolean {
  return !settings.optedIn;
}

function stringField(
  record: Record<string, unknown>,
  key: string,
): string | null {
  const value = record[key];
  return typeof value === 'string' ? value : null;
}

function normalizedIdentityValue(value: string | null): string {
  return value?.trim() ?? '';
}

function sameUsageInventoryEntry(
  left: AccountProxyUsageInventoryEntry,
  right: AccountProxyUsageInventoryEntry,
): boolean {
  return (
    left.identity === right.identity &&
    left.connectionId === right.connectionId &&
    left.authIndex === right.authIndex &&
    left.provider === right.provider &&
    left.planType === right.planType &&
    JSON.stringify(left.passiveUsage) === JSON.stringify(right.passiveUsage)
  );
}

function usageInventoryFromCredentials(
  connectionId: string,
  body: unknown,
  accounts: readonly AccountProxyAccount[],
): readonly AccountProxyUsageInventoryEntry[] {
  if (!isRecord(body) || !Array.isArray(body.files)) return [];
  const files = body.files.filter(isRecord);
  const entries: AccountProxyUsageInventoryEntry[] = [];

  for (const account of accounts) {
    if (account.provider !== 'claude' && account.provider !== 'codex') continue;
    const raw = files.find(
      (entry) =>
        stringField(entry, 'auth_index')?.toLowerCase() === account.authIndex,
    );
    if (!raw) continue;

    const idToken = isRecord(raw.id_token) ? raw.id_token : null;
    const codexAccountId =
      account.provider === 'codex' && idToken
        ? stringField(idToken, 'chatgpt_account_id')
        : null;
    const explicitAccountId =
      stringField(raw, 'account_id') ??
      stringField(raw, 'accountId') ??
      (idToken
        ? (stringField(idToken, 'account_id') ??
          stringField(idToken, 'accountId'))
        : null);
    const email =
      stringField(raw, 'email') ??
      (idToken ? stringField(idToken, 'email') : null);
    const accountName = stringField(raw, 'account');
    const label = stringField(raw, 'label') ?? account.label;
    const providerSubject =
      stringField(raw, 'subject') ??
      stringField(raw, 'sub') ??
      (idToken
        ? (stringField(idToken, 'subject') ??
          stringField(idToken, 'sub') ??
          stringField(idToken, 'user_id'))
        : null);
    const planType = idToken ? stringField(idToken, 'plan_type') : null;
    const credentialId = normalizedIdentityValue(stringField(raw, 'id'));
    const name = account.fileName ?? '';
    const identity = createHash('sha256')
      .update(
        JSON.stringify([
          connectionId,
          credentialId,
          account.authIndex,
          normalizedIdentityValue(name),
          normalizedIdentityValue(account.provider),
          normalizedIdentityValue(codexAccountId),
          normalizedIdentityValue(email),
          normalizedIdentityValue(accountName),
          normalizedIdentityValue(explicitAccountId),
          normalizedIdentityValue(label),
          normalizedIdentityValue(providerSubject),
        ]),
      )
      .digest('hex');
    const passiveUsage = parseAccountProxyPassiveUsage(
      account.provider,
      raw.quota,
    );
    const entry = Object.freeze({
      connectionId,
      authIndex: account.authIndex,
      provider: account.provider,
      identity,
      ...(passiveUsage ? { passiveUsage } : {}),
      ...(planType ? { planType } : {}),
    });
    if (codexAccountId) usageInventoryCodexAccountId.set(entry, codexAccountId);
    entries.push(entry);
  }

  return Object.freeze(entries);
}

function bindUsageInventoryToGeneration(
  entries: readonly AccountProxyUsageInventoryEntry[],
  startedGeneration: number,
): void {
  for (const entry of entries) {
    usageInventoryEntryGeneration.set(entry, startedGeneration);
  }
}

function reuseUnchangedUsageEntries(
  previous: readonly AccountProxyUsageInventoryEntry[],
  next: readonly AccountProxyUsageInventoryEntry[],
): readonly AccountProxyUsageInventoryEntry[] {
  const previousByIdentity = new Map(
    previous.map((entry) => [entry.identity, entry]),
  );
  return Object.freeze(
    next.map((entry) => {
      const previousEntry = previousByIdentity.get(entry.identity);
      return previousEntry && sameUsageInventoryEntry(previousEntry, entry)
        ? previousEntry
        : entry;
    }),
  );
}

function currentUsageSnapshot(): Snapshot | null {
  const settings = lastSettings;
  const connection = settings?.connection;
  const current = snapshot;
  if (
    !settings?.optedIn ||
    !connection ||
    !current ||
    current.connectionId !== connection.id ||
    usageInventoryGeneration !== generation ||
    keyRejected() ||
    !isLocalConnectionRunning(connection)
  ) {
    return null;
  }
  return current;
}

export interface AccountProxyUsageProjectionAccount {
  readonly connectionId: string;
  readonly authIndex: string;
  readonly provider: string;
  readonly label?: string;
  readonly planLabel?: string;
  readonly status: AccountProxyAccount['status'];
  readonly availableAt: number | null;
  readonly legacyLimits: AccountProxyAccount['limits'];
}

export interface AccountProxyUsageProjectionInventory {
  readonly state:
    | 'observed'
    | 'unavailable'
    | 'not_observed'
    | 'not_configured';
  readonly observedAt: string | null;
  readonly errorCode?: AccountProxyErrorCode;
  readonly accounts: readonly AccountProxyUsageProjectionAccount[];
}

export function getAccountProxyUsageProjectionInventory(): AccountProxyUsageProjectionInventory {
  const settings = lastSettings;
  if (settings === null) {
    return { state: 'not_observed', observedAt: null, accounts: [] };
  }
  const connection = settings.connection;
  if (connection === null) {
    return { state: 'not_configured', observedAt: null, accounts: [] };
  }
  if (!settings.optedIn) {
    return { state: 'not_configured', observedAt: null, accounts: [] };
  }

  const current = snapshot;
  if (current === null || current.connectionId !== connection.id) {
    return { state: 'not_observed', observedAt: null, accounts: [] };
  }

  const rejectionCode = current.error?.code;
  if (rejectionCode === 'unauthorized' || rejectionCode === 'blocked') {
    return {
      state: 'unavailable',
      observedAt: null,
      errorCode: rejectionCode,
      accounts: [],
    };
  }
  if (!isLocalConnectionRunning(connection)) {
    return {
      state: 'unavailable',
      observedAt: null,
      accounts: [],
    };
  }
  if (usageInventoryGeneration !== generation) {
    return {
      state: 'not_observed',
      observedAt: null,
      accounts: [],
    };
  }

  const refreshedAt =
    current.refreshedAt === null ? undefined : new Date(current.refreshedAt);
  const observedAt =
    refreshedAt === undefined || !Number.isFinite(refreshedAt.getTime())
      ? null
      : refreshedAt.toISOString();
  const accounts = current.accounts.map((account) => ({
    connectionId: connection.id,
    authIndex: account.authIndex,
    provider: account.provider,
    ...(account.label !== account.fileName &&
    account.label !== account.fileName?.split(/[\\/]/).pop() &&
    account.label !== account.authIndex &&
    account.label.trim().length > 0
      ? { label: account.label }
      : {}),
    ...(account.planType ? { planLabel: account.planType } : {}),
    status: account.status,
    availableAt: account.availableAt,
    legacyLimits: account.limits,
  }));

  return {
    state: current.error ? 'unavailable' : 'observed',
    observedAt,
    ...(current.error ? { errorCode: current.error.code } : {}),
    accounts,
  };
}

export function getAccountProxyUsageInventory(): readonly AccountProxyUsageInventoryEntry[] {
  return currentUsageSnapshot()?.usageInventory ?? [];
}

function invalidUsageRead(): AccountProxyUsageReadResult {
  return { status: 'failure', errorInfo: { kind: 'unknown' } };
}

function activeUsageEntry(
  target: AccountProxyUsageInventoryEntry,
  startedGeneration: number,
): boolean {
  return (
    generation === startedGeneration &&
    usageInventoryEntryGeneration.get(target) === startedGeneration &&
    currentUsageSnapshot()?.usageInventory.some(
      (entry) =>
        entry.identity === target.identity &&
        entry.connectionId === target.connectionId &&
        entry.authIndex === target.authIndex &&
        entry.provider === target.provider,
    ) === true
  );
}

export async function fetchAccountProxyUsage(
  target: AccountProxyUsageInventoryEntry,
  signal?: AbortSignal,
): Promise<AccountProxyUsageReadResult> {
  const startedGeneration = generation;
  if (signal?.aborted) return invalidUsageRead();
  if (!activeUsageEntry(target, startedGeneration)) return invalidUsageRead();
  const settings = lastSettings;
  const connection = settings?.connection;
  if (!connection || connection.id !== target.connectionId) {
    return invalidUsageRead();
  }

  let credentials: ConnectionKeys | null;
  try {
    credentials = await loadConnectionKeys(connection);
  } catch {
    return invalidUsageRead();
  }
  if (
    signal?.aborted ||
    !activeUsageEntry(target, startedGeneration) ||
    !credentials ||
    activeKeyRejection(credentials.keyRejection)
  ) {
    return invalidUsageRead();
  }

  const providerUrl =
    target.provider === 'claude'
      ? 'https://api.anthropic.com/api/oauth/usage'
      : 'https://chatgpt.com/backend-api/wham/usage';
  const codexAccountId =
    target.provider === 'codex'
      ? usageInventoryCodexAccountId.get(target)
      : undefined;
  const headers =
    target.provider === 'claude'
      ? {
          Authorization: 'Bearer $TOKEN$',
          'anthropic-beta': 'claude-code-20250219,oauth-2025-04-20',
          'anthropic-version': '2023-06-01',
        }
      : {
          Authorization: 'Bearer $TOKEN$',
          ...(codexAccountId ? { 'Chatgpt-Account-Id': codexAccountId } : {}),
        };
  const requestSignal = signal
    ? AbortSignal.any([signal, generationAbort.signal])
    : generationAbort.signal;

  if (!activeUsageEntry(target, startedGeneration)) return invalidUsageRead();
  try {
    const response = await requestAccountProxyManagement({
      baseUrl: connection.url,
      managementKey: credentials.managementKey,
      method: 'POST',
      path: '/requests/api-call',
      body: {
        auth_index: target.authIndex,
        method: 'GET',
        url: providerUrl,
        header: headers,
      },
      signal: requestSignal,
    });
    if (requestSignal.aborted || !activeUsageEntry(target, startedGeneration)) {
      return invalidUsageRead();
    }
    const usage = parseAccountProxyUsageResponse(
      target.provider,
      response.body,
      target.planType,
    );
    if (target.provider !== 'claude' || usage.status !== 'success') {
      return usage;
    }

    let planType: string | null = null;
    try {
      const profile = await requestAccountProxyManagement({
        baseUrl: connection.url,
        managementKey: credentials.managementKey,
        method: 'POST',
        path: '/requests/api-call',
        body: {
          auth_index: target.authIndex,
          method: 'GET',
          url: 'https://api.anthropic.com/api/oauth/profile',
          header: {
            Authorization: 'Bearer $TOKEN$',
            Accept: 'application/json',
            'Content-Type': 'application/json',
          },
        },
        signal: requestSignal,
      });
      planType = parseClaudeOAuthProfilePlanType(profile.body);
    } catch (error) {
      if (keyRejectionOf(error)) throw error;
    }
    if (requestSignal.aborted || !activeUsageEntry(target, startedGeneration)) {
      return invalidUsageRead();
    }
    return planType ? { ...usage, planType } : usage;
  } catch (error) {
    if (requestSignal.aborted) return invalidUsageRead();
    if (keyRejectionOf(error) && activeUsageEntry(target, startedGeneration)) {
      const current =
        snapshot?.connectionId === target.connectionId ? snapshot : null;
      await recordKeyRejection(
        connection.id,
        credentials.managementKey,
        error,
        {
          connectionId: connection.id,
          version: current?.version ?? null,
          accounts: current?.accounts ?? [],
          usageInventory: current?.usageInventory ?? [],
          routing: current?.routing ?? null,
          refreshedAt: current?.refreshedAt ?? null,
          error: errorOf(error),
        },
      );
      return invalidUsageRead();
    }
    if (!activeUsageEntry(target, startedGeneration)) return invalidUsageRead();
    if (error instanceof AccountProxyManagementError) {
      return {
        status: 'failure',
        errorInfo: {
          kind: error.code === 'unreachable' ? 'network' : 'service',
        },
      };
    }
    return { status: 'failure', errorInfo: { kind: 'network' } };
  }
}

async function hasStoredKey(
  connection: AccountProxyConnection,
): Promise<boolean> {
  if (connection.kind === 'local') return true;
  try {
    return (await loadAccountProxyCredentials(connection.id)) !== null;
  } catch (error) {
    if (getSecureStorageFailure(error)) throw error;
    return false;
  }
}

async function buildStatus(settings: Settings): Promise<AccountProxyStatus> {
  const base = {
    available: settings.optedIn,
    connection: settings.connection,
    keepChatOnOneAccount: settings.keepChatOnOneAccount,
    routeClaude: settings.routeClaude,
    routeCodex: settings.routeCodex,
    local: await getLocalAccountProxyRuntime(settings.startWithApp),
    signIn: currentSignIn(settings),
  };
  const empty = {
    error: null,
    version: null,
    accounts: [],
    routing: null,
    refreshedAt: null,
  };
  if (!settings.connection) {
    return { ...base, ...empty, state: 'not-configured' };
  }
  try {
    if (!(await hasStoredKey(settings.connection))) {
      return { ...base, ...empty, state: 'needs-key' };
    }
  } catch (error) {
    return { ...base, ...empty, state: 'error', error: errorOf(error) };
  }
  const startedGeneration = generation;
  const current =
    snapshot?.connectionId === settings.connection.id ? snapshot : null;
  if (!current) {
    return { ...base, ...empty, state: 'connected' };
  }
  const { peekObservabilityService } = await import('../observability');
  if (generation !== startedGeneration) {
    const latestSettings = lastSettings;
    const latestConnection = latestSettings?.connection ?? null;
    if (!latestSettings || !latestSettings.optedIn || !latestConnection) {
      return {
        ...base,
        available: latestSettings?.optedIn ?? false,
        connection: latestConnection,
        keepChatOnOneAccount: latestSettings?.keepChatOnOneAccount ?? false,
        routeClaude: latestSettings?.routeClaude ?? false,
        routeCodex: latestSettings?.routeCodex ?? false,
        ...empty,
        state: 'not-configured',
      };
    }
    const latestSnapshot =
      snapshot?.connectionId === latestConnection.id ? snapshot : null;
    if (!latestSnapshot) {
      return {
        ...base,
        available: latestSettings.optedIn,
        connection: latestConnection,
        keepChatOnOneAccount: latestSettings.keepChatOnOneAccount,
        routeClaude: latestSettings.routeClaude,
        routeCodex: latestSettings.routeCodex,
        ...empty,
        state: 'connected',
      };
    }
    const observabilityLatest = peekObservabilityService();
    const latestAccounts = latestSnapshot.accounts.map((account) => {
      const usage = observabilityLatest?.getAccountProxyUsage(
        latestSnapshot.connectionId,
        account.authIndex,
      );
      return usage
        ? { ...account, usage, planType: usage.planType ?? account.planType }
        : account;
    });
    return {
      ...base,
      available: latestSettings.optedIn,
      connection: latestConnection,
      keepChatOnOneAccount: latestSettings.keepChatOnOneAccount,
      routeClaude: latestSettings.routeClaude,
      routeCodex: latestSettings.routeCodex,
      state: latestSnapshot.error ? 'error' : 'connected',
      error: latestSnapshot.error,
      version: latestSnapshot.version,
      accounts: latestAccounts,
      routing: latestSnapshot.routing,
      refreshedAt: latestSnapshot.refreshedAt,
    };
  }
  const observability = peekObservabilityService();
  const accounts = current.accounts.map((account) => {
    const usage = observability?.getAccountProxyUsage(
      current.connectionId,
      account.authIndex,
    );
    return usage
      ? { ...account, usage, planType: usage.planType ?? account.planType }
      : account;
  });
  return {
    ...base,
    state: current.error ? 'error' : 'connected',
    error: current.error,
    version: current.version,
    accounts,
    routing: current.routing,
    refreshedAt: current.refreshedAt,
  };
}

class AccountProxyServerReadCancelled extends Error {}

async function readServer(
  connection: AccountProxyConnection,
  managementKey: AccountProxyManagementKey,
  signal?: AbortSignal,
  stillWanted?: () => boolean,
): Promise<Omit<Snapshot, 'connectionId' | 'error'>> {
  const request = {
    baseUrl: connection.url,
    managementKey,
    method: 'GET',
    signal,
  } as const;
  const assertStillWanted = (): void => {
    if (stillWanted && !stillWanted())
      throw new AccountProxyServerReadCancelled();
  };
  assertStillWanted();
  const credentials = await requestAccountProxyManagement({
    ...request,
    path: '/credentials',
  });
  assertStillWanted();
  const now = Date.now();
  let configAccounts: AccountProxyAccount[] = [];
  let routing: AccountProxyRouting | null = null;
  let routeFacts: AccountProxyRouteFacts | undefined;
  try {
    const config = await requestAccountProxyManagement({
      ...request,
      path: '/config',
    });
    configAccounts = parseAccountProxyConfigAccounts(config.body);
    routing = parseAccountProxyRouting(config.body);
    routeFacts = routeFactsReader?.(config.body);
  } catch (error) {
    if (
      !(error instanceof AccountProxyManagementError) ||
      error.code !== 'management-disabled'
    ) {
      throw error;
    }
  }
  const credentialAccounts = parseAccountProxyCredentials(
    credentials.body,
    now,
  );
  return {
    version: credentials.version,
    accounts: sortAccountProxyAccounts([
      ...credentialAccounts,
      ...configAccounts,
    ]),
    usageInventory: usageInventoryFromCredentials(
      connection.id,
      credentials.body,
      credentialAccounts,
    ),
    routing,
    ...(routeFacts ? { routeFacts } : {}),
    refreshedAt: now,
  };
}

async function refreshSnapshot(settings: Settings): Promise<void> {
  const connection = settings.connection;
  if (!settings.optedIn || !connection) return;
  if (!isLocalConnectionRunning(connection)) return;
  const startedGeneration = generation;
  const startedSignal = generationAbort.signal;
  const previous = snapshot?.connectionId === connection.id ? snapshot : null;
  const previousInventory =
    previous && usageInventoryGeneration === startedGeneration
      ? previous.usageInventory
      : [];
  if (previous && keyRejected()) return;
  const keepPrevious = (error: unknown): Snapshot => ({
    connectionId: connection.id,
    version: previous?.version ?? null,
    accounts: previous?.accounts ?? [],
    usageInventory: previousInventory,
    routing: previous?.routing ?? null,
    ...(previous?.routeFacts ? { routeFacts: previous.routeFacts } : {}),
    refreshedAt: previous?.refreshedAt ?? null,
    error: errorOf(error),
  });
  let next: Snapshot | null;
  let sentKey: AccountProxyManagementKey | null = null;
  try {
    const credentials = await loadConnectionKeys(connection);
    if (
      generation !== startedGeneration ||
      !isLocalConnectionRunning(connection)
    )
      return;
    sentKey = credentials?.managementKey ?? null;
    const savedRejection = activeKeyRejection(credentials?.keyRejection);
    if (savedRejection) {
      rejectedAt = savedRejection.at;
      next = keepPrevious(new AccountProxyManagementError(savedRejection.code));
    } else {
      if (credentials) {
        const server = await readServer(
          connection,
          credentials.managementKey,
          startedSignal,
        );
        next = {
          connectionId: connection.id,
          ...server,
          usageInventory: reuseUnchangedUsageEntries(
            previousInventory,
            server.usageInventory,
          ),
          error: null,
        };
      } else {
        next = null;
      }
    }
  } catch (error) {
    if (generation !== startedGeneration) return;
    if (keyRejectionOf(error)) {
      if (sentKey !== null) {
        await recordKeyRejection(
          connection.id,
          sentKey,
          error,
          keepPrevious(error),
        );
      }
      return;
    }
    next = keepPrevious(error);
  }
  if (generation !== startedGeneration) return;
  if (!next) {
    usageInventoryGeneration = -1;
    notifyUsageInventoryChanged();
    return;
  }
  snapshot = next;
  if (!next.error) {
    bindUsageInventoryToGeneration(next.usageInventory, startedGeneration);
    usageInventoryGeneration = startedGeneration;
    notifyUsageInventoryChanged();
  } else if (!previous?.error) {
    notifyUsageInventoryChanged();
  }
  refreshFailures = next.error ? refreshFailures + 1 : 0;
}

async function recordKeyRejection(
  connectionId: string,
  rejectedKey: AccountProxyManagementKey,
  error: unknown,
  next: Snapshot,
): Promise<void> {
  const code = keyRejectionOf(error);
  if (!code) return;
  startNewGeneration();
  rejectedAt = Date.now();
  snapshot = next;
  if (typeof rejectedKey !== 'string') return;
  await markAccountProxyKeyRejected(
    connectionId,
    { code, at: rejectedAt },
    rejectedKey,
  ).catch(() => undefined);
}

async function publish(): Promise<AccountProxyStatus> {
  const status = await buildStatus(await readSettings());
  sendToAllWindows(IPC_CHANNELS.accountProxyChanged, status);
  return status;
}

function assertSameConnection(
  current: AccountProxyConnection | null,
  other: AccountProxyConnection | null,
): void {
  if (
    current?.id !== other?.id ||
    current?.kind !== other?.kind ||
    current?.url !== other?.url
  )
    throw new Error('The connection changed. Try again.');
}

export async function readAccountProxyDesktopStatus(
  refresh: boolean,
  refreshUsage: boolean,
): Promise<AccountProxyStatus> {
  const revision = getAccountProxyPreferenceCommitRevision();
  const result = await daemonAccountProxy.status(refresh, refreshUsage);
  const current = await readSettings();
  if (
    revision !== getAccountProxyPreferenceCommitRevision() ||
    current.optedIn !== result.settings.optedIn ||
    current.routeClaude !== result.settings.routeClaude ||
    current.routeCodex !== result.settings.routeCodex ||
    current.keepChatOnOneAccount !== result.settings.keepChatOnOneAccount ||
    current.startWithApp !== result.settings.startWithApp ||
    current.localRoutingStrategy !== result.settings.localRoutingStrategy
  )
    throw new Error('The connection changed. Try again.');
  assertSameConnection(current.connection, result.settings.connection);
  return refreshStatus(result.settings, result, revision);
}

export async function getAccountProxyStatus(
  options: {
    readonly refresh?: boolean;
    readonly maxAgeMs?: number;
    readonly refreshUsage?: boolean;
  } = {},
): Promise<AccountProxyStatus> {
  return refreshStatus(await readSettings(), options);
}

async function refreshStatus(
  settings: Settings,
  options: {
    readonly refresh?: boolean;
    readonly refreshUsage?: boolean;
    readonly maxAgeMs?: number;
  },
  revision?: number,
): Promise<AccountProxyStatus> {
  if (options.refresh && settings.optedIn && settings.connection) {
    const current =
      snapshot?.connectionId === settings.connection.id ? snapshot : null;
    const maxAge = Math.max(5000, options.maxAgeMs ?? 0);
    const retryDelay = refreshFailures
      ? Math.min(300_000, 30_000 * 2 ** Math.min(refreshFailures - 1, 4))
      : maxAge;
    const checkedAt = Math.max(
      current?.refreshedAt ?? 0,
      refreshAttemptAt ?? 0,
    );
    if (refreshing) await refreshing;
    else if (
      options.maxAgeMs === undefined ||
      Date.now() - checkedAt >= retryDelay
    ) {
      refreshAttemptAt = Date.now();
      const read = refreshSnapshot(settings);
      const pending = read.finally(() => {
        if (refreshing === pending) refreshing = null;
      });
      refreshing = pending;
      await pending;
    }
  }
  if (options.refreshUsage) {
    const { getObservabilityService } = await import('../observability');
    await getObservabilityService().refreshAccountProxyUsage({
      interactive: true,
    });
  }
  return buildStatus(
    revision !== undefined &&
      revision === getAccountProxyPreferenceCommitRevision()
      ? settings
      : await readSettings(),
  );
}

function connectError(code: AccountProxyErrorCode): AccountProxyConnectResult {
  return { ok: false, error: { code, message: code } };
}

export async function connectAccountProxy(
  request: AccountProxyConnectRequest,
): Promise<AccountProxyConnectResult> {
  connectAttempt += 1;
  const attempt = connectAttempt;
  const settings = await readSettings();
  const startedOptOutRevision = getAccountProxyOptOutRevision();
  if (!settings.optedIn) return connectError('unexpected');
  const url = normalizeAccountProxyUrl(request.url);
  if (!url.ok) return connectError(url.code);
  const managementKey = request.managementKey.trim();
  const admitted = await daemonAccountProxy.connect(
    request.url,
    managementKey.length > 0,
  );
  if (!admitted.ok) return connectError(admitted.code);
  const { connection } = admitted;
  if (
    !managementKey ||
    connection.url !== url.url ||
    (settings.connection?.url === url.url) !==
      (settings.connection?.id === connection.id) ||
    attempt !== connectAttempt ||
    startedOptOutRevision !== getAccountProxyOptOutRevision()
  )
    return connectError('unexpected');
  const startedMutationEpoch = accountMutationEpoch;
  const connectStillWanted = (): boolean =>
    attempt === connectAttempt &&
    getAccountProxyOptOutRevision() === startedOptOutRevision;
  let server: Awaited<ReturnType<typeof readServer>>;
  try {
    server = await readServer(
      connection,
      managementKey,
      undefined,
      connectStillWanted,
    );
  } catch (error) {
    if (error instanceof AccountProxyServerReadCancelled)
      return connectError('unexpected');
    return { ok: false, error: errorOf(error) };
  }
  return withPersistenceLock(async () => {
    if (attempt !== connectAttempt) return connectError('unexpected');
    startNewGeneration();
    const previous = (await readSettings()).connection;
    const previousId = previous?.id;
    if (previous?.kind === 'local') {
      localStartWanted = null;
      await releaseLocalProxy('replaced-by-server');
    }
    let stored: Awaited<ReturnType<typeof loadAccountProxyCredentials>> = null;
    let storedKnown = previousId !== connection.id;
    if (previousId === connection.id) {
      try {
        stored = await loadAccountProxyCredentials(connection.id);
        storedKnown = true;
      } catch (error) {
        if (getSecureStorageFailure(error))
          return { ok: false, error: errorOf(error) };
      }
    }
    let clientKey: string | null;
    connectionEpoch += 1;
    clientKeyRotationEpoch = connectionEpoch;
    try {
      clientKey = await ensureAccountProxyClientKey(
        connection,
        managementKey,
        stored?.clientKey ?? null,
        { stillWanted: connectStillWanted },
      );
      openServerCheckedAt.delete(connection.id);
    } catch (error) {
      if (error instanceof AccountProxyClientKeyCheckCancelled) {
        connectionEpoch += 1;
        clientKeyRotationEpoch = null;
        return connectError('unexpected');
      }
      clientKey = stored?.clientKey ?? null;
      if (clientKey) {
        suspectClientKeys.add(accountProxyClientKeyFingerprint(clientKey));
      }
      openServerCheckedAt.delete(connection.id);
      clientKeyCheckFailedAt.delete(connection.id);
    }
    if (!connectStillWanted()) {
      connectionEpoch += 1;
      clientKeyRotationEpoch = null;
      return connectError('unexpected');
    }
    try {
      await saveAccountProxyCredentials(connection.id, {
        managementKey,
        clientKey,
      });
    } catch (error) {
      connectionEpoch += 1;
      clientKeyRotationEpoch = null;
      return { ok: false, error: errorOf(error) };
    }
    const isUnknownOutcomeError = (error: unknown): boolean =>
      error instanceof CanopyOutcomeUnknownError ||
      isStorageOutcomeUnknownError(error) ||
      (error instanceof CanopyClientError &&
        isUnknownKeyedWriteOutcome(error.payload));
    const discardStagedCredentials = async (): Promise<boolean> => {
      if (!storedKnown) return false;
      try {
        if (stored) {
          await restoreAccountProxyCredentials(connection.id, stored);
        } else {
          await deleteAccountProxyCredentials(connection.id);
        }
        return true;
      } catch {
        return false;
      }
    };
    const confirmWriteDidNotCommit = async (
      error: unknown,
    ): Promise<boolean> => {
      if (!committed) return true;
      if (isUnknownOutcomeError(error)) return false;
      if (previousId !== connection.id) {
        const authorityRead = await readPreferencesFileDetailed().catch(
          () => null,
        );
        if (
          !authorityRead ||
          (authorityRead.authority !== 'ok' &&
            authorityRead.authority !== 'absent')
        ) {
          return false;
        }
        return (
          authorityRead.preferences.accountProxyConnection?.id !== connection.id
        );
      }
      return true;
    };
    let committed = false;
    try {
      await updatePreferencesFile((preferences) => {
        committed = connectStillWanted();
        return committed
          ? { ...preferences, accountProxyConnection: connection }
          : null;
      });
    } catch (error) {
      try {
        const confirmedNotCommitted = await confirmWriteDidNotCommit(error);
        if (!confirmedNotCommitted || !(await discardStagedCredentials())) {
          fencedStagedConnections.add(connection.id);
        }
      } finally {
        connectionEpoch += 1;
        clientKeyRotationEpoch = null;
      }
      throw error;
    }
    if (!committed) {
      try {
        if (!(await discardStagedCredentials())) {
          fencedStagedConnections.add(connection.id);
        }
      } finally {
        connectionEpoch += 1;
        clientKeyRotationEpoch = null;
      }
      return connectError('unexpected');
    }
    fencedStagedConnections.delete(connection.id);
    connectionEpoch += 1;
    clientKeyRotationEpoch = null;
    await readSettings();
    if (previousId && previousId !== connection.id) {
      await deleteAccountProxyCredentials(previousId).catch(() => undefined);
      fencedStagedConnections.delete(previousId);
    }
    let freshServer: Awaited<ReturnType<typeof readServer>> | null = server;
    let observedEpoch = startedMutationEpoch;
    for (
      let readAttempt = 0;
      readAttempt < 2 && accountMutationEpoch !== observedEpoch;
      readAttempt += 1
    ) {
      if (!connectStillWanted()) break;
      observedEpoch = accountMutationEpoch;
      try {
        freshServer = await readServer(
          connection,
          managementKey,
          undefined,
          connectStillWanted,
        );
      } catch {
        freshServer = null;
        break;
      }
    }
    if (accountMutationEpoch !== observedEpoch || !connectStillWanted()) {
      freshServer = null;
    }
    connectionEpoch += 1;
    startNewGeneration();
    if (freshServer) {
      snapshot = { connectionId: connection.id, ...freshServer, error: null };
      bindUsageInventoryToGeneration(snapshot.usageInventory, generation);
      usageInventoryGeneration = generation;
      notifyUsageInventoryChanged();
    } else {
      snapshot = null;
    }
    return { ok: true, status: await publish() };
  });
}

export function disconnectAccountProxy(): Promise<AccountProxyStatus> {
  connectAttempt += 1;
  return disconnectCurrent();
}

function disconnectCurrent(): Promise<AccountProxyStatus> {
  return withPersistenceLock(removeCurrentConnection);
}

async function removeCurrentConnection(): Promise<AccountProxyStatus> {
  const settings = await readSettings();
  const connection = settings.connection;
  const decision = await daemonAccountProxy.disconnect(
    keyRejected(),
    connection !== null && fencedStagedConnections.has(connection.id),
  );
  assertSameConnection(connection, decision.connection);
  if (decision.cleanup === 'stop') {
    endSignIn();
    localStartWanted = null;
    await releaseLocalProxy('disconnect');
  } else if (
    decision.cleanup === 'revoke' &&
    connection &&
    !keyRejected() &&
    !fencedStagedConnections.has(connection.id)
  ) {
    const credentials = await loadAccountProxyCredentials(connection.id).catch(
      () => null,
    );
    if (credentials?.clientKey && !credentials.keyRejection) {
      await revokeAccountProxyClientKey(
        connection,
        credentials.managementKey,
        credentials.clientKey,
      ).catch(() => undefined);
    }
  }
  await updatePreferencesFile((preferences) => ({
    ...preferences,
    accountProxyConnection: null,
  }));
  accountMutationEpoch += 1;
  connectionEpoch += 1;
  snapshot = null;
  lastSettings = null;
  startNewGeneration();
  if (connection) {
    await deleteAccountProxyCredentials(connection.id).catch(() => undefined);
    fencedStagedConnections.delete(connection.id);
  }
  return publish();
}

export type { AccountProxyHarness };

const ROUTE_SNAPSHOT_MAX_AGE_MS = 60_000;
let lastRouteRefreshAt = 0;
let routeRefresh: Promise<void> | null = null;

export interface AccountProxyRouteTarget {
  readonly connection: AccountProxyConnection;
  readonly clientKey: AccountProxyClientKey | null;
  readonly keepChatOnOneAccount: boolean;
  readonly readyAccounts: number;
  readonly noUsableAccounts: string | null;
}

export async function refreshAccountProxyRouteForPreflight(
  harness: AccountProxyHarness,
): Promise<boolean> {
  const settings = await readSettings({ allowRecovery: false });
  const connection = settings.connection;
  if (!settings.optedIn || !connection) return false;
  if (!(harness === 'claude' ? settings.routeClaude : settings.routeCodex))
    return false;
  if (!isLocalConnectionRunning(connection)) return false;
  const now = Date.now();
  const stale =
    snapshot?.connectionId !== connection.id ||
    snapshot.refreshedAt === null ||
    now - snapshot.refreshedAt > ROUTE_SNAPSHOT_MAX_AGE_MS;
  if (
    stale &&
    !routeRefresh &&
    !refreshing &&
    now - lastRouteRefreshAt > ROUTE_SNAPSHOT_MAX_AGE_MS
  ) {
    lastRouteRefreshAt = now;
    refreshAttemptAt = now;
    const pending: Promise<void> = refreshSnapshot(settings).finally(() => {
      if (refreshing === pending) refreshing = null;
    });
    refreshing = pending;
  }
  await (routeRefresh ?? refreshing)?.catch(() => undefined);
  return true;
}

export async function getAccountProxyRouteTarget(
  harness: AccountProxyHarness,
  options?: { allowRepair?: boolean },
): Promise<AccountProxyRouteTarget | null> {
  const allowRepair = options?.allowRepair !== false;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const startedCommitRevision = getAccountProxyPreferenceCommitRevision();
    const settings = await readSettings({ allowRecovery: allowRepair });
    const connection = settings.connection;
    if (!settings.optedIn || !connection) return null;
    if (!(harness === 'claude' ? settings.routeClaude : settings.routeCodex))
      return null;
    if (!isLocalConnectionRunning(connection)) return null;

    const now = Date.now();
    const stale =
      snapshot?.connectionId !== connection.id ||
      snapshot.refreshedAt === null ||
      now - snapshot.refreshedAt > ROUTE_SNAPSHOT_MAX_AGE_MS;
    if (!allowRepair) {
      if (stale || snapshot?.error || keyRejected()) return null;
    } else {
      if (
        !routeRefresh &&
        stale &&
        now - lastRouteRefreshAt > ROUTE_SNAPSHOT_MAX_AGE_MS
      ) {
        lastRouteRefreshAt = now;
        routeRefresh = getAccountProxyStatus({ refresh: true })
          .then(() => publish())
          .then(
            () => undefined,
            () => undefined,
          )
          .finally(() => {
            routeRefresh = null;
          });
      }
      await (routeRefresh ?? refreshing)?.catch(() => undefined);
      if (snapshot?.connectionId !== connection.id || snapshot.error)
        return null;
    }

    const startedGeneration = generation;
    const credentials = await loadConnectionKeys(connection).catch(() => null);
    if (!credentials) return null;
    if (!allowRepair && activeKeyRejection(credentials.keyRejection))
      return null;
    if (!isLocalConnectionRunning(connection)) return null;
    let clientKey = credentials.clientKey;
    if (
      !clientKey ||
      suspectClientKeys.has(accountProxyClientKeyVersion(clientKey))
    ) {
      if (!allowRepair) {
        if (
          clientKey !== null ||
          typeof credentials.managementKey !== 'string' ||
          Date.now() - (openServerCheckedAt.get(connection.id) ?? 0) >=
            CLIENT_KEY_RECHECK_MS
        ) {
          return null;
        }
      } else {
        if (clientKey !== null && typeof clientKey !== 'string') return null;
        if (
          getAccountProxyPreferenceCommitRevision() !== startedCommitRevision
        ) {
          continue;
        }
        if (generation !== startedGeneration) return null;
        const repaired = await repairClientKey(connection, clientKey);
        if (repaired === undefined) return null;
        clientKey = repaired;
      }
    }
    if (getAccountProxyPreferenceCommitRevision() !== startedCommitRevision) {
      continue;
    }
    const current = snapshot;
    if (
      generation !== startedGeneration ||
      current?.connectionId !== connection.id ||
      current.error ||
      (!allowRepair && keyRejected())
    ) {
      return null;
    }
    const serverAffinity = current.routing?.sessionAffinity !== false;
    return {
      connection,
      clientKey,
      keepChatOnOneAccount: serverAffinity && settings.keepChatOnOneAccount,
      readyAccounts: readyAccountCount(current, harness),
      noUsableAccounts: accountProxyNoUsableAccountsMessage(
        current.accounts,
        harness,
      ),
    };
  }
  return null;
}

function readyAccountCount(
  current: Snapshot,
  harness: AccountProxyHarness,
): number {
  return countReadyAccountProxyAccounts(current.accounts, harness);
}

export function accountProxySettingsSignature(
  harness: AccountProxyHarness,
): string {
  const settings = lastSettings;
  const connection = settings?.connection;
  if (!settings?.optedIn || !connection) return '';
  const routes =
    harness === 'claude' ? settings.routeClaude : settings.routeCodex;
  const signature = `account-proxy:${connection.id}:${routes ? 'on' : 'off'}:${
    settings.keepChatOnOneAccount ? 'keep' : 'spread'
  }`;
  if (connection.kind !== 'local') return signature;
  const port = getLocalAccountProxyPort();
  return isLocalConnectionRunning(connection) && port !== null
    ? `${signature}:local-${String(port)}`
    : `${signature}:local-stopped`;
}

export function accountProxyRoutesHarnessNow(
  harness: AccountProxyHarness,
): boolean | null {
  const settings = lastSettings;
  if (!settings) return null;
  return (
    settings.optedIn &&
    settings.connection !== null &&
    (harness === 'claude' ? settings.routeClaude : settings.routeCodex)
  );
}

const suspectClientKeys = new Set<string>();
const CLIENT_KEY_RECHECK_MS = 60_000;
const clientKeyCheckFailedAt = new Map<string, number>();
const openServerCheckedAt = new Map<string, number>();
const clientKeyRepairs = new Map<string, Promise<string | null | undefined>>();

export function reportAccountProxyClientKeyRejected(fingerprint: string): void {
  suspectClientKeys.add(fingerprint);
}

function repairClientKey(
  connection: AccountProxyConnection,
  stored: string | null,
): Promise<string | null | undefined> {
  const pending = clientKeyRepairs.get(connection.id);
  if (pending) return pending;
  const now = Date.now();
  if (
    now - (clientKeyCheckFailedAt.get(connection.id) ?? 0) <
    CLIENT_KEY_RECHECK_MS
  )
    return Promise.resolve(undefined);
  if (
    stored === null &&
    now - (openServerCheckedAt.get(connection.id) ?? 0) < CLIENT_KEY_RECHECK_MS
  )
    return Promise.resolve(null);
  const startedGeneration = generation;
  const startedCommitRevision = getAccountProxyPreferenceCommitRevision();
  const run = withPersistenceLock(async () => {
    if (
      generation !== startedGeneration ||
      getAccountProxyPreferenceCommitRevision() !== startedCommitRevision ||
      fencedStagedConnections.has(connection.id)
    ) {
      return undefined;
    }
    const current = await loadAccountProxyCredentials(connection.id).catch(
      () => null,
    );
    if (
      generation !== startedGeneration ||
      getAccountProxyPreferenceCommitRevision() !== startedCommitRevision ||
      !current ||
      activeKeyRejection(current.keyRejection)
    ) {
      return undefined;
    }
    const stored = current.clientKey;
    const storedFingerprint = stored
      ? accountProxyClientKeyFingerprint(stored)
      : null;
    if (
      stored &&
      storedFingerprint &&
      !suspectClientKeys.has(storedFingerprint)
    )
      return stored;
    const repairStillWanted = (): boolean =>
      generation === startedGeneration &&
      getAccountProxyPreferenceCommitRevision() === startedCommitRevision;
    let key: string | null;
    try {
      key = await ensureAccountProxyClientKey(
        connection,
        current.managementKey,
        stored,
        { stillWanted: repairStillWanted },
      );
    } catch (error) {
      if (error instanceof AccountProxyClientKeyCheckCancelled) {
        return undefined;
      }
      clientKeyCheckFailedAt.set(connection.id, Date.now());
      if (keyRejectionOf(error) && generation === startedGeneration) {
        await recordKeyRejection(connection.id, current.managementKey, error, {
          connectionId: connection.id,
          version: snapshot?.version ?? null,
          accounts: snapshot?.accounts ?? [],
          usageInventory: snapshot?.usageInventory ?? [],
          routing: snapshot?.routing ?? null,
          refreshedAt: snapshot?.refreshedAt ?? null,
          error: errorOf(error),
        });
        void publish();
      }
      return undefined;
    }
    if (!repairStillWanted()) return undefined;
    if (key !== stored) {
      connectionEpoch += 1;
      clientKeyRotationEpoch = connectionEpoch;
      try {
        await saveAccountProxyCredentials(connection.id, {
          managementKey: current.managementKey,
          clientKey: key,
        });
      } catch {
        return undefined;
      } finally {
        connectionEpoch += 1;
        clientKeyRotationEpoch = null;
      }
    }
    if (storedFingerprint) suspectClientKeys.delete(storedFingerprint);
    clientKeyCheckFailedAt.delete(connection.id);
    if (key === null) openServerCheckedAt.set(connection.id, Date.now());
    return key;
  }).finally(() => {
    clientKeyRepairs.delete(connection.id);
  });
  clientKeyRepairs.set(connection.id, run);
  return run;
}

export function getAccountProxyAccountLabels(): ReadonlyMap<string, string> {
  const current = snapshot;
  if (!current) return new Map();
  return new Map(
    current.accounts.map((account) => [
      accountProxyAccountKey(current.connectionId, account.authIndex),
      account.label,
    ]),
  );
}

export function findAccountProxyAccount(
  authIndex: string,
  connectionId?: string,
): AccountProxyAccount | null {
  if (connectionId !== undefined && snapshot?.connectionId !== connectionId) {
    return null;
  }
  return (
    snapshot?.accounts.find((account) => account.authIndex === authIndex) ??
    null
  );
}

let routeFactsReader: ((config: unknown) => AccountProxyRouteFacts) | null =
  null;

export function setAccountProxyRouteFactsReader(
  read: (config: unknown) => AccountProxyRouteFacts,
): void {
  routeFactsReader = read;
}

export interface AccountProxyPinSnapshot {
  readonly connectionId: string;
  readonly accounts: readonly AccountProxyAccount[];
  readonly routeFacts: AccountProxyRouteFacts | null;
  readonly refreshedAt: number | null;
  readonly failed: boolean;
}

export function getAccountProxyPinSnapshot(): AccountProxyPinSnapshot | null {
  const current = snapshot;
  if (!current) return null;
  return {
    connectionId: current.connectionId,
    accounts: current.accounts,
    routeFacts: current.routeFacts ?? null,
    refreshedAt: current.refreshedAt,
    failed: current.error !== null,
  };
}

export async function accountProxyConnectionRouting(
  harness: AccountProxyHarness,
): Promise<AccountProxyConnection | null> {
  const settings = await readSettings();
  if (!settings.optedIn || !settings.connection) return null;
  return (harness === 'claude' ? settings.routeClaude : settings.routeCodex)
    ? settings.connection
    : null;
}

export async function readAccountProxyCredentialModels(
  connectionId: string,
  fileName: string,
): Promise<unknown> {
  const startedGeneration = generation;
  const target = await routingTarget();
  if (
    generation !== startedGeneration ||
    target.connection.id !== connectionId
  ) {
    throw new Error('The connection changed. Try again.');
  }
  const response = await requestAccountProxyManagement({
    baseUrl: target.connection.url,
    managementKey: target.managementKey,
    method: 'GET',
    path: `/credentials/models?name=${encodeURIComponent(fileName)}`,
    signal: generationAbort.signal,
  });
  return response.body;
}

export async function setAccountProxyCredentialPrefix(
  connectionId: string,
  authIndex: string,
  prefix: string,
): Promise<void> {
  await applyAccountAction(authIndex, async (target) => {
    if (target.connection.id !== connectionId) {
      throw new Error('The connection changed. Try again.');
    }
    await requestAccountProxyManagement({
      baseUrl: target.connection.url,
      managementKey: target.managementKey,
      method: 'PATCH',
      path: '/credentials/fields',
      body: { name: target.fileName, prefix },
    });
  });
}

interface ManagementTarget {
  readonly connection: AccountProxyConnection;
  readonly managementKey: AccountProxyManagementKey;
}

async function managementConnection(): Promise<AccountProxyConnection> {
  const settings = await readSettings();
  if (!settings.optedIn || !settings.connection) {
    throw new Error('Connect to an account proxy first.');
  }
  if (!isLocalConnectionRunning(settings.connection)) {
    throw new Error('Start the proxy on this device first.');
  }
  if (keyRejected()) {
    throw new Error('Enter the current management key first.');
  }
  return settings.connection;
}

async function managementKeyOf(
  connection: AccountProxyConnection,
): Promise<AccountProxyManagementKey> {
  const credentials = await loadConnectionKeys(connection);
  if (!credentials) {
    throw new Error(
      connection.kind === 'local'
        ? 'Start the proxy on this device first.'
        : 'Add the management key first.',
    );
  }
  return credentials.managementKey;
}

async function signInAccount(
  authIndex: string,
): Promise<ManagementTarget & { readonly fileName: string }> {
  const connection = await managementConnection();
  const account = snapshot?.accounts.find(
    (candidate) => candidate.authIndex === authIndex,
  );
  if (
    snapshot?.connectionId !== connection.id ||
    !account ||
    account.source !== 'sign-in' ||
    !account.fileName
  ) {
    throw new Error('That account can only be changed on the server.');
  }
  return {
    connection,
    managementKey: await managementKeyOf(connection),
    fileName: account.fileName,
  };
}

async function routingTarget(): Promise<ManagementTarget> {
  const connection = await managementConnection();
  return { connection, managementKey: await managementKeyOf(connection) };
}

async function applyManagementAction<Target extends ManagementTarget>(
  loadTarget: () => Promise<Target>,
  action: (target: Target) => Promise<void>,
): Promise<AccountProxyStatus> {
  const startedGeneration = generation;
  const target = await loadTarget();
  if (generation !== startedGeneration) {
    throw new Error('The connection changed. Try again.');
  }
  if (!isLocalConnectionRunning(target.connection)) {
    throw new Error('Start the proxy on this device first.');
  }
  try {
    await action(target);
  } catch (error) {
    if (
      error instanceof AccountProxyManagementError &&
      KEY_REJECTED_CODES.has(error.code) &&
      snapshot
    ) {
      if (generation !== startedGeneration) throw error;
      await recordKeyRejection(
        target.connection.id,
        target.managementKey,
        error,
        {
          ...snapshot,
          error: errorOf(error),
        },
      );
      return publish();
    }
    throw error;
  }
  if (
    lastSettings?.connection?.id !== target.connection.id ||
    lastSettings?.connection?.url !== target.connection.url
  ) {
    return publish();
  }
  await refreshing?.catch(() => undefined);
  await getAccountProxyStatus({ refresh: true });
  notifyUsageInventoryChanged();
  return publish();
}

function applyAccountAction(
  authIndex: string,
  action: (target: Awaited<ReturnType<typeof signInAccount>>) => Promise<void>,
): Promise<AccountProxyStatus> {
  return applyManagementAction(() => signInAccount(authIndex), action);
}

function accountFacts(
  authIndex: string,
): Parameters<typeof daemonAccountProxy.removeAccount>[0] {
  const account = snapshot?.accounts.find(
    (item) => item.authIndex === authIndex,
  );
  return {
    authIndex,
    source: account?.source ?? null,
    hasFile: Boolean(account?.fileName),
  };
}

function checkManagementTarget(
  decision:
    | { ok: false; reason: 'disconnected' | 'server-only' }
    | { ok: true; connection: AccountProxyConnection },
  current: AccountProxyConnection,
): void {
  if (!decision.ok)
    throw new Error(
      decision.reason === 'server-only'
        ? 'That account can only be changed on the server.'
        : 'Connect to an account proxy first.',
    );
  assertSameConnection(current, decision.connection);
}

export function setAccountProxyAccountDisabled(
  authIndex: string,
  disabled: boolean,
): Promise<AccountProxyStatus> {
  return applyManagementAction(
    async () => {
      const command = await daemonAccountProxy.setAccountDisabled(
        accountFacts(authIndex),
        disabled,
      );
      const target = await signInAccount(authIndex);
      checkManagementTarget(command, target.connection);
      if (
        !command.ok ||
        command.authIndex !== authIndex ||
        command.disabled !== disabled
      )
        throw new Error('The connection changed. Try again.');
      return { ...target, command };
    },
    async (target) => {
      await requestAccountProxyManagement({
        baseUrl: target.connection.url,
        managementKey: target.managementKey,
        method: target.command.method,
        path: target.command.path,
        body: {
          name: target.fileName,
          auth_index: target.command.authIndex,
          disabled: target.command.disabled,
        },
      });
    },
  );
}

export function removeAccountProxyAccount(
  authIndex: string,
  assertCanRemove?: () => void,
): Promise<AccountProxyStatus> {
  return applyManagementAction(
    async () => {
      const command = await daemonAccountProxy.removeAccount(
        accountFacts(authIndex),
      );
      const target = await signInAccount(authIndex);
      checkManagementTarget(command, target.connection);
      if (!command.ok || command.authIndex !== authIndex)
        throw new Error('The connection changed. Try again.');
      return { ...target, command };
    },
    async (target) => {
      assertCanRemove?.();
      await requestAccountProxyManagement({
        baseUrl: target.connection.url,
        managementKey: target.managementKey,
        method: target.command.method,
        path: `${target.command.path}?name=${encodeURIComponent(target.fileName)}`,
      });
      accountMutationEpoch += 1;
      if (
        lastSettings?.connection?.id !== target.connection.id ||
        lastSettings?.connection?.url !== target.connection.url
      ) {
        return;
      }
      const current =
        snapshot?.connectionId === target.connection.id ? snapshot : null;
      const remainingAccounts = current
        ? current.accounts.filter((account) => account.authIndex !== authIndex)
        : null;
      const remainingInventory = current
        ? current.usageInventory.filter(
            (entry) => entry.authIndex !== authIndex,
          )
        : null;
      if (current && remainingAccounts && remainingInventory) {
        snapshot = {
          ...current,
          accounts: remainingAccounts,
          usageInventory: remainingInventory,
        };
        startNewGeneration({ notify: false });
        bindUsageInventoryToGeneration(snapshot.usageInventory, generation);
        usageInventoryGeneration = generation;
        notifyUsageInventoryChanged();
      } else {
        startNewGeneration();
      }
    },
  );
}

export function setAccountProxyRoutingStrategy(
  strategy: AccountProxyRoutingStrategy,
): Promise<AccountProxyStatus> {
  return applyManagementAction(
    async () => {
      const command = await daemonAccountProxy.setRoutingStrategy(strategy);
      const target = await routingTarget();
      checkManagementTarget(command, target.connection);
      if (!command.ok || command.strategy !== strategy)
        throw new Error('The connection changed. Try again.');
      return { ...target, command };
    },
    async (target) => {
      await requestAccountProxyManagement({
        baseUrl: target.connection.url,
        managementKey: target.managementKey,
        method: target.command.method,
        path: target.command.path,
        body: target.command.strategy,
      });
      if (!target.command.persistLocally) return;
      await updatePreferencesFile((preferences) =>
        preferences.accountProxyConnection?.id === target.connection.id
          ? { ...preferences, accountProxyLocalRoutingStrategy: strategy }
          : preferences,
      );
    },
  );
}

let localReconcile: Promise<unknown> = Promise.resolve();

export async function publishAccountProxyStatus(): Promise<void> {
  const run = localReconcile.then(reconcileLocalProxy, reconcileLocalProxy);
  localReconcile = run.catch(() => undefined);
  const started = await run;
  await publish();
  await started?.start;
}

interface LocalAutoStart {
  readonly start: Promise<void>;
}

async function reconcileLocalProxy(): Promise<LocalAutoStart | null> {
  const settings = await readSettings();
  const local =
    settings.connection?.kind === 'local' ? settings.connection : null;
  if (!local || isTurnedOff(settings)) {
    localStartWanted = null;
    endSignIn();
    if (getLocalAccountProxyPort() !== null || isLocalAccountProxyStarting()) {
      await releaseLocalProxy(!local ? 'not-the-connection' : 'turned-off');
    } else {
      localLifecycle += 1;
    }
    return null;
  }
  if (
    localStartWanted === 'user' ||
    (localStartWanted === 'with-app' && settings.startWithApp)
  ) {
    return startWantedLocalProxy(local, settings.startWithApp);
  }
  return null;
}

async function startWantedLocalProxy(
  connection: AccountProxyConnection,
  startWithApp: boolean,
): Promise<LocalAutoStart | null> {
  if (localAutoStart) {
    return localAutoStart.lifecycle === localLifecycle
      ? { start: localAutoStart.start }
      : null;
  }
  if (isLocalAccountProxyStarting()) return null;
  const lifecycle = localLifecycle;
  const { phase } = await getLocalAccountProxyRuntime(startWithApp);
  if (phase !== 'stopped' && phase !== 'not-installed') return null;
  if (
    lifecycle !== localLifecycle ||
    localStartWanted === null ||
    localAutoStart ||
    isLocalAccountProxyStarting()
  ) {
    return null;
  }
  const start = startLocalConnection(connection, lifecycle)
    .catch(() => undefined)
    .finally(() => {
      if (localAutoStart?.start !== start) return;
      localAutoStart = null;
      if (lifecycle !== localLifecycle) {
        void publishAccountProxyStatus().catch(() => undefined);
      }
    });
  localAutoStart = { start, lifecycle };
  return { start };
}

export function isAccountProxyConnectionServing(
  connection: AccountProxyConnection,
): boolean {
  return isLocalConnectionRunning(connection);
}

function isLocalConnectionRunning(connection: AccountProxyConnection): boolean {
  if (connection.kind !== 'local') return true;
  const port = getLocalAccountProxyPort();
  return port !== null && port === portOf(connection);
}

function localUrl(port: number): string {
  return `http://127.0.0.1:${String(port)}`;
}

function portOf(connection: AccountProxyConnection): number | null {
  try {
    const port = Number(new URL(connection.url).port);
    return Number.isInteger(port) && port > 0 ? port : null;
  } catch {
    return null;
  }
}

async function startLocalConnection(
  connection: AccountProxyConnection,
  lifecycle: number = localLifecycle,
): Promise<void> {
  watchLocalRuntime();
  const { localRoutingStrategy } = await readSettings();
  if (lifecycle !== localLifecycle) {
    throw new LocalAccountProxyError(
      'local-failed',
      'The account proxy was stopped while it started.',
    );
  }
  const launchBefore = getLocalAccountProxyLaunch()?.keys.epoch ?? null;
  const port = await startLocalAccountProxy({
    preferredPort: portOf(connection),
    routingStrategy: localRoutingStrategy,
  });
  const launchAfter = getLocalAccountProxyLaunch()?.keys.epoch ?? null;
  if (
    launchAfter !== null &&
    launchAfter !== launchBefore &&
    snapshot?.connectionId === connection.id &&
    snapshot.error &&
    KEY_REJECTED_CODES.has(snapshot.error.code)
  ) {
    snapshot = { ...snapshot, error: null };
  }
  const now = await readSettings();
  if (isTurnedOff(now) || now.connection?.id !== connection.id) {
    if (lifecycle === localLifecycle)
      await releaseLocalProxy('turned-off-while-starting');
    throw new LocalAccountProxyError(
      'local-failed',
      'The account proxy was turned off while it started.',
    );
  }
  if (port !== portOf(connection)) {
    await withPersistenceLock(async () => {
      if (lifecycle !== localLifecycle || getLocalAccountProxyPort() !== port)
        return;
      await updatePreferencesFile((preferences) =>
        preferences.accountProxyConnection?.id === connection.id
          ? {
              ...preferences,
              accountProxyConnection: { ...connection, url: localUrl(port) },
            }
          : preferences,
      );
      startNewGeneration();
    });
  }
  await getAccountProxyStatus({ refresh: true });
}

export async function setUpLocalAccountProxy(): Promise<AccountProxyConnectResult> {
  connectAttempt += 1;
  const attempt = connectAttempt;
  const lifecycle = localLifecycle;
  const revision = getAccountProxyOptOutRevision();
  const settings = await readSettings();
  const setup = await daemonAccountProxy.setUpLocal(
    (await getLocalAccountProxyRuntime(true)).phase !== 'unsupported',
  );
  if (!setup.ok) return connectError(setup.code);
  if (
    !settings.optedIn ||
    revision !== getAccountProxyOptOutRevision() ||
    attempt !== connectAttempt
  )
    return connectError('unexpected');
  assertSameConnection(settings.connection, setup.current);
  let connection = setup.current;
  if (setup.createId !== null) {
    let port: number;
    try {
      port = await pickLocalAccountProxyPort();
    } catch (error) {
      return { ok: false, error: errorOf(error) };
    }
    if (attempt !== connectAttempt) return connectError('unexpected');
    const created: AccountProxyConnection = {
      id: setup.createId,
      kind: 'local',
      url: localUrl(port),
    };
    const replacing = setup.replace;
    const saved = await withPersistenceLock(async () => {
      if (attempt !== connectAttempt) {
        const superseded: AccountProxyError = {
          code: 'unexpected',
          message: 'unexpected',
        };
        return superseded;
      }
      if (replacing) await removeCurrentConnection();
      if (
        attempt !== connectAttempt ||
        revision !== getAccountProxyOptOutRevision()
      )
        return { code: 'unexpected', message: 'unexpected' } as const;
      await updatePreferencesFile((preferences) => ({
        ...preferences,
        accountProxyConnection: created,
      }));
      startNewGeneration();
      snapshot = null;
      return null;
    });
    if (saved) return { ok: false, error: saved };
    connection = created;
  }
  if (attempt !== connectAttempt) return connectError('unexpected');
  if (!connection) return connectError('unexpected');
  if (lifecycle === localLifecycle) localStartWanted = 'user';
  try {
    await startLocalConnection(connection, lifecycle);
  } catch (error) {
    await publish();
    return { ok: false, error: errorOf(error) };
  }
  return { ok: true, status: await publish() };
}

export async function controlLocalAccountProxy(
  request: AccountProxyLocalControlRequest,
): Promise<AccountProxyStatus> {
  let lifecycle = localLifecycle;
  const attempt = ++localControlAttempt;
  const decision = await daemonAccountProxy.controlLocal(request.action);
  const settings = await readSettings();
  const connection = decision.connection;
  if (!settings.optedIn || connection?.kind !== 'local') {
    throw new Error('The proxy on this device is not set up.');
  }
  assertSameConnection(settings.connection, connection);
  if (lifecycle !== localLifecycle || attempt !== localControlAttempt)
    return publish();
  if (!decision.start) localStartWanted = null;
  else localStartWanted = 'user';
  if (decision.stop) {
    endSignIn();
    lifecycle = await releaseLocalProxy(decision.stop);
  }
  if (decision.start) {
    await startLocalConnection(connection, lifecycle).catch(() => undefined);
  }
  return publish();
}

let localListener: (() => void) | null = null;
let watchedLocalPort: number | null = null;

function watchLocalRuntime(): void {
  if (localListener) return;
  watchedLocalPort = getLocalAccountProxyPort();
  localListener = onLocalAccountProxyChanged(() => {
    const port = getLocalAccountProxyPort();
    if (
      port === null ||
      (watchedLocalPort !== null && port !== watchedLocalPort)
    ) {
      cancelServedRequests();
    }
    watchedLocalPort = port;
    void publish().catch(() => undefined);
  });
}

export async function initializeLocalAccountProxy(): Promise<void> {
  watchLocalRuntime();
  const lifecycle = localLifecycle;
  await clearLocalAccountProxyLeftovers().catch(() => undefined);
  const settings = await readSettings();
  const connection = settings.connection;
  if (connection?.kind === 'local') {
    await deleteAccountProxyCredentials(connection.id).catch(() => undefined);
  }
  if (
    lifecycle === localLifecycle &&
    settings.optedIn &&
    connection?.kind === 'local' &&
    settings.startWithApp
  ) {
    localStartWanted = 'with-app';
    await startLocalConnection(connection, lifecycle).catch(() => undefined);
  }
}

const SIGN_IN_POLL_MS = 2_000;
const SIGN_IN_TIMEOUT_MS = ACCOUNT_PROXY_SIGN_IN_TIMEOUT_MS;

interface PendingSignIn {
  readonly connectionId: string;
  readonly provider: AccountProxySignInProvider;
  readonly authIndex?: string;
  readonly state: string;
  readonly url: string;
  readonly startedAt: number;
  phase: AccountProxySignIn['phase'];
  message: string | null;
  readonly remote: AccountProxyRemoteSignInTarget | null;
  remoteReleased: boolean;
  callbackSent: boolean;
  unwatchRemote: (() => void) | null;
}

function releaseRemoteSignIn(
  pending: PendingSignIn,
  options: { readonly notify: boolean } = { notify: true },
): void {
  pending.unwatchRemote?.();
  pending.unwatchRemote = null;
  if (!pending.remote || pending.remoteReleased) return;
  pending.remoteReleased = true;
  if (options.notify) pending.remote.end(pending.state);
}

function failSignIn(pending: PendingSignIn, message: string): void {
  pending.phase = 'failed';
  pending.message = message;
  if (signIn === pending && signInTimer) {
    clearTimeout(signInTimer);
    signInTimer = null;
  }
  releaseRemoteSignIn(pending);
}

let signIn: PendingSignIn | null = null;
let signInTimer: ReturnType<typeof setTimeout> | null = null;
let signInStarting: object | null = null;

function currentSignIn(settings: Settings): AccountProxySignIn | null {
  if (!signIn || settings.connection?.id !== signIn.connectionId) return null;
  return {
    provider: signIn.provider,
    authIndex: signIn.authIndex,
    phase: signIn.phase,
    message: signIn.message,
  };
}

function clearPendingSignIn(): void {
  if (signInTimer) clearTimeout(signInTimer);
  signInTimer = null;
  if (signIn) releaseRemoteSignIn(signIn);
  signIn = null;
}

function endSignIn(): void {
  clearPendingSignIn();
  signInStarting = null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

async function runningLocalTarget(): Promise<{
  readonly connection: AccountProxyConnection;
  readonly managementKey: AccountProxyManagementKey;
  readonly signal: AbortSignal;
}> {
  const signal = accountProxyServingSignal();
  const settings = await readSettings();
  const connection = settings.connection;
  if (!settings.optedIn || connection?.kind !== 'local') {
    throw new Error(
      'Accounts can be added here only to the proxy on this device.',
    );
  }
  if (getLocalAccountProxyPort() === null) {
    throw new Error('Start the proxy on this device first.');
  }
  const credentials = await loadConnectionKeys(connection);
  if (!credentials) throw new Error('Start the proxy on this device first.');
  if (keyRejected()) {
    throw new AccountProxyManagementError(
      'unauthorized',
      'The proxy on this device refused its key. Restart it.',
    );
  }
  if (signal.aborted || !isLocalConnectionRunning(connection)) {
    throw new Error('Start the proxy on this device first.');
  }
  return { connection, managementKey: credentials.managementKey, signal };
}

function signInUrl(
  provider: AccountProxySignInProvider,
  body: unknown,
): { readonly url: string; readonly state: string } {
  if (
    !isRecord(body) ||
    typeof body.url !== 'string' ||
    typeof body.state !== 'string' ||
    !ACCOUNT_PROXY_SIGN_IN_STATE_PATTERN.test(body.state)
  ) {
    throw new Error('The proxy did not return a sign-in page.');
  }
  const url = accountProxySignInPage(provider, body.url);
  if (url === null) {
    throw new Error(
      URL.canParse(body.url)
        ? 'The proxy returned an unexpected sign-in page.'
        : 'The proxy did not return a sign-in page.',
    );
  }
  return { url, state: body.state };
}

async function recordSignInKeyRejection(
  connectionId: string,
  key: AccountProxyManagementKey,
  error: unknown,
): Promise<void> {
  if (!keyRejectionOf(error)) return;
  const previous = snapshot?.connectionId === connectionId ? snapshot : null;
  await recordKeyRejection(connectionId, key, error, {
    connectionId,
    version: previous?.version ?? null,
    accounts: previous?.accounts ?? [],
    usageInventory: previous?.usageInventory ?? [],
    routing: previous?.routing ?? null,
    refreshedAt: previous?.refreshedAt ?? null,
    error: errorOf(error),
  }).catch(() => undefined);
}

function scheduleSignInPoll(pending: PendingSignIn): void {
  signInTimer = setTimeout(() => {
    signInTimer = null;
    void pollSignIn(pending);
  }, SIGN_IN_POLL_MS);
}

async function pollSignIn(pending: PendingSignIn): Promise<void> {
  if (signIn !== pending || pending.phase !== 'waiting') return;
  if (Date.now() - pending.startedAt > SIGN_IN_TIMEOUT_MS) {
    failSignIn(pending, 'Login timed out. Try again.');
    await publish();
    return;
  }
  let outcome:
    | { readonly kind: 'wait' }
    | { readonly kind: 'ok' }
    | { readonly kind: 'failed'; readonly message: string } = { kind: 'wait' };
  let sent: {
    readonly connectionId: string;
    readonly key: AccountProxyManagementKey;
  } | null = null;
  try {
    const { connection, managementKey, signal } = await runningLocalTarget();
    sent = { connectionId: connection.id, key: managementKey };
    if (connection.id !== pending.connectionId) return;
    const reply = await requestAccountProxyManagement({
      baseUrl: connection.url,
      managementKey,
      signal,
      method: 'GET',
      path: `/oauth/status?state=${encodeURIComponent(pending.state)}`,
    });
    const body = reply.body;
    if (isRecord(body) && body.status === 'ok') outcome = { kind: 'ok' };
    else if (isRecord(body) && body.status === 'error') {
      outcome = {
        kind: 'failed',
        message:
          typeof body.error === 'string' && body.error.trim()
            ? body.error.trim()
            : 'Login failed.',
      };
    }
  } catch (error) {
    if (keyRejectionOf(error)) {
      outcome = {
        kind: 'failed',
        message: 'The proxy on this device refused its key. Restart it.',
      };
      if (sent) {
        await recordSignInKeyRejection(sent.connectionId, sent.key, error);
      }
    }
  }
  if (signIn !== pending || pending.phase !== 'waiting') return;
  if (outcome.kind === 'wait') {
    scheduleSignInPoll(pending);
    return;
  }
  if (outcome.kind === 'ok') {
    clearPendingSignIn();
    await refreshing?.catch(() => undefined);
    await getAccountProxyStatus({ refresh: true }).catch(() => undefined);
  } else {
    failSignIn(pending, outcome.message);
  }
  await publish();
}

export async function signInLocalAccountProxyAccount(
  request: AccountProxySignInRequest,
  remote: AccountProxyRemoteSignInTarget | null = null,
): Promise<AccountProxyStatus> {
  if (request.action === 'reopen') {
    const pending = signIn;
    if (pending?.phase === 'waiting') await openSignInPage(pending);
    return publish();
  }
  if (request.action === 'cancel') {
    const pending = signIn;
    endSignIn();
    if (pending) {
      await runningLocalTarget()
        .then(({ connection, managementKey, signal }) =>
          requestAccountProxyManagement({
            baseUrl: connection.url,
            managementKey,
            signal,
            method: 'DELETE',
            path: `/oauth/session?state=${encodeURIComponent(pending.state)}`,
          }),
        )
        .catch(() => undefined);
    }
    return publish();
  }
  if (signInStarting) throw new Error('A sign-in is already starting.');
  const attempt = {};
  signInStarting = attempt;
  let page: { readonly url: string; readonly state: string };
  let connection: AccountProxyConnection;
  let target: Awaited<ReturnType<typeof runningLocalTarget>>;
  try {
    target = await runningLocalTarget();
    connection = target.connection;
    if (signIn && signInStarting === attempt) {
      const replaced = signIn;
      endSignIn();
      signInStarting = attempt;
      await requestAccountProxyManagement({
        baseUrl: connection.url,
        managementKey: target.managementKey,
        signal: target.signal,
        method: 'DELETE',
        path: `/oauth/session?state=${encodeURIComponent(replaced.state)}`,
      }).catch(() => undefined);
    }
    const reply = await requestAccountProxyManagement({
      baseUrl: connection.url,
      managementKey: target.managementKey,
      signal: target.signal,
      method: 'GET',
      path: `/oauth/auth-url?provider=${request.provider}${
        remote ? '' : '&is_webui=true'
      }${
        request.authIndex
          ? `&auth_index=${encodeURIComponent(request.authIndex)}`
          : ''
      }`,
    }).catch(async (error: unknown) => {
      await recordSignInKeyRejection(
        connection.id,
        target.managementKey,
        error,
      );
      throw error;
    });
    page = signInUrl(request.provider, reply.body);
    if (signInStarting !== attempt) {
      await requestAccountProxyManagement({
        baseUrl: connection.url,
        managementKey: target.managementKey,
        signal: target.signal,
        method: 'DELETE',
        path: `/oauth/session?state=${encodeURIComponent(page.state)}`,
      }).catch(() => undefined);
      throw new Error('The sign-in was cancelled.');
    }
  } finally {
    if (signInStarting === attempt) signInStarting = null;
  }
  const pending: PendingSignIn = {
    connectionId: connection.id,
    provider: request.provider,
    authIndex: request.authIndex,
    state: page.state,
    url: page.url,
    startedAt: Date.now(),
    phase: 'waiting',
    message: null,
    remote,
    remoteReleased: false,
    callbackSent: false,
    unwatchRemote: null,
  };
  signIn = pending;
  scheduleSignInPoll(pending);
  try {
    await openSignInPage(pending);
  } catch (error) {
    if (!pending.remote) throw error;
    if (signIn === pending) clearPendingSignIn();
    await requestAccountProxyManagement({
      baseUrl: connection.url,
      managementKey: target.managementKey,
      signal: target.signal,
      method: 'DELETE',
      path: `/oauth/session?state=${encodeURIComponent(pending.state)}`,
    }).catch(() => undefined);
    await publish();
    throw error;
  }
  return publish();
}

async function openSignInPage(pending: PendingSignIn): Promise<void> {
  const remote = pending.remote;
  if (!remote) {
    await openExternalGuarded(pending.url);
    return;
  }
  if (pending.callbackSent) return;
  pending.remoteReleased = false;
  await remote.open({
    provider: pending.provider,
    url: pending.url,
    state: pending.state,
  });
  if (signIn !== pending || pending.phase !== 'waiting') {
    pending.unwatchRemote?.();
    pending.unwatchRemote = null;
    pending.remoteReleased = true;
    remote.end(pending.state);
    return;
  }
  pending.unwatchRemote ??= remote.onClosed(() => {
    pending.unwatchRemote = null;
    if (signIn !== pending || pending.phase !== 'waiting') return;
    pending.remoteReleased = true;
    failSignIn(
      pending,
      'The computers disconnected before the login finished. Try again.',
    );
    void publish().catch(() => undefined);
  });
}

export async function completeRemoteAccountProxySignIn(
  controllerDeviceId: string,
  callback: AccountProxySignInCallback,
): Promise<void> {
  const pending = signIn;
  if (
    !pending ||
    pending.phase !== 'waiting' ||
    pending.remote?.controllerDeviceId !== controllerDeviceId ||
    pending.callbackSent ||
    !sameAccountProxySignInState(pending.state, callback.state)
  ) {
    throw new Error('This sign-in is no longer waiting. Start it again.');
  }
  if (callback.code === null && callback.error === null) {
    throw new Error('The browser did not finish the sign-in.');
  }
  pending.callbackSent = true;
  releaseRemoteSignIn(pending, { notify: false });
  let sent: {
    readonly connectionId: string;
    readonly key: AccountProxyManagementKey;
  } | null = null;
  try {
    const { connection, managementKey, signal } = await runningLocalTarget();
    if (connection.id !== pending.connectionId || signIn !== pending) {
      throw new Error('The sign-in was cancelled.');
    }
    sent = { connectionId: connection.id, key: managementKey };
    await requestAccountProxyManagement({
      baseUrl: connection.url,
      managementKey,
      signal,
      method: 'POST',
      path: '/oauth/callback',
      body: {
        state: pending.state,
        ...(callback.code !== null ? { code: callback.code } : {}),
        ...(callback.error !== null ? { error: callback.error } : {}),
      },
    });
  } catch (error) {
    if (sent)
      await recordSignInKeyRejection(sent.connectionId, sent.key, error);
    if (signIn === pending && pending.phase === 'waiting') {
      failSignIn(pending, 'The proxy did not accept the login. Try again.');
      await publish();
    }
    throw new Error('The proxy did not accept the sign-in.');
  }
}
