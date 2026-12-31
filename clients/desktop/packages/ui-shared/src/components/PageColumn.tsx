import type { JSX, ReactNode } from 'react';
import { SPACE_ROLE_GAP_CLASS } from '../primitives/Stack';

export const PAGE_COLUMN_WIDTH_CLASS = {
  content: 'max-w-176',
  wide: 'max-w-6xl',
  xwide: 'max-w-360',
} as const;

export type PageColumnWidth = keyof typeof PAGE_COLUMN_WIDTH_CLASS;

const PAGE_GUTTER_CLASS = 'px-4 sm:px-8';

export interface PageColumnProps {
  readonly width: PageColumnWidth;
  readonly as?: 'main' | 'div' | 'section' | 'article';
  readonly className?: string;
  readonly 'data-testid'?: string;
  readonly children?: ReactNode;
}

export function PageColumn({
  width,
  as: Tag = 'div',
  className,
  'data-testid': testId,
  children,
}: PageColumnProps): JSX.Element {
  const base = `mx-auto flex w-full min-w-0 flex-col ${SPACE_ROLE_GAP_CLASS.page} ${PAGE_GUTTER_CLASS} ${PAGE_COLUMN_WIDTH_CLASS[width]}`;
  return (
    <Tag
      className={className ? `${base} ${className}` : base}
      data-testid={testId}
    >
      {children}
    </Tag>
  );
}
