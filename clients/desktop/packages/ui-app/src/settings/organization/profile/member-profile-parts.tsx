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
