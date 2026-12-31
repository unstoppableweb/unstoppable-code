import type { HTMLAttributes, JSX, ReactNode } from 'react';
import {
  PAGE_COLUMN_WIDTH_CLASS,
  type PageColumnWidth,
} from '@canopy/ui-shared/components';

/**
 * Space kept below the content. `default` (32px) ends a scrolling page body;
 * `tight` (16px) and `compact` (24px) close a fixed header block (heading,
 * tabs, filters) that a scrolling body follows; `spacious` (64px) ends a long
 * catalog so its last card clears the bottom edge.
 */
export type PageContentBottomInset =
  | 'tight'
  | 'compact'
  | 'default'
  | 'spacious';

const BOTTOM_INSET_CLASS_NAMES: Record<PageContentBottomInset, string> = {
  tight: 'pb-4',
  compact: 'pb-6',
  default: 'pb-8',
  spacious: 'pb-16',
};

export interface PageContentProps extends HTMLAttributes<HTMLDivElement> {
  children: ReactNode;
  bottomInset?: PageContentBottomInset;
  /** Stack children as page sections, 24px apart. */
  stack?: boolean;
  /** The column's maximum width, one of the shared page widths. */
  width?: PageColumnWidth;
}

/** Shared centered maximum width and gutter for top-level pages. */
export function PageContent({
  children,
  className,
  bottomInset = 'default',
  stack = false,
  width = 'wide',
  ...props
}: PageContentProps): JSX.Element {
  return (
    <div
      {...props}
      className={`mx-auto w-full ${PAGE_COLUMN_WIDTH_CLASS[width]} px-8 ${BOTTOM_INSET_CLASS_NAMES[bottomInset]}${stack ? ' flex flex-col gap-6' : ''} ${className ?? ''}`}
    >
      {children}
    </div>
  );
}
