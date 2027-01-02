'use client';

import type { JSX } from 'react';
import type { OrganizationSettingsSubtab } from '@canopy/protocol/settings';
import type { OrganizationDetail } from '@canopy/protocol/settings/organization';
import { canEditOrgEnforcedSettings } from '@canopy/protocol/settings/organization-permissions';
import { TeamBrandingSettingsSection } from '../team-branding-settings-section';
import { TeamDigestSettingsSection } from '../team-digest-settings-section';
import { TeamGitHubConnectionSection } from '../team-github-connection-section';
import {
  TeamDataSharingSection,
  TeamStatisticsVisibilitySection,
} from '../team-usage-settings-section';
import { TeamModelPolicySection } from '../team-model-policy-section';
import { TeamBotModesSection } from '../team-bot-modes-section';
import { MemberUsageDataCard } from '../MemberUsageDataCard';
import { TeamModelGatewaySection } from '../team-model-gateway-section';
import { OrganizationAiGatewaySection } from '../../ai-gateway/OrganizationAiGatewaySection';
import { TeamAiGatewayRequirementSection } from '../../ai-gateway/TeamAiGatewayRequirementSection';
import { TeamMemorySettingsSection } from '../team-memory-settings-section';
import { TeamSubscriptionPricingSection } from './team-subscription-pricing-section';
import { useOrganizationSettingsSubtabSlots } from './organization-settings-subtab-slots';
import { canManageOrganizationExternalAgents } from './external-agents-policy';
import { TeamBillingSection } from '../../billing/team-billing-section';
import { ProjectDefaultsSection } from './project-defaults-section';
import { ConnectorsSection } from './connectors-section';
import { TeamDangerZone } from '../team-danger-zone';

interface TeamSettingsSectionProps {
  subtab: OrganizationSettingsSubtab;
  detail: OrganizationDetail;
  onDetailChange: (detail: OrganizationDetail) => void;
  onBillingChanged?: () => void;
  memoryEnabled: boolean;
  onDeleted: () => void;
  externalAgentsEnabled?: boolean;
  aiGatewayEnabled?: boolean;
  projectsEnabled?: boolean;
}

export function TeamSettingsSection({
  subtab,
  detail,
  onDetailChange,
  onBillingChanged,
  memoryEnabled,
  onDeleted,
  externalAgentsEnabled = false,
  aiGatewayEnabled = false,
  projectsEnabled = false,
}: TeamSettingsSectionProps): JSX.Element {
  const { renderExternalAgentsPolicy } = useOrganizationSettingsSubtabSlots();

  const showExternalAgents =
    renderExternalAgentsPolicy !== undefined &&
    canManageOrganizationExternalAgents(detail, externalAgentsEnabled);
  const showEnforcedPolicies = canEditOrgEnforcedSettings(detail.viewerRole);

  const renderTab = (tab: OrganizationSettingsSubtab): JSX.Element => {
    switch (tab) {
      case 'general':
        return (
          <>
            <TeamBrandingSettingsSection
              detail={detail}
              onDetailChange={onDetailChange}
            />

            <TeamDigestSettingsSection
              orgId={detail.id}
              viewerRole={detail.viewerRole}
            />

            <TeamDangerZone detail={detail} onDeleted={onDeleted} />
          </>
        );
      case 'billing':
        return (
          <TeamBillingSection
            detail={detail}
            onBillingChanged={onBillingChanged}
          />
        );
      case 'policies':
        return (
          <>
            {showEnforcedPolicies && (
              <>
                <TeamDataSharingSection
                  detail={detail}
                  onDetailChange={onDetailChange}
                />

                <TeamModelPolicySection detail={detail} />

                {aiGatewayEnabled ? (
                  <TeamAiGatewayRequirementSection detail={detail} />
                ) : (
                  <TeamModelGatewaySection detail={detail} />
                )}

                <TeamBotModesSection detail={detail} />
              </>
            )}

            <MemberUsageDataCard detail={detail} />

            {showExternalAgents && renderExternalAgentsPolicy?.(detail)}

            {showEnforcedPolicies && (
              <TeamMemorySettingsSection
                orgId={detail.id}
                orgName={detail.name}
                viewerRole={detail.viewerRole}
                memoryEnabled={memoryEnabled}
                memberCount={detail.members.length}
              />
            )}
          </>
        );
      case 'project-defaults':
        return (
          <ProjectDefaultsSection
            detail={detail}
            agentsAndPipelinesEnabled={projectsEnabled}
          />
        );
      case 'usage':
        return (
          <>
            <TeamStatisticsVisibilitySection
              detail={detail}
              onDetailChange={onDetailChange}
            />

            <TeamSubscriptionPricingSection detail={detail} />
          </>
        );
      case 'ai-gateway':
        return <OrganizationAiGatewaySection detail={detail} />;
      case 'connectors':
      case 'integrations':
        return (
          <>
            <ConnectorsSection detail={detail} />
            <TeamGitHubConnectionSection
              detail={detail}
              onDetailChange={onDetailChange}
            />
          </>
        );
    }
  };

  return (
    <div className="flex flex-col gap-10" data-testid="team-settings-section">
      {renderTab(subtab)}
    </div>
  );
}
