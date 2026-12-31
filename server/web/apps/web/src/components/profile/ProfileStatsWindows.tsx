'use client';

import type { JSX } from 'react';
import { SegmentedControl } from '@canopy/ui-shared/components';
import { HeadlineCards } from '@/components/team/statistics/HeadlineCards';
import type { TelemetryHeadlineCard } from '@canopy/protocol/profile';
import { useProfileWindow, type StatsWindow } from './ProfileWindowContext';

const WINDOWS: ReadonlyArray<{ key: StatsWindow; label: string }> = [
  { key: 'lifetime', label: 'All time' },
  { key: 'recent', label: 'Last 30 days' },
  { key: 'week', label: 'Last 7 days' },
];

const PROFILE_CARD_DESCRIPTIONS: Record<string, string> = {
  totalCostUsd:
    'Standard list-price cost of all your AI interactions in this period.',
  billedCostUsd:
    'Estimated cost of the provider subscriptions you used, amortized across this period.',
  savingsUsd:
    'Your observed usage minus subscription cost — the estimated savings from using subscriptions instead of paying list price.',
  totalTokens: 'Total input and output tokens across all your agent turns.',
  turns:
    'Agent turns you completed — each turn is one prompt and the agent’s response.',
  prsMerged: 'Pull requests you merged in this period.',
  plans: 'Plans you created in this period.',
  plansImplemented: 'Plans you created that were implemented in this period.',
  worktrees: 'Worktrees you created in this period.',
};

interface ProfileStatsWindowsProps {
  lifetimeCards: TelemetryHeadlineCard[];
  recentCards: TelemetryHeadlineCard[];
  weekCards: TelemetryHeadlineCard[];
}

export function ProfileStatsWindows({
  lifetimeCards,
  recentCards,
  weekCards,
}: ProfileStatsWindowsProps): JSX.Element {
  const { window, setWindow } = useProfileWindow();
  const cardsByWindow: Record<StatsWindow, TelemetryHeadlineCard[]> = {
    lifetime: lifetimeCards,
    recent: recentCards,
    week: weekCards,
  };

  return (
    <section className="flex flex-col gap-5">
      <div className="flex justify-center">
        <SegmentedControl
          value={window}
          options={WINDOWS.map((option) => ({
            value: option.key,
            label: option.label,
            dataTestId: `profile-stats-window-${option.key}`,
          }))}
          onChange={setWindow}
          label="Stats time window"
          width="content"
        />
      </div>
      <HeadlineCards
        cards={cardsByWindow[window]}
        descriptions={PROFILE_CARD_DESCRIPTIONS}
        trendColorScheme="flex"
      />
    </section>
  );
}
