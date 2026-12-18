import type { CSSProperties, HTMLAttributes, JSX, ReactNode, Ref } from 'react';
import { createElement } from 'react';
import type { CompositeListRow } from './ListRow';
import { HAIRLINE_INSET_RING_CLASS } from '../lib/row-chips';
import { REPLAY_BLOCK_CLASS, REPLAY_MASK_CLASS } from '../lib/replay-privacy';
import {
  SPACE_ROLE_GAP_CLASS,
  type LayoutElement,
  type SpaceRole,
} from './Stack';

/**
 * The one way to draw a box. `docs/design/surfaces.md` keeps raw elements
 * plain layout; a surface's radius, fill, edge and shadow come from here.
 *
 * A box is a {@link SurfaceLevel}, named by how lifted it is, plus a
 * {@link SurfaceCorner}. Neither says where the box is used, so a new place
 * never needs a new style.
 */

/**
 * How lifted a box is, lowest first. A lifted level takes its edge from its
 * shadow token, never a border. The two unfilled ones draw a line, because a
 * shadow has no fill to sit on, and `subtle` keeps the hairline ring.
 *
 * - `outline`: a hairline box with no fill.
 * - `dashed`: a dashed line with no fill, for a drop zone or a placeholder.
 * - `sunken`: the page fill, a well inside another box.
 * - `subtle`: the secondary fill with a hairline ring, a quiet grouped box.
 * - `base`: the card fill, a standalone box on the page.
 * - `elevated`: the card fill with a deeper shadow, over a busy background.
 * - `floating`: the tertiary fill with the largest shadow, over the page
 *   itself.
 */
export type SurfaceLevel =
  | 'outline'
  | 'dashed'
  | 'sunken'
  | 'subtle'
  | 'base'
  | 'elevated'
  | 'floating';

/**
 * A full-bleed part of a page or pane, with square corners. `boundary`
 * supplies its attached edge.
 *
 * - `page`: the full-height page column, with base fill and primary ink.
 * - `pane`: a full-bleed page region.
 * - `panel`: a full-bleed card-fill work panel.
 * - `rail`: a full-bleed navigation region on the sidebar fill.
 * - `well`: a full-bleed secondary region.
 * - `section`: an unfilled region attached to a pane.
 * - `popover-footer`: an action band at the foot of a popover, on the card
 *   fill (`--bg-primary`). It meets the popover's edges (the host bleeds it through
 *   the surface inset), takes its top edge from `boundary`, and repeats the
 *   popover's inset edge over its fill (`.canopy-popover-footer`).
 */
export type SurfaceRegion =
  | 'page'
  | 'centered-page'
  | 'pane'
  | 'app-pane'
  | 'startup-pane'
  | 'panel'
  | 'tinted-panel'
  | 'quiet-panel'
  | 'workspace-panel'
  | 'rail'
  | 'well'
  | 'popover-footer'
  | 'section';

/**
 * Styles still named after the one place that uses them. Each is a row, a
 * tinted notice, a marker or a fixed fill rather than a box on a level; they
 * leave as their callers move to `ListRow`, `Notice` and the marker
 * vocabulary. Never add one.
 */
export type SurfaceLegacy =
  | 'share-recipient-highlight'
  | 'share-recipient'
  | 'branch-control'
  | 'mcp-manage-row'
  | 'share-status-list'
  | 'guidance-step'
  | 'pairing-code'
  | 'pairing-code-nested'
  | 'workflow-icon'
  | 'worktree-panel-group'
  | 'workflow-nav-current'
  | 'workflow-nav-job';

export type SurfaceVariant = SurfaceLevel | SurfaceRegion | SurfaceLegacy;

/** Attached boundaries between regions of a pane, without a rounded box. */
export type SurfaceBoundary =
  | 'none'
  | 'top'
  | 'bottom'
  | 'muted-bottom'
  | 'bottom-right'
  | 'between-rows'
  | 'start'
  | 'active-rail'
  | 'left'
  | 'end'
  | 'right'
  | 'wide-right'
  | 'block'
  | 'frame';

const SURFACE_BOUNDARY_CLASS: Readonly<Record<SurfaceBoundary, string>> = {
  none: '',
  top: 'border-t',
  bottom: 'border-b',
  'muted-bottom': 'border-b border-line-tertiary',
  'bottom-right': 'border-b border-r',
  'between-rows': 'border-b last:border-b-0',
  start: 'border-s',
  left: 'border-l',
  'active-rail': 'border-l-2 border-line-accent',
  end: 'border-e',
  right: 'border-r',
  'wide-right': 'md:border-r',
  block: 'border-y',
  frame: `${HAIRLINE_INSET_RING_CLASS} ring-line-base`,
};

/**
 * The corner of a {@link SurfaceLevel} box, in pixels: `none`, `8`, `12`
 * (the default), `16`, `20`, `24`, or `pill`. `drawer` is the composer drawer's
 * corner (`--radius-drawer`), for a box that holds drawer rows over a 4px
 * inset, so its corners nest around theirs. `row` is a list row's corner
 * (`--radius-row`), for a box drawn behind one row, such as a row lifted
 * for a drag. Regions are always square.
 */
export type SurfaceCorner =
  | 'none'
  | '8'
  | '12'
  | '16'
  | '20'
  | '24'
  | 'pill'
  | 'drawer'
  | 'row';

/** A pane's height comes from its parent or the viewport, never a caller override. */
export type SurfaceExtent =
  | 'content'
  | 'parent'
  | 'viewport'
  | 'dynamic-viewport'
  | 'window-toolbar'
  | 'window'
  | 'wide-parent'
  | 'worktree-split'
  | 'workflow-navigation'
  | 'picker-scroll'
  | 'advisor-overlay'
  | 'advisor-toolbar'
  | 'cowork-toolbar'
  | 'portal-toolbar'
  | 'aux-toolbar'
  | 'breadcrumb-toolbar'
  | 'mobile-toolbar'
  | 'portal-touch-toolbar'
  | 'workspace-toolbar'
  | 'subagents-toolbar';

const SURFACE_EXTENT_CLASS: Readonly<Record<SurfaceExtent, string>> = {
  content: '',
  parent: 'h-full',
  viewport: 'h-screen',
  'dynamic-viewport': 'h-dvh',
  'window-toolbar': 'max-h-10.75',
  window: 'min-h-dvh',
  'wide-parent': 'lg:h-full',
  'worktree-split': 'h-[52vh] min-h-105 lg:h-full',
  'workflow-navigation': 'max-h-60',
  'picker-scroll': 'max-h-48',
  'advisor-overlay': 'max-h-[calc(100vh-32px)]',
  'advisor-toolbar': 'min-h-10.75',
  'cowork-toolbar': 'min-h-11.5',
  'portal-toolbar': 'h-10',
  'aux-toolbar': 'h-9.5',
  'breadcrumb-toolbar': 'h-11.5',
  'mobile-toolbar': 'h-11',
  'portal-touch-toolbar': 'h-12',
  'workspace-toolbar': 'h-10.75',
  'subagents-toolbar': 'min-h-12',
};

/**
 * The inner padding, by role. `none` lets the content lay itself out (a
 * list of rows, a full-bleed image).
 */
export type SurfacePadding =
  | 'none'
  | 'tight'
  | 'compact'
  | 'default'
  | 'roomy'
  | 'window-toolbar'
  | 'diff-controls'
  | 'toolbar-trigger'
  | 'file-overlap'
  | 'section-compact'
  | 'section-default'
  | 'dialog-footer'
  | 'dialog-footer-medium'
  | 'section-top'
  | 'section-top-tight'
  | 'titlebar-trailing'
  | 'menu-inset'
  | 'picker-section'
  | 'compact-toolbar'
  | 'diagram-toolbar'
  | 'board-header'
  | 'workflow-nav-leading'
  | 'navigation-inset'
  | 'nested-tight'
  | 'nested-compact'
  | 'nested'
  | 'underline-tight'
  | 'panel-actions'
  | 'dialog-header'
  | 'form-footer'
  | 'row-block'
  | 'panel-heading'
  | 'toolbar-tight'
  | 'toolbar-compact'
  | 'page-inline'
  | 'safe-area-top'
  | 'wide-trailing';

/** Fill, edge and shadow per level: the one place a box's look changes. */
export const SURFACE_LEVEL_CLASS: Readonly<Record<SurfaceLevel, string>> = {
  outline: `${HAIRLINE_INSET_RING_CLASS} ring-line-base`,
  dashed: 'border border-dashed border-line-secondary',
  sunken: 'bg-base shadow-2xs',
  // The secondary fill equals the card fill in light theme and is faint in
  // dark, so a subtle box needs a drawn edge: the hairline ring, which is a
  // box-shadow and not a border.
  subtle: `bg-secondary ${HAIRLINE_INSET_RING_CLASS} ring-line-base`,
  base: 'bg-card shadow-xs',
  elevated: 'bg-card shadow-lg',
  floating: 'bg-tertiary shadow-xl',
};

const SURFACE_REGION_CLASS: Readonly<Record<SurfaceRegion, string>> = {
  page: 'flex min-h-screen flex-col bg-base fg-primary',
  'centered-page': 'flex min-h-screen items-center justify-center bg-base',
  pane: 'bg-base',
  'app-pane': 'bg-base fg-primary',
  'startup-pane': 'bg-base fg-primary animate-fade-in',
  panel: 'bg-card',
  'tinted-panel': 'bg-card/50',
  'quiet-panel': 'bg-fg-primary/[0.02]',
  'workspace-panel': 'min-h-55 bg-card/50',
  rail: 'bg-sidebar',
  well: 'bg-secondary',
  'popover-footer': 'canopy-popover-footer bg-card',
  section: '',
};

/** Each legacy style's classes, its fixed corner included. */
const SURFACE_LEGACY_CLASS: Readonly<Record<SurfaceLegacy, string>> = {
  'share-recipient-highlight':
    'flex min-w-0 items-center gap-2 rounded-lg bg-success-subtle px-2 py-1 transition-colors duration-200',
  'share-recipient':
    'flex min-w-0 items-center gap-2 rounded-lg px-2 py-1 transition-colors duration-200',
  'branch-control': 'rounded-md transition-colors hover:bg-subtle',
  'mcp-manage-row':
    'flex items-center gap-3 rounded-md px-2.5 py-2 hover:bg-fg-primary/[0.04]',
  'share-status-list':
    'flex list-disc flex-col gap-1 rounded-lg border border-line-attention/30 bg-warning-subtle px-7 py-2 text-xs fg-secondary',
  'guidance-step':
    'mt-px flex h-5 w-5 shrink-0 items-center justify-center rounded-full bg-secondary text-xs font-semibold fg-primary',
  // Raw white and black on purpose (colors.md, Never: documented exceptions):
  // the QR tile stays white with black ink in every color mode, because phone
  // cameras misread a QR that a dark surface inverts. The ink reaches codes
  // drawn in `currentColor`; image codes carry their own.
  'pairing-code': 'rounded-lg bg-white p-2 text-black',
  // The same tile inset 4px inside a sidebar row-radius card (the sidebar
  // mobile-app prompt): its corners nest, row radius minus the 4px inset. A
  // small shadow keeps the white tile visible on the card's own white in
  // light mode.
  'pairing-code-nested':
    'rounded-[max(0px,calc(var(--radius-row)-4px))] bg-white p-2 text-black shadow-md',
  'workflow-icon':
    'flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-accent-subtle text-m',
  'worktree-panel-group': 'canopy-panel-group',
  'workflow-nav-current':
    'flex items-center bg-fg-primary/[0.04] font-semibold transition-colors',
  'workflow-nav-job':
    'flex items-center transition-colors hover:bg-fg-primary/[0.04]',
};

/** Fill, edge and shadow per variant. Corners are {@link SURFACE_CORNER_CLASS}. */
export const SURFACE_VARIANT_CLASS: Readonly<Record<SurfaceVariant, string>> = {
  ...SURFACE_LEVEL_CLASS,
  ...SURFACE_REGION_CLASS,
  ...SURFACE_LEGACY_CLASS,
};

/**
 * The selected state: the accent's subtle fill and edge, for a box the user
 * picked (a plan, a project, a template). It replaces the level's own fill
 * and edge and keeps its corner.
 */
export const SURFACE_SELECTED_CLASS = `bg-accent-subtle ${HAIRLINE_INSET_RING_CLASS} ring-line-accent`;

/** The class of each {@link SurfaceCorner}. */
export const SURFACE_CORNER_CLASS: Readonly<Record<SurfaceCorner, string>> = {
  none: '',
  '8': 'rounded-md',
  '12': 'rounded-lg',
  '16': 'rounded-xl',
  '20': 'rounded-2xl',
  '24': 'rounded-3xl',
  pill: 'rounded-full',
  drawer: 'rounded-drawer',
  row: 'rounded-row',
};

/** The corner a level box takes when the caller names none. */
export const SURFACE_DEFAULT_CORNER: SurfaceCorner = '12';

function isSurfaceLevel(variant: SurfaceVariant): variant is SurfaceLevel {
  return variant in SURFACE_LEVEL_CLASS;
}

function isSurfaceRegion(variant: SurfaceVariant): variant is SurfaceRegion {
  return variant in SURFACE_REGION_CLASS;
}

/** The hover of a clickable box: the fill darkens, as a list row's does. */
export const SURFACE_INTERACTIVE_CLASS = 'hover:bg-subtle';

export const SURFACE_PADDING_CLASS: Readonly<Record<SurfacePadding, string>> = {
  none: '',
  tight: 'p-2',
  compact: 'p-3',
  default: 'p-4',
  roomy: 'p-6',
  'window-toolbar': 'px-5 py-2',
  'diff-controls': 'px-1 pt-1',
  'toolbar-trigger': 'py-1.5 pl-3 pr-1',
  'file-overlap': 'px-3 pt-1 pb-3',
  'section-compact': 'px-3 py-2',
  'section-default': 'px-4 py-2',
  'dialog-footer': 'px-6 py-3',
  'dialog-footer-medium': 'px-5 py-3',
  'section-top': 'pt-4',
  'section-top-tight': 'pt-2',
  'titlebar-trailing': 'pr-2',
  'menu-inset': 'p-1',
  'picker-section': 'px-2 py-1.5',
  'compact-toolbar': 'px-3 py-1.5',
  'diagram-toolbar': 'px-2.5 py-1.5',
  'board-header': 'px-2.5 py-2',
  'workflow-nav-leading': 'pl-1.5',
  'navigation-inset': 'pl-1',
  'nested-tight': 'pl-2',
  'nested-compact': 'pl-3',
  nested: 'pl-4',
  'underline-tight': 'pb-1',
  'panel-actions': 'pt-3 px-4',
  'dialog-header': 'px-6 py-2',
  'form-footer': 'px-6 py-4',
  'row-block': 'py-3',
  'panel-heading': 'px-4 py-3',
  'toolbar-tight': 'px-2',
  'toolbar-compact': 'px-3',
  'page-inline': 'px-4',
  'safe-area-top': 'pt-[env(safe-area-inset-top)]',
  'wide-trailing': 'md:pr-3',
};

type SurfaceAttributes = Omit<
  HTMLAttributes<HTMLElement>,
  'className' | 'style' | 'children'
>;

export interface SurfaceProps extends SurfaceAttributes {
  /** A level, a region, or a legacy style; see {@link SurfaceVariant}. */
  readonly variant: SurfaceVariant;
  /** The element to render. Compound interactive rows use CompositeListRow. */
  readonly as?: LayoutElement | typeof CompositeListRow;
  /** Width supplied by a resizable split-pane host. */
  readonly paneWidth?: CSSProperties['width'];
  /** Height measured by a native window host. */
  readonly paneHeight?: CSSProperties['height'];
  /** Basis of a resizable tray in a flex column. */
  readonly paneBasis?: CSSProperties['flexBasis'];
  /** Native titlebar clearance supplied by the window host. */
  readonly nativeLeadingInset?: CSSProperties['paddingLeft'];
  /** Desktop window-chrome hit testing. */
  readonly dragRegion?: boolean;
  /** Draw the shared keyboard-focus outline on a focusable surface. */
  readonly focusRing?: boolean;
  readonly ref?: Ref<HTMLElement>;
  /** Keep private content protected when its raw wrapper becomes a Surface. */
  readonly replay?: 'block' | 'mask';
  /** An attached pane boundary. Box variants already own their full edge. */
  readonly boundary?: SurfaceBoundary;
  /** The corner of a level box; see {@link SurfaceCorner}. */
  readonly corner?: SurfaceCorner;
  /** Fill the parent's height or the viewport; intrinsic content by default. */
  readonly extent?: SurfaceExtent;
  /** Inner padding by role; `none` by default. */
  readonly padding?: SurfacePadding;
  /**
   * Lay the children out as a vertical stack with this gap, so the box and
   * its column are one element. Leave it out to lay the children out with
   * a `Stack` or `Inline` inside.
   */
  readonly gap?: SpaceRole;
  /** Direction of the layout when gap is set. */
  readonly direction?: 'column' | 'row';
  /** The picked state; see {@link SURFACE_SELECTED_CLASS}. */
  readonly selected?: boolean;
  /** A clickable box; see {@link SURFACE_INTERACTIVE_CLASS}. */
  readonly interactive?: boolean;
  /**
   * Placement only (width, flex participation, position, overflow); never
   * the surface's radius, fill, edge, shadow or padding.
   */
  readonly className?: string;
  readonly children?: ReactNode;
}

/** The class list a {@link Surface} renders, for tests and lab sheets. */
export function surfaceClassName({
  variant,
  corner = SURFACE_DEFAULT_CORNER,
  extent = 'content',
  padding = 'none',
  gap,
  direction,

  selected = false,
  interactive = false,
  boundary = 'none',
  replay,
  className,
}: Pick<
  SurfaceProps,
  | 'variant'
  | 'corner'
  | 'extent'
  | 'padding'
  | 'gap'
  | 'direction'
  | 'selected'
  | 'interactive'
  | 'boundary'
  | 'replay'
  | 'className'
>): string {
  return [
    gap
      ? `flex${direction === 'row' ? '' : ' flex-col'} ${SPACE_ROLE_GAP_CLASS[gap]}`
      : '',
    isSurfaceLevel(variant) ? SURFACE_CORNER_CLASS[corner] : '',
    selected ? SURFACE_SELECTED_CLASS : SURFACE_VARIANT_CLASS[variant],
    isSurfaceRegion(variant) &&
    variant !== 'page' &&
    variant !== 'centered-page' &&
    variant !== 'app-pane' &&
    variant !== 'startup-pane' &&
    !(boundary === 'frame' && selected)
      ? SURFACE_BOUNDARY_CLASS[boundary]
      : '',
    interactive ? SURFACE_INTERACTIVE_CLASS : '',
    SURFACE_PADDING_CLASS[padding],
    SURFACE_EXTENT_CLASS[extent],
    replay === 'block'
      ? REPLAY_BLOCK_CLASS
      : replay === 'mask'
        ? REPLAY_MASK_CLASS
        : '',
    className ?? '',
  ]
    .filter(Boolean)
    .join(' ');
}

/**
 * A box drawn by level and corner. Children never set the box's look, and
 * the caller's `className` never does either. A box that seems to need
 * another look takes the nearest level; it never gets a style of its own.
 */
export function Surface({
  as: Tag = 'div',
  variant,
  paneWidth,
  paneHeight,
  paneBasis,
  nativeLeadingInset,
  dragRegion,
  focusRing,
  corner,
  extent,
  padding,
  gap,
  direction,
  selected,
  interactive,
  boundary,
  replay,
  className,
  children,
  ...rest
}: SurfaceProps): JSX.Element {
  const props = {
    ...rest,
    'data-surface': variant,
    style:
      paneWidth === undefined &&
      paneHeight === undefined &&
      paneBasis === undefined &&
      nativeLeadingInset === undefined
        ? undefined
        : {
            width: paneWidth,
            height: paneHeight,
            flexBasis: paneBasis,
            paddingLeft: nativeLeadingInset,
          },
    'data-selected': selected ? '' : undefined,
    className: surfaceClassName({
      variant,
      corner,
      extent,
      padding,
      gap,
      direction,
      selected,
      interactive,
      boundary,
      replay,
      className: [
        dragRegion === undefined
          ? ''
          : dragRegion
            ? 'electron-drag'
            : 'electron-no-drag',
        focusRing ? 'focus-ring' : '',
        className,
      ]
        .filter(Boolean)
        .join(' '),
    }),
  };
  if (typeof Tag === 'string') return createElement(Tag, props, children);

  const { ref, ...rowProps } = props;
  return createElement(
    Tag,
    {
      ...rowProps,
      presentation: 'surface',
      ref:
        typeof ref === 'function'
          ? ref
          : ref
            ? (element): void => {
                ref.current = element;
              }
            : undefined,
    },
    children,
  );
}

export type DividerOrientation = 'horizontal' | 'vertical';

/**
 * A divider's line color. `base` is the default boundary; `subtle` is the
 * quietest line role, for dividers between rows inside a small card where
 * the base line reads too heavy.
 */
export type DividerTone = 'base' | 'subtle';

// `!`: the base line color is set by an unlayered `*` rule in
// canopy-tokens-core.css, which beats any layered color utility.
const DIVIDER_TONE_CLASS: Record<DividerTone, string> = {
  base: '',
  subtle: ' border-line-quaternary!',
};

const STATUS_ILLUSTRATION_CLASS = {
  confirmation: 'h-16 w-16',
  profile: 'h-12 w-12 fg-accent-strong',
  workers: 'mx-auto h-10 w-10 fg-secondary',
  member: 'h-8 w-8 fg-secondary',
  'section-heading': 'mt-0.5 h-9 w-9 shrink-0 fg-accent-strong',
} as const;

const STATUS_ILLUSTRATION_TONE = {
  success: 'bg-success-subtle',
  warning: 'bg-warning-subtle',
  subtle: 'bg-subtle',
  accent: 'bg-accent-subtle',
  neutral: 'bg-secondary',
} as const;

/** A centered icon for a confirmation, empty state, or identity row. */
export function StatusIllustration({
  tone,
  variant = 'confirmation',
  children,
}: {
  readonly tone: keyof typeof STATUS_ILLUSTRATION_TONE;
  readonly variant?: keyof typeof STATUS_ILLUSTRATION_CLASS;
  readonly children: ReactNode;
}): JSX.Element {
  const Tag =
    variant === 'confirmation' || variant === 'workers' ? 'div' : 'span';
  return (
    <Tag
      className={`flex items-center justify-center rounded-full ${STATUS_ILLUSTRATION_CLASS[variant]} ${STATUS_ILLUSTRATION_TONE[tone]}`}
    >
      {children}
    </Tag>
  );
}

export interface DividerProps {
  /** `horizontal` (a full-width line) by default. */
  readonly orientation?: DividerOrientation;
  /** `base` by default. */
  readonly tone?: DividerTone;
  /**
   * Placement only: inset (`mx-4`), flex participation. The line's weight
   * and color are the divider's own.
   */
  readonly className?: string;
  readonly 'data-testid'?: string;
  /**
   * Hide a decorative line (between two labelled steps, beside "Or") from
   * assistive technology.
   */
  readonly 'aria-hidden'?: boolean;
}

/**
 * The shared hairline divider: the light boundary `docs/design/layout.md`
 * reaches for before a card. One physical pixel in the base line color. A
 * horizontal divider fills a block or column parent's width (give it
 * `flex-1` or a width in a row); a vertical one stretches to its row's
 * height.
 */
export function Divider({
  orientation = 'horizontal',
  tone = 'base',
  className,
  ...rest
}: DividerProps): JSX.Element {
  const line = `${
    orientation === 'horizontal'
      ? 'h-0 shrink-0 border-t'
      : 'w-0 shrink-0 self-stretch border-l'
  }${DIVIDER_TONE_CLASS[tone]}`;
  return (
    <div
      {...rest}
      role="separator"
      aria-orientation={orientation}
      className={className ? `${line} ${className}` : line}
    />
  );
}

/** Desktop page chrome whose pinned edge fades without changing row geometry. */
export function PageTitlebarSurface({
  pinned,
  scrolled,
  divider,
  height,
  dragRegion,
  className,
  children,
  testId,
}: {
  readonly pinned: boolean;
  readonly scrolled: boolean;
  readonly divider: boolean;
  readonly height: 'bar' | 'breadcrumb' | 'content';
  readonly dragRegion: boolean;
  readonly className?: string;
  readonly children: ReactNode;
  readonly testId?: string;
}): JSX.Element {
  const placement = [
    'flex shrink-0 items-stretch',
    dragRegion ? 'electron-drag' : '',
    pinned
      ? "sticky top-0 after:pointer-events-none after:absolute after:inset-x-0 after:bottom-0 after:h-[var(--border-hairline)] after:bg-[var(--line-base)] after:transition-opacity after:duration-150 after:content-['']"
      : '',
    pinned ? (scrolled ? 'after:opacity-100' : 'after:opacity-0') : '',
    className,
  ]
    .filter(Boolean)
    .join(' ');
  return (
    <div
      data-testid={testId}
      className={surfaceClassName({
        variant: pinned ? 'pane' : 'section',
        boundary: divider ? 'bottom' : undefined,
        extent:
          height === 'bar'
            ? 'portal-toolbar'
            : height === 'breadcrumb'
              ? 'breadcrumb-toolbar'
              : undefined,
        className: placement,
      })}
    >
      {children}
    </div>
  );
}
