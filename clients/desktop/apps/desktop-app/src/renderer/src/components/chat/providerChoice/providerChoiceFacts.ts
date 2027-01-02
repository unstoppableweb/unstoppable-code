import type {
  CreditsBalanceState,
  ProviderChoiceModel,
  ProviderChoiceRow,
  ProviderConnection,
  ProviderSourceFacts,
  ProviderSourceId,
} from '@canopy/app-state/provider-choice';
import type {
  AgentProviderType,
  ChatModel,
} from '@canopy/desktop-shared/types';
import { normalizeEpochMs } from '@canopy/desktop-shared/ai-credits-routing-state';
import type { ProviderModelAvailability } from '@/hooks/useProviderAvailability';

export interface DesktopChoiceModel extends ProviderChoiceModel {
  readonly id: ChatModel;
}

export type DesktopChoiceRow = ProviderChoiceRow<DesktopChoiceModel>;

export interface DesktopProviderChoiceContext {
  readonly chatKey?: string;
  readonly current: ProviderSourceId | null;
  readonly currentModel?: DesktopChoiceModel;
  readonly gatewayName?: string;
  readonly accountSources: readonly ProviderSourceFacts<DesktopChoiceModel>[];
  readonly credits: {
    readonly runsTargetModel: boolean;
    readonly defaultModel?: DesktopChoiceModel;
    readonly useBlockedReason?: string;
  };
  readonly onUse: (row: DesktopChoiceRow) => Promise<boolean>;
  readonly formatResetsAt: (resetsAt: number) => string;
}

export const DESKTOP_SUBSCRIPTION_SOURCES = ['claude', 'codex'] as const;
export type DesktopSubscriptionSource =
  (typeof DESKTOP_SUBSCRIPTION_SOURCES)[number];

type DesktopRecoverySource = DesktopSubscriptionSource | 'antigravity';

export function isDesktopSubscriptionSource(
  source: ProviderSourceId,
): source is DesktopSubscriptionSource {
  return source === 'claude' || source === 'codex';
}

export function desktopProviderConnection(
  availability: ProviderModelAvailability | undefined,
  limited: { readonly resetsAt: number | null } | null,
): ProviderConnection {
  if (availability === undefined) return { kind: 'checking' };
  const inconclusive =
    availability.nativeAuthInconclusive ?? availability.loading;
  if (availability.nativeAuth) {
    return limited !== null
      ? { kind: 'limited', resetsAt: limited.resetsAt }
      : { kind: 'ready' };
  }
  return inconclusive ? { kind: 'checking' } : { kind: 'not-connected' };
}

export interface DesktopAccountSourcesInput {
  readonly modelProvider: AgentProviderType;
  readonly modelRunsNatively: boolean;
  readonly availability: Readonly<
    Partial<Record<AgentProviderType, ProviderModelAvailability>>
  >;
  readonly limited: DesktopUsageLimits;
  readonly antigravityModel?: DesktopChoiceModel;
  readonly defaultModelFor: (
    provider: DesktopSubscriptionSource,
  ) => DesktopChoiceModel | undefined;
  readonly blockedReasonFor?: (
    provider: DesktopRecoverySource,
  ) => string | undefined;
  readonly equivalentModelFor?: (
    provider: DesktopSubscriptionSource,
  ) => DesktopChoiceModel | undefined;
}

export type DesktopUsageLimits = Readonly<
  Partial<Record<AgentProviderType, { readonly resetsAt: number | null }>>
>;

export function accountUsageLimits(
  recorded: readonly (
    | {
        readonly provider: AgentProviderType;
        readonly resetsAt?: number;
      }
    | undefined
  )[],
  own: {
    readonly provider: AgentProviderType;
    readonly resetsAt?: number;
  } | null,
  now: number,
): DesktopUsageLimits {
  const limits: Partial<
    Record<AgentProviderType, { readonly resetsAt: number | null }>
  > = {};
  const ms = (resetsAt: number | undefined): number | null =>
    typeof resetsAt === 'number' ? (normalizeEpochMs(resetsAt) ?? null) : null;
  for (const entry of recorded) {
    if (entry === undefined) continue;
    const resetsAt = ms(entry.resetsAt);
    if (resetsAt === null || resetsAt <= now) continue;
    const prior = limits[entry.provider]?.resetsAt;
    if (prior == null || resetsAt > prior) {
      limits[entry.provider] = { resetsAt };
    }
  }
  if (own !== null && limits[own.provider] === undefined) {
    limits[own.provider] = { resetsAt: ms(own.resetsAt) };
  }
  return limits;
}

export function buildDesktopAccountSources({
  modelProvider,
  modelRunsNatively,
  availability,
  limited,
  antigravityModel,
  defaultModelFor,
  blockedReasonFor,
  equivalentModelFor,
}: DesktopAccountSourcesInput): ProviderSourceFacts<DesktopChoiceModel>[] {
  const sources: readonly DesktopRecoverySource[] =
    antigravityModel !== undefined
      ? [...DESKTOP_SUBSCRIPTION_SOURCES, 'antigravity']
      : DESKTOP_SUBSCRIPTION_SOURCES;
  return sources.map((source) => {
    const subscription = isDesktopSubscriptionSource(source);
    const defaultModel = subscription
      ? defaultModelFor(source)
      : antigravityModel;
    const blockedReason = blockedReasonFor?.(source);
    const equivalentModel = subscription
      ? equivalentModelFor?.(source)
      : undefined;
    return {
      source,
      connection: desktopProviderConnection(
        availability[source],
        limited[source] ?? null,
      ),
      connectable: subscription,
      runsTargetModel: modelRunsNatively && modelProvider === source,
      ...(defaultModel !== undefined ? { defaultModel } : {}),
      ...(equivalentModel !== undefined ? { equivalentModel } : {}),
      ...(blockedReason !== undefined ? { blockedReason } : {}),
    };
  });
}

export interface DesktopGatewaySourceInput {
  readonly configured: boolean;
  readonly keyHeld: boolean;
  readonly switchModel?: DesktopChoiceModel;
  readonly chatOnGateway: boolean;
  readonly equivalentModel?: DesktopChoiceModel;
  readonly blockedReason?: string;
}

export function buildDesktopGatewaySource({
  configured,
  keyHeld,
  switchModel,
  chatOnGateway,
  equivalentModel,
  blockedReason,
}: DesktopGatewaySourceInput): ProviderSourceFacts<DesktopChoiceModel> {
  const ready =
    configured && (keyHeld || switchModel !== undefined || chatOnGateway);
  return {
    source: 'gateway',
    connection: ready ? { kind: 'ready' } : { kind: 'not-connected' },
    connectable: true,
    runsTargetModel: chatOnGateway,
    ...(ready && switchModel !== undefined
      ? { defaultModel: switchModel }
      : {}),
    ...(ready && equivalentModel !== undefined ? { equivalentModel } : {}),
    ...(blockedReason !== undefined ? { blockedReason } : {}),
  };
}

export function desktopCreditsBalance(input: {
  readonly settled: boolean;
  readonly canSpend: boolean;
  readonly inconclusive: boolean;
}): CreditsBalanceState {
  if (!input.settled || input.inconclusive) return 'unknown';
  return input.canSpend ? 'spendable' : 'empty';
}
