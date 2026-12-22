import { hostPlatformOperatingSystem } from '@canopy/core-platform';
import type { PlatformOperatingSystem } from '@canopy/core-runtime';
import type { CanopyCloudSignInMethods } from '@canopy/desktop-shared/types';
import {
  getElectronDaemonConnections,
  getElectronDaemonFilesContext,
} from '../canopy-runtime/electron-daemon-access';
import type { ElectronDaemonClient } from '../canopy-runtime/electron-daemon-host';
import { daemonUnreachableReason } from '../canopy-runtime/electron-daemon-connection';
import { getElectronDaemonHealth } from '../canopy-runtime/electron-daemon-health';
import {
  DAEMON_DOMAIN_IDS,
  getDaemonDomainRoute,
} from '../canopy-runtime/electron-daemon-runtime-client';
import { logMainProcessWarn } from '../lib/main-process-logging';

/**
 * `settings:get-canopy-cloud-base-url` (CAN-9905) answers main's configured
 * Cloud, the build constant, at once, and verifies it on core-daemon
 * (`core.integration.cloudAccount.endpoint.get`, every host) in the
 * background: another Cloud's daemon, or one that is latched, unreachable,
 * refusing or past the deadline, is logged. No click waits on the daemon.
 *
 * `settings:canopy-cloud-sign-in-methods` is core-daemon's answer
 * (`core.integration.cloudAccount.signInMethods.get`) whenever the daemon's
 * Cloud is main's own. Main keeps its own read only for a daemon built for
 * another Cloud; a daemon that cannot answer in time reads `legacy`, as an
 * unreachable server always has.
 */
export const DAEMON_CLOUD_ENDPOINT_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = { darwin: true, linux: true, win32: true };

const owner = new AbortController();
const OP = 'core.integration.cloudAccount.endpoint.get';
/** Bounds the whole verification, session included. */
export const DAEMON_CLOUD_ENDPOINT_DEADLINE_MS = 10_000;
let verifying: Promise<void> | null = null;

// One spelling of an origin: no trailing slashes, as the daemon reads it.
const origin = (url: string | null): string | null =>
  url === null ? null : url.replace(/\/+$/, '');

/** Whether a daemon Cloud endpoint is main's own Cloud, `expected`. */
export function isSameCloudOrigin(
  daemon: string | null,
  expected: string | null,
): boolean {
  return origin(daemon) === origin(expected);
}

/** Whether the daemon's Cloud account routes are selected on this host. */
export function isDaemonCloudRouteSelected(): boolean {
  return selected();
}

function selected(): boolean {
  try {
    return (
      DAEMON_CLOUD_ENDPOINT_PLATFORMS[hostPlatformOperatingSystem()] &&
      getDaemonDomainRoute(DAEMON_DOMAIN_IDS.cloudAccount) !== null
    );
  } catch {
    return false;
  }
}

function warn(code: string, reason: string): void {
  logMainProcessWarn('Cloud endpoint daemon read', { code, reason });
}

/** A `core.integration.read` session; throws when unreachable or aborted. */
async function attach(signal: AbortSignal): Promise<ElectronDaemonClient> {
  const { authorityId } = await getElectronDaemonFilesContext();
  signal.throwIfAborted();
  const session = (
    await getElectronDaemonConnections().get(
      {
        principalId: 'local-desktop-user',
        clientInstanceId: 'electron-main:cloud-endpoint',
        authorityId,
        interfaceKind: 'desktop',
        grants: ['core.integration.read'],
      },
      owner.signal,
    )
  ).client;
  signal.throwIfAborted();
  return session;
}

const failure = (error: unknown): string =>
  daemonUnreachableReason(error) ?? 'declined';

/** The daemon's endpoint, null when it does not offer it, or a failure. */
async function readDaemon(
  signal: AbortSignal,
): Promise<{ readonly baseUrl: string | null } | null | string> {
  try {
    if (getElectronDaemonHealth().isLatched()) return 'health_latched';
    const session = await attach(signal);
    if (!session.manifest.has('operations', OP)) return null;
    return await session.query(OP, {}, { signal });
  } catch (error) {
    return failure(error);
  }
}

/** One bounded verification at a time; exported for the golden. */
export function verifyCloudEndpointInDaemon(
  expected: string | null,
): Promise<void> {
  if (verifying) return verifying;
  const deadline = new AbortController();
  const read = readDaemon(deadline.signal);
  // The guard holds until the daemon read itself settles, past the deadline
  // too, so a wedged attach never queues another admission.
  void read.finally(() => {
    verifying = null;
  });
  verifying = (async (): Promise<void> => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const answer = await Promise.race([
      read,
      new Promise<'deadline_exceeded'>((resolve) => {
        timer = setTimeout(() => {
          deadline.abort();
          resolve('deadline_exceeded');
        }, DAEMON_CLOUD_ENDPOINT_DEADLINE_MS);
      }),
    ]);
    clearTimeout(timer);
    if (typeof answer === 'string') warn('daemon_unavailable', answer);
    else if (answer && origin(answer.baseUrl) !== origin(expected))
      warn('endpoint_mismatch', answer.baseUrl ? 'other_cloud' : 'no_cloud');
  })();
  return verifying;
}

/** `configured` is main's own Cloud (null when none); any data root. */
export function getCanopyCloudBaseUrlInDaemon(
  configured: () => string | null,
): string | null {
  const expected = configured();
  if (selected()) void verifyCloudEndpointInDaemon(expected);
  return expected;
}

const SIGN_IN_OP = 'core.integration.cloudAccount.signInMethods.get';
/** Covers attach and both reads: the daemon tries its Cloud twice, 10 s each. */
export const DAEMON_CLOUD_SIGN_IN_METHODS_DEADLINE_MS = 25_000;
let signInRead: Promise<CanopyCloudSignInMethods> | null = null;
const DEADLINE = Symbol('deadline');

/**
 * The daemon's sign-in methods when its Cloud is `expected`, `mismatch` when
 * it is another one (its methods are never asked), or a failure. The deadline
 * bounds the attach; the queries run until the daemon answers or the
 * connection drops, so the guard below never outlives the daemon's own work.
 */
async function readDaemonSignIn(
  expected: string | null,
  signal: AbortSignal,
): Promise<
  | { readonly methods: CanopyCloudSignInMethods }
  | { readonly mismatch: string | null }
  | string
> {
  try {
    if (getElectronDaemonHealth().isLatched()) return 'health_latched';
    const session = await attach(signal);
    if (!session.manifest.has('operations', OP)) return 'not_offered';
    const { baseUrl } = await session.query(OP, {});
    // Another Cloud's daemon takes main's read, whatever else it offers.
    if (origin(baseUrl) !== origin(expected)) return { mismatch: baseUrl };
    if (!session.manifest.has('operations', SIGN_IN_OP)) return 'not_offered';
    signal.throwIfAborted();
    return { methods: await session.query(SIGN_IN_OP, {}) };
  } catch (error) {
    return failure(error);
  }
}

/**
 * The account screen's sign-in methods. `configured` is main's own Cloud
 * (null when none); `mainRead` is main's own read of it, used only when the
 * route is off or the daemon's Cloud is another one. Concurrent calls share
 * one read until the daemon's read and the answer both settle.
 */
export function getCanopyCloudSignInMethodsInDaemon(
  configured: () => string | null,
  mainRead: () => Promise<CanopyCloudSignInMethods>,
): Promise<CanopyCloudSignInMethods> {
  if (!selected()) return mainRead();
  if (signInRead) return signInRead;
  const expected = configured();
  const deadline = new AbortController();
  const read = readDaemonSignIn(expected, deadline.signal);
  // The guard holds until the daemon read and the answer both settle, so a
  // wedged attach never queues another admission; it is released before the
  // answer resolves, so the next call after it reads afresh.
  const pending = { read: true, answer: true };
  const release = (): void => {
    if (!pending.read && !pending.answer && signInRead === answer)
      signInRead = null;
  };
  const answer = (async (): Promise<CanopyCloudSignInMethods> => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const settled = await Promise.race([
        read,
        new Promise<typeof DEADLINE>((resolve) => {
          timer = setTimeout(() => {
            deadline.abort();
            resolve(DEADLINE);
          }, DAEMON_CLOUD_SIGN_IN_METHODS_DEADLINE_MS);
        }),
      ]);
      clearTimeout(timer);
      if (settled !== DEADLINE) pending.read = false;
      if (typeof settled === 'string' || settled === DEADLINE) {
        logMainProcessWarn('Cloud sign-in methods daemon read', {
          code: 'daemon_unavailable',
          reason: settled === DEADLINE ? 'deadline_exceeded' : settled,
        });
        return { kind: 'legacy' };
      }
      if ('mismatch' in settled) {
        warn(
          'endpoint_mismatch',
          settled.mismatch ? 'other_cloud' : 'no_cloud',
        );
        // Main without a Cloud has nothing of its own to ask.
        return expected === null ? { kind: 'legacy' } : await mainRead();
      }
      return settled.methods;
    } finally {
      pending.answer = false;
      release();
    }
  })();
  signInRead = answer;
  void read.finally(() => {
    pending.read = false;
    release();
  });
  return answer;
}

/** `work`'s result, or a rejection as soon as `signal` aborts. */
export async function untilAborted<T>(
  work: Promise<T>,
  signal: AbortSignal,
): Promise<T> {
  let abort = (): void => undefined;
  const aborted = new Promise<never>((_resolve, reject): void => {
    abort = (): void => reject(signal.reason as Error);
  });
  if (signal.aborted) abort();
  signal.addEventListener('abort', abort, { once: true });
  try {
    return await Promise.race([work, aborted]);
  } finally {
    signal.removeEventListener('abort', abort);
  }
}
