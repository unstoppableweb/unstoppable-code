import {
  WORKER_AGENT_HARNESSES,
  type WorkerAgentTurnLaunch,
  type WorkerAgentTurnRunParams,
  type WorkerAgentTurnScope,
} from '@canopy/protocol/canopy-core';

/** Only a known, explicit matching pair proves this is unrelated transport. */
export function isOtherAgentTurn(
  providerId: string,
  launch: WorkerAgentTurnLaunch,
): boolean {
  const harness = launch.executionHarness;
  return (
    harness !== null &&
    harness !== 'claude' &&
    providerId === harness &&
    WORKER_AGENT_HARNESSES.includes(harness)
  );
}

type Presence = 'unknown' | 'present' | 'absent';

/**
 * Daemon-local facts for one attempt. No producer is composed. A clean chat
 * cannot establish absence in other chats, files or the ambient environment.
 * Credential equivalence includes the user, executable, cwd, environment,
 * settings, helpers and provider route, even with the default profile.
 */
export interface HostedClaudeFacts {
  readonly turnRunId: string;
  readonly scope: WorkerAgentTurnScope;
  readonly cwdRootId: string;
  readonly owner: 'personal' | 'organization' | 'unknown';
  readonly nativeBilling: boolean;
  readonly proxyDisabled: boolean;
  readonly modelPermitted: boolean;
  readonly secrets?: {
    readonly current: boolean;
    readonly allChats: Presence;
    readonly files: Presence;
    readonly ambient: Presence;
  };
  readonly defaultProfile?: boolean;
  readonly equivalentCredentials?: boolean;
}

export type HostedClaudeRefusal =
  | 'harness'
  | 'session'
  | 'surface'
  | 'scope'
  | 'owner'
  | 'billing'
  | 'model'
  | 'attachment'
  | 'plan_mode'
  | 'plugins'
  | 'delegation'
  | 'tools'
  | 'secret_guards_unavailable'
  | 'secrets_present'
  | 'native_auth'
  | 'hosted_session_unsupported';

/** Refusal only. Never consult a broker, open a store or start an SDK here. */
export function hostedClaudeRefusal(
  params: WorkerAgentTurnRunParams,
  launch: WorkerAgentTurnLaunch,
  facts?: HostedClaudeFacts,
): HostedClaudeRefusal {
  if (
    params.providerId !== 'claude' ||
    (launch.executionHarness !== null &&
      launch.executionHarness !== 'claude') ||
    launch.codex !== null
  )
    return 'harness';
  const { session, billing, capabilities } = launch;
  if (
    session.providerSessionId !== null ||
    session.reconstructionSeedId !== null ||
    session.fork !== null
  )
    return 'session';
  if (launch.surface !== 'worktree') return 'surface';
  if (
    !facts ||
    facts.turnRunId !== params.turnRunId ||
    facts.cwdRootId !== launch.cwdRootId ||
    facts.scope.workspaceId !== params.scope.workspaceId ||
    facts.scope.worktreeId !== params.scope.worktreeId ||
    facts.scope.chatId !== params.scope.chatId
  )
    return 'scope';
  if (
    facts.owner !== 'personal' ||
    (launch.executionContext !== null && launch.executionContext !== 'personal')
  )
    return 'owner';
  if (
    !facts.nativeBilling ||
    !facts.proxyDisabled ||
    billing.routes.length !== 0 ||
    billing.accountProxy === 'proxy' ||
    billing.requiredAccountProxyConnectionId !== null
  )
    return 'billing';
  if (!facts.modelPermitted) return 'model';
  if (launch.prompt.blocks.some((block) => block.type === 'attachment'))
    return 'attachment';
  if (launch.mode.planMode || launch.mode.codexProposalMode !== null)
    return 'plan_mode';
  if (
    capabilities.applyGlobalPluginDefaults !== false ||
    params.materializationId !== null
  )
    return 'plugins';
  if (launch.delegation !== null && launch.delegation.mode !== 'off')
    return 'delegation';
  if (
    capabilities.deferredToolsAllowed !== false ||
    capabilities.codeGraphToolsAdvertised ||
    capabilities.rtkEnabled
  )
    return 'tools';

  const secrets = facts.secrets;
  if (!secrets?.current) return 'secret_guards_unavailable';
  const presence = [secrets.allChats, secrets.files, secrets.ambient];
  if (presence.includes('present')) return 'secrets_present';
  if (presence.some((fact) => fact !== 'absent'))
    return 'secret_guards_unavailable';
  if (facts.defaultProfile !== true || facts.equivalentCredentials !== true)
    return 'native_auth';
  // Even complete facts cannot make a native grant safe at SDK handoff.
  return 'hosted_session_unsupported';
}
