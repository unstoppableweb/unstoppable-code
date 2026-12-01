// ---------------------------------------------------------------------------
// One funding policy for cloud chats.
//
// Every paid boundary (chat create, turn, continuation, Cowork eager mint,
// sandbox wake, worktree compute, session-token mint) asks one question: can
// this account fund this need right now? In order:
//
//   1. A wallet above 0 or an eligible owner pool funds it, and credits pay.
//      Today's logic, unchanged and evaluated first, so a funded user pays no
//      extra latency and no extra queries.
//   2. A credits model at 0 is refused as `insufficient_credits`.
//   3. A key or gateway model, or a compute need, is funded by the own-key
//      compute allowance only when the allowance flag is on with a valid cap,
//      the owner is Personal and it isn't a cloud run, a usable source exists
//      (for a model, the source for that route), and this UTC month's recorded
//      cost is under the cap. Otherwise it is refused as
//      `own_key_compute_limit` (when the cap is the only failing condition) or
//      `insufficient_credits`.
//
// A user with credits pays for compute with credits even on their own key; the
// allowance only applies at 0 credits (an overdrawn wallet counts as 0). A
// 0-credit user with any usable key can wake a sandbox without sending a
// model turn; the cap bounds it.
// ---------------------------------------------------------------------------

import 'server-only';
import { Prisma } from '../../../generated/client';
import { getSpendableBalance } from '@/lib/billing/ledger-service';
import { isOwnKeyComputeAllowanceEnabled } from '@/lib/feature-flags/ai-gateway';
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

/** How a model's tokens are paid for. */
export type CloudModelRoute = 'credits' | 'ai-gateway' | 'provider-key';

/** `byog/` → the owner's gateway, `byok/` → the person's own key. */
export function cloudModelRouteOf(
  gatewayId: string | null | undefined,
): CloudModelRoute {
  if (gatewayId?.startsWith('byog/')) return 'ai-gateway';
  if (gatewayId?.startsWith('byok/')) return 'provider-key';
  return 'credits';
}

export type CloudFundingNeed =
  /**
   * A send on a model. `modelGatewayId` resolves lazily, only after the
   * credits check fails: the model's `byog/` or `byok/` id, or undefined for
   * an AI Credits model.
   */
  | {
      readonly kind: 'model';
      readonly modelGatewayId: () => Promise<string | undefined>;
    }
  /** Sandbox compute whose model isn't known: a wake, mint or worktree. */
  | { readonly kind: 'compute' };

export type CloudFundingDecision =
  | { readonly funded: true; readonly payer: 'credits' | 'own-key-allowance' }
  | { readonly funded: false; readonly reason: 'insufficient_credits' }
  | {
      readonly funded: false;
      readonly reason: 'own_key_compute_limit';
      readonly resetsAt: Date;
    };

/** Env var holding the monthly cap in USD per person. */
export const OWN_KEY_COMPUTE_CAP_ENV = 'CLOUD_OWN_KEY_COMPUTE_USD_PER_MONTH';

/**
 * The monthly cap in USD. A missing, non-numeric, zero or negative value
 * counts as 0, so the allowance fails closed; deployments set it (5 in Helm).
 */
export function ownKeyComputeCapUsd(
  env: Readonly<Record<string, string | undefined>> = process.env,
): Prisma.Decimal {
  const raw = env[OWN_KEY_COMPUTE_CAP_ENV]?.trim() ?? '';
  if (!/^\d+(?:\.\d+)?$/.test(raw)) return new Prisma.Decimal(0);
  const cap = new Prisma.Decimal(raw);
  return cap.gt(0) ? cap : new Prisma.Decimal(0);
}

/** First instant of the UTC month containing `at`. */
export function utcMonthStart(at: Date): Date {
  return new Date(Date.UTC(at.getUTCFullYear(), at.getUTCMonth(), 1));
}

/** First instant of the next UTC month: when the cap resets. */
export function nextUtcMonthStart(at: Date): Date {
  return new Date(Date.UTC(at.getUTCFullYear(), at.getUTCMonth() + 1, 1));
}

/** Injectable for tests. */
export const CLOUD_FUNDING_POLICY_DEPS: { now: () => Date } = {
  now: () => new Date(),
};

/** Step 1: today's credits check, unchanged. */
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

async function flagUser(userId: number) {
  return prisma.user.findUnique({
    where: { id: userId },
    select: { id: true, email: true, externalId: true },
  });
}

/** Whether the allowance is on with a valid cap for this person. */
async function allowanceAvailable(userId: number): Promise<boolean> {
  if (ownKeyComputeCapUsd().lte(0)) return false;
  const user = await flagUser(userId);
  return user !== null && (await isOwnKeyComputeAllowanceEnabled(user));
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

/**
 * A saved, not-rejected key with its flag on that offers this model, as the
 * proxy requires: one whose models weren't listed offers every model. Read
 * without decrypting; a key that later fails to decrypt is refused by the
 * route itself (`provider_key_missing`).
 */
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

/** Which own sources the person can use now, each with its flag on. */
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

/** For a model need: the source for that route; for compute: any source. */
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

/** This UTC month's recorded own-key compute cost in USD. */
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

/**
 * Steps 2 and 3 for an unfunded wallet: whether the allowance funds `need`.
 * Callers have already found that credits can't pay.
 * `cloudRun` is true for a cloud run's sandbox, which the allowance never
 * funds.
 */
export async function decideOwnKeyAllowance(input: {
  readonly userId: number;
  readonly ownerOrganization: FundingOrganization | null;
  readonly need: CloudFundingNeed;
  readonly cloudRun?: boolean;
}): Promise<CloudFundingDecision> {
  const refused = { funded: false, reason: 'insufficient_credits' } as const;
  if (input.ownerOrganization !== null || input.cloudRun === true)
    return refused;
  // A credits model is refused before any allowance read. A model that
  // can't be looked up is refused the same way, as the credits check alone
  // refused it before, rather than failing the request.
  if (
    input.need.kind === 'model' &&
    cloudModelRouteOf(
      await input.need.modelGatewayId().catch(() => undefined),
    ) === 'credits'
  )
    return refused;
  if (!(await allowanceAvailable(input.userId))) return refused;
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

/** Resolves a model need's id at most once. */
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

/**
 * `assertSpendableBalance` with the own-key allowance: throws
 * `CloudBillingError` (`INSUFFICIENT_CREDITS`) or its subclass
 * `CloudOwnKeyLimitError` (`OWN_KEY_COMPUTE_LIMIT`, with `resetsAt`).
 */
export async function assertCloudFunding(input: {
  readonly userId: number;
  readonly ownerOrganization: FundingOrganization | null;
  readonly need: CloudFundingNeed;
  /**
   * A cloud run's sandbox: the allowance never funds it, so at 0 credits it
   * is refused here rather than admitted and then debited at settlement.
   */
  readonly cloudRun?: boolean;
}): Promise<void> {
  const decision = await decideCloudFunding(input);
  if (decision.funded) return;
  if (decision.reason === 'own_key_compute_limit')
    throw new CloudOwnKeyLimitError(decision.resetsAt);
  throw new CloudBillingError('Not enough AI credits to continue.');
}

/**
 * Who pays one sandbox settlement delta, from the account's state at
 * settlement time: credits for a cloud run or an organization's workspace,
 * for a spendable wallet, and whenever the allowance can't (which can
 * overdraw, as for any credits user whose wallet empties mid-sandbox); the
 * allowance only while its conditions hold and usage is under the cap.
 */
export async function resolveSandboxComputePayer(input: {
  readonly userId: number;
  readonly ownerOrganization: FundingOrganization | null;
  readonly cloudRun: boolean;
}): Promise<'credits' | 'own-key-allowance'> {
  if (input.cloudRun || input.ownerOrganization !== null) return 'credits';
  // No cap configured: the allowance can't pay, so no reads at all.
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
  /** The allowance flag is on, the cap is valid, and the owner is Personal. */
  readonly available: boolean;
  /** This month's usage is at or over the cap. */
  readonly limitReached: boolean;
  /** ISO start of the next UTC month. */
  readonly resetsAt: string;
  /** Own sources the person can use now. */
  readonly connected: {
    readonly anthropic: boolean;
    readonly openai: boolean;
    readonly gateway: boolean;
  };
}

/** The allowance as the funding read reports it; never throws for a refusal. */
export async function readOwnKeyComputeStatus(input: {
  readonly userId: number;
  readonly ownerOrganization: FundingOrganization | null;
}): Promise<OwnKeyComputeStatus> {
  const now = CLOUD_FUNDING_POLICY_DEPS.now();
  const resetsAt = nextUtcMonthStart(now).toISOString();
  const [available, connected] = await Promise.all([
    input.ownerOrganization === null
      ? allowanceAvailable(input.userId)
      : Promise.resolve(false),
    readUsableOwnSources(input.userId),
  ]);
  const limitReached = available
    ? (await usedThisMonthUsd(input.userId, now)).gte(ownKeyComputeCapUsd())
    : false;
  return { available, limitReached, resetsAt, connected };
}

/**
 * Records one allowance-paid settlement delta in its UTC month, as one atomic
 * increment: the first insert of a month can race another sandbox's, so the
 * upsert resolves the conflict in the database rather than read-then-write.
 * A zero `costUsd` writes nothing. `tx` is the settlement's transaction.
 */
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

/**
 * The `byog/` or `byok/` id a model selection runs on: the id itself, or the
 * person's stored Core definition's; undefined for an AI Credits model or no
 * model (the persona default). Reads Core only for a definition id.
 */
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

/** A model need for a selection, resolved only if credits can't pay. */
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
