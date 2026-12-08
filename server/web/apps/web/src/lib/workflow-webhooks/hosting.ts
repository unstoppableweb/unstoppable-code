// ---------------------------------------------------------------------------
// Workflow webhooks in the channel consumers. The Slack worker's channel
// consumers (`worker/channel-consumers.ts`) host them beside the message
// webhook, over the worker's session pool:
//
// - a wake job on the dispatch topic starts one binding's pass and returns;
// - one tick (5 s) runs the bounded sweep: a dispatcher pass over the
//   bindings with due work, a few at once (which recovers lost wakes,
//   restarts and expired leases), and once a minute removes abandoned
//   setups (which asks their computers);
// - another, independent tick delivers callbacks while passes come back
//   full and, once a minute, prunes expired rows.
//
// Nothing throws out of here; failures are logged by name and code only.
// ---------------------------------------------------------------------------

import 'server-only';
import { safeErrorMeta } from '@canopy/backend-logging';
import type { WebLogger } from '@/lib/logger';
import type { HostedSessionPool } from '@/lib/mcp-server/remotes/direct/session-pool';
import {
  runWorkflowWebhookCallbackPass,
  WORKFLOW_WEBHOOK_CALLBACK_BATCH,
} from './callbacks';
import { productionWorkflowWebhookDeps } from './composition';
import type { WorkflowWebhookDeps } from './deps';
import { WorkflowWebhookDispatcher } from './dispatcher';
import { pruneWorkflowWebhooks, removeAbandonedSetups } from './retention';

const CALLBACK_PASSES_PER_TICK = 5;
/**
 * Wake passes running at once. A wake never holds the shared dispatch
 * consumer: it starts its binding's pass and returns, and one over this
 * limit (or for a binding already waking) is left to the 5 s sweep.
 */
const WAKE_CONCURRENCY = 4;
/** Retention runs on every twelfth tick of each kind: about once a minute. */
const RETENTION_EVERY_TICKS = 12;

export interface WorkflowWebhookHost {
  /** The periodic dispatch sweep, and abandoned-setup removal. Never throws. */
  tick(): Promise<void>;
  /**
   * Callback delivery and retention, on their own tick so signed callbacks
   * never wait on computers. Never throws.
   */
  deliver(): Promise<void>;
  /**
   * Starts one binding's pass for its wake job and returns without waiting
   * for it, so the shared dispatch consumer is never held. Never throws.
   */
  wake(bindingExternalId: string): Promise<void>;
}

export function createWorkflowWebhookHostFromDeps(
  deps: WorkflowWebhookDeps,
  logger: Pick<WebLogger, 'error'>,
): WorkflowWebhookHost {
  const dispatcher = new WorkflowWebhookDispatcher(deps);
  let ticks = 0;
  let dispatchTicks = 0;
  const waking = new Set<string>();
  return {
    async tick() {
      await dispatcher.runPass().catch((error: unknown) => {
        logger.error(
          'workflow_webhook.dispatch_pass_failed',
          safeErrorMeta(error),
        );
      });
      dispatchTicks += 1;
      if (dispatchTicks % RETENTION_EVERY_TICKS === 0)
        await removeAbandonedSetups(deps).catch((error: unknown) => {
          logger.error(
            'workflow_webhook.abandoned_setup_removal_failed',
            safeErrorMeta(error),
          );
        });
    },
    async deliver() {
      for (let pass = 0; pass < CALLBACK_PASSES_PER_TICK; pass += 1) {
        const outcomes = await runWorkflowWebhookCallbackPass(deps).catch(
          (error: unknown) => {
            logger.error(
              'workflow_webhook.callback_pass_failed',
              safeErrorMeta(error),
            );
            return [];
          },
        );
        if (outcomes.length < WORKFLOW_WEBHOOK_CALLBACK_BATCH) break;
      }
      ticks += 1;
      if (ticks % RETENTION_EVERY_TICKS === 0)
        await pruneWorkflowWebhooks(deps).catch((error: unknown) => {
          logger.error('workflow_webhook.prune_failed', safeErrorMeta(error));
        });
    },
    async wake(bindingExternalId) {
      if (waking.has(bindingExternalId) || waking.size >= WAKE_CONCURRENCY)
        return;
      waking.add(bindingExternalId);
      void (async () => {
        try {
          const binding =
            await deps.store.loadBindingByExternalId(bindingExternalId);
          if (binding !== null) await dispatcher.runBinding(binding.id);
        } catch (error) {
          logger.error('workflow_webhook.wake_failed', safeErrorMeta(error));
        } finally {
          waking.delete(bindingExternalId);
        }
      })();
    },
  };
}

/** The worker's host over its own session pool. */
export function createWorkflowWebhookHost(
  pool: HostedSessionPool,
  logger: Pick<WebLogger, 'error'>,
): WorkflowWebhookHost {
  return createWorkflowWebhookHostFromDeps(
    productionWorkflowWebhookDeps(pool),
    logger,
  );
}
