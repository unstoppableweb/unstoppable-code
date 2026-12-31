'use client';

import type { JSX, ReactNode } from 'react';
import {
  DetailMoreMenu,
  orderDetailMoreItems,
  type DetailMoreMenuItem,
} from '@canopy/ui-shared/components';
import type {
  WorkflowEditActionState,
  WorkflowEditMenuActionId,
} from './workflow-edit-model';

export interface WorkflowEditMenuItem {
  readonly id: WorkflowEditMenuActionId;
  readonly label: string;
  readonly icon: ReactNode;
  readonly testId: string;
  readonly state: WorkflowEditActionState;
  readonly onSelect: () => void;
}

export interface WorkflowEditMoreMenuProps {
  readonly name: string;
  readonly items: readonly WorkflowEditMenuItem[];
  readonly contributedItems: readonly DetailMoreMenuItem[];
  readonly size?: 'compact';
}

export function WorkflowEditMoreMenu({
  name,
  items,
  contributedItems,
  size,
}: WorkflowEditMoreMenuProps): JSX.Element | null {
  return (
    <DetailMoreMenu
      name={name}
      triggerTestId="workflow-edit-more"
      menuTestId="workflow-edit-menu"
      size={size}
      items={orderDetailMoreItems(
        items.map((item) => ({
          id: item.id,
          label: item.label,
          icon: item.icon,
          testId: item.testId,
          onSelect: item.onSelect,
          disabled: item.state.disabled,
          reason: item.state.reason,
          destructive: item.id === 'delete',
        })),
        contributedItems,
      )}
    />
  );
}
