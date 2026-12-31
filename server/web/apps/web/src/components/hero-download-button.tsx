'use client';

import {
  createContext,
  useContext,
  useSyncExternalStore,
  type ComponentProps,
  type JSX,
  type ReactNode,
} from 'react';
import Link from 'next/link';
import {
  buttonClassName,
  type ButtonSize,
  type ButtonVariant,
} from '@canopy/ui-shared/components';
import { Download } from 'lucide-react';
import type { BrandWebMobileApps } from '@canopy/protocol/brand';
import {
  ApplePlatformIcon,
  WindowsPlatformIcon,
} from '@canopy/ui-shared/icons';
import {
  desktopKeyFor,
  type DownloadPlatformKey,
} from '@/lib/download-platforms';
import { downloadIntentHref } from '@/lib/downloads/download-contract';
import { reportInPlaceDownloadConversion } from '@/lib/download-conversion';
import type { MarketingDownloadDestination } from '@/lib/marketing-download-destination';
import { mobileStoreUrlFor } from '@/lib/mobile/store-links';
import {
  detectBrowserVisitorPlatform,
  isMobileVisitorPlatform,
  type MobileVisitorPlatform,
  type VisitorPlatform,
} from '@/lib/visitor-platform';

const DOWNLOAD_PAGE_HREF = '/download';

export type HeroDownloadLabelStyle = 'platform' | 'plain';

export type HeroReleaseStream = 'stable' | 'internal';

export type HeroPlatformDownloads = Partial<
  Record<DownloadPlatformKey, { url: string }>
>;

const HERO_PLATFORM_LABELS: Record<DownloadPlatformKey, string> = {
  macArm64: 'macOS',
  macIntel: 'macOS',
  windowsX64: 'Windows',
  linuxX64: 'Linux',
  linuxArm64: 'Linux',
};

const DEFAULT_PLATFORM_KEY: DownloadPlatformKey = 'macArm64';

const MOBILE_PLATFORM_LABELS: Record<MobileVisitorPlatform, string> = {
  ios: 'iOS',
  android: 'Android',
};

export function resolveHeroDownloadTarget(
  requestedPlatformKey: DownloadPlatformKey,
  platformDownloads: HeroPlatformDownloads | undefined,
): { key: DownloadPlatformKey; url: string } | null {
  if (!platformDownloads) return null;
  const keys: readonly DownloadPlatformKey[] =
    requestedPlatformKey === 'macArm64'
      ? ['macArm64', 'macIntel']
      : [requestedPlatformKey];
  for (const key of keys) {
    const url = platformDownloads[key]?.url;
    if (url !== undefined) return { key, url };
  }
  return null;
}

export function heroDownloadLinkProps(
  requestedPlatformKey: DownloadPlatformKey,
  platformDownloads: HeroPlatformDownloads | undefined,
  initialHeroDestination?: MarketingDownloadDestination,
): { href: string; onClick?: () => void } {
  const target = resolveHeroDownloadTarget(
    requestedPlatformKey,
    platformDownloads,
  );
  if (target === null) return { href: DOWNLOAD_PAGE_HREF };
  return {
    href:
      (initialHeroDestination?.platform === target.key
        ? initialHeroDestination.trackHref
        : undefined) ?? downloadIntentHref(target.key, 'hero'),
    onClick: reportInPlaceDownloadConversion,
  };
}

function subscribeNever(): () => void {
  return () => {};
}
export type KnownOrUnknownPlatform = VisitorPlatform | 'unknown';

function detectClientVisitorPlatform(): KnownOrUnknownPlatform {
  const platform = detectBrowserVisitorPlatform();
  return platform === 'mac' && !/macintosh|mac os x/i.test(navigator.userAgent)
    ? 'unknown'
    : platform;
}

export function useHeroVisitorPlatform(
  initialPlatform: KnownOrUnknownPlatform = 'unknown',
): KnownOrUnknownPlatform {
  return useSyncExternalStore(
    subscribeNever,
    detectClientVisitorPlatform,
    () => initialPlatform,
  );
}

function hydratedSnapshot(): boolean {
  return true;
}

function notHydratedSnapshot(): boolean {
  return false;
}

function useHydrated(): boolean {
  return useSyncExternalStore(
    subscribeNever,
    hydratedSnapshot,
    notHydratedSnapshot,
  );
}

function HeroCtaCluster({
  primary,
  secondaryAction,
  supporting,
  className = '',
}: {
  primary: ReactNode;
  secondaryAction?: ReactNode;
  supporting?: ReactNode;
  className?: string;
}): JSX.Element {
  return (
    <div
      className={`flex w-full max-w-sm flex-col items-start gap-2 sm:max-w-none ${className}`}
    >
      <div className="flex w-full flex-col gap-3 sm:w-auto sm:flex-row sm:items-center">
        {primary}
        {secondaryAction}
      </div>
      {supporting}
    </div>
  );
}

const HERO_PRIMARY_BUTTON_CLASS = buttonClassName({
  variant: 'primary',
  size: 'lg',
  className: 'w-full sm:w-auto',
});

const HeroPrimaryButtonClass = createContext(HERO_PRIMARY_BUTTON_CLASS);

function MobileHeroStoreCta({
  platform,
  storeUrl,
  labelStyle,
  showDownloadIcon,
  leadingContent,
  showOtherVersionsLink,
  secondaryAction,
  className = '',
}: {
  platform: MobileVisitorPlatform;
  storeUrl: string;
  labelStyle: HeroDownloadLabelStyle;
  showDownloadIcon: boolean;
  leadingContent?: ReactNode;
  showOtherVersionsLink: boolean;
  secondaryAction?: ReactNode;
  className?: string;
}): JSX.Element {
  const heroPrimaryButtonClass = useContext(HeroPrimaryButtonClass);
  return (
    <HeroCtaCluster
      className={className}
      primary={
        <a
          aria-label={
            labelStyle === 'plain'
              ? `Download for ${MOBILE_PLATFORM_LABELS[platform]}`
              : undefined
          }
          data-testid="hero-mobile-store-cta"
          data-dd-action-name={`Download for ${MOBILE_PLATFORM_LABELS[platform]}`}
          href={storeUrl}
          target="_blank"
          rel="noopener noreferrer"
          className={heroPrimaryButtonClass}
        >
          {leadingContent}
          {showDownloadIcon && <Download size={18} aria-hidden />}
          <span>
            {labelStyle === 'plain'
              ? 'Download'
              : `Download for ${MOBILE_PLATFORM_LABELS[platform]}`}
          </span>
        </a>
      }
      secondaryAction={secondaryAction}
      supporting={
        showOtherVersionsLink ? (
          <Link
            href={DOWNLOAD_PAGE_HREF}
            data-dd-action-name="Also available for desktop"
            className="text-s fg-secondary underline-offset-2 transition-colors hover:fg-primary hover:underline"
          >
            Also available for desktop
          </Link>
        ) : undefined
      }
    />
  );
}

function MobileHeroPageCta({
  platform,
  href,
  showDownloadIcon,
  leadingContent,
  secondaryAction,
  className = '',
}: {
  platform: MobileVisitorPlatform;
  href: string;
  showDownloadIcon: boolean;
  leadingContent?: ReactNode;
  secondaryAction?: ReactNode;
  className?: string;
}): JSX.Element {
  const heroPrimaryButtonClass = useContext(HeroPrimaryButtonClass);
  const fullLabel = `Download for ${MOBILE_PLATFORM_LABELS[platform]}`;
  return (
    <HeroCtaCluster
      className={className}
      primary={
        <Link
          aria-label={fullLabel}
          className={heroPrimaryButtonClass}
          data-dd-action-name={fullLabel}
          data-hero-download-emphasis="primary"
          data-testid="hero-download-cta"
          href={href}
        >
          {leadingContent}
          {showDownloadIcon && <Download size={18} aria-hidden />}
          <span>Download</span>
        </Link>
      }
      secondaryAction={secondaryAction}
    />
  );
}

function MobileHeroNoListingCta({
  showOtherVersionsLink,
  showDownloadIcon,
  leadingContent,
  secondaryAction,
  className = '',
}: {
  showOtherVersionsLink: boolean;
  showDownloadIcon: boolean;
  leadingContent?: ReactNode;
  secondaryAction?: ReactNode;
  className?: string;
}): JSX.Element {
  const heroPrimaryButtonClass = useContext(HeroPrimaryButtonClass);
  return (
    <HeroCtaCluster
      className={className}
      primary={
        <Link
          data-testid="hero-mobile-no-listing-cta"
          data-dd-action-name="See desktop downloads"
          href={DOWNLOAD_PAGE_HREF}
          className={heroPrimaryButtonClass}
        >
          {leadingContent}
          {showDownloadIcon && <Download size={18} aria-hidden />}
          <span>See desktop downloads</span>
        </Link>
      }
      secondaryAction={secondaryAction}
      supporting={
        showOtherVersionsLink ? (
          <p className="text-s fg-secondary">
            The mobile app is not available for this device yet.
          </p>
        ) : undefined
      }
    />
  );
}

function InternalHeroDownload({
  brandDisplayName,
  releasesUrl,
  secondaryAction,
  leadingContent,
  className = '',
}: {
  brandDisplayName: string;
  releasesUrl: string;
  secondaryAction?: ReactNode;
  leadingContent?: ReactNode;
  className?: string;
}): JSX.Element {
  const heroPrimaryButtonClass = useContext(HeroPrimaryButtonClass);
  return (
    <HeroCtaCluster
      className={className}
      primary={
        <a
          data-testid="hero-internal-releases-cta"
          data-dd-action-name="Download internal build"
          href={releasesUrl}
          target="_blank"
          rel="noopener noreferrer"
          className={heroPrimaryButtonClass}
        >
          {leadingContent}
          <span>Download internal build</span>
          <span className="sr-only">
            {` - ${brandDisplayName} prereleases on GitHub (opens in a new tab)`}
          </span>
        </a>
      }
      secondaryAction={secondaryAction}
    />
  );
}

function StableHeroButtonFace({
  platformKey,
  showPlatformIcons,
  showDownloadIcon,
  labelStyle,
}: {
  platformKey: DownloadPlatformKey;
  showPlatformIcons: boolean;
  showDownloadIcon: boolean;
  labelStyle: HeroDownloadLabelStyle;
}): JSX.Element {
  const PlatformIcon =
    platformKey === 'windowsX64' ? WindowsPlatformIcon : ApplePlatformIcon;
  return (
    <>
      {showPlatformIcons ? (
        <span
          className={
            PlatformIcon === ApplePlatformIcon
              ? 'inline-flex -translate-y-px'
              : 'inline-flex'
          }
        >
          <PlatformIcon size="md" ariaHidden />
        </span>
      ) : showDownloadIcon ? (
        <Download size={18} aria-hidden />
      ) : null}
      {labelStyle === 'plain' ? (
        <span>Download</span>
      ) : (
        <span>{`Download for ${HERO_PLATFORM_LABELS[platformKey]}`}</span>
      )}
    </>
  );
}

function StableHeroDownload({
  initialHeroDestination,
  platformKey,
  platformDownloads,
  windowsDownloadAvailable,
  showDownloadIcon,
  showBothDesktopDownloads,
  showOtherVersionsLink,
  showPlatformIcons,
  labelStyle,
  primaryHref,
  installerHrefOverride,
  secondaryAction,
  leadingContent,
  className = '',
}: {
  initialHeroDestination?: MarketingDownloadDestination;
  platformKey: DownloadPlatformKey;
  platformDownloads?: HeroPlatformDownloads;
  windowsDownloadAvailable: boolean;
  showDownloadIcon: boolean;
  showBothDesktopDownloads: boolean;
  showOtherVersionsLink: boolean;
  showPlatformIcons: boolean;
  labelStyle: HeroDownloadLabelStyle;
  primaryHref?: string;
  installerHrefOverride?: string;
  secondaryAction?: ReactNode;
  leadingContent?: ReactNode;
  className?: string;
}): JSX.Element {
  const heroPrimaryButtonClass = useContext(HeroPrimaryButtonClass);
  const labelKey = platformKey;
  const buttonPlatformKeys: readonly DownloadPlatformKey[] =
    showBothDesktopDownloads && windowsDownloadAvailable
      ? [
          labelKey,
          labelKey === 'windowsX64' ? DEFAULT_PLATFORM_KEY : 'windowsX64',
        ]
      : [labelKey];

  return (
    <HeroCtaCluster
      className={className}
      primary={
        primaryHref !== undefined ? (
          <Link
            aria-label={
              labelStyle === 'plain'
                ? `Download for ${HERO_PLATFORM_LABELS[labelKey]}`
                : undefined
            }
            className={heroPrimaryButtonClass}
            data-dd-action-name={`Download for ${HERO_PLATFORM_LABELS[labelKey]}`}
            data-hero-download-emphasis="primary"
            data-testid="hero-download-cta"
            href={primaryHref}
          >
            {leadingContent}
            {showDownloadIcon && <Download size={18} aria-hidden />}
            {labelStyle === 'plain' ? (
              <span>Download</span>
            ) : (
              <span>{`Download for ${HERO_PLATFORM_LABELS[labelKey]}`}</span>
            )}
          </Link>
        ) : (
          <>
            {buttonPlatformKeys.map((buttonPlatformKey) => {
              const isPrimaryPlatform = buttonPlatformKey === labelKey;
              const link = heroDownloadLinkProps(
                buttonPlatformKey,
                platformDownloads,
                initialHeroDestination,
              );
              return (
                <a
                  key={buttonPlatformKey}
                  href={installerHrefOverride ?? link.href}
                  onClick={
                    installerHrefOverride === undefined
                      ? link.onClick
                      : undefined
                  }
                  rel="noopener"
                  data-testid="hero-download-cta"
                  data-dd-action-name={`Download for ${HERO_PLATFORM_LABELS[buttonPlatformKey]}`}
                  data-hero-download-emphasis={
                    isPrimaryPlatform ? 'primary' : 'secondary'
                  }
                  aria-label={
                    labelStyle === 'plain'
                      ? `Download for ${HERO_PLATFORM_LABELS[buttonPlatformKey]}`
                      : undefined
                  }
                  className={heroPrimaryButtonClass}
                >
                  {isPrimaryPlatform && leadingContent}
                  <StableHeroButtonFace
                    labelStyle={labelStyle}
                    platformKey={buttonPlatformKey}
                    showDownloadIcon={showDownloadIcon}
                    showPlatformIcons={showPlatformIcons}
                  />
                </a>
              );
            })}
          </>
        )
      }
      secondaryAction={secondaryAction}
      supporting={
        showOtherVersionsLink ? (
          <>
            <Link
              href={DOWNLOAD_PAGE_HREF}
              data-dd-action-name="See other versions"
              className="text-s fg-secondary underline-offset-2 transition-colors hover:fg-primary hover:underline"
            >
              See other versions
            </Link>
          </>
        ) : undefined
      }
    />
  );
}

function HeroDownloadButtonContent({
  initialHeroDestination,
  stream,
  brandDisplayName,
  internalReleasesUrl,
  mobileApps,
  platformDownloads,
  windowsDownloadAvailable = false,
  showDownloadIcon = true,
  showBothDesktopDownloads = false,
  showOtherVersionsLink = true,
  showPlatformIcons = false,
  labelStyle = 'platform',
  primaryHref,
  mobileHref,
  leadingContent,
  secondaryAction,
  className = '',
}: {
  initialHeroDestination?: MarketingDownloadDestination;
  stream: HeroReleaseStream;
  brandDisplayName: string;
  internalReleasesUrl: string;
  mobileApps?: BrandWebMobileApps | null;
  platformDownloads?: HeroPlatformDownloads;
  windowsDownloadAvailable?: boolean;
  showDownloadIcon?: boolean;
  showBothDesktopDownloads?: boolean;
  showOtherVersionsLink?: boolean;
  showPlatformIcons?: boolean;
  labelStyle?: HeroDownloadLabelStyle;
  primaryHref?: string;
  mobileHref?: string;
  leadingContent?: ReactNode;
  secondaryAction?: ReactNode;
  className?: string;
}): JSX.Element {
  const heroPrimaryButtonClass = useContext(HeroPrimaryButtonClass);
  const initialPlatform =
    initialHeroDestination?.platform === 'windowsX64'
      ? 'windows'
      : initialHeroDestination?.platform === 'macArm64' ||
          initialHeroDestination?.platform === 'macIntel'
        ? 'mac'
        : 'unknown';
  const detectedPlatform = useHeroVisitorPlatform(initialPlatform);
  const hydrated = useHydrated();
  const visitorPlatform =
    detectedPlatform === 'linux' && platformDownloads?.linuxX64 === undefined
      ? 'unknown'
      : detectedPlatform;

  const presumedPlatformKey =
    !hydrated && initialPlatform === 'unknown' && stream === 'stable'
      ? initialHeroDestination?.presumedPlatform
      : undefined;
  if (presumedPlatformKey !== undefined) {
    return (
      <StableHeroDownload
        initialHeroDestination={initialHeroDestination}
        platformKey={presumedPlatformKey}
        platformDownloads={platformDownloads}
        windowsDownloadAvailable={windowsDownloadAvailable}
        showDownloadIcon={showDownloadIcon}
        showBothDesktopDownloads={showBothDesktopDownloads}
        showOtherVersionsLink={showOtherVersionsLink}
        showPlatformIcons={showPlatformIcons}
        labelStyle={labelStyle}
        primaryHref={primaryHref}
        installerHrefOverride={DOWNLOAD_PAGE_HREF}
        secondaryAction={secondaryAction}
        leadingContent={leadingContent}
        className={className}
      />
    );
  }

  if (visitorPlatform === 'unknown' && stream === 'internal') {
    return (
      <InternalHeroDownload
        brandDisplayName={brandDisplayName}
        releasesUrl={internalReleasesUrl}
        secondaryAction={secondaryAction}
        leadingContent={leadingContent}
        className={className}
      />
    );
  }

  if (
    visitorPlatform === 'unknown' ||
    (stream === 'stable' &&
      visitorPlatform === 'windows' &&
      !windowsDownloadAvailable)
  ) {
    return (
      <HeroCtaCluster
        className={className}
        primary={
          <Link
            className={heroPrimaryButtonClass}
            data-dd-action-name="Open download page"
            data-testid="hero-download-cta"
            href={DOWNLOAD_PAGE_HREF}
          >
            {leadingContent}
            {showDownloadIcon && <Download size={18} aria-hidden />}
            <span>Download</span>
          </Link>
        }
        secondaryAction={secondaryAction}
      />
    );
  }

  if (isMobileVisitorPlatform(visitorPlatform)) {
    if (mobileHref !== undefined) {
      return (
        <MobileHeroPageCta
          platform={visitorPlatform}
          href={mobileHref}
          showDownloadIcon={showDownloadIcon}
          leadingContent={leadingContent}
          secondaryAction={secondaryAction}
          className={className}
        />
      );
    }
    const storeUrl = mobileStoreUrlFor(visitorPlatform, mobileApps);
    if (storeUrl !== null) {
      return (
        <MobileHeroStoreCta
          platform={visitorPlatform}
          storeUrl={storeUrl}
          labelStyle={labelStyle}
          showDownloadIcon={showDownloadIcon}
          leadingContent={leadingContent}
          showOtherVersionsLink={showOtherVersionsLink}
          secondaryAction={secondaryAction}
          className={className}
        />
      );
    }
    return (
      <MobileHeroNoListingCta
        showOtherVersionsLink={showOtherVersionsLink}
        showDownloadIcon={showDownloadIcon}
        leadingContent={leadingContent}
        secondaryAction={secondaryAction}
        className={className}
      />
    );
  }

  if (stream === 'internal') {
    return (
      <InternalHeroDownload
        brandDisplayName={brandDisplayName}
        releasesUrl={internalReleasesUrl}
        secondaryAction={secondaryAction}
        leadingContent={leadingContent}
        className={className}
      />
    );
  }
  return (
    <StableHeroDownload
      initialHeroDestination={initialHeroDestination}
      platformKey={desktopKeyFor(visitorPlatform)}
      platformDownloads={platformDownloads}
      windowsDownloadAvailable={windowsDownloadAvailable}
      showDownloadIcon={showDownloadIcon}
      showBothDesktopDownloads={showBothDesktopDownloads}
      showOtherVersionsLink={showOtherVersionsLink}
      showPlatformIcons={showPlatformIcons}
      labelStyle={labelStyle}
      primaryHref={primaryHref}
      secondaryAction={secondaryAction}
      leadingContent={leadingContent}
      className={className}
    />
  );
}

export function HeroDownloadButton({
  size = 'lg',
  variant = 'primary',
  ...props
}: ComponentProps<typeof HeroDownloadButtonContent> & {
  size?: Extract<ButtonSize, 'sm' | 'md' | 'lg'>;
  variant?: Extract<ButtonVariant, 'primary' | 'inverse'>;
}): JSX.Element {
  const primaryButtonClass =
    size === 'lg' && variant === 'primary'
      ? HERO_PRIMARY_BUTTON_CLASS
      : buttonClassName({
          variant,
          size,
          className: 'w-full sm:w-auto',
        });
  return (
    <HeroPrimaryButtonClass.Provider value={primaryButtonClass}>
      <HeroDownloadButtonContent {...props} />
    </HeroPrimaryButtonClass.Provider>
  );
}
