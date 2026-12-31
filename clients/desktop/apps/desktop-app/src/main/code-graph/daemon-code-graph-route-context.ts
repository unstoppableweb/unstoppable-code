import { AsyncLocalStorage } from 'node:async_hooks';
import { CanopyClientError } from '@canopy/core-client';
import { CanopyOperationError } from '@canopy/core-runtime/runtime/errors';
import { codeGraphUnavailableError } from '@canopy/core-runtime/node/code-graph';
import {
  getDaemonDomainRoute,
  DAEMON_DOMAIN_IDS,
} from '../canopy-runtime/electron-daemon-runtime-client';
import type { CodeGraphDaemonRoute } from './daemon-code-graph-route';

export interface DaemonCodeGraphRoute {
  readonly failClosed?: boolean;
  claim(): boolean;
  servedByDaemon(): void;
  refusedByDaemon?(): void;
  fellBack?(): void;
}

export type DaemonCodeGraphRouteOutcome =
  | 'served'
  | 'refused'
  | 'fallback'
  | 'not_dispatched';

const routes = new AsyncLocalStorage<DaemonCodeGraphRoute>();

export interface DaemonCodeGraphSenderSurface {
  isDestroyed(): boolean;
  readonly webContents: unknown;
}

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

export function currentDaemonCodeGraphRoute():
  | DaemonCodeGraphRoute
  | undefined {
  return routes.getStore();
}

export async function daemonCodeGraphRoute(): Promise<CodeGraphDaemonRoute> {
  return (
    getDaemonDomainRoute<CodeGraphDaemonRoute>(DAEMON_DOMAIN_IDS.codeGraph) ??
    (await import('./daemon-code-graph-route'))
  );
}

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
