import { AsyncLocalStorage } from 'node:async_hooks';
import {
  DAEMON_DOMAIN_IDS,
  getDaemonDomainRoute,
} from '../canopy-runtime/electron-daemon-runtime-client';
import type {
  PipelineDaemonRoute,
  PipelineDaemonRouteGateway,
} from './daemon-pipeline-route';

/**
 * Every local workflow start goes to the daemon's pipeline host (CAN-9910
 * P1): the renderer, agent tools, hooks, automations, App Advisor and
 * recovery. Only a Remote Control start stays in process, a named residual
 * of CAN-8398: the `pipelines:execute` IPC handler marks one from the
 * remote-control bridge, and Portal starts name their own source. A mark
 * serves one start: work the start schedules later inherits the async
 * context, never the mark.
 */

/**
 * Main refuses a local start when the daemon or its required owner is
 * unavailable (CAN-9910). This code stays local and the IPC boundary
 * presents it as `external.background_service_unavailable`. Kept here, out
 * of the lazily loaded route, so the start's error mapping reads it.
 */
export const PIPELINE_DAEMON_UNAVAILABLE_CODE =
  'worker.pipeline.daemonUnavailable';

/** Set only by the `pipelines:execute` IPC handler, from the trusted event. */
export interface DaemonPipelineRouteContext {
  /** The sender is the remote-control bridge (CAN-8398), not a local surface. */
  readonly remoteControl: boolean;
}

interface RemoteControlStart {
  claimed: boolean;
}

const remoteControlStarts = new AsyncLocalStorage<RemoteControlStart>();

/** Runs `work` with a one-start Remote Control mark when `context` names one. */
export function withDaemonPipelineRoute<T>(
  context: DaemonPipelineRouteContext,
  work: () => Promise<T>,
): Promise<T> {
  if (!context.remoteControl) return work();
  return remoteControlStarts.run({ claimed: false }, work);
}

/** Takes the Remote Control mark for this start; false outside one or once taken. */
export function claimRemoteControlPipelineStart(): boolean {
  const mark = remoteControlStarts.getStore();
  if (mark === undefined || mark.claimed) return false;
  mark.claimed = true;
  return true;
}

/**
 * Resolves the pipeline workflow daemon route gateway through the Lane 7
 * ElectronDaemonClient seam when registered and gate-eligible, falling back
 * to a direct dynamic import when the registry is unset (e.g. unit tests) or
 * the platform gate is off so telemetry and surviving-run recovery stay intact.
 */
export async function resolvePipelineDaemonRoute(): Promise<PipelineDaemonRouteGateway> {
  const registered = await getDaemonDomainRoute<PipelineDaemonRoute>(
    DAEMON_DOMAIN_IDS.pipelines,
  )?.load();
  return registered ?? (await import('./daemon-pipeline-route'));
}
