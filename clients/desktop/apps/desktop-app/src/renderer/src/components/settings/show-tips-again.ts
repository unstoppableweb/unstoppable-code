import { useEffect } from 'react';
import { useOnboardingTipsStore } from '@canopy/app-state';
import { ONBOARDING_TIP_IDS } from '@canopy/protocol/onboarding-tips';
import { useStore } from 'zustand';
import { getPlanModeHintStore } from '@/lib/planModeHint';

/**
 * What decides whether "Show tips again" has anything to bring back: the
 * tips are read (`ready`) and a contextual tip or the plan hint has been
 * retired (`retired`). The About page's row and Settings search both ask
 * here, so search offers the row exactly when the page has it.
 */
export function useTipsToShowAgain(): {
  readonly ready: boolean;
  readonly retired: boolean;
} {
  const planHintRetired = useStore(getPlanModeHintStore(), (state) =>
    Boolean(state.record?.dismissedAt || state.record?.triedAt),
  );
  const status = useOnboardingTipsStore((state) => state.status);
  const dismissed = useOnboardingTipsStore((state) => state.dismissed);
  const load = useOnboardingTipsStore((state) => state.load);
  useEffect(() => {
    load();
  }, [load]);
  const hasDismissed = ONBOARDING_TIP_IDS.some(
    (id) => dismissed[id] !== undefined,
  );
  return {
    ready: status === 'ready',
    retired: hasDismissed || planHintRetired,
  };
}
