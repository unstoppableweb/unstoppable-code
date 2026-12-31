import { randomUUID } from 'node:crypto';
import { withProviderConnectionAttempt } from '../lib/provider-connection-events';
import { revokeDelegationLifecycle } from '@canopy/core-runtime/node/agent/session';
import { stripVTControlCharacters } from 'node:util';
import { classifyError } from '@canopy/protocol/app-errors';
import type {
  CursorAccount,
  CursorAccountIntent,
  CursorConnectionStatus,
} from '@canopy/desktop-shared/types';
import type { CursorRuntimeTarget } from '@canopy/desktop-shared/lib/cursor-runtime-targets';
import {
  getCursorRuntimeRootDir,
  getCursorRuntimeStateDir,
} from '../lib/paths';
import { updatePreferencesFile } from '../lib/preferences-store';
import { logMainProcessWarn } from '../lib/main-process-logging';
import type { ProviderAccountConnectSource } from '../auth/provider-auth-state';
import { isProviderSignInLink } from '@canopy/desktop-shared/lib/provider-sign-in-links';
import {
  assertCursorSignInReachable,
  cursorSignInLinkOpener,
  type CursorSignInOptions,
} from './sign-in-link';
import { getEnhancedEnv } from '../pipelines/config-paths';
import {
  CursorRuntimeInstaller,
  type CursorRuntimeArtifact,
  type CursorLaunch,
} from './runtime-installer';
import {
  getCursorRuntimeArtifact,
  getCursorRuntimeTargetForHost,
  CURSOR_RUNTIME_VERSION,
} from '@canopy/desktop-shared/node/cursor/runtime-metadata';
import {
  prepareCursorRuntimeEnvironment,
  type CursorRuntimeEnvironmentOptions,
} from '@canopy/desktop-shared/node/cursor/runtime-environment';
import { runCursorRuntimeCommand } from '@canopy/desktop-shared/node/cursor/runtime-process';
import { cursorStatusHidesExpiredLogin } from '@canopy/core-platform/cursor-credentials';
import { isRecord } from '../lib/type-guards';
import {
  beginCursorSignInObservation,
  isCursorSignInObservationCurrent,
  peekCursorSignInRequired,
  recordCursorSignIn,
  settleCursorSignIn,
} from './sign-in-state';
import { cursorConnectionStatus } from './runtime-status';
import {
  beginDaemonOwnedTransition,
  supersedeQueuedDaemonOwnedTurnOff,
} from '../lib/preference-outbox';
import {
  CursorDaemonRefusal,
  CursorDaemonUnavailableError,
  cancelCursorSetupOnDaemon,
  instructCursorConnectionOnDaemon,
  queryCursorConnectionOnDaemon,
} from './daemon-cursor-route';

const UNSUPPORTED_DEVICE = 'Cursor setup is not available on this device.';

function artifactForRuntime(): CursorRuntimeArtifact {
  const artifact = getCursorRuntimeArtifact();
  if (!artifact) throw new Error(UNSUPPORTED_DEVICE);
  if (
    typeof __CANOPY_E2E__ !== 'undefined' &&
    __CANOPY_E2E__ &&
    process.env.CANOPY_E2E_CURSOR_RUNTIME
  ) {
    const value: unknown = JSON.parse(process.env.CANOPY_E2E_CURSOR_RUNTIME);
    if (
      typeof value === 'object' &&
      value !== null &&
      'url' in value &&
      typeof value.url === 'string' &&
      'sha256' in value &&
      typeof value.sha256 === 'string' &&
      /^[a-f0-9]{64}$/.test(value.sha256) &&
      'filesSha256' in value &&
      typeof value.filesSha256 === 'string' &&
      /^[a-f0-9]{64}$/.test(value.filesSha256) &&
      'archiveBytes' in value &&
      typeof value.archiveBytes === 'number' &&
      Number.isSafeInteger(value.archiveBytes) &&
      value.archiveBytes > 0 &&
      value.archiveBytes < 1024 * 1024
    )
      return {
        version: artifact.version,
        url: value.url,
        sha256: value.sha256,
        filesSha256: value.filesSha256,
        archiveBytes: value.archiveBytes,
      };
    throw new Error('Invalid Cursor runtime test fixture.');
  }
  return artifact;
}
function runtime(): {
  installer: CursorRuntimeInstaller;
  target: CursorRuntimeTarget;
} {
  const target = getCursorRuntimeTargetForHost();
  if (!target) throw new Error(UNSUPPORTED_DEVICE);
  return {
    target,
    installer: new CursorRuntimeInstaller({
      root: getCursorRuntimeRootDir(),
      artifact: artifactForRuntime(),
      target,
      allowLoopback: typeof __CANOPY_E2E__ !== 'undefined' && __CANOPY_E2E__,
    }),
  };
}
type RuntimeEnvironmentScope = Exclude<
  NonNullable<Parameters<typeof getEnhancedEnv>[0]>['environment'],
  false | undefined
>;

export function cursorBaseEnvironment(
  environment?: RuntimeEnvironmentScope,
): NodeJS.ProcessEnv {
  return getEnhancedEnv({
    includeCanopySecrets: false,
    environment: environment ?? false,
  });
}

export async function getManagedCursorRuntime(
  signal: AbortSignal,
  environment?: RuntimeEnvironmentScope,
  options?: CursorRuntimeEnvironmentOptions,
): Promise<{
  launch: CursorLaunch;
  env: NodeJS.ProcessEnv;
  target: CursorRuntimeTarget;
}> {
  const { installer, target } = runtime();
  const launch = await installer.verify(signal);
  const env = await prepareCursorRuntimeEnvironment(
    getCursorRuntimeStateDir(),
    cursorBaseEnvironment(environment),
    process.platform,
    options,
  );
  return { launch, env, target };
}
export type { CursorSignInOptions } from './sign-in-link';

export async function connectCursor(
  signal: AbortSignal,
  progress: (status: CursorConnectionStatus) => void,
  options: CursorSignInOptions = {},
): Promise<CursorConnectionStatus> {
  return withProviderConnectionAttempt('cursor', 'native_login', signal, () =>
    connectCursorImpl(signal, progress, options),
  );
}

async function clearCursorAgentPath(): Promise<void> {
  try {
    await updatePreferencesFile(() => ({ cursorAgentPath: '' }));
  } catch (error) {
    logMainProcessWarn(
      '[cursor] Clearing the custom Cursor path failed',
      error,
    );
  }
}

async function cancelCursorSetup(setupId: string): Promise<void> {
  await cancelCursorSetupOnDaemon(setupId);
}

async function connectCursorImpl(
  signal: AbortSignal,
  progress: (status: CursorConnectionStatus) => void,
  options: CursorSignInOptions,
): Promise<CursorConnectionStatus> {
  const { installer } = runtime();
  const status: CursorConnectionStatus = {
    supported: true,
    installed: false,
    enabled: false,
    version: CURSOR_RUNTIME_VERSION,
    phase: 'downloading',
    archiveBytes: artifactForRuntime().archiveBytes,
  };
  signal.throwIfAborted();
  const endTransition = await beginDaemonOwnedTransition('cursorEnabled');
  const setupId = randomUUID();
  let reserveSent = false;
  let enabled = false;
  let enableUnconfirmed = false;
  let cancelSent: Promise<void> | undefined;
  const releaseSetup = (): Promise<void> =>
    (cancelSent ??= cancelCursorSetup(setupId).catch((error) => {
      logMainProcessWarn(
        '[cursor] Cancelling Cursor setup reservation failed',
        error,
      );
    }));
  const onAbort = (): void => {
    void releaseSetup();
  };
  signal.addEventListener('abort', onAbort, { once: true });
  try {
    reserveSent = true;
    try {
      await instructCursorConnectionOnDaemon(
        'core.cursor.connection.setup.reserve',
        { setupId },
        { signal },
      );
    } catch (error) {
      if (
        error instanceof CursorDaemonUnavailableError ||
        error instanceof CursorDaemonRefusal
      )
        reserveSent = false;
      throw error;
    }
    const launch = await installer.install(signal, (phase, percent) =>
      progress({ ...status, phase, percent }),
    );
    signal.throwIfAborted();
    const env = await prepareCursorRuntimeEnvironment(
      getCursorRuntimeStateDir(),
      cursorBaseEnvironment(),
    );
    await verifyInstalledVersion(launch, env, signal);
    invalidateCursorAccountCache();
    const generation = accountGeneration;
    let signIn = await readCursorSignIn(launch, env, signal);
    if (signIn.state !== 'signed-in') {
      assertCursorSignInReachable(options);
      const signingIn: CursorConnectionStatus = {
        ...status,
        installed: true,
        phase: 'signing-in',
      };
      progress(signingIn);
      await signInWithBrowser(
        launch,
        env,
        signal,
        cursorSignInLinkOpener(options, (signInUrl) =>
          progress({ ...signingIn, signInUrl }),
        ),
      );
      signIn = await readCursorSignIn(launch, env, signal);
      if (signIn.state !== 'signed-in')
        throw signInDidNotFinish(
          'Cursor sign-in did not finish. Try connecting again.',
        );
    }
    signal.throwIfAborted();
    try {
      await instructCursorConnectionOnDaemon(
        'core.cursor.connection.enable',
        { setupId },
        { signal },
      );
    } catch (error) {
      enableUnconfirmed = !(
        error instanceof CursorDaemonUnavailableError ||
        error instanceof CursorDaemonRefusal
      );
      throw error;
    }
    enabled = true;
    signal.removeEventListener('abort', onAbort);
    if (signal.aborted) {
      await cancelSent;
      await instructCursorConnectionOnDaemon(
        'core.cursor.connection.disconnect',
        {},
        { bypassLatch: true },
      ).catch((error) => {
        logMainProcessWarn(
          '[cursor] Rolling back Cursor enable after abort failed',
          error,
        );
      });
      signal.throwIfAborted();
    }
    await supersedeQueuedDaemonOwnedTurnOff('cursorEnabled');
    await clearCursorAgentPath();
    const connected: CursorConnectionStatus = {
      ...status,
      installed: true,
      enabled: true,
      phase: 'connected',
      account: signIn.account,
    };
    if (generation === accountGeneration) {
      accountGeneration += 1;
      recordCursorSignIn(false);
      cachedAccount = { account: signIn.account, readAt: Date.now() };
      confirmCursorAccount(signIn.account, 'in_app');
    }
    progress(connected);
    return connected;
  } finally {
    signal.removeEventListener('abort', onAbort);
    try {
      await settleCursorSetup();
    } finally {
      endTransition();
    }
  }

  async function settleCursorSetup(): Promise<void> {
    if (!enabled && (reserveSent || cancelSent !== undefined)) {
      await releaseSetup();
    }
    if (enableUnconfirmed) {
      await instructCursorConnectionOnDaemon(
        'core.cursor.connection.disconnect',
        {},
        { bypassLatch: true },
      ).catch((error: unknown) => {
        logMainProcessWarn(
          '[cursor] Turning Cursor off after an unconfirmed enable failed',
          error,
        );
      });
    }
  }
}

const VERSION_PROBE_TIMEOUTS_MS = [10_000, 30_000] as const;

async function verifyInstalledVersion(
  launch: CursorLaunch,
  env: NodeJS.ProcessEnv,
  signal: AbortSignal,
): Promise<void> {
  const message =
    'Cursor runtime version verification failed. Try connecting again.';
  const launchFailed = (): Error =>
    classifyError(new Error(message), 'external.sign_in_launch_failed');
  let version: { code: number | null; stdout: string } | undefined;
  for (const timeoutMs of VERSION_PROBE_TIMEOUTS_MS) {
    const probe = AbortSignal.timeout(timeoutMs);
    try {
      version = await runCursorRuntimeCommand(
        launch,
        ['--version'],
        env,
        AbortSignal.any([signal, probe]),
      );
      break;
    } catch (error) {
      if (signal.aborted) throw error;
      if (!probe.aborted) throw launchFailed();
    }
  }
  if (!version) throw launchFailed();
  if (version.code !== 0)
    throw classifyError(new Error(message), 'external.sign_in_launch_failed');
  if (version.stdout.trim() !== CURSOR_RUNTIME_VERSION)
    throw new Error(message);
}

type CursorSignIn =
  | { state: 'signed-in'; account: CursorAccount }
  | { state: 'signed-out'; account: null }
  | { state: 'unknown'; account: null };

function parseCursorSignIn(result: {
  code: number | null;
  stdout: string;
}): CursorSignIn {
  if (result.code !== 0) return { state: 'unknown', account: null };
  let value: unknown;
  try {
    value = JSON.parse(result.stdout);
  } catch {
    return { state: 'unknown', account: null };
  }
  if (
    typeof value !== 'object' ||
    value === null ||
    !('isAuthenticated' in value) ||
    typeof value.isAuthenticated !== 'boolean'
  )
    return { state: 'unknown', account: null };
  if (!value.isAuthenticated) return { state: 'signed-out', account: null };
  const info: unknown = 'userInfo' in value ? value.userInfo : undefined;
  const raw =
    typeof info === 'object' &&
    info !== null &&
    'email' in info &&
    typeof info.email === 'string'
      ? info.email.trim()
      : '';
  const email =
    raw.length <= MAX_ACCOUNT_EMAIL_LENGTH && ACCOUNT_EMAIL_PATTERN.test(raw)
      ? raw
      : '';
  return { state: 'signed-in', account: { email } };
}

async function readCursorSignIn(
  launch: CursorLaunch,
  env: NodeJS.ProcessEnv,
  signal: AbortSignal,
): Promise<CursorSignIn> {
  const result = await runCursorRuntimeCommand(
    launch,
    ['status', '--format', 'json'],
    env,
    AbortSignal.any([signal, AbortSignal.timeout(20_000)]),
  );
  const signIn = parseCursorSignIn(result);
  if (signIn.state !== 'signed-in') return signIn;
  const status: unknown = JSON.parse(result.stdout);
  return isRecord(status) &&
    (await cursorStatusHidesExpiredLogin(status, env, signal))
    ? { state: 'signed-out', account: null }
    : signIn;
}

const LOGIN_TIMEOUT_MS = 5 * 60_000;

async function signInWithBrowser(
  launch: CursorLaunch,
  env: NodeJS.ProcessEnv,
  signal: AbortSignal,
  openUrl: (url: string) => Promise<void>,
): Promise<void> {
  let opened = false;
  let openFailed = false;
  let opening: Promise<void> | undefined;
  const loginAbort = new AbortController();
  const deadline = AbortSignal.timeout(LOGIN_TIMEOUT_MS);
  const login = runCursorRuntimeCommand(
    launch,
    ['login'],
    env,
    AbortSignal.any([signal, deadline, loginAbort.signal]),
    (output) => {
      if (opened || signal.aborted) return;
      const match = stripVTControlCharacters(output).match(
        /https:\/\/cursor\.com\/[^\s]+(?=\s)/,
      );
      if (!match) return;
      const url = new URL(match[0]);
      if (!isProviderSignInLink('cursor', url.href)) return;
      opened = true;
      opening = openUrl(url.href).catch(() => {
        openFailed = true;
        loginAbort.abort();
      });
    },
  );
  const result = await login.catch(async (error: unknown): Promise<never> => {
    await opening;
    if (signal.aborted && !isTimeout(signal.reason)) throw error;
    if (openFailed) throw browserUnavailable();
    if (deadline.aborted || signal.aborted)
      throw classifyError(
        new Error('Cursor sign-in timed out. Try connecting again.'),
        'external.sign_in_timed_out',
      );
    if (isSystemError(error))
      throw classifyError(
        new Error('Cursor sign-in could not start. Try connecting again.'),
        'external.sign_in_launch_failed',
      );
    throw error;
  });
  await opening;
  if (openFailed) throw browserUnavailable();
  if (result.code !== 0)
    throw signInDidNotFinish(
      'Cursor sign-in did not finish. Try connecting again.',
    );
}

function isTimeout(reason: unknown): boolean {
  return reason instanceof DOMException && reason.name === 'TimeoutError';
}

function isSystemError(error: unknown): boolean {
  return (
    error instanceof Error &&
    'code' in error &&
    typeof error.code === 'string' &&
    /^E[A-Z]+$/.test(error.code)
  );
}

function browserUnavailable(): Error {
  return classifyError(
    new Error(
      'Could not open the browser for Cursor sign-in. Try connecting again.',
    ),
    'external.browser_unavailable',
  );
}

function signInDidNotFinish(message: string): Error {
  return classifyError(new Error(message), 'external.sign_in_incomplete');
}

const MAX_ACCOUNT_EMAIL_LENGTH = 254;
const ACCOUNT_EMAIL_PATTERN = new RegExp(
  '^[^\\s@\\p{C}]+@[^\\s@\\p{C}]+\\.[^\\s@\\p{C}]+$',
  'u',
);
const ACCOUNT_CACHE_MS = 5 * 60_000;
let cachedAccount:
  | { account: CursorAccount | null; readAt: number }
  | undefined;
let accountGeneration = 0;

export interface ConfirmedCursorAccountEvent {
  connectSource: ProviderAccountConnectSource;
}

type ConfirmedCursorAccountListener = (
  event: ConfirmedCursorAccountEvent,
) => void;

const confirmedAccountListeners = new Set<ConfirmedCursorAccountListener>();
let confirmedAccountEmail: string | null | undefined;

export function subscribeConfirmedCursorAccount(
  listener: ConfirmedCursorAccountListener,
): () => void {
  confirmedAccountListeners.add(listener);
  return (): void => {
    confirmedAccountListeners.delete(listener);
  };
}

function confirmCursorAccount(
  account: CursorAccount | null,
  via: 'in_app' | 'read',
): void {
  const previous = confirmedAccountEmail;
  confirmedAccountEmail = account?.email ?? null;
  if (!account || previous === account.email) return;
  const event: ConfirmedCursorAccountEvent = {
    connectSource:
      via === 'in_app'
        ? 'in_app'
        : previous === undefined
          ? 'at_startup'
          : 'external_change',
  };
  for (const listener of Array.from(confirmedAccountListeners)) {
    try {
      listener(event);
    } catch (error) {
      logMainProcessWarn('[cursor] Account listener failed', error);
    }
  }
}

export function peekCursorAccount(): CursorAccount | null | undefined {
  return cachedAccount && Date.now() - cachedAccount.readAt < ACCOUNT_CACHE_MS
    ? cachedAccount.account
    : undefined;
}

export function getCursorAccountGeneration(): number {
  return accountGeneration;
}

export function forgetCachedCursorAccount(signedOutOnly: boolean): void {
  if (!signedOutOnly || cachedAccount?.account === null)
    cachedAccount = undefined;
}

export function invalidateCursorAccountCache(): void {
  cachedAccount = undefined;
  accountGeneration += 1;
}

const DAEMON_ACCOUNT_READ_TIMEOUT_MS = 65_000;

export async function readCursorAccount(
  signal: AbortSignal,
  options: { readonly fresh?: boolean } = {},
): Promise<CursorAccount | null> {
  if (
    options.fresh !== true &&
    cachedAccount &&
    Date.now() - cachedAccount.readAt < ACCOUNT_CACHE_MS
  )
    return cachedAccount.account;
  const generation = accountGeneration;
  const observation = beginCursorSignInObservation();
  const result = await queryCursorConnectionOnDaemon(
    'core.cursor.connection.account.get',
    {},
    signal,
    { timeoutMs: DAEMON_ACCOUNT_READ_TIMEOUT_MS },
  );
  const account =
    result.account !== null &&
    !result.account.email &&
    peekCursorSignInRequired()
      ? null
      : result.account;
  if (
    generation === accountGeneration &&
    isCursorSignInObservationCurrent(observation)
  ) {
    cachedAccount = { account, readAt: Date.now() };
    if (result.account === null) settleCursorSignIn(observation, true);
    else if (result.account.email) settleCursorSignIn(observation, false);
    confirmCursorAccount(account, 'read');
  }
  return account;
}

async function revokeCursorDelegations(): Promise<void> {
  try {
    await revokeDelegationLifecycle('cursor');
  } catch (error) {
    logMainProcessWarn(
      '[cursor] Delegation revocation failed; continuing account transition',
      error,
    );
  }
}

export async function changeCursorAccount(
  signal: AbortSignal,
  progress: (status: CursorConnectionStatus) => void,
  intent: CursorAccountIntent,
  onBeforeChange: () => Promise<void> = (): Promise<void> => Promise.resolve(),
  options: CursorSignInOptions = {},
): Promise<CursorConnectionStatus> {
  return withProviderConnectionAttempt('cursor', 'native_login', signal, () =>
    changeCursorAccountImpl(signal, progress, intent, onBeforeChange, options),
  );
}

async function changeCursorAccountImpl(
  signal: AbortSignal,
  progress: (status: CursorConnectionStatus) => void,
  intent: CursorAccountIntent,
  onBeforeChange: () => Promise<void>,
  options: CursorSignInOptions,
): Promise<CursorConnectionStatus> {
  assertCursorSignInReachable(options);
  const base = await cursorConnectionStatus();
  if (!base.enabled || !base.installed)
    throw new Error('Connect Cursor before changing its account.');
  const changeId = randomUUID();
  let reserveSent = false;
  try {
    reserveSent = true;
    try {
      await instructCursorConnectionOnDaemon(
        'core.cursor.connection.accountChange.reserve',
        { changeId },
        { signal },
      );
    } catch (error) {
      if (
        error instanceof CursorDaemonUnavailableError ||
        error instanceof CursorDaemonRefusal
      )
        reserveSent = false;
      throw error;
    }
    const { launch, env } = await getManagedCursorRuntime(signal);
    const current = await readCursorSignIn(launch, env, signal);
    if (current.state === 'unknown')
      throw new Error('Could not check the Cursor sign-in. Try again.');
    if (intent === 'sign-in' && current.state === 'signed-in')
      throw new Error('Cursor is already signed in. Try Change account.');
    await onBeforeChange();
    invalidateCursorAccountCache();
    await revokeCursorDelegations();
    const generation = accountGeneration;
    const status: CursorConnectionStatus = { ...base, phase: 'signing-in' };
    if (current.state === 'signed-in') {
      progress({ ...base, phase: 'signing-out' });
      const signedOut = await runCursorRuntimeCommand(
        launch,
        ['logout'],
        env,
        AbortSignal.any([signal, AbortSignal.timeout(30_000)]),
      );
      if (signedOut.code !== 0)
        throw new Error('Could not sign out of Cursor. Try again.');
    }
    progress(status);
    await signInWithBrowser(
      launch,
      env,
      signal,
      cursorSignInLinkOpener(options, (signInUrl) =>
        progress({ ...status, signInUrl }),
      ),
    );
    const signIn = await readCursorSignIn(launch, env, signal);
    if (signIn.state !== 'signed-in')
      throw signInDidNotFinish('Cursor sign-in did not finish. Try again.');
    signal.throwIfAborted();
    const connected: CursorConnectionStatus = {
      ...status,
      phase: 'connected',
      account: signIn.account,
    };
    if (generation === accountGeneration) {
      accountGeneration += 1;
      recordCursorSignIn(false);
      cachedAccount = { account: signIn.account, readAt: Date.now() };
      confirmCursorAccount(signIn.account, 'in_app');
    }
    progress(connected);
    return connected;
  } finally {
    if (reserveSent) {
      await instructCursorConnectionOnDaemon(
        'core.cursor.connection.accountChange.release',
        { changeId },
        { bypassLatch: true },
      ).catch((error) => {
        logMainProcessWarn(
          '[cursor] Releasing Cursor account-change reservation failed',
          error,
        );
      });
    }
  }
}
export async function disconnectCursor(): Promise<void> {
  invalidateCursorAccountCache();
  confirmedAccountEmail = null;
  await revokeCursorDelegations();
  await instructCursorConnectionOnDaemon(
    'core.cursor.connection.disconnect',
    {},
  );
  await supersedeQueuedDaemonOwnedTurnOff('cursorEnabled');
  await clearCursorAgentPath();
}
