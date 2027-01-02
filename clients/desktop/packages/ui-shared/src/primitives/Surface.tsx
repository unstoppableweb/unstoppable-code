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

export type SurfaceLevel =
  | 'outline'
  | 'dashed'
  | 'depth'
  | 'sunken'
  | 'subtle'
  | 'base'
  | 'elevated'
  | 'floating';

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
  | 'popover-summary'
  | 'popover-footer'
  | 'section';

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
  | 'worktree-panel-group';

export type SurfaceVariant = SurfaceLevel | SurfaceRegion | SurfaceLegacy;

export type SurfaceBoundary =
  | 'none'
  | 'top'
  | 'table-row'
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
  'table-row': 'data-table-plain-footer',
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

export const SURFACE_LEVEL_CLASS: Readonly<Record<SurfaceLevel, string>> = {
  outline: `${HAIRLINE_INSET_RING_CLASS} ring-line-base`,
  dashed: 'border border-dashed border-line-secondary',
  depth: 'bg-depth',
  sunken: 'bg-base shadow-2xs',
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
  'popover-summary': 'canopy-popover-summary',
  'popover-footer': 'canopy-popover-footer bg-card',
  section: '',
};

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
  'pairing-code': 'rounded-lg bg-white p-2 text-black',
  'pairing-code-nested':
    'rounded-[max(0px,calc(var(--radius-row)-4px))] bg-white p-2 text-black shadow-md',
  'workflow-icon':
    'flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-accent-subtle text-m',
  'worktree-panel-group': 'canopy-panel-group',
};

export const SURFACE_VARIANT_CLASS: Readonly<Record<SurfaceVariant, string>> = {
  ...SURFACE_LEVEL_CLASS,
  ...SURFACE_REGION_CLASS,
  ...SURFACE_LEGACY_CLASS,
};

export const SURFACE_SELECTED_CLASS = `bg-accent-subtle ${HAIRLINE_INSET_RING_CLASS} ring-line-accent`;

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

export const SURFACE_DEFAULT_CORNER: SurfaceCorner = '12';

function isSurfaceLevel(variant: SurfaceVariant): variant is SurfaceLevel {
  return variant in SURFACE_LEVEL_CLASS;
}

function isSurfaceRegion(variant: SurfaceVariant): variant is SurfaceRegion {
  return variant in SURFACE_REGION_CLASS;
}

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
  readonly variant: SurfaceVariant;
  readonly as?: LayoutElement | typeof CompositeListRow;
  readonly paneWidth?: CSSProperties['width'];
  readonly paneHeight?: CSSProperties['height'];
  readonly paneBasis?: CSSProperties['flexBasis'];
  readonly nativeLeadingInset?: CSSProperties['paddingLeft'];
  readonly dragRegion?: boolean;
  readonly focusRing?: boolean;
  readonly ref?: Ref<HTMLElement>;
  readonly replay?: 'block' | 'mask';
  readonly boundary?: SurfaceBoundary;
  readonly corner?: SurfaceCorner;
  readonly extent?: SurfaceExtent;
  readonly padding?: SurfacePadding;
  readonly gap?: SpaceRole;
  readonly direction?: 'column' | 'row';
  readonly selected?: boolean;
  readonly interactive?: boolean;
  readonly className?: string;
  readonly children?: ReactNode;
}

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

export type DividerTone = 'base' | 'subtle';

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
  readonly orientation?: DividerOrientation;
  readonly tone?: DividerTone;
  readonly className?: string;
  readonly 'data-testid'?: string;
  readonly 'aria-hidden'?: boolean;
}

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
