import { useLayoutEffect } from 'react';
import { create } from 'zustand';
import { CLIENT_FEATURE_FLAGS } from '@canopy/protocol/feature-flags';
import type { useFirstRunEligibility } from '@/hooks/useFirstRunEligibility';
import { useFeatureFlagsStore } from '@/stores/featureFlagsStore';

export type Readiness = 'unresolved' | 'blocked' | 'ready';

/**
 * Whether split-step onboarding is on screen. While it is, the app's toasts,
 * corner banners and status chip stay out of sight: the dialog is the one
 * thing to look at. What they hold shows once it closes.
 */
export const useOnboardingActiveStore = create<{
  readonly active: boolean;
  readonly home: Readiness;
  readonly split: Readiness;
}>(() => ({ active: false, home: 'unresolved', split: 'unresolved' }));

export function useOnboardingReport(
  surface: 'home' | 'split',
  showing: boolean,
  { read, eligible }: ReturnType<typeof useFirstRunEligibility>[2],
): void {
  useLayoutEffect(() => {
    const publish = (value: Readiness): void =>
      useOnboardingActiveStore.setState({ [surface]: value });
    publish(showing ? 'blocked' : read.settled ? 'ready' : 'unresolved');
    read.notify = (next): void => {
      if (!showing && next === eligible) publish('ready');
    };
    return (): void => {
      delete read.notify;
      publish('unresolved');
    };
  }, [surface, showing, read, eligible]);
}

/**
 * Whether first run is the split-step dialog. The flag applies live, except
 * that a dialog already on screen stays until it is done: a LaunchDarkly
 * value that turns the flag off mid-flow (one that arrives after the
 * unreachable fallback opened it) applies to the next first run, so the
 * person's choices so far aren't dropped for the old first-run page.
 */
export function useSplitStepOnboardingEnabled(): boolean {
  const live = useFeatureFlagsStore((state) =>
    state.isEnabled(CLIENT_FEATURE_FLAGS.canopyDesktopSplitStepOnboarding.key),
  );
  const showing = useOnboardingActiveStore((state) => state.active);
  return live || showing;
}
