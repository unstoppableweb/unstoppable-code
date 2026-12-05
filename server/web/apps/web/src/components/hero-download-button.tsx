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

/** Full download page: platform picker + version details. */
const DOWNLOAD_PAGE_HREF = '/download';

/**
 * Release stream the hero button should present. Mirrors
 * `DesktopReleaseStream` in the server-only download service — declared locally
 * so this client component never imports server code.
 */
/** How the stable desktop download button is labelled. */
export type HeroDownloadLabelStyle = 'platform' | 'plain';

export type HeroReleaseStream = 'stable' | 'internal';

/**
 * Server-resolved artifact URLs (`MarketingDownloadConfig.platformDownloads`).
 * Declared structurally so the client bundle does not import the server
 * download service.
 */
export type HeroPlatformDownloads = Partial<
  Record<DownloadPlatformKey, { url: string }>
>;

// Hero CTA labels: the homepage button names the OS without the architecture
// qualifier ("macOS", not "macOS (Apple Silicon)"); the full /download page
// keeps the qualified PLATFORM_LABELS for its picker.
const HERO_PLATFORM_LABELS: Record<DownloadPlatformKey, string> = {
  macArm64: 'macOS',
  macIntel: 'macOS',
  windowsX64: 'Windows',
  linuxX64: 'Linux',
  linuxArm64: 'Linux',
};

// The Apple build used for a Mac visitor and the alternative beside Windows.
const DEFAULT_PLATFORM_KEY: DownloadPlatformKey = 'macArm64';

/** Store CTA labels for the two mobile platforms. */
const MOBILE_PLATFORM_LABELS: Record<MobileVisitorPlatform, string> = {
  ios: 'iOS',
  android: 'Android',
};

/**
 * Use the requested build, allowing the existing Intel fallback on Apple
 * Silicon. A missing build must never deliver an installer for another OS
 * or an ARM installer to an Intel Mac. `null` opens the full download page.
 */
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

/**
 * A real anchor for one desktop build. Available installers go straight to
 * the download tracker, which records the download server-side (also without
 * JS) and hands the browser the file, so the visitor stays on the page; no
 * `/download/started` confirmation (Daniil, 2026-12-02: "download for macOS
 * should straightly download"). Missing artifacts open the download page.
 */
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

// useSyncExternalStore plumbing for hydration-safe platform detection: the
// user agent never changes during a page's lifetime, so subscribe is a no-op.
function subscribeNever(): () => void {
  return () => {};
}
// Client-only by contract: React invokes getSnapshot only in the browser
// (getServerVisitorPlatform covers SSR), so `navigator` needs no existence
// guard. Do not call this helper outside useSyncExternalStore. Both snapshots
// must keep returning a string primitive so `Object.is` stays stable.
export type KnownOrUnknownPlatform = VisitorPlatform | 'unknown';

function detectClientVisitorPlatform(): KnownOrUnknownPlatform {
  const platform = detectBrowserVisitorPlatform();
  // The shared classifier treats every unrecognized UA as Mac for the full
  // platform picker. A one-click installer cannot make that assumption.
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

/**
 * False in the server's HTML and the hydration render that must match it,
 * true in every render after: the browser's own detection is in by then.
 */
function useHydrated(): boolean {
  return useSyncExternalStore(
    subscribeNever,
    hydratedSnapshot,
    notHydratedSnapshot,
  );
}

/**
 * Shared CTA cluster shape. The primary control and the secondary action stack
 * full-width below `sm` and sit side by side from `sm` up; supporting text
 * always renders underneath *both*, never between them.
 */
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

/**
 * The primary button recipe every CTA variant below renders. `lg` in heroes;
 * a denser row can pass `size="md"` so the button matches the actions beside
 * it without restyling it.
 */
const HeroPrimaryButtonClass = createContext(HERO_PRIMARY_BUTTON_CLASS);

/**
 * Hero CTA for a visitor on a phone: send them to the store listing for their
 * own device instead of offering a desktop installer their device cannot run.
 *
 * A text pill rather than an official store badge, so it matches the height of
 * the secondary action beside it and honors the stacked full-width rule. The
 * badges are used on `/download` and the promo cards, where the layout allows.
 *
 * **No `reportInPlaceDownloadConversion` here, deliberately.** The download
 * attribution's `DownloadFeedPlatform` union is desktop-only because the feed
 * keeps a download (a CLICK on a web CTA, before a byte moves) separate from an
 * install (the app actually running for the first time) — see the union
 * comment in `hosted/signup-feed/feed-client.ts`. A store handoff is not observable as
 * either from here: the browser hands off to the App Store or Play Store and
 * the web app never learns whether an install followed. The mobile funnel is instead
 * reported by the app itself, through the `app-first-launch` branch of
 * `/api/download/track`. Widening the download union with `ios`/`android` would
 * conflate the two funnel stages this codebase intentionally separates.
 */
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
          // One line, not two. This used to stack "Also available for desktop"
          // above a "See other versions" link, which said the same thing twice
          // and split the job badly: the informative half was an inert <p> and
          // the actionable half was the vague one. "Other versions" is
          // especially unhelpful next to a "Download for Android" button, where
          // it reads as other versions of the Android app.
          //
          // The desktop CTA keeps its own "See other versions" wording, where
          // "other" is unambiguous because the button beside it already names a
          // desktop platform.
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

/**
 * Hero CTA for a phone when the hero sets `mobileHref` (CAN-2971): a pill
 * opening the download page, which carries the store badges for both mobile
 * platforms, while desktop keeps its direct download. The
 * homepage wants one compact "Download" beside "Book a demo"; a store pill
 * with its "Also available for desktop" line outgrew that pair on a phone.
 *
 * Always the plain "Download" label, whatever `labelStyle` says: the desktop
 * pill names its platform because it leads to that platform's build, but
 * this one leads to a page, so the platform rides on the accessible name
 * only. Still never a desktop installer: the page, not a `.dmg`, is the
 * target.
 */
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

/**
 * Hero CTA for a mobile visitor a declaring brand has no store listing for.
 *
 * Brand validation requires *at least one* store URL, not both, so an
 * iOS-only brand is a legal configuration — and an Android visitor to it has
 * a mobile story that simply does not cover their device yet. Falling through
 * to {@link StableHeroDownload} would label that "Download for macOS" and hand a
 * phone a `.dmg`, which is the exact wrong-platform handoff this module exists
 * to remove. Same reasoning as the `windowsDownloadAvailable` label gate
 * below: never name a platform the click cannot actually deliver.
 *
 * A brand declaring *no* listings at all is a different case and deliberately
 * still falls through — there is no mobile app to be unavailable, the desktop
 * build is the whole product, and the download page is a reasonable
 * destination for someone browsing on a phone.
 */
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

/**
 * Hero CTA for the internal release stream: a single pill linking out to the
 * GitHub releases page.
 *
 * Deliberately hero-local rather than reusing `InternalDownloadContent` from
 * the dashboard `/download` panel. That component wraps its anchor in an extra
 * `<div className="mt-5">`, which put the link at `> div > div > a` and out of
 * reach of every `.smartHeroDownload > div > *` pill rule in
 * `unstoppable-code-landing.module.css` - so the internal hero rendered as a
 * raw blue rectangle instead of a pill, and the extra wrapper also broke the
 * row's `:has()` grid so "Book a demo" stretched full width. The dashboard
 * panel keeps that component unchanged; the hero gets a bare anchor as a
 * DIRECT child of the CTA row, matching {@link MobileHeroStoreCta}.
 *
 * No leading icon: the module CSS hides the platform mark at desktop widths,
 * which is why the public hero pills are text-only.
 *
 * No disclaimer paragraph either. It used to explain that these are published
 * as GitHub prereleases (it made no claim about code signing - internal builds
 * are in fact signed and notarized by `.github/workflows/internal-release.yml`,
 * which hard-fails without the Apple and Windows signing secrets). The
 * constraint is the row's `:has(> [data-testid] + a)`
 * grid rule, which matches on ADJACENCY: a <p> sitting between the pill and
 * "Book a demo" breaks the `+ a` match and collapses the two-column layout.
 * (An `sr-only` <p> would not itself become a grid item - Tailwind's `sr-only`
 * is `position: absolute`, so it is out of flow - but it would still sit
 * between the two anchors and defeat the selector.) `HeroCtaCluster` does have
 * a `supporting` slot that renders OUTSIDE the row, but the hero is
 * deliberately a pure button row here, matching the public/stable hero, so
 * that context rides on the pill's accessible name instead.
 *
 * The extra context is an `sr-only` span INSIDE the anchor rather than an
 * `aria-label`, so the accessible name EXTENDS the visible "Download internal
 * build" text instead of replacing it. An `aria-label` that does not contain
 * the visible label breaks WCAG 2.5.3 "Label in Name": voice-control users
 * saying "click Download internal build" would not match this link.
 */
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

/** A stable desktop button's mark and label, inside the button itself. */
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
        // The Apple mark's leaf makes it read low beside the
        // label, so it sits 1px higher (Daniil, 2026-12-02).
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

/**
 * Stable-stream hero CTA: names the visitor's detected platform and links to
 * the confirmation page for its server-resolved installer, so the link works
 * before the page hydrates and no click-time lookup can fail. A "See other versions" link
 * hands off to the full `/download` page for the platform picker and version
 * details.
 */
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
  /**
   * Where every installer button links instead, with no download reported:
   * the platform is presumed, not detected yet, so the buttons look final
   * but none may hand over an installer.
   */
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
          // Page mode: the CTA opens the download page (which preselects
          // the visitor's platform) instead of starting a file download.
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
            {/* The former "Available for macOS and Windows" line (ECW-9054) was
              removed here: it is redundant beside "See other versions" and
              added a third stacked line under the button. "See other versions"
              now carries the multi-platform signal on its own. The
              `windowsDownloadAvailable` prop is still load-bearing for the
              label gate above. */}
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

/**
 * Homepage hero download CTA. For the stable stream it links to the
 * confirmation page for the detected platform's server-resolved artifact. On the internal stream — internal builds ship
 * only as GitHub prereleases, not to the CDN — it renders
 * {@link InternalHeroDownload}, a single pill linking to the releases page, so
 * developer/staging deploys keep the flow while wearing the public hero's
 * design. The dashboard `/download` panel keeps its own fuller
 * `InternalDownloadContent` treatment with the prerelease disclaimer.
 */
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
  /** Brand store listings, when the brand declares any. */
  mobileApps?: BrandWebMobileApps | null;
  /**
   * Server-resolved installer URLs. Without them the stable CTA links to the
   * download page rather than guessing an artifact.
   */
  platformDownloads?: HeroPlatformDownloads;
  windowsDownloadAvailable?: boolean;
  /** Whether the stable desktop CTA displays its leading download icon. */
  showDownloadIcon?: boolean;
  /** Whether desktop visitors see explicit Windows and Mac download buttons. */
  showBothDesktopDownloads?: boolean;
  /** Whether supporting desktop/mobile links and notes are shown. */
  showOtherVersionsLink?: boolean;
  /** Whether stable desktop buttons display their platform marks. */
  showPlatformIcons?: boolean;
  /**
   * `platform` (default) labels the stable button "Download for macOS" /
   * "Download for Windows". `plain` renders just "Download" and moves the
   * platform into an `aria-label`, for compact CTA rows that state the
   * platform elsewhere. A phone's page-mode pill is always plain.
   */
  labelStyle?: HeroDownloadLabelStyle;
  /**
   * When set, the stable desktop CTA links here (the download page) instead
   * of to the platform installer. Mobile CTAs and the
   * internal-releases stream are unaffected.
   */
  primaryHref?: string;
  /**
   * When set, a phone gets a plain "Download" pill linking here (the download
   * page, which carries the store badges) in place of its store pill and
   * "Also available for desktop" line. Desktop is unaffected, so a hero can
   * start the desktop download directly while phones go to the page.
   */
  mobileHref?: string;
  /** Optional decorative mark placed before the primary CTA label. */
  leadingContent?: ReactNode;
  /** Rendered beside the primary control, inside the CTA row. */
  secondaryAction?: ReactNode;
  className?: string;
}): JSX.Element {
  const heroPrimaryButtonClass = useContext(HeroPrimaryButtonClass);
  // A request-resolved seed owns SSR and hydration. Callers without one render
  // a generic link until browser detection can identify the visitor. Detecting in a
  // useState lazy initializer under `suppressHydrationWarning` does NOT work:
  // React skips patching the mismatched server text and the state never changes
  // again, so Windows visitors were stuck seeing the server-rendered macOS
  // label.
  //
  // Hoisted above the internal-stream branch on purpose: an iPhone visitor on a
  // staging deploy used to be offered GitHub `.dmg` prereleases, the same class
  // of bug this fixes. The mobile store CTA wins on both streams.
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

  // Before the browser's own detection is in, a user agent that reads as a
  // Mac or as Linux gets that platform's button at once, linked to the
  // download page: its look is then final from the first paint, and nothing
  // hands an installer to a desktop-mode iPad, which sends the Mac user agent
  // (Daniil, 2026-12-03:
  // "make sure on desktop this button doesn't flicker ... ideally for sure
  // is to show button immediately").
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

  // Mobile branch after all hooks.
  if (isMobileVisitorPlatform(visitorPlatform)) {
    // A mobile page link replaces the store pill; see {@link MobileHeroPageCta}.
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
    // Missing listings, including brands with no mobile apps, must never
    // hand a phone a desktop installer.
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
  /** Button size: `lg` (default), or `md` / `sm` for a denser row of actions. */
  size?: Extract<ButtonSize, 'sm' | 'md' | 'lg'>;
  /** `primary` (default), or `inverse` for a header beside a colored hero CTA. */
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
