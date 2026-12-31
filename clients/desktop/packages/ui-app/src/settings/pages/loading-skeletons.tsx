'use client';

import type { JSX } from 'react';
import {
  DelayedLoadingPlaceholder,
  SettingsRowsGroup,
  SettingsRowsRow,
  Skeleton,
  ToggleSwitch,
} from '@canopy/ui-shared/components';
import { AccountPageSkeleton } from '../account/account-page-skeleton';
import { NotificationsPageSkeleton } from '../account/notifications-page-skeleton';
import { PublicProfilePageSkeleton } from '../account/public-profile-page-skeleton';
import { accountAiGatewayLoadingBody } from '../ai-gateway/account-ai-gateway-skeleton';
import { accountBillingLoadingBody } from '../billing/account-billing-skeleton';
import { invoiceDetailLoadingBody } from '../billing/invoice-detail-skeleton';
import {
  DelegationPageSkeleton,
  DelegationSettingsSkeleton,
} from '../delegation/delegation-page-skeleton';
import {
  accountDigestLoadingBody,
  accountDigestsLoadingBody,
  organizationDigestLoadingBody,
  organizationDigestsLoadingBody,
  organizationMemberDigestLoadingBody,
} from '../digests/digests-skeleton';
import { GitHubAccountsSectionSkeleton } from '../github/github-account-skeleton';
import { accountIntegrationsLoadingBody } from '../github/integrations-skeleton';
import { accountModelProvidersLoadingBody } from '../model-providers/model-providers-skeleton';
import {
  organizationMemoryFactLoadingBody,
  organizationMemoryFactsLoadingBody,
  organizationMemoryGraphLoadingBody,
  organizationMemoryOpsLoadingBody,
} from '../memory/memory-skeleton';
import { OrganizationListLoadingBody } from '../organization/organization-list-skeleton';
import { OrganizationMemberLoadingBody } from '../organization/profile/member-profile-skeleton';
import { OrganizationStatisticsLoadingBody } from '../organization/statistics/statistics-skeleton';
import { OrganizationFeedLoadingBody } from '../organization/team-feed-skeleton';
import { OrganizationMembersLoadingBody } from '../organization/team-members-skeleton';
import { organizationSettingsLoadingBody } from '../organization/settings/organization-settings-skeleton';
import { organizationProjectsLoadingBody } from '../organization/team-projects-skeleton';
import { OrganizationGroupsLoadingBody } from '../organization/team-subteams-skeleton';
import {
  organizationTranscriptSessionLoadingBody,
  organizationTranscriptsLoadingBody,
} from '../organization/transcripts/transcripts-skeleton';
import {
  settingsPageDataKindForRoute,
  type SettingsPageDataKind,
  type SettingsRoute,
} from '@canopy/protocol/settings';

const HOSTED_SETTINGS_PAGE_LOADING_BODIES: {
  readonly [K in SettingsPageDataKind]: (route: SettingsRoute) => JSX.Element;
} = {
  'account.account': () => <AccountPageSkeleton />,
  'account.security': () => <AccountPageSkeleton />,
  'account.profile': () => <PublicProfilePageSkeleton />,
  'account.notifications': () => <NotificationsPageSkeleton />,
  'account.delegation': () => <DelegationPageSkeleton />,
  'account.integrations': accountIntegrationsLoadingBody,
  'account.git': () => <GitHubAccountsSectionSkeleton />,
  'account.model-providers': accountModelProvidersLoadingBody,
  'account.cloud-chats': accountCloudChatsLoadingBody,
  'account.ai-gateway': accountAiGatewayLoadingBody,
  'account.billing': accountBillingLoadingBody,
  'account.invoice': invoiceDetailLoadingBody,
  'organization.invoice': invoiceDetailLoadingBody,
  'account.digests': accountDigestsLoadingBody,
  'account.digest': accountDigestLoadingBody,
  'organization.digests': organizationDigestsLoadingBody,
  'organization.digest': organizationDigestLoadingBody,
  'organization.memberDigest': organizationMemberDigestLoadingBody,
  'organization.list': OrganizationListLoadingBody,
  'organization.feed': OrganizationFeedLoadingBody,
  'organization.feedItem': OrganizationFeedLoadingBody,
  'organization.statistics': OrganizationStatisticsLoadingBody,
  'organization.members': OrganizationMembersLoadingBody,
  'organization.member': OrganizationMemberLoadingBody,
  'organization.groups': OrganizationGroupsLoadingBody,
  'organization.projects': organizationProjectsLoadingBody,
  'organization.settings': organizationSettingsLoadingBody,
  'organization.memory.facts': organizationMemoryFactsLoadingBody,
  'organization.memory.graph': organizationMemoryGraphLoadingBody,
  'organization.memory.ops': organizationMemoryOpsLoadingBody,
  'organization.memory.fact': organizationMemoryFactLoadingBody,
  'organization.transcripts': organizationTranscriptsLoadingBody,
  'organization.transcripts.session': organizationTranscriptSessionLoadingBody,
  'account.labs': SettingsFormLoading,
  'account.appearance': SettingsFormLoading,
  'account.plugins': SettingsFormLoading,
  'account.mcp': SettingsFormLoading,
};

function accountCloudChatsLoadingBody(): JSX.Element {
  return (
    <div className="flex flex-col gap-6">
      {accountModelProvidersLoadingBody()}
      <DelegationSettingsSkeleton />
    </div>
  );
}

const noop = (): void => undefined;

const SAMPLE_FORM_ROWS = [
  { label: 'Email updates', description: 'Send a summary once a week' },
  { label: 'Sound', description: 'Play a sound when a task ends' },
  { label: 'Show previews', description: 'Show message text in alerts' },
] as const;

function SettingsFormSample(): JSX.Element {
  return (
    <SettingsRowsGroup>
      {SAMPLE_FORM_ROWS.map((row) => (
        <SettingsRowsRow
          key={row.label}
          label={row.label}
          description={row.description}
          control={
            <ToggleSwitch checked={false} label={row.label} onChange={noop} />
          }
        />
      ))}
    </SettingsRowsGroup>
  );
}

function SettingsFormLoading(): JSX.Element {
  return (
    <Skeleton
      loading
      label="Loading settings"
      testId="settings-skeleton-form"
      className="w-full"
    >
      <SettingsFormSample />
    </Skeleton>
  );
}

export const SETTINGS_PAGE_SLOW_LOAD_NOTE = 'Still loading settings…';

export function settingsPageSkeleton(
  route: SettingsRoute,
  delayMs?: number,
): JSX.Element {
  return (
    <DelayedLoadingPlaceholder
      delayMs={delayMs}
      slowNote={SETTINGS_PAGE_SLOW_LOAD_NOTE}
    >
      {HOSTED_SETTINGS_PAGE_LOADING_BODIES[settingsPageDataKindForRoute(route)](
        route,
      )}
    </DelayedLoadingPlaceholder>
  );
}
