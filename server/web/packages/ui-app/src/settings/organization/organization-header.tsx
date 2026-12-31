'use client';

import type { JSX, ReactNode } from 'react';
import { PageHeader } from '@canopy/ui-shared/primitives/PageHeader';
import type {
  OrganizationSettingsRoute,
  SettingsRoute,
} from '@canopy/protocol/settings';
import { OrganizationInviteButton } from '../../sharing/OrganizationInviteButton';
import { SettingsPageColumn } from '../layout/SettingsPageColumn';
import { SettingsPageNotice } from '../layout/settings-page-notice';
import { settingsPageSkeleton } from '../pages/loading-skeletons';
import {
  organizationReadingPageDescription,
  organizationSettingsSubtabItem,
  teamNavItem,
  type OrganizationSettingsSubtabItem,
  type TeamNavItem,
  type TeamTab,
} from '../navigation/organization-nav-items';
import { useOrganizationSettingsViewer } from './settings/organization-settings-viewer';
import { useOrganizationHeaderModel } from './organization-header-model';
import { Heading } from '@canopy/ui-shared/components';

export function organizationTabForRoute(route: SettingsRoute): TeamTab | null {
  if (route.scope !== 'organization') return null;
  switch (route.page) {
    case 'members':
      return route.userId === undefined ? 'members' : null;
    case 'digests':
      return route.digestId === undefined ? 'digests' : null;
    case 'settings':
      return route.invoiceId === undefined ? 'settings' : null;
    case 'transcripts':
      return route.sessionId === undefined ? 'transcripts' : null;
    case 'feed':
    case 'statistics':
    case 'groups':
    case 'projects':
    case 'memory':
      return route.page;
  }
}

export function organizationTabColumnWidth(tab: TeamTab): 'settings' | 'wide' {
  return tab === 'feed' ||
    tab === 'statistics' ||
    tab === 'memory' ||
    tab === 'transcripts'
    ? 'wide'
    : 'settings';
}

export function PersonalOverviewHeader({
  onInvite,
}: {
  readonly onInvite: () => void;
}): JSX.Element {
  return (
    <header data-testid="team-personal-header">
      <Heading level={1} variant="page" truncate>
        Personal
      </Heading>
      <p className="pt-1.5 text-s fg-secondary">
        Your activity and usage across your personal work.
      </p>
      <div className="pt-3">
        <OrganizationInviteButton
          testId="team-personal-invite"
          onClick={onInvite}
        />
      </div>
    </header>
  );
}

function OrganizationHeaderPreview({
  organizationId,
}: {
  readonly organizationId: string;
}): JSX.Element | null {
  const model = useOrganizationHeaderModel(organizationId);
  return model?.isPersonal === true ? (
    <PersonalOverviewHeader onInvite={noop} />
  ) : null;
}

const noop = (): void => undefined;

function usePlaceholderPageItem(
  route: OrganizationSettingsRoute,
  tab: TeamTab,
): TeamNavItem | OrganizationSettingsSubtabItem {
  const { subtab } = useOrganizationSettingsViewer(
    route.organizationId,
    route.page === 'settings' ? (route.subtab ?? null) : null,
  );
  return route.page === 'settings'
    ? organizationSettingsSubtabItem(subtab)
    : teamNavItem(tab);
}

export interface OrganizationSettingsPlaceholderProps {
  readonly route: OrganizationSettingsRoute;
  readonly body?: ReactNode;
  readonly skeletonDelayMs?: number;
}

export function OrganizationSettingsPlaceholder({
  route,
  body,
  skeletonDelayMs,
}: OrganizationSettingsPlaceholderProps): JSX.Element {
  const tab = organizationTabForRoute(route) ?? route.page;
  const item = usePlaceholderPageItem(route, tab);
  const header = useOrganizationHeaderModel(route.organizationId);
  const personal = header?.isPersonal === true;
  const readingDescription =
    header === null || personal
      ? null
      : organizationReadingPageDescription(tab, header.name);
  return (
    <div className="contents" data-testid="organization-settings-loading">
      <SettingsPageColumn
        className="relative"
        width={organizationTabColumnWidth(tab)}
      >
        <div className="contents" inert>
          <OrganizationHeaderPreview organizationId={route.organizationId} />
        </div>
        <PageHeader
          inset="none"
          headingLevel={personal ? 'h2' : 'h1'}
          reserveActions
          title={item.label}
          description={readingDescription ?? undefined}
        />
        <SettingsPageNotice />
        {body ?? settingsPageSkeleton(route, skeletonDelayMs)}
      </SettingsPageColumn>
    </div>
  );
}
