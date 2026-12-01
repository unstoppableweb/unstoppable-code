// Scheduled web core maintenance (CAN-4155): evicts leases past their TTL and
// deletes lapsed connections. Then, even if that failed, runs the turn-end
// effects of cloud chats
// whose turn ended with no browser reading the stream (CAN-6105), and beside
// them advances the cloud worktree rebuilds that are due (REG-3022 C3).
// Triggered by the web-core-sweep CronJob, every minute in staging and
// production.

import { isAgenticCoreConfigured } from '@/lib/agentic-core/config';
import { authorizeBillingCronRequest } from '@/lib/billing/cron-auth';
import {
  runTurnEndEffectsSweep,
  type TurnEndSweepResult,
} from '@/lib/cloud/cloud-turn-end-effects';
import { loggerFor } from '@/lib/logger';
import { internalRoute } from '@/lib/observability/api-route';
import { jsonError } from '@/lib/session-user';
import { resumeDueRebuilds, sweepWebCore } from '@/lib/web-core/sweep';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 50;

const log = loggerFor('web-core/sweep');

/**
 * The turn-end sweep starts no chat after this point in the request. One
 * chat takes at most about 25 s (the 5 s Core check, then the 15 s sync and
 * the 20 s rename in parallel), so the route answers inside the CronJob's
 * 50 s curl timeout. What is left waits for the next minute.
 */
const TURN_END_START_BY_MS = 20_000;

export const POST = internalRoute(
  'web-core/sweep',
  async (request: Request): Promise<Response> => {
    const auth = await authorizeBillingCronRequest(request);
    if (!auth.ok) return jsonError(auth.status, auth.error);
    const startedAt = Date.now();
    // Each step is its own failure domain: a maintenance error must not skip
    // the turn-end sweep, and a failed sweep leaves its markers for the next
    // minute. A maintenance error still answers 500, so the CronJob fails.
    let webCore: Awaited<ReturnType<typeof sweepWebCore>> | null = null;
    let webCoreError: unknown = null;
    try {
      webCore = await sweepWebCore();
    } catch (error) {
      webCoreError = error;
      log.error('web core sweep failed', {
        error: error instanceof Error ? error.message : String(error),
      });
    }
    let turnEnd: TurnEndSweepResult | null = null;
    // Beside the turn-end sweep, so neither waits on the other; it starts no
    // rebuild after the same point.
    const rebuilds = isAgenticCoreConfigured()
      ? resumeDueRebuilds(startedAt + TURN_END_START_BY_MS).catch(
          (error: unknown) => {
            log.warn('cloud worktree rebuild sweep failed', {
              error: error instanceof Error ? error.message : String(error),
            });
            return null;
          },
        )
      : null;
    if (isAgenticCoreConfigured()) {
      try {
        turnEnd = await runTurnEndEffectsSweep({
          deadlineMs: startedAt + TURN_END_START_BY_MS,
        });
        log.info('cloud turn-end sweep completed', { ...turnEnd });
      } catch (error) {
        log.warn('cloud turn-end sweep failed', {
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
    const rebuildsResumed = await rebuilds;
    return webCoreError === null
      ? Response.json({ ...webCore, turnEnd, rebuildsResumed })
      : Response.json(
          { error: 'web_core_sweep_failed', turnEnd, rebuildsResumed },
          { status: 500 },
        );
  },
);
