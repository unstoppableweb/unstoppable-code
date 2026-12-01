import type { JSX } from 'react';
import type {
  BrandSourceRepository,
  BrandWebMobileApps,
} from '@canopy/protocol/brand';
import type { CloudModelCatalogResponse } from '@/lib/cloud/model-catalog';
import type { MarketingDownloadConfig } from '@/lib/marketing-download-config';
import { LandingHeader, LandingFooter } from './unstoppable-landing-chrome';
import {
  HomeHero,
  HomeFrontierSection,
  HomeFeatureSections,
  HomeCompareSection,
  HomeFaqSection,
  HomeDevelopersSection,
} from './unstoppable-home-sections';
import { HomeOpenSourceSection } from './unstoppable-home-open-source-section';
import { WorkHero } from './marketing-work-hero';
import styles from './unstoppable-code-landing.module.css';
import {
  HOMEPAGE_HERO_HEADLINE_LINES,
  HOME_HERO_SUBTITLE,
} from '@/lib/landing-copy';

type HeroDownloadConfig = MarketingDownloadConfig;
export type UnstoppableLandingVariant = 'home' | 'code' | 'work';

/** `/work` renders `WorkHero`, which owns its own headline and subtitle. */
const HERO_COPY: Record<
  Exclude<UnstoppableLandingVariant, 'work'>,
  { lines: readonly [string, string]; subtitle: string }
> = {
  home: {
    lines: HOMEPAGE_HERO_HEADLINE_LINES,
    subtitle: HOME_HERO_SUBTITLE,
  },
  code: {
    lines: HOMEPAGE_HERO_HEADLINE_LINES,
    subtitle: HOME_HERO_SUBTITLE,
  },
};

export function UnstoppableCodeLanding({
  defaultColorMode,
  nonce,
  productName = 'this workspace',
  heroDownload,
  mobileApps,
  /**
   * Viewer is signed in but still awaiting approval. Flips the header's primary
   * CTA to "Request status" and its sign-in link to `/pending`, matching what
   * `app/(marketing)/page.tsx` shows the same viewer. `/code` and `/work` used to ignore the
   * session entirely, so a PENDING viewer was offered a trial here and a status
   * link on the homepage in the same browsing session; both routes now resolve
   * it through `resolveMarketingChromeFlags`.
   */
  pendingSession = false,
  /**
   * Viewer already has a non-guest account session. `/` is public for every
   * viewer now, so the header must offer a signed-in member a way into the app
   * rather than a sign-in link. Chrome only — the page body is identical.
   */
  signedIn = false,
  /**
   * Request-resolved feature flag, forwarded to the chrome.
   *
   * `autoActivateSignups` decides whether there is a self-serve trial to offer
   * at all -- with it off, new sign-ups land in the approval queue and the CTA
   * is "Request access", the same wording the generic landing uses.
   *
   * REQUIRED, and deliberately has no default. This is a request-facing
   * wrapper: every caller is a server route that can resolve the flag, and an
   * optional `= true` default is indistinguishable at the call site from a
   * resolved `true`. `/code` and `/work` once shipped "Try it free" on routes
   * where the homepage in the same session said "Request access". A required
   * prop turns that into a compile error. The leaf `LandingHeader` has no
   * default either, so tests pass the value explicitly.
   */
  autoActivateSignups,
  /**
   * Present when /work can render the live browser composer. If absent, its
   * hero retains the plain prompt handoff without the example-action buttons.
   */
  workComposer,
  /**
   * The brand's public client source (`sourceRepositoryFor(brand)`). Callers
   * pass it unconditionally; which variants show the announcement pill, the
   * open-source section, and the privacy source link is decided here.
   */
  sourceRepository = null,
  variant = 'home',
}: {
  nonce?: string;
  defaultColorMode?: 'light' | 'dark' | 'system';
  productName?: string;
  heroDownload?: HeroDownloadConfig;
  mobileApps?: BrandWebMobileApps | null;
  pendingSession?: boolean;
  signedIn?: boolean;
  autoActivateSignups: boolean;
  workComposer?: {
    readonly availableModels: CloudModelCatalogResponse;
    /**
     * True once the viewer already has an account (browser guest or signed-in
     * member): send goes straight to `/chat` instead of signing in first. See
     * `loadWorkComposer` in `app/(marketing)/work/page.tsx`.
     */
    readonly signedIn: boolean;
    readonly isGuest: boolean;
  };
  sourceRepository?: BrandSourceRepository | null;
  variant?: UnstoppableLandingVariant;
}): JSX.Element {
  // `/work` speaks to non-developers, so its body skips the source pitch.
  const landingRepo = variant === 'work' ? null : sourceRepository;
  return (
    <div className={styles.root} data-testid="unstoppable-code-landing">
      <LandingHeader
        autoActivateSignups={autoActivateSignups}
        heroDownload={heroDownload}
        mobileApps={mobileApps}
        pendingSession={pendingSession}
        signedIn={signedIn}
      />
      <main>
        {/* The homepage and /code share the same feature sections. */}
        {variant !== 'work' ? (
          <>
            <HomeHero
              nonce={nonce}
              defaultColorMode={defaultColorMode}
              headline={HERO_COPY[variant].lines}
              subtitle={HERO_COPY[variant].subtitle}
              heroDownload={heroDownload}
              mobileApps={mobileApps}
              sourceRepository={landingRepo}
            />
            <HomeFrontierSection />
            <HomeFeatureSections
              heroDownload={heroDownload}
              mobileApps={mobileApps}
              sourceRepository={landingRepo}
            />
            <HomeOpenSourceSection sourceRepository={landingRepo} />
            <HomeCompareSection
              productName={productName}
              heading={`Compare ${productName} to other leading AI coding orchestrators`}
            />
            <HomeFaqSection productName={productName} />
            <HomeDevelopersSection
              heroDownload={heroDownload}
              mobileApps={mobileApps}
            />
          </>
        ) : (
          <>
            <WorkHero
              workComposer={workComposer}
              heroDownload={heroDownload}
              mobileApps={mobileApps}
            />
            <HomeFrontierSection audience="work" />
            <HomeFeatureSections
              audience="work"
              heroDownload={heroDownload}
              mobileApps={mobileApps}
            />
            <HomeCompareSection
              mode="work"
              productName={productName}
              heading={`Compare ${productName} to other AI productivity tools`}
            />
            <HomeFaqSection productName={productName} />
            <HomeDevelopersSection
              heroDownload={heroDownload}
              mobileApps={mobileApps}
            />
          </>
        )}
      </main>
      <LandingFooter tone="dark" />
    </div>
  );
}
