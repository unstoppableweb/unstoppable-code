import type { JSX } from 'react';
import {
  changelogAnchor,
  type ReleaseNotesEntry,
} from '@canopy/protocol/release-notes';
import { ReleaseHighlightsList } from '@canopy/ui-shared/components/ReleaseHighlightsList';
import { buttonClassName } from '@canopy/ui-shared/primitives/Button';
import styles from './changelog-page.module.css';
import { EmptyState } from '@canopy/ui-shared/primitives/StatusBlocks';

export const CHANGELOG_PATH = '/changelog';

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
   * Which shell hosts the page. The marketing shell's fixed header needs the
   * tall top offset; the neutral public shell's header is in normal flow.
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
    <nav
      className={styles.pagination}
      aria-label={`Release history, ${position}`}
    >
      {showAllReleases ? (
        <a
          href={CHANGELOG_PATH}
          className={buttonClassName({ variant: 'secondary', size: 'lg' })}
        >
          Latest releases
        </a>
      ) : null}
      {nextBefore ? (
        <a
          href={`${CHANGELOG_PATH}?before=${encodeURIComponent(nextBefore)}`}
          rel="next"
          className={`${buttonClassName({ variant: 'secondary', size: 'lg' })} ${styles.older}`}
        >
          Older releases
        </a>
      ) : null}
    </nav>
  );
}

export function ChangelogPage({
  appName,
  entries,
  chrome = 'marketing',
  nextBefore,
  showAllReleases = false,
}: ChangelogPageProps): JSX.Element {
  return (
    <article
      className={
        chrome === 'plain' ? `${styles.page} ${styles.pagePlain}` : styles.page
      }
      data-testid="changelog-page"
      data-chrome={chrome}
    >
      <header className={styles.header}>
        <p className={`${styles.eyebrow} text-s`}>Changelog</p>
        <h1 className="text-4xl font-medium md:text-5xl">
          {changelogTitle(appName)}
        </h1>
        <p className={`${styles.lede} text-lg`}>
          {changelogDescription(appName)}
        </p>
      </header>
      <ReleaseHistoryNavigation
        nextBefore={nextBefore}
        showAllReleases={showAllReleases}
        position="top"
      />
      {entries.length === 0 ? (
        <div className={styles.empty}>
          <EmptyState
            inset="none"
            title="No releases yet"
            testId="changelog-empty"
          />
        </div>
      ) : (
        <div className={styles.releases}>
          {entries.map((entry, index) => {
            const anchor = changelogAnchor(entry.version);
            return (
              <section
                key={entry.version}
                className={styles.release}
                aria-labelledby={anchor}
                data-testid={`changelog-release-${anchor}`}
              >
                <div className={styles.meta}>
                  {entry.releasedOn ? (
                    <time className="text-s" dateTime={entry.releasedOn}>
                      {formatReleaseDate(entry.releasedOn)}
                    </time>
                  ) : null}
                  {index === 0 && !showAllReleases ? (
                    <span className="text-s fg-secondary">Latest release</span>
                  ) : null}
                </div>
                <div className={styles.body}>
                  <h2
                    id={anchor}
                    className={`${styles.version} text-2xl font-medium md:text-3xl`}
                  >
                    <a href={`#${anchor}`}>{`Version ${entry.version}`}</a>
                  </h2>
                  {entry.headline ? (
                    <p className={`${styles.headline} text-lg`}>
                      {entry.headline}
                    </p>
                  ) : null}
                  <ReleaseHighlightsList
                    highlights={entry.highlights}
                    size="reading"
                  />
                  {entry.details?.map((detail, detailIndex) => (
                    <div
                      key={`${detailIndex}:${detail.heading}`}
                      className={styles.detail}
                    >
                      <h3 className="text-lg font-medium">{detail.heading}</h3>
                      <ul className="text-m">
                        {detail.items.map((item, itemIndex) => (
                          <li key={`${itemIndex}:${item}`}>{item}</li>
                        ))}
                      </ul>
                    </div>
                  ))}
                </div>
              </section>
            );
          })}
        </div>
      )}
      <ReleaseHistoryNavigation
        nextBefore={nextBefore}
        showAllReleases={showAllReleases}
        position="bottom"
      />
    </article>
  );
}
