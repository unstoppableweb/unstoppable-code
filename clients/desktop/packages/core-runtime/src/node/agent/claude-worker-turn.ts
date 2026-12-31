import type {
  WorkerAgentTurnLaunch,
  WorkerAgentTurnRunParams,
} from '@canopy/protocol/canopy-core';
import { pinnedConnectionIsRouted } from './pinned-connection';
import { isServedTurnSurface } from './worker-turn-surface';

type ClaudeWorkerLaunch = Pick<WorkerAgentTurnLaunch, 'session' | 'billing'>;

export type ClaudeWorkerRouteReference =
  WorkerAgentTurnLaunch['billing']['routes'][number];

export function claudeWorkerAccountProxyRoute(
  launch: Pick<ClaudeWorkerLaunch, 'billing'>,
): ClaudeWorkerRouteReference | null {
  if (launch.billing.accountProxy === 'off') return null;
  return (
    launch.billing.routes.find((route) => route.kind === 'account_proxy') ??
    null
  );
}

export function isPluginFreeClaudeTurn(
  params: WorkerAgentTurnRunParams,
): boolean {
  const launch = params.launch;
  return (
    launch?.claude?.mcp === 'none' &&
    launch.claude.pluginSelection === null &&
    launch.claude.modAdmissionRevision === null &&
    params.providerId === 'claude' &&
    (launch.executionHarness ?? 'claude') === 'claude' &&
    isServedTurnSurface(params.scope, launch.surface) &&
    params.materializationId === null &&
    launch.capabilities.applyGlobalPluginDefaults === false &&
    launch.billing.routes.length === 0 &&
    launch.billing.accountProxy === 'off' &&
    pinnedConnectionIsRouted(params.providerId, launch)
  );
}
