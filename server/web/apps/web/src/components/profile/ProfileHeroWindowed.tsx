'use client';

import type { JSX } from 'react';
import type { ProfileSubscriptionLineup } from '@canopy/protocol/profile';
import { ProfileHero } from './ProfileHero';
import { useProfileWindow, type StatsWindow } from './ProfileWindowContext';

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
  subscriptionLineup: ProfileSubscriptionLineup | null;
  brandDisplayName: string;
}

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
