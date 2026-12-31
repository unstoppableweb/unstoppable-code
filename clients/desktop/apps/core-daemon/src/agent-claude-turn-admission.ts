import { isServedTurnSurface } from '@canopy/core-runtime/node/agent/worker-turn-surface';
import type { ClaudeTurnCapabilities } from '@canopy/core-runtime/node/agent/turns';
import { pinnedConnectionIsRouted } from '@canopy/core-runtime/node/agent/daemon-host-protocol';
import {
  WORKER_AGENT_HARNESSES,
  type WorkerAgentTurnLaunch,
  type WorkerAgentTurnRoutingRoute,
  type WorkerAgentTurnRunParams,
  type WorkerAgentTurnScope,
} from '@canopy/protocol/canopy-core';
import type { PreferencesData } from '@canopy/protocol/preferences';
import { wideParentDelegation } from './delegated-child-policy';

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

export interface HostedClaudeFacts {
  readonly turnRunId: string;
  readonly scope: WorkerAgentTurnScope;
  readonly cwdRootId: string;
  readonly owner: 'personal' | 'organization' | 'unknown';
  readonly isolatedCapabilities?: ClaudeTurnCapabilities;
  readonly nativeBilling: boolean;
  readonly proxyDisabled: boolean;
  readonly leasedRoute?: Exclude<
    WorkerAgentTurnRoutingRoute,
    'native_subscription'
  >;
  readonly leasedConnectionId?: string;
  readonly workContext?: string;
  readonly modelPermitted: boolean;
  readonly servesCodeGraph?: boolean;
  readonly secrets?: {
    readonly current: boolean;
    readonly allChats: Presence;
    readonly files: Presence;
    readonly ambient: Presence;
    readonly guarded?: boolean;
  };
  readonly defaultProfile?: boolean;
  readonly equivalentCredentials?: boolean;
  readonly providerSessionId?: string | null;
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

export function isAdmittedClaudeSession(
  session: WorkerAgentTurnLaunch['session'],
): boolean {
  const { providerSessionId, reconstructionSeedId, fork } = session;
  if (reconstructionSeedId !== null) return false;
  if (fork === null) return true;
  if (
    fork.toolResults !== null &&
    (providerSessionId === null ||
      fork.resumeAt === null ||
      fork.toolResults.length === 0 ||
      new Set(fork.toolResults.map(({ toolUseId }) => toolUseId)).size !==
        fork.toolResults.length)
  )
    return false;
  return providerSessionId !== null
    ? fork.forkSession === true && fork.startsFresh === null
    : fork.forkSession === null &&
        fork.resumeAt === null &&
        fork.startsFresh === true;
}

export function turnRtkEnabled(
  { capabilities }: Pick<WorkerAgentTurnLaunch, 'capabilities'>,
  preferences: Pick<PreferencesData, 'rtkEnabled'>,
): boolean {
  return capabilities.rtkEnabled !== false && preferences.rtkEnabled !== false;
}

export function hostedClaudeRefusal(
  params: WorkerAgentTurnRunParams,
  launch: WorkerAgentTurnLaunch,
  facts?: HostedClaudeFacts,
  harness = false,
): HostedClaudeRefusal | null {
  if (
    params.providerId !== 'claude' ||
    (launch.executionHarness !== null &&
      launch.executionHarness !== 'claude') ||
    launch.codex !== null
  )
    return 'harness';
  const { session, billing, capabilities } = launch;
  if (!isAdmittedClaudeSession(session)) return 'session';
  if (!isServedTurnSurface(params.scope, launch.surface)) return 'surface';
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
    (facts.providerSessionId ?? null) !== session.providerSessionId &&
    session.fork?.startsFresh !== true
  )
    return 'session';
  const personalContext =
    launch.executionContext === null || launch.executionContext === 'personal';
  if (
    facts.owner === 'personal'
      ? !personalContext
      : facts.owner !== 'organization' ||
        personalContext ||
        facts.workContext !== launch.executionContext
  )
    return 'owner';
  if (
    billing.routes.length !== 0 ||
    billing.accountProxy === 'proxy' ||
    billing.requiredAccountProxyConnectionId !==
      (facts.leasedConnectionId ?? null) ||
    !pinnedConnectionIsRouted(params.providerId, launch)
  )
    return 'billing';
  const route = launch.routing?.route ?? 'native_subscription';
  if (
    route === 'native_subscription'
      ? !facts.nativeBilling ||
        !facts.proxyDisabled ||
        facts.leasedRoute !== undefined
      : facts.leasedRoute !== route
  )
    return 'billing';
  if (!facts.modelPermitted) return 'model';
  if (launch.prompt.blocks.some((block) => block.type === 'attachment'))
    return 'attachment';
  if (launch.mode.codexProposalMode !== null) return 'plan_mode';
  if (
    capabilities.applyGlobalPluginDefaults !== false ||
    params.materializationId !== null
  )
    return 'plugins';
  if (
    launch.delegation !== null &&
    launch.delegation.mode !== 'off' &&
    wideParentDelegation({ providerId: params.providerId, launch }) === null
  )
    return 'delegation';
  if (
    capabilities.deferredToolsAllowed === null ||
    (capabilities.codeGraphToolsAdvertised && facts.servesCodeGraph !== true)
  )
    return 'tools';

  const secrets = facts.secrets;
  if (!secrets?.current) return 'secret_guards_unavailable';
  if (secrets.guarded !== true) {
    const presence = [secrets.allChats, secrets.files, secrets.ambient];
    if (presence.includes('present')) return 'secrets_present';
    if (presence.some((fact) => fact !== 'absent'))
      return 'secret_guards_unavailable';
  }
  if (facts.defaultProfile !== true || facts.equivalentCredentials !== true)
    return 'native_auth';
  return harness ? null : 'hosted_session_unsupported';
}
