import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open, readlink, stat as statPath } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { isDeepStrictEqual } from 'node:util';
import type {
  AgentHostRequestOf,
  AgentHostResultOf,
  AgentHostSelfCustodyHandlers,
  WorkOwnershipReader,
} from '@canopy/core-runtime/node/agent/host-requests';
import {
  CLAUDE_WORKER_ROUTED_MODEL_ENV,
  isClaudeWorkerAccountEnvKey,
} from '@canopy/core-runtime/node/agent/claude-worker-launch/env';
import { HelperConnectorReadRouteError } from '@canopy/core-runtime/node/agent/helpers';
import type {
  ClaudeWorkerRunGuard,
  ClaudeWorkerSignInWork,
} from '@canopy/core-runtime/node/agent/claude-worker-runner';
import { hasUserSuppliedClaudeCredentialInEnv } from '@canopy/core-runtime/node/agent/provider-auth';
import { cloudAccountExecutionUnknownReason } from '@canopy/core-runtime/node/cloud-account/availability';
import {
  hasCloudAccountIdentityChanged,
  isGuestCloudAccount,
  type CloudAccountRecord,
} from '@canopy/core-runtime/node/cloud-account/record';
import { isRecord } from '@canopy/core-runtime/node/type-guards';
import {
  UserEnvironmentNotReadyError,
  type UserEnvironmentInjectorPort,
} from '@canopy/core-runtime/node/vault';
import type {
  CoreProviderAuthStatus,
  WorkerAgentTurnCredentialBinding,
} from '@canopy/protocol/canopy-core';
import type { WorkOwner } from '@canopy/protocol/llm-gateway';
import type { PreferencesData } from '@canopy/protocol/preferences';
import type { DaemonAgentWorker } from './agent-host-worker';
import {
  CustodyRefusedError,
  type DaemonClaudeCustodyRefusal,
  type DaemonClaudeLoginProblem,
} from './agent-self-custody-refusal';
import {
  ClaudeTurnRoutingUnreadError,
  ClaudeUsageLimitUnreadError,
  createDaemonClaudeTurnRouting,
  type ClaudeTurnRoutingFacts,
  type DaemonClaudeTurnRoutingDeps,
} from './agent-self-custody-routing';
import {
  TURN_CREDENTIAL_ATTEST_MS,
  type DaemonTurnCredentials,
} from './chat-turn-credentials';
import { settingsOnlyInOldFile } from '@canopy/core-runtime/node/user-environment';
import { CLAUDE_PROVIDER_ENV } from '@canopy/core-runtime/user-environment';
import {
  verifyNativePreferences,
  readNativePreferenceSource,
  ConnectorReadUncheckedError,
  NativePreferencesCorruptError,
  NativePreferencesNewerError,
  PREFERENCES_NEWER,
  PREFERENCES_REPAIR,
  type DaemonConnectorReadDecisionDeps,
  type DaemonConnectorReadPreferences,
  type DaemonConnectorReadWork,
  type DeviceGatewayOnlyModeSource,
} from './connector-read-helper-policy';
import { requiresGateway } from './agent-gateway-requirement';
import { isReadFailure } from './telemetry-sync/data-root-readers';
import {
  CLAUDE_LOGIN_FILE_MAX_BYTES,
  claudeLoginFacts,
  claudeLoginState,
  type ClaudeLoginFacts,
  type ClaudeStoredLogin,
  type DaemonClaudeSignInStore,
} from './claude-sign-in-store';
import type {
  DaemonClaudeAuthStatusPort,
  DaemonClaudeLoginProbePort,
} from './provider-auth-claude-status';

export interface DaemonClaudeTurnCustodyDeps extends Pick<
  DaemonConnectorReadDecisionDeps,
  'os' | 'cloudAccount' | 'environment' | 'dataRoot' | 'secureDataRoot'
> {
  readonly readPreferences: () => Promise<
    | (DaemonConnectorReadPreferences & {
        readonly lastChatBillingFramework?: string;
        readonly nativeProviderAccounts?: PreferencesData['nativeProviderAccounts'];
      })
    | undefined
  >;
  readonly deviceGatewayOnlyMode: Pick<
    DeviceGatewayOnlyModeSource,
    'read' | 'readRequirement' | 'generation'
  >;
  readonly workOwnership: WorkOwnershipReader;
  readonly claudeStatus: Pick<DaemonClaudeAuthStatusPort, 'probe'> &
    Partial<DaemonClaudeLoginProbePort>;
  readonly signInStore?: DaemonClaudeSignInStore;
  readonly userEnvironmentInjector: Pick<
    UserEnvironmentInjectorPort,
    'prime' | 'inject'
  >;
  readonly onRefused?: (
    reason: DaemonClaudeCustodyRefusal,
    message: string,
  ) => void;
  readonly now?: () => number;
  readonly turnRouting?: Omit<DaemonClaudeTurnRoutingDeps, 'dataRoot'>;
  readonly accountReview?: AccountReviewTiming;
  readonly onWorkOwnerMayChange?: (listener: () => void) => () => void;
  readonly workerOwnerReviewMs?: number;
}

export const claudeLoginProblemOf = (
  error: unknown,
): DaemonClaudeLoginProblem | undefined =>
  error instanceof CustodyRefusedError ? error.problem : undefined;

const unsupported = (message: string): CustodyRefusedError =>
  new CustodyRefusedError('route_unsupported', 'unsupported', message);
const routeUnchecked = (message: string): CustodyRefusedError =>
  new CustodyRefusedError('route_unsupported', 'unchecked', message);
const preferencesUnread = (
  message = 'The preferences could not be read.',
): CustodyRefusedError =>
  new CustodyRefusedError('route_unsupported', 'unchecked', message, true);
const signedOut = (message: string): CustodyRefusedError =>
  new CustodyRefusedError('native_auth', 'signed_out', message);
const loginUnchecked = (message: string): CustodyRefusedError =>
  new CustodyRefusedError('native_auth', 'unchecked', message);
const usageLimited = (
  usageLimit: 'reached' | 'unread',
  message: string,
): CustodyRefusedError =>
  new CustodyRefusedError(
    'native_auth',
    'unchecked',
    message,
    false,
    usageLimit,
  );
const loginUnsupported = (message: string): CustodyRefusedError =>
  new CustodyRefusedError('native_auth', 'unsupported', message);
const subscriptionOnly = (): CustodyRefusedError =>
  loginUnsupported('Only a Claude subscription login works here.');

export const custodyRefusalOf = (
  error: unknown,
): { readonly reason: DaemonClaudeCustodyRefusal; readonly message: string } =>
  error instanceof CustodyRefusedError
    ? error
    : loginUnchecked('The turn could not be checked.');

export const OWNER_AFTER_SPAWN_MS = 3_000;

export const WORKER_OWNER_REVIEW_MS = 5_000;

const LOGIN_DENIED = 'This user cannot read the Claude login file.';
const RESTAGE =
  'The worker owner changed or was unknown at staging. Stage the worker again.';

export function claudeCustodyAdvice(error: unknown): string | undefined {
  if (!(error instanceof CustodyRefusedError)) return undefined;
  return [
    LOGIN_DENIED,
    PREFERENCES_NEWER,
    PREFERENCES_REPAIR,
    RESTAGE,
  ].includes(error.message)
    ? error.message
    : undefined;
}

const filled = (value: unknown): boolean =>
  typeof value === 'string' && value.trim() !== '';

function untilAborted<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const abort = (): void => {
      const reason: unknown = signal.reason;
      reject(reason instanceof Error ? reason : new Error('Aborted.'));
    };
    if (signal.aborted) abort();
    else signal.addEventListener('abort', abort, { once: true });
    work.then(resolve, reject).finally(() => {
      signal.removeEventListener('abort', abort);
    });
  });
}

interface CustodyAccount {
  readonly owner: WorkOwner;
  readonly record: CloudAccountRecord | null;
}

function requirePersonalOwner(
  owner: Awaited<ReturnType<WorkOwnershipReader>>,
): WorkOwner {
  if (owner.kind === 'unknown')
    throw owner.unreadable
      ? routeUnchecked("The workspace's owner could not be read.")
      : unsupported('The workspace has no known owner.');
  if (owner.kind === 'organization')
    throw unsupported("An organization's work is not supported here.");
  return owner;
}

async function requirePersonalWork(
  deps: DaemonClaudeTurnCustodyDeps,
  workspaceId: string,
  work?: ClaudeWorkerSignInWork,
): Promise<WorkOwner> {
  if (work?.ownerChanged) throw unsupported(RESTAGE);
  const current = await deps.workOwnership(workspaceId);
  if (work && current.kind !== 'unknown') {
    const staged = work.ownerAtStage;
    if (
      staged?.kind !== current.kind ||
      (staged.kind === 'organization' &&
        current.kind === 'organization' &&
        staged.organizationId !== current.organizationId)
    ) {
      work.ownerChanged = true;
    }
  }
  const owner = requirePersonalOwner(current);
  if (work?.ownerChanged) throw unsupported(RESTAGE);
  return owner;
}

async function requireNoGateway(
  deps: DaemonClaudeTurnCustodyDeps,
  workspaceId: string,
  work?: ClaudeWorkerSignInWork,
): Promise<CustodyAccount> {
  const owner = await requirePersonalWork(deps, workspaceId, work);
  const read = await deps.cloudAccount()?.read({ settleMutations: true });
  if (!read || read.kind === 'unavailable')
    throw routeUnchecked(
      'The account that sets the model route is unreadable.',
    );
  const record = read.kind === 'ok' ? read.record : null;
  if (read.kind === 'ok' && record) {
    if (
      cloudAccountExecutionUnknownReason(read, owner) !== null ||
      isGuestCloudAccount(record) ||
      read.credentialRefused === true ||
      read.policyUnavailable === true
    )
      throw unsupported('The account that sets the model route is unverified.');
  }
  const account = { owner, record };
  const gateway = await requiresGateway(deps, account);
  if (gateway === 'unread')
    throw routeUnchecked('The model gateway setting could not be read.');
  if (gateway) throw unsupported('This work requires a model gateway.');
  return account;
}

const HARMLESS_ENV: ReadonlySet<string> = new Set([
  ...CLAUDE_WORKER_ROUTED_MODEL_ENV,
  'ANTHROPIC_MODEL',
  'ANTHROPIC_DEFAULT_FABLE_MODEL',
  'ANTHROPIC_LOG',
  'CLAUDE_CODE_USE_NATIVE_FILE_SEARCH',
  'CLAUDE_CODE_USE_POWERSHELL_TOOL',
]);
export function anotherLoginIn(
  env: Readonly<Record<string, string | undefined>>,
): 'provider' | 'unknown' | null {
  const switchedOn = (flag: string | undefined): boolean =>
    hasUserSuppliedClaudeCredentialInEnv({ CLAUDE_CODE_USE_BEDROCK: flag });
  const set = Object.entries(env).flatMap(([name, value]) => {
    const key = name.toUpperCase();
    if (!isClaudeWorkerAccountEnvKey(key) || HARMLESS_ENV.has(key)) return [];
    const counts = key.startsWith('CLAUDE_CODE_USE_')
      ? switchedOn(value)
      : (key.startsWith('ANTHROPIC_') || key === 'CLAUDE_CODE_OAUTH_TOKEN') &&
        filled(value);
    return counts ? [key] : [];
  });
  if (set.length === 0) return null;
  return set.some((key) => CLAUDE_PROVIDER_ENV.has(key))
    ? 'provider'
    : 'unknown';
}

async function requireNoProviderKey(
  deps: DaemonClaudeTurnCustodyDeps,
  workspaceId: string,
  signal: AbortSignal,
): Promise<void> {
  let injected: Readonly<Record<string, string>>;
  let unmigrated: boolean;
  try {
    const { dataRoot, secureDataRoot } = deps;
    if (!secureDataRoot) throw new Error('No secure folder.');
    unmigrated = await settingsOnlyInOldFile({ dataRoot, secureDataRoot });
    await deps.userEnvironmentInjector.prime(signal);
    injected = deps.userEnvironmentInjector.inject({
      runtime: 'agent',
      workspaceId,
    });
  } catch (error) {
    throw routeUnchecked(
      error instanceof UserEnvironmentNotReadyError && error.reason === 'stale'
        ? error.message
        : "The workspace's environment is unreadable.",
    );
  }
  if (unmigrated)
    throw unsupported("The workspace's environment is saved in an old format.");
  const found = [anotherLoginIn(deps.environment()), anotherLoginIn(injected)];
  if (
    found.includes('provider') ||
    filled(injected.CLAUDE_CONFIG_DIR) ||
    filled(injected.HOME)
  )
    throw unsupported('A provider key or endpoint is set for Claude.');
  if (found.includes('unknown'))
    throw unsupported('An unsupported Claude setting is set.');
}

async function requireNativeRoute(
  deps: DaemonClaudeTurnCustodyDeps,
  workspaceId: string,
  signal: AbortSignal,
  work?: ClaudeWorkerSignInWork,
): Promise<CustodyAccount> {
  try {
    await requireNoProviderKey(deps, workspaceId, signal);
    const { value: preferences } = await readNativePreferenceSource(
      deps.readPreferences,
    ).catch((error: unknown) => {
      throw error instanceof NativePreferencesCorruptError ||
        error instanceof NativePreferencesNewerError
        ? error
        : preferencesUnread('The model route could not be checked.');
    });
    if (!preferences) throw preferencesUnread();
    if (preferences.lastChatBillingFramework === 'ai-credits')
      throw unsupported('The preferences do not select the Claude login.');
    await verifyNativePreferences(deps, true);
    return await requireNoGateway(deps, workspaceId, work);
  } catch (error) {
    if (error instanceof CustodyRefusedError) throw error;
    if (error instanceof NativePreferencesCorruptError)
      throw unsupported(PREFERENCES_REPAIR);
    if (error instanceof NativePreferencesNewerError)
      throw unsupported(PREFERENCES_NEWER);
    if (error instanceof ConnectorReadUncheckedError) throw preferencesUnread();
    if (error instanceof HelperConnectorReadRouteError)
      throw unsupported('The preferences do not select the Claude login.');
    throw routeUnchecked('The model route could not be checked.');
  }
}

const LOGIN_READ_MORE_BYTES = 64 * 1024;
const LOGIN_FILE_RETRY_MS = 100;

const EVERYONE_WRITES = 0o002;
const STICKY = 0o1000;
const LINKS_MAX = 40;

async function requirePrivatePath(
  path: string,
  uid: number | undefined,
): Promise<string> {
  const left = resolve(path).split('/').filter(Boolean);
  let folder = '/';
  let links = 0;
  for (;;) {
    const { mode } = await lstat(folder);
    const shared = (mode & EVERYONE_WRITES) !== 0;
    if (shared && (mode & STICKY) === 0)
      throw new Error('Everyone may write to a folder on the way.');
    const name = left.shift();
    if (name === undefined) return folder;
    if (name === '.') continue;
    if (name === '..') {
      folder = dirname(folder);
      continue;
    }
    const entry = join(folder, name);
    const stat = await lstat(entry);
    if (shared && stat.uid !== uid && stat.uid !== 0)
      throw new Error("Another user's entry is on the way.");
    if (stat.isSymbolicLink()) {
      if (++links > LINKS_MAX) throw new Error('Too many links.');
      const target = await readlink(entry);
      left.unshift(...target.split('/').filter(Boolean));
      if (isAbsolute(target)) folder = '/';
      continue;
    }
    if (left.length === 0) return entry;
    folder = entry;
  }
}

class LoginFileTooLargeError extends Error {}

async function readLoginFile(
  path: string,
  signal: AbortSignal,
): Promise<string> {
  signal.throwIfAborted();
  const uid = process.getuid?.();
  const real = await requirePrivatePath(path, uid);
  for (const parent of new Set([dirname(path), dirname(real)])) {
    const folder = await statPath(parent);
    if (folder.uid !== uid || (folder.mode & 0o002) !== 0)
      throw new Error('The login folder is not private to this user.');
  }
  const file = await open(
    real,
    constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW,
  );
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.uid !== uid || (stat.mode & 0o022) !== 0)
      throw new Error('The login file is not private to this user.');
    if (stat.size > CLAUDE_LOGIN_FILE_MAX_BYTES)
      throw new LoginFileTooLargeError('The login file is too large.');
    let bytes = Buffer.alloc(stat.size + 1);
    let length = 0;
    for (;;) {
      signal.throwIfAborted();
      if (length > CLAUDE_LOGIN_FILE_MAX_BYTES)
        throw new LoginFileTooLargeError('The login file is too large.');
      const grewSinceItsSizeWasRead = length === bytes.length;
      if (grewSinceItsSizeWasRead)
        bytes = Buffer.concat([bytes, Buffer.alloc(LOGIN_READ_MORE_BYTES)]);
      const { bytesRead } = await file.read(
        bytes,
        length,
        bytes.length - length,
        null,
      );
      if (bytesRead === 0) break;
      length += bytesRead;
    }
    return bytes.toString('utf8', 0, length);
  } finally {
    await file.close();
  }
}

async function readLogin(path: string, signal: AbortSignal): Promise<unknown> {
  const first = await readLoginFile(path, signal);
  let parsed: unknown;
  try {
    parsed = JSON.parse(first);
  } catch {
    await delay(LOGIN_FILE_RETRY_MS, undefined, { signal });
    parsed = JSON.parse(await readLoginFile(path, signal));
  }
  return isRecord(parsed) ? parsed.claudeAiOauth : undefined;
}

type LoginFileDeps = Pick<
  DaemonClaudeTurnCustodyDeps,
  'os' | 'environment' | 'now' | 'signInStore'
>;

const LOGIN_UNREADABLE = 'The Claude login on this host is unreadable.';
const NOT_SIGNED_IN = 'Claude is not signed in on this host.';
const LOGIN_NOT_FOUND = 'The Claude login on this host was not found.';
const LOGIN_CANNOT_CHECK: Readonly<
  Record<Extract<ClaudeStoredLogin, { kind: 'unchecked' }>['reason'], string>
> = {
  locked: 'The keychain that holds the Claude login is locked.',
  not_trusted: 'Reading the Claude login here would ask for permission.',
  not_private: 'The Claude login file is not private to this user.',
  too_large: 'The Claude login file on this host is too large to check.',
  unknown_format: 'The Claude login on this host has an unknown format.',
  unreadable: 'The Claude login on this host could not be read.',
};

const OTHER_STORE_VARIABLES: ReadonlySet<string> = new Set([
  'CLAUDE_CONFIG_DIR',
  'CLAUDE_SECURESTORAGE_CONFIG_DIR',
  'CLAUDE_CODE_CUSTOM_OAUTH_URL',
]);

class ClaudeLoginNotFoundError extends CustodyRefusedError {}

function requireLiveLogin(
  facts: ClaudeLoginFacts,
  deps: LoginFileDeps,
  malformed: () => CustodyRefusedError,
): string {
  switch (claudeLoginState(facts, (deps.now ?? Date.now)())) {
    case 'live':
      return facts.digest;
    case 'expired':
      throw signedOut('The Claude login on this host has expired.');
    case 'malformed':
      throw malformed();
  }
}

const loginFileOf = (deps: LoginFileDeps): string =>
  join(
    deps.environment().HOME?.trim() || homedir(),
    '.claude',
    '.credentials.json',
  );

const loginMissing = (problem: 'signed_out' | 'unsupported'): Error =>
  new ClaudeLoginNotFoundError(
    'native_auth',
    problem,
    problem === 'signed_out' ? NOT_SIGNED_IN : LOGIN_NOT_FOUND,
  );

async function requireMacLoginFile(
  deps: LoginFileDeps,
  signal: AbortSignal,
): Promise<string> {
  let oauth: unknown;
  try {
    oauth = await readLogin(loginFileOf(deps), signal);
  } catch (error) {
    signal.throwIfAborted();
    if (isRecord(error) && error.code === 'ENOENT')
      throw loginMissing('signed_out');
    if (error instanceof LoginFileTooLargeError)
      throw loginUnchecked(LOGIN_CANNOT_CHECK.too_large);
    throw loginUnsupported(LOGIN_CANNOT_CHECK.unreadable);
  }
  const facts = claudeLoginFacts(oauth);
  if (!facts) throw loginMissing('signed_out');
  return requireLiveLogin(facts, deps, () =>
    loginUnsupported(LOGIN_CANNOT_CHECK.unknown_format),
  );
}

async function requireStoredLogin(
  deps: LoginFileDeps,
  store: DaemonClaudeSignInStore,
  signal: AbortSignal,
): Promise<string> {
  if (
    Object.entries(deps.environment()).some(
      ([name, value]) =>
        OTHER_STORE_VARIABLES.has(name.toUpperCase()) && filled(value),
    )
  )
    throw loginUnsupported('Claude uses another config folder on this host.');
  const stored = await store.read(signal);
  switch (stored.kind) {
    case 'login':
      return requireLiveLogin(stored.facts, deps, () =>
        loginUnsupported(LOGIN_CANNOT_CHECK.unknown_format),
      );
    case 'use_file':
      return requireMacLoginFile(deps, signal);
    case 'signed_out':
      throw loginMissing('signed_out');
    case 'not_in_file':
      throw loginMissing('unsupported');
    case 'unchecked':
      if (stored.reason === 'too_large')
        throw loginUnchecked(LOGIN_CANNOT_CHECK.too_large);
      throw loginUnsupported(LOGIN_CANNOT_CHECK[stored.reason]);
  }
}

async function requireLiveLoginFile(
  deps: LoginFileDeps,
  signal: AbortSignal,
): Promise<string> {
  if (deps.os !== 'linux') {
    if (!deps.signInStore)
      throw loginUnsupported('The daemon checks a Claude login on Linux only.');
    return requireStoredLogin(deps, deps.signInStore, signal);
  }
  if (filled(deps.environment().CLAUDE_CONFIG_DIR))
    throw loginUnsupported('Claude uses another config folder on this host.');
  let oauth: unknown;
  try {
    oauth = await readLogin(loginFileOf(deps), signal);
  } catch (error) {
    if (isRecord(error) && (error.code === 'EACCES' || error.code === 'EPERM'))
      throw loginUnsupported(LOGIN_DENIED);
    if (isReadFailure(error)) throw loginUnchecked(LOGIN_UNCHECKED);
    if (error instanceof LoginFileTooLargeError)
      throw loginUnchecked(LOGIN_CANNOT_CHECK.too_large);
    throw signedOut(LOGIN_UNREADABLE);
  }
  const facts = claudeLoginFacts(oauth);
  if (!facts) throw signedOut(NOT_SIGNED_IN);
  return requireLiveLogin(facts, deps, () => signedOut(LOGIN_UNREADABLE));
}

export const claudeLoginDigest = (
  deps: LoginFileDeps,
  signal: AbortSignal,
): Promise<string | undefined> =>
  requireLiveLoginFile(deps, signal).catch(() => undefined);

const LOGIN_UNCHECKED = 'The Claude login on this host could not be checked.';

const isOtherLogin = (status: CoreProviderAuthStatus): boolean =>
  status.probeFailed !== true &&
  status.authenticated &&
  (status.accountKind !== 'subscription' ||
    status.userSuppliedCredential === true);

interface CheckedClaudeLogin {
  readonly login: string;
  readonly status: CoreProviderAuthStatus;
}

export interface DaemonClaudeLoginChecks {
  requireRoute(
    workspaceId: string,
    signal: AbortSignal,
    work?: ClaudeWorkerSignInWork,
  ): Promise<CustodyAccount>;
  requirePersonalWork(workspaceId: string): Promise<void>;
  requireLoginFile(signal: AbortSignal): Promise<string>;
  requireLogin(signal: AbortSignal): Promise<CheckedClaudeLogin>;
}

export const CLAUDE_STATUS_RUN_MS = 12_000;
export const CLAUDE_STATUS_SHARE_MS = 2_000;

export function createDaemonClaudeLoginChecks(
  deps: DaemonClaudeTurnCustodyDeps,
): DaemonClaudeLoginChecks {
  type Status = Awaited<ReturnType<DaemonClaudeAuthStatusPort['probe']>>;
  interface StatusRun {
    readonly startedAt: number;
    readonly login: string | undefined;
    readonly status: Promise<Status>;
    readonly abandoned: AbortController;
    callers: number;
  }
  let latest: StatusRun | undefined;
  const forget = (run: StatusRun): void => {
    if (latest === run) latest = undefined;
  };
  const probeStatus = (run: {
    readonly signal: AbortSignal;
  }): Promise<Status> =>
    deps.os !== 'linux' && deps.claudeStatus.probeLogin
      ? deps.claudeStatus.probeLogin(run)
      : deps.claudeStatus.probe(run);
  const startRun = (now: number, login: string | undefined): StatusRun => {
    const abandoned = new AbortController();
    const over = AbortSignal.any([
      abandoned.signal,
      AbortSignal.timeout(CLAUDE_STATUS_RUN_MS),
    ]);
    const run: StatusRun = {
      startedAt: now,
      login,
      status: untilAborted(probeStatus({ signal: over }), over),
      abandoned,
      callers: 0,
    };
    void run.status.then(
      () => forget(run),
      () => forget(run),
    );
    return run;
  };
  const probe = async (
    signal: AbortSignal,
    login?: string,
  ): Promise<Status> => {
    signal.throwIfAborted();
    const now = (deps.now ?? Date.now)();
    const age = latest ? now - latest.startedAt : -1;
    const joined =
      latest &&
      age >= 0 &&
      age < CLAUDE_STATUS_SHARE_MS &&
      latest.login === login
        ? latest
        : undefined;
    const run = joined ?? startRun(now, login);
    latest = run;
    run.callers += 1;
    try {
      return await untilAborted(run.status, signal);
    } finally {
      run.callers -= 1;
      if (run.callers === 0) {
        forget(run);
        run.abandoned.abort();
      }
    }
  };
  return {
    requireRoute: (workspaceId, signal, work) =>
      requireNativeRoute(deps, workspaceId, signal, work),
    async requirePersonalWork(workspaceId) {
      await requirePersonalWork(deps, workspaceId).catch((error: unknown) => {
        throw error instanceof CustodyRefusedError
          ? error
          : routeUnchecked('The model route could not be checked.');
      });
    },
    requireLoginFile: (signal) => requireLiveLoginFile(deps, signal),
    async requireLogin(signal) {
      let login: string;
      try {
        login = await requireLiveLoginFile(deps, signal);
      } catch (error) {
        const missing = error instanceof ClaudeLoginNotFoundError;
        if (!missing && claudeLoginProblemOf(error) !== 'signed_out')
          throw error;
        if (filled(deps.environment().CLAUDE_CODE_OAUTH_TOKEN))
          throw subscriptionOnly();
        const other = await probe(signal).catch(() => undefined);
        if (other && isOtherLogin(other)) throw subscriptionOnly();
        if (!missing) throw error;
        throw other && other.probeFailed !== true && !other.authenticated
          ? signedOut(NOT_SIGNED_IN)
          : loginUnsupported(LOGIN_NOT_FOUND);
      }
      let status: Status;
      try {
        status = await probe(signal, login);
      } catch {
        throw loginUnchecked(LOGIN_UNCHECKED);
      }
      if (status.probeFailed === true) throw loginUnchecked(LOGIN_UNCHECKED);
      if (isOtherLogin(status)) throw subscriptionOnly();
      if (!status.authenticated)
        throw deps.os === 'linux'
          ? signedOut(NOT_SIGNED_IN)
          : loginUnsupported(LOGIN_CANNOT_CHECK.unreadable);
      return { login, status };
    },
  };
}

export interface DaemonClaudeLoginGuard {
  ownerAtStage(
    projectId: string,
    signal: AbortSignal,
  ): Promise<WorkOwner | null>;
  recheckOwnerAfterSpawn(
    work: ClaudeWorkerSignInWork,
    signal: AbortSignal,
  ): Promise<void>;
  requireWorker(
    work: ClaudeWorkerSignInWork,
    signal?: AbortSignal,
  ): Promise<void>;
  guardWorkerRun(
    work: ClaudeWorkerSignInWork,
    ended: AbortSignal,
    stop: () => void,
  ): Promise<ClaudeWorkerRunGuard>;
  requireConnectorRead(
    work: DaemonConnectorReadWork,
    signal?: AbortSignal,
  ): Promise<() => Promise<void>>;
}

export interface DaemonClaudeTurnGuard {
  unsupported(binding: WorkerAgentTurnCredentialBinding): boolean;
  unsure(
    binding: WorkerAgentTurnCredentialBinding,
  ): 'unanswered' | 'may_clear' | undefined;
  limitUnread(binding: WorkerAgentTurnCredentialBinding): boolean;
  bind(
    workspaceId: string,
    signal: AbortSignal,
    start: () => ReturnType<DaemonAgentWorker['bindTurn']>,
    routing: ClaudeTurnRoutingFacts | undefined,
  ): ReturnType<DaemonAgentWorker['bindTurn']>;
  readonly reviewer: (
    started: CustodyAccount,
    run: { revoke(): unknown },
    ended: AbortSignal,
  ) => () => Promise<void>;
}

interface AccountReviewTiming {
  readonly retryMs: number;
  readonly maxRetryMs: number;
  readonly limitMs: number;
  readonly lastReadMs: number;
}
const ACCOUNT_REVIEW: AccountReviewTiming = {
  retryMs: 250,
  maxRetryMs: 4_000,
  limitMs: 30_000,
  lastReadMs: 2_000,
};

type RunVerdict = 'keep' | 'stop' | 'unreadable';

interface RunGuards extends Pick<DaemonClaudeTurnGuard, 'bind' | 'reviewer'> {
  readonly watchWorker: (
    work: ClaudeWorkerSignInWork,
    ended: AbortSignal,
    stop: () => void,
    admit: () => Promise<CustodyAccount>,
  ) => Promise<ClaudeWorkerRunGuard>;
}

function createRunGuards(
  deps: DaemonClaudeTurnCustodyDeps,
  checks: DaemonClaudeLoginChecks,
  check: <T>(work: () => Promise<T>, signal: AbortSignal) => Promise<T>,
  routingNow: (
    signal: AbortSignal,
  ) => Promise<ClaudeTurnRoutingFacts | undefined>,
): RunGuards {
  const requireSameRouting = async (
    attested: ClaudeTurnRoutingFacts | undefined,
    signal: AbortSignal,
  ): Promise<void> => {
    const now = await routingNow(signal);
    if (isDeepStrictEqual(now, attested)) return;
    const changed =
      'The Claude account, its limit or a setting changed before the start.';
    throw now?.quota === 'reached'
      ? usageLimited('reached', changed)
      : loginUnchecked(changed);
  };
  const verdictOn = async (started: CustodyAccount): Promise<RunVerdict> => {
    const read = await deps.cloudAccount()?.read({ settleMutations: true });
    if (!read || read.kind === 'unavailable') return 'unreadable';
    const record = read.kind === 'ok' ? read.record : null;
    if (record === null) {
      if (started.record !== null) return 'stop';
    } else if (
      (read.kind === 'ok' && read.credentialRefused === true) ||
      hasCloudAccountIdentityChanged(started.record, record)
    )
      return 'stop';
    if (
      (await requiresGateway(deps, { owner: started.owner, record })) !== false
    )
      return 'stop';
    return read.kind === 'ok' && read.policyUnavailable === true
      ? 'unreadable'
      : 'keep';
  };

  const reviewRun = (
    verdictNow: () => Promise<RunVerdict>,
    run: { revoke(): unknown },
    ended: AbortSignal,
  ): (() => Promise<void>) => {
    const timing = deps.accountReview ?? ACCOUNT_REVIEW;
    let limit: AbortSignal | undefined;
    let newest: AbortController | undefined;
    let deciding = false;
    let missed = false;
    const verdictWithin = (signal: AbortSignal): Promise<RunVerdict> =>
      untilAborted(verdictNow(), signal).catch(() => 'unreadable' as const);
    const review = async (): Promise<void> => {
      if (deciding) {
        missed = true;
        return;
      }
      newest?.abort();
      newest = new AbortController();
      const over = AbortSignal.any([ended, newest.signal]);
      const deadline = (limit ??= AbortSignal.timeout(timing.limitMs));
      const either = AbortSignal.any([over, deadline]);
      let waitMs = timing.retryMs;
      for (;;) {
        const verdict = await verdictWithin(either);
        if (over.aborted) return;
        if (verdict === 'keep') {
          limit = undefined;
          return;
        }
        if (verdict === 'stop') {
          run.revoke();
          return;
        }
        if (deadline.aborted) break;
        await delay(waitMs, undefined, { signal: either }).catch(
          () => undefined,
        );
        waitMs = Math.min(waitMs * 2, timing.maxRetryMs);
      }
      deciding = true;
      missed = false;
      const last = await verdictWithin(
        AbortSignal.any([ended, AbortSignal.timeout(timing.lastReadMs)]),
      );
      deciding = false;
      limit = undefined;
      if (ended.aborted) return;
      if (last !== 'keep') run.revoke();
      else if (missed) await review();
    };
    return review;
  };

  const ownerVerdict = async (
    work: ClaudeWorkerSignInWork,
  ): Promise<RunVerdict> => {
    if (work.projectId === undefined) return 'stop';
    try {
      await requirePersonalWork(deps, work.projectId, work);
      return 'keep';
    } catch (error) {
      return claudeLoginProblemOf(error) === 'unsupported'
        ? 'stop'
        : 'unreadable';
    }
  };

  return {
    reviewer: (started, run, ended) =>
      reviewRun(() => verdictOn(started), run, ended),
    async watchWorker(work, ended, stop, admit) {
      let noticed = false;
      let review: (() => Promise<void>) | undefined;
      let poll: ReturnType<typeof setInterval> | undefined;
      const over = new AbortController();
      const notice = (): void => {
        noticed = true;
        void review?.();
      };
      const unsubscribes = [
        deps.cloudAccount()?.onAccountChanged(notice),
        deps.onWorkOwnerMayChange?.(notice),
      ];
      const end = (): void => {
        if (over.signal.aborted) return;
        over.abort();
        clearInterval(poll);
        ended.removeEventListener('abort', end);
        for (const unsubscribe of unsubscribes) unsubscribe?.();
      };
      ended.addEventListener('abort', end, { once: true });
      if (ended.aborted) end();
      const run = {
        revoke(): void {
          if (over.signal.aborted) return;
          end();
          deps.onRefused?.(
            'route_unsupported',
            'Stopped a running Claude worker: its account or workspace owner no longer allows it.',
          );
          stop();
        },
      };
      try {
        const started = await admit();
        if (!over.signal.aborted) {
          review = reviewRun(
            async () => {
              const account = await verdictOn(started);
              if (account === 'stop') return account;
              const owner = await ownerVerdict(work);
              return owner === 'keep' ? account : owner;
            },
            run,
            over.signal,
          );
          let reading = false;
          poll = setInterval(() => {
            if (reading) return;
            reading = true;
            void untilAborted(
              ownerVerdict(work),
              AbortSignal.any([
                over.signal,
                AbortSignal.timeout(TURN_CREDENTIAL_ATTEST_MS),
              ]),
            )
              .then(
                (verdict) => {
                  if (verdict === 'stop') run.revoke();
                },
                () => undefined,
              )
              .finally(() => {
                reading = false;
              });
          }, deps.workerOwnerReviewMs ?? WORKER_OWNER_REVIEW_MS);
          poll.unref();
        }
      } catch (error) {
        end();
        throw error;
      }
      if (noticed) void review?.();
      return {
        async mayCallTool(signal) {
          const verdict = await untilAborted(
            ownerVerdict(work),
            AbortSignal.any([
              signal,
              over.signal,
              AbortSignal.timeout(OWNER_AFTER_SPAWN_MS),
            ]),
          ).catch(() => 'unreadable' as const);
          if (verdict === 'stop') run.revoke();
          return verdict === 'keep' && !over.signal.aborted;
        },
      };
    },
    async bind(workspaceId, signal, start, routing) {
      let noticed = false;
      let review: (() => Promise<void>) | undefined;
      const ended = new AbortController();
      const unsubscribe = deps.cloudAccount()?.onAccountChanged(() => {
        noticed = true;
        void review?.();
      });
      const end = (): void => {
        ended.abort();
        unsubscribe?.();
      };
      const recheck = (): Promise<void> =>
        check(
          async () => {
            await checks.requirePersonalWork(workspaceId);
            await requireSameRouting(routing, signal);
          },
          AbortSignal.any([
            signal,
            AbortSignal.timeout(TURN_CREDENTIAL_ATTEST_MS),
          ]),
        );
      let run: Awaited<ReturnType<DaemonAgentWorker['bindTurn']>>;
      try {
        const started = await check(
          async () => {
            const account = await checks.requireRoute(workspaceId, signal);
            await requireSameRouting(routing, signal);
            return account;
          },
          AbortSignal.any([
            signal,
            AbortSignal.timeout(TURN_CREDENTIAL_ATTEST_MS),
          ]),
        );
        const bound = await start().catch((error: unknown) => {
          throw routing?.quota === 'reached'
            ? usageLimited('reached', 'The Claude usage limit is reached.')
            : error;
        });
        try {
          await recheck();
        } catch (error) {
          void bound.result.catch(() => undefined);
          bound.revoke();
          throw error;
        }
        run = bound;
        review = reviewRun(
          () => verdictOn(started),
          { revoke: () => bound.revoke('sign_in_lost') },
          ended.signal,
        );
      } catch (error) {
        end();
        throw error;
      }
      void run.result.catch(() => undefined).finally(end);
      if (noticed) void review();
      const bound = run;
      return {
        consume: () => bound.consume(),
        revoke: (cause) => bound.revoke(cause),
        result: bound.result,
        recheck,
      };
    },
  };
}

export interface DaemonClaudeTurnCustody {
  readonly handlers: Required<
    Pick<
      AgentHostSelfCustodyHandlers,
      'owner.turnCredential.attest' | 'owner.turnCredential.release'
    >
  >;
  readonly turns: DaemonClaudeTurnGuard;
  readonly login: DaemonClaudeLoginGuard;
}

export function createDaemonClaudeTurnCustody(
  deps: DaemonClaudeTurnCustodyDeps,
): DaemonClaudeTurnCustody {
  const checks = createDaemonClaudeLoginChecks(deps);
  const turnRouting =
    deps.turnRouting &&
    createDaemonClaudeTurnRouting(
      { ...deps.turnRouting, dataRoot: deps.dataRoot },
      deps.now ?? Date.now,
    );
  const unsupportedBindings = new WeakMap<
    WorkerAgentTurnCredentialBinding,
    'unanswered' | 'may_clear' | undefined
  >();
  const limitUnreadBindings = new WeakSet<WorkerAgentTurnCredentialBinding>();

  const check = async <T>(
    work: () => Promise<T>,
    signal: AbortSignal,
    subject: 'turn' | 'worker' | 'connector read' = 'turn',
  ): Promise<T> => {
    try {
      return await untilAborted(work(), signal);
    } catch (error) {
      const refusal = signal.aborted
        ? loginUnchecked(`The ${subject} could not be checked in time.`)
        : error instanceof CustodyRefusedError
          ? error
          : loginUnchecked(`The ${subject} could not be checked.`);
      const reason: unknown = signal.reason;
      if (
        !signal.aborted ||
        (isRecord(reason) && reason.name === 'TimeoutError')
      )
        deps.onRefused?.(
          refusal.reason,
          subject === 'turn'
            ? refusal.message
            : `No Claude ${subject}: ${refusal.message}`,
        );
      throw refusal;
    }
  };

  const routingNow = async (
    signal: AbortSignal,
    checked?: CheckedClaudeLogin,
  ): Promise<ClaudeTurnRoutingFacts | undefined> => {
    let login = checked;
    if (!login) {
      const file = await checks.requireLoginFile(signal);
      if (turnRouting && !turnRouting.knows(file))
        login = await checks.requireLogin(signal);
    }
    if (!turnRouting) return undefined;
    try {
      if (login) turnRouting.observe(login.login, login.status);
      const preferences = await deps.readPreferences().catch(() => undefined);
      if (!preferences) throw preferencesUnread();
      return await turnRouting.read(preferences);
    } catch (error) {
      if (error instanceof ClaudeUsageLimitUnreadError)
        throw usageLimited('unread', error.message);
      throw error instanceof ClaudeTurnRoutingUnreadError
        ? loginUnchecked(error.message)
        : error;
    }
  };

  const attest = async (
    { binding }: AgentHostRequestOf<'owner.turnCredential.attest'>,
    signal: AbortSignal,
  ): Promise<AgentHostResultOf<'owner.turnCredential.attest'>> => {
    let claudeRouting: ClaudeTurnRoutingFacts | undefined;
    try {
      claudeRouting = await check(async () => {
        if (binding.provider !== 'claude' || binding.route !== 'native')
          throw unsupported("Only Claude's own login is supported here.");
        await checks.requireRoute(binding.scope.workspaceId, signal);
        return routingNow(signal, await checks.requireLogin(signal));
      }, signal);
    } catch (error) {
      const { reason, message } = custodyRefusalOf(error);
      if (error instanceof CustodyRefusedError && error.usageLimit === 'unread')
        limitUnreadBindings.add(binding);
      if (reason === 'route_unsupported')
        unsupportedBindings.set(
          binding,
          !(error instanceof CustodyRefusedError) ||
            error.problem !== 'unchecked'
            ? undefined
            : error.preferencesUnread
              ? 'unanswered'
              : 'may_clear',
        );
      return { status: 'failure', message: `${reason}: ${message}` };
    }
    return {
      status: 'turnCredential.attested',
      attestation: {
        attestationId: randomUUID(),
        binding,
        profile: 'default',
        ...(claudeRouting && { claudeRouting }),
      },
    };
  };

  const guard = <T>(
    subject: 'worker' | 'connector read',
    signal: AbortSignal | undefined,
    requirement: (bounded: AbortSignal) => Promise<T>,
    limitMs = TURN_CREDENTIAL_ATTEST_MS,
  ): Promise<T> => {
    const limit = AbortSignal.timeout(limitMs);
    const bounded = signal ? AbortSignal.any([signal, limit]) : limit;
    return check(() => requirement(bounded), bounded, subject);
  };
  const requireWorkerRoute = async (
    work: ClaudeWorkerSignInWork,
    signal: AbortSignal,
  ): Promise<CustodyAccount> => {
    if (work.projectId === undefined)
      throw unsupported('The worker belongs to no workspace.');
    if (work.providerEnv && anotherLoginIn(work.providerEnv) !== null)
      throw unsupported('The worker brings its own provider route.');
    return checks.requireRoute(work.projectId, signal, work);
  };
  const { watchWorker, ...turnGuard } = createRunGuards(
    deps,
    checks,
    check,
    routingNow,
  );
  const requireOwnRead = async ({
    owner,
    workspaceId,
  }: DaemonConnectorReadWork): Promise<void> => {
    if (owner !== undefined || workspaceId === undefined)
      requirePersonalOwner(owner ?? { kind: 'unknown' });
    if (workspaceId !== undefined)
      await checks.requirePersonalWork(workspaceId);
  };

  return {
    login: {
      async ownerAtStage(projectId, signal) {
        try {
          const owner = await untilAborted(
            deps.workOwnership(projectId),
            AbortSignal.any([
              signal,
              AbortSignal.timeout(TURN_CREDENTIAL_ATTEST_MS),
            ]),
          );
          return owner.kind === 'unknown' ? null : owner;
        } catch {
          signal.throwIfAborted();
          return null;
        }
      },
      recheckOwnerAfterSpawn: (work, signal) =>
        guard(
          'worker',
          signal,
          async () => {
            if (work.projectId === undefined) throw unsupported(RESTAGE);
            await requirePersonalWork(deps, work.projectId, work);
          },
          OWNER_AFTER_SPAWN_MS,
        ),
      requireWorker: (work, signal) =>
        guard('worker', signal, async (bounded) => {
          await requireWorkerRoute(work, bounded);
          await checks.requireLogin(bounded);
        }),
      guardWorkerRun: (work, ended, stop) =>
        watchWorker(work, ended, stop, () =>
          guard('worker', ended, async (bounded) => {
            const account = await requireWorkerRoute(work, bounded);
            await checks.requireLoginFile(bounded);
            return account;
          }),
        ),
      async requireConnectorRead(work, signal) {
        await guard('connector read', signal, async (bounded) => {
          await requireOwnRead(work);
          await checks.requireLogin(bounded);
          await requireOwnRead(work);
        });
        return () =>
          guard('connector read', signal, () => requireOwnRead(work));
      },
    },
    handlers: {
      'owner.turnCredential.attest': attest,
      'owner.turnCredential.release': () =>
        Promise.resolve({ status: 'turnCredential.released' }),
    },
    turns: {
      ...turnGuard,
      unsupported: (binding) => unsupportedBindings.has(binding),
      unsure: (binding) => unsupportedBindings.get(binding),
      limitUnread: (binding) => limitUnreadBindings.has(binding),
    },
  };
}

export function typeCustodyRefusals(
  credentials: DaemonTurnCredentials,
  turns: DaemonClaudeTurnGuard,
): DaemonTurnCredentials {
  return {
    ...credentials,
    async attest(binding, options) {
      const outcome = await credentials.attest(binding, options);
      if (outcome.ok) return outcome;
      if (turns.limitUnread(binding)) return { ...outcome, limitUnread: true };
      if (!turns.unsupported(binding)) return outcome;
      const unsure = turns.unsure(binding);
      return {
        ok: false,
        reason: 'route_unsupported',
        ...(unsure && { unsure }),
      };
    },
    wrap: (worker) =>
      credentials.wrap({
        ...worker,
        bindTurn: (params, attempt, signal, sink) =>
          turns.bind(
            params.scope.workspaceId,
            signal,
            () => worker.bindTurn(params, attempt, signal, sink),
            params.launch?.routing,
          ),
      }),
  };
}
