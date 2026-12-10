'use client';

import type { JSX, ReactNode } from 'react';
import { Button, DisplayAvatar, Skeleton } from '@canopy/ui-shared/components';
import {
  SETTINGS_CARD_CLASS,
  SETTINGS_CARD_GROUP_CLASS,
  SettingsCard,
} from '@canopy/ui-shared/components/settings/SettingsCard';
import { useOptionalSettingsStore } from '@canopy/app-state/settings';
import type {
  OrganizationDetail,
  OrganizationRole,
  OrganizationSettingsRoute,
  OrganizationSettingsSubtab,
  SettingsOrganizationBootstrap,
  SettingsRoute,
} from '@canopy/protocol/settings';
import { digestPreferencesDescription } from '@canopy/protocol/digests';
import {
  canEditMemorySettings,
  canEditOrg,
  canEditOrgEnforcedSettings,
  canEditUsageStatsConfig,
  canManageExternalShares,
} from '@canopy/protocol/settings/organization-permissions';
import { useSettingsBrand } from '../../host/settings-host';
import { useSharedArtifactsHost } from '../../../shared-artifacts/shared-artifacts-host';
import { DigestPreferencesCardSkeleton } from '../../digests/digest-preferences-skeleton';
import { AiCreditPoolCardSkeleton } from '../../billing/billing-card-body-skeleton';
import {
  AiGatewayRequirementCardSkeleton,
  OrganizationAiGatewayLoading,
} from '../../ai-gateway/ai-gateway-skeleton';
import {
  DataSharingCardSkeleton,
  StatisticsVisibilityCardSkeleton,
} from '../team-usage-settings-skeleton';
import { ModelPolicyCardSkeleton } from '../team-model-policy-skeleton';
import { ModelGatewayCardSkeleton } from '../team-model-gateway-skeleton';
import { MemberUsageDataCardSkeleton } from '../member-usage-data-skeleton';
import { MemoryParticipationCardSkeleton } from '../team-memory-settings-skeleton';
import {
  BRANDING_CARD_TITLE,
  BrandingLogoRow,
  BrandingNameRow,
} from '../team-branding-rows';
import { DeleteOrganizationRow } from '../team-danger-zone-row';
import { GitHubAppRow, GitHubCardHeader } from '../team-github-connection-row';
import {
  ORGANIZATION_DIGESTS_LINK_LABEL,
  ORGANIZATION_DIGESTS_TITLE,
} from '../team-digest-copy';
import { ConnectorsSkeleton } from './connectors-skeleton';
import {
  useBootstrapOrganization,
  useOrganizationSettingsViewer,
} from './organization-settings-viewer';
import { ProjectDefaultsSkeleton } from './project-defaults-skeleton';
import { PlanPricingCardSkeleton } from './team-subscription-pricing-skeleton';

/**
 * The organization Settings page while its page data loads: the resolved
 * page's cards, each drawn by the loading state the card shows itself, so
 * the loaded page replaces this in place. Light on purpose: it imports
 * loading states and display parts, never a section that fetches.
 *
 * What it can't know before the page loads it takes from the settings
 * store's caches: the organization's bootstrap (role, page flags), else the
 * account bootstrap's membership (role), and the detail an earlier tab
 * loaded. Without a flag it draws the usual organization.
 */

const noop = (): void => undefined;

function SampleSkeleton({
  label,
  children,
}: {
  readonly label: string;
  readonly children: ReactNode;
}): JSX.Element {
  return (
    <Skeleton
      loading
      label={label}
      testId="settings-skeleton-form"
      className="w-full"
    >
      {children}
    </Skeleton>
  );
}

/** General's Organization card: the logo row and the name field. */
function BrandingCardSkeleton({ name }: { name: string }): JSX.Element {
  return (
    <SettingsCard title={BRANDING_CARD_TITLE}>
      <SampleSkeleton label="Loading organization settings">
        <BrandingLogoRow
          logo={<DisplayAvatar name={name} size="lg" subject="group" />}
          hasLogo={false}
          busy={false}
          onEdit={noop}
          onRemove={noop}
        />
        <BrandingNameRow
          value={name}
          disabled={false}
          onChange={noop}
          onCommit={noop}
        />
      </SampleSkeleton>
    </SettingsCard>
  );
}

/** General's last box, an owner's delete row. */
function DangerZoneSkeleton(): JSX.Element {
  return (
    <section className={SETTINGS_CARD_GROUP_CLASS}>
      <SampleSkeleton label="Loading organization settings">
        <DeleteOrganizationRow onDelete={noop} />
      </SampleSkeleton>
    </section>
  );
}

/** Integrations' GitHub card: the App's connection row. */
function GitHubCardSkeleton({
  brandName,
  connected,
}: {
  brandName: string;
  connected: boolean;
}): JSX.Element {
  return (
    <section className={SETTINGS_CARD_CLASS}>
      <GitHubCardHeader />
      <div className={SETTINGS_CARD_GROUP_CLASS}>
        <SampleSkeleton label="Loading GitHub connection">
          <GitHubAppRow
            brandName={brandName}
            status={connected ? 'Connected' : 'Not connected'}
            action={
              <Button size="compact" variant="secondary">
                {connected ? 'Disconnect' : 'Connect GitHub'}
              </Button>
            }
          />
        </SampleSkeleton>
      </div>
    </section>
  );
}

interface PageFacts {
  readonly organizationId: string;
  readonly name: string;
  readonly role: OrganizationRole;
  readonly isPersonal: boolean;
  readonly brandName: string;
  readonly organization: SettingsOrganizationBootstrap | null;
  readonly detail: OrganizationDetail | undefined;
  readonly publicArtifactsHost: boolean;
}

/**
 * One page's cards, in `TeamSettingsSection`'s order and behind the same
 * role and flag gates its cards check.
 */
function pageCards(
  subtab: OrganizationSettingsSubtab,
  facts: PageFacts,
): JSX.Element {
  const { organization, detail, role } = facts;
  switch (subtab) {
    case 'general':
      return (
        <>
          {canEditOrg(role) && <BrandingCardSkeleton name={facts.name} />}
          {canEditOrg(role) && organization?.digestsEnabled === true && (
            <DigestPreferencesCardSkeleton
              title={ORGANIZATION_DIGESTS_TITLE}
              description={digestPreferencesDescription({
                kind: 'organization',
              })}
              testIdPrefix="team"
              footer={
                <span className="text-s font-medium fg-accent">
                  {ORGANIZATION_DIGESTS_LINK_LABEL}
                </span>
              }
            />
          )}
          {role === 'OWNER' && <DangerZoneSkeleton />}
        </>
      );
    case 'billing':
      return (
        <div className="flex flex-col gap-6">
          {/* Both hosts that bill show the automatic top-up panel. */}
          <AiCreditPoolCardSkeleton autoTopUp />
        </div>
      );
    case 'policies': {
      const enforced = canEditOrgEnforcedSettings(role);
      return (
        <>
          {enforced && (
            <>
              <DataSharingCardSkeleton
                orgId={facts.organizationId}
                brandName={facts.brandName}
                enforcing={detail?.enforceMemberDataSharing === true}
                showExternalShares={canManageExternalShares(role)}
                showPublicArtifacts={
                  facts.publicArtifactsHost && !facts.isPersonal
                }
              />
              <ModelPolicyCardSkeleton />
              {organization?.aiGatewayEnabled === true ? (
                <AiGatewayRequirementCardSkeleton
                  organizationId={facts.organizationId}
                />
              ) : (
                <ModelGatewayCardSkeleton />
              )}
              <MemberUsageDataCardSkeleton brandName={facts.brandName} />
            </>
          )}
          {enforced &&
            organization?.memoryEnabled === true &&
            canEditMemorySettings(role) && (
              <MemoryParticipationCardSkeleton
                orgName={facts.name}
                count={detail?.members.length}
              />
            )}
        </>
      );
    }
    case 'project-defaults':
      return (
        <ProjectDefaultsSkeleton
          agentsAndPipelinesEnabled={organization?.projectsEnabled === true}
          canEdit={canEditOrg(role)}
        />
      );
    case 'usage':
      return (
        <>
          {canEditUsageStatsConfig(role) && (
            <StatisticsVisibilityCardSkeleton />
          )}
          {(organization?.canViewUsageStats ??
            detail?.canViewUsageStats ??
            true) && <PlanPricingCardSkeleton />}
        </>
      );
    case 'ai-gateway':
      return <OrganizationAiGatewayLoading />;
    case 'connectors':
    case 'integrations':
      return (
        <>
          <ConnectorsSkeleton />
          {canEditOrg(role) && (
            <GitHubCardSkeleton
              brandName={facts.brandName}
              connected={
                organization?.githubConnected ??
                detail?.githubConnection.connected ??
                false
              }
            />
          )}
        </>
      );
  }
}

/**
 * The organization Settings page body while its page data loads, under the
 * organization tab placeholder's header. A bare or hidden `?tab=` opens the
 * viewer's first Settings page, resolved as the placeholder's title is.
 */
export function OrganizationSettingsPageSkeleton({
  route,
}: {
  readonly route: OrganizationSettingsRoute;
}): JSX.Element {
  const organization = useBootstrapOrganization(route.organizationId);
  const detail = useOptionalSettingsStore(
    (state) => state.organizationDetails[route.organizationId],
  );
  const brandName = useSettingsBrand().displayName;
  const artifactsHost = useSharedArtifactsHost();
  const { subtab, role, isPersonal } = useOrganizationSettingsViewer(
    route.organizationId,
    route.page === 'settings' ? (route.subtab ?? null) : null,
  );
  return (
    <div className="flex flex-col gap-10">
      {pageCards(subtab, {
        organizationId: route.organizationId,
        name: organization?.name ?? detail?.name ?? '',
        role,
        isPersonal,
        brandName,
        organization,
        detail,
        publicArtifactsHost: artifactsHost?.capabilities.view === true,
      })}
    </div>
  );
}

/** The loading body for the `organization.settings` page-data kind. */
export function organizationSettingsLoadingBody(
  route: SettingsRoute,
): JSX.Element {
  return route.scope === 'organization' ? (
    <OrganizationSettingsPageSkeleton route={route} />
  ) : (
    <></>
  );
}
