import { Fragment, type CSSProperties, type JSX, type ReactNode } from 'react';
import { LandingDevToolsLoader } from './dev/landing-dev-tools-loader';
import styles from './landing-layout.module.css';

export const LANDING_GRID = {
  wideColumns: 38,
  mediumColumns: 19,
  compactColumns: 4,
  referenceColumns: 12,
  maxWidth: 1200,
  margin: 24,
  baseline: 4,
  section: 240,
  twoColumnGap: 64,
  threeColumnGap: 32,
  mediumMinWidth: 720,
  wideMinWidth: 1080,
} as const;

export type LandingLines = readonly [number, number];

function snapLine(line: number, columns: number): number {
  return Math.round(((line - 1) / LANDING_GRID.referenceColumns) * columns) + 1;
}

function snappedSpan(lines: LandingLines, columns: number): string {
  const start = snapLine(lines[0], columns);
  let end = snapLine(lines[1], columns);
  if (end <= start) end = Math.min(start + 1, columns + 1);
  return `${start} / ${end}`;
}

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

type CellPlacementStyle = CSSProperties &
  Record<`--cell-${string}`, string | undefined>;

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
  align?: CellAlign;
  fullOnCompact?: boolean;
  compactCol?: LandingLines;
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

export type LandingTextStyle =
  | 'text-l'
  | 'display-s'
  | 'display-m'
  | 'display-l'
  | 'display-xl'
  | 'display-2xl'
  | 'display-hero'
  | 'display-56';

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

export function landingTextClass(style: LandingTextStyle): string {
  return TEXT_CLASS[style] ?? '';
}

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

export const LANDING_BALANCED_TEXT_CLASS: string = styles.balanced ?? '';

function joinClassNames(...names: readonly (string | undefined)[]): string {
  return names.filter((name) => name !== undefined && name !== '').join(' ');
}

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
