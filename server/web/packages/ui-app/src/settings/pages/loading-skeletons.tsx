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

/**
 * The loading body of every hosted settings page, keyed by page-data kind:
 * composed from the skeletons the page's sections show while they load, so
 * the route skeleton and the sections draw the same thing and the page
 * replaces it in place. Each entry lives in a light `*-skeleton.tsx` module
 * that imports only shared display parts, never its page, so a loading frame
 * can import this without loading page chunks. The mapped type makes a new
 * page kind fail to compile until it is listed here.
 */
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
  // Desktop opens these in its own Settings sections (`navigationStore`'s
  // `openAccountOrganizationSettings`) and web renders pages on the server,
  // so no host shows their route skeleton.
  'account.labs': SettingsFormLoading,
  'account.appearance': SettingsFormLoading,
  'account.plugins': SettingsFormLoading,
  'account.mcp': SettingsFormLoading,
};

/**
 * `/account/cloud-chats` before its page data arrives: its two sections in
 * the page's own column (`CloudChatsPage`).
 */
// shortcut: Delegation's gate arrives with the page data, so its section is
// always drawn; if the server turns it off, the page shifts on load. The keys
// section's host gate is on wherever route skeletons show (desktop).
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

/** Setting rows in the settings box, each with a switch. */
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

/** A settings box of switch rows, for a page no host loads here. */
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

/** Said below a settings page's skeleton once its load runs long. */
export const SETTINGS_PAGE_SLOW_LOAD_NOTE = 'Still loading settings…';

/**
 * The loading body for a settings route: its page's skeleton, in a box
 * reserved from the first render and shown only once loading takes
 * noticeably long, with one quiet line below it if the load runs long.
 * `delayMs` overrides the delay, for example `0` when the previous page
 * already held the screen for it.
 */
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
