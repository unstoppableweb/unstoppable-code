import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open, readlink, stat as statPath } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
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
import type { ClaudeWorkerSignInWork } from '@canopy/core-runtime/node/agent/claude-worker-runner';
import { hasUserSuppliedClaudeCredentialInEnv } from '@canopy/core-runtime/node/agent/provider-auth';
import {
  cloudAccountExecutionUnknownReason,
  cloudAccountMayRequireGateway,
} from '@canopy/core-runtime/node/cloud-account/availability';
import {
  hasCloudAccountIdentityChanged,
  isGuestCloudAccount,
  type CloudAccountRecord,
} from '@canopy/core-runtime/node/cloud-account/record';
import { isRecord } from '@canopy/core-runtime/node/type-guards';
import type { UserEnvironmentInjectorPort } from '@canopy/core-runtime/node/vault';
import type {
  CoreProviderAuthStatus,
  WorkerAgentTurnCredentialBinding,
} from '@canopy/protocol/canopy-core';
import type { WorkOwner } from '@canopy/protocol/llm-gateway';
import type { DaemonAgentWorker } from './agent-host-worker';
import {
  TURN_CREDENTIAL_ATTEST_MS,
  type DaemonTurnCredentials,
} from './chat-turn-credentials';
import {
  accountUsesDeviceModelGatewayRecord,
  readGatewayMarkerRequiresGateway,
  readLocalDeviceGatewayOnlyMode,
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
} from './connector-read-helper-policy';
import { isReadFailure } from './telemetry-sync/data-root-readers';
import type { DaemonClaudeAuthStatusPort } from './provider-auth-claude-status';

/*
 * Chat turn credentials in `daemon` custody (CAN-10760 R4): with no app to
 * vouch, the daemon attests a turn itself. The first version vouches for one
 * thing only: Claude's own login on a Linux host, on the native route.
 *
 * Electron main checks its own view of the route before it vouches. Nothing
 * does that here, so each attestation reads the route again from the daemon's
 * own state instead of trusting the binding, then checks the login the turn's
 * Claude process will use. What is missing, stale, unknown or thrown refuses.
 *
 * The attestation is only an id, the binding and `default`: no lease, key or
 * token. `createDaemonTurnCredentials` keeps it single-use, bound to its
 * attempt and chat, and released with its run, exactly as it does main's, so
 * there is nothing to hold here and a release has nothing to drop.
 *
 * No owner can go away and end a turn here, so {@link typeCustodyRefusals}
 * reads the same state again when a run binds, and stops a running turn when
 * the Cloud account behind it no longer allows its route.
 */

/** Why the daemon would not vouch; also the first word of the refusal. */
export type DaemonClaudeCustodyRefusal =
  /** Not Claude's own login: a key, account proxy, gateway or AI Credits. */
  | 'route_unsupported'
  /** Signed out, expired or unreadable. */
  | 'native_auth';

export interface DaemonClaudeTurnCustodyDeps extends Pick<
  DaemonConnectorReadDecisionDeps,
  'os' | 'cloudAccount' | 'environment' | 'dataRoot' | 'secureDataRoot'
> {
  readonly readPreferences: () => Promise<
    | (DaemonConnectorReadPreferences & {
        readonly lastChatBillingFramework?: string;
      })
    | undefined
  >;
  /** Who owns the workspace's work, a linked organization included. */
  readonly workOwnership: WorkOwnershipReader;
  /** The daemon's `claude auth status` read. */
  readonly claudeStatus: Pick<DaemonClaudeAuthStatusPort, 'probe'>;
  /**
   * The user's Environments. Read here rather than through the status port's
   * `hasUserSuppliedCredential`, which answers "no key" for a vault it can't
   * read and never looks at a workspace's own assignment.
   */
  readonly userEnvironmentInjector: Pick<
    UserEnvironmentInjectorPort,
    'prime' | 'inject'
  >;
  /** Told each refusal's reason and fixed text; never a credential or path. */
  readonly onRefused?: (
    reason: DaemonClaudeCustodyRefusal,
    message: string,
  ) => void;
  readonly now?: () => number;
  /** Defaults to {@link ACCOUNT_REVIEW}; tests pass a shorter one. */
  readonly accountReview?: AccountReviewTiming;
}

/** What a person can do about a refusal; finer than the reason a turn names. */
export type DaemonClaudeLoginProblem =
  /** Sign in to Claude. */
  | 'signed_out'
  /** Signed in, but this work can't run on that login. */
  | 'unsupported'
  /** Something could not be read just now: try again. */
  | 'unchecked';

class CustodyRefusedError extends Error {
  constructor(
    readonly reason: DaemonClaudeCustodyRefusal,
    readonly problem: DaemonClaudeLoginProblem,
    message: string,
  ) {
    super(message);
  }
}

/** The problem a refused check names; undefined for any other error. */
export const claudeLoginProblemOf = (
  error: unknown,
): DaemonClaudeLoginProblem | undefined =>
  error instanceof CustodyRefusedError ? error.problem : undefined;

const unsupported = (message: string): CustodyRefusedError =>
  new CustodyRefusedError('route_unsupported', 'unsupported', message);
const routeUnchecked = (message: string): CustodyRefusedError =>
  new CustodyRefusedError('route_unsupported', 'unchecked', message);
const signedOut = (message: string): CustodyRefusedError =>
  new CustodyRefusedError('native_auth', 'signed_out', message);
const loginUnchecked = (message: string): CustodyRefusedError =>
  new CustodyRefusedError('native_auth', 'unchecked', message);
/** Signing in again would not help: this host can't use what is there. */
const loginUnsupported = (message: string): CustodyRefusedError =>
  new CustodyRefusedError('native_auth', 'unsupported', message);
/** A Console login, an API key or a token is a login, but not one to use. */
const subscriptionOnly = (): CustodyRefusedError =>
  loginUnsupported('Only a Claude subscription login works here.');

/**
 * The refusal a failed check carries, in fixed text. Any other error is a
 * check that could not be made; its own text is dropped.
 */
export const custodyRefusalOf = (
  error: unknown,
): { readonly reason: DaemonClaudeCustodyRefusal; readonly message: string } =>
  error instanceof CustodyRefusedError
    ? error
    : loginUnchecked('The turn could not be checked.');

/**
 * The owner check after a spawn. The hooks that hold the worker's prompt back
 * give up after 5 seconds, so it must refuse well before they do.
 */
export const OWNER_AFTER_SPAWN_MS = 3_000;

const LOGIN_DENIED = 'This user cannot read the Claude login file.';
const RESTAGE =
  'The worker owner changed or was unknown at staging. Stage the worker again.';

/** Only fixed advice can cross into free-text worker and connector errors. */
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

const missing = (error: unknown): boolean =>
  isRecord(error) && error.code === 'ENOENT';

/** Whether anything is at `path`; throws when that can't be told. */
async function exists(path: string): Promise<boolean> {
  try {
    await lstat(path);
    return true;
  } catch (error) {
    if (missing(error)) return false;
    throw error;
  }
}

/** Settles with `work`, or rejects with the signal's reason once it fires. */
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

/** Whose work a turn is, and the Cloud account that sets its route. */
interface CustodyAccount {
  readonly owner: WorkOwner;
  /** `null`: this host is signed in to no Cloud account. */
  readonly record: CloudAccountRecord | null;
}

/** Whether this owner's work must run through a model gateway. */
async function requiresGateway(
  deps: DaemonClaudeTurnCustodyDeps,
  { owner, record }: CustodyAccount,
): Promise<boolean> {
  if (
    record
      ? cloudAccountMayRequireGateway(record, owner)
      : await readGatewayMarkerRequiresGateway(deps.dataRoot, owner, 'owner')
  )
    return true;
  return (
    owner.kind === 'personal' &&
    accountUsesDeviceModelGatewayRecord(record) &&
    (await readLocalDeviceGatewayOnlyMode(deps.secureDataRoot))
  );
}

/** The person's own work only: no organization's, and none of no known owner. */
function requirePersonalOwner(
  owner: Awaited<ReturnType<WorkOwnershipReader>>,
): WorkOwner {
  if (owner.kind === 'unknown')
    throw owner.unreadable
      ? routeUnchecked("The workspace's owner could not be read.")
      : unsupported('The workspace has no known owner.');
  // The turn would run as the person's own, with no organization policy
  // applied. The policy answer refuses it too, but it is asked earlier, and
  // the owner can change after it.
  if (owner.kind === 'organization')
    throw unsupported("An organization's work is not supported here.");
  return owner;
}

/** The workspace's work is the person's own, as its records say now. */
async function requirePersonalWork(
  deps: DaemonClaudeTurnCustodyDeps,
  workspaceId: string,
  work?: ClaudeWorkerSignInWork,
): Promise<WorkOwner> {
  if (work?.ownerChanged) throw unsupported(RESTAGE);
  const current = await deps.workOwnership(workspaceId);
  // A transient read still says to retry. Once resolved, only an owner
  // positively recorded at stage can authorize the original prompt.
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

/** No gateway may stand between this workspace and Claude's own login. */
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
    // An account whose policy Cloud never verified carries no gateway rule
    // either: its silence is not consent. A guest's never is verified.
    if (
      cloudAccountExecutionUnknownReason(read, owner) !== null ||
      isGuestCloudAccount(record) ||
      read.credentialRefused === true ||
      read.policyUnavailable === true
    )
      throw unsupported('The account that sets the model route is unverified.');
  }
  const account = { owner, record };
  if (await requiresGateway(deps, account))
    throw unsupported('This work requires a model gateway.');
  return account;
}

/** Known to choose neither who pays for Claude nor where it runs. */
const HARMLESS_ENV: ReadonlySet<string> = new Set([
  ...CLAUDE_WORKER_ROUTED_MODEL_ENV,
  'ANTHROPIC_MODEL',
  'ANTHROPIC_DEFAULT_FABLE_MODEL',
  'ANTHROPIC_LOG',
  'CLAUDE_CODE_USE_NATIVE_FILE_SEARCH',
  'CLAUDE_CODE_USE_POWERSHELL_TOOL',
]);
/** Known to choose one of them. */
const PROVIDER_ENV: ReadonlySet<string> = new Set([
  'ANTHROPIC_API_KEY',
  'ANTHROPIC_AUTH_TOKEN',
  'ANTHROPIC_BASE_URL',
  'ANTHROPIC_CUSTOM_HEADERS',
  'ANTHROPIC_UNIX_SOCKET',
  'CLAUDE_CODE_OAUTH_TOKEN',
  'CLAUDE_CODE_USE_ANTHROPIC_AWS',
  'CLAUDE_CODE_USE_BEDROCK',
  'CLAUDE_CODE_USE_FOUNDRY',
  'CLAUDE_CODE_USE_MANTLE',
  'CLAUDE_CODE_USE_VERTEX',
]);

/**
 * What in `env` may point Claude at another account, provider or endpoint:
 * a setting known to, or one of Claude's that neither list above names, which
 * can't be ruled out. The names come from the list a Claude worker never
 * inherits. That list also holds the network path and the clouds' own
 * settings, which choose no provider for Claude by themselves, so only
 * Claude's own count here. The shared credential check decides what counts as
 * a switched-on flag.
 */
function anotherLoginIn(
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
  return set.some((key) => PROVIDER_ENV.has(key)) ? 'provider' : 'unknown';
}

/**
 * No key or endpoint is set for Claude, in the daemon's environment or in the
 * Environments the workspace's agents use. The turn never gets one, but a user
 * who set one chose another account to pay, so the turn doesn't run on this.
 */
async function requireNoProviderKey(
  deps: DaemonClaudeTurnCustodyDeps,
  workspaceId: string,
  signal: AbortSignal,
): Promise<void> {
  let injected: Readonly<Record<string, string>>;
  let unmigrated: boolean;
  try {
    if (!deps.secureDataRoot) throw new Error('No secure folder.');
    // The app moves these older files when it runs; the daemon doesn't. Read
    // before the vault, so a move meanwhile is seen there.
    const older = await Promise.all(
      ['environments.json', 'user-environment.json'].map((name) =>
        exists(join(deps.dataRoot, name)),
      ),
    );
    unmigrated =
      older.includes(true) &&
      !(await exists(join(deps.secureDataRoot, 'environments.json')));
    await deps.userEnvironmentInjector.prime(signal);
    injected = deps.userEnvironmentInjector.inject({
      runtime: 'agent',
      workspaceId,
    });
  } catch {
    throw routeUnchecked("The workspace's environment is unreadable.");
  }
  if (unmigrated)
    throw unsupported("The workspace's environment is saved in an old format.");
  const found = [anotherLoginIn(deps.environment()), anotherLoginIn(injected)];
  if (
    found.includes('provider') ||
    // Another Claude profile, or a home folder that holds one.
    filled(injected.CLAUDE_CONFIG_DIR) ||
    filled(injected.HOME)
  )
    throw unsupported('A provider key or endpoint is set for Claude.');
  if (found.includes('unknown'))
    throw unsupported('An unsupported Claude setting is set.');
}

/** The daemon's own reads place the workspace on Claude's own login. */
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
    );
    if (!preferences)
      throw routeUnchecked('The preferences could not be read.');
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
    if (error instanceof ConnectorReadUncheckedError)
      throw routeUnchecked('The preferences could not be read.');
    if (error instanceof HelperConnectorReadRouteError)
      throw unsupported('The preferences do not select the Claude login.');
    throw routeUnchecked('The model route could not be checked.');
  }
}

/** The file also holds MCP server logins, so it can pass a few kilobytes. */
const LOGIN_FILE_MAX_BYTES = 1024 * 1024;
/** How long a login file caught half written gets before the second read. */
const LOGIN_FILE_RETRY_MS = 100;

const EVERYONE_WRITES = 0o002;
const STICKY = 0o1000;
/** As many links as Linux follows in one path. */
const LINKS_MAX = 40;

/**
 * The real path of `path`, once nobody else can lead it elsewhere: every
 * folder on the way is looked at, each link's own and those of what it names.
 * One that everyone may write to is refused unless it is sticky, as /tmp is.
 * There only an entry's owner can replace it, so it must be this user's or
 * root's.
 */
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

/**
 * Reads the login file only if it is this user's own: a regular file nobody
 * else owns or may write. A link is followed, as the CLI follows it, and the
 * file it names is checked and opened by its real path. Opening never waits
 * on a pipe.
 */
async function readLoginFile(
  path: string,
  signal: AbortSignal,
): Promise<string> {
  signal.throwIfAborted();
  const uid = process.getuid?.();
  const real = await requirePrivatePath(path, uid);
  // Whoever may write a folder can swap the file, or the link to it, after
  // this check. Group write is left alone: where each user has a private group
  // (Ubuntu), an ordinary folder has it.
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
    if (
      !stat.isFile() ||
      stat.uid !== uid ||
      (stat.mode & 0o022) !== 0 ||
      stat.size > LOGIN_FILE_MAX_BYTES
    )
      throw new Error('The login file is not private to this user.');
    // Bounded by what is read, not by the size it had a moment ago.
    const bytes = Buffer.alloc(LOGIN_FILE_MAX_BYTES + 1);
    let length = 0;
    while (length < bytes.length) {
      signal.throwIfAborted();
      const { bytesRead } = await file.read(
        bytes,
        length,
        bytes.length - length,
        null,
      );
      if (bytesRead === 0) break;
      length += bytesRead;
    }
    if (length > LOGIN_FILE_MAX_BYTES)
      throw new Error('The login file is too large.');
    return bytes.toString('utf8', 0, length);
  } finally {
    await file.close();
  }
}

/** The file's Claude login, or undefined where it holds none. */
async function readLogin(path: string, signal: AbortSignal): Promise<unknown> {
  const first = await readLoginFile(path, signal);
  let parsed: unknown;
  try {
    parsed = JSON.parse(first);
  } catch {
    // The CLI may be writing it: one more look, then it counts as unreadable.
    await delay(LOGIN_FILE_RETRY_MS, undefined, { signal });
    parsed = JSON.parse(await readLoginFile(path, signal));
  }
  return isRecord(parsed) ? parsed.claudeAiOauth : undefined;
}

/**
 * Refuses a login file the CLI could not start a turn on. An access token
 * past its hour is normal: the CLI renews it while its refresh token lives.
 */
async function requireLiveLoginFile(
  deps: DaemonClaudeTurnCustodyDeps,
  signal: AbortSignal,
): Promise<void> {
  if (deps.os !== 'linux')
    throw loginUnsupported('The daemon checks a Claude login on Linux only.');
  const env = deps.environment();
  // The turn's Claude process gets no config folder override, so another
  // profile's sign-in proves nothing about the one it will use.
  if (filled(env.CLAUDE_CONFIG_DIR))
    throw loginUnsupported('Claude uses another config folder on this host.');
  let oauth: unknown;
  try {
    oauth = await readLogin(
      join(env.HOME?.trim() || homedir(), '.claude', '.credentials.json'),
      signal,
    );
  } catch (error) {
    // The error's text is dropped: a parse error quotes the file.
    if (isRecord(error) && (error.code === 'EACCES' || error.code === 'EPERM'))
      throw loginUnsupported(LOGIN_DENIED);
    if (isReadFailure(error)) throw loginUnchecked(LOGIN_UNCHECKED);
    throw signedOut('The Claude login on this host is unreadable.');
  }
  const now = (deps.now ?? Date.now)();
  /** Whether an expiry has passed; an absent one never does. */
  const passed = (expiry: unknown): boolean => {
    if (expiry === undefined || expiry === null) return false;
    if (typeof expiry !== 'number' || !Number.isFinite(expiry))
      throw signedOut('The Claude login on this host is unreadable.');
    return expiry <= now;
  };
  if (!isRecord(oauth) || !filled(oauth.accessToken))
    throw signedOut('Claude is not signed in on this host.');
  if (
    passed(oauth.expiresAt) &&
    (!filled(oauth.refreshToken) || passed(oauth.refreshTokenExpiresAt))
  )
    throw signedOut('The Claude login on this host has expired.');
}

const LOGIN_UNCHECKED = 'The Claude login on this host could not be checked.';

/** Signed in, but not with a Claude subscription, or with a key beside it. */
const isOtherLogin = (status: CoreProviderAuthStatus): boolean =>
  status.probeFailed !== true &&
  status.authenticated &&
  (status.accountKind !== 'subscription' ||
    status.userSuppliedCredential === true);

/**
 * Whether work in a workspace would run on Claude's own login on this host,
 * read live. Each check returns, or throws an error whose text names no
 * credential, path or cause. The one copy of these rules: anything else that
 * needs them in `daemon` custody takes them from here.
 */
export interface DaemonClaudeLoginChecks {
  /** No key, endpoint, account proxy, AI Credits or gateway is in the way. */
  requireRoute(
    workspaceId: string,
    signal: AbortSignal,
    work?: ClaudeWorkerSignInWork,
  ): Promise<CustodyAccount>;
  /** The work is still the person's own; no account or login is read. */
  requirePersonalWork(workspaceId: string): Promise<void>;
  /** The login file alone, without starting a Claude process. */
  requireLoginFile(signal: AbortSignal): Promise<void>;
  /** The login file, then what `claude auth status` says of it. */
  requireLogin(signal: AbortSignal): Promise<void>;
}

/**
 * How long one status run may take, a second try included: less than its
 * callers wait ({@link TURN_CREDENTIAL_ATTEST_MS}), so they hear that the
 * check failed, not that their own time ran out.
 */
export const CLAUDE_STATUS_RUN_MS = 12_000;
/**
 * How old a run may be for another caller to join it. A later one starts its
 * own, so a stuck run costs only the callers that began with it.
 */
export const CLAUDE_STATUS_SHARE_MS = 2_000;

export function createDaemonClaudeLoginChecks(
  deps: DaemonClaudeTurnCustodyDeps,
): DaemonClaudeLoginChecks {
  type Status = Awaited<ReturnType<DaemonClaudeAuthStatusPort['probe']>>;
  interface StatusRun {
    readonly startedAt: number;
    readonly status: Promise<Status>;
    /** Ends the run, once no caller waits for it. */
    readonly abandoned: AbortController;
    callers: number;
  }
  let latest: StatusRun | undefined;
  const forget = (run: StatusRun): void => {
    if (latest === run) latest = undefined;
  };
  const startRun = (now: number): StatusRun => {
    const abandoned = new AbortController();
    const over = AbortSignal.any([
      abandoned.signal,
      AbortSignal.timeout(CLAUDE_STATUS_RUN_MS),
    ]);
    const run: StatusRun = {
      startedAt: now,
      status: untilAborted(deps.claudeStatus.probe({ signal: over }), over),
      abandoned,
      callers: 0,
    };
    void run.status.then(
      () => forget(run),
      () => forget(run),
    );
    return run;
  };
  /**
   * Callers that start together share one `claude auth status` run. It ends
   * when the last of them stops waiting, and nobody joins it after that.
   */
  const probe = async (signal: AbortSignal): Promise<Status> => {
    signal.throwIfAborted();
    const now = (deps.now ?? Date.now)();
    const age = latest ? now - latest.startedAt : -1;
    const joined =
      latest && age >= 0 && age < CLAUDE_STATUS_SHARE_MS ? latest : undefined;
    const run = joined ?? startRun(now);
    latest = run;
    run.callers += 1;
    try {
      return await untilAborted(run.status, signal);
    } finally {
      run.callers -= 1;
      if (run.callers === 0) {
        forget(run);
        // A run that has answered hears nothing of it.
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
      try {
        await requireLiveLoginFile(deps, signal);
      } catch (error) {
        // The file holds a subscription login only, so a person signed in some
        // other way has none there. Don't tell them to sign in.
        if (claudeLoginProblemOf(error) !== 'signed_out') throw error;
        if (filled(deps.environment().CLAUDE_CODE_OAUTH_TOKEN))
          throw subscriptionOnly();
        const other = await probe(signal).catch(() => undefined);
        throw other && isOtherLogin(other) ? subscriptionOnly() : error;
      }
      let status: Status;
      try {
        status = await probe(signal);
      } catch {
        throw loginUnchecked(LOGIN_UNCHECKED);
      }
      if (status.probeFailed === true) throw loginUnchecked(LOGIN_UNCHECKED);
      if (isOtherLogin(status)) throw subscriptionOnly();
      if (!status.authenticated)
        throw signedOut('Claude is not signed in on this host.');
    },
  };
}

/**
 * The same live checks for Claude work that starts without a turn's
 * attestation, right before it starts. Each settles within the time an
 * attestation gets, or as `signal` fires, and rejects only with an error that
 * {@link claudeLoginProblemOf} names. Work and turns that ask together share
 * one `claude auth status` run.
 */
export interface DaemonClaudeLoginGuard {
  ownerAtStage(
    projectId: string,
    signal: AbortSignal,
  ): Promise<WorkOwner | null>;
  recheckOwnerAfterSpawn(
    work: ClaudeWorkerSignInWork,
    signal: AbortSignal,
  ): Promise<void>;
  /**
   * What a chat turn's attestation checks: the workspace's work may run on
   * Claude's own login, and that login works. No workspace is refused.
   */
  requireWorker(
    work: ClaudeWorkerSignInWork,
    signal?: AbortSignal,
  ): Promise<void>;
  /** As a turn's bind: the route and the login file, starting no process. */
  recheckWorker(
    work: ClaudeWorkerSignInWork,
    signal?: AbortSignal,
  ): Promise<void>;
  /**
   * The read is the person's own work, and the login works. Its policy decides
   * the rest of the route. Returns a bounded owner check for the final post.
   */
  requireConnectorRead(
    work: DaemonConnectorReadWork,
    signal?: AbortSignal,
  ): Promise<() => Promise<void>>;
}

/** What {@link typeCustodyRefusals} needs of the custody that attests. */
export interface DaemonClaudeTurnGuard {
  /** Whether this binding was refused as `route_unsupported`. */
  unsupported(binding: WorkerAgentTurnCredentialBinding): boolean;
  /**
   * Starts `start`'s run only if a turn in the workspace is still allowed, and
   * calls the run's `revoke` if the account behind it stops allowing it.
   */
  bind(
    workspaceId: string,
    signal: AbortSignal,
    start: () => ReturnType<DaemonAgentWorker['bindTurn']>,
  ): ReturnType<DaemonAgentWorker['bindTurn']>;
}

interface AccountReviewTiming {
  /** The first wait before another read; it doubles, up to `maxRetryMs`. */
  readonly retryMs: number;
  readonly maxRetryMs: number;
  /** How long a run outlives an account that gives no answer. */
  readonly limitMs: number;
  /** How long the last read, once the limit has passed, may take. */
  readonly lastReadMs: number;
}
/** For a running turn whose Cloud account changed and can't be read since. */
const ACCOUNT_REVIEW: AccountReviewTiming = {
  retryMs: 250,
  maxRetryMs: 4_000,
  limitMs: 30_000,
  lastReadMs: 2_000,
};

function createTurnGuard(
  deps: DaemonClaudeTurnCustodyDeps,
  checks: DaemonClaudeLoginChecks,
  check: <T>(work: () => Promise<T>, signal: AbortSignal) => Promise<T>,
): Omit<DaemonClaudeTurnGuard, 'unsupported'> {
  /**
   * Only a sign-out, another account, a refused credential or a gateway that
   * is now required ends a running turn. Every other notice leaves it alone.
   */
  const verdictOn = async (
    started: CustodyAccount,
  ): Promise<'keep' | 'stop' | 'unreadable'> => {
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
    if (await requiresGateway(deps, { owner: started.owner, record }))
      return 'stop';
    // Cloud sent a newer policy the daemon couldn't save: this record is the
    // old one, and can't say whether a gateway is required now.
    return read.kind === 'ok' && read.policyUnavailable === true
      ? 'unreadable'
      : 'keep';
  };

  /**
   * Reviews one run after each account notice. An account that can't be read
   * is read again until it answers. Once the limit, from the first notice left
   * unanswered, has passed, one last short read decides: the run is stopped
   * unless the account then allows it. A newer notice replaces a review still
   * going, whose read may hang or predate the change, but never the last read:
   * notices that keep coming can't put the end off.
   */
  const reviewer = (
    started: CustodyAccount,
    run: { revoke(): unknown },
    ended: AbortSignal,
  ): (() => Promise<void>) => {
    const timing = deps.accountReview ?? ACCOUNT_REVIEW;
    let limit: AbortSignal | undefined;
    let newest: AbortController | undefined;
    let deciding = false;
    let missed = false;
    const verdictWithin = (signal: AbortSignal): ReturnType<typeof verdictOn> =>
      untilAborted(verdictOn(started), signal).catch(
        () => 'unreadable' as const,
      );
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
      // A change during the last read, which may have predated it.
      else if (missed) await review();
    };
    return review;
  };

  return {
    async bind(workspaceId, signal, start) {
      let noticed = false;
      let review: (() => Promise<void>) | undefined;
      const ended = new AbortController();
      // Listening before the checks: a change during them, or while the host
      // prepares the run, is reviewed once there is a run to stop.
      const unsubscribe = deps.cloudAccount()?.onAccountChanged(() => {
        noticed = true;
        void review?.();
      });
      const end = (): void => {
        ended.abort();
        unsubscribe?.();
      };
      let run: Awaited<ReturnType<DaemonAgentWorker['bindTurn']>>;
      try {
        const started = await check(
          async () => {
            const account = await checks.requireRoute(workspaceId, signal);
            await checks.requireLoginFile(signal);
            return account;
          },
          AbortSignal.any([
            signal,
            AbortSignal.timeout(TURN_CREDENTIAL_ATTEST_MS),
          ]),
        );
        const bound = await start();
        try {
          // The work can become an organization's while the host prepares the
          // run. Nothing is spent yet, so the run can still be taken back.
          await check(
            () => checks.requirePersonalWork(workspaceId),
            AbortSignal.any([
              signal,
              AbortSignal.timeout(TURN_CREDENTIAL_ATTEST_MS),
            ]),
          );
        } catch (error) {
          void bound.result.catch(() => undefined);
          bound.revoke();
          throw error;
        }
        run = bound;
        review = reviewer(started, run, ended.signal);
      } catch (error) {
        end();
        throw error;
      }
      void run.result.catch(() => undefined).finally(end);
      if (noticed) void review();
      return run;
    },
  };
}

/** The daemon's own custody of Claude's login: its answers, and its guards. */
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
  const unsupportedBindings = new WeakSet<WorkerAgentTurnCredentialBinding>();

  /**
   * Runs `work` within `signal`, and rejects typed. A refusal is reported
   * once; so is a check the deadline cut short, but not one a cancel did.
   */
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

  const attest = async (
    { binding }: AgentHostRequestOf<'owner.turnCredential.attest'>,
    signal: AbortSignal,
  ): Promise<AgentHostResultOf<'owner.turnCredential.attest'>> => {
    try {
      await check(async () => {
        if (binding.provider !== 'claude' || binding.route !== 'native')
          throw unsupported("Only Claude's own login is supported here.");
        await checks.requireRoute(binding.scope.workspaceId, signal);
        await checks.requireLogin(signal);
      }, signal);
    } catch (error) {
      const { reason, message } = custodyRefusalOf(error);
      if (reason === 'route_unsupported') unsupportedBindings.add(binding);
      return { status: 'failure', message: `${reason}: ${message}` };
    }
    return {
      status: 'turnCredential.attested',
      attestation: {
        attestationId: randomUUID(),
        binding,
        profile: 'default',
      },
    };
  };

  const guard = (
    subject: 'worker' | 'connector read',
    signal: AbortSignal | undefined,
    requirement: (bounded: AbortSignal) => Promise<void>,
    limitMs = TURN_CREDENTIAL_ATTEST_MS,
  ): Promise<void> => {
    const limit = AbortSignal.timeout(limitMs);
    const bounded = signal ? AbortSignal.any([signal, limit]) : limit;
    return check(() => requirement(bounded), bounded, subject);
  };
  const requireWorkerRoute = async (
    work: ClaudeWorkerSignInWork,
    signal: AbortSignal,
  ): Promise<void> => {
    if (work.projectId === undefined)
      throw unsupported('The worker belongs to no workspace.');
    await checks.requireRoute(work.projectId, signal, work);
  };
  /** As its request says, and as the records of a workspace it names say. */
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
      recheckWorker: (work, signal) =>
        guard('worker', signal, async (bounded) => {
          await requireWorkerRoute(work, bounded);
          await checks.requireLoginFile(bounded);
        }),
      async requireConnectorRead(work, signal) {
        await guard('connector read', signal, async (bounded) => {
          await requireOwnRead(work);
          await checks.requireLogin(bounded);
          // That can take seconds, and the owner can change meanwhile.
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
      ...createTurnGuard(deps, checks, check),
      unsupported: (binding) => unsupportedBindings.has(binding),
    },
  };
}

/**
 * The turn credentials of a `daemon` custody host. They name an unsupported
 * route as such (the wire's refusal carries only a message), and hold each
 * run to its guard for as long as it lives.
 */
export function typeCustodyRefusals(
  credentials: DaemonTurnCredentials,
  turns: DaemonClaudeTurnGuard,
): DaemonTurnCredentials {
  return {
    ...credentials,
    async attest(binding, options) {
      const outcome = await credentials.attest(binding, options);
      return !outcome.ok && turns.unsupported(binding)
        ? { ok: false, reason: 'route_unsupported' }
        : outcome;
    },
    // Inside the credentials' own wrap: they check the binding first, and drop
    // the attestation when the guard refuses.
    wrap: (worker) =>
      credentials.wrap({
        ...worker,
        bindTurn: (params, attempt, signal, sink) =>
          turns.bind(params.scope.workspaceId, signal, () =>
            worker.bindTurn(params, attempt, signal, sink),
          ),
      }),
  };
}
