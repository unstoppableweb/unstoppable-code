import {
  CLOUD_AGENT_WATCHER_POLL_BUDGET_MS,
  CLOUD_AGENT_WATCHER_POLL_COUNTS,
  runCloudAgentWatcherPoll,
  type CloudAgentWatcherPollResult,
} from '@/lib/agent-actions/cloud-watchers/poller';
import { authorizeBillingCronRequest } from '@/lib/billing/cron-auth';
import { loggerFor } from '@/lib/logger';
import { internalRoute } from '@/lib/observability/api-route';
import { jsonError } from '@/lib/session-user';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 60;

const log = loggerFor('cloud/run-agent-watchers');
const BATCH_LIMIT = 25;
const MAX_BATCHES = 4;

export const POST = internalRoute(
  'cloud/run-agent-watchers',
  async (request: Request): Promise<Response> => {
    const auth = await authorizeBillingCronRequest(request);
    if (!auth.ok) return jsonError(auth.status, auth.error);
    const deadlineMs = Date.now() + CLOUD_AGENT_WATCHER_POLL_BUDGET_MS;
    const totals: Record<keyof CloudAgentWatcherPollResult, number> = {
      expired: 0,
      claimed: 0,
      delivered: 0,
      retry: 0,
      failed: 0,
      rescheduled: 0,
      paused: 0,
      superseded: 0,
      released: 0,
    };
    let hasMore = false;
    for (let batch = 0; batch < MAX_BATCHES; batch += 1) {
      if (Date.now() >= deadlineMs) {
        hasMore = true;
        break;
      }
      const result = await runCloudAgentWatcherPoll({
        limit: BATCH_LIMIT,
        deadlineMs,
        signal: request.signal,
      });
      for (const key of CLOUD_AGENT_WATCHER_POLL_COUNTS) {
        totals[key] += result[key];
      }
      hasMore = result.claimed === BATCH_LIMIT;
      if (!hasMore) break;
    }
    log.info('cloud agent watcher poll completed', {
      ...totals,
      hasMore,
      via: auth.via,
    });
    return Response.json({ ...totals, hasMore });
  },
);
