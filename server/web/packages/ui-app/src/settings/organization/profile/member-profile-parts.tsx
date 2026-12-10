'use client';

import type { JSX, ReactNode } from 'react';
import {
  BarChart3,
  Bot,
  FileText,
  Newspaper,
  Workflow,
} from '@canopy/ui-shared/icons/AppIcons';
import { Heading, TabBar } from '@canopy/ui-shared/components';
import { SettingsLink, useSettingsPrivacy } from '../../host';
import { UsageRangeSelect } from './UsageRangeSelect';

/*
 * Display parts of the member profile, without data reads, kept apart from
 * `MemberProfilePage` so the route's loading body draws the same parts
 * without loading the page.
 */

// The `sessions` tab keeps the historical key `runs` so existing `?tab=runs`
// deep links (this tab predates the rename) keep resolving; only its label and
// contents changed — it now stacks the member's shared sessions above the
// most-expensive-sessions cost breakdown.
export type ProfileTab =
  | 'overview'
  | 'digests'
  | 'runs'
  | 'plans'
  | 'pipelines';

const PROFILE_TABS: ReadonlyArray<{
  key: ProfileTab;
  label: string;
  icon: typeof BarChart3;
}> = [
  { key: 'overview', label: 'Overview', icon: BarChart3 },
  { key: 'digests', label: 'Digests', icon: Newspaper },
  { key: 'runs', label: 'Sessions', icon: Bot },
  { key: 'plans', label: 'Plans', icon: FileText },
  { key: 'pipelines', label: 'Workflows', icon: Workflow },
];

export function isProfileTab(value: string | null): value is ProfileTab {
  return (
    value === 'overview' ||
    value === 'digests' ||
    value === 'runs' ||
    value === 'plans' ||
    value === 'pipelines'
  );
}

/** The profile's views, with Digests only where the profile offers it. */
export function ProfileTabBar({
  showDigestsTab,
  value,
  onChange,
}: {
  readonly showDigestsTab: boolean;
  readonly value: ProfileTab;
  readonly onChange: (tab: ProfileTab) => void;
}): JSX.Element {
  return (
    // Digests makes this five icon-and-label tabs, past what a 390px
    // viewport fits, so the strip scrolls sideways.
    <TabBar
      items={PROFILE_TABS.filter(
        (tab) => tab.key !== 'digests' || showDigestsTab,
      ).map((tab) => {
        const Icon = tab.icon;
        return {
          id: tab.key,
          label: tab.label,
          icon: <Icon size="sm" />,
          dataTestId: `profile-tab-${tab.key}`,
        };
      })}
      value={value}
      onChange={(next): void => onChange(next)}
      label="Member profile views"
      scrollable
      dataTestId="profile-tabs"
    />
  );
}

/** The link back to the members list, leading the page in place of a header. */
export function ProfileBackLink({
  orgId,
  orgName,
}: {
  readonly orgId: string;
  readonly orgName: string;
}): JSX.Element {
  return (
    <SettingsLink
      href={`/organization/${orgId}/members`}
      data-testid="member-profile-back"
      className="text-s font-medium fg-secondary transition-colors hover:fg-primary"
    >
      ← Back to {orgName}
    </SettingsLink>
  );
}

/** The Overview's usage heading, with the range it covers. */
export function ProfileUsageHeading({
  memberName,
  rangeMs,
  onRangeChange,
}: {
  readonly memberName: string;
  readonly rangeMs: number;
  readonly onRangeChange: (ms: number) => void;
}): JSX.Element {
  const { blockClassName } = useSettingsPrivacy();
  return (
    <div className="flex items-end justify-between gap-3">
      <Heading level={2} variant="title">
        <span className={blockClassName === '' ? undefined : blockClassName}>
          Usage for {memberName}
        </span>
      </Heading>
      <UsageRangeSelect
        rangeMs={rangeMs}
        onChange={onRangeChange}
        testId="profile-overview-range"
      />
    </div>
  );
}

/**
 * The Sessions tab: the shared sessions under their heading, then the most
 * expensive sessions. The page passes its sections, the loading body their
 * skeletons.
 */
export function ProfileSessionsTab({
  sharedSessions,
  expensiveSessions,
  testId,
}: {
  readonly sharedSessions: ReactNode;
  readonly expensiveSessions: ReactNode;
  readonly testId?: string;
}): JSX.Element {
  return (
    <div className="flex flex-col gap-8" data-testid={testId}>
      <section className="flex flex-col gap-3">
        <Heading level={2} variant="title">
          Shared sessions
        </Heading>
        {sharedSessions}
      </section>
      {expensiveSessions}
    </div>
  );
}

/** The Plans tab: shared plans, then implemented plans, each headed. */
export function ProfilePlansTab({
  sharedPlans,
  implementedPlans,
  testId,
}: {
  readonly sharedPlans: ReactNode;
  readonly implementedPlans: ReactNode;
  readonly testId?: string;
}): JSX.Element {
  return (
    <div className="flex flex-col gap-8" data-testid={testId}>
      <section className="flex flex-col gap-3">
        <Heading level={2} variant="title">
          Shared plans
        </Heading>
        {sharedPlans}
      </section>
      <section className="flex flex-col gap-3">
        <Heading level={2} variant="title">
          Implemented plans
        </Heading>
        {implementedPlans}
      </section>
    </div>
  );
}
