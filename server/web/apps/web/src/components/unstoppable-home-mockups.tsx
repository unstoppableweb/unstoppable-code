import { ORCHESTRATOR_LABEL } from '@canopy/protocol/ui-labels';
import type { JSX } from 'react';
import {
  BarChart4BarsIcon,
  BranchIcon,
  BuildingIcon,
  DocumentIcon,
  FeedIcon,
  Users,
} from '@canopy/ui-shared/icons/AppIcons';
import { MarketingPhotoAvatar } from './marketing-photo-avatar';
import styles from './unstoppable-home-mockups.module.css';

/**
 * Static product mockups shown inside the homepage power-user feature
 * tiles (Figma 57:28694 organization dashboard, 57:28997 team feed,
 * 57:29501 digest). They are decorative captures of the hosted app, so every
 * root is `aria-hidden` and nothing inside is focusable. Text, numbers, and
 * truncations are reproduced verbatim from the design.
 */

/**
 * Organization avatar from the dashboard capture (Figma `Frame 496`). Also
 * used by the hero app window as the project mark, so the two captures show
 * the same team.
 */
export { DotsGlyph } from './marketing-hero-composer-toolbar';
import { DotsGlyph } from './marketing-hero-composer-toolbar';

export function LukonLogo({ className }: { className?: string }): JSX.Element {
  return (
    <svg
      aria-hidden="true"
      className={className ?? styles.orgLogo}
      viewBox="0 0 36 36"
    >
      <rect width="36" height="36" rx="8" fill="currentColor" />
      <g className={styles.orgLogoInk}>
        <path d="M5 6.5H7.15926V11.7489H10.5292V13.4637H5V6.5Z" />
        <path d="M14.9971 6.5H17.1516V10.6516C17.1516 11.0633 17.0865 11.4528 16.9562 11.8201C16.8291 12.1843 16.6273 12.5042 16.3508 12.7797C16.0776 13.052 15.79 13.2436 15.4881 13.3544C15.0686 13.5096 14.565 13.5872 13.9771 13.5872C13.6371 13.5872 13.2653 13.5634 12.8617 13.5159C12.4613 13.4684 12.126 13.375 11.8559 13.2357C11.5858 13.0932 11.338 12.8921 11.1124 12.6324C10.8899 12.3727 10.7374 12.1051 10.6548 11.8296C10.5213 11.3863 10.4546 10.9936 10.4546 10.6516V6.5H12.6091V10.7514C12.6091 11.1314 12.7139 11.429 12.9237 11.6444C13.1366 11.8566 13.4305 11.9626 13.8055 11.9626C14.1773 11.9626 14.468 11.8581 14.6778 11.6491C14.8907 11.437 14.9971 11.1377 14.9971 10.7514V6.5Z" />
        <path d="M5.00953 15.4176H7.1688V18.0491L9.43293 15.4176H12.3024L9.75706 18.0444L12.4168 22.3812H9.75706L8.28418 19.5169L7.1688 20.6807V22.3812H5.00953V15.4176Z" />
        <path d="M11.7129 18.9042C11.7129 17.7673 12.0307 16.8822 12.6663 16.2488C13.3018 15.6155 14.1868 15.2988 15.3213 15.2988C16.4843 15.2988 17.3804 15.6107 18.0096 16.2346C18.6388 16.8553 18.9534 17.7261 18.9534 18.8472C18.9534 19.661 18.8152 20.3292 18.5387 20.8517C18.2654 21.3711 17.8682 21.7764 17.3471 22.0677C16.8291 22.3559 16.1824 22.5 15.4071 22.5C14.619 22.5 13.966 22.3749 13.4481 22.1247C12.9333 21.8713 12.5155 21.4708 12.1946 20.9229C11.8735 20.3751 11.7129 19.7022 11.7129 18.9042ZM13.8657 18.9137C13.8657 19.6167 13.9959 20.1219 14.2565 20.4292C14.5171 20.7364 14.8715 20.8901 15.3197 20.8901C15.7805 20.8901 16.1364 20.7396 16.3874 20.4386C16.6416 20.1345 16.7687 19.5898 16.7687 18.8044C16.7687 18.1489 16.6353 17.6706 16.3684 17.3697C16.1046 17.0656 15.7455 16.9135 15.291 16.9135C14.8556 16.9135 14.5061 17.0687 14.2423 17.3792C13.9912 17.6864 13.8657 18.1979 13.8657 18.9137Z" />
        <path d="M19.7128 15.4176H21.7245L24.3462 19.2704V15.4176H26.3771V22.3812H24.3462L21.7388 18.5568V22.3812H19.7128V15.4176Z" />
      </g>
    </svg>
  );
}

interface StatTile {
  label: string;
  value: string;
  delta: string;
  /** Whether the delta is good news (green) or bad news (red). */
  tone: 'good' | 'bad';
}

function StatCard({
  label,
  value,
  delta,
  tone,
  compact = false,
}: StatTile & { compact?: boolean }): JSX.Element {
  return (
    <div
      className={styles.stat}
      data-testid="governance-metric"
      data-compact={compact ? 'true' : undefined}
    >
      <div className={styles.statBody}>
        <p className={styles.statLabel}>{label}</p>
        <p className={styles.statValue}>{value}</p>
      </div>
      <div className={styles.statFooter}>
        <p>
          <span className={styles.statDelta} data-tone={tone}>
            {delta}
          </span>
          <span className={styles.statPeriod}> 7d</span>
        </p>
      </div>
    </div>
  );
}

/*
 * `tone` colors the delta: `bad` (red) for a rise in cost or a drop in output,
 * `good` (green) otherwise, so the numbers read like a real dashboard rather
 * than a wall of red.
 */
const DASHBOARD_STATS: readonly StatTile[][] = [
  [
    { label: 'Observed usage', value: '$49.99K', delta: '+13.1%', tone: 'bad' },
    {
      label: 'Subscription cost',
      value: '$1.8K',
      delta: '-6.8%',
      tone: 'good',
    },
    { label: 'Savings', value: '$48.19K', delta: '+13.1%', tone: 'good' },
  ],
  [
    { label: 'Total tokens', value: '22.5B', delta: '+25.5%', tone: 'good' },
    { label: 'Agent turns', value: '28,203', delta: '+36.5%', tone: 'good' },
    { label: 'Subscriptions', value: '$2.4K', delta: '+5.8%', tone: 'bad' },
  ],
  [
    { label: 'Worktrees', value: '515', delta: '+9.4%', tone: 'good' },
    { label: 'Plans', value: '79', delta: '+2.1%', tone: 'good' },
    { label: 'Pull requests', value: '341', delta: '-4.7%', tone: 'bad' },
  ],
];

/* The app's own icons, at the design's 13px. */
const DASHBOARD_TABS: readonly { label: string; icon: JSX.Element }[] = [
  { label: 'Timeline', icon: <FeedIcon size="sm" /> },
  { label: 'Statistics', icon: <BarChart4BarsIcon size="sm" /> },
  { label: 'Digests', icon: <DocumentIcon size="sm" /> },
  { label: 'Members', icon: <Users size={13} /> },
  { label: 'Teams', icon: <BuildingIcon size="sm" /> },
];

/** The original organization capture; four-step cards keep its cost summary. */
export function HomeDashboardMock({
  variant = 'summary',
}: {
  variant?: 'summary' | 'organization';
}): JSX.Element {
  return (
    <div
      aria-hidden="true"
      className={`${styles.card} ${styles.dashboard}`}
      data-testid="home-mock-dashboard"
      data-variant={variant}
    >
      <div className={styles.dashboardHeader}>
        <LukonLogo />
        <div className={styles.orgCopy}>
          <p className={styles.orgName}>Lukon</p>
          <p className={styles.orgMeta}>23 members &nbsp;·&nbsp; 7 teams</p>
        </div>
      </div>
      <div className={styles.tabs}>
        {DASHBOARD_TABS.map(({ label, icon }, index) => (
          <span
            className={styles.tab}
            data-active={index === 0 ? 'true' : undefined}
            key={label}
          >
            <span className={styles.tabIcon}>{icon}</span>
            <span>{label}</span>
          </span>
        ))}
      </div>
      <div className={styles.statGrid}>
        {(variant === 'organization'
          ? DASHBOARD_STATS
          : DASHBOARD_STATS.slice(0, 1)
        ).map((row, rowIndex) => (
          <div className={styles.statRow} key={rowIndex}>
            {row.map((stat) => (
              <StatCard key={stat.label} {...stat} />
            ))}
          </div>
        ))}
      </div>
      <div className={styles.cardFade} />
    </div>
  );
}

interface FeedEntry {
  id: string;
  avatar: string;
  author: string;
  action: string;
  title: string;
  body: string;
  branch: string;
  age: string;
}

const FEED_ENTRIES: readonly FeedEntry[] = [
  {
    id: 'tommy',
    avatar: '/landing/home/avatar-tommy.png',
    author: 'Tommy Irish',
    action: 'opened a pull request',
    title: 'Impeccable Design Skill Framework',
    body: 'Impeccable design skill framework fully staged untracked in .agents/skills/impeccable/ with SKILL.md entry point…',
    branch: 'develop',
    age: '1m ago',
  },
  {
    id: 'sergii',
    avatar: '/landing/home/avatar-sergii.png',
    author: 'Sergii Iurevych',
    action: 'finished a plan',
    title: 'SDK/Binary Update + Fable 5.1 Migration',
    body: 'Core SDK and binary upgrades, the Fable 5.1 model migration, and AI Gateway catalog updates are staged and tested.',
    branch: 'tirish/2026-09-01-update-binaries',
    age: '5m ago',
  },
];

/** Team feed capture (Figma 57:28997, 305×460, bottom edge clipped by its tile). */
export function HomeFeedMock(): JSX.Element {
  return (
    <div
      aria-hidden="true"
      className={`${styles.card} ${styles.feed}`}
      data-testid="home-mock-feed"
    >
      {FEED_ENTRIES.map((entry, index) => (
        <div className={styles.feedEntryGroup} key={entry.id}>
          {index > 0 && <div className={styles.feedDivider} />}
          <div className={styles.feedEntry}>
            <div className={styles.feedHeader}>
              <MarketingPhotoAvatar
                name={entry.author}
                src={entry.avatar}
                size="lg"
              />
              <div className={styles.feedAuthor}>
                <p className={styles.feedName}>{entry.author}</p>
                <p className={styles.feedAction}>{entry.action}</p>
              </div>
              <span className={styles.moreIcon}>
                <DotsGlyph size={15} />
              </span>
            </div>
            <div className={styles.feedBody}>
              <p className={styles.feedTitle}>{entry.title}</p>
              <p className={styles.feedText}>{entry.body}</p>
              <p className={styles.feedMore}>Show more</p>
            </div>
            <div className={styles.feedFooter}>
              <span className={styles.branchIcon}>
                <BranchIcon size="xs" />
              </span>
              <p className={styles.feedBranch}>{entry.branch}</p>
              <p className={styles.feedAge}>{entry.age}</p>
            </div>
          </div>
        </div>
      ))}
      <div className={styles.feedFade} />
    </div>
  );
}

const DIGEST_STATS: readonly StatTile[] = [
  { label: 'PRs merged', value: '80', delta: '+18.2%', tone: 'good' },
  { label: 'Worktrees', value: '142', delta: '+6.3%', tone: 'good' },
  { label: 'Contributors', value: '14', delta: '+2', tone: 'good' },
  { label: 'Spend', value: '$12,836', delta: '+9.7%', tone: 'bad' },
];

const DIGEST_HIGHLIGHTS: readonly string[] = [
  'Cloud attachment upload and ingest workflow completed; blob storage provisioned with Materialize support and lazy initialization',
  'Harness conversation resume via atomic session-id tracking with cold-start fallback and continuity-loss warnings',
  'Sandbox port management tools (open/close/list) registered with live UPDATE_PORTS dispatch and declaration-first persistence',
  `Desktop Activity sidebar polish with state gallery; File Explorer menu and ${ORCHESTRATOR_LABEL} UI refinements`,
  'Identity and Dashboard service decommissioning: Fastly routing hardened, Cloud Run backends removed, CI jobs deleted',
  'Plugin picker and Codex invocation improvements: dollar-sign trigger gaps, prefix normalization, capability tree hygiene',
];

/** Digest capture (Figma 57:29501, 600×424). */
export function HomeDigestMock(): JSX.Element {
  return (
    <div
      aria-hidden="true"
      className={`${styles.card} ${styles.digest}`}
      data-testid="home-mock-digest"
    >
      <p className={styles.digestDate}>Sep 1, 2026</p>
      <p className={styles.digestTitle}>Weekly summary</p>
      <div className={styles.statRow}>
        {DIGEST_STATS.map((stat) => (
          <StatCard compact key={stat.label} {...stat} />
        ))}
      </div>
      <div className={`${styles.digestSection} ${styles.digestSummary}`}>
        <p className={styles.digestHeading}>Summary</p>
        <p className={styles.digestText}>
          The team delivered foundational cloud infrastructure work across
          attachment handling, transcript archiving, and harness session
          continuity. Desktop experience improvements span Activity sidebar
          polish, menu fixes, and UI consistency. Infrastructure cleanup removed
          identity/dashboard services and shipped SRE optimizations. Cowork
          collaboration features and development tooling enhancements round out
          the period.
        </p>
      </div>
      <div className={`${styles.digestSection} ${styles.digestHighlights}`}>
        <p className={styles.digestHeading}>Highlights</p>
        <ul className={styles.digestList}>
          {DIGEST_HIGHLIGHTS.map((item) => (
            <li key={item}>{item}</li>
          ))}
        </ul>
      </div>
      <div className={styles.cardFade} />
    </div>
  );
}
