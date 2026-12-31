import { randomUUID } from 'node:crypto';

import { Prisma } from '../../../generated/client';

import { getSandboxSpendMarkup } from '@/lib/agentic-core/config';
import { getCoreFacade } from '@/lib/agentic-core/core-facade';
import {
  DebitWithOrgFallbackError,
  debitWithOrgFallback,
} from '@/lib/billing/debit-with-org-fallback';
import { creditsFromUsd, usdFromCredits } from '@/lib/billing/ledger-service';
import {
  recordOwnKeyComputeUsage,
  resolveSandboxComputePayer,
} from '@/lib/cloud/cloud-funding-policy';
import type { CloudCoreSandboxUsage } from '@/lib/cloud/core-wire';
import { parseCloudWorktreeCheckpointRefCleanup } from '@/lib/cloud/cloud-worktree-ref-cleanup';
import { loggerFor } from '@/lib/logger';
import { resolveScopedOrgPool } from '@/lib/llm-proxy/billing-source';
import { prisma } from '@/lib/prisma';
import { CLOUD_RUN_LEDGER_RUN_KEY } from '@/lib/web-core/cloud-run-session-id';

const log = loggerFor('cloud/sandbox-settlement');

const MAX_ACCOUNTS_PER_SWEEP = 500;
const MAX_CONCURRENT_ACCOUNTS = 25;

interface SettlementAccount {
  readonly id: number;
  readonly userId: number;
  readonly coreContextAccountId: string;
}

interface SettlementRow {
  readonly id: number;
  readonly accountId: number;
  readonly coreSandboxId: string;
  readonly billingGenerationId: string;
  readonly settledActiveCpuUsageMs: bigint;
  readonly settledRunningDurationMs: bigint;
  readonly settledNetworkIngressBytes: bigint;
  readonly settledNetworkEgressBytes: bigint;
  readonly settledCostUsd: Prisma.Decimal;
  readonly settledCredits: Prisma.Decimal;
  readonly pendingChargeId: string | null;
  readonly pendingChargeCredits: Prisma.Decimal | null;
  readonly pendingChargeMetadata: unknown;
  readonly costUnavailableAt: Date | null;
  readonly lastRegressionAt: Date | null;
  readonly lastSettledAt: Date | null;
}

export interface SandboxSettlementSweepOptions {
  readonly finalizedWithinHours?: number;
}

export interface SandboxSettlementSweepResult {
  readonly scannedAccounts: number;
  readonly failedAccounts: number;
  readonly scannedSandboxes: number;
  readonly chargedSettlements: number;
  readonly replayedCharges: number;
  readonly unavailableTombstones: number;
  readonly missingBillingGenerations: number;
  readonly capOverflow: boolean;
}

interface MutableResult {
  scannedAccounts: number;
  failedAccounts: number;
  scannedSandboxes: number;
  chargedSettlements: number;
  replayedCharges: number;
  unavailableTombstones: number;
  missingBillingGenerations: number;
  capOverflow: boolean;
}

function key(coreSandboxId: string, billingGenerationId: string): string {
  return `${coreSandboxId}:${billingGenerationId}`;
}

function roundCredits(value: Prisma.Decimal): Prisma.Decimal {
  return value.toDecimalPlaces(6, Prisma.Decimal.ROUND_HALF_UP);
}

function isTerminal(status: string): boolean {
  return status === 'STOPPED' || status === 'DELETED';
}

function parsedCost(costUsd: string | null): Prisma.Decimal | null {
  if (costUsd === null) return null;
  try {
    const cost = new Prisma.Decimal(costUsd);
    return cost.isFinite() && cost.gte(0) ? cost : null;
  } catch {
    return null;
  }
}

function counters(usage: CloudCoreSandboxUsage): readonly bigint[] | null {
  const values = [
    usage.activeCpuUsageMs,
    usage.runningDurationMs,
    usage.networkIngressBytes,
    usage.networkEgressBytes,
  ];
  return values.every((value) => value !== null)
    ? values.flatMap((value) => (value === null ? [] : [value]))
    : null;
}

function watermarkCounters(row: SettlementRow): readonly bigint[] {
  return [
    row.settledActiveCpuUsageMs,
    row.settledRunningDurationMs,
    row.settledNetworkIngressBytes,
    row.settledNetworkEgressBytes,
  ];
}

function casWhere(row: SettlementRow): object {
  return {
    id: row.id,
    settledActiveCpuUsageMs: row.settledActiveCpuUsageMs,
    settledRunningDurationMs: row.settledRunningDurationMs,
    settledNetworkIngressBytes: row.settledNetworkIngressBytes,
    settledNetworkEgressBytes: row.settledNetworkEgressBytes,
    settledCostUsd: row.settledCostUsd,
    settledCredits: row.settledCredits,
    pendingChargeId: null,
  };
}

async function ensureSettlementRow(
  accountId: number,
  usage: CloudCoreSandboxUsage,
  billingGenerationId: string,
): Promise<SettlementRow> {
  return prisma.cloudSandboxSettlement.upsert({
    where: {
      coreSandboxId_billingGenerationId: {
        coreSandboxId: usage.coreSandboxId,
        billingGenerationId,
      },
    },
    create: {
      accountId,
      coreSandboxId: usage.coreSandboxId,
      billingGenerationId,
      settledActiveCpuUsageMs: BigInt(0),
      settledRunningDurationMs: BigInt(0),
      settledNetworkIngressBytes: BigInt(0),
      settledNetworkEgressBytes: BigInt(0),
      settledCostUsd: new Prisma.Decimal(0),
      settledCredits: new Prisma.Decimal(0),
    },
    update: {},
  });
}

function persistedMetadata(metadata: unknown): Record<string, unknown> {
  if (
    metadata === null ||
    Array.isArray(metadata) ||
    typeof metadata !== 'object'
  ) {
    throw new Error('pending sandbox charge has no object metadata snapshot');
  }
  return { ...metadata };
}

async function flushPendingCharge(
  account: SettlementAccount,
  row: SettlementRow,
  replayedFromPendingCharge: boolean,
): Promise<'fresh' | 'idempotent'> {
  if (row.pendingChargeId === null) return 'fresh';
  const pendingChargeId = row.pendingChargeId;
  if (row.pendingChargeCredits === null) {
    throw new Error('pending sandbox charge has no credit amount');
  }
  const metadata = persistedMetadata(row.pendingChargeMetadata);
  const capturedFundingOrganizationId = metadata['fundingOrganizationId'];
  delete metadata['fundingOrganizationId'];
  let fundingOrganizationId =
    typeof capturedFundingOrganizationId === 'number'
      ? capturedFundingOrganizationId
      : null;
  if (capturedFundingOrganizationId === undefined) {
    const workspaceExternalId = metadata['workspaceExternalId'];
    if (typeof workspaceExternalId === 'string') {
      const workspace = await prisma.cloudWorkspace.findFirst({
        where: { accountId: account.id, externalId: workspaceExternalId },
        select: {
          ownerOrganization: { select: { id: true, externalId: true } },
        },
      });
      const pool = await resolveScopedOrgPool(
        workspace?.ownerOrganization ?? null,
      );
      fundingOrganizationId =
        pool.status === 'eligible' ? pool.organizationId : null;
    }
  }
  const debit = await debitWithOrgFallback({
    owner: { userId: account.userId },
    fundingOrganizationId,
    actorUserId: account.userId,
    replayable: true,
    amountCredits: row.pendingChargeCredits,
    reason: 'cloud_sandbox_usage',
    usageRequestId: `cloud-sandbox:${pendingChargeId}`,
    metadata: replayedFromPendingCharge
      ? { ...metadata, replayedFromPendingCharge: true }
      : metadata,
  });
  await prisma.cloudSandboxSettlement.updateMany({
    where: { id: row.id, pendingChargeId },
    data: {
      pendingChargeId: null,
      pendingChargeCredits: null,
      pendingChargeMetadata: Prisma.DbNull,
    },
  });
  return debit.idempotent ? 'idempotent' : 'fresh';
}

async function stampUnavailable(
  row: SettlementRow,
  account: SettlementAccount,
  usage: CloudCoreSandboxUsage,
): Promise<boolean> {
  if (row.costUnavailableAt !== null) return false;
  const stamped = await prisma.cloudSandboxSettlement.updateMany({
    where: { id: row.id, costUnavailableAt: null },
    data: { costUnavailableAt: new Date() },
  });
  if (stamped.count === 1) {
    log.warn('cloud sandbox cost unavailable', {
      accountId: account.id,
      coreSandboxId: usage.coreSandboxId,
      billingGenerationId: usage.billingGenerationId,
      usageStatus: usage.usageStatus,
      status: usage.status,
    });
    return true;
  }
  return false;
}

async function stampRegression(
  row: SettlementRow,
  account: SettlementAccount,
  usage: CloudCoreSandboxUsage,
): Promise<void> {
  await prisma.cloudSandboxSettlement.updateMany({
    where: { id: row.id },
    data: {
      lastRegressionAt: new Date(),
      ...(row.costUnavailableAt === null
        ? { costUnavailableAt: new Date() }
        : {}),
    },
  });
  log.error('cloud sandbox cumulative usage regressed', {
    accountId: account.id,
    coreSandboxId: usage.coreSandboxId,
    billingGenerationId: usage.billingGenerationId,
  });
}

const WORKSPACE_OWNER_SELECT = {
  externalId: true,
  ownerOrganization: { select: { id: true, externalId: true } },
} as const;

async function workspaceForSandbox(
  accountId: number,
  coreSandboxId: string,
): Promise<{
  externalId: string;
  ownerOrganization: { id: number; externalId: string } | null;
} | null> {
  const workspace = await prisma.cloudWorkspace.findFirst({
    where: { accountId, coreSandboxId },
    select: WORKSPACE_OWNER_SELECT,
  });
  if (workspace !== null) return workspace;
  const worktree = await prisma.cloudWorktree.findFirst({
    where: {
      OR: [
        { coreSandboxId },
        { retiredCoreSandboxIds: { has: coreSandboxId } },
        {
          recoveryProgress: {
            path: ['candidate', 'sandboxId'],
            equals: coreSandboxId,
          },
        },
      ],
      cloudWorkspace: { accountId },
    },
    select: { cloudWorkspace: { select: WORKSPACE_OWNER_SELECT } },
  });
  if (worktree !== null) return worktree.cloudWorkspace;

  const repositories = await prisma.cloudWorktreeRepository.findMany({
    where: {
      cloudWorktree: { cloudWorkspace: { accountId } },
      checkpointRefCleanup: {
        path: ['refs', coreSandboxId],
        not: Prisma.AnyNull,
      },
    },
    select: {
      checkpointRefCleanup: true,
      cloudWorktree: {
        select: { cloudWorkspace: { select: WORKSPACE_OWNER_SELECT } },
      },
    },
  });
  for (const repository of repositories) {
    const journal = parseCloudWorktreeCheckpointRefCleanup(
      repository.checkpointRefCleanup,
    );
    if (journal === null) {
      throw new Error(
        'sandbox billing identity checkpoint journal is unreadable',
      );
    }
    if (Object.hasOwn(journal.refs, coreSandboxId)) {
      return repository.cloudWorktree.cloudWorkspace;
    }
  }
  return null;
}

interface SandboxRun {
  readonly operationId: string;
  readonly incarnation: number;
  readonly ownerOrganization: { id: number; externalId: string } | null;
}

async function runForSandbox(
  coreSandboxId: string,
): Promise<SandboxRun | null> {
  const sandbox = await prisma.webCoreCloudRunSandbox.findUnique({
    where: { coreSandboxId: coreSandboxId.toLowerCase() },
    select: {
      incarnation: true,
      operation: {
        select: { externalId: true, ownerKind: true, ownerId: true },
      },
    },
  });
  if (sandbox === null) return null;
  const { operation } = sandbox;
  const ownerOrganization =
    operation.ownerKind === 'organization'
      ? await prisma.organization.findFirst({
          where: { externalId: operation.ownerId.toLowerCase() },
          select: { id: true, externalId: true },
        })
      : null;
  return {
    operationId: operation.externalId.toLowerCase(),
    incarnation: sandbox.incarnation,
    ownerOrganization,
  };
}

async function settleFinalizedUsage(
  account: SettlementAccount,
  row: SettlementRow,
  usage: CloudCoreSandboxUsage,
  costUsd: Prisma.Decimal,
  usageCounters: readonly bigint[],
  result: MutableResult,
  resolveFundingOrganizationId: (
    organization: { id: number; externalId: string } | null,
  ) => Promise<number | null>,
): Promise<void> {
  const previousCounters = watermarkCounters(row);
  if (usageCounters.some((value, index) => value < previousCounters[index])) {
    await stampRegression(row, account, usage);
    return;
  }

  const countersAdvanced = usageCounters.some(
    (value, index) => value > previousCounters[index],
  );
  const markup = getSandboxSpendMarkup();
  const cumulativeCredits = roundCredits(
    creditsFromUsd(costUsd.mul(String(markup))),
  );
  const creditDelta = cumulativeCredits.minus(row.settledCredits);

  if (!countersAdvanced && creditDelta.lte(0)) return;

  const currentMarkupForSettledCost = roundCredits(
    creditsFromUsd(row.settledCostUsd.mul(String(markup))),
  );
  const noBackBillingRemaining = cumulativeCredits.minus(
    currentMarkupForSettledCost,
  );
  const charge = Prisma.Decimal.max(
    0,
    Prisma.Decimal.min(creditDelta, noBackBillingRemaining),
  );
  const highWaterCredits = cumulativeCredits.gt(row.settledCredits)
    ? cumulativeCredits
    : row.settledCredits;
  const now = new Date();
  const nextWatermark = {
    settledActiveCpuUsageMs: usageCounters[0],
    settledRunningDurationMs: usageCounters[1],
    settledNetworkIngressBytes: usageCounters[2],
    settledNetworkEgressBytes: usageCounters[3],
    settledCostUsd: costUsd,
    settledCredits: highWaterCredits,
    lastSettledAt: now,
  };

  if (!countersAdvanced || charge.eq(0)) {
    await prisma.cloudSandboxSettlement.updateMany({
      where: casWhere(row),
      data: nextWatermark,
    });
    return;
  }

  const run = await runForSandbox(usage.coreSandboxId);
  const workspace =
    run === null
      ? await workspaceForSandbox(account.id, usage.coreSandboxId)
      : null;

  if (
    run === null &&
    workspace !== null &&
    (await resolveSandboxComputePayer({
      userId: account.userId,
      ownerOrganization: workspace.ownerOrganization,
      cloudRun: false,
    })) === 'own-key-allowance'
  ) {
    await settleWithOwnKeyAllowance(account, row, {
      nextWatermark,
      charge,
      runningDeltaMs: usageCounters[1] - previousCounters[1],
      settledAt: now,
    });
    return;
  }

  const pendingChargeId = randomUUID();
  const fundingOrganizationId = await resolveFundingOrganizationId(
    run?.ownerOrganization ?? workspace?.ownerOrganization ?? null,
  );
  const metadata: Prisma.InputJsonObject = {
    source: run === null ? 'cloud-sandbox' : 'cloud-run-sandbox',
    coreSandboxId: usage.coreSandboxId,
    coreContextAccountId: account.coreContextAccountId,
    billingGenerationId: usage.billingGenerationId,
    ...(workspace === null
      ? {}
      : { workspaceExternalId: workspace.externalId }),
    ...(run === null
      ? {}
      : {
          [CLOUD_RUN_LEDGER_RUN_KEY]: run.operationId,
          cloudRunIncarnation: run.incarnation,
        }),
    fundingOrganizationId,
    deltaCostUsd: costUsd.minus(row.settledCostUsd).toFixed(8),
    coreDeltaCostUsd: costUsd.minus(row.settledCostUsd).toFixed(8),
    cumulativeCoreCostUsd: costUsd.toFixed(8),
    markup,
    activeCpuUsageDeltaMs: String(usageCounters[0] - previousCounters[0]),
    runningDurationDeltaMs: String(usageCounters[1] - previousCounters[1]),
    networkIngressDeltaBytes: String(usageCounters[2] - previousCounters[2]),
    networkEgressDeltaBytes: String(usageCounters[3] - previousCounters[3]),
    activeCpuUsageMs: String(usageCounters[0]),
    runningDurationMs: String(usageCounters[1]),
    networkIngressBytes: String(usageCounters[2]),
    networkEgressBytes: String(usageCounters[3]),
  };
  const advanced = await prisma.cloudSandboxSettlement.updateMany({
    where: casWhere(row),
    data: {
      ...nextWatermark,
      pendingChargeId,
      pendingChargeCredits: charge,
      pendingChargeMetadata: metadata,
    },
  });
  if (advanced.count !== 1) return;

  const flushed = await flushPendingCharge(
    account,
    {
      ...row,
      ...nextWatermark,
      pendingChargeId,
      pendingChargeCredits: charge,
      pendingChargeMetadata: metadata,
    },
    false,
  );
  if (flushed === 'idempotent') result.replayedCharges += 1;
  else result.chargedSettlements += 1;
}

async function settleWithOwnKeyAllowance(
  account: SettlementAccount,
  row: SettlementRow,
  delta: {
    readonly nextWatermark: Prisma.CloudSandboxSettlementUpdateManyMutationInput;
    readonly charge: Prisma.Decimal;
    readonly runningDeltaMs: bigint;
    readonly settledAt: Date;
  },
): Promise<void> {
  await prisma.$transaction(async (tx) => {
    const advanced = await tx.cloudSandboxSettlement.updateMany({
      where: casWhere(row),
      data: delta.nextWatermark,
    });
    if (advanced.count !== 1) return;
    await recordOwnKeyComputeUsage(tx, {
      userId: account.userId,
      settledAt: delta.settledAt,
      costUsd: usdFromCredits(delta.charge),
      runningMs: delta.runningDeltaMs,
    });
  });
}

async function settleAccount(
  account: SettlementAccount,
  options: SandboxSettlementSweepOptions,
  result: MutableResult,
): Promise<void> {
  const usages = await getCoreFacade().listSandboxUsage(
    account.coreContextAccountId,
    options,
  );
  result.scannedSandboxes += usages.length;

  const poolsByOwner = new Map<string, Promise<number | null>>();
  const resolveFundingOrganizationId = (
    organization: { id: number; externalId: string } | null,
  ): Promise<number | null> => {
    const key = organization ? String(organization.id) : 'personal';
    let resolved = poolsByOwner.get(key);
    if (!resolved) {
      resolved = resolveScopedOrgPool(organization).then((pool) =>
        pool.status === 'eligible' ? pool.organizationId : null,
      );
      poolsByOwner.set(key, resolved);
    }
    return resolved;
  };

  let settlementRows: readonly SettlementRow[] =
    await prisma.cloudSandboxSettlement.findMany({
      where: { accountId: account.id },
    });
  for (const row of settlementRows) {
    if (row.pendingChargeId === null) continue;
    const flushed = await flushPendingCharge(account, row, true);
    if (flushed === 'idempotent') result.replayedCharges += 1;
    else result.chargedSettlements += 1;
  }

  settlementRows = await prisma.cloudSandboxSettlement.findMany({
    where: { accountId: account.id },
  });
  const byGeneration = new Map(
    settlementRows.map((row) => [
      key(row.coreSandboxId, row.billingGenerationId),
      row,
    ]),
  );

  for (const usage of usages) {
    const generation = usage.billingGenerationId;
    if (generation === null) {
      result.missingBillingGenerations += 1;
      log.error('cloud sandbox usage has no billing generation', {
        accountId: account.id,
        coreSandboxId: usage.coreSandboxId,
      });
      continue;
    }

    if (
      usage.usageStatus !== 'FINALIZED' &&
      !(usage.usageStatus === 'UNAVAILABLE' && isTerminal(usage.status))
    ) {
      continue;
    }

    const rowKey = key(usage.coreSandboxId, generation);
    let row = byGeneration.get(rowKey);
    if (!row) {
      row = await ensureSettlementRow(account.id, usage, generation);
      byGeneration.set(rowKey, row);
    }

    if (usage.usageStatus === 'UNAVAILABLE') {
      if (await stampUnavailable(row, account, usage)) {
        result.unavailableTombstones += 1;
      }
      continue;
    }

    const usageCounters = counters(usage);
    const costUsd = parsedCost(usage.costUsd);
    if (
      usageCounters === null ||
      costUsd === null ||
      !isTerminal(usage.status)
    ) {
      if (await stampUnavailable(row, account, usage)) {
        result.unavailableTombstones += 1;
      }
      continue;
    }

    await settleFinalizedUsage(
      account,
      row,
      usage,
      costUsd,
      usageCounters,
      result,
      resolveFundingOrganizationId,
    );
  }
}

export async function runSandboxSettlementSweep(
  options: SandboxSettlementSweepOptions = {},
): Promise<SandboxSettlementSweepResult> {
  const candidates: readonly SettlementAccount[] =
    await prisma.cloudAccount.findMany({
      where: { coreContextAccountId: { not: '' } },
      orderBy: [
        { lastSandboxUsageSweptAt: { sort: 'asc', nulls: 'first' } },
        { id: 'asc' },
      ],
      select: { id: true, userId: true, coreContextAccountId: true },
      take: MAX_ACCOUNTS_PER_SWEEP + 1,
    });
  const result: MutableResult = {
    scannedAccounts: Math.min(candidates.length, MAX_ACCOUNTS_PER_SWEEP),
    failedAccounts: 0,
    scannedSandboxes: 0,
    chargedSettlements: 0,
    replayedCharges: 0,
    unavailableTombstones: 0,
    missingBillingGenerations: 0,
    capOverflow: candidates.length > MAX_ACCOUNTS_PER_SWEEP,
  };
  if (result.capOverflow) {
    log.info('cloud sandbox settlement has more accounts for the next sweep', {
      cap: MAX_ACCOUNTS_PER_SWEEP,
      fetched: candidates.length,
    });
  }

  const accounts = candidates.slice(0, MAX_ACCOUNTS_PER_SWEEP);
  let nextAccountIndex = 0;
  async function worker(): Promise<void> {
    while (nextAccountIndex < accounts.length) {
      const account = accounts[nextAccountIndex];
      nextAccountIndex += 1;
      if (!account) return;
      const attemptedAt = new Date();
      try {
        await settleAccount(account, options, result);
      } catch (error) {
        result.failedAccounts += 1;
        log.error('cloud sandbox settlement account failed', {
          accountId: account.id,
          coreContextAccountId: account.coreContextAccountId,
          error: error instanceof Error ? error.message : String(error),
          ...(error instanceof DebitWithOrgFallbackError
            ? { failureCode: error.code, permanent: true }
            : {}),
        });
      } finally {
        try {
          await prisma.cloudAccount.updateMany({
            where: {
              id: account.id,
              OR: [
                { lastSandboxUsageSweptAt: null },
                { lastSandboxUsageSweptAt: { lt: attemptedAt } },
              ],
            },
            data: { lastSandboxUsageSweptAt: attemptedAt },
          });
        } catch (error) {
          result.failedAccounts += 1;
          log.error('cloud sandbox settlement scheduling update failed', {
            accountId: account.id,
            error: error instanceof Error ? error.message : String(error),
          });
        }
      }
    }
  }
  await Promise.all(
    Array.from(
      { length: Math.min(MAX_CONCURRENT_ACCOUNTS, accounts.length) },
      () => worker(),
    ),
  );
  return result;
}
