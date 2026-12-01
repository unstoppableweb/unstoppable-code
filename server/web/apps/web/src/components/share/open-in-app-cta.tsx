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

/**
 * Adaptive install CTA for the public /share/* pages (CAN-2361 v2, State A:
 * guest or signed-in without this entity saved — the primary reads
 * "Install" and deep-links with the default `install` intent; State B's
 * "Try now" + kebab land in PR3b).
 *
 * Routes through the generic smart-link layer (GRO-224): the desktop deep link
 * (`<scheme>://share/...`) is the app destination and `/download` the website
 * fallback. It attempts the deep link and, when
 * the launch heuristic says the app never opened (the timer expires while the
 * page is still visible and untouched), auto-navigates to /download via
 * `location.assign` — a history-pushing navigation, so the share page stays
 * one Back tap away, and never a silent binary download. The navigation is
 * cancelled the moment the page hides (the OS handed the link to the app) or
 * the user interacts with the page again. A static "Get the desktop app"
 * link stays alongside as belt-and-braces. Session-free by design — works
 * logged out.
 *
 * The server component gates rendering on desktop user agents (the mobile
 * app has no share handler; /download carries the store badges), so this
 * island only ever mounts on desktop browsers.
 */

interface OpenInAppCtaProps {
  /** A detail header can reuse this exact install/analytics flow in its primary. */
  renderAction?: (onOpen: () => void) => ReactNode;
  entity: DesktopShareDeepLinkEntity;
  externalId: string;
  /** Brand deep-link scheme (`brand.internalName`), resolved per request host. */
  scheme: string;
  /** Brand app display name for the button tooltip. */
  appName: string;
  /** Brand API namespace for the funnel beacon route (`brand.web.apiNamespace`). */
  apiNamespace: string;
  /** Resolved share audience for handoff attribution. */
  audience?: DesktopShareDeepLinkAudience;
  /** Selects the curated Automation catalog namespace for non-UUID keys. */
  automationSource?: 'curated';
  /** Primary label; State B passes "Try now". */
  label?: string;
  /** Deep-link intent; omitted for the default install intent. */
  intent?: DesktopShareDeepLinkIntent;
  /**
   * Install pin for pipeline shares: the exact content hash, distribution
   * mode, and package digest rendered in the dependency review above this
   * CTA. The desktop app aborts with `pipeline_share_changed` rather than
   * installing something the visitor did not review.
   */
  expectedPipelineContentHash?: string;
  expectedCollectionContentHash?: string;
  expectedDistributionMode?: PipelineDistributionMode;
  expectedPackageDigest?: string;
  packageVersion?: DesktopShareDeepLink['packageVersion'];
  /**
   * Install pin for automation shares: the exact document content hash
   * rendered on this page. `buildDesktopShareDeepLink` throws unless the
   * entity is `automation` and the value is a 64-character hex digest, so a
   * mismatched pin fails here rather than installing an unreviewed document.
   */
  expectedAutomationContentHash?: string;
  /** Exact workspace-template snapshot hash rendered by the share lander. */
  expectedWorkspaceTemplateContentHash?: string;
  /**
   * Whether an apparently-failed launch auto-navigates to /download. The
   * workspace-template lander sets this false: its primary CTA already works
   * in the browser for a visitor with neither the app nor an account, so
   * yanking them to /download would replace a working destination with a
   * download page. The beacon and the interaction-cancelled timer are
   * unchanged either way.
   */
  autoFallbackToDownload?: boolean;
  /**
   * Runs when the launch probe concludes the app never opened, alongside (or,
   * with `autoFallbackToDownload={false}`, instead of) the /download
   * navigation. The shared-container link lander uses it to swap in an inline
   * "Get the app first" panel rather than leaving the page. When the page
   * stays put, re-engaging with it no longer cancels the callback: showing
   * guidance is not hostile the way a navigation away is.
   */
  onLaunchFailed?: () => void;
  /** `secondary` renders the muted, outlined pairing of a primary web CTA. */
  variant?: 'primary' | 'secondary';
  /**
   * Navigation seam for tests (jsdom cannot stub `window.location`).
   * `deep-link` defaults to a location.href assignment (hands the URL to the
   * OS protocol handler); `fallback` defaults to `location.assign` so the
   * share page stays reachable via Back.
   */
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
    // Yanking a reading visitor to /download is hostile, so any re-engagement
    // with the page calls the navigation off. Without that navigation there is
    // nothing hostile to call off.
    cancelOnInteraction: autoFallbackToDownload,
    navigate,
  });

  const handleOpen = useCallback((): void => {
    if (
      guestGate.interceptSignIn({
        title: 'Sign in to continue',
        body: 'Sign in to install this item.',
        callbackUrl: currentGuestReturnPath(),
      })
    )
      return;
    // Curated catalog keys are not public-share UUIDs, so they do not enter
    // the share handoff funnel.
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
    // The server renders this island for desktop user agents only (phones
    // have no share handler), so the platform is `desktop` by construction.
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
      {/* Names the app a bare label ("Install") opens; a label that already
          names it needs no tooltip. */}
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
