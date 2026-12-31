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

const HERO_TITLE_CLASS = landingTitleClass({
  wide: 'display-l',
  medium: 'display-m',
  compact: 'display-s',
});
const SECTION_TITLE_CLASS = landingTitleClass({
  wide: 'display-m',
  medium: 'display-m',
  compact: 'display-s',
});
const TEXT_L_CLASS = landingTextClass('text-l');

const FEATURES: readonly {
  readonly id: FeatureDemoId;
  readonly eyebrow: string;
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

function HomeFeatures(): JSX.Element {
  return (
    <LandingSection divider="none" className={styles.features} id="features">
      {FEATURES.map((feature, index) => (
        <LandingGrid
          key={feature.id}
          columns={2}
          className={`${styles.feature} ${altStyles.featureSplit}`}
        >
          <LandingCell
            col={index === 1 ? [1, 7] : [7, 13]}
            className={altStyles.featureText}
          >
            <span className={altStyles.featureRule} aria-hidden="true" />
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
  pendingSession?: boolean;
  signedIn?: boolean;
  autoActivateSignups: boolean;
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
          <HomeSchedule />
          <HomeInTheApp />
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
