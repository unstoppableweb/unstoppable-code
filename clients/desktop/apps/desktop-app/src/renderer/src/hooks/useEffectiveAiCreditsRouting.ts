import { useEffect, useRef, useState } from 'react';
import {
  isAiCreditsRoutingInEffect,
  normalizeEpochMs,
} from '@canopy/desktop-shared/ai-credits-routing-state';
import type {
  AiCreditsRoutingState,
  NativeAccountProvider,
} from '@canopy/desktop-shared/types';
import type { CreditsModelRoutability } from '@/lib/chatBillingFramework';
import { scheduleAt } from '@/lib/scheduleAt';
import { useChatStore } from '@/stores/chatStore';
import { isScopeRevisionedLive } from '@/stores/chat/slices/revisioned';
import { useNativeProviderAccounts } from './useNativeProviderAccounts';

export function useEffectiveAiCreditsRouting(
  routing: AiCreditsRoutingState | undefined,
  provider: NativeAccountProvider | undefined,
  target: { projectId: string; worktreeId: string; chatId: string } | null,
  creditsModelRoutability: CreditsModelRoutability,
): { inEffect: boolean; accountChangedAt: number | undefined } {
  const accounts = useNativeProviderAccounts();
  const accountChangedAt = provider ? accounts[provider]?.changedAt : undefined;
  const [now, setNow] = useState(() => Date.now());

  const sessionResetsAt =
    routing?.active &&
    routing.scope === 'session' &&
    routing.resetsAt !== undefined
      ? normalizeEpochMs(routing.resetsAt)
      : undefined;
  useEffect(() => {
    if (sessionResetsAt === undefined) return;
    return scheduleAt(sessionResetsAt, () => setNow(Date.now()));
  }, [sessionResetsAt]);

  const routingInEffect = isAiCreditsRoutingInEffect(routing, {
    now,
    ...(accountChangedAt !== undefined ? { accountChangedAt } : {}),
    subscriptionRestoredAt: provider
      ? accounts[provider]?.subscriptionRestoredAt
      : undefined,
  });
  const staleSession =
    routing?.active === true &&
    routing.scope === 'session' &&
    (!routingInEffect || creditsModelRoutability === 'not-routable');
  const inEffect = routingInEffect && !staleSession;

  const live = useChatStore((state) =>
    target
      ? isScopeRevisionedLive(state, target.projectId, target.worktreeId)
      : false,
  );
  const clearAiCreditsRouting = useChatStore(
    (state) => state.clearAiCreditsRouting,
  );
  const clearedKeyRef = useRef<string | null>(null);
  const activatedAt = routing?.activatedAt;
  useEffect(() => {
    if (!staleSession || !target || !live) return;
    const key = `${target.projectId}/${target.worktreeId}/${target.chatId}/${activatedAt ?? 0}`;
    if (clearedKeyRef.current === key) return;
    clearedKeyRef.current = key;
    clearAiCreditsRouting(target);
  }, [activatedAt, clearAiCreditsRouting, live, staleSession, target]);

  return { inEffect, accountChangedAt };
}
