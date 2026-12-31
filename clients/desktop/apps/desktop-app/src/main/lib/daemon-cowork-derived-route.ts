import { type PlatformOperatingSystem } from '@canopy/core-runtime';
import type { CanopyCallerDescriptor } from '@canopy/protocol/canopy-core';
import { markUnreachable } from '../canopy-runtime/electron-daemon-connection';
import {
  getElectronDaemonConnections,
  getElectronDaemonFilesContext,
} from '../canopy-runtime/electron-daemon-access';
import { getElectronDaemonHealth } from '../canopy-runtime/electron-daemon-health';
import type { ElectronDaemonClient } from '../canopy-runtime/electron-daemon-host';
import { hostPlatform } from './daemon-workspace-metadata-route';
import { logMainProcessWarn } from './main-process-logging';
import { isW5DaemonFlipCompiled } from './w5-flip-gate';

const DERIVED_ENSURE = 'core.workspace.cowork.derived.ensure';

export const DAEMON_COWORK_DERIVED_DEADLINE_MS = 5_000;

const WARN_INTERVAL_MS = 60_000;

export const DAEMON_COWORK_DERIVED_DIR_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = {
  darwin: true,
  linux: true,
  win32: true,
};

export interface DaemonCoworkDerivedRouteOptions {
  readonly signal?: AbortSignal;
}

export type DaemonCoworkDerivedOutcome =
  | 'created'
  | 'already_created'
  | 'not_selected'
  | 'unreachable'
  | 'not_served'
  | 'failed'
  | 'skipped';

const owner = new AbortController();

const created = new Set<string>();
const lastWarned = new Map<string, number>();

function warnAtMostEvery(message: string, context: unknown): void {
  const now = Date.now();
  const last = lastWarned.get(message);
  if (last !== undefined && now - last < WARN_INTERVAL_MS) return;
  lastWarned.set(message, now);
  logMainProcessWarn(message, context);
}

export function resetDaemonCoworkDerivedRouteForTests(): void {
  created.clear();
  lastWarned.clear();
}

function abortError(signal: AbortSignal): Error {
  const reason: unknown = signal.reason;
  return reason instanceof Error
    ? reason
    : new Error('The request was aborted');
}

function untilAborted<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(abortError(signal));
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => reject(abortError(signal));
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener('abort', onAbort);
        reject(error instanceof Error ? error : new Error(String(error)));
      },
    );
  });
}

async function openSession(): Promise<ElectronDaemonClient> {
  let authorityId: string;
  try {
    ({ authorityId } = await getElectronDaemonFilesContext());
  } catch (error) {
    throw markUnreachable(error, 'host_unavailable');
  }
  const caller: CanopyCallerDescriptor = {
    principalId: 'local-desktop-user',
    clientInstanceId: 'electron-main:cowork-derived-dir',
    authorityId,
    interfaceKind: 'desktop',
    grants: ['core.workspace.write'],
  };
  return (await getElectronDaemonConnections().get(caller, owner.signal))
    .client;
}

export async function ensureCoworkDerivedDirInDaemon(
  workspaceId: string,
  options: DaemonCoworkDerivedRouteOptions = {},
): Promise<DaemonCoworkDerivedOutcome> {
  if (created.has(workspaceId)) return 'already_created';
  const platform = hostPlatform();
  if (
    platform === null ||
    DAEMON_COWORK_DERIVED_DIR_PLATFORMS[platform] !== true ||
    !isW5DaemonFlipCompiled()
  )
    return 'not_selected';
  if (options.signal?.aborted) return 'skipped';
  if (getElectronDaemonHealth().isLatched()) {
    warnAtMostEvery(
      '[cowork-derived] background service unavailable; folder deferred',
      { workspaceId },
    );
    return 'unreachable';
  }
  const deadline = AbortSignal.timeout(DAEMON_COWORK_DERIVED_DEADLINE_MS);
  const bounded = options.signal
    ? AbortSignal.any([deadline, options.signal])
    : deadline;
  const ended = (): DaemonCoworkDerivedOutcome | null =>
    options.signal?.aborted ? 'skipped' : null;
  let session: ElectronDaemonClient;
  try {
    session = await untilAborted(openSession(), bounded);
  } catch (error) {
    const skipped = ended();
    if (skipped) return skipped;
    warnAtMostEvery(
      bounded.aborted
        ? '[cowork-derived] background service did not answer in time; folder deferred'
        : '[cowork-derived] background service unreachable; folder deferred',
      { workspaceId, error },
    );
    return bounded.aborted ? 'failed' : 'unreachable';
  }
  if (!session.manifest.has('operations', DERIVED_ENSURE)) return 'not_served';
  try {
    await untilAborted(
      session.instruction(
        DERIVED_ENSURE,
        { workspaceId },
        { signal: AbortSignal.any([session.signal, bounded]) },
      ),
      bounded,
    );
    created.add(workspaceId);
    return 'created';
  } catch (error) {
    const skipped = ended();
    if (skipped) return skipped;
    warnAtMostEvery(
      '[cowork-derived] derived folder request failed; folder deferred',
      { workspaceId, error },
    );
    return 'failed';
  }
}
