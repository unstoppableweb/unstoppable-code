import { useEffect } from 'react';
import type { ActiveComposerView } from './types';
import {
  chatBannerKey,
  savedUsageLimitNoticeReplaces,
  useAiCreditsBannerStore,
  type ChatBannerTarget,
} from '@/stores/aiCreditsBannerStore';

export function useRestoredUsageLimitNotice(
  target: ChatBannerTarget | null,
  tab:
    | Pick<
        ActiveComposerView,
        | 'llmProviderUsageLimitBanner'
        | 'dismissedLlmProviderUsageLimitBannerKey'
      >
    | null
    | undefined,
  blocked: boolean,
): void {
  const setUsageLimitBanner = useAiCreditsBannerStore((s) => s.setUsageLimit);
  const persistedBanner = tab?.llmProviderUsageLimitBanner;
  const dismissedKey = tab?.dismissedLlmProviderUsageLimitBannerKey;
  useEffect(() => {
    if (!target || blocked || !persistedBanner) return;
    if (dismissedKey === persistedBanner.dismissKey) return;
    const saved = {
      provider: persistedBanner.provider,
      ...(typeof persistedBanner.resetsAt === 'number'
        ? { resetsAt: persistedBanner.resetsAt }
        : {}),
      ...(typeof persistedBanner.interruptedTurnId === 'string'
        ? { interruptedTurnId: persistedBanner.interruptedTurnId }
        : {}),
      ...(typeof persistedBanner.detectedAt === 'number'
        ? { detectedAt: persistedBanner.detectedAt }
        : {}),
    };
    const current =
      useAiCreditsBannerStore.getState().usageLimitByChat[
        chatBannerKey(target)
      ];
    if (!savedUsageLimitNoticeReplaces(current, saved)) return;
    setUsageLimitBanner(target, saved);
  }, [target, blocked, persistedBanner, dismissedKey, setUsageLimitBanner]);
}
