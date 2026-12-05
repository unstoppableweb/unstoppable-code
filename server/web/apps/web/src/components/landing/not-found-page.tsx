import type { JSX } from 'react';
import Link from 'next/link';
import { buttonClassName } from '@canopy/ui-shared/primitives/Button';
import {
  LANDING_BALANCED_TEXT_CLASS,
  LandingPage,
  landingTextClass,
  landingTitleClass,
} from '@/components/landing/landing-layout';
import styles from './not-found-page.module.css';

/** A digit, three blocks wide and five tall: `1` is a lit block. */
const DIGIT_ROWS = {
  four: ['101', '101', '111', '001', '001'],
  zero: ['111', '101', '101', '101', '111'],
} as const;

const DIGITS = [DIGIT_ROWS.four, DIGIT_ROWS.zero, DIGIT_ROWS.four];

/** How far up its lane a column starts, in blocks, by the column. */
const START_CLASSES = [styles.from2, styles.from3, styles.from4];

interface Block {
  readonly column: number;
  readonly row: number;
}

/**
 * The lit blocks of 404: the digits with a block between them, in a field
 * one block larger on every side (thirteen by seven).
 */
const BLOCKS: readonly Block[] = DIGITS.flatMap((rows, digit) =>
  rows.flatMap((line, row) =>
    Array.from(line).flatMap((cell, column) =>
      cell === '1' ? [{ column: 1 + digit * 4 + column, row: 1 + row }] : [],
    ),
  ),
);

/**
 * The public site's page for an address that has nothing at it (Daniil,
 * 2026-12-03: "for the website we need fancy 404 page", the "Blocks"
 * concept). The picture is decoration; the title carries the meaning.
 */
export function NotFoundPage(): JSX.Element {
  return (
    <LandingPage className={styles.page}>
      <div aria-hidden="true" className={styles.field}>
        {BLOCKS.map(({ column, row }) => (
          <span
            className={`${styles.block} ${START_CLASSES[(column * 7) % 3] ?? ''}`}
            key={`${column}-${row}`}
            style={{
              top: `calc(${row} * var(--nf-cell))`,
              left: `calc(${column} * var(--nf-cell))`,
              animationDelay: `${(column - 1) * 80}ms`,
            }}
          />
        ))}
        <span className={styles.lines} />
      </div>
      <h1
        className={`${landingTitleClass({
          wide: 'display-m',
          medium: 'display-m',
          compact: 'display-s',
        })} ${styles.title}`}
      >
        Page not found
      </h1>
      <p
        className={`${landingTextClass('text-l')} ${LANDING_BALANCED_TEXT_CLASS} ${styles.text}`}
      >
        Nothing lives at this address. The link may be old or mistyped.
      </p>
      <div className={styles.action}>
        <Link
          className={buttonClassName({ variant: 'primary', size: 'lg' })}
          href="/"
          prefetch={false}
        >
          Back to home
        </Link>
      </div>
    </LandingPage>
  );
}
