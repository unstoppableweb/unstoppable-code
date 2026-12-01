import type { JSX, ReactNode } from 'react';
import Image from 'next/image';
import Link from 'next/link';
import { FrontierInteractions } from './marketing-frontier-interactions';
import {
  HOME_FEATURE_HEADING_LINES,
  HOME_FEATURE_ORDER,
  type HomeFeatureId,
} from '@/content/unstoppable-home-feature-order';
import {
  WORK_FRONTIER_COPY,
  WORK_FEATURE_COPY,
  WORK_FEATURE_ORDER,
  WORK_DELIVERABLE_FEATURES,
  WORK_MOBILE_BODY,
} from '@/content/unstoppable-work-features';
import {
  MARKETING_IMAGES_UNOPTIMIZED,
  MOBILE_MERGE_PREVIEW_SRC,
} from '@/content/marketing-assets';
import { MarketingConnectorLogos } from './marketing-connector-logos';
import type {
  BrandSourceRepository,
  BrandWebMobileApps,
} from '@canopy/protocol/brand';
import { DOWNLOAD_URL } from '@/lib/marketing-links';
import { FaqItem, ComparisonScroller } from './marketing-section-interactions';
import {
  COMPARISON_ROWS,
  COMPARISON_VERIFIED_ON,
  WORK_COMPARISON_VERIFIED_ON,
  WORK_COMPARISON_ROWS,
  faqItems,
  type ComparisonValue,
} from '@/components/unstoppable-comparison-data';
import {
  CheckIcon,
  CloseMediumIcon,
  AutomationsIcon,
  ClaudeIcon,
  CodexIcon,
  CursorIcon,
  CodeBracketsIcon,
  GlobeIcon,
  TerminalIcon,
  ForwardIcon,
} from '@canopy/ui-shared/icons/AppIcons';
import { UnstoppableStripedMark } from '@/components/unstoppable-full-logo';
import {
  MarketingHeroActions,
  MarketingFeatureDownload,
} from '@/components/marketing-hero-actions';
import type { MarketingDownloadConfig } from '@/lib/marketing-download-config';
import {
  HOMEPAGE_HERO_HEADLINE_LINES,
  HOME_HERO_SUBTITLE,
} from '@/lib/landing-copy';
import {
  ParallelPreview,
  QuietPreview,
  ReviewPreview,
  HomeHeroAppWindow,
} from '@/components/unstoppable-home-app-window';
import {
  HomeDashboardMock,
  HomeDigestMock,
  HomeFeedMock,
} from '@/components/unstoppable-home-mockups';
import styles from './unstoppable-home-sections.module.css';
import { HeroViewport } from './marketing-hero-viewport';
import { PhoneHeroRaster } from './marketing-phone-hero';
import { MarketingFeatureGraphic } from './marketing-feature-graphic';
import type { ProductGraphicKind } from '@/content/unstoppable-product-graphics';
import {
  PRIVACY_HEADLINE,
  PRIVACY_SUBTITLE,
} from '@/content/unstoppable-privacy-page';

/**
 * Homepage sections for the hosted marketing surface, implemented 1:1 from the
 * "Unstoppable homepage" Figma capture (node 48:16868): the split hero with its
 * full-bleed action band and framed desktop-app window, the alternating
 * power-user feature rows, tool feature cards, and the inverse CTA.
 *
 * Shared by the homepage and `/code`; `/work` keeps its own layout. All
 * colors come from the design-system tokens (see the module CSS); the Figma
 * hex values are mapped there, never restated here.
 */

/** Stable-vs-internal download configuration the smart hero button needs. */
export type HomeHeroDownload = MarketingDownloadConfig;

export { HOME_HERO_SUBTITLE } from '@/lib/landing-copy';

/**
 * The 20px provider marks from the action band (Figma 48:16940). Each
 * path is the exported Figma asset verbatim; Claude keeps its official brand
 * orange, the monochrome marks inherit the band's ink so they invert with the
 * color mode.
 */
function ClaudeProviderMark({ size }: { size?: number } = {}): JSX.Element {
  return (
    <svg
      aria-hidden="true"
      fill="none"
      viewBox="0 0 20 20"
      width={size}
      height={size}
    >
      <path
        d="M4.93671 12.7468L8.21519 10.9086L8.27004 10.7484L8.21519 10.6598H8.05485L7.50633 10.6261L5.63291 10.5755L4.00844 10.5081L2.4346 10.4237L2.03798 10.3394L1.66667 9.85033L1.70464 9.60575L2.03798 9.38233L2.51477 9.4245L3.56962 9.49617L5.1519 9.60575L6.29958 9.67325L8 9.85033H8.27004L8.30802 9.74067L8.21519 9.67325L8.14346 9.60575L6.50633 8.49692L4.73417 7.32482L3.80591 6.65022L3.3038 6.30871L3.05063 5.98828L2.94093 5.29175L3.3038 4.79417L3.80591 4.83634L3.93249 4.87008L4.43882 5.25801L5.52321 6.09355L6.93671 7.13084L9.00844 8.65292L9.34177 8.93124L9.47257 8.82158V8.75417L9.32068 8.49692L8.07595 6.24737L6.74895 3.96409L6.15612 3.01532L6 2.44608C5.94515 2.21206 5.90717 2.01389 5.90717 1.77145L6.47468 1.00203L6.79114 0.899536L7.5527 1.00203L7.87342 1.28035L8.34599 2.36174L9.11181 4.05683L10.3038 6.36245L10.6498 7.05081L10.8354 7.68325L10.9051 7.87721H11.0253V7.76755L11.1224 6.4638L11.3038 4.86165L11.481 2.80128L11.5401 2.22049L11.827 1.52396L12.4008 1.14868L12.8481 1.36163L13.2152 1.88954L13.1646 2.22049L12.9451 3.65211L12.5148 5.89441L12.2363 7.39231H12.4008L12.5865 7.20678L13.3376 6.21363L14.6013 4.63183L15.1582 4.00784L15.8101 3.32791L16.2278 2.99845H17.0148L17.5949 3.86083L17.3376 4.7515L16.5232 5.78053L15.8481 6.65022L14.8776 7.94465L14.2743 8.98703L14.3291 9.07128L14.4726 9.05802L16.6624 8.58958L17.8439 8.37663L19.2574 8.13419L19.8945 8.43142L19.9662 8.73501L19.7173 9.35186L18.2068 9.72387L16.4346 10.0839L13.7975 10.7042L13.7637 10.7273L13.8017 10.7778L14.9873 10.8867L15.4937 10.9155H16.7342L19.0464 11.0871L19.6498 11.4854L20.0127 11.9746L19.9494 12.3499L19.0169 12.8258L17.7595 12.5299L14.8312 11.8296L13.8228 11.5817H13.6835V11.6635L14.5232 12.4863L16.0675 13.8768L18 15.6644L18.097 16.1094L17.8481 16.4599L17.5865 16.4234L15.8903 15.1489L15.2321 14.5717L13.7553 13.3242H13.6582V13.4531L13.9979 13.9507L15.7975 16.6532L15.8903 17.4838L15.7595 17.7518L15.2911 17.9161L14.7764 17.8231L13.7089 16.3357L12.6076 14.6646L11.7215 13.1585L11.6118 13.2213L11.0886 18.8464L10.8439 19.1341L10.278 19.35L9.80591 18.9917L9.55696 18.4148L9.80591 17.276L10.1097 15.7887L10.3544 14.6083L10.5738 13.1389L10.7089 12.6516L10.6962 12.6194L10.5949 12.6351L9.48312 14.1592L7.79325 16.443L6.45781 17.8688L6.13502 17.9985L5.58228 17.7136L5.63291 17.204L5.94515 16.7501L7.79325 14.4022L8.90717 12.9464L9.62447 12.107L9.6203 11.9863L9.5654 11.9863L4.66245 15.1518L3.78903 15.2633L3.41772 14.9106L3.46414 14.3355L3.64135 14.1476L5.13924 13.0898L4.93671 12.7468Z"
        // eslint-disable-next-line shadcn/no-raw-colors -- Claude's official brand orange, kept literal per the note above.
        fill="#DA724E"
      />
    </svg>
  );
}

function OpenAiProviderMark(): JSX.Element {
  return (
    <svg aria-hidden="true" fill="none" viewBox="0 0 20 20">
      <path
        d="M8.16373 7.78999V6.24623C8.16373 6.11622 8.21252 6.01866 8.32622 5.95373L11.4301 4.16625C11.8526 3.92252 12.3563 3.80882 12.8763 3.80882C14.8263 3.80882 16.0613 5.32011 16.0613 6.92879C16.0613 7.0425 16.0613 7.17252 16.045 7.30254L12.8275 5.4175C12.6325 5.3038 12.4375 5.3038 12.2425 5.4175L8.16373 7.78999ZM15.4113 13.8026V10.1137C15.4113 9.88617 15.3137 9.72367 15.1188 9.60992L11.04 7.23745L12.3725 6.4737C12.4863 6.40874 12.5838 6.40874 12.6975 6.4737L15.8013 8.26119C16.7013 8.78119 17.3025 9.88617 17.3025 10.9587C17.3025 12.19 16.5738 13.3275 15.4113 13.8026ZM7.20502 10.61L5.87251 9.83752C5.75876 9.77252 5.71001 9.67502 5.71001 9.54502V5.97002C5.71001 4.23002 7.04251 2.91377 8.84625 2.91377C9.52875 2.91377 10.1625 3.14127 10.6988 3.54752L7.49751 5.40125C7.30376 5.515 7.20627 5.6775 7.20627 5.905V10.6106L7.20502 10.61ZM10.0738 12.2675L8.16373 11.195V8.92002L10.0738 7.84752L11.9838 8.92002V11.195L10.0738 12.2675ZM11.3013 17.2063C10.6188 17.2063 9.98502 16.9788 9.44877 16.5725L12.65 14.7188C12.8438 14.605 12.9413 14.4425 12.9413 14.215V9.51002L14.29 10.2825C14.4038 10.3475 14.4525 10.445 14.4525 10.575V14.15C14.4525 15.89 13.1038 17.2063 11.3013 17.2063ZM7.44877 13.6413L4.34501 11.8538C3.44501 11.3338 2.84377 10.2288 2.84377 9.15627C2.84377 7.90877 3.58877 6.78754 4.75127 6.31254V10.0175C4.75127 10.245 4.84877 10.4075 5.04377 10.5213L9.10626 12.8775L7.77376 13.6413C7.66001 13.7063 7.56252 13.7063 7.44877 13.6413ZM7.27002 16.3063C5.43377 16.3063 4.08502 14.925 4.08502 13.2188C4.08502 13.0888 4.10127 12.9588 4.11752 12.8288L7.31877 14.6813C7.51377 14.795 7.70877 14.795 7.90377 14.6813L11.9825 12.325V13.8688C11.9825 13.9988 11.9338 14.0963 11.82 14.1613L8.71627 15.9488C8.29377 16.1925 7.79002 16.3063 7.27002 16.3063ZM11.3013 18.1813C13.2675 18.1813 14.9088 16.7838 15.2825 14.9313C17.1025 14.46 18.2725 12.7538 18.2725 11.015C18.2725 9.87752 17.785 8.77252 16.9075 7.97627C16.9888 7.63502 17.0375 7.29377 17.0375 6.95252C17.0375 4.62877 15.1525 2.88877 12.975 2.88877C12.5363 2.88877 12.1138 2.95377 11.6913 3.10002C10.96 2.38502 9.95252 1.93002 8.84752 1.93002C6.88127 1.93002 5.24002 3.32752 4.86627 5.18002C3.04627 5.65127 1.87627 7.35752 1.87627 9.09627C1.87627 10.2338 2.36377 11.3388 3.24127 12.135C3.16002 12.4763 3.11127 12.8175 3.11127 13.1588C3.11127 15.4825 4.99627 17.2225 7.17377 17.2225C7.61252 17.2225 8.03502 17.1575 8.45752 17.0113C9.18877 17.7263 10.1963 18.1813 11.3013 18.1813Z"
        fill="currentColor"
      />
    </svg>
  );
}

function CursorProviderMark(): JSX.Element {
  return (
    <svg aria-hidden="true" fill="none" viewBox="0 0 20 20">
      <path
        d="M17.3686 5.39211L10.3629 1.34743C10.1379 1.21753 9.86033 1.21753 9.63542 1.34743L2.63008 5.39211C2.44098 5.5013 2.32422 5.70322 2.32422 5.92194V14.0781C2.32422 14.2964 2.44098 14.4987 2.63008 14.6079L9.63575 18.6526C9.86067 18.7825 10.1383 18.7825 10.3632 18.6526L17.3689 14.6079C17.558 14.4987 17.6747 14.2967 17.6747 14.0781V5.92194C17.6747 5.70356 17.5577 5.5013 17.3686 5.39211ZM16.9285 6.24886L10.1651 17.9629C10.1193 18.0417 9.99859 18.0096 9.99859 17.918V10.2482C9.99859 10.095 9.91659 9.95326 9.78376 9.87606L3.14135 6.0412C3.06249 5.99546 3.09459 5.87472 3.18613 5.87472H16.7133C16.9053 5.87472 17.0254 6.08282 16.9294 6.24936H16.9285V6.24886Z"
        fill="currentColor"
      />
    </svg>
  );
}

const PROVIDER_MARKS: readonly {
  id: string;
  label: string;
  Mark: () => JSX.Element;
}[] = [
  { id: 'claude', label: 'Claude Code', Mark: ClaudeProviderMark },
  { id: 'openai', label: 'Codex', Mark: OpenAiProviderMark },
  { id: 'cursor', label: 'Cursor', Mark: CursorProviderMark },
];

/*
 * The homepage subtitle already says to use your own subscriptions, so its
 * row only names the agents and notes that more are supported. Product
 * heroes keep the subscription framing.
 */
const PROVIDER_ROW_COPY = {
  subscription: { label: 'Bring your own subscription with', more: null },
  'works-with': { label: 'Works with', more: 'and more' },
} as const;

const PROVIDER_LIST_FORMAT = new Intl.ListFormat('en', {
  style: 'long',
  type: 'conjunction',
});

/** Identical provider marks in every download-first marketing hero. */
export function HomeAgentProviders({
  variant = 'subscription',
}: {
  variant?: keyof typeof PROVIDER_ROW_COPY;
}): JSX.Element {
  const copy = PROVIDER_ROW_COPY[variant];
  // Built from the marks, so the accessible name always lists what is shown.
  const providerNames = PROVIDER_MARKS.map(({ label }) => label);
  const groupLabel = `${copy.label} ${PROVIDER_LIST_FORMAT.format(
    copy.more === null ? providerNames : [...providerNames, 'more'],
  )}`;
  return (
    <div
      aria-label={groupLabel}
      className={styles.providers}
      data-testid="home-hero-providers"
      role="group"
    >
      <span className={styles.providersLabel}>{copy.label}</span>
      <span
        className={styles.providerOptions}
        data-testid="home-hero-provider-options"
      >
        <span className={styles.providerMarks}>
          {PROVIDER_MARKS.map(({ id, label, Mark }) => (
            <span
              aria-label={label}
              className={styles.providerMark}
              data-provider={id}
              key={id}
              role="img"
            >
              <Mark />
            </span>
          ))}
        </span>
        {copy.more !== null && (
          <span className={styles.providersMore}>{copy.more}</span>
        )}
      </span>
    </div>
  );
}

/**
 * Centered hero: announcement pill, headline and lede, the download actions
 * and provider row, then the framed desktop-app window on the tiled inverse
 * panel.
 */
export function HomeHero({
  defaultColorMode,
  nonce,
  heroDownload,
  mobileApps,
  headline = HOMEPAGE_HERO_HEADLINE_LINES,
  subtitle = HOME_HERO_SUBTITLE,
  sourceRepository = null,
}: {
  heroDownload?: HomeHeroDownload;
  mobileApps?: BrandWebMobileApps | null;
  nonce?: string;
  defaultColorMode?: 'light' | 'dark' | 'system';
  subtitle?: string;
  headline?: readonly string[];
  /** Renders the open-source announcement pill above the headline. */
  sourceRepository?: BrandSourceRepository | null;
}): JSX.Element {
  return (
    <section
      className={styles.hero}
      data-testid="unstoppable-code-landing-hero"
    >
      <div className={styles.heroIntro}>
        {sourceRepository !== null && (
          <a
            className={styles.announcement}
            data-dd-action-name="Open source repository (hero pill)"
            data-testid="home-announcement"
            href={sourceRepository.url}
            rel="noopener noreferrer"
            target="_blank"
          >
            <span className={styles.announcementBody}>
              {/* Only one variant is displayed per breakpoint, and
                  `display: none` keeps the other out of the accessibility
                  tree, so the link reads once. */}
              <span className={styles.announcementFull}>
                Our desktop and mobile apps are open source
              </span>
              <span className={styles.announcementShort}>Open source</span>
              <span className={styles.announcementCaretFrame}>
                <ForwardIcon
                  aria-hidden="true"
                  className={styles.announcementCaret}
                  size={16}
                />
              </span>
            </span>
          </a>
        )}
        <div className={styles.heroHeadline}>
          <h1>
            {headline.map((line) => (
              <span key={line}>{line}</span>
            ))}
          </h1>
          <p>{subtitle}</p>
        </div>
      </div>
      <div className={styles.actionBand} data-testid="home-action-band">
        <div className={styles.actionBandInner}>
          <div className={styles.actionBandPrimary}>
            <MarketingHeroActions
              heroDownload={heroDownload}
              mobileApps={mobileApps}
            />
          </div>
          <HomeAgentProviders variant="works-with" />
        </div>
      </div>
      <HomeHeroPreview nonce={nonce} defaultColorMode={defaultColorMode} />
    </section>
  );
}

/** The same framed app preview, including its theme-aware phone raster. */
export function HomeHeroPreview({
  nonce,
  defaultColorMode,
  placement = 'home',
}: {
  nonce?: string;
  defaultColorMode?: 'light' | 'dark' | 'system';
  placement?: 'home' | 'product';
}): JSX.Element {
  return (
    <HeroViewport
      className={`${styles.heroPanel}${placement === 'product' ? ` ${styles.productPreview}` : ''}`}
      raster={
        <PhoneHeroRaster nonce={nonce} defaultColorMode={defaultColorMode} />
      }
    >
      <div className={styles.heroStage}>
        <div aria-hidden="true" className={styles.heroPattern} />
        <div className={styles.heroWindow} data-testid="home-hero-app-window">
          <HomeHeroAppWindow />
        </div>
      </div>
    </HeroViewport>
  );
}

interface ScaleRow {
  id: keyof typeof WORK_FEATURE_COPY;
  /** Product capture floating on the row's tiled panel. */
  Mock: () => JSX.Element;
  /** Heading lines, one per array entry, exactly as the design breaks them. */
  headline: readonly string[];
  body: string;
  graphic?: ProductGraphicKind;
}

/** Explicit product-only copy/art overrides; the shared defaults stay intact. */
export type HomeFeatureOverrides = Partial<
  Record<
    ScaleRow['id'],
    Partial<Pick<ScaleRow, 'headline' | 'body' | 'graphic'>>
  >
>;

export function HomeFeatureRow({
  id,
  headline,
  body,
  visual,
  actions,
  heroDownload,
  mobileApps,
  visualSide = 'start',
}: {
  id: string;
  headline: readonly string[];
  body: string | readonly string[];
  visual: ReactNode;
  actions?: ReactNode;
  heroDownload?: HomeHeroDownload;
  mobileApps?: BrandWebMobileApps | null;
  visualSide?: 'start' | 'end';
}): JSX.Element {
  return (
    <article
      className={styles.scaleRow}
      data-visual-side={visualSide}
      data-home-feature={id}
    >
      <div aria-hidden="true" className={styles.scaleVisual}>
        {visual}
      </div>
      <div className={styles.scaleCopy}>
        <h3 className={id === 'mobile' ? styles.mobileFeatureTitle : undefined}>
          {id === 'mobile' ? (
            <span style={{ display: 'inline' }}>{headline.join(' ')}</span>
          ) : (
            headline.map((line, index) => (
              <span key={line}>
                {line}
                {index < headline.length - 1 ? ' ' : null}
              </span>
            ))
          )}
        </h3>
        {(typeof body === 'string' ? [body] : body).map((paragraph) => (
          <p key={paragraph}>{paragraph}</p>
        ))}
        {actions ?? (
          <MarketingFeatureDownload
            heroDownload={heroDownload}
            mobileApps={mobileApps}
          />
        )}
      </div>
    </article>
  );
}

const SCALE_ROWS: readonly ScaleRow[] = [
  {
    id: 'tools',
    Mock: ChatOrTerminalGraphic,
    headline: ['Chat or terminal, your call'],
    body: "Prefer the TUI? Switch any Claude chat to terminal mode and keep your hooks, status line, CLAUDE.md, and skills. Prefer a chat view? Switch back. It's the same session either way.",
  },
  {
    id: 'import',
    Mock: ImportGraphic,
    headline: ['Bring your setup with you'],
    body: 'Import your projects, chats, and memory from Claude Code and Codex. The skills and plugins you already use with Claude Code, Codex, and Cursor work as they are.',
  },
  {
    id: 'review',
    Mock: ReviewGraphic,
    headline: ['A second opinion before it ships'],
    body: 'Have Claude and Codex each review a change before it ships, and Autopilot fix what they find.',
  },
  {
    id: 'memory',
    Mock: ToolsGraphic,
    headline: ['Embedded tools for every agent'],
    body: 'Agents can open the built-in browser, take screenshots, run commands, and use the plugins you have connected. Chain those into a workflow, or let the agent reach for them as it works.',
  },
];

function HomeFeatureHeading({
  audience = 'code',
}: {
  audience?: 'code' | 'work';
}): JSX.Element {
  return (
    <h2 className={styles.sectionHeading} id="home-scale-heading">
      {(audience === 'work'
        ? ['The AI workspace built ', 'for your whole team']
        : HOME_FEATURE_HEADING_LINES
      ).map((line) => (
        <span key={line}>{line}</span>
      ))}
    </h2>
  );
}

function ScaleFeatureRow({
  row: { id, Mock, headline, body, graphic },
  visualSide,
  heroDownload,
  mobileApps,
}: {
  row: ScaleRow;
  visualSide: 'start' | 'end';
  heroDownload?: HomeHeroDownload;
  mobileApps?: BrandWebMobileApps | null;
}): JSX.Element {
  return (
    <HomeFeatureRow
      id={id}
      headline={headline}
      body={body}
      visualSide={visualSide}
      heroDownload={heroDownload}
      mobileApps={mobileApps}
      visual={
        graphic ? (
          <MarketingFeatureGraphic kind={graphic} />
        ) : (
          <div className={styles.scaleMock}>
            <Mock />
          </div>
        )
      }
    />
  );
}

/**
 * "Less to keep in your head" (Figma 57:28492): feature rows
 * alternating a tiled panel with a product capture and a hairline-topped text
 * column.
 */
function HomeScaleSection({
  heroDownload,
  mobileApps,
  leadingFeature,
  showHeading = true,
  startIndex = 0,
}: {
  heroDownload?: HomeHeroDownload;
  mobileApps?: BrandWebMobileApps | null;
  leadingFeature?: 'tools';
  showHeading?: boolean;
  startIndex?: number;
}): JSX.Element {
  const defaultRows = HOME_FEATURE_ORDER.flatMap((id) =>
    SCALE_ROWS.filter((row) => row.id === id),
  );
  const rows = leadingFeature
    ? [
        ...defaultRows.filter((row) => row.id === leadingFeature),
        ...defaultRows.filter((row) => row.id !== leadingFeature),
      ]
    : defaultRows;
  return (
    <section
      aria-labelledby={showHeading ? 'home-scale-heading' : undefined}
      aria-label={showHeading ? undefined : 'More features'}
      className={styles.section}
      data-testid="home-scale-section"
    >
      {showHeading && <HomeFeatureHeading />}
      <div className={styles.scaleRows}>
        {rows.map((row, index) => (
          <ScaleFeatureRow
            row={row}
            visualSide={(startIndex + index) % 2 === 0 ? 'start' : 'end'}
            key={row.id}
            heroDownload={heroDownload}
            mobileApps={mobileApps}
          />
        ))}
      </div>
    </section>
  );
}

interface FrontierCard {
  id: string;
  title: string;
  body: string;
  /** Capture that floats over the card on hover (Figma 64:31817). */
  graphic?: () => JSX.Element;
  /** The work page keeps its own capture where the code card's differs. */
  workGraphic?: () => JSX.Element;
}

function AgentsGraphic(): JSX.Element {
  return (
    <div
      className={styles.featureProviderMarks}
      data-testid="agent-provider-graphic"
    >
      <div className={styles.featureProviderLogos} data-agent-row>
        {PROVIDER_MARKS.map(({ id, Mark }) => (
          <span data-provider={id} key={id}>
            <Mark />
          </span>
        ))}
      </div>
      <MarketingConnectorLogos />
    </div>
  );
}

function AutomationGraphic(): JSX.Element {
  return (
    <div className={styles.automationFlow} data-testid="bug-triage-flow">
      <div className={styles.automationCanvas}>
        <svg
          aria-hidden="true"
          className={styles.automationConnectors}
          fill="none"
          preserveAspectRatio="none"
          viewBox="0 0 488 104"
        >
          <path d="M39 52H127" />
          <path
            data-flow-branch="codex"
            d="M127 52H158Q168 52 168 42V28Q168 18 178 18H221"
          />
          <path
            data-flow-branch="cursor"
            d="M127 52H158Q168 52 168 62V76Q168 86 178 86H221"
          />
          <path
            data-flow-branch="merge-codex"
            d="M221 18H260Q270 18 270 28V42Q270 52 280 52H332"
          />
          <path
            data-flow-branch="merge-cursor"
            d="M221 86H260Q270 86 270 76V62Q270 52 280 52H332"
          />
          <path d="M332 52H443" />
        </svg>
        <div
          className={`${styles.automationNode} text-xs`}
          data-flow-node="daily"
        >
          <AutomationsIcon data-flow-icon="timer" size={16} />
          <span>Daily</span>
        </div>
        <div
          className={`${styles.automationNode} text-xs`}
          data-flow-node="triage"
        >
          <ClaudeIcon data-flow-icon="claude" size={16} />
          <span>Triage</span>
        </div>
        <div
          className={`${styles.automationNode} text-xs`}
          data-flow-node="fix-codex"
        >
          <CodexIcon data-flow-icon="codex" size={16} />
          <span>Fix bug</span>
        </div>
        <div
          className={`${styles.automationNode} text-xs`}
          data-flow-node="fix-cursor"
        >
          <CursorIcon data-flow-icon="cursor" size={16} />
          <span>Fix bug</span>
        </div>
        <div
          className={`${styles.automationNode} text-xs`}
          data-flow-node="synthesize"
        >
          <ClaudeIcon data-flow-icon="claude" size={16} />
          <span>Synthesize</span>
        </div>
        <div
          className={`${styles.automationNode} text-xs`}
          data-flow-node="ticket"
        >
          <CodeBracketsIcon data-flow-icon="script" size={16} />
          <span>Run tests</span>
        </div>
      </div>
    </div>
  );
}

function ImportGraphic(): JSX.Element {
  return (
    <div className={styles.importPreview} data-testid="import-history-preview">
      <div className={styles.importDiagram}>
        <svg
          className={styles.importConnectors}
          viewBox="0 0 318 270"
          fill="none"
          aria-hidden="true"
        >
          <path data-import-source="claude" d="M53 80C53 126 159 114 159 164" />
          <path data-import-source="codex" d="M159 80V164" />
          <path
            data-import-source="cursor"
            d="M265 80C265 126 159 114 159 164"
          />
        </svg>
        <div className={styles.importSources}>
          <span data-import-provider="claude">
            <span className={styles.importClaudeMark}>
              <ClaudeProviderMark size={80} />
            </span>
          </span>
          <span data-import-provider="codex">
            <span className={styles.importProviderMark}>
              <CodexIcon size="100%" />
            </span>
          </span>
          <span data-import-provider="cursor">
            <span className={styles.importProviderMark}>
              <CursorIcon size="100%" />
            </span>
          </span>
        </div>
        <div
          className={styles.importDestination}
          data-import-destination="unstoppable"
        >
          <UnstoppableStripedMark
            data-testid="unstoppable-striped-mark"
            width={96}
            height={96}
          />
        </div>
      </div>
    </div>
  );
}

const TOOL_AGENTS = {
  claude: { id: 'claude', label: 'Claude Code', Icon: ClaudeIcon },
  codex: { id: 'codex', label: 'Codex', Icon: CodexIcon },
  cursor: { id: 'cursor', label: 'Cursor', Icon: CursorIcon },
} as const;

const WORK_TOOL_AGENTS = {
  claude: { ...TOOL_AGENTS.claude, label: 'Claude' },
  codex: TOOL_AGENTS.cursor,
  cursor: { id: 'chatgpt', label: 'ChatGPT', Icon: CodexIcon },
} as const;

const TOOL_APPLETS = [
  { kind: 'editor', x: 200, y: 48, turn: -5 },
  { kind: 'browser', x: 290, y: 74, turn: 6 },
  { kind: 'terminal', provider: 'claude', x: 338, y: 141, turn: -4 },
  { kind: 'editor', x: 321, y: 216, turn: 8 },
  { kind: 'browser', x: 248, y: 265, turn: -5 },
  { kind: 'terminal', provider: 'codex', x: 152, y: 265, turn: 5 },
  { kind: 'browser', x: 79, y: 216, turn: -7 },
  { kind: 'editor', x: 62, y: 141, turn: 4 },
  { kind: 'terminal', provider: 'cursor', x: 110, y: 74, turn: -8 },
] as const;

/**
 * Server and browser `Math.atan2`/`Math.hypot` can differ in the last digits,
 * so the vortex transforms are rounded to a fixed precision to hydrate stably.
 */
const roundTransformValue = (value: number): number => Number(value.toFixed(3));

const TOOL_VORTEX_TRANSFORMS = TOOL_APPLETS.map(({ x, y }) => {
  const angle = roundTransformValue(
    (Math.atan2(y - 160, x - 200) * 180) / Math.PI,
  );
  const scale = roundTransformValue(Math.hypot(x - 200, y - 160) / 140);
  return `translate(200 160) rotate(${angle}) scale(${scale}) translate(-200 -160)`;
});

/** Each tapered spiral begins beneath an applet and collapses into the hub. */
function ToolsGraphic({
  audience = 'code',
}: {
  audience?: 'code' | 'work';
} = {}): JSX.Element {
  return (
    <div className={styles.toolsPreview} data-testid="built-in-tools-preview">
      <svg
        className={styles.toolVortex}
        data-testid="tool-cloud-vortex"
        viewBox="0 0 400 320"
        fill="none"
        aria-hidden="true"
      >
        {TOOL_VORTEX_TRANSFORMS.map((transform, index) => (
          <path
            key={index}
            data-vortex-cloud={index}
            data-vortex-target="200 160"
            transform={transform}
            d="M340 160 L349 160 C345.9 165.8 337.8 184.8 330.5 195 C323.1 205.1 314.1 213.8 305 220.6 C296 227.5 285.8 232.7 276.2 236.2 C266.5 239.7 256.4 241.3 247.2 241.7 C238 242.1 228.9 240.6 221 238.4 C213.1 236.2 205.9 232.4 200 228.3 C194.1 224.1 189.2 218.9 185.6 213.7 C182 208.6 179.6 202.8 178.3 197.5 C177 192.3 177.1 186.8 177.8 182.2 C178.5 177.6 180.5 173.3 182.7 170 C184.9 166.7 188.2 164.1 191 162.4 C193.9 160.7 198.5 160.4 200 160 C198.9 160.3 195.7 160.5 193.4 161.8 C191.2 163.1 188.3 165.1 186.4 167.8 C184.5 170.6 182.7 174.1 182 178 C181.3 181.9 181.1 186.5 182.1 191 C183.1 195.6 184.9 200.6 187.9 205.1 C190.9 209.6 195 214.2 200 217.9 C205 221.6 211.2 225 218 227.1 C224.8 229.2 232.6 230.6 240.7 230.4 C248.7 230.2 257.6 229 266.1 226.1 C274.5 223.1 283.5 218.8 291.6 212.9 C299.6 207 307.7 199.4 314.2 190.6 C320.8 181.8 328.2 165.1 331 160 Z"
          />
        ))}
      </svg>
      {TOOL_APPLETS.map((applet, index) => {
        const { kind, x, y, turn } = applet;
        const provider = 'provider' in applet ? applet.provider : undefined;
        const agent = provider
          ? (audience === 'work' ? WORK_TOOL_AGENTS : TOOL_AGENTS)[provider]
          : undefined;
        return (
          <div
            className={styles.toolPanel}
            data-tool-panel={kind}
            data-tool-instance={index}
            data-tool-provider={agent?.id}
            key={index}
            style={{
              left: x - 54,
              top: y - 37,
              transform: `rotate(${turn}deg) scale(0.75)`,
            }}
          >
            <div className={styles.toolPanelHeader}>
              {kind === 'browser' ? (
                <>
                  <GlobeIcon size={12} />
                  <span>localhost:3000</span>
                </>
              ) : agent ? (
                <>
                  <TerminalIcon size={12} />
                  <code>{agent.label}</code>
                </>
              ) : (
                <>
                  <CodeBracketsIcon size={12} />
                  <code>const app = 1;</code>
                </>
              )}
            </div>
            {kind === 'browser' ? (
              <div className={styles.browserPreview}>
                <div className={styles.browserAddress}>
                  <span />
                </div>
                <div className={styles.browserCanvas}>
                  <span />
                  <span />
                </div>
              </div>
            ) : agent ? (
              <div className={styles.terminalPreview}>
                <span
                  className={styles.toolAgentTui}
                  data-tool-prompt={agent.label}
                >
                  <agent.Icon size={12} />
                  <i />
                </span>
                <span />
                <span />
              </div>
            ) : (
              <div className={styles.editorPreview}>
                {[0, 1, 2].map((line) => (
                  <span key={line}>
                    <i />
                    <b />
                  </span>
                ))}
              </div>
            )}
          </div>
        );
      })}
      <div className={styles.toolHub} data-testid="tool-cloud-hub">
        <UnstoppableStripedMark width={64} height={64} />
      </div>
    </div>
  );
}

function WorkToolsGraphic(): JSX.Element {
  return <ToolsGraphic audience="work" />;
}

function ParallelGraphic(): JSX.Element {
  return (
    <div className={styles.frontierStack}>
      <ParallelPreview />
    </div>
  );
}

function GovernanceGraphic(): JSX.Element {
  return (
    <div className={styles.frontierDashboard}>
      <HomeDashboardMock />
    </div>
  );
}

function QuietGraphic(): JSX.Element {
  return (
    <div className={styles.frontierStack}>
      <QuietPreview />
    </div>
  );
}

/** One session, two views: the chat view beside Claude Code's own TUI. */
function ChatOrTerminalGraphic(): JSX.Element {
  return (
    <div
      aria-hidden="true"
      className={styles.dualPreview}
      data-testid="chat-or-terminal-preview"
    >
      <div className={styles.dualPane} data-view="chat">
        <p className={styles.dualLabel}>Chat view</p>
        <p className={styles.dualUser}>Why does the theme flash on load?</p>
        <p className={styles.dualReply}>
          The theme is read after first paint. I moved it into the document
          head.
        </p>
        <p className={styles.dualFile}>
          <span>theme.ts</span>
          <span className={styles.dualAdded}>+24</span>
          <span className={styles.dualRemoved}>−8</span>
        </p>
      </div>
      <div className={styles.dualPane} data-view="terminal">
        <p className={styles.dualLabel}>
          <TerminalIcon size={12} />
          Terminal mode
        </p>
        <p className={styles.dualPrompt}>
          &gt; Why does the theme flash on load?
        </p>
        <p className={styles.dualReply}>
          ● The theme is read after first paint. I moved it into the document
          head.
        </p>
        <p>
          ● Update(theme.ts) <span className={styles.dualAdded}>+24</span>{' '}
          <span className={styles.dualRemoved}>−8</span>
        </p>
        <p className={styles.dualStatus}>hooks · CLAUDE.md · skills</p>
      </div>
    </div>
  );
}

function ReviewGraphic(): JSX.Element {
  return (
    <div className={styles.frontierStack}>
      <ReviewPreview />
    </div>
  );
}

const FRONTIER_CARDS: readonly FrontierCard[] = [
  {
    id: 'parallel',
    title: 'Every agent, on your subscription',
    body: 'Run Claude Code, Codex, and Cursor on the plans you already pay for. Pick the agent for each task without changing tools.',
    graphic: AgentsGraphic,
  },
  {
    id: 'tools',
    title: 'As many as you need, in parallel',
    body: 'Each task gets its own worktree, terminal, and browser, grouped by repo. Quit or reboot and the list comes back.',
    graphic: ParallelGraphic,
  },
  {
    id: 'automations',
    title: 'Pipelines on a schedule',
    body: 'Chain prompts and scripts across agents, and start them on a schedule or a hook.',
    graphic: AutomationGraphic,
  },
  {
    id: 'review',
    title: "Quiet until it's your turn",
    body: 'Agents work in the background and the app stays muted. When one needs an approval, an answer, or a review, it lights up so you know where to look.',
    graphic: QuietGraphic,
    workGraphic: GovernanceGraphic,
  },
];

/** The homepage's feature-card styling, with the former /code slideshow copy. */
export function HomeFrontierSection({
  audience = 'code',
}: {
  audience?: 'code' | 'work';
}): JSX.Element {
  const cards = FRONTIER_CARDS.map((card, index) =>
    audience === 'work'
      ? {
          ...card,
          ...WORK_FRONTIER_COPY[index],
          graphic: card.workGraphic ?? card.graphic,
        }
      : card,
  );
  return (
    <FrontierInteractions className={styles.section}>
      <h2 className={styles.sectionHeading} id="home-frontier-heading">
        {audience === 'work'
          ? 'Scale a team of AI agents in 4 steps'
          : 'What it takes to run agents at scale'}
      </h2>
      <div className={styles.frontierCards}>
        {cards.map(({ id, title, body, graphic: Graphic }, index) => (
          <article
            className={styles.frontierCard}
            data-frontier-card={id}
            key={id}
          >
            <div aria-hidden="true" className={styles.frontierSurface}>
              <div className={styles.frontierPattern} />
            </div>
            {Graphic !== undefined && (
              <div
                aria-hidden="true"
                className={styles.frontierGraphic}
                data-testid="frontier-panel-graphic"
              >
                <Graphic />
              </div>
            )}
            <div className={styles.frontierCopy}>
              <h3 className={`${styles.frontierTitle} font-bold`}>
                {audience === 'work' ? `${index + 1}. ` : ''}
                {title}
              </h3>
              <p className="text-m">{body}</p>
            </div>
          </article>
        ))}
      </div>
      <p className={`${styles.integrationAttribution} text-xs`}>
        Google Drive and Gmail are trademarks of Google LLC. Jira and the Jira
        logo are trademarks of Atlassian. Integration doesn&apos;t imply
        endorsement.
      </p>
    </FrontierInteractions>
  );
}

type HomeMobileFeatureProps = {
  heroDownload?: HomeHeroDownload;
  mobileApps?: BrandWebMobileApps | null;
  body?: string;
  visualSide?: 'start' | 'end';
  actions?: ReactNode;
  visual?: ReactNode;
};

export function HomeMobileSection(props: HomeMobileFeatureProps): JSX.Element {
  return (
    <section
      className={styles.section}
      aria-label="Mobile app"
      data-testid="home-mobile-section"
    >
      <HomeMobileFeature {...props} />
    </section>
  );
}

function HomeMobileFeature({
  heroDownload,
  mobileApps,
  body = "Step away without wondering what's stuck. Remote Control brings your workspace to the web and your chats to your phone, so you can answer an agent from anywhere. Turn on activity sharing to get a push when one needs you. Your computer needs to stay on.",
  visualSide = SCALE_ROWS.length % 2 === 0 ? 'start' : 'end',
  actions,
  visual,
}: HomeMobileFeatureProps): JSX.Element {
  return (
    <HomeFeatureRow
      id="mobile"
      visualSide={visualSide}
      heroDownload={heroDownload}
      mobileApps={mobileApps}
      headline={['Respond on the go']}
      body={body}
      visual={
        visual ?? (
          <div
            className={styles.mobileFeaturePreview}
            data-testid="mobile-app-preview"
          >
            <Image
              alt="Phone chat with an options menu, message timestamp, three agent status updates, and a merged PR #128426 badge"
              height={1303}
              width={1207}
              sizes="(max-width: 639px) 320px, 640px"
              src={MOBILE_MERGE_PREVIEW_SRC}
              unoptimized={MARKETING_IMAGES_UNOPTIMIZED}
            />
          </div>
        )
      }
      actions={
        actions ?? (
          <div className={styles.mobileStoreBadges}>
            <a
              href={mobileApps?.appStoreUrl || DOWNLOAD_URL}
              data-dd-action-name="Download on the App Store"
              rel="noopener noreferrer"
              target="_blank"
            >
              <Image
                alt="Download on the App Store"
                height={48}
                src="/store-badges/apple-app-store.svg"
                width={144}
              />
            </a>
            <a
              href={mobileApps?.playStoreUrl || DOWNLOAD_URL}
              data-dd-action-name="Get it on Google Play"
              rel="noopener noreferrer"
              target="_blank"
            >
              <Image
                alt="Get it on Google Play"
                height={55}
                src="/store-badges/google-play.png"
                width={185}
              />
            </a>
          </div>
        )
      }
    />
  );
}

/**
 * "Built from the ground up for agentic coding" (Figma 57:29268): inverse band
 * with the tile pattern fading out beneath the heading.
 */
const COMPARISON_COMPETITORS = ['Cursor', 'Orca', 'Conductor'] as const;

/**
 * One comparison glyph. The state and any qualification are real (visually
 * hidden) cell text, read with the cell's row and column headers; the icon is
 * decorative. Qualified results also expose a native keyboard/touch disclosure.
 */
function CompareMark({
  value,
  note,
}: {
  value: ComparisonValue;
  note?: string;
}): JSX.Element {
  const label =
    value === true
      ? 'Yes'
      : value === 'partial'
        ? 'Partial'
        : value === 'unknown'
          ? 'Unknown'
          : 'No';
  const Mark = note ? 'summary' : 'span';
  const mark = (
    <Mark
      title={note ?? label}
      className={`${styles.compareMark} ${note ? 'focus-ring' : ''}`}
      data-value={
        value === true
          ? 'yes'
          : value === 'partial'
            ? 'partial'
            : value === 'unknown'
              ? 'unknown'
              : 'no'
      }
    >
      <span aria-hidden="true" className={styles.compareMarkIcon}>
        {value === true ? (
          <CheckIcon size={18} />
        ) : (
          <CloseMediumIcon size={18} />
        )}
      </span>
      <span className={styles.visuallyHidden}>
        {note ? `${label}. ${note}` : label}
      </span>
    </Mark>
  );
  return note ? (
    <details className={styles.compareDisclosure}>
      {mark}
      <span
        aria-hidden="true"
        className={styles.compareNote}
        data-testid="comparison-note"
      >
        {note}
      </span>
    </details>
  ) : (
    mark
  );
}

/** Shared comparison rows in the homepage's own styling. */
export function HomeCompareSection({
  mode = 'code',
  productName = 'this workspace',
  heading,
}: {
  mode?: 'code' | 'work';
  productName?: string;
  heading?: string;
}): JSX.Element {
  const products = [
    productName,
    ...(mode === 'work'
      ? ['ChatGPT', 'Claude Cowork']
      : COMPARISON_COMPETITORS),
  ];
  const rows = mode === 'work' ? WORK_COMPARISON_ROWS : COMPARISON_ROWS;
  return (
    <section
      aria-labelledby="home-compare-heading"
      className={styles.section}
      data-testid="home-compare-section"
    >
      <h2 className={styles.sectionHeading} id="home-compare-heading">
        {heading ?? `Compare ${productName} to other leading orchestrators`}
      </h2>
      <ComparisonScroller className={`${styles.compareScroller} focus-ring`}>
        <table className={styles.compareTable}>
          <caption className={styles.visuallyHidden}>
            {`Feature comparison between ${products.join(', ')}`}
          </caption>
          <thead>
            <tr>
              <th scope="col">
                <span className={styles.visuallyHidden}>Capability</span>
              </th>
              {products.map((product, index) => (
                <th
                  data-brand={index === 0 ? 'true' : undefined}
                  key={product}
                  scope="col"
                >
                  {product}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {rows.map((row) => (
              <tr key={row.label}>
                <th scope="row">{row.label}</th>
                {row.values.map((value, index) => (
                  <td key={`${row.label}-${products[index]}`}>
                    {row.cellText?.[index] ? (
                      <span
                        className={styles.compareCellText}
                        title={row.notes?.[index]}
                      >
                        {row.cellText[index]}
                        {row.notes?.[index] && (
                          <span className={styles.visuallyHidden}>
                            {`. ${row.notes[index]}`}
                          </span>
                        )}
                      </span>
                    ) : (
                      <CompareMark value={value} note={row.notes?.[index]} />
                    )}
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </ComparisonScroller>
      <p className={styles.compareFootnote}>
        Comparison as of{' '}
        {mode === 'work' ? WORK_COMPARISON_VERIFIED_ON : COMPARISON_VERIFIED_ON}
        , based on each product’s publicly documented capabilities.
      </p>
    </section>
  );
}

/**
 * One FAQ row. `armed` flips on the first toggle so the closing animation
 * only ever plays after a real open, never on page load.
 */
/** "Frequently asked questions": the shared FAQ in the homepage's own styling. */
export function HomeFaqSection({
  items,
  title = 'FAQs',
  productName = 'this workspace',
}: {
  productName?: string;
  items?: readonly { question: string; answer: string }[];
  title?: string;
}): JSX.Element {
  return (
    <section
      aria-labelledby="home-faq-heading"
      className={`${styles.section} ${styles.faqSection}`}
      data-testid="home-faq-section"
    >
      <div className={styles.faqLayout}>
        <h2 className={styles.sectionHeading} id="home-faq-heading">
          {title}
        </h2>
        <div className={styles.faqList}>
          {(items ?? faqItems(productName)).map(({ question, answer }) => (
            <FaqItem answer={answer} key={question} question={question} />
          ))}
        </div>
      </div>
    </section>
  );
}

export function HomeDevelopersSection({
  heroDownload,
  mobileApps,
  demoUrl,
  headline,
}: {
  headline?: string;
  heroDownload?: HomeHeroDownload;
  mobileApps?: BrandWebMobileApps | null;
  demoUrl?: string | null;
}): JSX.Element {
  return (
    <section
      aria-labelledby="home-developers-heading"
      className={styles.developers}
      data-testid="home-developers-section"
    >
      <div aria-hidden="true" className={styles.developersPattern} />
      <h2 className={styles.sectionHeading} id="home-developers-heading">
        {demoUrl
          ? 'Earn rev share when you join our partner program'
          : (headline ?? 'Run more agents. Think about them less.')
              .split(/(?<=\.) /)
              .map((sentence) => <span key={sentence}>{sentence} </span>)}
      </h2>
      <div className={styles.developersActions}>
        {demoUrl ? (
          <a
            className={`${styles.downloadButton} ${styles.agencyDemoButton}`}
            href={demoUrl}
            target="_blank"
            rel="noopener noreferrer"
          >
            Book a demo
          </a>
        ) : (
          <MarketingHeroActions
            demoUrl={demoUrl}
            heroDownload={heroDownload}
            mobileApps={mobileApps}
            placement="closing"
          />
        )}
      </div>
    </section>
  );
}

function HomePrivacySection({
  visualSide,
  sourceRepository,
}: {
  visualSide: 'start' | 'end';
  sourceRepository?: BrandSourceRepository | null;
}): JSX.Element {
  return (
    <section
      aria-label={PRIVACY_HEADLINE}
      className={styles.section}
      data-testid="home-privacy-section"
    >
      <HomePrivacyFeature
        visualSide={visualSide}
        sourceRepository={sourceRepository}
      />
    </section>
  );
}

function HomePrivacyFeature({
  visualSide = 'start',
  body = PRIVACY_SUBTITLE,
  sourceRepository = null,
}: {
  visualSide?: 'start' | 'end';
  body?: string;
  /** Adds a "Read the source" link: open source backs the privacy claim. */
  sourceRepository?: BrandSourceRepository | null;
}): JSX.Element {
  return (
    <HomeFeatureRow
      id="privacy"
      headline={[PRIVACY_HEADLINE]}
      body={body}
      visualSide={visualSide}
      visual={<MarketingFeatureGraphic kind="privacy" />}
      actions={
        <div className={styles.demoLinks}>
          <Link
            className={`${styles.demoLink} focus-ring`}
            href="/products/privacy"
            prefetch={false}
          >
            Explore privacy <ForwardIcon aria-hidden="true" size={16} />
          </Link>
          {sourceRepository !== null && (
            <a
              className={`${styles.demoLink} focus-ring`}
              data-dd-action-name="Open source repository (privacy)"
              href={sourceRepository.url}
              rel="noopener noreferrer"
              target="_blank"
            >
              Read the source <ForwardIcon aria-hidden="true" size={16} />
            </a>
          )}
        </div>
      }
    />
  );
}

/** The final feature row leads into comparison, reusing its graphic and download UI. */
function HomeFactorySection({
  heroDownload,
  mobileApps,
  visualSide,
}: {
  heroDownload?: HomeHeroDownload;
  mobileApps?: BrandWebMobileApps | null;
  visualSide: 'start' | 'end';
}): JSX.Element {
  return (
    <section
      aria-label="Setup"
      className={styles.section}
      data-testid="home-factory-section"
    >
      <HomeFactoryFeature
        heroDownload={heroDownload}
        mobileApps={mobileApps}
        visualSide={visualSide}
      />
    </section>
  );
}

function HomeFactoryFeature({
  heroDownload,
  mobileApps,
  visualSide = SCALE_ROWS.length % 2 === 0 ? 'end' : 'start',
}: {
  heroDownload?: HomeHeroDownload;
  mobileApps?: BrandWebMobileApps | null;
  visualSide?: 'start' | 'end';
}): JSX.Element {
  return (
    <HomeFeatureRow
      id="ship"
      headline={['An app shaped around how you work']}
      body="Tell the built-in assistant how you handle triage, planning, and reviews. It builds the skills, pipelines, and schedules to match."
      visualSide={visualSide}
      heroDownload={heroDownload}
      mobileApps={mobileApps}
      visual={
        <div className={styles.scaleMock}>
          <HomeDigestMock />
        </div>
      }
    />
  );
}

export function OrderedHomeFeature({
  id,
  visualSide,
  heroDownload,
  mobileApps,
  audience = 'code',
  overrides,
  sourceRepository,
}: {
  id: HomeFeatureId;
  visualSide: 'start' | 'end';
  heroDownload?: HomeHeroDownload;
  mobileApps?: BrandWebMobileApps | null;
  audience?: 'code' | 'work';
  overrides?: HomeFeatureOverrides;
  sourceRepository?: BrandSourceRepository | null;
}): JSX.Element {
  const row = SCALE_ROWS.find((candidate) => candidate.id === id);
  if (row)
    return (
      <ScaleFeatureRow
        row={{
          ...(audience === 'work'
            ? {
                ...row,
                ...WORK_FEATURE_COPY[row.id],
                Mock:
                  row.id === 'tools'
                    ? WorkToolsGraphic
                    : row.id === 'memory'
                      ? HomeFeedMock
                      : row.Mock,
              }
            : row),
          ...overrides?.[row.id],
        }}
        visualSide={visualSide}
        heroDownload={heroDownload}
        mobileApps={mobileApps}
      />
    );
  switch (id) {
    case 'mobile':
      return (
        <div data-testid="home-mobile-section">
          <HomeMobileFeature
            visualSide={visualSide}
            heroDownload={heroDownload}
            mobileApps={mobileApps}
            body={audience === 'work' ? WORK_MOBILE_BODY : undefined}
          />
        </div>
      );
    case 'privacy':
      return (
        <div data-testid="home-privacy-section">
          <HomePrivacyFeature
            visualSide={visualSide}
            body={
              audience === 'work'
                ? 'We don’t collect your conversations by default, and we don’t sell your personal information. Activity sharing is optional and off by default.'
                : undefined
            }
            sourceRepository={sourceRepository}
          />
        </div>
      );
    case 'ship':
      return (
        <div data-testid="home-factory-section">
          <HomeFactoryFeature
            visualSide={visualSide}
            heroDownload={heroDownload}
            mobileApps={mobileApps}
          />
        </div>
      );
    default:
      throw new Error(`Missing homepage feature ${id}`);
  }
}

/** Shared verbatim features; focused products may lead with a relevant row. */
export function HomeFeatureSections({
  heroDownload,
  mobileApps,
  leadingFeature,
  featureOrder,
  showHeading = true,
  startIndex = 0,
  audience = 'code',
  overrides,
  sourceRepository,
}: {
  heroDownload?: HomeHeroDownload;
  mobileApps?: BrandWebMobileApps | null;
  leadingFeature?: 'tools';
  featureOrder?: readonly HomeFeatureId[];
  showHeading?: boolean;
  startIndex?: number;
  audience?: 'code' | 'work';
  overrides?: HomeFeatureOverrides;
  /** Links the privacy row to the source. Never forwarded to `work` rows. */
  sourceRepository?: BrandSourceRepository | null;
}): JSX.Element {
  if (audience === 'work') {
    return (
      <section
        className={styles.section}
        data-testid="home-scale-section"
        aria-labelledby="home-scale-heading"
      >
        <HomeFeatureHeading audience="work" />
        <div className={styles.scaleRows}>
          {WORK_FEATURE_ORDER.map((id, index) => {
            const visualSide = index % 2 === 0 ? 'start' : 'end';
            if (id === 'sheets-slides' || id === 'talk-to-data') {
              const copy = WORK_DELIVERABLE_FEATURES[id];
              return (
                <HomeFeatureRow
                  key={id}
                  id={id}
                  headline={copy.headline}
                  body={copy.body}
                  visualSide={visualSide}
                  heroDownload={heroDownload}
                  mobileApps={mobileApps}
                  visual={<MarketingFeatureGraphic kind={copy.graphic} />}
                />
              );
            }
            return (
              <OrderedHomeFeature
                key={id}
                id={id}
                visualSide={visualSide}
                heroDownload={heroDownload}
                mobileApps={mobileApps}
                audience="work"
              />
            );
          })}
        </div>
      </section>
    );
  }
  if (featureOrder || overrides) {
    return (
      <section
        className={styles.section}
        data-testid="home-scale-section"
        aria-labelledby={showHeading ? 'home-scale-heading' : undefined}
        aria-label={showHeading ? undefined : 'More features'}
      >
        {showHeading && <HomeFeatureHeading />}
        <div className={styles.scaleRows}>
          {(featureOrder ?? HOME_FEATURE_ORDER).map((id, index) => (
            <OrderedHomeFeature
              key={id}
              id={id}
              visualSide={(startIndex + index) % 2 === 0 ? 'start' : 'end'}
              heroDownload={heroDownload}
              mobileApps={mobileApps}
              overrides={overrides}
              sourceRepository={sourceRepository}
            />
          ))}
        </div>
      </section>
    );
  }
  return (
    <>
      <HomeScaleSection
        heroDownload={heroDownload}
        mobileApps={mobileApps}
        leadingFeature={leadingFeature}
        showHeading={showHeading}
        startIndex={startIndex}
      />
      <HomeMobileSection
        heroDownload={heroDownload}
        mobileApps={mobileApps}
        visualSide={
          (startIndex + SCALE_ROWS.length) % 2 === 0 ? 'start' : 'end'
        }
      />
      <HomePrivacySection
        visualSide={
          (startIndex + SCALE_ROWS.length + 1) % 2 === 0 ? 'start' : 'end'
        }
        sourceRepository={sourceRepository}
      />
      <HomeFactorySection
        heroDownload={heroDownload}
        mobileApps={mobileApps}
        visualSide={
          (startIndex + SCALE_ROWS.length + 2) % 2 === 0 ? 'start' : 'end'
        }
      />
    </>
  );
}
