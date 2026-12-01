'use client';

import { useId, useRef, useState, type JSX } from 'react';
import Link from 'next/link';
import type { BrandWebMobileApps } from '@canopy/protocol/brand';
import { ControlButton } from '@canopy/ui-shared/components';
import { MenuItem, MenuItemIcon, Menu } from '@canopy/ui-shared/components';
import {
  ApplePlatformIcon,
  LinuxPlatformIcon,
  Smartphone,
  WindowsPlatformIcon,
} from '@canopy/ui-shared/icons/AppIcons';
import { MarketingChevron } from '@/components/marketing-chevron';
import {
  HeroDownloadButton,
  heroDownloadLinkProps,
  useHeroVisitorPlatform,
} from '@/components/hero-download-button';
import { DOWNLOAD_URL } from '@/components/unstoppable-landing-chrome';
import type { MarketingDownloadConfig } from '@/lib/marketing-download-config';
import { sourceRepositoryFor } from '@/lib/marketing-surface';
import { useBrandOptional } from '@/components/brand-provider';
import styles from './unstoppable-home-sections.module.css';
import { useMarketingDecorationVisibility } from './use-marketing-decoration-visibility';

const SIGN_UP_HREF = '/login?callbackURL=%2Fchat&mode=signup';
export const FREE_APP_OFFER = '100% free, no card required.';
export const FREE_OPEN_SOURCE_APP_OFFER = '100% free and open source';

/**
 * The offer under download CTAs: brands that publish their client source say
 * so. The marketing layout provides the brand on the server too, so server
 * and client render the same string; outside a provider it stays the base
 * offer on both sides.
 */
function useAppOffer(): string {
  return sourceRepositoryFor(useBrandOptional()) === null
    ? FREE_APP_OFFER
    : FREE_OPEN_SOURCE_APP_OFFER;
}

/** The small pixel mark reused inside marketing download CTAs. */
function OfferPixels(): JSX.Element {
  const ref = useMarketingDecorationVisibility<SVGSVGElement>();
  return (
    <svg
      ref={ref}
      aria-hidden="true"
      className={styles.offerPixels}
      viewBox="0 0 11 11"
    >
      {Array.from({ length: 16 }, (_, index) => (
        <rect
          data-pixel-group={(index + Math.floor(index / 4)) % 3}
          key={index}
          x={(index % 4) * 3}
          y={Math.floor(index / 4) * 3}
          width="2"
          height="2"
          fill="currentColor"
        />
      ))}
    </svg>
  );
}

/**
 * The approved app offer (CAN-3926), from `useAppOffer()` so it matches every
 * other download CTA. It describes the downloadable app, not AI usage: chats
 * on the web use AI Credits (CAN-7493), so it never sits beside the composer.
 */
function AppOfferText(): JSX.Element {
  const offer = useAppOffer();
  return (
    <span className={styles.composerDownloadOfferText}>
      <strong className={styles.offerFree}>{offer}</strong>
    </span>
  );
}

/**
 * Download handoff below every composer-first marketing hero. The offer sits
 * under the Download button, as in `MarketingDownloadMeta`, so it reads as a
 * claim about the app and not about the chat composer above it.
 */
export function MarketingComposerDownload({
  heroDownload,
  mobileApps,
}: {
  heroDownload?: MarketingDownloadConfig;
  mobileApps?: BrandWebMobileApps | null;
}): JSX.Element {
  return (
    <div
      className={styles.composerDownload}
      data-testid="marketing-composer-download"
    >
      <div className={styles.composerDownloadStack}>
        {heroDownload ? (
          <HeroDownloadButton
            initialHeroDestination={heroDownload.initialHeroDestination}
            brandDisplayName={heroDownload.brandDisplayName}
            className={styles.heroDownload}
            internalReleasesUrl={heroDownload.internalReleasesUrl}
            leadingContent={<OfferPixels />}
            mobileApps={mobileApps}
            mobileHref={DOWNLOAD_URL}
            platformDownloads={heroDownload.platformDownloads}
            showDownloadIcon={false}
            showOtherVersionsLink={false}
            stream={heroDownload.stream}
            windowsDownloadAvailable={heroDownload.windowsDownloadAvailable}
          />
        ) : (
          <div className={styles.heroActions}>
            <Link
              className={styles.downloadButton}
              href={DOWNLOAD_URL}
              data-testid="hero-download-cta"
              data-dd-action-name="Open download page"
            >
              <OfferPixels />
              Download
            </Link>
          </div>
        )}
        <div
          className={styles.composerDownloadMeta}
          data-testid="marketing-composer-download-meta"
        >
          <span className={styles.composerDownloadOffer}>
            <AppOfferText />
          </span>
          <span className={styles.platformAvailability}>
            Also for{' '}
            <DownloadOptionsMenu
              heroDownload={heroDownload}
              mobileApps={mobileApps}
              showDesktopAlternative
            />
          </span>
        </div>
      </div>
    </div>
  );
}

function DownloadOptionsMenu({
  heroDownload,
  mobileApps,
  showDesktopAlternative = false,
}: {
  heroDownload?: MarketingDownloadConfig;
  mobileApps?: BrandWebMobileApps | null;
  showDesktopAlternative?: boolean;
}): JSX.Element {
  const platform = useHeroVisitorPlatform();
  const [open, setOpen] = useState(false);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const menuId = useId();
  const showWindows =
    platform === 'mac' ||
    ((platform === 'unknown' || platform === 'linux') &&
      heroDownload?.stream !== 'internal');
  const alternativeLabel = showWindows ? 'Windows' : 'macOS';
  const alternativeKey = showWindows ? 'windowsX64' : 'macArm64';
  const canDirectDownload = heroDownload?.stream === 'stable';
  const showLinux =
    platform !== 'linux' &&
    canDirectDownload &&
    (heroDownload?.platformDownloads?.linuxX64 !== undefined ||
      heroDownload?.platformDownloads?.linuxArm64 !== undefined);
  const canDownloadAlternative =
    canDirectDownload &&
    (!showWindows || heroDownload?.windowsDownloadAvailable);

  // Server-resolved installer links; anything unavailable opens the full
  // download page instead.
  const linkFor = (
    key: 'macArm64' | 'macIntel' | 'windowsX64',
  ): { href: string; onClick?: () => void } =>
    canDirectDownload &&
    (key !== 'windowsX64' || heroDownload?.windowsDownloadAvailable)
      ? heroDownloadLinkProps(key, heroDownload?.platformDownloads)
      : { href: DOWNLOAD_URL };
  const download = (key: 'macArm64' | 'macIntel' | 'windowsX64'): void => {
    const link = linkFor(key);
    link.onClick?.();
    window.location.assign(link.href);
  };
  const alternativeLink = linkFor(alternativeKey);
  const openStore = (href: string | undefined): void => {
    if (href) window.open(href, '_blank', 'noopener,noreferrer');
    else window.location.assign(DOWNLOAD_URL);
  };

  return (
    <span className={styles.platformAlternatives}>
      {showDesktopAlternative &&
        (canDownloadAlternative ? (
          <a
            className={styles.platformLink}
            data-dd-action-name={`Download for ${alternativeLabel}`}
            href={alternativeLink.href}
            onClick={alternativeLink.onClick}
            rel="noopener"
          >
            {alternativeLabel}
          </a>
        ) : (
          <Link
            className={styles.platformLink}
            href={DOWNLOAD_URL}
            data-dd-action-name={`Download for ${alternativeLabel}`}
          >
            {alternativeLabel}
          </Link>
        ))}
      <ControlButton
        presentation="marketing-download-options"
        ref={triggerRef}
        type="button"
        aria-label="More download options"
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={open ? menuId : undefined}
        onClick={() => setOpen((value) => !value)}
        onKeyDown={(event) => {
          if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
            event.preventDefault();
            setOpen(true);
          }
        }}
      >
        <MarketingChevron expanded={open} size={14} />
      </ControlButton>
      <Menu
        id={menuId}
        open={open}
        onOpenChange={setOpen}
        anchorRef={triggerRef}
        placement="bottom-right"
        aria-label="More download options"
        className="w-52"
      >
        {!showDesktopAlternative && (
          <MenuItem
            data-dd-action-name={`Download for ${alternativeLabel}`}
            onClick={() => download(alternativeKey)}
          >
            <MenuItemIcon>
              {showWindows ? (
                <WindowsPlatformIcon size="md" />
              ) : (
                <ApplePlatformIcon size="md" />
              )}
            </MenuItemIcon>
            {alternativeLabel}
          </MenuItem>
        )}
        <MenuItem
          data-dd-action-name="Download for macOS (Intel)"
          onClick={() => download('macIntel')}
        >
          <MenuItemIcon>
            <ApplePlatformIcon size="md" />
          </MenuItemIcon>
          macOS (Intel)
        </MenuItem>
        {showLinux && (
          <MenuItem
            data-dd-action-name="Download for Linux"
            onClick={() => window.location.assign(DOWNLOAD_URL)}
          >
            <MenuItemIcon>
              <LinuxPlatformIcon size="md" />
            </MenuItemIcon>
            Linux
          </MenuItem>
        )}
        <MenuItem
          data-dd-action-name="Download for iOS"
          onClick={() => openStore(mobileApps?.appStoreUrl)}
        >
          <MenuItemIcon>
            <Smartphone size="xl" />
          </MenuItemIcon>
          iOS
        </MenuItem>
        <MenuItem
          data-dd-action-name="Download for Android"
          onClick={() => openStore(mobileApps?.playStoreUrl)}
        >
          <MenuItemIcon>
            <Smartphone size="xl" />
          </MenuItemIcon>
          Android
        </MenuItem>
      </Menu>
    </span>
  );
}

export function MarketingDownloadMeta({
  heroDownload,
  mobileApps,
  stacked = false,
}: {
  heroDownload?: MarketingDownloadConfig;
  mobileApps?: BrandWebMobileApps | null;
  /** Put "Also for" on its own line below the offer (heroes). */
  stacked?: boolean;
}): JSX.Element {
  const offer = useAppOffer();
  // One-row notes continue into "Also for", so the claim ends as a sentence
  // there. The stacked hero line stands alone as a display claim.
  const offerText = stacked || offer.endsWith('.') ? offer : `${offer}.`;
  return (
    <div
      className={`${styles.marketingHeroMeta}${stacked ? ` ${styles.marketingHeroMetaStacked}` : ''}`}
      data-testid="marketing-hero-meta"
    >
      <span className={styles.codexTrialMessage}>
        <strong>{offerText}</strong>
      </span>{' '}
      <span className={styles.platformAvailability}>
        Also for{' '}
        <DownloadOptionsMenu
          heroDownload={heroDownload}
          mobileApps={mobileApps}
          showDesktopAlternative
        />
      </span>
    </div>
  );
}

/** Feature download with the hero's alternate-platform note beneath it. */
export function MarketingFeatureDownload({
  heroDownload,
  mobileApps,
  mobileHref,
}: {
  heroDownload?: MarketingDownloadConfig;
  mobileApps?: BrandWebMobileApps | null;
  mobileHref?: string;
}): JSX.Element {
  return (
    <div
      className={styles.featureDownloadActions}
      data-testid="marketing-feature-download"
    >
      {heroDownload ? (
        <HeroDownloadButton
          initialHeroDestination={heroDownload.initialHeroDestination}
          brandDisplayName={heroDownload.brandDisplayName}
          className={styles.heroDownload}
          internalReleasesUrl={heroDownload.internalReleasesUrl}
          mobileApps={mobileApps}
          mobileHref={mobileHref}
          platformDownloads={heroDownload.platformDownloads}
          showDownloadIcon={false}
          showOtherVersionsLink={false}
          stream={heroDownload.stream}
          windowsDownloadAvailable={heroDownload.windowsDownloadAvailable}
        />
      ) : (
        <div className={styles.heroActions}>
          <Link
            className={styles.downloadButton}
            href={DOWNLOAD_URL}
            data-testid="hero-download-cta"
            data-dd-action-name="Open download page"
          >
            Download
          </Link>
        </div>
      )}
      <MarketingDownloadMeta
        heroDownload={heroDownload}
        mobileApps={mobileApps}
      />
    </div>
  );
}

/**
 * The homepage's download actions, shared by every marketing hero and the
 * closing section. Heroes show the download alone as the single call to
 * action, with the offer and "Also for" on separate lines beneath it. The
 * closing section pairs the download with Sign up and keeps a one-line note.
 */
export function MarketingHeroActions({
  heroDownload,
  mobileApps,
  demoUrl,
  placement = 'hero',
}: {
  heroDownload?: MarketingDownloadConfig;
  mobileApps?: BrandWebMobileApps | null;
  /** Agency pages add their existing sales handoff beside the download. */
  demoUrl?: string | null;
  placement?: 'hero' | 'closing';
}): JSX.Element {
  const isHero = placement === 'hero';
  const secondaryAction = demoUrl ? (
    <a
      className={styles.demoButton}
      href={demoUrl}
      rel="noopener noreferrer"
      target="_blank"
    >
      Book a demo
    </a>
  ) : !isHero ? (
    <Link className={styles.demoButton} href={SIGN_UP_HREF}>
      Sign up
    </Link>
  ) : null;

  return (
    <div
      className={`${styles.marketingHeroActions}${isHero ? ` ${styles.marketingHeroActionsHero}` : ''}`}
      data-testid="marketing-hero-actions"
    >
      <div className={styles.heroAnnotatedActions}>
        {heroDownload ? (
          <HeroDownloadButton
            initialHeroDestination={heroDownload.initialHeroDestination}
            brandDisplayName={heroDownload.brandDisplayName}
            className={styles.heroDownload}
            internalReleasesUrl={heroDownload.internalReleasesUrl}
            leadingContent={<OfferPixels />}
            mobileApps={mobileApps}
            platformDownloads={heroDownload.platformDownloads}
            secondaryAction={secondaryAction}
            showDownloadIcon={false}
            showOtherVersionsLink={false}
            stream={heroDownload.stream}
            windowsDownloadAvailable={heroDownload.windowsDownloadAvailable}
          />
        ) : (
          <div className={styles.heroActions}>
            <Link
              className={styles.downloadButton}
              data-dd-action-name="Open download page"
              data-testid="hero-download-cta"
              href={DOWNLOAD_URL}
            >
              <OfferPixels />
              Download
            </Link>
            {secondaryAction}
          </div>
        )}
      </div>
      <MarketingDownloadMeta
        heroDownload={heroDownload}
        mobileApps={mobileApps}
        stacked={isHero}
      />
    </div>
  );
}
