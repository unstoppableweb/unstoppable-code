import { AsyncLocalStorage } from 'node:async_hooks';
import { CanopyClientError } from '@canopy/core-client';
import { CanopyOperationError } from '@canopy/core-runtime/runtime/errors';
import { codeGraphUnavailableError } from '@canopy/core-runtime/node/code-graph';
import {
  getDaemonDomainRoute,
  DAEMON_DOMAIN_IDS,
} from '../canopy-runtime/electron-daemon-runtime-client';
import type { CodeGraphDaemonRoute } from './daemon-code-graph-route';

/**
 * The daemon route a renderer code-graph build or summary read opened
 * (CAN-5089). Only the code-graph IPC handlers open one, around their
 * dispatch of `worker.codeGraph.build` or `worker.codeGraph.query`, so every
 * other dispatcher caller keeps Electron main's graph hosts. A route serves
 * one operation: work it schedules later inherits the async context, never
 * the route.
 */
export interface DaemonCodeGraphRoute {
  readonly failClosed?: boolean;
  /** Takes the route for this operation; false once one has taken it. */
  claim(): boolean;
  /** The operation the route took went to the daemon, not in process. */
  servedByDaemon(): void;
  /** A reached daemon refused the operation; its refusal is the answer. */
  refusedByDaemon?(): void;
  /** The daemon could not be reached, even if the caller forbids fallback. */
  fellBack?(): void;
}

/**
 * How a selected route settled (CAN-5093 field evidence), whether the work
 * succeeded or failed: `not_dispatched` when nothing took the route.
 */
export type DaemonCodeGraphRouteOutcome =
  | 'served'
  | 'refused'
  | 'fallback'
  | 'not_dispatched';

const routes = new AsyncLocalStorage<DaemonCodeGraphRoute>();

/** A renderer page main can match a caller against: a window, or the view it hosts. */
export interface DaemonCodeGraphSenderSurface {
  isDestroyed(): boolean;
  readonly webContents: unknown;
}

/** Whether `sender` is the live renderer of one of this app's own surfaces. */
export function isOwnRendererSender(
  sender: unknown,
  surfaces: readonly (DaemonCodeGraphSenderSurface | null)[],
): boolean {
  return surfaces.some(
    (surface) =>
      surface !== null &&
      surface.webContents === sender &&
      !surface.isDestroyed(),
  );
}

/**
 * Runs `work` with the daemon route open when `selected`. `settled` hears
 * once how a selected route ended, also when `work` throws.
 */
export async function withDaemonCodeGraphRoute<T>(
  selected: boolean,
  work: () => Promise<T>,
  settled?: (outcome: DaemonCodeGraphRouteOutcome) => void,
  options?: { failClosed?: boolean },
): Promise<{ value: T; daemon: boolean }> {
  if (!selected) return { value: await work(), daemon: false };
  let claimed = false;
  const state: { outcome: DaemonCodeGraphRouteOutcome } = {
    outcome: 'not_dispatched',
  };
  try {
    const value = await routes.run(
      {
        failClosed: options?.failClosed ?? false,
        claim: () => {
          if (claimed) return false;
          claimed = true;
          return true;
        },
        servedByDaemon: () => {
          state.outcome = 'served';
        },
        refusedByDaemon: () => {
          state.outcome = 'refused';
        },
        fellBack: () => {
          state.outcome = 'fallback';
        },
      },
      work,
    );
    return { value, daemon: state.outcome === 'served' };
  } finally {
    settled?.(state.outcome);
  }
}

/** The route this dispatch may take, if its IPC handler opened one. */
export function currentDaemonCodeGraphRoute():
  | DaemonCodeGraphRoute
  | undefined {
  return routes.getStore();
}

/** The daemon route module, for work Electron main sends on its own. */
export async function daemonCodeGraphRoute(): Promise<CodeGraphDaemonRoute> {
  return (
    getDaemonDomainRoute<CodeGraphDaemonRoute>(DAEMON_DOMAIN_IDS.codeGraph) ??
    (await import('./daemon-code-graph-route'))
  );
}

/**
 * A dispatcher handler's daemon branch: an operation the open route may take
 * goes to the daemon. Only an unreachable daemon permits an in-process
 * retry, and a fail-closed route forbids even that retry.
 * Without `inProcess` (worktree builds, CAN-9905) the operation goes to the
 * daemon with or without a route, and an unreachable daemon is refused as
 * unavailable: it fails closed.
 */
export async function onDaemonCodeGraphRoute<T>(
  inDaemon: (daemon: CodeGraphDaemonRoute) => Promise<T>,
  inProcess?: () => Promise<T>,
): Promise<T> {
  const route = routes.getStore();
  const claimed = route?.claim() === true;
  if (!claimed && inProcess) return inProcess();
  const daemon = await daemonCodeGraphRoute();
  try {
    const answer = await inDaemon(daemon);
    if (claimed) route?.servedByDaemon();
    return answer;
  } catch (error) {
    if (!daemon.noteDaemonCodeGraphFallback(error)) {
      if (claimed) route?.refusedByDaemon?.();
      throw error instanceof CanopyClientError
        ? new CanopyOperationError(error.payload, error)
        : error;
    }
  }
  if (claimed) route?.fellBack?.();
  if (!inProcess || (claimed && route?.failClosed))
    throw codeGraphUnavailableError();
  return inProcess();
}
