import type { HTMLAttributes, JSX, ReactNode } from 'react';
import {
  PAGE_COLUMN_WIDTH_CLASS,
  type PageColumnWidth,
} from '@canopy/ui-shared/components';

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
  stack?: boolean;
  width?: PageColumnWidth;
}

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
