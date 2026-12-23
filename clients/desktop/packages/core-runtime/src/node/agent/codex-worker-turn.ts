import type { WorkerAgentTurnRunParams } from '@canopy/protocol/canopy-core';

/*
 * The narrow shape of a Codex chat turn the daemon agent host serves
 * (CAN-9909 G0-3a). Today a Codex launch meets no hosted gate in the
 * daemon's worker, so the host's Codex harness admits only what it can run
 * without main: a new or resumed thread in a worktree chat, on the native
 * subscription,
 * with no attachment, plan mode, plugin or extra tool surface. Managed
 * delegation is admitted in one exact shape only (CAN-9909 B5a, see
 * `codexParentDelegation`); native multi-agent never is.
 * Everything else is refused before the host posts ready, so the run's
 * enqueue permission is never spent on it. G0-4a P2 adds resume; forks and
 * reconstruction seeds come later.
 */

type CodexTurnLaunch = NonNullable<WorkerAgentTurnRunParams['launch']>;

/** The managed delegation a daemon-hosted Codex parent turn may run with. */
export type CodexParentDelegation = NonNullable<
  CodexTurnLaunch['delegation']
> & {
  readonly surface: 'worktree-chat';
  readonly mode: 'explicit-only' | 'proactive';
};

/**
 * CAN-9909 B5a: the one managed delegation shape a daemon-hosted Codex
 * parent runs with, or null. The worker's gate, the host's tool advertising
 * and the daemon's tool channel all read this, so none of them can admit a
 * delegation another refuses. It needs a worktree chat on an explicit mode,
 * native multi-agent off, the live personal context, and Full access: the
 * daemon has no approval bridge, and only Full access answers a delegation
 * tool without a prompt when no rule denies it (main's
 * `evaluateApproval`). The daemon additionally refuses any tool deny rule
 * before it fills this block.
 */
export function codexParentDelegation(
  launch: CodexTurnLaunch | null | undefined,
): CodexParentDelegation | null {
  const delegation = launch?.delegation;
  if (
    !launch ||
    !delegation ||
    delegation.surface !== 'worktree-chat' ||
    (delegation.mode !== 'explicit-only' && delegation.mode !== 'proactive') ||
    launch.codex?.multiAgentEnabled === true ||
    launch.approval.mode !== 'full-access' ||
    (launch.executionContext !== null && launch.executionContext !== 'personal')
  )
    return null;
  const { mode } = delegation;
  return { ...delegation, surface: 'worktree-chat', mode };
}

/** How a Codex turn starts its thread; null for a fork or a seed. */
export function codexSessionShape(
  session: NonNullable<WorkerAgentTurnRunParams['launch']>['session'],
): 'new' | 'resume' | null {
  if (session.reconstructionSeedId !== null || session.fork !== null)
    return null;
  return session.providerSessionId === null ? 'new' : 'resume';
}

export type HostedCodexRefusal =
  | 'harness'
  | 'model'
  | 'session'
  | 'surface'
  | 'owner'
  | 'billing'
  | 'attachment'
  | 'plan_mode'
  | 'plugins'
  | 'delegation'
  | 'tools';

/** Refusal only: it reads the params and nothing else. */
export function hostedCodexTurnRefusal(
  params: WorkerAgentTurnRunParams,
): HostedCodexRefusal | null {
  const { launch } = params;
  if (
    !launch ||
    params.providerId !== 'codex' ||
    launch.executionHarness !== 'codex' ||
    launch.claude !== undefined
  )
    return 'harness';
  if (params.model === null) return 'model';
  const { session, billing, capabilities } = launch;
  if (codexSessionShape(session) === null) return 'session';
  if (launch.surface !== 'worktree') return 'surface';
  if (
    launch.executionContext !== null &&
    launch.executionContext !== 'personal'
  )
    return 'owner';
  if (
    billing.routes.length !== 0 ||
    billing.accountProxy === 'proxy' ||
    billing.requiredAccountProxyConnectionId !== null ||
    launch.routing?.quota === 'reached'
  )
    return 'billing';
  if (launch.prompt.blocks.some((block) => block.type === 'attachment'))
    return 'attachment';
  if (launch.mode.planMode || launch.mode.codexProposalMode !== null)
    return 'plan_mode';
  if (
    capabilities.applyGlobalPluginDefaults !== false ||
    params.materializationId !== null
  )
    return 'plugins';
  if (
    (launch.delegation !== null &&
      launch.delegation.mode !== 'off' &&
      codexParentDelegation(launch) === null) ||
    launch.codex?.multiAgentEnabled === true
  )
    return 'delegation';
  if (
    capabilities.deferredToolsAllowed !== false ||
    capabilities.codeGraphToolsAdvertised ||
    capabilities.rtkEnabled
  )
    return 'tools';
  return null;
}
