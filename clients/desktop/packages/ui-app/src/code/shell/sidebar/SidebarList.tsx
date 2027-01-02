import type { HTMLAttributes, JSX, ReactNode, Ref } from 'react';

export type SidebarListRowGap = 'none' | 'hairline' | 'thin';

export const SIDEBAR_ROW_GAP_CLASS_NAMES: Record<SidebarListRowGap, string> = {
  none: '',
  hairline: 'gap-px',
  thin: 'gap-0.5',
};

export interface SidebarListProps extends Omit<
  HTMLAttributes<HTMLDivElement>,
  'children'
> {
  readonly children: ReactNode;
  readonly ref?: Ref<HTMLDivElement>;
  readonly rowGap?: SidebarListRowGap;
  readonly quiet?: boolean;
  readonly leadingHairline?: boolean;
}

export function SidebarList({
  children,
  className,
  rowGap = 'none',
  quiet = false,
  leadingHairline = false,
  role = 'list',
  ...attributes
}: SidebarListProps): JSX.Element {
  return (
    <div
      {...attributes}
      role={role}
      className={`flex min-w-0 flex-col${rowGap === 'none' ? '' : ` ${SIDEBAR_ROW_GAP_CLASS_NAMES[rowGap]}`}${quiet ? ' opacity-80' : ''}${leadingHairline ? ' pt-px' : ''}${className ? ` ${className}` : ''}`}
    >
      {children}
    </div>
  );
}
