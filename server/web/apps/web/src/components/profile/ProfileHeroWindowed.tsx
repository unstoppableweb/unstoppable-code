'use client';

import type { JSX } from 'react';
import type { ProfileSubscriptionLineup } from '@canopy/protocol/profile';
import { ProfileHero } from './ProfileHero';
import { useProfileWindow, type StatsWindow } from './ProfileWindowContext';

/** The window-varying hero figures for a single time window. */
export interface ProfileHeroBundle {
  tokens: number;
  orchestratedUsd: number | null;
  savingsUsd: number | null;
  impactScore: number;
}

interface ProfileHeroWindowedProps {
  lifetime: ProfileHeroBundle;
  recent: ProfileHeroBundle;
  week: ProfileHeroBundle;
  /** All-time subscription pills — constant across windows. */
  subscriptionLineup: ProfileSubscriptionLineup | null;
  brandDisplayName: string;
}

/**
 * Selects the lifetime, recent, or week hero figures from the shared profile
 * window and renders the presentational {@link ProfileHero}. The subscription
 * pills stay all-time regardless of the selected window.
 */
export function ProfileHeroWindowed({
  lifetime,
  recent,
  week,
  subscriptionLineup,
  brandDisplayName,
}: ProfileHeroWindowedProps): JSX.Element {
  const { window } = useProfileWindow();
  const bundleByWindow: Record<StatsWindow, ProfileHeroBundle> = {
    lifetime,
    recent,
    week,
  };
  const bundle = bundleByWindow[window];

  return (
    <ProfileHero
      tokens={bundle.tokens}
      orchestratedUsd={bundle.orchestratedUsd}
      savingsUsd={bundle.savingsUsd}
      impactScore={bundle.impactScore}
      subscriptionLineup={subscriptionLineup}
      brandDisplayName={brandDisplayName}
    />
  );
}
