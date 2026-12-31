import 'server-only';
import { safeErrorMeta } from '@canopy/backend-logging';
import type { WebLogger } from '@/lib/logger';
import type { HostedSessionPool } from '@/lib/mcp-server/remotes/direct/session-pool';
import type { ChannelWorkers } from '../core/channel-workers';
import { runWebhookCallbackPass, WEBHOOK_CALLBACK_BATCH } from './callbacks';
import { createWebhookChannelWorkers } from './composition';
import { pruneWebhookMessages } from './retention';

const CALLBACK_PASSES_PER_TICK = 5;

export function createWebhookWorkers(pool: HostedSessionPool): ChannelWorkers {
  return createWebhookChannelWorkers({ pool: () => pool });
}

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
