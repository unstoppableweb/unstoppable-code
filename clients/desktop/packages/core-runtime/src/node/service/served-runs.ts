import type {
  ServicePlatform,
  ServiceProcessHost,
  ServiceRef,
} from './backend';
import type { ServiceRuntime } from './host';
import type { ServiceRun, ServiceRuns } from './runs';

export interface ServingTarget {
  readonly pid: number;
  readonly buildVersion: string;
  readonly daemonEpoch: string | undefined;
}

export interface RunPorts {
  readonly platform: ServicePlatform;
  readonly runtime: ServiceRuntime;
}

export async function readServedRuns(
  ports: RunPorts,
  ref: ServiceRef,
  target: ServingTarget,
): Promise<ServiceRuns> {
  if (target.daemonEpoch === undefined)
    return { kind: 'unread', reason: 'unreadable' };
  const runs = await ports.runtime.readRuns({
    daemonEpoch: target.daemonEpoch,
  });
  if (runs.kind !== 'read') return runs;
  const settled = await Promise.all([
    ports.runtime.probe(),
    ports.platform.manager.status(ref),
  ]).catch(() => null);
  if (settled === null) return { kind: 'unread', reason: 'unreadable' };
  const [after, stateAfter] = settled;
  return after.daemon.kind === 'published' &&
    after.daemon.pid === target.pid &&
    after.daemon.buildVersion === target.buildVersion &&
    stateAfter.pid === target.pid &&
    stateAfter.phase === 'active'
    ? runs
    : { kind: 'unread', reason: 'changed' };
}

export type LiveRunHost = 'service' | 'own' | 'unknown';

export async function liveRunHosts(
  platform: ServicePlatform,
  live: readonly ServiceRun[],
  ref: ServiceRef,
): Promise<ReadonlyMap<string, LiveRunHost>> {
  const hosts = new Map<string, LiveRunHost>();
  for (const { executionId, ownerPid } of live) {
    const where = await processHost(platform, ref, ownerPid);
    hosts.set(
      executionId,
      where === 'service' ? 'service' : where === 'other' ? 'own' : 'unknown',
    );
  }
  return hosts;
}

function processHost(
  { processes }: ServicePlatform,
  ref: ServiceRef,
  pid: number | undefined,
): Promise<ServiceProcessHost> {
  return pid === undefined
    ? Promise.resolve('unread')
    : processes.host(ref, pid).catch((): ServiceProcessHost => 'unread');
}

export type ForcedRunOwner = 'left' | 'in_service' | 'unread';

export async function forcedRunOwners(
  platform: ServicePlatform,
  live: readonly ServiceRun[],
  ref: ServiceRef,
): Promise<ReadonlyMap<string, ForcedRunOwner>> {
  const owners = new Map<string, ForcedRunOwner>();
  for (const { executionId, ownerPid } of live) {
    const where = await processHost(platform, ref, ownerPid);
    owners.set(
      executionId,
      where === 'service'
        ? 'in_service'
        : where === 'unread'
          ? 'unread'
          : 'left',
    );
  }
  return owners;
}
