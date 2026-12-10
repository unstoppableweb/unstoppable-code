'use client';

import type { JSX } from 'react';
import {
  Heading,
  SettingsRowsGroup,
  SettingsRowsRow,
  Skeleton,
  ToggleSwitch,
} from '@canopy/ui-shared/components';
import {
  SETTINGS_CARD_CLASS,
  SETTINGS_CARD_GROUP_CLASS,
  SETTINGS_CARD_SUBTITLE_CLASS,
} from '@canopy/ui-shared/components/settings/SettingsCard';
import type { MemberUsageDataPolicyField } from './team-api';

/**
 * The Member usage data card's rows and loading state, light so the
 * organization Settings route skeleton can draw it before the page's
 * sections load.
 */

export interface MemberUsageDataRow {
  readonly field: MemberUsageDataPolicyField;
  /** Row label, naming the flow the switch keeps on. */
  readonly label: string;
  readonly description: string;
  /** What members stop sending, for the confirm dialog ("… will stop sending …"). */
  readonly stops: string;
}

// Each switch reads ON while members may send the flow, matching the member's
// own Usage data switches; turning one off prohibits it.
export const MEMBER_USAGE_DATA_ROWS: readonly MemberUsageDataRow[] = [
  {
    field: 'prohibitMemberProductAnalytics',
    label: 'Usage analytics',
    description: 'Which features members use and how the app performs.',
    stops: 'usage analytics',
  },
  {
    field: 'prohibitMemberSessionReplay',
    label: 'Session recordings',
    description: 'Replays of how members move through the app.',
    stops: 'session recordings',
  },
  {
    field: 'prohibitMemberErrorReports',
    label: 'Error reports',
    description: 'Details of crashes and errors so they can be fixed.',
    stops: 'error reports',
  },
  {
    field: 'prohibitMemberActiveUseSignal',
    label: 'Active use count',
    description: 'A count of the messages members send, never their content.',
    stops: 'their active use count',
  },
  {
    field: 'prohibitMemberFeatureFlagIdentity',
    label: 'Personalized feature rollouts',
    description:
      'Member account details used to decide which new features they get. When off, only the app version and organization are used.',
    stops: 'account details for feature rollouts',
  },
];

export const MEMBER_USAGE_DATA_TITLE = 'Member usage data';

export function memberUsageDataSubtitle(brandName: string): string {
  return `Turn off what members' ${brandName} desktop app sends while they work in this organization. Anything left on follows each member's own choice. The mobile app is not affected, and desktop versions released before this setting ignore it until members update.`;
}

const noop = (): void => undefined;

/** Every row with its switch, measured into bars while the policy loads. */
export function MemberUsageDataSkeleton(): JSX.Element {
  return (
    <Skeleton
      loading
      label="Loading member usage data"
      testId="settings-skeleton-form"
      className="w-full"
    >
      <SettingsRowsGroup surface="plain">
        {MEMBER_USAGE_DATA_ROWS.map((row) => (
          <SettingsRowsRow
            key={row.field}
            label={row.label}
            description={row.description}
            control={<ToggleSwitch label={row.label} checked onChange={noop} />}
          />
        ))}
      </SettingsRowsGroup>
    </Skeleton>
  );
}

/** The whole card before the page loads. */
export function MemberUsageDataCardSkeleton({
  brandName,
}: {
  readonly brandName: string;
}): JSX.Element {
  return (
    <section className={SETTINGS_CARD_CLASS}>
      <div className="flex min-w-0 flex-col gap-1">
        <Heading level={2} variant="section">
          {MEMBER_USAGE_DATA_TITLE}
        </Heading>
        <p className={SETTINGS_CARD_SUBTITLE_CLASS}>
          {memberUsageDataSubtitle(brandName)}
        </p>
      </div>
      <div className={SETTINGS_CARD_GROUP_CLASS}>
        <div className="flex flex-col gap-3">
          <div>
            <MemberUsageDataSkeleton />
          </div>
        </div>
      </div>
    </section>
  );
}
