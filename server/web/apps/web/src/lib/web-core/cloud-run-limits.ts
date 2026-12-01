// ---------------------------------------------------------------------------
// A cloud run's limits (CAN-6881, cloud pipelines CP-52): what one run may
// spend in AI Credits, how many sandbox hours it may use, and the sandbox
// size limits its owner's runs get (CAN-6325's `sandboxLimits` port).
//
// The billing owners have not set the defaults yet (decision D20). Until they
// do, the defaults below are configuration, each overridable by environment
// for every run and by an administrator per account (a person or an
// organization), which is how an organization overrides them:
//
// - `CLOUD_RUN_DEFAULT_SPEND_CAP_CREDITS` (100 credits, $15 at the catalog
//   rate): the AI Credits one run may be charged, model calls and sandbox
//   compute together. It matches the AI Credits session ceiling every run
//   already had (`AI_CREDITS_SESSION_CEILING_CREDITS`).
// - `CLOUD_RUN_DEFAULT_SANDBOX_HOURS_CAP` (8 hours): the sandbox time one run
//   may use across its incarnations.
//
// Active runs per account stay `WEB_CORE_CLOUD_RUN_ACCOUNT_CAP` (5), with the
// durable queue past it (CAN-6377): desktop's `maxActive.pipeline`, as
// `ExecutionAccounting.admit` applies it.
//
// A run that reaches a cap is paused with `budget_exhausted` by the run
// supervisor (`cloud-run-supervision.ts`), never failed. A person's resume of
// a run paused for its budget gives it one more of each cap.
// ---------------------------------------------------------------------------

import 'server-only';
import type { OperationOwner } from '@canopy/protocol/canopy-core';
import type { CloudRunBudgetObservation } from './cloud-run-supervision';
import type { CloudRunSupervisorBudget } from './cloud-run-supervisor';
import {
  isPipelineSandboxVcpus,
  type PipelineSandboxLimits,
} from '@canopy/pipeline-interop/sandbox-size';

/** AI Credits one run may be charged unless configured otherwise (D20). */
export const CLOUD_RUN_DEFAULT_SPEND_CAP_CREDITS = 100;
/** Sandbox hours one run may use unless configured otherwise (D20). */
export const CLOUD_RUN_DEFAULT_SANDBOX_HOURS_CAP = 8;

function positiveNumber(raw: string | undefined, fallback: number): number {
  const parsed = Number(raw);
  return raw !== undefined && Number.isFinite(parsed) && parsed > 0
    ? parsed
    : fallback;
}

/** The spend cap every run gets without an override: env, else the default. */
export function cloudRunDefaultSpendCapCredits(): number {
  return positiveNumber(
    process.env.CLOUD_RUN_DEFAULT_SPEND_CAP_CREDITS,
    CLOUD_RUN_DEFAULT_SPEND_CAP_CREDITS,
  );
}

/** The sandbox hours every run gets without an override: env, else the default. */
export function cloudRunDefaultSandboxHoursCap(): number {
  return positiveNumber(
    process.env.CLOUD_RUN_DEFAULT_SANDBOX_HOURS_CAP,
    CLOUD_RUN_DEFAULT_SANDBOX_HOURS_CAP,
  );
}

/** One account's limits as an administrator overrode them; null fields keep the default. */
export interface CloudRunOwnerLimitOverride {
  readonly spendCapCredits: number | null;
  readonly sandboxHoursCap: number | null;
  readonly defaultVcpus: number | null;
  readonly maxVcpus: number | null;
}

/** The limits one run of an account gets. */
export interface CloudRunLimits {
  /** AI Credits one run may be charged, model calls and sandboxes together. */
  readonly spendCapCredits: number;
  /** Sandbox hours one run may use across its incarnations. */
  readonly sandboxHoursCap: number;
}

/** The limits a run of an account gets, its override over the defaults. */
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

/**
 * The run sandbox limits of an account (CAN-6325's `sandboxLimits`): its
 * default and maximum vCPUs, each absent when none is set. A maximum below
 * the default wins, as `resolvePipelineSandboxSize` applies them.
 */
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

/** An account's override, as `cloud_run_owner_limits` keeps it; null without one. */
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

/** The run sandbox limits a start records for its owner (production `sandboxLimits`). */
export async function cloudRunOwnerSandboxLimits(
  owner: OperationOwner,
): Promise<PipelineSandboxLimits | null> {
  return cloudRunSandboxLimitsOf(await readCloudRunOwnerLimitOverride(owner));
}

/** What the run supervisor's budget reads use; injectable for tests. */
export interface CloudRunBudgetReadDeps {
  /** The run's owner; null once the run is gone. */
  readonly owner: (operationId: string) => Promise<OperationOwner | null>;
  /** The AI Credits charged to the run so far. */
  readonly spent: (operationId: string) => Promise<number>;
  readonly override: (
    owner: OperationOwner,
  ) => Promise<CloudRunOwnerLimitOverride | null>;
  /**
   * The run's AI Credits session as the proxy counts it: what it spent,
   * reservations in flight included, its ceiling, and what one call reserves.
   * Null before the session is minted.
   */
  readonly session?: (operationId: string) => Promise<{
    readonly spentCredits: number;
    readonly ceilingCredits: number | null;
    readonly reservationCredits: number;
  } | null>;
  /**
   * Raises the run's AI Credits session's ceiling, never lowers it: an
   * administrator who raised the owner's spend cap lets the run's live
   * session go on to it, without waiting for its next mint.
   */
  readonly raiseSessionCeiling?: (
    operationId: string,
    ceilingCredits: number,
  ) => Promise<void>;
  readonly now: () => number;
  /** How long one read serves a run's later observations. */
  readonly ttlMs: number;
}

/** How long the supervisor keeps a run's budget read: six polls. */
export const CLOUD_RUN_BUDGET_READ_TTL_MS = 30_000;

/**
 * The run supervisor's budget port: a run's spend from the ledger against
 * its owner's caps. The spend is what the ledger holds: model calls settle
 * as they're made, a sandbox when it ends. A live sandbox's compute is held
 * by the sandbox-hours cap instead, so a run can pass its spend cap by at
 * most the compute of the sandbox it has when it reaches the cap. A running run is observed every few seconds, so each
 * read serves the run for `ttlMs`; a cap therefore pauses a run within about
 * that long of the charge that reached it (the session ceiling stops its
 * model calls at the cap meanwhile). A `fresh` read skips what was kept. A
 * session whose ceiling is below the run's floor plus its owner's cap now (an
 * administrator raised it) has its ceiling raised to that.
 */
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
          // The proxy admits a call only while its reservation fits under
          // the ceiling: less left than one reservation stops the run.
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
      // Bounded: runs that ended are dropped as the map is read again.
      for (const [key, entry] of kept)
        if (now - entry.at >= deps.ttlMs) kept.delete(key);
      kept.set(operationId, { at: now, value });
      return value;
    },
  };
}

/**
 * The session ceiling the proxy holds the run to once a raised cap is
 * applied: a ceiling below the run's allowance is raised to it. A raise that
 * fails keeps the ceiling the session has, so the run reads as the proxy
 * holds it.
 */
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

/**
 * The run whose tree spend a run's budget reads: the run itself, or, for a
 * delegated child run (CAN-6868 part 3), its tree's root.
 */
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

/** The production budget reads: the run records, the ledger and the overrides. */
export function cloudRunBudgetReads(): CloudRunSupervisorBudget {
  return createCloudRunBudgetReads({
    owner: async (operationId) => {
      const { getWebCoreOperation } = await import('./run-records');
      return (await getWebCoreOperation(operationId))?.record.owner ?? null;
    },
    spent: async (operationId) => {
      const { cloudRunChargedCredits, readCloudRunLedger } =
        await import('./cloud-run-cost');
      // The spend its budget caps is its whole tree's (CAN-6868), for a
      // delegated child in a sandbox of its own too: it pauses as its root
      // does once the tree reaches the cap, and each resumes as a run.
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
      // Each incarnation's key is a rotation of the one session; the newest
      // carries its spend and ceiling forward.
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
      // Under the session's spend lock, as the mint and every debit take it,
      // so a call is admitted against one ceiling or the other. The live key
      // and its delegation tree are raised together, as a rotation does.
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
