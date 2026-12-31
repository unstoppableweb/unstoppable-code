'use client';

import { useCallback, type JSX, type ReactNode } from 'react';
import Link from 'next/link';
import { ControlButton, Tooltip } from '@canopy/ui-shared/components';
import { useGuestGate } from '@/components/guest-gate';
import { currentGuestReturnPath } from '@/components/remote-control/sidebar/guest-sign-in';
import {
  buildDesktopShareDeepLink,
  type DesktopShareDeepLinkAudience,
  type DesktopShareDeepLinkEntity,
  type DesktopShareDeepLinkIntent,
  type DesktopShareDeepLink,
  type PipelineDistributionMode,
} from '@canopy/protocol';
import { shareInstallActionLabel } from '@canopy/ui-app/sharing/share-install-copy';
import { reportShareHandoffCtaClick } from '@/lib/share-analytics/handoff-beacon';
import { DESKTOP_APP_FALLBACK_WEB_PATH } from '@/lib/smart-links/registry';
import { resolveSmartLinkRoute } from '@/lib/smart-links/resolve';
import { SHARE_CTA_LINK_CLASS } from './share-cta-styles';
import {
  defaultDesktopLaunchNavigate,
  type DesktopLaunchNavigate,
} from './use-desktop-launch-probe';
import { useSmartLinkLaunch } from './use-smart-link-launch';

interface OpenInAppCtaProps {
  renderAction?: (onOpen: () => void) => ReactNode;
  entity: DesktopShareDeepLinkEntity;
  externalId: string;
  scheme: string;
  appName: string;
  apiNamespace: string;
  audience?: DesktopShareDeepLinkAudience;
  automationSource?: 'curated';
  label?: string;
  intent?: DesktopShareDeepLinkIntent;
  expectedPipelineContentHash?: string;
  expectedCollectionContentHash?: string;
  expectedDistributionMode?: PipelineDistributionMode;
  expectedPackageDigest?: string;
  packageVersion?: DesktopShareDeepLink['packageVersion'];
  expectedAutomationContentHash?: string;
  expectedWorkspaceTemplateContentHash?: string;
  autoFallbackToDownload?: boolean;
  onLaunchFailed?: () => void;
  variant?: 'primary' | 'secondary';
  navigate?: DesktopLaunchNavigate;
}

export function OpenInAppCta({
  renderAction,
  entity,
  externalId,
  scheme,
  appName,
  apiNamespace,
  audience = 'PUBLIC',
  automationSource,
  label: labelOverride,
  intent,
  expectedPipelineContentHash,
  expectedCollectionContentHash,
  expectedDistributionMode,
  expectedPackageDigest,
  packageVersion,
  expectedAutomationContentHash,
  expectedWorkspaceTemplateContentHash,
  autoFallbackToDownload = true,
  onLaunchFailed,
  variant = 'primary',
  navigate = defaultDesktopLaunchNavigate,
}: OpenInAppCtaProps): JSX.Element {
  const label =
    labelOverride ??
    (entity === 'shared-container'
      ? 'Install'
      : shareInstallActionLabel(entity, 'install'));
  const guestGate = useGuestGate();
  const launch = useSmartLinkLaunch({
    onFallback: (fallbackUrl): void => {
      onLaunchFailed?.();
      if (autoFallbackToDownload) navigate(fallbackUrl, 'fallback');
    },
    cancelOnInteraction: autoFallbackToDownload,
    navigate,
  });

  const handleOpen = useCallback((): void => {
    if (
      guestGate.interceptSignIn({
        title: 'Log in to continue',
        body: 'Log in to install this item.',
        callbackUrl: currentGuestReturnPath(),
      })
    )
      return;
    if (automationSource === undefined) {
      reportShareHandoffCtaClick(apiNamespace, entity, externalId, audience);
    }
    const desktopDeepLink = buildDesktopShareDeepLink({
      scheme,
      entity,
      externalId,
      ...(automationSource !== undefined ? { automationSource } : {}),
      intent,
      audience,
      ...(expectedPipelineContentHash !== undefined
        ? { expectedPipelineContentHash }
        : {}),
      ...(expectedCollectionContentHash !== undefined
        ? { expectedCollectionContentHash }
        : {}),
      ...(expectedDistributionMode !== undefined
        ? { expectedDistributionMode }
        : {}),
      ...(expectedPackageDigest !== undefined ? { expectedPackageDigest } : {}),
      ...(packageVersion !== undefined ? { packageVersion } : {}),
      ...(expectedAutomationContentHash !== undefined
        ? { expectedAutomationContentHash }
        : {}),
      ...(expectedWorkspaceTemplateContentHash !== undefined
        ? { expectedWorkspaceTemplateContentHash }
        : {}),
    });
    launch(
      resolveSmartLinkRoute('desktop', {
        webUrl: DESKTOP_APP_FALLBACK_WEB_PATH,
        desktopDeepLink,
      }),
    );
  }, [
    guestGate,
    launch,
    scheme,
    entity,
    externalId,
    intent,
    apiNamespace,
    audience,
    automationSource,
    expectedPipelineContentHash,
    expectedCollectionContentHash,
    expectedDistributionMode,
    expectedPackageDigest,
    packageVersion,
    expectedAutomationContentHash,
    expectedWorkspaceTemplateContentHash,
  ]);

  if (renderAction) return <>{renderAction(handleOpen)}</>;

  return (
    <div className="flex flex-wrap items-center gap-3">
      <Tooltip
        label={`${label} in ${appName}`}
        disabled={label.includes(appName)}
      >
        <ControlButton
          type="button"
          data-testid="open-in-app-cta"
          onClick={handleOpen}
          presentation={
            variant === 'secondary'
              ? 'share-lander-secondary'
              : 'share-lander-primary'
          }
        >
          {label}
        </ControlButton>
      </Tooltip>
      <Link
        data-testid="open-in-app-download-link"
        data-dd-action-name="Get the desktop app"
        href={DESKTOP_APP_FALLBACK_WEB_PATH}
        className={SHARE_CTA_LINK_CLASS}
      >
        Get the desktop app
      </Link>
    </div>
  );
}
