import type { WorkerPipelineOwnerValues } from '@canopy/protocol/canopy-core';
import { managedAiCreditsChildValues } from '../pipeline/host/managed-owner';
import {
  isSameDaemonGatewayRoute,
  listDaemonGatewayModels,
  type DaemonGatewayModel,
  type DaemonModelGatewayIndex,
} from './gateway-index';

const ORG_GATEWAY_CODEX_PROVIDER_ID = 'canopy_org_gateway';

type ChildValues = Omit<WorkerPipelineOwnerValues, 'requestId'>;

export interface DaemonGatewayChildRoute {
  readonly baseUrl: string;
  readonly authToken: string;
  readonly routeSecret: string;
}

export interface DaemonGatewayClaudeSideModelEnv {
  readonly ANTHROPIC_DEFAULT_HAIKU_MODEL: string;
  readonly ANTHROPIC_DEFAULT_SONNET_MODEL: string;
  readonly ANTHROPIC_DEFAULT_OPUS_MODEL: string;
  readonly ANTHROPIC_SMALL_FAST_MODEL: string;
}

export interface DaemonGatewayRouteModels {
  readonly requestModels: Readonly<Record<string, string>>;
  readonly claudeSideModels?: DaemonGatewayClaudeSideModelEnv;
}

const isTier = (slug: string, tier: string): boolean =>
  new RegExp(`(^|[/._-])${tier}([/._-]|$)`).test(slug.toLowerCase());

export function daemonGatewayRouteModels(input: {
  readonly index: DaemonModelGatewayIndex;
  readonly bound: DaemonGatewayModel;
  readonly allowed: (governedModelId: string) => boolean;
}): DaemonGatewayRouteModels {
  const { bound } = input;
  const slug = bound.model.gatewayId;
  const requestModels: Record<string, string> = { [slug]: bound.modelId };
  if (bound.model.harness !== 'claude') return { requestModels };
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

export function daemonGatewayCodexChildValues(input: {
  readonly child: Pick<DaemonGatewayChildRoute, 'baseUrl' | 'routeSecret'>;
  readonly bound: DaemonGatewayModel;
}): ChildValues {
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
