import { CanopyClientError } from '@canopy/core-client';
import { hostPlatformOperatingSystem } from '@canopy/core-platform';
import { CanopyOperationError } from '@canopy/core-runtime/runtime/errors';
import { type PlatformOperatingSystem } from '@canopy/core-runtime';
import { SHARED_CONTAINER_VIEWER_PROJECT_ID } from '@canopy/desktop-shared/types';
import {
  PLAN_GRANTS,
  type CanopyCallerDescriptor,
  type PlanRecord,
} from '@canopy/protocol/canopy-core';
import {
  daemonUnreachableReason,
  markUnreachable,
} from '../canopy-runtime/electron-daemon-connection';
import {
  getElectronDaemonConnections,
  getElectronDaemonFilesContext,
} from '../canopy-runtime/electron-daemon-access';
import type { ElectronDaemonClient } from '../canopy-runtime/electron-daemon-host';
import { getElectronDaemonHealth } from '../canopy-runtime/electron-daemon-health';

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

export function selectDaemonPlanRead(scope: PlanReadScope): boolean {
  const platform = hostPlatform();
  return (
    scope.projectId !== SHARED_CONTAINER_VIEWER_PROJECT_ID &&
    platform !== null &&
    DAEMON_PLAN_READ_PLATFORMS[platform] === true
  );
}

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
    if (isNotFound(error)) throw planReadUnavailable();
    throw error instanceof CanopyClientError
      ? new CanopyOperationError(error.payload, error)
      : error;
  }
}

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
