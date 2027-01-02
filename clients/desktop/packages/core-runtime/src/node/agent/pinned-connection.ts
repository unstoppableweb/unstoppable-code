import type {
  WorkerAgentTurnLaunch,
  WorkerAgentTurnRunParams,
} from '@canopy/protocol/canopy-core';

export function pinnedConnectionIsRouted(
  providerId: WorkerAgentTurnRunParams['providerId'],
  {
    billing,
    routing,
    surface,
  }: Pick<WorkerAgentTurnLaunch, 'billing' | 'routing' | 'surface'>,
): boolean {
  const required = billing.requiredAccountProxyConnectionId;
  if (required === null) return routing?.accountProxyConnectionId === undefined;
  return (
    providerId === 'claude' &&
    surface === 'worktree' &&
    routing?.route === 'account_proxy' &&
    routing.accountProxyConnectionId === required
  );
}
