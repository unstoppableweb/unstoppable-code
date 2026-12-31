import { setTimeout as delay } from 'node:timers/promises';
import { CanopyClientError } from '@canopy/core-client';
import { hostPlatformOperatingSystem } from '@canopy/core-platform';
import { CanopyOperationError } from '@canopy/core-runtime/runtime/errors';
import { type PlatformOperatingSystem } from '@canopy/core-runtime';
import { SHARED_CONTAINER_VIEWER_PROJECT_ID } from '@canopy/desktop-shared/types';
import {
  PLAN_GRANTS,
  type CanopyCallerDescriptor,
  type PlanFileCheckParams,
  type PlanFileCheckResult,
  type PlanFileVisibilityParams,
  type PlanRecord,
} from '@canopy/protocol/canopy-core';
import {
  daemonUnreachableReason,
  markUnreachable,
} from '../canopy-runtime/electron-daemon-connection';
import {
  getElectronDaemonConnections,
  getElectronDaemonFilesContext,
  onElectronDaemonConnectionsDisposed,
} from '../canopy-runtime/electron-daemon-access';
import type { ElectronDaemonClient } from '../canopy-runtime/electron-daemon-host';
import { getElectronDaemonHealth } from '../canopy-runtime/electron-daemon-health';

/**
 * Electron main's tracked plan reads on the daemon. On a selected host main
 * asks the daemon on its own plan read session; the daemon reads the same
 * tracked-plans file under the same data root with the same filter. The
 * shared-container viewer scope and a host that isn't selected read in
 * process. A daemon latched or found unreachable (its host setup included), a
 * session that closes under the read, or a read refused for a lapsed lease
 * fails closed as `unavailable` and reads nothing in process (CAN-9913 PR
 * 7.11d). Any other refusal is the answer.
 */

/** Which hosts read tracked plans from the daemon. macOS, Linux and Windows. */
export const DAEMON_PLAN_READ_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = {
  darwin: true,
  linux: true,
  win32: true,
};

type PlanReadScope = { projectId: string; worktreeId: string };
type PlanListResult = { plans: PlanRecord[]; skipped?: number };
type PlanGetResult = { plan: PlanRecord | null };

function hostPlatform(): PlatformOperatingSystem | null {
  try {
    return hostPlatformOperatingSystem();
  } catch {
    return null;
  }
}

/** Reads only local state: a daemon scope and a selected host. */
export function selectDaemonPlanRead(scope: PlanReadScope): boolean {
  const platform = hostPlatform();
  return (
    scope.projectId !== SHARED_CONTAINER_VIEWER_PROJECT_ID &&
    platform !== null &&
    DAEMON_PLAN_READ_PLATFORMS[platform] === true
  );
}

/** A selected read the daemon can't serve now; nothing runs in process. */
function planReadUnavailable(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'unavailable',
    message:
      "The app's background service is unavailable. Try again in a moment.",
    retry: { kind: 'same_request' },
  });
}

const owner = new AbortController();

async function onSession<T>(
  read: (session: ElectronDaemonClient) => Promise<T>,
): Promise<T> {
  getElectronDaemonHealth().setConsumerEnabled('plan_reads', true);
  let authorityId: string;
  try {
    ({ authorityId } = await getElectronDaemonFilesContext());
  } catch (error) {
    // Without a trusted host no daemon can start.
    throw markUnreachable(error, 'host_unavailable');
  }
  const caller: CanopyCallerDescriptor = {
    principalId: 'local-desktop-user',
    clientInstanceId: 'electron-main:plan-reads',
    authorityId,
    interfaceKind: 'desktop',
    grants: [PLAN_GRANTS.read],
  };
  const session = (
    await getElectronDaemonConnections().get(caller, owner.signal)
  ).client;
  try {
    return await read(session);
  } catch (error) {
    throw session.signal.aborted && !owner.signal.aborted
      ? markUnreachable(error, 'connection_lost')
      : error;
  }
}

function isNotFound(error: unknown): boolean {
  const payload =
    error instanceof CanopyClientError || error instanceof CanopyOperationError
      ? error.payload
      : undefined;
  return payload?.kind === 'not_found';
}

async function readOnDaemon<T>(
  scope: PlanReadScope,
  read: (session: ElectronDaemonClient) => Promise<T>,
  inProcess: () => Promise<T>,
): Promise<T> {
  if (!selectDaemonPlanRead(scope)) return inProcess();
  if (getElectronDaemonHealth().isLatched()) throw planReadUnavailable();
  try {
    return await onSession(read);
  } catch (error) {
    const reason = daemonUnreachableReason(error);
    if (reason !== null) {
      getElectronDaemonHealth().noteFallback('plan_reads', reason);
      throw planReadUnavailable();
    }
    // Neither read answers not_found, so one means the session's lease
    // was gone when the daemon took the read: the same request can be retried.
    if (isNotFound(error)) throw planReadUnavailable();
    throw error instanceof CanopyClientError
      ? new CanopyOperationError(error.payload, error)
      : error;
  }
}

/** A scope's tracked plans: the daemon's answer on a selected host, else `inProcess`. */
export function listPlansInDaemon(
  scope: PlanReadScope,
  inProcess: () => Promise<PlanListResult>,
): Promise<PlanListResult> {
  return readOnDaemon(
    scope,
    (session) => session.query('core.plan.list', { scope }),
    inProcess,
  );
}

/** One tracked plan: the daemon's answer on a selected host, else `inProcess`. */
export function getPlanInDaemon(
  scope: PlanReadScope,
  planId: string,
  inProcess: () => Promise<PlanGetResult>,
): Promise<PlanGetResult> {
  return readOnDaemon(
    scope,
    (session) => session.query('core.plan.get', { scope, planId }),
    inProcess,
  );
}

/** No local decision when the daemon cannot check this sample. */
export function checkPlanFileOnDaemon(
  sample: PlanFileCheckParams,
): Promise<PlanFileCheckResult> {
  return readOnDaemon(
    sample.scope,
    (session) => session.query('core.plan.file.check', sample),
    () => Promise.reject(planReadUnavailable()),
  );
}

/** One visible document. Reopening after session loss takes a fresh sample. */
export function watchPlanFileOnDaemon(
  params: PlanFileVisibilityParams,
  check: () => void,
): () => void {
  const controller = new AbortController();
  const { signal } = controller;
  const stop = (): void => controller.abort();
  const unsubscribe = onElectronDaemonConnectionsDisposed(stop);
  signal.addEventListener('abort', unsubscribe, { once: true });
  const watch = async (): Promise<void> => {
    let retryMs = 1000;
    while (!signal.aborted) {
      try {
        await readOnDaemon(
          params.scope,
          async (session) => {
            if (signal.aborted) return;
            let finish = (): void => undefined;
            const ended = new Promise<void>((resolve) => {
              finish = resolve;
            });
            const stream = await session.openStream(
              'core.plan.file.visibility',
              params,
              {
                signal,
                onFrame: (frame) => {
                  if (frame.kind === 'end') finish();
                  else if (frame.kind === 'item' && !signal.aborted) {
                    retryMs = 1000;
                    check();
                  }
                },
              },
            );
            try {
              signal.addEventListener('abort', finish, { once: true });
              session.signal.addEventListener('abort', finish, { once: true });
              if (!signal.aborted && !session.signal.aborted) await ended;
            } finally {
              signal.removeEventListener('abort', finish);
              session.signal.removeEventListener('abort', finish);
              stream.close();
            }
          },
          () => Promise.reject(planReadUnavailable()),
        );
      } catch {
        // Fail closed until this visibility lease can be reopened.
      }
      if (!signal.aborted) {
        await delay(retryMs, undefined, { signal, ref: false }).catch(
          () => undefined,
        );
        retryMs = Math.min(25_000, retryMs * 2);
      }
    }
  };
  void watch();
  return stop;
}
