import type { WorkerPipelineOwnerValues } from '@canopy/protocol/canopy-core';
import { managedAiCreditsChildValues } from '../pipeline/host/managed-owner';
import {
  isSameDaemonGatewayRoute,
  listDaemonGatewayModels,
  type DaemonGatewayModel,
  type DaemonModelGatewayIndex,
} from './gateway-index';

/*
 * CAN-10600 (G-4a-2): the child configuration of a daemon gateway route, as
 * main builds it for an organization or Personal gateway
 * (`ai-credits-routing.ts`). Pure: nothing calls these until G-4b admits
 * gateway routes. The child gets only the loopback route; the gateway key
 * stays in the daemon.
 */

/** Codex's provider id for an organization or Personal gateway, as main names it. */
const ORG_GATEWAY_CODEX_PROVIDER_ID = 'canopy_org_gateway';

type ChildValues = Omit<WorkerPipelineOwnerValues, 'requestId'>;

/** The opened route's child-only configuration (`DaemonGatewayRouteOpen`'s `child`). */
export interface DaemonGatewayChildRoute {
  readonly baseUrl: string;
  readonly authToken: string;
  readonly routeSecret: string;
}

/** Claude Code's alias and small-fast settings a gateway route maps. */
export interface DaemonGatewayClaudeSideModelEnv {
  readonly ANTHROPIC_DEFAULT_HAIKU_MODEL: string;
  readonly ANTHROPIC_DEFAULT_SONNET_MODEL: string;
  readonly ANTHROPIC_DEFAULT_OPUS_MODEL: string;
  readonly ANTHROPIC_SMALL_FAST_MODEL: string;
}

export interface DaemonGatewayRouteModels {
  /** The binding's `requestModels`: body `model` → `<id>@<orgId>`. */
  readonly requestModels: Readonly<Record<string, string>>;
  /** A Claude route's side models, each a slug in `requestModels`. */
  readonly claudeSideModels?: DaemonGatewayClaudeSideModelEnv;
}

/** The tier as a whole id segment (`anthropic/claude-haiku-5.5`), never inside another word. */
const isTier = (slug: string, tier: string): boolean =>
  new RegExp(`(^|[/._-])${tier}([/._-]|$)`).test(slug.toLowerCase());

/**
 * The models a gateway route carries. A Claude route also maps Claude Code's
 * side requests (the haiku, sonnet and opus aliases, the small-fast model),
 * which name built-in ids no gateway serves, to the same gateway's Claude
 * model of that tier, its newest version, else the bound model, as main's
 * `orgGatewayClaudeSideModelEnv` does. A sibling the governed check blocks
 * never stands in. Subagents aren't pinned, and the daemon has no built-in
 * side models to map.
 */
export function daemonGatewayRouteModels(input: {
  readonly index: DaemonModelGatewayIndex;
  readonly bound: DaemonGatewayModel;
  /** The route's governed check of one `<id>@<orgId>` sibling. */
  readonly allowed: (governedModelId: string) => boolean;
}): DaemonGatewayRouteModels {
  const { bound } = input;
  const slug = bound.model.gatewayId;
  const requestModels: Record<string, string> = { [slug]: bound.modelId };
  if (bound.model.harness !== 'claude') return { requestModels };
  // The same gateway only: a Bob chat never borrows a LiteLLM helper.
  const siblings = listDaemonGatewayModels(input.index).filter(
    (candidate) =>
      candidate.organizationId === bound.organizationId &&
      isSameDaemonGatewayRoute(candidate.route, bound.route) &&
      candidate.model.harness === 'claude' &&
      input.allowed(candidate.modelId),
  );
  const pick = (tier: 'haiku' | 'sonnet' | 'opus'): string => {
    if (isTier(slug, tier)) return slug;
    const newest = siblings
      .filter((candidate) => isTier(candidate.model.gatewayId, tier))
      .sort((left, right) =>
        right.model.gatewayId.localeCompare(left.model.gatewayId, undefined, {
          numeric: true,
        }),
      )[0];
    if (newest === undefined) return slug;
    requestModels[newest.model.gatewayId] ??= newest.modelId;
    return newest.model.gatewayId;
  };
  const haiku = pick('haiku');
  return {
    requestModels,
    claudeSideModels: {
      ANTHROPIC_DEFAULT_HAIKU_MODEL: haiku,
      ANTHROPIC_DEFAULT_SONNET_MODEL: pick('sonnet'),
      ANTHROPIC_DEFAULT_OPUS_MODEL: pick('opus'),
      ANTHROPIC_SMALL_FAST_MODEL: haiku,
    },
  };
}

/**
 * A Claude child's environment on a gateway route: the managed route's, on
 * the bound model's slug, with its side models, and prompt caching off when
 * the gateway doesn't pass it through.
 */
export function daemonGatewayClaudeChildValues(input: {
  readonly child: DaemonGatewayChildRoute;
  readonly bound: DaemonGatewayModel;
  readonly sideModels: DaemonGatewayClaudeSideModelEnv;
}): ChildValues {
  const managed = managedAiCreditsChildValues({
    harness: 'claude',
    runtimeModel: input.bound.model.gatewayId,
    baseUrl: input.child.baseUrl,
    authToken: input.child.authToken,
    routeSecret: input.child.routeSecret,
    guest: false,
  });
  return {
    env: {
      ...managed.env,
      ...input.sideModels,
      ...(input.bound.promptCachePassthrough
        ? {}
        : { DISABLE_PROMPT_CACHING: '1' }),
    },
  };
}

/**
 * A Codex child's provider on a gateway route: the Responses API to the
 * loopback route, the route secret from the environment and never an OpenAI
 * login, on the bound model's slug.
 */
export function daemonGatewayCodexChildValues(input: {
  readonly child: Pick<DaemonGatewayChildRoute, 'baseUrl' | 'routeSecret'>;
  readonly bound: DaemonGatewayModel;
}): ChildValues {
  // The managed route's Responses provider, under main's gateway provider.
  return managedAiCreditsChildValues({
    harness: 'codex',
    runtimeModel: input.bound.model.gatewayId,
    baseUrl: input.child.baseUrl,
    authToken: '',
    routeSecret: input.child.routeSecret,
    guest: false,
    providerId: ORG_GATEWAY_CODEX_PROVIDER_ID,
    providerName: 'Organization Gateway',
  });
}
