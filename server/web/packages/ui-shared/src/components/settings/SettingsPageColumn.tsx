'use client';

import { createContext, useContext, type JSX, type ReactNode } from 'react';
import { NoticeShapeProvider } from '../../primitives/Notice';

export const TEAM_PAGE_COLUMN_CLASS =
  'mx-auto flex w-full max-w-176 min-h-full flex-1 flex-col gap-6 px-4 pb-16 pt-8 text-pretty sm:px-8';

const WIDE_PAGE_COLUMN_CLASS =
  'mx-auto flex w-full max-w-5xl min-h-full flex-1 flex-col gap-6 px-4 py-8 text-pretty sm:px-6 lg:px-8';

export type SettingsPageColumnWidth = 'settings' | 'wide';

const NESTED_COLUMN_CLASS = 'flex min-w-0 flex-col gap-6';

const SettingsPageColumnContext = createContext(false);

export interface SettingsPageColumnProps {
  readonly as?: 'main' | 'div';
  readonly className?: string;
  readonly width?: SettingsPageColumnWidth;
  readonly children: ReactNode;
}

export function SettingsPageColumn({
  as: Tag = 'div',
  className,
  width = 'settings',
  children,
}: SettingsPageColumnProps): JSX.Element {
  const nested = useContext(SettingsPageColumnContext);
  const base = nested
    ? NESTED_COLUMN_CLASS
    : width === 'wide'
      ? WIDE_PAGE_COLUMN_CLASS
      : TEAM_PAGE_COLUMN_CLASS;
  return (
    <Tag
      className={className ? `${base} ${className}` : base}
      data-testid={nested ? undefined : 'settings-page-column'}
    >
      <SettingsPageColumnContext.Provider value>
        {nested ? (
          children
        ) : (
          <NoticeShapeProvider shape="settings">{children}</NoticeShapeProvider>
        )}
      </SettingsPageColumnContext.Provider>
    </Tag>
  );
}
