import type { JSX } from 'react';
import Link from 'next/link';
import { headers } from 'next/headers';
import { parseReleaseNotesFeed } from '@canopy/protocol/release-notes';
import { releaseNotesResponse } from '@/lib/release-notes/read';
import { getChangelogEntries } from '@/app/(marketing)/changelog/release-notes';
import type {
  BrandSourceRepository,
  BrandWebMobileApps,
} from '@canopy/protocol/brand';
import { buttonClassName } from '@canopy/ui-shared/primitives/Button';
import { PlusLargeIcon } from '@canopy/ui-shared/icons/AppIcons';
import { HeroDownloadButton } from '@/components/hero-download-button';
import {
  LandingFooter,
  LandingHeader,
} from '@/components/unstoppable-landing-chrome';
import landingStyles from '@/components/unstoppable-code-landing.module.css';
import {
  LandingCell,
  LandingGrid,
  LandingPage,
  LandingSection,
  LANDING_BALANCED_TEXT_CLASS,
  LandingTitleLines,
  landingTextClass,
  landingTitleClass,
} from '@/components/landing/landing-layout';
import { HeroAppDemo } from '@/components/landing/app-demo/hero-app-demo';
import type { FeatureDemoId } from '@/components/landing/app-demo/demo-timelines';
import { DOWNLOAD_URL } from '@/lib/marketing-links';
import type { MarketingDownloadConfig } from '@/lib/marketing-download-config';
import {
  HOME_CLOSING_LINES,
  HOME_LEDE,
  HOME_TITLE_LINES,
  homeFaqItems,
} from '@/lib/landing-copy';
import { HomeHeaderSurface } from '../home/home-header-surface';
import { HomeStatement } from './home-statement-alt';
import { HomeInTheApp, HomeSchedule } from '../home-sections/home-sections';
import { HomeOpen } from '../home-sections/home-open';
import { HomeChanges } from '../home-sections/home-changes';
import { HomeWorksWith } from '../home/home-works-with';
import { FaqDetails } from './faq-details-alt';
import { WorksWithMarqueeAlt } from './works-with-marquee-alt';
import styles from '../home/unstoppable-home.module.css';
import altStyles from './unstoppable-home-alt.module.css';
import { FeatureScene } from './feature-scenes';

/**
 * The home page (Daniil, 2026-12-01 to 2026-12-03). Its sheet is in two
 * parts: `../home/unstoppable-home.module.css`, and over it
 * `unstoppable-home-alt.module.css`.
 */

/** Hero and closing titles: 64px wide, 48 under 1280px, 36 on a phone. */
const HERO_TITLE_CLASS = landingTitleClass({
  wide: 'display-l',
  medium: 'display-m',
  compact: 'display-s',
});
/** Feature and FAQ titles: 48px, 36 on a phone (Daniil, 2026-12-01). */
const SECTION_TITLE_CLASS = landingTitleClass({
  wide: 'display-m',
  medium: 'display-m',
  compact: 'display-s',
});
const TEXT_L_CLASS = landingTextClass('text-l');

/*
 * Copy sources: every claim comes from the public README or the earlier
 * homepage copy, reworded as plain statements. Each title sets in the two
 * lines given ("Use a different model / for each step"), one block per
 * line (LandingTitleLines).
 */
const FEATURES: readonly {
  readonly id: FeatureDemoId;
  /** The Geist Mono label over the title (placeholder wording). */
  readonly eyebrow: string;
  /** The title as it sets, one entry per line. */
  readonly titleLines: readonly [string, string];
  readonly body: string;
}[] = [
  {
    id: 'workflow',
    eyebrow: 'Workflows',
    titleLines: ['Use a different model', 'for each step'],
    body: 'Ask the built-in assistant for a workflow where Claude writes the code, GPT reviews it, and your tests run last. Change any step by hand.',
  },
  {
    // Daniil, 2026-12-02 (was "Run many agents at once"); the app window,
    // not the tilted or isometric takes.
    id: 'parallel',
    eyebrow: 'Parallel agents',
    titleLines: ['Run a whole team', 'of agents at once'],
    body: 'Give every task its own agent. Each one works in its own worktree, with its own terminal and browser, so they never step on each other’s changes.',
  },
  {
    id: 'limit',
    eyebrow: 'Providers',
    titleLines: ['Switch providers', 'when you hit a limit'],
    body: 'When your Claude plan hits its limit, move the chat to another provider or an open model through your own gateway, and pick up where it stopped.',
  },
];

type HomeDownload = MarketingDownloadConfig;

/**
 * The page's blue download, labelled with the visitor's OS ("Download for
 * macOS", the Apple mark before it); on phones it says "Download" alone.
 * Its links and conversion tracking are the shared hero button's.
 */
function HomeDownloadButton({
  heroDownload,
  mobileApps,
}: {
  heroDownload: HomeDownload | undefined;
  mobileApps: BrandWebMobileApps | null | undefined;
}): JSX.Element {
  if (!heroDownload) {
    return (
      <Link
        prefetch={false}
        className={buttonClassName({ variant: 'primary', size: 'lg' })}
        data-testid="hero-download-cta"
        href={DOWNLOAD_URL}
      >
        Download
      </Link>
    );
  }
  // Two labels, one shown at a time by width (Daniil, 2026-12-03: "just say
  // download on mobile, with no icon"): the OS and its mark from 720px up,
  // plain "Download" under it.
  const button = (phone: boolean): JSX.Element => (
    <HeroDownloadButton
      initialHeroDestination={heroDownload.initialHeroDestination}
      brandDisplayName={heroDownload.brandDisplayName}
      internalReleasesUrl={heroDownload.internalReleasesUrl}
      mobileApps={mobileApps}
      platformDownloads={heroDownload.platformDownloads}
      stream={heroDownload.stream}
      windowsDownloadAvailable={heroDownload.windowsDownloadAvailable}
      size="lg"
      labelStyle={phone ? 'plain' : 'platform'}
      showDownloadIcon={false}
      showPlatformIcons={!phone}
      showOtherVersionsLink={false}
    />
  );
  return (
    <>
      <div className={altStyles.downloadWide}>{button(false)}</div>
      <div className={altStyles.downloadPhone}>{button(true)}</div>
    </>
  );
}

/**
 * "All platforms" beside the hero's download (Daniil, 2026-12-02): a ghost
 * link to the download page, where every build has its own section. Its
 * chevron becomes an arrow on hover: the head slides right as the shaft
 * draws in behind it (Lucide's chevron-right and arrow-right, at the
 * button's 14px icon size).
 */
function AllPlatformsLink(): JSX.Element {
  return (
    <Link
      prefetch={false}
      href={DOWNLOAD_URL}
      className={buttonClassName({
        variant: 'ghost',
        size: 'lg',
        className: `${styles.allPlatforms} ${altStyles.allPlatforms}`,
      })}
      data-testid="home-all-platforms"
    >
      All platforms
      <svg
        className={styles.morphArrow}
        width="14"
        height="14"
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth="2"
        strokeLinecap="round"
        strokeLinejoin="round"
        aria-hidden="true"
      >
        <path className={styles.morphArrowShaft} d="M5 12h14" />
        <path className={styles.morphArrowHead} d="m9 18 6-6-6-6" />
      </svg>
    </Link>
  );
}

/**
 * The hero's eyebrow (Daniil, 2026-12-01 and 2026-12-02): one stripe on the
 * page's 30° grid in the accent blue, "Open source", a full-height divider
 * and the license, plain (no fills), in Geist Mono capitals. Only for a
 * brand that publishes its client source; the license is the brand's.
 *
 * A deliberate exception to UX writing's marketing rule "No section
 * eyebrows" (docs/ux-writing/marketing.md), on this hero only: the eyebrow
 * carries the open-source claim the offer line would otherwise make, and
 * the page has no offer line.
 */
function OpenSourceEyebrow({
  sourceRepository,
}: {
  sourceRepository: BrandSourceRepository;
}): JSX.Element {
  return (
    <p
      className={`${styles.eyebrow} ${altStyles.eyebrow}`}
      data-testid="home-open-source-eyebrow"
    >
      <span className={styles.eyebrowPart}>
        {/* 10px wide with 8px uprights, on the 30° slant (10 × tan 30°). */}
        <svg
          className={styles.eyebrowStripe}
          viewBox="0 0 10 13.7735"
          width="10"
          height="13.7735"
          aria-hidden="true"
        >
          <polygon points="0,5.7735 10,0 10,8 0,13.7735" />
        </svg>
        Open source
      </span>
      <span
        className={`${styles.eyebrowDivider} ${altStyles.eyebrowDivider}`}
        aria-hidden="true"
      />
      <span
        className={`${styles.eyebrowPart} ${styles.eyebrowTail} ${altStyles.eyebrowTail}`}
      >
        {`${sourceRepository.license} licensed`}
      </span>
    </p>
  );
}

function HomeHero({
  productName,
  heroDownload,
  mobileApps,
  sourceRepository,
}: {
  productName: string;
  heroDownload: HomeDownload | undefined;
  mobileApps: BrandWebMobileApps | null | undefined;
  sourceRepository: BrandSourceRepository | null;
}): JSX.Element {
  return (
    <div className={styles.heroGround} data-home-hero="">
      <LandingGrid className={`${styles.hero} ${altStyles.hero}`}>
        <LandingCell col={[1, 13]} row={1}>
          {sourceRepository !== null && (
            <OpenSourceEyebrow sourceRepository={sourceRepository} />
          )}
          <h1 className={HERO_TITLE_CLASS}>
            <LandingTitleLines lines={HOME_TITLE_LINES} />
          </h1>
        </LandingCell>
        <LandingCell
          col={[1, 7]}
          row={2}
          align="start"
          className={`${styles.heroLede} ${altStyles.heroLede}`}
        >
          <p className={TEXT_L_CLASS}>{HOME_LEDE}</p>
        </LandingCell>
        <LandingCell
          col={[1, 7]}
          row={3}
          align="start"
          className={styles.heroActions}
        >
          <div className={styles.downloadRow}>
            <div className={styles.downloadButton}>
              <HomeDownloadButton
                heroDownload={heroDownload}
                mobileApps={mobileApps}
              />
            </div>
            <AllPlatformsLink />
          </div>
        </LandingCell>
        <LandingCell col={[1, 13]} row={4} className={styles.heroWindow}>
          {/* One block for the development spacing guide: on phones the
              window is wider than the page, which the guide would otherwise
              take for the page's ground and measure past. */}
          <div
            className={`${styles.heroWide} ${altStyles.heroWide}`}
            data-landing-guide-block
          >
            <HeroAppDemo label={`${productName} desktop app`} />
          </div>
        </LandingCell>
        <HomeWorksWith row={5} className={altStyles.worksTiles} />
        <WorksWithMarqueeAlt />
      </LandingGrid>
    </div>
  );
}

/**
 * The feature rows, split (Daniil, 2026-12-03: "text on the left and
 * content on the right", then "both text and block has same width, ok to
 * make the image block to have more height"): two equal halves, the title
 * and its subtitle in the left, the app's card in the right, 636 tall and
 * empty for now. A divider runs over the text's half, the title 32 under
 * it. Under 1080px the card goes back under the text.
 */
function HomeFeatures(): JSX.Element {
  return (
    <LandingSection divider="none" className={styles.features} id="features">
      {FEATURES.map((feature, index) => (
        <LandingGrid
          key={feature.id}
          columns={2}
          className={`${styles.feature} ${altStyles.featureSplit}`}
        >
          {/* The first and third rows are mirrored: the card left, the
              text right; the second has the text left (Daniil, 2026-12-03).
              The text stays first in the source, so
              a stacked row still reads title then card. */}
          <LandingCell
            col={index === 1 ? [1, 7] : [7, 13]}
            className={altStyles.featureText}
          >
            {/* A real element, so the development spacing guide measures
                the space from it to the title. */}
            <span className={altStyles.featureRule} aria-hidden="true" />
            {/* Daniil, 2026-12-03: "add geist mono eyebrow here". As the
                hero's, a deliberate exception to UX writing's "No section
                eyebrows" (docs/ux-writing/marketing.md). */}
            <p className={`${styles.eyebrow} ${altStyles.featureEyebrow}`}>
              <span className={styles.eyebrowPart}>{feature.eyebrow}</span>
            </p>
            <h2
              className={SECTION_TITLE_CLASS}
              id={`home-feature-${feature.id}`}
            >
              <LandingTitleLines lines={feature.titleLines} />
            </h2>
            <p className={`${TEXT_L_CLASS} ${altStyles.featureTextBody}`}>
              {feature.body}
            </p>
          </LandingCell>
          <LandingCell
            col={index === 1 ? [7, 13] : [1, 7]}
            className={altStyles.featureCard}
          >
            {/* A scene of the app's own pieces, drawn large, not the
                recorded window (Daniil, 2026-12-03). */}
            <div
              className={`${styles.stage} ${altStyles.stageSplit}`}
              data-feature={feature.id}
              aria-hidden="true"
            >
              <FeatureScene id={feature.id} />
            </div>
          </LandingCell>
        </LandingGrid>
      ))}
    </LandingSection>
  );
}

/**
 * The FAQ (Daniil, 2026-12-01 and 2026-12-02): questions in the 18px style
 * between hairlines, a plus that turns into a cross, answers in 16px
 * secondary. A question opens and closes by its row's height
 * (`./faq-details-alt.tsx`), so the lines and the questions under it move
 * with it.
 */
function HomeFaq({ productName }: { productName: string }): JSX.Element {
  return (
    <LandingSection
      divider="full"
      className={styles.faq}
      id="faq"
      aria-labelledby="home-faq-heading"
    >
      <LandingGrid className={styles.faqGrid}>
        <LandingCell col={[1, 5]}>
          <h2 className={SECTION_TITLE_CLASS} id="home-faq-heading">
            FAQs
          </h2>
        </LandingCell>
        <LandingCell col={[5, 13]}>
          <ul className={styles.faqList}>
            {homeFaqItems(productName).map(({ question, answer }) => (
              <li key={question} data-landing-guide-row="">
                <FaqDetails className={styles.faqItem}>
                  <summary className={TEXT_L_CLASS}>
                    {question}
                    <PlusLargeIcon
                      size={16}
                      exactSize
                      drawnStrokeWidth={1}
                      ariaHidden
                    />
                  </summary>
                  <p className="text-m fg-secondary">{answer}</p>
                </FaqDetails>
              </li>
            ))}
          </ul>
        </LandingCell>
      </LandingGrid>
    </LandingSection>
  );
}

/**
 * The closing (Daniil, 2026-12-02): centred, the title on two lines and the
 * download under it, with no Sign up (the header has Log in and Download)
 * and no All platforms (the hero has it). It takes the hero's gradient,
 * mirrored, into the footer.
 *
 * Leaving out Sign up is a deliberate exception to UX writing's marketing
 * rule "Closing sections pair it with Sign up"
 * (docs/ux-writing/marketing.md), on this page: the header already offers
 * Log in and Download, and the closing keeps one action.
 */
function HomeClosing({
  heroDownload,
  mobileApps,
}: {
  heroDownload: HomeDownload | undefined;
  mobileApps: BrandWebMobileApps | null | undefined;
}): JSX.Element {
  return (
    <LandingSection
      divider="full"
      className={`${styles.closing} ${altStyles.closing}`}
      aria-labelledby="home-closing-heading"
    >
      <LandingGrid className={styles.closingGrid}>
        <LandingCell col={[1, 13]} className={styles.closingTitle}>
          <h2
            className={`${HERO_TITLE_CLASS} ${LANDING_BALANCED_TEXT_CLASS}`}
            id="home-closing-heading"
          >
            <LandingTitleLines lines={HOME_CLOSING_LINES} />
          </h2>
        </LandingCell>
        <LandingCell
          col={[1, 13]}
          className={`${styles.closingAction} ${altStyles.closingAction}`}
        >
          <div className={styles.downloadButton}>
            <HomeDownloadButton
              heroDownload={heroDownload}
              mobileApps={mobileApps}
            />
          </div>
        </LandingCell>
      </LandingGrid>
    </LandingSection>
  );
}

/**
 * The latest releases, read the way the changelog page reads them
 * (`app/(marketing)/changelog/page.tsx`); nothing when the feed is not
 * there or has no published release.
 */
async function LatestChanges({
  productName,
}: {
  productName: string;
}): Promise<JSX.Element | null> {
  const response = await releaseNotesResponse(
    new Request('https://release-notes.invalid/api/v1/release-notes', {
      headers: await headers(),
    }),
  );
  if (!response.ok) return null;
  const feed = parseReleaseNotesFeed(await response.text());
  const entries = await getChangelogEntries(productName, feed?.entries ?? []);
  return <HomeChanges entries={entries} />;
}

export function UnstoppableHomeAlt({
  productName,
  heroDownload,
  mobileApps,
  pendingSession = false,
  signedIn = false,
  autoActivateSignups,
  sourceRepository,
}: {
  productName: string;
  heroDownload?: HomeDownload;
  mobileApps?: BrandWebMobileApps | null;
  /** The header shows Request status (see `LandingHeader`). */
  pendingSession?: boolean;
  /** The header opens the app instead of offering Log in. */
  signedIn?: boolean;
  /** Request-resolved; required, see `LandingHeader`. */
  autoActivateSignups: boolean;
  /** The brand's public client source (`sourceRepositoryFor(brand)`). */
  sourceRepository: BrandSourceRepository | null;
}): JSX.Element {
  return (
    <div
      className={`${landingStyles.root} ${styles.root} ${altStyles.root}`}
      data-page-surface="base"
      data-home-root=""
      data-testid="unstoppable-home-alt"
    >
      <LandingHeader
        autoActivateSignups={autoActivateSignups}
        pendingSession={pendingSession}
        signedIn={signedIn}
      />
      <HomeHeaderSurface />
      <main className={styles.main}>
        <LandingPage>
          <HomeHero
            productName={productName}
            heroDownload={heroDownload}
            mobileApps={mobileApps}
            sourceRepository={sourceRepository}
          />
          <HomeStatement />
          <HomeFeatures />
          {/* Daniil, 2026-12-03: the week calendar and the six cells, from the
              new-section lab, after the feature rows. */}
          <HomeSchedule />
          <HomeInTheApp />
          {/* One surface under the three (Daniil, 2026-12-03): its fade runs
              from the open source border to the FAQ's foot. */}
          <div className={altStyles.group}>
            <HomeOpen sourceRepository={sourceRepository} />
            <LatestChanges productName={productName} />
            <HomeFaq productName={productName} />
          </div>
          <HomeClosing heroDownload={heroDownload} mobileApps={mobileApps} />
        </LandingPage>
      </main>
      <LandingFooter />
    </div>
  );
}
