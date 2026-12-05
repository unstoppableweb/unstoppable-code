import { Fragment, type CSSProperties, type JSX, type ReactNode } from 'react';
import { LandingDevToolsLoader } from './dev/landing-dev-tools-loader';
import styles from './landing-layout.module.css';

/**
 * Layout primitives for the redesigned marketing pages (home, changelog,
 * connectors, download), ported from the home redesign lab (Daniil,
 * 2026-12-01 and 2026-12-02). Server-safe: no state, no effects, no context.
 *
 * - `LandingPage` wraps a page's content. It owns the grid and type
 *   variables, pretty wrapping, and the inverted text selection.
 * - `LandingGrid` and `LandingCell` are the Modular grid: 38 gapless columns
 *   across at most 1200px with 24px margins, 19 on tablets, 4 on phones. A
 *   cell is placed on a 12-column reference grid and snaps to the live one.
 * - `LandingSection` spaces sections a section apart with a hairline divider
 *   centred in the gap.
 * - `landingTextClass` and `landingTitleClass` give the landing text styles.
 * - `LANDING_BALANCED_TEXT_CLASS` balances a title (the hero's `h1` is
 *   balanced already).
 */

/** The Modular grid (Daniil, 2026-12-01): its numbers, for code that needs them. */
export const LANDING_GRID = {
  /** Columns at 1080px and wider. */
  wideColumns: 38,
  /** Columns from 720px to 1079px: half the wide grid. */
  mediumColumns: 19,
  /** Columns under 720px. */
  compactColumns: 4,
  /** Cells name their lines on this grid (1..13). */
  referenceColumns: 12,
  maxWidth: 1200,
  margin: 24,
  /** Every vertical space is a whole number of these (Daniil, 2026-12-01: 4, was 8). */
  baseline: 4,
  /** Space between sections, half of it under 720px. */
  section: 240,
  /** The gap a 2-column section asks for: two empty wide columns, ~64px. */
  twoColumnGap: 64,
  /** The gap a 3-column section asks for: one empty wide column, ~32px. */
  threeColumnGap: 32,
  mediumMinWidth: 720,
  wideMinWidth: 1080,
} as const;

/** Start and end lines on the 12-column reference grid, 1..13. */
export type LandingLines = readonly [number, number];

/** Map a 12-column reference line to the nearest line of a live grid. */
function snapLine(line: number, columns: number): number {
  return Math.round(((line - 1) / LANDING_GRID.referenceColumns) * columns) + 1;
}

/** A `grid-column` value for reference lines on a grid of `columns`. */
function snappedSpan(lines: LandingLines, columns: number): string {
  const start = snapLine(lines[0], columns);
  let end = snapLine(lines[1], columns);
  if (end <= start) end = Math.min(start + 1, columns + 1);
  return `${start} / ${end}`;
}

/**
 * How a 2- or 3-column section sits on the wide grid: each part `parts`
 * columns wide, `gap` empty columns between. With no gutter, 38 columns of
 * 1200px fit both: 18 + 2 + 18 (a 63px gap for the 64 asked) and
 * 12 + 1 + 12 + 1 + 12 (32px for 32).
 */
function alignedSection(count: 2 | 3): {
  readonly parts: number;
  readonly gap: number;
} {
  const columns = LANDING_GRID.wideColumns;
  const column = LANDING_GRID.maxWidth / columns;
  const gapPx =
    count === 2 ? LANDING_GRID.twoColumnGap : LANDING_GRID.threeColumnGap;
  const gap = Math.round(gapPx / column);
  return { parts: (columns - (count - 1) * gap) / count, gap };
}

/** Which part of a section a cell is, from its reference start line. */
function sectionPart(lines: LandingLines, count: 2 | 3): number {
  return Math.min(
    count - 1,
    Math.round(((lines[0] - 1) / LANDING_GRID.referenceColumns) * count),
  );
}

function alignedSpan(lines: LandingLines, count: 2 | 3): string {
  const { parts, gap } = alignedSection(count);
  const start = 1 + sectionPart(lines, count) * (parts + gap);
  return `${start} / ${start + parts}`;
}

type CellAlign = 'start' | 'center' | 'end' | 'stretch';

/** A cell's inline style: only its `--cell-*` custom properties. */
type CellPlacementStyle = CSSProperties &
  Record<`--cell-${string}`, string | undefined>;

/** The `--cell-*` placements a cell's stylesheet picks between. */
function cellPlacement({
  col,
  compactCol,
  fullOnCompact,
  row,
  align,
}: {
  col: LandingLines;
  compactCol: LandingLines | undefined;
  fullOnCompact: boolean;
  row: number | undefined;
  align: CellAlign | undefined;
}): CellPlacementStyle {
  const compact =
    compactCol !== undefined
      ? snappedSpan(compactCol, LANDING_GRID.compactColumns)
      : fullOnCompact
        ? '1 / -1'
        : snappedSpan(col, LANDING_GRID.compactColumns);
  // Computed geometry, so a style rather than classes: every value depends
  // on the cell's own lines.
  const placement: CellPlacementStyle = {
    '--cell-wide': snappedSpan(col, LANDING_GRID.wideColumns),
    '--cell-medium': snappedSpan(col, LANDING_GRID.mediumColumns),
    '--cell-compact': compact,
    '--cell-s2-wide': alignedSpan(col, 2),
    '--cell-s3-wide': alignedSpan(col, 3),
    '--cell-s2-medium': snappedSpan(col, 2),
    '--cell-s3-medium': snappedSpan(col, 3),
    '--cell-row': row === undefined ? undefined : String(row),
    '--cell-align': align,
  };
  return placement;
}

/**
 * The page wrapper. Put it inside the marketing shell's `main`, around every
 * section. Its custom properties (`--landing-*`) carry the grid, the section
 * spacing and the text styles to everything inside.
 */
export function LandingPage({
  children,
  className,
}: {
  children: ReactNode;
  className?: string;
}): JSX.Element {
  return (
    <div className={joinClassNames(styles.page, className)}>
      {children}
      <LandingDevToolsLoader />
    </div>
  );
}

/**
 * A row of the grid. Children are `LandingCell`s. With `columns`, the row is
 * a section of 2 or 3 equal parts: on the wide grid they sit on its column
 * lines, on tablets the row gets its own equal columns with a 64 or 32 gap,
 * and phones stack them on the 4-column grid.
 */
export function LandingGrid({
  children,
  className,
  columns,
  as: Tag = 'div',
}: {
  children: ReactNode;
  className?: string;
  columns?: 2 | 3;
  as?: 'div' | 'section' | 'header' | 'footer' | 'nav';
}): JSX.Element {
  return (
    <Tag
      className={joinClassNames(
        styles.grid,
        columns === 2 ? styles.grid2 : columns === 3 ? styles.grid3 : undefined,
        className,
      )}
      data-section-columns={columns}
    >
      {children}
    </Tag>
  );
}

/**
 * A block on the grid, placed by its start and end lines on the 12-column
 * reference grid (`col={[1, 13]}` is the full width, `[1, 7]` the left half).
 * The lines snap to the nearest line of the live grid. Inside a 2- or
 * 3-column `LandingGrid`, `col`'s start line picks which part the cell is.
 */
export function LandingCell({
  col,
  children,
  className,
  align,
  fullOnCompact = true,
  compactCol,
  row,
  as: Tag = 'div',
  id,
}: {
  col: LandingLines;
  children?: ReactNode;
  className?: string;
  /** Vertical placement inside the row. */
  align?: CellAlign;
  /** On a phone, take the full width instead of the snapped span. */
  fullOnCompact?: boolean;
  /** On a phone, these reference lines instead (overrides `fullOnCompact`). */
  compactCol?: LandingLines;
  /** Pin to a row of its grid from 720px up, for side-by-side cells whose
   * source order differs from their column order. */
  row?: number;
  as?: 'div' | 'section' | 'article' | 'li' | 'nav';
  id?: string;
}): JSX.Element {
  return (
    <Tag
      className={joinClassNames(styles.cell, className)}
      data-col={`${col[0]}-${col[1]}`}
      id={id}
      style={cellPlacement({ col, compactCol, fullOnCompact, row, align })}
    >
      {children}
    </Tag>
  );
}

/**
 * A page section: a section's space above it (240, 120 on phones) and a
 * hairline divider centred in that space, across the grid's content width
 * (`divider="content"`), the full width of the page (`"full"`), or none.
 * The divider is drawn over the gap, so it takes no room.
 */
export function LandingSection({
  children,
  className,
  divider = 'content',
  id,
  'aria-labelledby': labelledBy,
}: {
  children: ReactNode;
  className?: string;
  divider?: 'content' | 'full' | 'none';
  id?: string;
  'aria-labelledby'?: string;
}): JSX.Element {
  return (
    <section
      aria-labelledby={labelledBy}
      className={joinClassNames(
        styles.section,
        divider === 'full'
          ? styles.sectionFullDivider
          : divider === 'none'
            ? styles.sectionNoDivider
            : undefined,
        className,
      )}
      id={id}
    >
      {children}
    </section>
  );
}

/** The landing text styles (the lab's `hl-text-*`). */
export type LandingTextStyle =
  | 'text-l'
  | 'display-s'
  | 'display-m'
  | 'display-l'
  | 'display-xl'
  | 'display-2xl'
  | 'display-hero'
  | 'display-56';

/** A display style a title can take at a width (everything but `text-l`). */
export type LandingTitleStyle = Exclude<LandingTextStyle, 'text-l'>;

const TEXT_CLASS: Readonly<Record<LandingTextStyle, string | undefined>> = {
  'text-l': styles.textL,
  'display-s': styles.displayS,
  'display-m': styles.displayM,
  'display-l': styles.displayL,
  'display-xl': styles.displayXl,
  'display-2xl': styles.display2xl,
  'display-hero': styles.displayHero,
  'display-56': styles.display56,
};

const MEDIUM_TITLE_CLASS: Readonly<
  Record<LandingTitleStyle, string | undefined>
> = {
  'display-s': styles.mediumDisplayS,
  'display-m': styles.mediumDisplayM,
  'display-l': styles.mediumDisplayL,
  'display-xl': styles.mediumDisplayXl,
  'display-2xl': styles.mediumDisplay2xl,
  'display-hero': styles.mediumDisplayHero,
  'display-56': styles.mediumDisplay56,
};

const COMPACT_TITLE_CLASS: Readonly<
  Record<LandingTitleStyle, string | undefined>
> = {
  'display-s': styles.compactDisplayS,
  'display-m': styles.compactDisplayM,
  'display-l': styles.compactDisplayL,
  'display-xl': styles.compactDisplayXl,
  'display-2xl': styles.compactDisplay2xl,
  'display-hero': styles.compactDisplayHero,
  'display-56': styles.compactDisplay56,
};

/** The class for one landing text style at every width. */
export function landingTextClass(style: LandingTextStyle): string {
  return TEXT_CLASS[style] ?? '';
}

/**
 * The class for a title that changes style with the width, as the lab's
 * `useTextStyle` did, in CSS: `wide` from 1280px, `medium` under it, and
 * `compact` under 720px.
 */
export function landingTitleClass(byWidth: {
  readonly wide: LandingTitleStyle;
  readonly medium: LandingTitleStyle;
  readonly compact: LandingTitleStyle;
}): string {
  return joinClassNames(
    TEXT_CLASS[byWidth.wide],
    MEDIUM_TITLE_CLASS[byWidth.medium],
    COMPACT_TITLE_CLASS[byWidth.compact],
  );
}

/** Balanced wrapping for a title, as the closing section's (Daniil, 2026-12-02). */
export const LANDING_BALANCED_TEXT_CLASS: string = styles.balanced ?? '';

function joinClassNames(...names: readonly (string | undefined)[]): string {
  return names.filter((name) => name !== undefined && name !== '').join(' ');
}

/**
 * A title set in the given lines, each its own block. The landing titles'
 * leading is tighter than the glyphs, so when the text is selected each
 * line's highlight would paint over the descenders of the line above
 * (Daniil, 2026-12-02: "why letter from 1st line being cut when selecting
 * text"). Earlier lines are drawn on top, so the selection keeps them whole.
 */
export function LandingTitleLines({
  lines,
}: {
  readonly lines: readonly string[];
}): JSX.Element {
  return (
    <>
      {lines.map((line, index) => (
        <Fragment key={line}>
          {index > 0 ? ' ' : null}
          <span className={styles.titleLine}>{line}</span>
        </Fragment>
      ))}
    </>
  );
}
