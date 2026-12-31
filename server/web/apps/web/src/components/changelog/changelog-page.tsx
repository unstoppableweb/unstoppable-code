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
  readonly entries: readonly ReleaseNotesEntry[];
  readonly nextBefore?: string;
  readonly showAllReleases?: boolean;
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
            {entry.headline ? (
              <div className={styles.headline}>
                <Heading level={3} variant="display">
                  {entry.headline}
                </Heading>
              </div>
            ) : null}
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
