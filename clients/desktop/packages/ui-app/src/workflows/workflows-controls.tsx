'use client';

import { useRef, useState, type JSX, type ReactNode } from 'react';
import {
  ActionMenuItems,
  ActionMenuRowStyle,
  Menu,
  type ActionMenuItem,
  PageSearchField,
  TableActionButton,
} from '@canopy/ui-shared/components';
import { MoreHorizontalIcon } from '@canopy/ui-shared/icons/AppIcons';

export interface WorkflowsSearchFieldProps {
  readonly value: string;
  readonly onChange: (value: string) => void;
  readonly placeholder: string;
  readonly testId: string;
  readonly count?: ReactNode;
}

export function WorkflowsSearchField({
  value,
  onChange,
  placeholder,
  testId,
  count,
}: WorkflowsSearchFieldProps): JSX.Element {
  return (
    <PageSearchField
      value={value}
      onValueChange={onChange}
      placeholder={placeholder}
      aria-label={placeholder}
      data-testid={testId}
      clearTestId={`${testId}-clear`}
      fieldTestId={`${testId}-field`}
      count={count}
    />
  );
}

export interface WorkflowsRowMenuItem {
  readonly id: string;
  readonly label: string;
  readonly icon: ReactNode;
  readonly group?: string;
  readonly destructive?: boolean;
  readonly removal?: boolean;
  readonly disabled?: boolean;
  readonly disabledReason?: string;
  readonly onSelect: () => void;
}

export interface WorkflowsRowMenuProps {
  readonly label: string;
  readonly items: readonly WorkflowsRowMenuItem[];
  readonly testId: string;
}

export function workflowsRowMenuActionItems(
  items: readonly WorkflowsRowMenuItem[],
  testId: string,
): ActionMenuItem[] {
  const isRemoval = (item: WorkflowsRowMenuItem): boolean =>
    item.destructive === true || item.removal === true;
  const ordered = [
    ...items.filter((item) => !isRemoval(item)),
    ...items.filter(isRemoval),
  ];
  const groupOf = (item: WorkflowsRowMenuItem): string | null =>
    isRemoval(item) ? null : (item.group ?? '');
  return ordered.map((item, index) => {
    const previous = ordered[index - 1];
    return {
      key: item.id,
      label: item.label,
      icon: item.icon,
      tone: item.destructive === true ? 'destructive' : 'default',
      separatorBefore:
        previous !== undefined && groupOf(previous) !== groupOf(item),
      testId: `${testId}-item-${item.id}`,
      ...(item.disabled === true
        ? { disabled: true, tooltip: item.disabledReason }
        : {}),
      onSelect: item.onSelect,
    };
  });
}

export function WorkflowsRowMenu({
  label,
  items,
  testId,
}: WorkflowsRowMenuProps): JSX.Element | null {
  const [open, setOpen] = useState(false);
  const anchorRef = useRef<HTMLSpanElement | null>(null);
  if (items.length === 0) return null;
  return (
    <>
      <span ref={anchorRef} className="inline-flex">
        <TableActionButton
          label={label}
          testId={testId}
          onClick={(): void => setOpen((current) => !current)}
        >
          <MoreHorizontalIcon size="sm" aria-hidden="true" />
        </TableActionButton>
      </span>
      <Menu
        open={open}
        onOpenChange={setOpen}
        anchorRef={anchorRef}
        placement="bottom-right"
        data-testid={`${testId}-menu`}
      >
        <ActionMenuRowStyle>
          <ActionMenuItems
            items={workflowsRowMenuActionItems(items, testId)}
            onSelect={(item): void => {
              setOpen(false);
              anchorRef.current
                ?.querySelector<HTMLElement>('button')
                ?.focus({ preventScroll: true });
              item.onSelect?.();
            }}
          />
        </ActionMenuRowStyle>
      </Menu>
    </>
  );
}
