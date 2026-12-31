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
  const splitStepOnboarding = useSplitStepOnboardingEnabled();
  const [firstRun, dismissFirstRun, eligibility] =
    useFirstRunEligibility(splitStepOnboarding);
  const showFirstRun = firstRun && !splitStepOnboarding;
  useOnboardingReport('home', showFirstRun, eligibility);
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
