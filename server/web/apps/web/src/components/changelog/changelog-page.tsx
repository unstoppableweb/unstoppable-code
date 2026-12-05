import type { JSX } from 'react';
import {
  changelogAnchor,
  type ReleaseNotesEntry,
} from '@canopy/protocol/release-notes';
import { ReleaseHighlightsList } from '@canopy/ui-shared/components/ReleaseHighlightsList';
import { buttonClassName } from '@canopy/ui-shared/primitives/Button';
import { Heading } from '@canopy/ui-shared/primitives/Heading';
import { EmptyState } from '@canopy/ui-shared/primitives/StatusBlocks';
import {
  LandingCell,
  LandingGrid,
  LandingPage,
  landingTitleClass,
} from '@/components/landing/landing-layout';
import { geistMono } from '@/components/landing/landing-fonts';
import { CHANGELOG_URL } from '@/lib/marketing-links';
import { ReleaseDetails } from './release-details';
import styles from './changelog-page.module.css';

export function changelogTitle(appName: string): string {
  return `What's new in ${appName}`;
}

export function changelogDescription(appName: string): string {
  return `Release highlights and notes for the ${appName} desktop app.`;
}

/** Calendar dates are rendered in UTC so a release never shifts a day. */
export function formatReleaseDate(date: string): string {
  return new Date(`${date}T00:00:00.000Z`).toLocaleDateString('en-US', {
    day: 'numeric',
    month: 'long',
    timeZone: 'UTC',
    year: 'numeric',
  });
}

export interface ChangelogPageProps {
  readonly appName: string;
  /** Published, branded entries in descending version order. */
  readonly entries: readonly ReleaseNotesEntry[];
  readonly nextBefore?: string;
  readonly showAllReleases?: boolean;
  /**
   * Which shell hosts the page: the marketing shell's sticky header, or the
   * neutral public shell's header in normal flow.
   */
  readonly chrome?: 'marketing' | 'plain';
}

function ReleaseHistoryNavigation({
  nextBefore,
  showAllReleases,
  position,
}: Pick<ChangelogPageProps, 'nextBefore' | 'showAllReleases'> & {
  readonly position: 'top' | 'bottom';
}): JSX.Element | null {
  if (!nextBefore && !showAllReleases) return null;
  return (
    <LandingGrid>
      <LandingCell col={[1, 13]}>
        <nav
          aria-label={`Release history, ${position}`}
          className={
            position === 'top' ? styles.pagination : styles.paginationBottom
          }
        >
          {showAllReleases ? (
            <a
              className={buttonClassName({ variant: 'secondary', size: 'lg' })}
              href={CHANGELOG_URL}
            >
              Latest releases
            </a>
          ) : null}
          {nextBefore ? (
            <a
              className={`${buttonClassName({ variant: 'secondary', size: 'lg' })} ${styles.older}`}
              href={`${CHANGELOG_URL}?before=${encodeURIComponent(nextBefore)}`}
              rel="next"
            >
              Older releases
            </a>
          ) : null}
        </nav>
      </LandingCell>
    </LandingGrid>
  );
}

/**
 * One release (Daniil, 2026-12-02): its date and version on the left,
 * sticky while its notes scroll by, and its notes on the right: the title,
 * the highlights straight under it, and every change behind one toggle.
 */
function Release({ entry }: { entry: ReleaseNotesEntry }): JSX.Element {
  const anchor = changelogAnchor(entry.version);
  const titleId = `${anchor}-title`;
  return (
    <section
      aria-labelledby={titleId}
      className={styles.release}
      data-testid={`changelog-release-${anchor}`}
      id={anchor}
    >
      <LandingGrid>
        <LandingCell className={styles.metaCell} col={[1, 5]}>
          <div className={styles.meta}>
            {/* The date first, in the body text's style so it lines up with
                the title's first line, then the version number alone in
                Geist Mono grey (Daniil, 2026-12-02). The version stays the
                release's heading and its anchor; its accessible name keeps
                the word. */}
            {entry.releasedOn ? (
              <p className={styles.date}>
                <time dateTime={entry.releasedOn}>
                  {formatReleaseDate(entry.releasedOn)}
                </time>
              </p>
            ) : null}
            <h2 className={styles.version} id={titleId}>
              <a aria-label={`Version ${entry.version}`} href={`#${anchor}`}>
                {entry.version}
              </a>
            </h2>
          </div>
        </LandingCell>
        <LandingCell className={styles.notesCell} col={[5, 13]}>
          <div className={styles.notes}>
            {/* The feed's headline as written: new releases follow the title
                rule (no product name or version, sentence case, no full
                stop), and older ones keep their sentence. */}
            {entry.headline ? (
              <div className={styles.headline}>
                <Heading level={3} variant="display">
                  {entry.headline}
                </Heading>
              </div>
            ) : null}
            {/* Straight under the title: no heading and no divider (Daniil,
                2026-12-02). */}
            {entry.highlights.length > 0 && (
              <div className={styles.highlights}>
                <ReleaseHighlightsList
                  highlights={entry.highlights}
                  size="reading"
                />
              </div>
            )}
            <ReleaseDetails details={entry.details ?? []} />
          </div>
        </LandingCell>
      </LandingGrid>
    </section>
  );
}

/**
 * The `/changelog` page (Daniil, 2026-12-02), on the landing grid: the title
 * alone, then the releases a divider apart. Every release starts collapsed,
 * the latest too, so the page scans title by title.
 */
export function ChangelogPage({
  entries,
  chrome = 'marketing',
  nextBefore,
  showAllReleases = false,
}: ChangelogPageProps): JSX.Element {
  return (
    <LandingPage className={`${styles.page} ${geistMono.variable}`}>
      <article data-chrome={chrome} data-testid="changelog-page">
        <LandingGrid className={styles.hero}>
          <LandingCell col={[1, 6]}>
            {/* Just "Changelog": no badge and no description (Daniil,
                2026-12-02). */}
            <h1
              className={landingTitleClass({
                wide: 'display-m',
                medium: 'display-m',
                compact: 'display-s',
              })}
            >
              Changelog
            </h1>
          </LandingCell>
        </LandingGrid>
        <ReleaseHistoryNavigation
          nextBefore={nextBefore}
          position="top"
          showAllReleases={showAllReleases}
        />
        {entries.length === 0 ? (
          <section className={styles.release}>
            <LandingGrid>
              <LandingCell col={[1, 13]}>
                <EmptyState
                  inset="none"
                  testId="changelog-empty"
                  title="No releases yet"
                />
              </LandingCell>
            </LandingGrid>
          </section>
        ) : (
          entries.map((entry) => <Release entry={entry} key={entry.version} />)
        )}
        <ReleaseHistoryNavigation
          nextBefore={nextBefore}
          position="bottom"
          showAllReleases={showAllReleases}
        />
      </article>
    </LandingPage>
  );
}
