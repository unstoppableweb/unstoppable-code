import { createHash } from 'node:crypto';
import type {
  WorkerAgentSubagentLaunch,
  WorkerAgentSubagentRunParams,
  WorkerAgentTurnLaunch,
  WorkerAgentTurnRunParams,
} from '@canopy/protocol/canopy-core';

import { isPluginFreeClaudeTurn } from '../claude-worker-turn';
import { pinnedConnectionIsRouted } from '../pinned-connection';
import type { AdmittedTurnApprovalKey } from './admitted-turn-approvals';

export interface ClaudeTurnCapabilities {
  readonly preferencesRevision: number;
  readonly pluginDefaultsRevision: number;
  readonly plugins: readonly unknown[];
  readonly skills: readonly unknown[];
  readonly mods: readonly unknown[];
  readonly mcpServers: readonly unknown[];
  readonly ambient: 'none' | 'present' | 'unknown';
}

export interface TurnLaunchReferencePort {
  readClaudeCapabilities?(
    scope: WorkerAgentTurnRunParams['scope'],
  ): ClaudeTurnCapabilities | null;
  hasRoot(cwdRootId: string): boolean;
  hasAdmission(
    admissionId: string,
    key: AdmittedTurnApprovalKey,
    policyRevision: number,
  ): boolean;
  servesRoute(
    route: WorkerAgentTurnLaunch['billing']['routes'][number],
  ): boolean;
  hasSubagentAdmission?(
    admissionId: string,
    key: SubagentApprovalKey,
    policyRevision: number,
  ): boolean;
}

export interface SubagentApprovalKey {
  readonly subagentRunId: string;
  readonly delegationId: string;
  readonly runGeneration: number;
  readonly scope: WorkerAgentSubagentRunParams['scope'];
}

export const TURN_LAUNCH_REFUSALS = [
  'launch_missing',
  'capability_unavailable',
  'root_unknown',
  'admission_unknown',
  'route_unserved',
  'quota_reached',
] as const;

export type TurnLaunchRefusal = (typeof TURN_LAUNCH_REFUSALS)[number];

export interface ResolvedTurnSession {
  readonly providerSessionId: string | null;
}

export type TurnLaunchResolution =
  | {
      readonly ok: true;
      readonly launch: WorkerAgentTurnLaunch;
      readonly session: ResolvedTurnSession;
    }
  | { readonly ok: false; readonly refusal: TurnLaunchRefusal };

export function claudeLaunchMatches(
  params: WorkerAgentTurnRunParams,
  port: TurnLaunchReferencePort,
): boolean {
  const projection = params.launch?.claude;
  if (!projection) {
    return (
      params.launch?.executionHarness !== 'claude' &&
      (params.providerId !== 'claude' ||
        (!port.readClaudeCapabilities &&
          params.launch?.executionHarness === null))
    );
  }
  if (!isPluginFreeClaudeTurn(params)) return false;
  try {
    const current = port.readClaudeCapabilities?.(params.scope);
    if (
      current?.ambient !== 'none' ||
      current.preferencesRevision !== projection.preferencesRevision ||
      current.pluginDefaultsRevision !== projection.pluginDefaultsRevision
    )
      return false;
    for (const refs of [
      current.plugins,
      current.skills,
      current.mods,
      current.mcpServers,
    ]) {
      if (!Array.isArray(refs) || refs.length !== 0) return false;
    }
    return (
      createHash('sha256')
        .update(JSON.stringify(current.plugins))
        .digest('hex') === projection.fingerprint
    );
  } catch {
    return false;
  }
}

export function resolveTurnLaunchReferences(
  params: WorkerAgentTurnRunParams,
  port: TurnLaunchReferencePort,
  isNativeClaudeModel?: (model: string) => boolean,
): TurnLaunchResolution {
  const launch = params.launch;
  if (!launch) return { ok: false, refusal: 'launch_missing' };
  if (launch.claude && !claudeLaunchMatches(params, port))
    return { ok: false, refusal: 'capability_unavailable' };
  if (!port.hasRoot(launch.cwdRootId))
    return { ok: false, refusal: 'root_unknown' };
  if (
    !port.hasAdmission(
      launch.approval.admissionId,
      { turnRunId: params.turnRunId, scope: params.scope },
      launch.approval.policyRevision,
    )
  )
    return { ok: false, refusal: 'admission_unknown' };
  if (!pinnedConnectionIsRouted(params.providerId, launch))
    return { ok: false, refusal: 'route_unserved' };
  if (launch.routing) {
    const { billing } = launch;
    const native = launch.routing.route === 'native_subscription';
    const ownCodexKey =
      native && params.providerId === 'codex' && launch.routing.userCredential;
    if (
      (params.providerId !== 'claude' &&
        (params.providerId !== 'codex' || (native && !ownCodexKey))) ||
      launch.executionHarness !== params.providerId ||
      billing.routes.length !== 0 ||
      billing.accountProxy !== 'off' ||
      (native &&
        [params.model, launch.model.selectedModelId].some(
          (id) =>
            id !== null &&
            (id.includes('@') || (!ownCodexKey && !isNativeClaudeModel?.(id))),
        )) ||
      (!native && launch.routing.userCredential) ||
      ((!native || ownCodexKey) && params.model === null)
    )
      return { ok: false, refusal: 'route_unserved' };
    if (native && launch.routing.quota === 'reached')
      return { ok: false, refusal: 'quota_reached' };
  }
  if (!launch.billing.routes.every((route) => port.servesRoute(route)))
    return { ok: false, refusal: 'route_unserved' };
  if (!launch.claude && !claudeLaunchMatches(params, port))
    return { ok: false, refusal: 'capability_unavailable' };
  return {
    ok: true,
    launch,
    session: { providerSessionId: launch.session.providerSessionId },
  };
}

export type SubagentLaunchResolution =
  | { readonly ok: true; readonly launch: WorkerAgentSubagentLaunch }
  | { readonly ok: false; readonly refusal: TurnLaunchRefusal };

export function resolveSubagentLaunchReferences(
  params: WorkerAgentSubagentRunParams,
  port: TurnLaunchReferencePort,
): SubagentLaunchResolution {
  const launch = params.launch;
  if (!launch) return { ok: false, refusal: 'launch_missing' };
  if (!port.hasRoot(launch.cwdRootId))
    return { ok: false, refusal: 'root_unknown' };
  if (
    !port.hasSubagentAdmission?.(
      launch.approval.admissionId,
      {
        subagentRunId: params.subagentRunId,
        delegationId: params.delegationId,
        runGeneration: params.runGeneration,
        scope: params.scope,
      },
      launch.approval.policyRevision,
    )
  )
    return { ok: false, refusal: 'admission_unknown' };
  if (!launch.billing.routes.every((route) => port.servesRoute(route)))
    return { ok: false, refusal: 'route_unserved' };
  return { ok: true, launch };
}

export const NO_TURN_LAUNCH_REFERENCES: TurnLaunchReferencePort = Object.freeze(
  {
    hasRoot: () => false,
    hasAdmission: () => false,
    servesRoute: () => false,
  },
);
