import 'server-only';
import type { OperationOwner } from '@canopy/protocol/canopy-core';
import type { CloudRunBudgetObservation } from './cloud-run-supervision';
import type { CloudRunSupervisorBudget } from './cloud-run-supervisor';
import {
  isPipelineSandboxVcpus,
  type PipelineSandboxLimits,
} from '@canopy/pipeline-interop/sandbox-size';

export const CLOUD_RUN_DEFAULT_SPEND_CAP_CREDITS = 100;
export const CLOUD_RUN_DEFAULT_SANDBOX_HOURS_CAP = 8;

function positiveNumber(raw: string | undefined, fallback: number): number {
  const parsed = Number(raw);
  return raw !== undefined && Number.isFinite(parsed) && parsed > 0
    ? parsed
    : fallback;
}

export function cloudRunDefaultSpendCapCredits(): number {
  return positiveNumber(
    process.env.CLOUD_RUN_DEFAULT_SPEND_CAP_CREDITS,
    CLOUD_RUN_DEFAULT_SPEND_CAP_CREDITS,
  );
}

export function cloudRunDefaultSandboxHoursCap(): number {
  return positiveNumber(
    process.env.CLOUD_RUN_DEFAULT_SANDBOX_HOURS_CAP,
    CLOUD_RUN_DEFAULT_SANDBOX_HOURS_CAP,
  );
}

export interface CloudRunOwnerLimitOverride {
  readonly spendCapCredits: number | null;
  readonly sandboxHoursCap: number | null;
  readonly defaultVcpus: number | null;
  readonly maxVcpus: number | null;
}

export interface CloudRunLimits {
  readonly spendCapCredits: number;
  readonly sandboxHoursCap: number;
}

export function cloudRunLimitsOf(
  override: CloudRunOwnerLimitOverride | null,
): CloudRunLimits {
  return {
    spendCapCredits:
      override?.spendCapCredits ?? cloudRunDefaultSpendCapCredits(),
    sandboxHoursCap:
      override?.sandboxHoursCap ?? cloudRunDefaultSandboxHoursCap(),
  };
}

export function cloudRunSandboxLimitsOf(
  override: CloudRunOwnerLimitOverride | null,
): PipelineSandboxLimits | null {
  const defaultVcpus = override?.defaultVcpus;
  const maxVcpus = override?.maxVcpus;
  const limits: PipelineSandboxLimits = {
    ...(isPipelineSandboxVcpus(defaultVcpus) ? { defaultVcpus } : {}),
    ...(isPipelineSandboxVcpus(maxVcpus) ? { maxVcpus } : {}),
  };
  return Object.keys(limits).length === 0 ? null : limits;
}

export async function readCloudRunOwnerLimitOverride(
  owner: OperationOwner,
): Promise<CloudRunOwnerLimitOverride | null> {
  const { prisma } = await import('@/lib/prisma');
  const row = await prisma.cloudRunOwnerLimit.findUnique({
    where: { ownerKind_ownerId: { ownerKind: owner.kind, ownerId: owner.id } },
    select: {
      spendCapCredits: true,
      sandboxHoursCap: true,
      defaultVcpus: true,
      maxVcpus: true,
    },
  });
  return row === null
    ? null
    : {
        spendCapCredits: row.spendCapCredits?.toNumber() ?? null,
        sandboxHoursCap: row.sandboxHoursCap?.toNumber() ?? null,
        defaultVcpus: row.defaultVcpus,
        maxVcpus: row.maxVcpus,
      };
}

export async function cloudRunOwnerSandboxLimits(
  owner: OperationOwner,
): Promise<PipelineSandboxLimits | null> {
  return cloudRunSandboxLimitsOf(await readCloudRunOwnerLimitOverride(owner));
}

export interface CloudRunBudgetReadDeps {
  readonly owner: (operationId: string) => Promise<OperationOwner | null>;
  readonly spent: (operationId: string) => Promise<number>;
  readonly override: (
    owner: OperationOwner,
  ) => Promise<CloudRunOwnerLimitOverride | null>;
  readonly session?: (operationId: string) => Promise<{
    readonly spentCredits: number;
    readonly ceilingCredits: number | null;
    readonly reservationCredits: number;
  } | null>;
  readonly raiseSessionCeiling?: (
    operationId: string,
    ceilingCredits: number,
  ) => Promise<void>;
  readonly now: () => number;
  readonly ttlMs: number;
}

export const CLOUD_RUN_BUDGET_READ_TTL_MS = 30_000;

export function createCloudRunBudgetReads(
  deps: CloudRunBudgetReadDeps,
): CloudRunSupervisorBudget {
  const kept = new Map<
    string,
    { readonly at: number; readonly value: CloudRunBudgetObservation | null }
  >();
  return {
    async read(operationId, options = {}) {
      const now = deps.now();
      const hit = kept.get(operationId);
      if (
        options.fresh !== true &&
        hit !== undefined &&
        now - hit.at < deps.ttlMs
      )
        return hit.value;
      const owner = await deps.owner(operationId);
      let value: CloudRunBudgetObservation | null = null;
      if (owner !== null) {
        const [spentCredits, override, session] = await Promise.all([
          deps.spent(operationId),
          deps.override(owner),
          deps.session?.(operationId) ?? Promise.resolve(null),
        ]);
        const limits = cloudRunLimitsOf(override);
        const ceilingCredits = await reconciledCeiling(
          deps,
          operationId,
          session?.ceilingCredits ?? null,
          (options.floorCredits ?? 0) + limits.spendCapCredits,
        );
        value = {
          spentCredits,
          ...limits,
          ...(session === null
            ? {}
            : {
                session: {
                  spentCredits: session.spentCredits,
                  exhausted:
                    ceilingCredits !== null &&
                    ceilingCredits - session.spentCredits <
                      session.reservationCredits,
                },
              }),
        };
      }
      for (const [key, entry] of kept)
        if (now - entry.at >= deps.ttlMs) kept.delete(key);
      kept.set(operationId, { at: now, value });
      return value;
    },
  };
}

async function reconciledCeiling(
  deps: CloudRunBudgetReadDeps,
  operationId: string,
  ceilingCredits: number | null,
  allowanceCredits: number,
): Promise<number | null> {
  if (
    ceilingCredits === null ||
    ceilingCredits >= allowanceCredits ||
    deps.raiseSessionCeiling === undefined
  )
    return ceilingCredits;
  return deps.raiseSessionCeiling(operationId, allowanceCredits).then(
    () => allowanceCredits,
    () => ceilingCredits,
  );
}

export async function cloudRunBudgetTreeOf(
  operationId: string,
): Promise<string> {
  const [{ getWebCoreOperation }, { cloudRunChildStartOf }] = await Promise.all(
    [import('./run-records'), import('./cloud-run-child-start')],
  );
  const run = await getWebCoreOperation(operationId);
  return run !== null &&
    cloudRunChildStartOf(run)?.child.placement === 'own_sandbox'
    ? run.record.rootOperationId
    : operationId;
}

export function cloudRunBudgetReads(): CloudRunSupervisorBudget {
  return createCloudRunBudgetReads({
    owner: async (operationId) => {
      const { getWebCoreOperation } = await import('./run-records');
      return (await getWebCoreOperation(operationId))?.record.owner ?? null;
    },
    spent: async (operationId) => {
      const { cloudRunChargedCredits, readCloudRunLedger } =
        await import('./cloud-run-cost');
      return cloudRunChargedCredits(
        await readCloudRunLedger(
          await cloudRunBudgetTreeOf(operationId),
          'tree',
        ),
      );
    },
    override: readCloudRunOwnerLimitOverride,
    session: async (operationId) => {
      const [{ prisma }, { cloudRunAiCreditsSessionId }, config] =
        await Promise.all([
          import('@/lib/prisma'),
          import('./cloud-run-session-id'),
          import('@/lib/llm-proxy/session-token-config'),
        ]);
      const key = await prisma.userApiKey.findFirst({
        where: {
          source: 'COWORK_SESSION',
          coreSessionId: cloudRunAiCreditsSessionId(operationId),
        },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        select: { sessionSpentCredits: true, sessionCeilingCredits: true },
      });
      return key === null
        ? null
        : {
            spentCredits: key.sessionSpentCredits.toNumber(),
            ceilingCredits: key.sessionCeilingCredits?.toNumber() ?? null,
            reservationCredits: config.getSessionMissingUsageFloorCredits(),
          };
    },
    raiseSessionCeiling: async (operationId, ceilingCredits) => {
      const [
        { prisma },
        { cloudRunAiCreditsSessionId },
        { lockCoreSessionSpend },
      ] = await Promise.all([
        import('@/lib/prisma'),
        import('./cloud-run-session-id'),
        import('@/lib/llm-proxy/delegation-tree-budget'),
      ]);
      const sessionId = cloudRunAiCreditsSessionId(operationId);
      await prisma.$transaction(async (tx) => {
        await lockCoreSessionSpend(tx, sessionId);
        await tx.userApiKey.updateMany({
          where: {
            source: 'COWORK_SESSION',
            coreSessionId: sessionId,
            expiresAt: { gt: new Date() },
            sessionCeilingCredits: { lt: ceilingCredits },
          },
          data: { sessionCeilingCredits: ceilingCredits },
        });
        await tx.cloudDelegationTreeBudget.updateMany({
          where: {
            rootCoreSessionId: sessionId,
            ceilingCredits: { lt: ceilingCredits },
          },
          data: { ceilingCredits },
        });
      });
    },
    now: () => Date.now(),
    ttlMs: CLOUD_RUN_BUDGET_READ_TTL_MS,
  });
}
