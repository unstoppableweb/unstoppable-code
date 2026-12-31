import type { HTMLAttributes, JSX, ReactNode } from 'react';

export interface NoticeListProps extends Omit<
  HTMLAttributes<HTMLElement>,
  'className' | 'children'
> {
  children: ReactNode;
}

export interface NoticeListItemProps extends Omit<
  HTMLAttributes<HTMLElement>,
  'className' | 'children'
> {
  children: ReactNode;
}

export function NoticeList({
  children,
  ...rest
}: NoticeListProps): JSX.Element {
  return (
    <span role="list" className="flex flex-col gap-0.5 pt-2" {...rest}>
      {children}
    </span>
  );
}

export function NoticeListItem({
  children,
  ...rest
}: NoticeListItemProps): JSX.Element {
  return (
    <span role="listitem" className="block pl-4 -indent-4" {...rest}>
      <span aria-hidden="true" className="pr-1.5">
        •
      </span>
      {children}
    </span>
  );
}
