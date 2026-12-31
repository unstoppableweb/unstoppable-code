import { createHash } from 'node:crypto';
import type {
  WorkerAgentSubagentLaunch,
  WorkerAgentSubagentRunParams,
  WorkerAgentTurnLaunch,
  WorkerAgentTurnRunParams,
} from '@canopy/protocol/canopy-core';

import { isPluginFreeClaudeTurn } from '../claude-worker-turn';
import type { AdmittedTurnApprovalKey } from './admitted-turn-approvals';

/*
 * The shared launch resolver (CAN-6995 S5c-1): what any host that serves a
 * turn from its portable launch checks before it starts anything. A host
 * resolves the launch's references through its own port: the worker root,
 * the core's admitted approval and the billing routes. A turn that carries
 * no launch, or whose references the host cannot resolve, is refused before
 * a provider process or session exists, so a host that cannot serve a turn
 * starts nothing for it. The daemon's agent worker serves only from the
 * launch: it has no staged closure to fall back to.
 */

/**
 * A scope-bound snapshot from the daemon authorities, never supplied by
 * the caller. A missing, stale or not-yet-loaded view must return null.
 * Reads are synchronous so no queued update can interleave with the post.
 */
export interface ClaudeTurnCapabilities {
  readonly preferencesRevision: number;
  readonly pluginDefaultsRevision: number;
  readonly plugins: readonly unknown[];
  readonly skills: readonly unknown[];
  readonly mods: readonly unknown[];
  readonly mcpServers: readonly unknown[];
  readonly ambient: 'none' | 'present' | 'unknown';
}

/** How a serving host resolves a launch's references. */
export interface TurnLaunchReferencePort {
  readClaudeCapabilities?(
    scope: WorkerAgentTurnRunParams['scope'],
  ): ClaudeTurnCapabilities | null;
  /** Whether this host serves the worker root. */
  hasRoot(cwdRootId: string): boolean;
  /**
   * Whether the core admitted this approval for this turn at this revision.
   * The host reads the admitted rules by the id, never from the launch.
   */
  hasAdmission(
    admissionId: string,
    key: AdmittedTurnApprovalKey,
    policyRevision: number,
  ): boolean;
  /** Whether this host serves the billing route. */
  servesRoute(
    route: WorkerAgentTurnLaunch['billing']['routes'][number],
  ): boolean;
  /**
   * Whether the core admitted this approval for this subagent run at this
   * revision (CAN-9909). Admitted turn approvals are keyed by turn run, so a
   * subagent needs its own key. A port without it resolves no subagent
   * admission, and every subagent run is refused `admission_unknown`.
   */
  hasSubagentAdmission?(
    admissionId: string,
    key: SubagentApprovalKey,
    policyRevision: number,
  ): boolean;
}

/** What a subagent run's admitted approval is keyed by. */
export interface SubagentApprovalKey {
  readonly subagentRunId: string;
  readonly delegationId: string;
  readonly runGeneration: number;
  readonly scope: WorkerAgentSubagentRunParams['scope'];
}

export const TURN_LAUNCH_REFUSALS = [
  /** The params carry no launch; only a host that staged the run serves it. */
  'launch_missing',
  'capability_unavailable',
  'root_unknown',
  'admission_unknown',
  'route_unserved',
  'quota_reached',
] as const;

export type TurnLaunchRefusal = (typeof TURN_LAUNCH_REFUSALS)[number];

/** The provider session the turn starts in. */
export interface ResolvedTurnSession {
  /** The provider conversation to resume; null starts a new session. */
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
    // The existing generic harness has no capability authority. Once
    // composed, a Claude send cannot bypass it by omitting the member.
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
    // Without selection authority the only canonical pair list is [].
    // Refuse every directory before examining manifests or resolving paths.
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
    // The authority's exception may contain private configuration.
    return false;
  }
}

/** Resolves a turn's launch through the serving host's port. */
export function resolveTurnLaunchReferences(
  params: WorkerAgentTurnRunParams,
  port: TurnLaunchReferencePort,
  isNativeClaudeModel?: (model: string) => boolean,
): TurnLaunchResolution {
  const launch = params.launch;
  if (!launch) return { ok: false, refusal: 'launch_missing' };
  // A projected launch is checked against the current capabilities before
  // anything else the host resolves for it.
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
  if (launch.routing) {
    const { billing } = launch;
    if (
      params.providerId !== 'claude' ||
      launch.executionHarness !== 'claude' ||
      launch.routing.route !== 'native_subscription' ||
      billing.routes.length !== 0 ||
      billing.accountProxy !== 'off' ||
      billing.requiredAccountProxyConnectionId !== null ||
      [params.model, launch.model.selectedModelId].some(
        (id) => id !== null && (id.includes('@') || !isNativeClaudeModel?.(id)),
      )
    )
      return { ok: false, refusal: 'route_unserved' };
    if (launch.routing.quota === 'reached')
      return { ok: false, refusal: 'quota_reached' };
  }
  if (!launch.billing.routes.every((route) => port.servesRoute(route)))
    return { ok: false, refusal: 'route_unserved' };
  // An unprojected Claude turn is refused last, so every other reference
  // keeps its own answer and the refusal means only the missing projection.
  if (!launch.claude && !claudeLaunchMatches(params, port))
    return { ok: false, refusal: 'capability_unavailable' };
  return {
    ok: true,
    launch,
    // The launch's id exactly: never another session the host remembers.
    session: { providerSessionId: launch.session.providerSessionId },
  };
}

export type SubagentLaunchResolution =
  | { readonly ok: true; readonly launch: WorkerAgentSubagentLaunch }
  | { readonly ok: false; readonly refusal: TurnLaunchRefusal };

/**
 * Resolves a subagent run's launch through the serving host's port, with the
 * same checks as a turn's (CAN-9909): the worker root, the core's admitted
 * approval for this run at its revision, and every billing route. A port
 * with no subagent admission lookup refuses every run.
 */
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

/** A port that resolves nothing, for a host composed with no references. */
export const NO_TURN_LAUNCH_REFERENCES: TurnLaunchReferencePort = Object.freeze(
  {
    hasRoot: () => false,
    hasAdmission: () => false,
    servesRoute: () => false,
  },
);
