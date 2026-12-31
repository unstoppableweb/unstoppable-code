import type * as QuotaState from '../../agents/ai-credits-quota-state';
import { ProviderUsageAuthority } from '@canopy/core-runtime/node/agent/providers';
import {
  WorkerAgentUsageLockParamsSchema,
  WorkerAgentUsageLockResultSchema,
  type UsageLockRequest,
  type UsageLockReply,
} from '@canopy/protocol/canopy-core';

interface UsageLockTransport {
  onUsageLockLease(): () => void;
  restart(): void;
  applyUsageLock(request: UsageLockRequest): Promise<UsageLockReply>;
}

export function usageLockTransport(): UsageLockTransport {
  let authority = new ProviderUsageAuthority(
    (): number => Date.now(),
    (): number => 0,
  );
  return {
    onUsageLockLease: (): (() => void) => (): void => undefined,
    restart(): void {
      authority = new ProviderUsageAuthority(
        (): number => Date.now(),
        (): number => 0,
      );
    },
    applyUsageLock(request: UsageLockRequest): Promise<UsageLockReply> {
      return Promise.resolve(
        WorkerAgentUsageLockResultSchema.parse(
          authority.apply(WorkerAgentUsageLockParamsSchema.parse(request)),
        ),
      );
    },
  };
}

export async function restartUsageAuthority(
  latch: typeof QuotaState,
): Promise<void> {
  await latch.whenQuotaSettled();
  jest
    .requireMock<ReturnType<typeof usageLockTransport>>(
      '../../agents/daemon-usage-lock-route',
    )
    .restart();
  for (const provider of ['claude', 'codex'] as const)
    await latch.requestUsageLock(provider, {
      kind: 'canRelease',
      startedAt: 1,
    });
}
