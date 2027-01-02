import type { ServicePlatform, ServiceRef, ServiceState } from './backend';
import type { ServiceHost, ServiceRootReader } from './host';
import type { ServiceNextRun } from './next-run';
import type { ServicePausedRuns } from './paused-runs';
import type { ServiceMark } from './registration';
import type { ServiceVaultSelection, ServiceVaultStatus } from './vault';
import type { ServiceDaemonProbe } from './wait';

export interface ServiceRootUnread {
  readonly kind: 'unread';
  readonly reason: 'unknown_data_root';
}

export function serviceRootReader(
  host: ServiceHost,
  mark: ServiceMark,
): ServiceRootReader | null {
  if (mark.kind !== 'owned') return host.runtime();
  return mark.daemonRoot === null ? null : host.readRoot(mark.daemonRoot);
}

export interface ServiceDaemonUnread {
  readonly kind: 'unread';
  readonly reason: 'unreadable';
  readonly detail: string;
}

function isServiceDaemon(
  daemon: ServiceDaemonProbe | ServiceDaemonUnread,
  state: ServiceState,
): daemon is Extract<ServiceDaemonProbe, { kind: 'published' }> {
  return (
    daemon.kind === 'published' &&
    daemon.reachable &&
    state.pid > 0 &&
    daemon.pid === state.pid
  );
}

function nextRunUnread(
  daemon: ServiceDaemonProbe | ServiceDaemonUnread,
  state: ServiceState,
): ServiceNextRun {
  if (state.pid <= 0) return { kind: 'unread', reason: 'not_running' };
  if (daemon.kind === 'published' && daemon.pid !== state.pid)
    return { kind: 'unread', reason: 'not_service' };
  return { kind: 'unread', reason: 'unreadable' };
}

export type ServiceRecheckProblem =
  | { readonly kind: 'unread'; readonly reason: 'changed' }
  | {
      readonly kind: 'unread';
      readonly reason: 'unconfirmed';
      readonly detail: string;
    };

function errorDetail(error: unknown): string {
  return error instanceof Error && error.message.trim() !== ''
    ? error.message
    : String(error);
}

async function recheckService(
  { runtime, platform, ref, state }: ServiceRootContext,
  daemon: Extract<ServiceDaemonProbe, { kind: 'published' }>,
): Promise<ServiceRecheckProblem | null> {
  try {
    const [after, stateAfter] = await Promise.all([
      runtime.probe(),
      platform.manager.status(ref),
    ]);
    return after.daemon.kind === 'published' &&
      after.daemon.pid === daemon.pid &&
      after.daemon.buildVersion === daemon.buildVersion &&
      stateAfter.pid === state.pid
      ? null
      : { kind: 'unread', reason: 'changed' };
  } catch (error) {
    return {
      kind: 'unread',
      reason: 'unconfirmed',
      detail: errorDetail(error),
    };
  }
}

async function probeOrUnread(runtime: ServiceRootReader): Promise<{
  readonly daemon: ServiceDaemonProbe | ServiceDaemonUnread;
  readonly vault: ServiceVaultStatus;
}> {
  try {
    return await runtime.probe();
  } catch (error) {
    return {
      daemon: {
        kind: 'unread',
        reason: 'unreadable',
        detail: errorDetail(error),
      },
      vault: { kind: 'unread', reason: 'unreadable' },
    };
  }
}

export type ServiceRootSample =
  | {
      readonly kind: 'probed';
      readonly daemon: ServiceDaemonProbe | ServiceDaemonUnread;
      readonly vault: ServiceVaultStatus;
      readonly vaultSelection: ServiceVaultSelection;
      readonly dataRoot: string;
      readonly secureDataRoot: string;
      readonly pausedRuns: ServicePausedRuns | ServiceRecheckProblem;
      readonly nextRun: ServiceNextRun | ServiceRecheckProblem;
    }
  | { readonly kind: 'unread'; readonly unread: ServiceRootUnread };

interface ServiceRootContext {
  readonly runtime: ServiceRootReader;
  readonly platform: ServicePlatform;
  readonly ref: ServiceRef;
  readonly state: ServiceState;
  readonly buildVersion: string | undefined;
  readonly readSelection: (
    secureDataRoot: string,
  ) => Promise<ServiceVaultSelection>;
}

export async function sampleServiceRoot(
  context: ServiceRootContext,
): Promise<ServiceRootSample> {
  const { runtime, state } = context;
  const [{ daemon, vault }, vaultSelection] = await Promise.all([
    probeOrUnread(runtime),
    context.readSelection(runtime.secureDataRoot),
  ]);
  const expected =
    isServiceDaemon(daemon, state) && daemon.daemonEpoch !== undefined
      ? { daemonEpoch: daemon.daemonEpoch }
      : null;
  let [pausedRuns, nextRun]: [
    ServicePausedRuns | ServiceRecheckProblem,
    ServiceNextRun | ServiceRecheckProblem,
  ] = await Promise.all([
    expected !== null &&
    daemon.kind === 'published' &&
    daemon.buildVersion === context.buildVersion
      ? runtime.readPausedScheduledRuns(expected)
      : ({
          kind: 'unread',
          reason: daemon.kind === 'unread' ? 'unreadable' : 'not_service',
        } as const),
    expected === null
      ? nextRunUnread(daemon, state)
      : runtime.readNextScheduledRun(expected),
  ]);
  if (
    (pausedRuns.kind === 'read' || nextRun.kind === 'read') &&
    daemon.kind === 'published'
  ) {
    const problem = await recheckService(context, daemon);
    if (problem !== null) {
      if (pausedRuns.kind === 'read') pausedRuns = problem;
      if (nextRun.kind === 'read') nextRun = problem;
    }
  }
  return {
    kind: 'probed',
    daemon,
    vault,
    vaultSelection,
    dataRoot: runtime.dataRoot,
    secureDataRoot: runtime.secureDataRoot,
    pausedRuns,
    nextRun,
  };
}
