import { debitAndMaybeAutoTopUp } from '@/lib/billing/debit-with-auto-top-up';
import { creditsFromUsd, getBalance } from '@/lib/billing/ledger-service';
import { isMemorySyncEnabledForUserId } from '@/lib/feature-flags/memory-sync';
import { resolveScopedOrgPool } from '@/lib/llm-proxy/billing-source';
import type { WebLogger } from '@/lib/logger';
import { GatewayLlmJson, LlmCompletionError } from '@/lib/memory/llm';
import {
  CloudConsolidationModelError,
  type CloudConsolidationDependencies,
} from './cloud-consolidation';

/*
 * The production ports of the Cloud consolidation backstop (CAN-5187): the
 * memory worker's AI Gateway client for the model, the AI credit ledger for
 * spend checks and debits, and the memory sync rollout evaluated for each
 * scope's owner.
 */

/** A consolidation answer can be long; the desktop allows its helper 25 minutes. */
const CLOUD_MODEL_TIMEOUT_MS = 20 * 60_000;
const CLOUD_MODEL_RETRIES = 1;

export function cloudConsolidationDependencies(input: {
  readonly workerId: string;
  readonly signal?: AbortSignal;
  readonly logger?: Pick<WebLogger, 'info' | 'warn'>;
}): CloudConsolidationDependencies {
  const llm = new GatewayLlmJson(
    {},
    { timeoutMs: CLOUD_MODEL_TIMEOUT_MS, maxRetries: CLOUD_MODEL_RETRIES },
  );
  return {
    workerId: input.workerId,
    signal: input.signal,
    logger: input.logger,
    rolloutEnabled: isMemorySyncEnabledForUserId,
    model: {
      async complete(request) {
        try {
          const answer = await llm.complete<unknown>({
            signal: request.signal,
            model: request.model,
            system: request.system,
            user: request.user,
            schema: request.schema,
            beforeRequest: request.beforeRequest,
          });
          return {
            value: answer.value,
            ...(answer.costUsd === undefined
              ? {}
              : { costUsd: answer.costUsd }),
          };
        } catch (error) {
          if (error instanceof LlmCompletionError) {
            throw new CloudConsolidationModelError(
              error.message,
              error.usage.costUsd,
            );
          }
          throw error;
        }
      },
    },
    billing: {
      walletHasCredits: async (userId: number): Promise<boolean> =>
        (await getBalance({ userId })).balanceCredits > 0,
      organizationPoolAvailable: async (organization): Promise<boolean> =>
        (await resolveScopedOrgPool(organization)).status === 'eligible',
      charge: async (charge): Promise<void> => {
        await debitAndMaybeAutoTopUp({
          owner: charge.owner,
          ...(charge.actorUserId !== null && 'organizationId' in charge.owner
            ? { actorUserId: charge.actorUserId }
            : {}),
          amountCredits: creditsFromUsd(charge.costUsd),
          reason: 'memory_consolidation',
          usageRequestId: charge.usageRequestId,
        });
      },
    },
  };
}
