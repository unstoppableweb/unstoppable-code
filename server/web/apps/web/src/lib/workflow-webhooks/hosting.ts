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
const WAKE_CONCURRENCY = 4;
const RETENTION_EVERY_TICKS = 12;

export interface WorkflowWebhookHost {
  tick(): Promise<void>;
  deliver(): Promise<void>;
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

export function createWorkflowWebhookHost(
  pool: HostedSessionPool,
  logger: Pick<WebLogger, 'error'>,
): WorkflowWebhookHost {
  return createWorkflowWebhookHostFromDeps(
    productionWorkflowWebhookDeps(pool),
    logger,
  );
}
