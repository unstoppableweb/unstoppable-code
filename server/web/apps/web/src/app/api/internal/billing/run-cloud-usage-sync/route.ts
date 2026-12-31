import { isAgenticCoreConfigured } from '@/lib/agentic-core/config';
import { authorizeBillingCronRequest } from '@/lib/billing/cron-auth';
import { isSandboxSettlementDisabled } from '@/lib/billing/config';
import {
  runCloudUsageSweep,
  type CloudUsageSweepOptions,
  type CloudUsageSweepResult,
} from '@/lib/cloud/cloud-billing';
import { reconcileProvisioningStragglers } from '@/lib/cloud/cloud-service';
import { runWorktreeCronPhase } from '@/lib/cloud/cloud-worktrees';
import type { CloudWorktreeCronPhaseResult } from '@/lib/cloud/cloud-worktree-reconcile';
import {
  runSandboxSettlementSweep,
  type SandboxSettlementSweepOptions,
  type SandboxSettlementSweepResult,
} from '@/lib/cloud/sandbox-settlement';
import { loggerFor } from '@/lib/logger';
import { internalRoute } from '@/lib/observability/api-route';
import { jsonError } from '@/lib/session-user';
import { coworkSessions } from '@/hosted/registry';
import { runPendingSessionDebitSweep } from '@/lib/llm-proxy/pending-session-debits';
import {
  reconcileSettledModelRoutingDebit,
  runModelRoutingDecisionMaintenance,
} from '@/lib/model-routing/model-routing-service';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 900;

const ROUTE_BUDGET_MS = 870_000;

const log = loggerFor('billing/run-cloud-usage-sync');

const MAX_BATCH_SIZE = 500;
const MAX_FINALIZED_WITHIN_HOURS = 2160;

const EMPTY_CLOUD_USAGE_SWEEP: CloudUsageSweepResult = {
  scannedChats: 0,
  billedMessages: 0,
  replayedMessages: 0,
  usageSettledChats: 0,
  hasMore: false,
};

const EMPTY_SANDBOX_SETTLEMENT: SandboxSettlementSweepResult = {
  scannedAccounts: 0,
  failedAccounts: 0,
  scannedSandboxes: 0,
  chargedSettlements: 0,
  replayedCharges: 0,
  unavailableTombstones: 0,
  missingBillingGenerations: 0,
  capOverflow: false,
};

const SKIPPED_WORKTREE_PHASE: CloudWorktreeCronPhaseResult = {
  worktreeJobs: null,
  worktreeLossSweep: null,
  worktreeReconcileFailed: false,
};

interface BillingSweepOptions {
  readonly cloud: CloudUsageSweepOptions;
  readonly sandbox: SandboxSettlementSweepOptions;
}

async function parseSweepOptions(
  request: Request,
): Promise<BillingSweepOptions> {
  let body: unknown = null;
  try {
    const text = await request.text();
    body = text ? JSON.parse(text) : null;
  } catch {
    return { cloud: {}, sandbox: {} };
  }
  if (body === null || typeof body !== 'object' || Array.isArray(body)) {
    return { cloud: {}, sandbox: {} };
  }
  const record: Record<string, unknown> = { ...body };
  const batchSize = record.batchSize;
  const finalizedWithinHours = record.finalizedWithinHours;
  const cloud: CloudUsageSweepOptions =
    typeof batchSize === 'number' && Number.isFinite(batchSize)
      ? Math.trunc(batchSize) >= 1
        ? { batchSize: Math.min(Math.trunc(batchSize), MAX_BATCH_SIZE) }
        : {}
      : {};
  const sandbox: SandboxSettlementSweepOptions =
    typeof finalizedWithinHours === 'number' &&
    Number.isFinite(finalizedWithinHours) &&
    Math.trunc(finalizedWithinHours) >= 1
      ? {
          finalizedWithinHours: Math.min(
            Math.trunc(finalizedWithinHours),
            MAX_FINALIZED_WITHIN_HOURS,
          ),
        }
      : {};
  return { cloud, sandbox };
}

export const POST = internalRoute(
  'billing/run-cloud-usage-sync',
  async (request: Request): Promise<Response> => {
    const routeDeadlineMs = Date.now() + ROUTE_BUDGET_MS;
    const auth = await authorizeBillingCronRequest(request);
    if (!auth.ok) {
      return jsonError(auth.status, auth.error);
    }
    try {
      const deleted = await coworkSessions.deleteExpired();
      if (deleted > 0) {
        log.info('expired cowork session tokens deleted', { deleted });
      }
    } catch (error) {
      log.warn('expired cowork session token cleanup failed', {
        error,
      });
    }
    try {
      const pending = await runPendingSessionDebitSweep(
        undefined,
        reconcileSettledModelRoutingDebit,
      );
      if (pending.failed > 0 || pending.hasMore) {
        log.error('cowork session pending debit backlog remains', {
          ...pending,
        });
      }
    } catch (error) {
      log.error('cowork session pending debit sweep failed', {
        error,
      });
    }
    try {
      const maintained = await runModelRoutingDecisionMaintenance();
      if (maintained.abandoned > 0 || maintained.deleted > 0) {
        log.info('model routing decisions maintained', maintained);
      }
    } catch (error) {
      log.error('model routing decision maintenance failed', {
        error,
      });
    }
    if (!isAgenticCoreConfigured()) {
      return Response.json({
        ...EMPTY_CLOUD_USAGE_SWEEP,
        ...EMPTY_SANDBOX_SETTLEMENT,
        settled: 0,
        retired: 0,
        stragglersHadMore: false,
        reconcileFailed: false,
        cloudUsageSweepFailed: false,
        sandboxSettlementFailed: false,
        sandboxSettlementSkipped: true,
        ...SKIPPED_WORKTREE_PHASE,
      });
    }

    if (auth.via === 'admin') {
      log.info('cloud usage sweep triggered manually by admin', {
        adminExternalId: auth.adminExternalId,
      });
    }

    const options = await parseSweepOptions(request);

    let sweep = EMPTY_CLOUD_USAGE_SWEEP;
    let cloudUsageSweepFailed = false;
    try {
      sweep = await runCloudUsageSweep(options.cloud);
    } catch (error) {
      cloudUsageSweepFailed = true;
      log.error('cloud usage sweep failed', {
        error,
      });
    }

    const sandboxSettlementSkipped = isSandboxSettlementDisabled();
    let sandboxSettlement = EMPTY_SANDBOX_SETTLEMENT;
    let sandboxSettlementFailed = false;
    if (!sandboxSettlementSkipped) {
      try {
        sandboxSettlement = await runSandboxSettlementSweep(options.sandbox);
        if (sandboxSettlement.failedAccounts > 0) {
          sandboxSettlementFailed = true;
          log.error('cloud sandbox settlement failed', {
            failedAccounts: sandboxSettlement.failedAccounts,
            capOverflow: sandboxSettlement.capOverflow,
          });
        }
      } catch (error) {
        sandboxSettlementFailed = true;
        log.error('cloud sandbox settlement failed', {
          error,
        });
      }
    }

    let reconciled = {
      settled: 0,
      retired: 0,
      stragglersHadMore: false,
    };
    let reconcileFailed = false;
    try {
      reconciled = await reconcileProvisioningStragglers({});
    } catch (error) {
      log.error('cloud provisioning reconciliation failed', {
        error,
      });
      reconcileFailed = true;
    }

    const worktreePhase = await runWorktreeCronPhase(routeDeadlineMs);

    const billingFailed = cloudUsageSweepFailed || sandboxSettlementFailed;
    return Response.json(
      {
        ...sweep,
        ...sandboxSettlement,
        ...reconciled,
        ...worktreePhase,
        reconcileFailed,
        cloudUsageSweepFailed,
        sandboxSettlementFailed,
        sandboxSettlementSkipped,
        ...(cloudUsageSweepFailed
          ? { cloudUsageSweepError: 'cloud usage sweep failed' }
          : {}),
        ...(sandboxSettlementFailed
          ? { sandboxSettlementError: 'cloud sandbox settlement failed' }
          : {}),
      },
      { status: billingFailed ? 500 : 200 },
    );
  },
);
