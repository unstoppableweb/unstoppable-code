import type { JSX } from 'react';
import {
  AntigravityLogo,
  CodexLogo,
  OllamaLogo,
} from '@canopy/ui-shared/icons';
import { LandingCell } from '@/components/landing/landing-layout';
import styles from './unstoppable-home.module.css';

/**
 * The hero's "Works with" row (Daniil, 2026-12-01): six two-column tiles,
 * the label, then one agent per tile, each logo centred in its tile.
 *
 * Brands with a published horizontal logo use it as is: Claude (the
 * Anthropic press kit's one-colour logo) and Cursor (its brand assets'
 * light horizontal lockup), both unmodified, approved 2026-11-30 and served
 * from `public/landing/home/logos/`. Codex (OpenAI) and Ollama publish no
 * wordmark, and Antigravity's lockup reads "Google Antigravity", so those
 * show the design system's mark with the name. Heights are set by eye so
 * the logos look the same size.
 */
type WorksWithLogo =
  | {
      readonly name: string;
      readonly src: string;
      /** Drawn height, px, and the file's aspect (its viewBox). */
      readonly height: number;
      readonly aspect: number;
    }
  | {
      readonly name: string;
      readonly Mark: typeof CodexLogo;
      readonly markSize: number;
    };

export const WORKS_WITH: readonly WorksWithLogo[] = [
  {
    name: 'Claude',
    src: '/landing/home/logos/claude-white.svg',
    height: 18,
    aspect: 9156 / 2000,
  },
  { name: 'Codex', Mark: CodexLogo, markSize: 19 },
  {
    name: 'Cursor',
    src: '/landing/home/logos/cursor-lockup-light.svg',
    height: 20,
    aspect: 2238.7 / 532.09,
  },
  // Its mark has more empty space in its box, so it draws larger to match.
  { name: 'Antigravity', Mark: AntigravityLogo, markSize: 25 },
  { name: 'Ollama', Mark: OllamaLogo, markSize: 20 },
];

export function WorksWithItem({ logo }: { logo: WorksWithLogo }): JSX.Element {
  if ('src' in logo) {
    return (
      // A vendor's own logo file, shown as is.
      // eslint-disable-next-line @next/next/no-img-element
      <img
        className={styles.worksWithImage}
        src={logo.src}
        alt={logo.name}
        width={Math.round(logo.height * logo.aspect)}
        height={logo.height}
        loading="lazy"
        decoding="async"
      />
    );
  }
  const { Mark, markSize } = logo;
  return (
    <span className={styles.worksWithMark}>
      <Mark width={markSize} height={markSize} aria-hidden="true" />
      <span>{logo.name}</span>
    </span>
  );
}

/**
 * The row's cells, on the hero's grid, under the app window. `className`
 * joins every cell's, for a page that swaps the row for something else at
 * some widths.
 */
export function HomeWorksWith({
  row,
  className,
}: {
  row: number;
  className?: string;
}): JSX.Element {
  const cellClassName =
    className === undefined
      ? styles.worksWith
      : `${styles.worksWith} ${className}`;
  return (
    <>
      <LandingCell
        col={[1, 3]}
        row={row}
        align="center"
        className={cellClassName}
      >
        <div className={styles.worksWithTile}>
          <span className={styles.worksWithLabel}>Works with</span>
        </div>
      </LandingCell>
      {WORKS_WITH.map((logo, index) => (
        <LandingCell
          key={logo.name}
          col={[3 + index * 2, 5 + index * 2]}
          compactCol={index % 2 ? [7, 13] : [1, 7]}
          row={row}
          align="center"
          className={cellClassName}
        >
          {/* One fixed-height box per tile, so every logo shares the same
              vertical centre whatever its own height. */}
          <div className={styles.worksWithTile}>
            <WorksWithItem logo={logo} />
          </div>
        </LandingCell>
      ))}
    </>
  );
}
