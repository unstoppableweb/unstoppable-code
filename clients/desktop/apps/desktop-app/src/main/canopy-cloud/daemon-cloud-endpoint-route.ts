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

export const DAEMON_CLOUD_ENDPOINT_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = { darwin: true, linux: true, win32: true };

const owner = new AbortController();
const OP = 'core.integration.cloudAccount.endpoint.get';
export const DAEMON_CLOUD_ENDPOINT_DEADLINE_MS = 10_000;
let verifying: Promise<void> | null = null;

const origin = (url: string | null): string | null =>
  url === null ? null : url.replace(/\/+$/, '');

export function isSameCloudOrigin(
  daemon: string | null,
  expected: string | null,
): boolean {
  return origin(daemon) === origin(expected);
}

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

export function verifyCloudEndpointInDaemon(
  expected: string | null,
): Promise<void> {
  if (verifying) return verifying;
  const deadline = new AbortController();
  const read = readDaemon(deadline.signal);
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

export function getCanopyCloudBaseUrlInDaemon(
  configured: () => string | null,
): string | null {
  const expected = configured();
  if (selected()) void verifyCloudEndpointInDaemon(expected);
  return expected;
}

const SIGN_IN_OP = 'core.integration.cloudAccount.signInMethods.get';
export const DAEMON_CLOUD_SIGN_IN_METHODS_DEADLINE_MS = 25_000;
let signInRead: Promise<CanopyCloudSignInMethods> | null = null;
const DEADLINE = Symbol('deadline');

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
    if (origin(baseUrl) !== origin(expected)) return { mismatch: baseUrl };
    if (!session.manifest.has('operations', SIGN_IN_OP)) return 'not_offered';
    signal.throwIfAborted();
    return { methods: await session.query(SIGN_IN_OP, {}) };
  } catch (error) {
    return failure(error);
  }
}

export function getCanopyCloudSignInMethodsInDaemon(
  configured: () => string | null,
  mainRead: () => Promise<CanopyCloudSignInMethods>,
): Promise<CanopyCloudSignInMethods> {
  if (!selected()) return mainRead();
  if (signInRead) return signInRead;
  const expected = configured();
  const deadline = new AbortController();
  const read = readDaemonSignIn(expected, deadline.signal);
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
