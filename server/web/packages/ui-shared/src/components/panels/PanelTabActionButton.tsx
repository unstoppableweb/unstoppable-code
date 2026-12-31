import type { JSX, MouseEventHandler, ReactNode } from 'react';
import { Button } from '../../primitives/Button';
import { Dot } from '../../primitives/Badge';
import { Tooltip } from '../../primitives/Tooltip';

export interface PanelTabAction {
  readonly label: string;
  readonly icon: ReactNode;
  readonly attention?: string;
  readonly onSelect: () => void;
  readonly testId: string;
}

export function PanelTabActionButton({
  action,
  concealed,
  pinned,
  onContextMenu,
}: {
  readonly action: PanelTabAction;
  readonly concealed: boolean;
  readonly pinned: boolean;
  readonly onContextMenu: MouseEventHandler<HTMLElement> | undefined;
}): JSX.Element {
  return (
    <span
      className="canopy-panel-tab-action"
      data-concealed={concealed ? '' : undefined}
      data-pinned={pinned ? '' : undefined}
      onContextMenu={onContextMenu}
    >
      <Tooltip label={action.label}>
        <Button
          variant="ghost"
          size="2xs"
          iconOnly
          touchArea="contained"
          aria-label={action.label}
          aria-description={action.attention}
          data-testid={action.testId}
          onClick={action.onSelect}
        >
          {action.icon}
        </Button>
      </Tooltip>
      {action.attention === undefined ? null : (
        <span className="canopy-panel-tab-action-dot">
          <Dot tone="attention" data-testid={`${action.testId}-attention`} />
        </span>
      )}
    </span>
  );
}
