import { CanopyClientError } from '@canopy/core-client';
import { hostPlatformOperatingSystem } from '@canopy/core-platform';
import { CanopyOperationError } from '@canopy/core-runtime/runtime/errors';
import { type PlatformOperatingSystem } from '@canopy/core-runtime';
import { isDetectedPlanEntry } from '@canopy/core-runtime/node/plans';
import type { DetectedPlanEntry } from '@canopy/desktop-shared/types';
import {
  PLAN_GRANTS,
  type CanopyCallerDescriptor,
} from '@canopy/protocol/canopy-core';
import {
  daemonUnreachableReason,
  markUnreachable,
} from '../canopy-runtime/electron-daemon-connection';
import {
  getElectronDaemonConnections,
  getElectronDaemonFilesContext,
} from '../canopy-runtime/electron-daemon-access';
import { getElectronDaemonHealth } from '../canopy-runtime/electron-daemon-health';
import { readDetectedPlans } from './detected-plan-persistence';

export const DAEMON_PLAN_DETECTED_READ_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = {
  darwin: true,
  linux: true,
  win32: true,
};

function hostPlatform(): PlatformOperatingSystem | null {
  try {
    return hostPlatformOperatingSystem();
  } catch {
    return null;
  }
}

export function selectDaemonPlanDetectedRead(): boolean {
  const platform = hostPlatform();
  return (
    platform !== null && DAEMON_PLAN_DETECTED_READ_PLATFORMS[platform] === true
  );
}

function detectedPlanReadUnavailable(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'unavailable',
    message:
      "The app's background service is unavailable. Try again in a moment.",
    retry: { kind: 'same_request' },
  });
}

const owner = new AbortController();

type PlanReadSession = Awaited<
  ReturnType<ReturnType<typeof getElectronDaemonConnections>['get']>
>;

async function openSession(): Promise<PlanReadSession> {
  getElectronDaemonHealth().setConsumerEnabled('plan_reads', true);
  let authorityId: string;
  try {
    ({ authorityId } = await getElectronDaemonFilesContext());
  } catch (error) {
    throw markUnreachable(error, 'host_unavailable');
  }
  const caller: CanopyCallerDescriptor = {
    principalId: 'local-desktop-user',
    clientInstanceId: 'electron-main:plan-detected-reads',
    authorityId,
    interfaceKind: 'desktop',
    grants: [PLAN_GRANTS.read],
  };
  return getElectronDaemonConnections().get(caller, owner.signal);
}

type PlanReadClient = PlanReadSession['client'];

async function listOn(
  session: PlanReadClient,
  scope: { projectId: string; worktreeId: string },
  signal: AbortSignal | undefined,
): Promise<DetectedPlanEntry[]> {
  try {
    const { detected } = await (signal === undefined
      ? session.query('core.plan.detected.list', { scope })
      : session.query('core.plan.detected.list', { scope }, { signal }));
    return detected.filter(isDetectedPlanEntry);
  } catch (error) {
    throw session.signal.aborted && !owner.signal.aborted
      ? markUnreachable(error, 'connection_lost')
      : error;
  }
}

const recoveries = new WeakMap<object, Promise<PlanReadSession>>();

function recover(
  lapsedClient: PlanReadClient,
  lapsed: PlanReadSession,
): Promise<PlanReadSession> {
  let fresh = recoveries.get(lapsedClient);
  if (fresh === undefined) {
    fresh = lapsed
      .close()
      .catch(() => undefined)
      .then(openSession);
    recoveries.set(lapsedClient, fresh);
  }
  return fresh;
}

async function listOnSession(
  scope: { projectId: string; worktreeId: string },
  signal: AbortSignal | undefined,
): Promise<DetectedPlanEntry[]> {
  signal?.throwIfAborted();
  const opened = await openSession();
  signal?.throwIfAborted();
  const client = opened.client;
  try {
    return await listOn(client, scope, signal);
  } catch (error) {
    if (signal?.aborted) throw error;
    const recovering = recoveries.has(client) && !owner.signal.aborted;
    if (!isNotFound(error) && !recovering) throw error;
  }
  const fresh = await recover(client, opened);
  signal?.throwIfAborted();
  return listOn(fresh.client, scope, signal);
}

function isNotFound(error: unknown): boolean {
  const payload =
    error instanceof CanopyClientError || error instanceof CanopyOperationError
      ? error.payload
      : undefined;
  return payload?.kind === 'not_found';
}

export async function readDetectedPlansInDaemon(
  projectId: string,
  worktreeId: string,
  signal?: AbortSignal,
): Promise<DetectedPlanEntry[]> {
  if (!selectDaemonPlanDetectedRead())
    return readDetectedPlans(projectId, worktreeId);
  if (getElectronDaemonHealth().isLatched())
    throw detectedPlanReadUnavailable();
  try {
    return await listOnSession({ projectId, worktreeId }, signal);
  } catch (error) {
    const reason = daemonUnreachableReason(error);
    if (reason !== null) {
      getElectronDaemonHealth().noteFallback('plan_reads', reason);
      throw detectedPlanReadUnavailable();
    }
    if (isNotFound(error)) throw detectedPlanReadUnavailable();
    throw error instanceof CanopyClientError
      ? new CanopyOperationError(error.payload, error)
      : error;
  }
}
