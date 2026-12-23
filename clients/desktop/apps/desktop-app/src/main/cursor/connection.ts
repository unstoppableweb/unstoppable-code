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
import { openExternalGuarded } from '../lib/open-external';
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

// One message for one condition: `runtime()` runs before the artifact read on
// every Connect path, so a second wording here would never reach a user.
const UNSUPPORTED_DEVICE = 'Cursor setup is not available on this device.';

function artifactForRuntime(): CursorRuntimeArtifact {
  const artifact = getCursorRuntimeArtifact();
  if (!artifact) throw new Error(UNSUPPORTED_DEVICE);
  // Compiled out of production. Tests use a local archive with its own pinned digests.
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
// A fresh installer per call: the installer's own single-flight only dedupes
// within one instance, and production concurrency is bounded by the IPC layer's
// `active` guard in ipc/cursor-connection.ts.
function runtime(): {
  installer: CursorRuntimeInstaller;
  target: CursorRuntimeTarget;
} {
  // Resolved once here so callers that also need the target share this guard
  // rather than repeating a throw that could never fire.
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

/**
 * The only way to build a Cursor child environment. Canopy-managed secrets
 * never enter it; user-configured runtime variables enter only when a caller
 * names the scope that owns them.
 */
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

/**
 * The managed runtime replaces any custom approval-check path. That key stays
 * main-owned (core-daemon owns `cursorEnabled` only), and the connection
 * transition has already committed on the daemon, so a failed cleanup is
 * logged rather than thrown.
 */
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
  // From before reserve until this setup settles, no Disconnect an earlier
  // version queued is sent, and one already sent has settled: it can never
  // land after this setup's enable.
  const endTransition = await beginDaemonOwnedTransition('cursorEnabled');
  const setupId = randomUUID();
  // Set before `setup.reserve` is sent: a reply lost after the send may still
  // have committed the reservation, so cleanup cancels this setup whenever
  // reserve was sent and enable was not confirmed. A cancel for a setup the
  // daemon never reserved is only remembered there.
  let reserveSent = false;
  let enabled = false;
  // enable was sent and not refused, but not confirmed either: it may have
  // committed on a daemon that restarted before replying and so forgot this
  // setup, which a cancel alone can no longer roll back.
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
    // core-daemon admits and reserves the setup and sets `cursorEnabled: false`
    // before main installs or signs in (RC-10 / CAN-9909).
    reserveSent = true;
    try {
      await instructCursorConnectionOnDaemon(
        'core.cursor.connection.setup.reserve',
        { setupId },
        { signal },
      );
    } catch (error) {
      // Nothing was sent, or the daemon answered with a refusal: there is no
      // reservation to release.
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
    // The vendor CLI never receives Canopy-managed secrets or user-configured
    // runtime variables; it only needs the managed PATH and the private overlay.
    const env = await prepareCursorRuntimeEnvironment(
      getCursorRuntimeStateDir(),
      cursorBaseEnvironment(),
    );
    await verifyInstalledVersion(launch, env, signal);
    // Setup replaces whoever was signed in, so no read that began before it may
    // commit afterwards.
    invalidateCursorAccountCache();
    const generation = accountGeneration;
    let signIn = await readCursorSignIn(launch, env, signal);
    // Setup signs in whenever the runtime is not already signed in. An unknown
    // read is treated the same way here: `login` on a live session is harmless,
    // unlike the sign-out an account change would run.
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
      // `login` exiting cleanly is not proof of a session; require the CLI to
      // report authentication before this app records the runtime as connected.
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
    // The completion boundary: a cancel from here on finds a finished setup,
    // so nothing may roll this enable back behind a successful result.
    signal.removeEventListener('abort', onAbort);
    if (signal.aborted) {
      // Cancelled before enable's reply: settle the cancel, turn Cursor off
      // and report the cancellation, never success.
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
    // Only a committed enable is newer than a Disconnect an earlier version
    // queued; a setup that fails leaves that Disconnect queued.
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
      // A new generation for the new sign-in: work that started under the
      // expired login, such as a turn's late refusal, can't revoke it.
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

/** The version probe's tries: a cold first launch, then one longer retry. */
const VERSION_PROBE_TIMEOUTS_MS = [10_000, 30_000] as const;

/**
 * The freshly installed runtime must run and report the pinned version before
 * it signs anyone in. A runtime that cannot run at all (it fails to start,
 * exits non-zero or hangs) is the sign-in program failing to launch, which
 * security software commonly causes; a wrong version from a runtime that did
 * run stays unexpected, since the installer verified its files.
 */
async function verifyInstalledVersion(
  launch: CursorLaunch,
  env: NodeJS.ProcessEnv,
  signal: AbortSignal,
): Promise<void> {
  const message =
    'Cursor runtime version verification failed. Try connecting again.';
  const launchFailed = (): Error =>
    classifyError(new Error(message), 'external.sign_in_launch_failed');
  // A cold launch can take longer than ten seconds, so a probe that times out
  // gets one longer try before it counts as a failed launch, as
  // `verifyCursorRuntimeVersion` does. A caller that has already cancelled
  // makes `runCursorRuntimeCommand` throw before it returns a promise; that
  // cancel stays unclassified.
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

/** What `status --format json` says about the shared Cursor sign-in. */
type CursorSignIn =
  | { state: 'signed-in'; account: CursorAccount }
  | { state: 'signed-out'; account: null }
  | { state: 'unknown'; account: null };

/**
 * The CLI resolves rather than rejects on a non-zero exit, so a read that
 * failed has to be told apart from a real sign-out here. Collapsing the two
 * would offer a sign-in button on a guess, and that button signs the shared
 * credential store out.
 */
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
  // Third-party CLI stdout reaches the panel and every App Advisor prompt from
  // here. Length alone does not stop newlines or bidi overrides, so anything
  // that is not a plain address is dropped; the panel renders `Signed in`.
  // Checked before any truncation: a cut address is a different address, and
  // naming the wrong account is worse than naming none.
  const email =
    raw.length <= MAX_ACCOUNT_EMAIL_LENGTH && ACCOUNT_EMAIL_PATTERN.test(raw)
      ? raw
      : '';
  return { state: 'signed-in', account: { email } };
}

/**
 * A browser login the CLI reports as authenticated but whose stored token has
 * expired reads as signed out (CAN-9418), so Connect signs in again instead of
 * keeping a token every ACP session refuses.
 */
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

/** How long the CLI's browser sign-in may wait for the person. */
const LOGIN_TIMEOUT_MS = 5 * 60_000;

/** Runs the CLI's browser sign-in, opening the first cursor.com URL it prints. */
async function signInWithBrowser(
  launch: CursorLaunch,
  env: NodeJS.ProcessEnv,
  signal: AbortSignal,
  openUrl: (url: string) => Promise<void> = openExternalGuarded,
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
      // `output` is the retained stdout buffer, not a single chunk, so the
      // trailing-whitespace lookahead is satisfied by any later newline.
      const match = stripVTControlCharacters(output).match(
        /https:\/\/cursor\.com\/[^\s]+(?=\s)/,
      );
      if (!match) return;
      const url = new URL(match[0]);
      if (!isProviderSignInLink('cursor', url.href)) return;
      opened = true;
      // A browser that cannot open ends the sign-in wait immediately instead
      // of leaving the CLI to run out its five-minute deadline.
      opening = openUrl(url.href).catch(() => {
        openFailed = true;
        loginAbort.abort();
      });
    },
  );
  // The CLI rejects every abort alike, so which signal fired decides the
  // failure. A caller's cancel wins and stays unclassified. Otherwise: a
  // browser that would not open, a deadline (the sign-in's own, or the
  // caller's overall setup limit), or a `login` that could not start.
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

/** An `AbortSignal.timeout` reason, as opposed to an explicit abort. */
function isTimeout(reason: unknown): boolean {
  return reason instanceof DOMException && reason.name === 'TimeoutError';
}

/** A spawn failure such as ENOENT or EACCES, which carries a system code. */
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

/**
 * The sign-in ended without a session before its deadline (CAN-8343). The
 * message stays for builds that show raw detail; stable builds show the
 * catalog copy instead of "Something went wrong".
 */
function signInDidNotFinish(message: string): Error {
  return classifyError(new Error(message), 'external.sign_in_incomplete');
}

/** RFC 5321 caps an address at 254 characters. */
const MAX_ACCOUNT_EMAIL_LENGTH = 254;
/** Deliberately narrower than RFC 5322: printable, no spaces, one `@`. */
// Constructor form, not a literal: this project's tsconfig has no `target`,
// and `tsc -b` rejects a `u`-flagged literal below es6 (TS1501).
const ACCOUNT_EMAIL_PATTERN = new RegExp(
  '^[^\\s@\\p{C}]+@[^\\s@\\p{C}]+\\.[^\\s@\\p{C}]+$',
  'u',
);
/**
 * Reading the account launches the runtime, and every managed launch re-hashes
 * it, so the answer is cached: the settings panel unmounts whenever the user
 * switches sections and would otherwise pay for a full verification each time.
 * Every flow that can change the answer clears this, and the short window
 * bounds a sign-in the user made outside the app.
 */
const ACCOUNT_CACHE_MS = 5 * 60_000;
let cachedAccount:
  | { account: CursorAccount | null; readAt: number }
  | undefined;
// A read runs the CLI for seconds, so an account change can start and finish
// while one is in flight. The generation stamp lets a read that began before
// an invalidation be discarded instead of committing a pre-change answer on
// top of the post-change one.
let accountGeneration = 0;

/** A Cursor account was confirmed signed in, as a different account. */
export interface ConfirmedCursorAccountEvent {
  connectSource: ProviderAccountConnectSource;
}

type ConfirmedCursorAccountListener = (
  event: ConfirmedCursorAccountEvent,
) => void;

const confirmedAccountListeners = new Set<ConfirmedCursorAccountListener>();
/**
 * The account last confirmed this launch, by email (never reported): `null`
 * once confirmed signed out, `undefined` before the first confirmation.
 */
let confirmedAccountEmail: string | null | undefined;

/**
 * Hear each confirmed Cursor sign-in: the first signed-in read this launch, a
 * Connect or Change account, and a different account found by a later read.
 * A repeat of the same account, a sign-out, and an unreadable sign-in are not
 * reported. Listeners must be quick and must not throw.
 */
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

/**
 * Drops the cached account read once a newer observation settled the login,
 * so the next account-dependent action asks core-daemon again. With
 * `signedOutOnly`, only a cached signed-out answer is dropped. The account
 * identity generation is unchanged: an expired login found by a probe or a
 * turn must not cancel a sign-in in progress or the delegations authorized
 * for the current account.
 */
export function forgetCachedCursorAccount(signedOutOnly: boolean): void {
  if (!signedOutOnly || cachedAccount?.account === null)
    cachedAccount = undefined;
}

export function invalidateCursorAccountCache(): void {
  cachedAccount = undefined;
  accountGeneration += 1;
}

/** Cold full-tree verification plus CLI status read can exceed 15 s. */
const DAEMON_ACCOUNT_READ_TIMEOUT_MS = 65_000;

/**
 * The account the installed runtime is signed in as, or `null` when signed
 * out. Routed to `core.cursor.connection.account.get` on core-daemon, which
 * verifies the pinned runtime and probes the CLI with isolated HOME/caches and
 * the shared private sign-in profile; never falls back to spawning the CLI in
 * Electron main.
 */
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
  // Anything that observed the login after this read started (another read,
  // a discovery, a refusal, a sign-in) is newer than its answer.
  const observation = beginCursorSignInObservation();
  const result = await queryCursorConnectionOnDaemon(
    'core.cursor.connection.account.get',
    {},
    signal,
    { timeoutMs: DAEMON_ACCOUNT_READ_TIMEOUT_MS },
  );
  // An account without an email is the CLI's "logged in (unable to fetch
  // user details)", which an expired login also reports: inconclusive. While
  // a confirmed expiry stands, it reads as signed out, so Settings and the
  // pickers agree; only an account with an email, a fresh discovery or a
  // sign-in restores a signed-in account.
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
    // Both callers have invalidated the account generation, denying retained
    // routes. Failed cleanup must not block disabling Cursor or changing accounts.
    logMainProcessWarn(
      '[cursor] Delegation revocation failed; continuing account transition',
      error,
    );
  }
}

/**
 * Runs the same browser sign-in as Connect. `change` first signs the shared
 * Cursor credential store out so the CLI prompts for an account instead of
 * short-circuiting on the live session; `sign-in` takes nothing away, and the
 * panel's copy promises exactly that. The intent is checked against a live
 * read rather than trusted: if the runtime is not in the state the panel
 * showed, this refuses instead of signing out a session the user never saw.
 * The runtime stays enabled throughout; a cancelled or failed sign-in leaves
 * it connected but signed out, which the panel reports.
 */
export async function changeCursorAccount(
  signal: AbortSignal,
  progress: (status: CursorConnectionStatus) => void,
  intent: CursorAccountIntent,
  /**
   * Runs once the pre-flight checks pass and the account is about to change.
   * The refusals above it change nothing, so a caller that drops per-account
   * state must not do so until this fires.
   */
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
  /**
   * Runs once the pre-flight checks pass and the account is about to change.
   * The refusals above it change nothing, so a caller that drops per-account
   * state must not do so until this fires.
   */
  onBeforeChange: () => Promise<void> = (): Promise<void> => Promise.resolve(),
  options: CursorSignInOptions = {},
): Promise<CursorConnectionStatus> {
  // Before any read or sign-out: a controller that can't show the link
  // could never finish the sign-in this would leave pending.
  assertCursorSignInReachable(options);
  // The returned status must not out-claim reality: read the real one rather
  // than asserting this runtime is supported, installed and enabled.
  const base = await cursorConnectionStatus();
  if (!base.enabled || !base.installed)
    throw new Error('Connect Cursor before changing its account.');
  // Stand down any in-flight daemon account probes and refuse new ones before
  // reading sign-in or running `logout`/`login`, so a daemon CLI status probe
  // can never race logout/login or write an old refreshed token back.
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
    // Anything past this point can change who is signed in.
    await onBeforeChange();
    invalidateCursorAccountCache();
    await revokeCursorDelegations();
    const generation = accountGeneration;
    const status: CursorConnectionStatus = { ...base, phase: 'signing-in' };
    if (current.state === 'signed-in') {
      // Announced here rather than at the click: the pre-flight read above can
      // take seconds and can refuse, and a status line must not report a
      // sign-out that never ran.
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
      // A new generation for the new sign-in: work that started under the
      // expired login, such as a turn's late refusal, can't revoke it.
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
  // Connecting again, even as the same account, is a new in-app sign-in.
  confirmedAccountEmail = null;
  await revokeCursorDelegations();
  await instructCursorConnectionOnDaemon(
    'core.cursor.connection.disconnect',
    {},
  );
  // Done now: an earlier version's queued Disconnect has nothing left to do.
  await supersedeQueuedDaemonOwnedTurnOff('cursorEnabled');
  await clearCursorAgentPath();
}
