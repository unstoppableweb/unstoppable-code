// ---------------------------------------------------------------------------
// Internal cloud-usage sweep trigger (REG-2785).
//
// POST /api/internal/billing/run-cloud-usage-sync
//   Authorization: Bearer <CANOPY_BILLING_CRON_SECRET | admin csk_ API key>
//   Body (optional JSON): { batchSize?, finalizedWithinHours? }
//
// The backstop for cloud-chat billing. The SSE proxy tees `message.finish` and
// syncs a chat in near-real time, but a severed stream (Kong cuts at ~300 s) or a
// closed browser leaves the tail of a turn unbilled; this sweep re-walks recently
// active chats and settles them. Thin transport adapter over `runCloudUsageSweep`
// (`lib/cloud/cloud-billing.ts`) per the service-layer standard.
//
// Gate order:
//   1. auth (shared cron secret OR admin CSK) → 401/403 on failure
//   2. cloud not configured (agentic-core env vars unset) → empty result, 200
//
// Reuses the renewal/expiry `CANOPY_BILLING_CRON_SECRET` (no new secret).
// Deliberately NOT gated on the `canopy-cloud-agents` LaunchDarkly flag: like the
// renewal and expiry sweeps, this is ledger state movement, not a UI surface, and
// must not silently stop (or start) with LD availability. Turning the flag off
// hides the cloud UI; the spend already incurred still has to be settled.
//
// Single-shot by design — unlike the expiry cron there is no paging shell. The
// cursor makes re-sweeping an already-billed chat a read with no writes, so the
// next scheduled run picks up whatever `hasMore` reported.
//
// Repository worktrees (REG-3022 C5) run last, after every billing phase, as
// their own failure domain: `reconcileCloudWorktreeJobs` advances what no
// browser is left to advance (unfinished creates and first chats, archives,
// rebuilds, retired-resource cleanup, refs still due after a Core purge), then
// `sweepWorktreeSandboxLoss` verifies live sandboxes without waking them, both
// through `runWorktreeCronPhase` (the reconcile service owns the phase). Both
// get deadlines inside the route's own budget, the loss sweep a reserve of its
// own; neither throws past the other phases, and neither changes the status.
// ---------------------------------------------------------------------------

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
// Advisory only in this app's self-hosted standalone runtime (`maxDuration` is
// enforced by Vercel, not `next start`); the real ceiling is the CronJob's
// activeDeadlineSeconds. Kept for documentation and portability. The route
// runs its billing phases, then the worktree phase; 900 s includes the sandbox
// sweep's bounded worst-case Core wait (20 waves × 10 s) plus headroom for
// chat usage and reconciliation, and the worktree phase is bounded by what is
// left (`ROUTE_BUDGET_MS`). Helm gives curl and the Job slightly wider outer
// budgets.
export const maxDuration = 900;

/** The route answers by then (`maxDuration` less a margin to respond). */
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

/** Parse the optional JSON body; absent/malformed bodies mean defaults. */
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
    // Reuse this already-scheduled billing entry point for cheap token hygiene.
    // Expiry is enforced synchronously by CSK auth, so cleanup is best-effort:
    // a database blip must not suppress the money-moving sweeps below.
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
    // Proxy debit retries are independent of agentic-core availability. Run
    // them before that config gate so a temporarily disabled Core deployment
    // cannot strand an already-delivered session turn.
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
      // This entry point owns several independent billing backstops. A retry
      // outage must be loud but must not prevent the chat/sandbox sweeps.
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
      // Environments without cloud config have no chats to sweep — a clean
      // no-op beats a 500 on every scheduled run.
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

    // Three subsystems, three failure domains. Each billing phase reports its
    // own label and the reconciler retains its best-effort posture.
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

    // AFTER the sweep, never before: a provisioning row the reconciler is about
    // to retire may still owe a debit for turns it did manage to run, and the
    // sweep needs its pre-retirement Core session evidence.
    let reconciled = {
      settled: 0,
      retired: 0,
      stragglersHadMore: false,
    };
    let reconcileFailed = false;
    try {
      reconciled = await reconcileProvisioningStragglers({});
    } catch (error) {
      // The sweep already succeeded and its counts are the record of real money
      // moved — 500ing here would discard them and re-report settled spend as a
      // failure. Reaching this catch at all means something systemic (the
      // reconciler swallows per-row faults itself), so it gets its own label and
      // an explicit marker rather than zeros that read like a quiet pass.
      log.error('cloud provisioning reconciliation failed', {
        error,
      });
      reconcileFailed = true;
    }

    // Last: no worktree job can hold a billing phase back, and its failure
    // never changes the status the billing phases decide.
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
