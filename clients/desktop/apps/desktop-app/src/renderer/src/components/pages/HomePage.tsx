import { lazy, Suspense, useState, type JSX, type ReactNode } from 'react';
import {
  localPlatform,
  needsPageTitlebarDragRegion,
} from '@/lib/local-platform';
import { useFirstRunEligibility } from '@/hooks/useFirstRunEligibility';
import {
  useOnboardingReport,
  useSplitStepOnboardingEnabled,
} from '@/components/onboarding/split-steps/onboardingActive';

const HomeSurface = lazy(async () => {
  if (__CANOPY_E2E__)
    window.__CANOPY_REACT_WORK__?.markStartup('homeSurfaceImportStartAtMs');
  const mod = await import('../home/HomeSurface');
  if (__CANOPY_E2E__)
    window.__CANOPY_REACT_WORK__?.markStartup('homeSurfaceImportDoneAtMs');
  return { default: mod.HomeSurface };
});

const FirstRunImportPage = lazy(async () => {
  const mod = await import('../onboarding/FirstRunImportPage');
  return { default: mod.FirstRunImportPage };
});

export function HomePage({
  readySignal,
  fallback,
  interactive,
}: {
  readySignal: ReactNode;
  fallback: ReactNode;
  interactive: boolean;
}): JSX.Element {
  // The split-step onboarding is a dialog over the app (mounted in App), so
  // Home stays Home under it. The flag applies live (except mid-flow), so a
  // change reads the saved marker again: the old first-run page comes back
  // only for someone who hasn't finished onboarding.
  const splitStepOnboarding = useSplitStepOnboardingEnabled();
  const [firstRun, dismissFirstRun, eligibility] =
    useFirstRunEligibility(splitStepOnboarding);
  const showFirstRun = firstRun && !splitStepOnboarding;
  useOnboardingReport('home', showFirstRun, eligibility);
  // Voice mode's view covers Home's main pane, never the sidebar (CAN-8468).
  const [voiceModeHost, setVoiceModeHost] = useState<HTMLElement | null>(null);
  return (
    <div
      ref={setVoiceModeHost}
      data-testid="page-home"
      className="relative h-full w-full"
    >
      {needsPageTitlebarDragRegion(localPlatform()) && (
        <div
          aria-hidden="true"
          className="electron-drag absolute inset-x-0 top-0 h-10"
          data-testid="home-titlebar-drag-region"
        />
      )}
      {/* Commit the eligibility check even when the editor import is pending.
          Only the selected view or its visible fallback can reveal the shell. */}
      <Suspense
        fallback={<div className="absolute inset-0 flex">{fallback}</div>}
      >
        {readySignal}
        {showFirstRun ? (
          <FirstRunImportPage onDone={dismissFirstRun} />
        ) : (
          <HomeSurface
            variant="page"
            voiceModeHost={voiceModeHost}
            allowAutofocus={interactive}
          />
        )}
      </Suspense>
    </div>
  );
}
