import type { JSX } from 'react';
import { Sparkles } from 'lucide-react';
import {
  formatCardValue,
  formatImpact,
  formatTokens,
} from '@/components/team/statistics/format';
import { CANOPY_PLAN_TIER_LABELS } from '@/lib/account-api-contracts';
import type { ProfileSubscriptionLineup } from '@canopy/protocol/profile';
import { Badge } from '@canopy/ui-shared/primitives/Badge';

interface ProfileHeroProps {
  tokens: number;
  orchestratedUsd: number | null;
  savingsUsd: number | null;
  impactScore: number;
  subscriptionLineup: ProfileSubscriptionLineup | null;
  brandDisplayName: string;
}

export function ProfileHero({
  tokens,
  orchestratedUsd,
  savingsUsd,
  impactScore,
  subscriptionLineup,
  brandDisplayName,
}: ProfileHeroProps): JSX.Element {
  const pills: string[] = [];
  if (subscriptionLineup) {
    pills.push(
      `${brandDisplayName} ${
        CANOPY_PLAN_TIER_LABELS[subscriptionLineup.canopyTier]
      }`,
    );
    for (const provider of subscriptionLineup.providers) {
      pills.push(`${provider.count}× ${provider.planLabel}`);
    }
  }

  return (
    <section
      className="flex shrink-0 flex-col items-center gap-5 lg:items-end lg:text-right"
      data-testid="public-profile-hero"
    >
      <Badge tone="special" data-testid="public-profile-impact">
        <Sparkles size={14} aria-hidden="true" />
        Impact score {formatImpact(impactScore)}
      </Badge>

      <div className="flex flex-col items-center gap-2 lg:items-end">
        <p
          className="text-5xl font-bold sm:text-6xl"
          data-testid="public-profile-tokens"
        >
          {formatTokens(tokens)}
        </p>
        <p className="text-s font-medium fg-secondary">Tokens processed</p>
        {orchestratedUsd !== null && (
          <p
            className="text-s fg-secondary"
            data-testid="public-profile-orchestrated"
          >
            {formatCardValue(orchestratedUsd, 'currency')} of AI work
            orchestrated
            {savingsUsd !== null && savingsUsd > 0 && (
              <span className="fg-success">
                {' · '}
                {formatCardValue(savingsUsd, 'currency')} saved
              </span>
            )}
          </p>
        )}
      </div>

      {pills.length > 0 && (
        <ul
          className="flex flex-wrap items-center justify-center gap-2 lg:justify-end"
          data-testid="public-profile-lineup"
        >
          {pills.map((pill) => (
            <li key={pill} className="inline-flex">
              <Badge>{pill}</Badge>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
