import type { ServicePlatform, ServiceRef } from './backend';
import type { MaintainedPlatform, ServiceHost, ServiceRuntime } from './host';
import {
  readServing,
  type ServiceServing,
  type ServiceServingReads,
} from './serving';
import {
  SERVICE_STOP_TIMEOUT_MS,
  SERVICE_WAITING_CONFIRM_MS,
  waitForServiceDaemon,
  type ServiceDaemonHolder,
  type ServiceWaiting,
  type ServiceWaitOptions,
  type ServiceWaitOutcome,
} from './wait';

export const SERVICE_START_TIMEOUT_MS = 60_000;

export interface WaitPorts {
  readonly host: ServiceHost;
  readonly platform: ServicePlatform;
  readonly runtime: ServiceRuntime;
  readonly onWaiting: (holder: ServiceDaemonHolder) => void;
}

export function servingReads(
  { manager }: ServicePlatform,
  runtime: ServiceRuntime,
  ref: ServiceRef,
): ServiceServingReads {
  return {
    readState: (budget) => manager.status(ref, budget),
    probe: async (budget) => (await runtime.probe(budget)).daemon,
  };
}

export async function readSettledServing(
  host: Pick<ServiceHost, 'sleep' | 'now'>,
  reads: ServiceServingReads,
  onWaiting: (serving: ServiceServing) => void,
): Promise<ServiceServing> {
  const ends = host.now() + SERVICE_STOP_TIMEOUT_MS;
  let serving = await readServing(reads);
  let waited = false;
  while (
    serving.kind === 'unknown' &&
    serving.reason === 'not_active' &&
    host.now() < ends
  ) {
    if (!waited) onWaiting(serving);
    waited = true;
    await host.sleep(1_000);
    serving = await readServing(reads);
  }
  return serving;
}

function waitOptions(
  { host, platform, runtime, onWaiting }: WaitPorts,
  ref: ServiceRef,
  after: string | undefined,
  onStopping?: () => void,
): ServiceWaitOptions {
  const reads = servingReads(platform, runtime, ref);
  return {
    readState: reads.readState,
    probe: reads.probe,
    onWaiting,
    ...(after !== undefined && { after }),
    ...(onStopping !== undefined && { onStopping }),
    sleep: host.sleep,
    now: host.now,
    isProbeDeadline: host.isProbeDeadline,
    timeoutMs: SERVICE_START_TIMEOUT_MS,
    stopTimeoutMs: SERVICE_STOP_TIMEOUT_MS,
  };
}

export function waitForService(
  ports: WaitPorts,
  ref: ServiceRef,
  after: string | undefined,
  onStopping?: () => void,
): Promise<ServiceWaitOutcome> {
  return waitForServiceDaemon(waitOptions(ports, ref, after, onStopping));
}

export function waitForInstalledService(
  ports: WaitPorts,
  ref: ServiceRef,
  after: string | undefined,
): Promise<ServiceWaitOutcome | ServiceWaiting> {
  return waitForServiceDaemon({
    ...waitOptions(ports, ref, after),
    waitingConfirmMs: SERVICE_WAITING_CONFIRM_MS,
  });
}

export type QueuedRestart =
  | { readonly kind: 'queued'; readonly after: string }
  | { readonly kind: 'refused'; readonly error: unknown };

export async function queueRestart(
  { manager, maintenance }: MaintainedPlatform,
  ref: ServiceRef,
): Promise<QueuedRestart> {
  try {
    await maintenance.clearFailure(ref);
    const { start } = await manager.status(ref);
    await maintenance.restart(ref);
    return { kind: 'queued', after: start };
  } catch (error) {
    return { kind: 'refused', error };
  }
}

export interface RestartPorts extends WaitPorts {
  readonly platform: MaintainedPlatform;
}

export async function restartAndWait(
  ports: RestartPorts,
  ref: ServiceRef,
  onStopping?: () => void,
): Promise<ServiceWaitOutcome> {
  const queued = await queueRestart(ports.platform, ref);
  if (queued.kind === 'refused') throw queued.error;
  return waitForService(ports, ref, queued.after, onStopping);
}
