import { Stack } from '@canopy/ui-shared/primitives/Stack';
import type { JSX } from 'react';
import {
  SettingsRowsGroup,
  SettingsRowsRow,
  SettingsRowsSection,
  SettingsRowsValue,
} from '@canopy/ui-shared/components/settings/SettingsRows';
import type { MarketplaceDetailPageHeader } from '@canopy/ui-app/capability';
import Link from 'next/link';
import type {
  PublicAgentShareSnapshot,
  ShareablePluginRef,
} from '@canopy/protocol';
import { describeAgentBaseModel } from '@canopy/protocol/agents';
import type { WebBrandRuntime } from '@canopy/protocol/brand';
import { AgentDefinitionSummary } from '@canopy/ui-shared/components/AgentDefinitionSummary';
import { CapabilityPackageSummarySection } from '@/components/share/capability-package-summary';
import { OpenInAppCta } from '@/components/share/open-in-app-cta';
import { PROFILE_PUBLIC_PATH } from '@/lib/account-api-contracts';
import { RemoteControlDesktopAppLink } from '../remote-control-desktop-app-link';
import { PublicDetailPrimaryAction } from './public-detail-primary-action';
import { PUBLIC_SHARE_KIND_LABELS } from '../public-share-entries';

export interface PublicAgentDetailBodyProps {
  share: PublicAgentShareSnapshot;
  /** False on mobile browsers, which have no share handler. */
  showDesktopCta: boolean;
  brand: Pick<WebBrandRuntime, 'internalName' | 'displayName' | 'web'>;
}

function pluginName(ref: ShareablePluginRef): string {
  return ref.type === 'skill' ? ref.skill_name : ref.plugin_name;
}

/**
 * A public agent's header (CAN-4266): its model and who shared it, for the
 * Marketplace frame's item header.
 */
export function publicAgentDetailHeader(
  share: PublicAgentShareSnapshot,
): MarketplaceDetailPageHeader {
  return {
    description: `Model preset using ${describeAgentBaseModel(share.agent.baseModel)}`,
    meta: [
      share.authorUsername ? (
        <span key="author">
          Shared by{' '}
          <Link
            href={PROFILE_PUBLIC_PATH(share.authorUsername)}
            className="fg-accent hover:underline"
          >
            @{share.authorUsername}
          </Link>
        </span>
      ) : null,
    ],
  };
}

/**
 * A public agent's detail: its definition, package contents and the install
 * handoff, which is the frame header's primary action.
 */
export function PublicAgentDetailBody({
  share,
  showDesktopCta,
  brand,
}: PublicAgentDetailBodyProps): JSX.Element {
  return (
    <div className="grid grid-flow-row gap-8 lg:grid-cols-[minmax(0,1fr)_18rem]">
      <PublicDetailPrimaryAction>
        {showDesktopCta ? (
          <OpenInAppCta
            entity="agent"
            externalId={share.externalId}
            scheme={brand.internalName}
            appName={brand.displayName}
            apiNamespace={brand.web.apiNamespace}
            intent="install"
            label="Install"
          />
        ) : (
          <RemoteControlDesktopAppLink />
        )}
      </PublicDetailPrimaryAction>
      <aside
        data-testid="share-detail-aside"
        className="self-start lg:sticky lg:top-[calc(var(--public-header-offset,0px)+1.5rem)] lg:order-2 lg:col-start-2"
      >
        <SettingsRowsSection title="Details">
          <SettingsRowsGroup>
            <SettingsRowsRow
              fact
              label="Type"
              control={
                <SettingsRowsValue>
                  {PUBLIC_SHARE_KIND_LABELS.agent.singular}
                </SettingsRowsValue>
              }
            />
            <SettingsRowsRow
              fact
              label="Distribution"
              control={
                <SettingsRowsValue>
                  {share.distributionMode === 'package'
                    ? 'Package'
                    : 'Definition only'}
                </SettingsRowsValue>
              }
            />
          </SettingsRowsGroup>
        </SettingsRowsSection>
      </aside>
      <Stack
        gap="section"
        className="min-w-0 lg:order-1 lg:col-start-1 lg:row-start-1"
      >
        {share.distributionMode === 'package' && share.package && (
          <CapabilityPackageSummarySection
            entity="agent"
            distributionMode="package"
            summary={share.package}
          />
        )}
        <AgentDefinitionSummary
          baseModel={share.agent.baseModel}
          instructions={share.agent.instructions}
          plugins={share.agent.plugins.map((ref) => ({
            key: JSON.stringify(ref),
            label: pluginName(ref),
          }))}
        />
      </Stack>
    </div>
  );
}
