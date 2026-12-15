import type { WorkerAgentTurnRunParams } from '@canopy/protocol/canopy-core';

/*
 * The narrow shape of a Codex chat turn the daemon agent host serves
 * (CAN-9909 G0-3a). Today a Codex launch meets no hosted gate in the
 * daemon's worker, so the host's Codex harness admits only what it can run
 * without main: a new thread in a worktree chat, on the native subscription,
 * with no attachment, plan mode, plugin, delegation or extra tool surface.
 * Everything else is refused before the host posts ready, so the run's
 * enqueue permission is never spent on it. Session continuation (resume,
 * reconstruction seeds, fork) comes with G0-4a.
 */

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
  if (
    session.providerSessionId !== null ||
    session.reconstructionSeedId !== null ||
    session.fork !== null
  )
    return 'session';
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
    (launch.delegation !== null && launch.delegation.mode !== 'off') ||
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
