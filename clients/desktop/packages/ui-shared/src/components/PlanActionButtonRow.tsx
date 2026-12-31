import type { JSX, KeyboardEvent, MouseEvent, ReactNode } from 'react';
import { Button } from '../primitives/Button';

export interface PlanActionButtonRowItem {
  label: string;
  icon: ReactNode;
  onClick: () => void;
  disabled?: boolean;
  dataTestId?: string;
}

export interface PlanActionButtonRowProps {
  items: PlanActionButtonRowItem[];
  trailing?: ReactNode;
}

function PlanActionButton({
  item,
}: {
  item: PlanActionButtonRowItem;
}): JSX.Element {
  return (
    <Button
      variant="secondary"
      size="compact"
      data-testid={item.dataTestId}
      onClick={(event: MouseEvent<HTMLButtonElement>): void => {
        event.stopPropagation();
        item.onClick();
      }}
      onKeyDown={(event: KeyboardEvent<HTMLButtonElement>): void => {
        if (event.key === 'Enter' || event.key === ' ') {
          event.stopPropagation();
        }
      }}
      disabled={item.disabled}
    >
      {item.icon}
      {item.label}
    </Button>
  );
}

export function PlanActionButtonRow({
  items,
  trailing,
}: PlanActionButtonRowProps): JSX.Element {
  return (
    <div className="pt-3 flex flex-wrap gap-2">
      {items.map((item) => (
        <PlanActionButton key={item.label} item={item} />
      ))}
      {trailing}
    </div>
  );
}
