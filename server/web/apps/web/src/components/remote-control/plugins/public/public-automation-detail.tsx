import type { JSX } from 'react';
import { Stack } from '@canopy/ui-shared/primitives/Stack';
import Link from 'next/link';
import type { WebBrandRuntime } from '@canopy/protocol/brand';
import type { SharedAutomationDocument } from '@canopy/protocol/automations';
import { AutomationDefinitionSummary } from '@canopy/ui-shared/components/AutomationDefinitionSummary';
import { DescriptionMarkdown } from '@canopy/ui-shared/components/DescriptionMarkdown';
import { shareLanderDescription } from '@/components/share/share-lander-description';
import { CapabilityPackageSummarySection } from '@/components/share/capability-package-summary';
import { OpenInAppCta } from '@/components/share/open-in-app-cta';
import {
  shareInstallEntityNoun,
  shareInstallTypeLabel,
} from '@canopy/ui-app/sharing/share-install-copy';
import { PROFILE_PUBLIC_PATH } from '@/lib/account-api-contracts';
import type { getPublicAutomationShare } from '@/lib/automations/automation-service';

type PublicAutomationShare = NonNullable<
  Awaited<ReturnType<typeof getPublicAutomationShare>>
>;

export interface PublicAutomationDetailBodyProps {
  shareId: string;
  automation: SharedAutomationDocument;
  contentHash: string;
  distributionMode: PublicAutomationShare['distributionMode'] | undefined;
  capabilityPackage: PublicAutomationShare['package'] | undefined;
  authorUsername: string | null;
  scopedOwnerName?: string | null;
  audience: 'PUBLIC' | 'TEAM' | 'ORGANIZATION';
  showDesktopCta: boolean;
  titleAs?: 'h1' | 'h2';
  brand: Pick<WebBrandRuntime, 'internalName' | 'displayName' | 'web'>;
}

export function PublicAutomationDetailBody({
  shareId,
  automation,
  contentHash,
  distributionMode,
  capabilityPackage,
  authorUsername,
  scopedOwnerName,
  audience,
  showDesktopCta,
  titleAs: Title = 'h1',
  brand,
}: PublicAutomationDetailBodyProps): JSX.Element {
  const definitionOnly = distributionMode === 'definition_only';
  return (
    <article className="flex flex-col gap-8">
      <div className="flex flex-col gap-6">
        <div className="flex flex-col gap-3">
          <Stack gap="inline">
            <p className="text-xs font-medium fg-secondary">
              {shareInstallTypeLabel('automation')}
            </p>
            <Title
              id="plugin-detail-title"
              className="text-3xl font-semibold sm:text-4xl"
            >
              {automation.name}
            </Title>
          </Stack>
          <DescriptionMarkdown size="base" dataTestId="share-description">
            {shareLanderDescription(automation.description, 'automation')}
          </DescriptionMarkdown>
          {authorUsername && (
            <p className="text-s fg-secondary">
              Shared by{' '}
              <Link
                href={PROFILE_PUBLIC_PATH(authorUsername)}
                className="fg-accent hover:underline"
              >
                @{authorUsername}
              </Link>
            </p>
          )}
          {scopedOwnerName !== undefined && (
            <p className="text-s fg-secondary" role="note">
              {`Only members of ${scopedOwnerName ?? 'this project'} can view this ${shareInstallEntityNoun('automation')}.`}
            </p>
          )}
        </div>
        <div
          className="flex flex-col gap-6 empty:hidden"
          data-testid="automation-share-install-area"
        >
          {definitionOnly && (
            <CapabilityPackageSummarySection
              entity="automation"
              distributionMode="definition_only"
            />
          )}
          {showDesktopCta && (
            <div>
              <OpenInAppCta
                entity="automation"
                externalId={shareId}
                scheme={brand.internalName}
                appName={brand.displayName}
                apiNamespace={brand.web.apiNamespace}
                audience={audience}
                intent="install"
                label="Install"
                expectedAutomationContentHash={contentHash}
              />
            </div>
          )}
        </div>
      </div>
      <div>
        <AutomationDefinitionSummary
          automation={automation}
          distributionMode={distributionMode}
        />
        {distributionMode === 'package' && (
          <CapabilityPackageSummarySection
            entity="automation"
            distributionMode="package"
            summary={capabilityPackage}
          />
        )}
      </div>
    </article>
  );
}
