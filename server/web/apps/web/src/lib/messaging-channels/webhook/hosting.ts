// ---------------------------------------------------------------------------
// The webhook in the channel consumers (CAN-9006). The Slack worker's
// channel consumers (`worker/channel-consumers.ts`) host every channel on
// the channel-neutral tables: they register these workers for `webhook`
// jobs and run the tick every few seconds, beside the shared sweeper.
// ---------------------------------------------------------------------------

import 'server-only';
import { safeErrorMeta } from '@canopy/backend-logging';
import type { WebLogger } from '@/lib/logger';
import type { HostedSessionPool } from '@/lib/mcp-server/remotes/direct/session-pool';
import type { ChannelWorkers } from '../core/channel-workers';
import { runWebhookCallbackPass, WEBHOOK_CALLBACK_BATCH } from './callbacks';
import { createWebhookChannelWorkers } from './composition';
import { pruneWebhookMessages } from './retention';

/** Callback passes per tick while each comes back full. */
const CALLBACK_PASSES_PER_TICK = 5;

/** The webhook's dispatch and reply workers over the worker's pool. */
export function createWebhookWorkers(pool: HostedSessionPool): ChannelWorkers {
  return createWebhookChannelWorkers({ pool: () => pool });
}

/**
 * Delivers due callbacks, then prunes expired answers and messages. Never
 * throws; failures are logged by name and code only.
 */
export async function runWebhookTick(
  logger: Pick<WebLogger, 'error'>,
): Promise<void> {
  for (let pass = 0; pass < CALLBACK_PASSES_PER_TICK; pass += 1) {
    const outcomes = await runWebhookCallbackPass({
      now: () => new Date(),
    }).catch((error: unknown) => {
      logger.error('webhook.callback_pass_failed', safeErrorMeta(error));
      return [];
    });
    if (outcomes.length < WEBHOOK_CALLBACK_BATCH) break;
  }
  await pruneWebhookMessages(new Date()).catch((error: unknown) => {
    logger.error('webhook.prune_failed', safeErrorMeta(error));
    return 0;
  });
}
