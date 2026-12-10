'use client';

import type { JSX, ReactNode } from 'react';
import { EmptyState } from '@canopy/ui-shared/components';
import { PageHeader } from '@canopy/ui-shared/primitives/PageHeader';
import type { OrganizationTeamPageData } from '@canopy/protocol/settings';
import { canEditOrgEnforcedSettings } from '@canopy/protocol/settings/organization-permissions';
import { useSettingsRouter } from '../host';
import { SettingsPageColumn } from '../layout/SettingsPageColumn';
import { teamNavItem } from '../navigation/organization-nav-items';
import { TeamPage } from '../organization/team-page';
import { teamPagePropsFromData } from '../organization/team-page-props';
import {
  MemoryViewFrame,
  memoryViewHref,
  type MemoryView,
} from './memory-views';

export type { MemoryView };

/**
 * Where the empty Facts view sends a viewer to choose who contributes to
 * memory: the organization's Policies settings, for a viewer whose role can
 * edit them on a healthy organization (the gate the Policies subtab uses).
 * `null` when the viewer cannot, or when the host sent no organization data.
 */
export function memoryPoliciesHref(
  orgId: string,
  team: OrganizationTeamPageData | undefined,
): string | null {
  if (team === undefined || team.lapsed !== null) return null;
  if (!canEditOrgEnforcedSettings(team.detail.viewerRole)) return null;
  return `/organization/${orgId}/settings?tab=policies`;
}

/** Organization memory is off for this organization. */
export function MemoryNotEnabledState(): JSX.Element {
  return (
    <EmptyState
      testId="memory-not-enabled"
      title="Memory not enabled"
      subtitle="Organization memory is not enabled for this organization."
    />
  );
}

export interface OrganizationMemoryLayoutProps {
  readonly orgId: string;
  /**
   * The organization header data. Older servers omit it; the page then keeps
   * the shared column and page header without the organization block.
   */
  readonly team: OrganizationTeamPageData | undefined;
  /** The view the page belongs to; a fact drill-down belongs to Facts. */
  readonly view: MemoryView;
  /** Memory is off for this organization: show that instead of the view. */
  readonly enabled: boolean;
  readonly children?: ReactNode;
}

/**
 * Every Memory page: the organization page shell (switcher, organization
 * block and page header) like the other organization tabs, then the
 * Facts / Graph / Operations views directly under the header and the view's
 * content. Without organization data it renders the same column and header.
 */
export function OrganizationMemoryLayout({
  orgId,
  team,
  view,
  enabled,
  children,
}: OrganizationMemoryLayoutProps): JSX.Element {
  const router = useSettingsRouter();
  const content = enabled ? (
    <MemoryViewFrame
      view={view}
      onViewChange={(next): void => router.push(memoryViewHref(orgId, next))}
    >
      {children}
    </MemoryViewFrame>
  ) : (
    <MemoryNotEnabledState />
  );

  if (team !== undefined) {
    return (
      <TeamPage
        key={team.detail.id}
        {...teamPagePropsFromData(team)}
        activeTab="memory"
        memoryContent={content}
      />
    );
  }

  const item = teamNavItem('memory');
  return (
    <SettingsPageColumn as="main" width="wide">
      <PageHeader
        inset="none"
        headingLevel="h1"
        reserveActions
        title={item.label}
        description={item.description}
      />
      {content}
    </SettingsPageColumn>
  );
}
