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

const TURN_END_START_BY_MS = 20_000;

export const POST = internalRoute(
  'web-core/sweep',
  async (request: Request): Promise<Response> => {
    const auth = await authorizeBillingCronRequest(request);
    if (!auth.ok) return jsonError(auth.status, auth.error);
    const startedAt = Date.now();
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
