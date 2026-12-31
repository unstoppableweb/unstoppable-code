import type { WorkerAgentTurnRunParams } from '@canopy/protocol/canopy-core';
import { isServedTurnSurface } from './worker-turn-surface';

type CodexTurnLaunch = NonNullable<WorkerAgentTurnRunParams['launch']>;

export type CodexParentDelegation = NonNullable<
  CodexTurnLaunch['delegation']
> & {
  readonly surface: 'worktree-chat';
  readonly mode: 'explicit-only' | 'proactive';
};

export function codexParentDelegation(
  launch: CodexTurnLaunch | null | undefined,
): CodexParentDelegation | null {
  const delegation = launch?.delegation;
  if (
    !launch ||
    !delegation ||
    delegation.surface !== 'worktree-chat' ||
    (delegation.mode !== 'explicit-only' && delegation.mode !== 'proactive') ||
    launch.codex?.multiAgentEnabled === true
  )
    return null;
  const { mode } = delegation;
  return { ...delegation, surface: 'worktree-chat', mode };
}

export function codexSessionShape(
  session: NonNullable<WorkerAgentTurnRunParams['launch']>['session'],
): 'new' | 'resume' | 'seed' | 'fork' | null {
  const { providerSessionId, reconstructionSeedId, fork } = session;
  if (fork !== null)
    return providerSessionId === null &&
      reconstructionSeedId === null &&
      fork.forkSession === true &&
      fork.startsFresh === null &&
      fork.toolResults === null
      ? 'fork'
      : null;
  if (reconstructionSeedId !== null)
    return providerSessionId === null ? 'seed' : null;
  return providerSessionId === null ? 'new' : 'resume';
}

export type HostedCodexRefusal =
  | 'harness'
  | 'model'
  | 'session'
  | 'surface'
  | 'billing'
  | 'attachment'
  | 'plugins'
  | 'delegation'
  | 'tools';

export function hostedCodexTurnRefusal(
  params: WorkerAgentTurnRunParams,
  reloads = false,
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
  if (!isServedTurnSurface(params.scope, launch.surface)) return 'surface';
  if (
    billing.routes.length !== 0 ||
    billing.accountProxy === 'proxy' ||
    billing.requiredAccountProxyConnectionId !== null ||
    launch.routing?.quota === 'reached'
  )
    return 'billing';
  if (launch.prompt.blocks.some((block) => block.type === 'attachment'))
    return 'attachment';
  if (
    capabilities.applyGlobalPluginDefaults !== false ||
    params.materializationId !== null
  )
    return 'plugins';
  if (
    launch.delegation !== null &&
    launch.delegation.mode !== 'off' &&
    codexParentDelegation(launch) === null
  )
    return 'delegation';
  if (
    (launch.surface === 'worktree' &&
      capabilities.deferredToolsAllowed !== false &&
      !(reloads && capabilities.deferredToolsAllowed === true)) ||
    capabilities.codeGraphToolsAdvertised ||
    capabilities.rtkEnabled
  )
    return 'tools';
  return null;
}
