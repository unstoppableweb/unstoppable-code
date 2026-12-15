import type {
  WorkerAgentTurnLaunch,
  WorkerAgentTurnRunParams,
} from '@canopy/protocol/canopy-core';

/*
 * What the Claude harness behind the daemon's agent worker reads from a turn
 * launch (CAN-9142). It reads only the launch: the resume id crosses as the
 * launch's provider session, and billing routes cross by reference only.
 * Nothing here is bound to a harness yet.
 */

type ClaudeWorkerLaunch = Pick<WorkerAgentTurnLaunch, 'session' | 'billing'>;

export type ClaudeWorkerRouteReference =
  WorkerAgentTurnLaunch['billing']['routes'][number];

/**
 * The provider session the harness resumes: exactly the launch's, never
 * invented or dropped. Null starts a new session.
 */
export function claudeWorkerResumeId(
  launch: Pick<ClaudeWorkerLaunch, 'session'>,
): string | null {
  return launch.session.providerSessionId;
}

/**
 * The account-proxy route reference the launch carries, or null when the
 * launch turns the proxy off or carries none. It is read, never resolved:
 * the daemon refuses an account-proxy route, so a turn that names one fails
 * typed instead of routing through it, and no key reaches the harness.
 */
export function claudeWorkerAccountProxyRoute(
  launch: Pick<ClaudeWorkerLaunch, 'billing'>,
): ClaudeWorkerRouteReference | null {
  if (launch.billing.accountProxy === 'off') return null;
  return (
    launch.billing.routes.find((route) => route.kind === 'account_proxy') ??
    null
  );
}

/** Shared by the daemon and the child after strict wire parsing. */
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
    launch.surface === 'worktree' &&
    params.materializationId === null &&
    launch.capabilities.applyGlobalPluginDefaults === false &&
    launch.billing.routes.length === 0 &&
    launch.billing.accountProxy === 'off' &&
    launch.billing.requiredAccountProxyConnectionId === null
  );
}
