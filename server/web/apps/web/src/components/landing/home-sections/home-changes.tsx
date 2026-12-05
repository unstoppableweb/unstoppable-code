import type { JSX } from 'react';
import {
  changelogAnchor,
  type ReleaseNotesEntry,
} from '@canopy/protocol/release-notes';
import {
  LandingCell,
  LandingGrid,
  LandingSection,
  LandingTitleLines,
  landingTitleClass,
} from '@/components/landing/landing-layout';
import homeStyles from '@/components/landing/home/unstoppable-home.module.css';
import { CHANGELOG_URL } from '@/lib/marketing-links';
import shared from './home-sections.module.css';
import styles from './home-changes.module.css';

/**
 * "Changelog" (Daniil, 2026-12-03, first "The latest releases"; "like changelog, or recent
 * changes"): the last three published releases from the changelog's own
 * feed, each a card with its date and version together over the release's
 * title (Daniil, 2026-12-03: "titles of each release instead with the date
 * and version together, and 4 cards"), with a link to the whole changelog. Nothing is written here: the text is the
 * release notes'. Renders nothing while there are no published releases.
 * Server-rendered, no script.
 */

const TITLE_CLASS = landingTitleClass({
  wide: 'display-m',
  medium: 'display-m',
  compact: 'display-s',
});

const RELEASES = 3;

/** "Nov 20, 2026" (Daniil, 2026-12-03: "nov not november"), in UTC so a
 * release never shifts a day. */
function shortDate(date: string): string {
  return new Date(`${date}T00:00:00.000Z`).toLocaleDateString('en-US', {
    day: 'numeric',
    month: 'short',
    timeZone: 'UTC',
    year: 'numeric',
  });
}

/**
 * A card's short title from the feed's headline (Daniil, 2026-12-03: "make
 * titles shorter, strip product name and version"). Older headlines are a
 * sentence, "<Product> 1.25.0 brings this, that and the other.": the lead
 * up to the version goes, then everything after the first clause, and the
 * rest starts with a capital. A headline already written to the title rule
 * (no name, no version, no full stop) passes through whole.
 */
function cardTitle(entry: ReleaseNotesEntry): string {
  const headline = entry.headline ?? '';
  const at = headline.indexOf(entry.version);
  if (at === -1) return headline;
  const rest = headline.slice(at + entry.version.length).trim();
  const clause = (rest.split(/, | and /)[0] ?? rest).replace(/\.$/, '');
  return clause.charAt(0).toUpperCase() + clause.slice(1);
}

export function HomeChanges({
  entries,
}: {
  /** Published releases, newest first (`getChangelogEntries`). */
  entries: readonly ReleaseNotesEntry[];
}): JSX.Element | null {
  const releases = entries.slice(0, RELEASES);
  if (releases.length === 0) return null;
  return (
    <LandingSection
      className={`${shared.option} ${styles.section}`}
      aria-labelledby="home-changes"
    >
      <LandingGrid className={`${homeStyles.feature} ${shared.head ?? ''}`}>
        {/* One line, and the way to the changelog where the subtitle was
            (Daniil, 2026-12-03). */}
        <LandingCell col={[1, 9]} row={1}>
          <h2 className={TITLE_CLASS} id="home-changes">
            {/* The title is the way to the changelog too, with a chevron
                beside it on phones, where "Full changelog" is not shown
                (Daniil, 2026-12-03: "make the title clickable, show next
                to it chevron"). Lucide's chevron-right. */}
            <a className={styles.titleLink} href={CHANGELOG_URL}>
              <LandingTitleLines lines={['Changelog']} />
              <svg
                aria-hidden="true"
                className={styles.titleChevron}
                fill="none"
                stroke="currentColor"
                strokeLinecap="round"
                strokeLinejoin="round"
                strokeWidth="2"
                viewBox="0 0 24 24"
              >
                <path d="m9 18 6-6-6-6" />
              </svg>
            </a>
          </h2>
        </LandingCell>
        <LandingCell col={[10, 13]} row={1} className={styles.action}>
          <a className={styles.more} href={CHANGELOG_URL}>
            Full changelog
            {/* A chevron at rest; its shaft draws in on hover and it becomes
                an arrow (Daniil, 2026-12-03). Lucide's two glyphs' strokes. */}
            <svg
              aria-hidden="true"
              fill="none"
              stroke="currentColor"
              strokeLinecap="round"
              strokeLinejoin="round"
              strokeWidth="2"
              viewBox="0 0 24 24"
            >
              <path className={styles.shaft} d="M5 12h13" />
              <path className={styles.head} d="m9 6 6 6-6 6" />
            </svg>
          </a>
        </LandingCell>
      </LandingGrid>
      <LandingGrid className={shared.afterHead}>
        <LandingCell col={[1, 13]}>
          <ul className={styles.releases}>
            {releases.map((entry, index) => (
              <li
                key={entry.version}
                className={styles.release}
                data-latest={index === 0 ? 'true' : undefined}
              >
                {entry.releasedOn ? (
                  <p className={styles.date}>
                    <time dateTime={entry.releasedOn}>
                      {shortDate(entry.releasedOn)}
                    </time>
                  </p>
                ) : null}
                {/* The title's link covers the whole card (Daniil,
                    2026-12-03: "highlight the whole card, not only title
                    clickable"). */}
                <h3 className={styles.title}>
                  <a
                    href={`${CHANGELOG_URL}#${changelogAnchor(entry.version)}`}
                  >
                    {cardTitle(entry) || `Version ${entry.version}`}
                  </a>
                </h3>
                <p className={`${shared.caps} ${styles.version}`}>
                  <span className={styles.srOnly}>Version </span>
                  {entry.version}
                </p>
              </li>
            ))}
          </ul>
        </LandingCell>
      </LandingGrid>
    </LandingSection>
  );
}
