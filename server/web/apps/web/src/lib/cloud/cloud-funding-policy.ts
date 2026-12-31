import 'server-only';
import { Prisma } from '../../../generated/client';
import { getSpendableBalance } from '@/lib/billing/ledger-service';
import type { FundingOrganization } from '@/lib/llm-proxy/billing-source';
import { resolveCloudGatewayKey } from '@/lib/model-gateway/cloud-key';
import { resolveByokModelGatewayId } from '@/lib/model-gateway/cloud-model-id';
import { resolvePersonalGatewayScope } from '@/lib/model-gateway/service';
import { readSavedProviderKeys } from '@/lib/model-provider-keys/provider-key-service';
import { prisma } from '@/lib/prisma';
import {
  assertSpendableBalance,
  CloudBillingError,
  CloudOwnKeyLimitError,
} from './cloud-billing';
import {
  loadProviderKeyTwins,
  providerModelListed,
} from './cloud-provider-key-models';

export type CloudModelRoute = 'credits' | 'ai-gateway' | 'provider-key';

export function cloudModelRouteOf(
  gatewayId: string | null | undefined,
): CloudModelRoute {
  if (gatewayId?.startsWith('byog/')) return 'ai-gateway';
  if (gatewayId?.startsWith('byok/')) return 'provider-key';
  return 'credits';
}

export type CloudFundingNeed =
  | {
      readonly kind: 'model';
      readonly modelGatewayId: () => Promise<string | undefined>;
    }
  | { readonly kind: 'compute' };

export type CloudFundingDecision =
  | { readonly funded: true; readonly payer: 'credits' | 'own-key-allowance' }
  | { readonly funded: false; readonly reason: 'insufficient_credits' }
  | {
      readonly funded: false;
      readonly reason: 'own_key_compute_limit';
      readonly resetsAt: Date;
    };

export const OWN_KEY_COMPUTE_CAP_ENV = 'CLOUD_OWN_KEY_COMPUTE_USD_PER_MONTH';

export function ownKeyComputeCapUsd(
  env: Readonly<Record<string, string | undefined>> = process.env,
): Prisma.Decimal {
  const raw = env[OWN_KEY_COMPUTE_CAP_ENV]?.trim() ?? '';
  if (!/^\d+(?:\.\d+)?$/.test(raw)) return new Prisma.Decimal(0);
  const cap = new Prisma.Decimal(raw);
  return cap.gt(0) ? cap : new Prisma.Decimal(0);
}

export function utcMonthStart(at: Date): Date {
  return new Date(Date.UTC(at.getUTCFullYear(), at.getUTCMonth(), 1));
}

export function nextUtcMonthStart(at: Date): Date {
  return new Date(Date.UTC(at.getUTCFullYear(), at.getUTCMonth() + 1, 1));
}

export const CLOUD_FUNDING_POLICY_DEPS: { now: () => Date } = {
  now: () => new Date(),
};

async function creditsFund(
  userId: number,
  ownerOrganization: FundingOrganization | null,
): Promise<boolean> {
  try {
    await assertSpendableBalance(userId, ownerOrganization);
    return true;
  } catch (error) {
    if (error instanceof CloudBillingError) return false;
    throw error;
  }
}

function allowanceAvailable(): boolean {
  return ownKeyComputeCapUsd().gt(0);
}

async function usableGateway(userId: number): Promise<boolean> {
  try {
    const scope = await resolvePersonalGatewayScope(userId);
    return (
      await resolveCloudGatewayKey({
        userId,
        organizationId: scope.externalId,
      })
    ).ok;
  } catch {
    return false;
  }
}

async function usableProviderKey(
  userId: number,
  twin: {
    readonly provider: 'anthropic' | 'openai';
    readonly providerModelId: string;
  },
): Promise<boolean> {
  return (await readSavedProviderKeys(userId)).some(
    (key) =>
      key.provider === twin.provider &&
      (!key.modelsListed ||
        providerModelListed(twin.providerModelId, key.modelIds)),
  );
}

export async function readUsableOwnSources(userId: number): Promise<{
  readonly anthropic: boolean;
  readonly openai: boolean;
  readonly gateway: boolean;
}> {
  const [saved, gateway] = await Promise.all([
    readSavedProviderKeys(userId),
    usableGateway(userId),
  ]);
  return {
    anthropic: saved.some((key) => key.provider === 'anthropic'),
    openai: saved.some((key) => key.provider === 'openai'),
    gateway,
  };
}

async function usableSourceFor(
  userId: number,
  need: CloudFundingNeed,
): Promise<boolean> {
  if (need.kind === 'compute') {
    const sources = await readUsableOwnSources(userId);
    return sources.anthropic || sources.openai || sources.gateway;
  }
  const gatewayId = await need.modelGatewayId();
  const route = cloudModelRouteOf(gatewayId);
  if (route === 'credits' || gatewayId === undefined) return false;
  if (route === 'ai-gateway') return usableGateway(userId);
  const twin = resolveByokModelGatewayId(gatewayId, {
    userId,
    models: await loadProviderKeyTwins(),
  });
  return twin !== null && usableProviderKey(userId, twin);
}

async function usedThisMonthUsd(
  userId: number,
  at: Date,
): Promise<Prisma.Decimal> {
  const row = await prisma.cloudOwnKeyComputeUsage.findUnique({
    where: {
      userId_periodStart: { userId, periodStart: utcMonthStart(at) },
    },
    select: { usedCostUsd: true },
  });
  return row?.usedCostUsd ?? new Prisma.Decimal(0);
}

export async function decideOwnKeyAllowance(input: {
  readonly userId: number;
  readonly ownerOrganization: FundingOrganization | null;
  readonly need: CloudFundingNeed;
  readonly cloudRun?: boolean;
}): Promise<CloudFundingDecision> {
  const refused = { funded: false, reason: 'insufficient_credits' } as const;
  if (input.ownerOrganization !== null || input.cloudRun === true)
    return refused;
  if (
    input.need.kind === 'model' &&
    cloudModelRouteOf(
      await input.need.modelGatewayId().catch(() => undefined),
    ) === 'credits'
  )
    return refused;
  if (!allowanceAvailable()) return refused;
  if (!(await usableSourceFor(input.userId, input.need))) return refused;
  const now = CLOUD_FUNDING_POLICY_DEPS.now();
  const used = await usedThisMonthUsd(input.userId, now);
  if (used.gte(ownKeyComputeCapUsd()))
    return {
      funded: false,
      reason: 'own_key_compute_limit',
      resetsAt: nextUtcMonthStart(now),
    };
  return { funded: true, payer: 'own-key-allowance' };
}

function memoized(need: CloudFundingNeed): CloudFundingNeed {
  if (need.kind === 'compute') return need;
  let resolved: Promise<string | undefined> | undefined;
  return {
    kind: 'model',
    modelGatewayId: () => (resolved ??= need.modelGatewayId()),
  };
}

export async function decideCloudFunding(input: {
  readonly userId: number;
  readonly ownerOrganization: FundingOrganization | null;
  readonly need: CloudFundingNeed;
  readonly cloudRun?: boolean;
}): Promise<CloudFundingDecision> {
  if (await creditsFund(input.userId, input.ownerOrganization))
    return { funded: true, payer: 'credits' };
  return decideOwnKeyAllowance({ ...input, need: memoized(input.need) });
}

export async function assertCloudFunding(input: {
  readonly userId: number;
  readonly ownerOrganization: FundingOrganization | null;
  readonly need: CloudFundingNeed;
  readonly cloudRun?: boolean;
}): Promise<void> {
  const decision = await decideCloudFunding(input);
  if (decision.funded) return;
  if (decision.reason === 'own_key_compute_limit')
    throw new CloudOwnKeyLimitError(decision.resetsAt);
  throw new CloudBillingError('Not enough AI credits to continue.');
}

export async function resolveSandboxComputePayer(input: {
  readonly userId: number;
  readonly ownerOrganization: FundingOrganization | null;
  readonly cloudRun: boolean;
}): Promise<'credits' | 'own-key-allowance'> {
  if (input.cloudRun || input.ownerOrganization !== null) return 'credits';
  if (ownKeyComputeCapUsd().lte(0)) return 'credits';
  if ((await getSpendableBalance({ userId: input.userId })) > 0)
    return 'credits';
  const decision = await decideOwnKeyAllowance({
    userId: input.userId,
    ownerOrganization: null,
    need: { kind: 'compute' },
  });
  return decision.funded ? decision.payer : 'credits';
}

export interface OwnKeyComputeStatus {
  readonly available: boolean;
  readonly limitReached: boolean;
  readonly resetsAt: string;
  readonly connected: {
    readonly anthropic: boolean;
    readonly openai: boolean;
    readonly gateway: boolean;
  };
}

export async function readOwnKeyComputeStatus(input: {
  readonly userId: number;
  readonly ownerOrganization: FundingOrganization | null;
}): Promise<OwnKeyComputeStatus> {
  const now = CLOUD_FUNDING_POLICY_DEPS.now();
  const resetsAt = nextUtcMonthStart(now).toISOString();
  const available = input.ownerOrganization === null && allowanceAvailable();
  const connected = await readUsableOwnSources(input.userId);
  const limitReached = available
    ? (await usedThisMonthUsd(input.userId, now)).gte(ownKeyComputeCapUsd())
    : false;
  return { available, limitReached, resetsAt, connected };
}

export async function recordOwnKeyComputeUsage(
  tx: Prisma.TransactionClient,
  input: {
    readonly userId: number;
    readonly settledAt: Date;
    readonly costUsd: Prisma.Decimal;
    readonly runningMs: bigint;
  },
): Promise<void> {
  if (input.costUsd.lte(0)) return;
  const periodStart = utcMonthStart(input.settledAt);
  await tx.$executeRaw`
    INSERT INTO cloud_own_key_compute_usages (user_id, period_start, used_cost_usd, used_running_ms, updated_at)
    VALUES (${input.userId}, ${periodStart}, ${input.costUsd}, ${input.runningMs}, now())
    ON CONFLICT (user_id, period_start) DO UPDATE SET
      used_cost_usd = cloud_own_key_compute_usages.used_cost_usd + EXCLUDED.used_cost_usd,
      used_running_ms = cloud_own_key_compute_usages.used_running_ms + EXCLUDED.used_running_ms,
      updated_at = now()
  `;
}

export async function cloudModelGatewayIdOf(
  userId: number,
  modelDefinitionId: string | null | undefined,
): Promise<string | undefined> {
  if (!modelDefinitionId) return undefined;
  if (cloudModelRouteOf(modelDefinitionId) !== 'credits')
    return modelDefinitionId;
  const account = await prisma.cloudAccount.findUnique({
    where: { userId },
    select: { coreContextAccountId: true },
  });
  if (!account?.coreContextAccountId) return undefined;
  const { getCoreFacade } = await import('@/lib/agentic-core/core-facade');
  const definition = (
    await getCoreFacade().listAccountModelDefinitions(
      account.coreContextAccountId,
    )
  ).find((candidate) => candidate.id === modelDefinitionId);
  return cloudModelRouteOf(definition?.gatewayId) === 'credits'
    ? undefined
    : (definition?.gatewayId ?? undefined);
}

export function modelFundingNeed(
  userId: number,
  modelDefinitionId: () => Promise<string | null | undefined>,
): CloudFundingNeed {
  return {
    kind: 'model',
    modelGatewayId: async () =>
      cloudModelGatewayIdOf(userId, await modelDefinitionId()),
  };
}
