import { useEffect } from 'react';
import type { ActiveComposerView } from './types';
import {
  chatBannerKey,
  savedUsageLimitNoticeReplaces,
  useAiCreditsBannerStore,
  type ChatBannerTarget,
} from '@/stores/aiCreditsBannerStore';

/**
 * Shows a chat's saved usage-limit notice again in the banner store, for the
 * composer's notice (CAN-8555). A saved notice names the interrupted turn when
 * main stamped it, and keeps that name, so an acceptance ends it only as it
 * ends the live notice. Whether it replaces the notice a window already
 * shows is `savedUsageLimitNoticeReplaces`.
 */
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
  /** A host or route the notice doesn't apply to restores nothing. */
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
    // The tab's saved copy can lag the live limit event: one decision
    // compares the interruptions (CAN-8555 I3, CAN-8413).
    const current =
      useAiCreditsBannerStore.getState().usageLimitByChat[
        chatBannerKey(target)
      ];
    if (!savedUsageLimitNoticeReplaces(current, saved)) return;
    setUsageLimitBanner(target, saved);
  }, [target, blocked, persistedBanner, dismissedKey, setUsageLimitBanner]);
}
