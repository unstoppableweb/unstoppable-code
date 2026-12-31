import type { JSX } from 'react';
import type {
  PublicProfileResponse,
  PublicProfileReusableSharedItem,
  TelemetryHeadlineCard,
} from '@canopy/protocol/profile';
import { PublicProfileHeader } from './PublicProfileHeader';
import {
  ProfileHeroWindowed,
  type ProfileHeroBundle,
} from './ProfileHeroWindowed';
import { ActivityHeatmap } from './ActivityHeatmap';
import { PublicArtifactCards } from './PublicArtifactCards';
import { withPlainTextArtifactDescriptions } from './artifact-card-descriptions';
import { PublicSharedItems } from './PublicSharedItems';
import { ProfileStatsWindows } from './ProfileStatsWindows';
import { ProfileShareActions } from './ProfileShareActions';
import { ProfileWindowProvider } from './ProfileWindowContext';

function cardValue(cards: TelemetryHeadlineCard[], key: string): number | null {
  const card = cards.find((c) => c.key === key);
  return card ? card.value : null;
}

interface PublicProfileBodyProps {
  profile: PublicProfileResponse;
  sharedItems?: readonly PublicProfileReusableSharedItem[];
  profileUrl: string;
  badgeMarkdown: string;
  brandDisplayName: string;
}

export function PublicProfileBody({
  profile,
  sharedItems = profile.sharedItems,
  profileUrl,
  badgeMarkdown,
  brandDisplayName,
}: PublicProfileBodyProps): JSX.Element {
  const lifetimeHero: ProfileHeroBundle = {
    tokens: cardValue(profile.lifetimeCards, 'totalTokens') ?? 0,
    orchestratedUsd: cardValue(profile.lifetimeCards, 'totalCostUsd'),
    savingsUsd: cardValue(profile.lifetimeCards, 'savingsUsd'),
    impactScore: profile.impactScore,
  };
  const recentHero: ProfileHeroBundle = {
    tokens: cardValue(profile.recentCards, 'totalTokens') ?? 0,
    orchestratedUsd: cardValue(profile.recentCards, 'totalCostUsd'),
    savingsUsd: cardValue(profile.recentCards, 'savingsUsd'),
    impactScore: profile.recentImpactScore,
  };
  const weekHero: ProfileHeroBundle = {
    tokens: cardValue(profile.weekCards, 'totalTokens') ?? 0,
    orchestratedUsd: cardValue(profile.weekCards, 'totalCostUsd'),
    savingsUsd: cardValue(profile.weekCards, 'savingsUsd'),
    impactScore: profile.weekImpactScore,
  };

  return (
    <div className="relative z-10 mx-auto w-full max-w-6xl px-4 py-16 sm:px-6 lg:px-8">
      <ProfileWindowProvider>
        <div className="flex flex-col items-center gap-8 lg:flex-row lg:items-start lg:justify-between lg:gap-12">
          <PublicProfileHeader identity={profile.identity} />
          <div className="flex shrink-0 flex-col items-center gap-5 lg:items-end">
            <ProfileHeroWindowed
              lifetime={lifetimeHero}
              recent={recentHero}
              week={weekHero}
              subscriptionLineup={profile.subscriptionLineup}
              brandDisplayName={brandDisplayName}
            />
            <ProfileShareActions
              profileUrl={profileUrl}
              badgeMarkdown={badgeMarkdown}
            />
          </div>
        </div>

        <div className="pt-14 flex flex-col gap-10">
          <ProfileStatsWindows
            lifetimeCards={profile.lifetimeCards}
            recentCards={profile.recentCards}
            weekCards={profile.weekCards}
          />
          {profile.heatmap && <ActivityHeatmap days={profile.heatmap} />}
          <PublicArtifactCards
            artifacts={withPlainTextArtifactDescriptions(profile.artifacts)}
            username={profile.identity.username}
          />
          <PublicSharedItems items={sharedItems} />
        </div>
      </ProfileWindowProvider>
    </div>
  );
}
