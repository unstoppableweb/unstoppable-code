import type { ServiceRef, ServiceState } from './backend';
import {
  beginServiceChange,
  hasDataFolder,
  type ServiceChangeKind,
  type ServiceChangeWriter,
  type ServiceLiveWork,
} from './change-record';
import type { ServiceHost } from './host';
import {
  acquireServiceLock,
  errorCode,
  prepareServiceLockFolder,
  removeEmptyServiceLockFolder,
  type ServiceFolderLeft,
  type ServiceLockOutcome,
  type ServicePaths,
} from './layout';
import type { ServiceMark } from './registration';
import { serviceRootReader } from './service-root';
import type { ServiceDaemonHolder, ServiceDaemonProbe } from './wait';

export type ServiceProgress =
  | {
      readonly kind: 'stopping';
      readonly ref: ServiceRef;
      readonly state: ServiceState;
      readonly liveWork: ServiceLiveWork | 'unknown';
    }
  | { readonly kind: 'finishing_removal' }
  | { readonly kind: 'waiting_for'; readonly holder: ServiceDaemonHolder }
  | { readonly kind: 'restarting_for_key_file' }
  | {
      readonly kind: 'folders_left';
      readonly left: readonly ServiceFolderLeft[];
    }
  | {
      readonly kind: 'record_problem' | 'live_work_unread';
      readonly detail: string;
    };

export type ServiceProgressListener = (progress: ServiceProgress) => void;

export type ServiceBusy = Extract<ServiceLockOutcome, { kind: 'busy' }>;

export function errorDetail(error: unknown): string {
  return error instanceof Error && error.message.trim() !== ''
    ? error.message
    : String(error);
}

const LOCK_WAIT_MS = 2_000;
const LOCK_RETRY_MS = 200;

const LOCK_FOLDER_REMOVED = ['ENOENT', 'EINVAL', 'EPERM'];

export async function withServiceLock<T>(
  host: Pick<ServiceHost, 'sleep' | 'now'>,
  paths: ServicePaths,
  run: () => Promise<T>,
): Promise<ServiceBusy | { readonly kind: 'done'; readonly value: T }> {
  let createdLockFolder = false;
  const lockInTime = async (): Promise<ServiceLockOutcome> => {
    const ends = host.now() + LOCK_WAIT_MS;
    let busy: ServiceBusy | null = null;
    for (;;) {
      const isLastTry = host.now() >= ends;
      try {
        if (await prepareServiceLockFolder(paths)) createdLockFolder = true;
        const locked = await acquireServiceLock(paths);
        if (locked.kind === 'held' || isLastTry) return locked;
        busy = locked;
      } catch (error) {
        const code = errorCode(error);
        if (!LOCK_FOLDER_REMOVED.some((known) => known === code)) throw error;
        if (isLastTry && busy !== null) return busy;
        if (isLastTry) throw error;
      }
      await host.sleep(LOCK_RETRY_MS);
    }
  };
  try {
    const locked = await lockInTime();
    if (locked.kind === 'busy') return locked;
    try {
      return { kind: 'done', value: await run() };
    } finally {
      await locked.lock.release();
    }
  } finally {
    if (createdLockFolder) await removeEmptyServiceLockFolder(paths);
  }
}

export function serviceDataRoot(
  host: ServiceHost,
  mark: ServiceMark,
  onProgress: ServiceProgressListener,
): string | null {
  const recorded = mark.kind === 'owned' ? mark.daemonRoot : null;
  if (recorded !== null) return recorded.dataRoot;
  try {
    return host.runtime().dataRoot;
  } catch (error) {
    onProgress({ kind: 'record_problem', detail: errorDetail(error) });
    return null;
  }
}

export async function beginRecordedChange(
  dataRoot: string | null,
  ref: ServiceRef,
  operation: { readonly id: string; readonly kind: ServiceChangeKind },
  onProgress: ServiceProgressListener,
): Promise<ServiceChangeWriter | null> {
  try {
    return dataRoot === null || !(await hasDataFolder(dataRoot))
      ? null
      : await beginServiceChange(dataRoot, ref, operation);
  } catch (error) {
    onProgress({ kind: 'record_problem', detail: errorDetail(error) });
    return null;
  }
}

export async function finishRecordedChange(
  writer: ServiceChangeWriter | null,
  result: Parameters<ServiceChangeWriter['finish']>,
  onProgress: ServiceProgressListener,
): Promise<void> {
  try {
    await writer?.finish(...result);
  } catch (error) {
    onProgress({ kind: 'record_problem', detail: errorDetail(error) });
  }
}

export const NO_LIVE_WORK: ServiceLiveWork = { chats: 0, runs: 0 };

export function serviceLiveWork(
  state: Pick<ServiceState, 'pid'>,
  daemon: ServiceDaemonProbe | { readonly kind: 'unread' },
): ServiceLiveWork | 'unknown' {
  if (state.pid <= 0) return NO_LIVE_WORK;
  if (daemon.kind !== 'published') return 'unknown';
  if (daemon.pid !== state.pid) return NO_LIVE_WORK;
  return daemon.running ?? 'unknown';
}

const LIVE_WORK_TIMEOUT_MS = 3_000;

export async function readServiceLiveWork(
  host: ServiceHost,
  mark: ServiceMark,
  state: ServiceState,
  onProgress: ServiceProgressListener,
): Promise<ServiceLiveWork | 'unknown'> {
  if (state.pid <= 0) return NO_LIVE_WORK;
  try {
    const reader = serviceRootReader(host, mark);
    if (reader === null) return 'unknown';
    const { daemon } = await reader.probe({ timeoutMs: LIVE_WORK_TIMEOUT_MS });
    return serviceLiveWork(state, daemon);
  } catch (error) {
    onProgress({ kind: 'live_work_unread', detail: errorDetail(error) });
    return 'unknown';
  }
}
