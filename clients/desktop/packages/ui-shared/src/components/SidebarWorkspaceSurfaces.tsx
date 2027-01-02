'use client';

import {
  type ComponentPropsWithRef,
  type JSX,
  type ReactNode,
  useLayoutEffect,
  useRef,
  useState,
} from 'react';
import {
  SIDEBAR_STATUS_SPLIT_HOVER_WASH_CLASSNAME,
  SIDEBAR_STATUS_SURFACE_CLASSNAME,
} from '../lib/sidebar-status-surface';
import { ListRowFrame } from '../primitives/ListRow';

type DivProps = Omit<ComponentPropsWithRef<'div'>, 'className'>;

export function SidebarWorkspaceHoverPanel({
  preview,
  entering,
  concealed,
  ...props
}: DivProps & {
  readonly preview: boolean;
  readonly entering: boolean;
  readonly concealed: boolean;
}): JSX.Element {
  const position = preview
    ? `app-sidebar-preview-surface sidebar-preview-slide absolute left-0 top-0 shadow-xl ${entering ? 'sidebar-preview-instant' : ''}`
    : 'relative';
  const edge = concealed
    ? 'border-0 pointer-events-none'
    : 'border-y-0 border-l-0 border-r';
  return (
    <div
      {...props}
      className={`app-sidebar-material sidebar-resizable-divider flex h-full flex-col text-s font-normal ${position} ${edge}`}
    />
  );
}

export function SidebarCoworkHeader({
  dragging,
  ...props
}: DivProps & { readonly dragging: boolean }): JSX.Element {
  return (
    <ListRowFrame
      {...props}
      layout="sidebar-workspace"
      state={dragging ? 'sidebar-dragging' : 'sidebar-idle'}
    />
  );
}

export function SidebarWorkspaceFrame({
  spacing,
  code = false,
  highlightPlaying = false,
  ...props
}: DivProps & {
  readonly spacing: 'none' | 'expanded' | 'compact';
  readonly code?: boolean;
  readonly highlightPlaying?: boolean;
}): JSX.Element {
  const separation = spacing === 'expanded' ? 'h-2' : 'h-px';
  return (
    <>
      <div
        {...props}
        className={
          code
            ? `relative rounded-lg ${highlightPlaying ? 'workspace-highlight-pulse' : ''}`
            : 'group/row relative rounded-row transition-colors'
        }
      />
      {spacing !== 'none' && (
        <div aria-hidden className={`shrink-0 ${separation}`} />
      )}
    </>
  );
}

export function SidebarCustomizeDragFrame({
  fixed,
  dragging,
  ...props
}: DivProps & {
  readonly fixed: boolean;
  readonly dragging: boolean;
}): JSX.Element {
  return (
    <div
      {...props}
      className={
        fixed
          ? undefined
          : `focus-ring rounded-row${dragging ? ' relative z-10' : ''}`
      }
    />
  );
}

export function SidebarCustomizeDragRow({
  dragging,
  ...props
}: DivProps & { readonly dragging: boolean }): JSX.Element {
  return (
    <ListRowFrame
      {...props}
      layout="sidebar-customize"
      state={dragging ? 'drag-preview' : 'sidebar-idle'}
    />
  );
}

export function SidebarFooterBannerSurface({
  split = false,
  tall,
  surface,
  ...props
}: DivProps & {
  readonly split?: boolean;
  readonly surface?: 'status' | 'development';
  readonly tall: boolean;
}): JSX.Element {
  const appearance =
    surface === 'development'
      ? 'bg-warning-subtle fg-primary shadow-md'
      : surface === 'status'
        ? SIDEBAR_STATUS_SURFACE_CLASSNAME
        : '';
  const interaction = split
    ? surface === 'status'
      ? SIDEBAR_STATUS_SPLIT_HOVER_WASH_CLASSNAME
      : ''
    : 'overflow-hidden';
  return (
    <div
      {...props}
      className={`${tall ? 'h-8' : 'h-7'} flex w-full items-center gap-1.5 whitespace-nowrap rounded-row py-0 pl-1 pr-2 text-xs font-normal ${interaction} ${appearance}`}
    />
  );
}

export function SidebarFooterBannerExpandableSurface({
  expanded,
  header,
  cornerAction,
  children,
  ...props
}: Omit<DivProps, 'children'> & {
  readonly expanded: boolean;
  readonly header: ReactNode;
  readonly cornerAction?: ReactNode;
  readonly children: ReactNode;
}): JSX.Element {
  const headerRef = useRef<HTMLDivElement | null>(null);
  const bodyRef = useRef<HTMLDivElement | null>(null);
  const [heights, setHeights] = useState<{
    readonly header: number;
    readonly body: number;
  } | null>(null);
  useLayoutEffect(() => {
    const headerNode = headerRef.current;
    const bodyNode = bodyRef.current;
    if (!headerNode || !bodyNode) return undefined;
    const measure = (): void => {
      setHeights({
        header: headerNode.offsetHeight,
        body: bodyNode.offsetHeight,
      });
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(headerNode);
    observer.observe(bodyNode);
    return (): void => observer.disconnect();
  }, []);

  const layer = (open: boolean, rise: boolean): string =>
    `inset-x-0 top-0 transition-[opacity,translate] ease-out-strong motion-reduce:translate-y-0 ${
      open
        ? `opacity-100 translate-y-0 ${expanded ? 'duration-150 delay-75' : 'duration-100 delay-50'}`
        : `opacity-0 ${expanded ? 'duration-100' : 'duration-75'} ${rise ? 'translate-y-1' : ''}`
    }`;
  return (
    <div
      {...props}
      data-expanded={expanded}
      data-banner-motion=""
      className={`relative w-full overflow-hidden rounded-row transition-[height] ease-in-out-strong motion-reduce:transition-none ${
        expanded ? 'duration-250' : 'duration-150'
      } ${SIDEBAR_STATUS_SURFACE_CLASSNAME}`}
      style={
        heights
          ? { height: expanded ? heights.body : heights.header }
          : undefined
      }
    >
      <div
        ref={headerRef}
        inert={expanded}
        data-banner-motion={expanded ? 'leave' : 'arrive'}
        className={`${expanded || heights ? 'absolute' : 'relative'} ${layer(!expanded, false)}`}
      >
        <div
          className={`rounded-row ${SIDEBAR_STATUS_SPLIT_HOVER_WASH_CLASSNAME}`}
        >
          {header}
        </div>
      </div>
      <div
        ref={bodyRef}
        inert={!expanded}
        data-banner-motion={expanded ? 'arrive' : 'leave'}
        className={`${!expanded || heights ? 'absolute' : 'relative'} ${layer(expanded, true)}`}
      >
        {children}
      </div>
      {cornerAction}
    </div>
  );
}

export function SidebarFooterBannerCornerGlyph({
  shape,
}: {
  readonly shape: 'close' | 'minus';
}): JSX.Element {
  const stroke = (angle: number): JSX.Element => (
    <path
      d="M5 12h14"
      data-banner-motion=""
      className={`transition-transform ease-in-out-strong motion-reduce:transition-none ${
        shape === 'minus' ? 'duration-250' : 'duration-150'
      }`}
      style={{
        transformOrigin: '12px 12px',
        transform:
          shape === 'close' ? `rotate(${angle}deg) scaleX(1.21)` : 'none',
      }}
    />
  );
  return (
    <svg
      aria-hidden="true"
      data-glyph={shape}
      width={14}
      height={14}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={2}
      strokeLinecap="round"
    >
      {stroke(45)}
      {stroke(-45)}
    </svg>
  );
}
