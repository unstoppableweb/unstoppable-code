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

/**
 * A Cowork workspace's `derived` folder (`<data>/workspaces/{id}/derived`,
 * storage row `workspace_derived`) on the daemon (CAN-9912 L6). The daemon is
 * the row's only writer: Electron main's Cowork scaffold asks it on main's
 * own session and never creates the folder itself, on any host or outcome.
 *
 * A host is selected when its platform is listed below and this build's
 * compiled storage rows hand W5 to the daemon: the daemon serves the request
 * only with its W5 events, which carry `core.workspace.write`.
 *
 * The request is best effort. Nothing main does reads the folder or relies on
 * it existing: its one file, the rebuildable history index
 * (`workspace_derived_history_index`, still main's), creates the folder on
 * its own before it is written. So a host that isn't selected, a latched or
 * unreachable daemon, a daemon that does not serve the operation, and any
 * refusal leave the folder to be created later and never fail the scaffold;
 * each is logged, and a later scaffold asks again.
 *
 * It also never holds the scaffold up: opening the session and the request
 * itself both end at a short deadline or when the scaffold's own signal
 * aborts, whichever comes first, and either ends the request as `failed`
 * or `skipped`. Once the daemon has created a workspace's folder, this
 * process does not ask again for that workspace, so repeated scaffolds (every
 * project file read runs one) cost no daemon round trip. Warnings are logged
 * at most once per kind per interval.
 */

const DERIVED_ENSURE = 'core.workspace.cowork.derived.ensure';

/** How long the scaffold waits for the session and the request together. */
export const DAEMON_COWORK_DERIVED_DEADLINE_MS = 5_000;

/** The shortest interval between two warnings of the same kind. */
const WARN_INTERVAL_MS = 60_000;

/** Which hosts ask the daemon for the derived folder. macOS, Linux and Windows. */
export const DAEMON_COWORK_DERIVED_DIR_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = {
  darwin: true,
  linux: true,
  win32: true,
};

export interface DaemonCoworkDerivedClient {
  readonly instruction: ElectronDaemonClient['instruction'];
  readonly signal: AbortSignal;
  readonly manifest: Pick<ElectronDaemonClient['manifest'], 'has'>;
}

export interface DaemonCoworkDerivedRouteOptions {
  /** Test-only; production reads the host's platform. */
  readonly platform?: PlatformOperatingSystem | null;
  /** Test-only; production reads the compiled W5 storage rows. */
  readonly w5OnDaemon?: () => boolean;
  /** False while the daemon is latched unreachable: no attach is tried. */
  readonly reachable?: () => boolean;
  /** Main's own session for the request. */
  readonly session?: () => Promise<DaemonCoworkDerivedClient>;
  /** Test-only; production logs a main process warning. */
  readonly warn?: (message: string, context: unknown) => void;
  /** The scaffold's own signal: an abort ends the request as `skipped`. */
  readonly signal?: AbortSignal;
  /** Test-only; production uses {@link DAEMON_COWORK_DERIVED_DEADLINE_MS}. */
  readonly deadlineMs?: number;
}

/** What one request did, for tests and the log. */
export type DaemonCoworkDerivedOutcome =
  | 'created'
  | 'already_created'
  | 'not_selected'
  | 'unreachable'
  | 'not_served'
  | 'failed'
  | 'skipped';

const owner = new AbortController();

/** Workspaces whose folder the daemon created in this process. */
const created = new Set<string>();
/** When each warning kind was last logged. */
const lastWarned = new Map<string, number>();

/** Logs `message` unless the same kind was logged within the interval. */
function warnAtMostEvery(
  warn: (message: string, context: unknown) => void,
  message: string,
  context: unknown,
): void {
  const now = Date.now();
  const last = lastWarned.get(message);
  if (last !== undefined && now - last < WARN_INTERVAL_MS) return;
  lastWarned.set(message, now);
  warn(message, context);
}

/** Tests only: forget created folders and logged warnings. */
export function resetDaemonCoworkDerivedRouteForTests(): void {
  created.clear();
  lastWarned.clear();
}

/** `signal`'s abort reason as an Error. */
function abortError(signal: AbortSignal): Error {
  const reason: unknown = signal.reason;
  return reason instanceof Error
    ? reason
    : new Error('The request was aborted');
}

/** Settles with `promise`, or rejects as soon as `signal` aborts. */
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

/** Main's own session; a host that can't be set up is unreachable. */
async function openSession(): Promise<DaemonCoworkDerivedClient> {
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
  // The shared session's owner is this route's process-wide controller; the
  // request's own deadline only stops waiting for it (`untilAborted`).
  return (await getElectronDaemonConnections().get(caller, owner.signal))
    .client;
}

/**
 * Asks the daemon to create the workspace's derived folder. Never throws:
 * every outcome but `created` leaves the folder for a later scaffold or for
 * the history index's own write.
 */
export async function ensureCoworkDerivedDirInDaemon(
  workspaceId: string,
  options: DaemonCoworkDerivedRouteOptions = {},
): Promise<DaemonCoworkDerivedOutcome> {
  const warn = options.warn ?? logMainProcessWarn;
  if (created.has(workspaceId)) return 'already_created';
  const platform =
    options.platform === undefined ? hostPlatform() : options.platform;
  if (
    platform === null ||
    DAEMON_COWORK_DERIVED_DIR_PLATFORMS[platform] !== true ||
    !(options.w5OnDaemon ?? isW5DaemonFlipCompiled)()
  )
    return 'not_selected';
  if (options.signal?.aborted) return 'skipped';
  const reachable =
    options.reachable ??
    ((): boolean => !getElectronDaemonHealth().isLatched());
  if (!reachable()) {
    warnAtMostEvery(
      warn,
      '[cowork-derived] background service unavailable; folder deferred',
      { workspaceId },
    );
    return 'unreachable';
  }
  const deadline = AbortSignal.timeout(
    options.deadlineMs ?? DAEMON_COWORK_DERIVED_DEADLINE_MS,
  );
  const bounded = options.signal
    ? AbortSignal.any([deadline, options.signal])
    : deadline;
  // A caller abort skips; the deadline, like any refusal, fails.
  const ended = (): DaemonCoworkDerivedOutcome | null =>
    options.signal?.aborted ? 'skipped' : null;
  let session: DaemonCoworkDerivedClient;
  try {
    session = await untilAborted((options.session ?? openSession)(), bounded);
  } catch (error) {
    const skipped = ended();
    if (skipped) return skipped;
    warnAtMostEvery(
      warn,
      bounded.aborted
        ? '[cowork-derived] background service did not answer in time; folder deferred'
        : '[cowork-derived] background service unreachable; folder deferred',
      { workspaceId, error },
    );
    return bounded.aborted ? 'failed' : 'unreachable';
  }
  // An older daemon that does not serve the request advertises none.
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
      warn,
      '[cowork-derived] derived folder request failed; folder deferred',
      { workspaceId, error },
    );
    return 'failed';
  }
}
