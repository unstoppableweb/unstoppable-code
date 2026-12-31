import type { JSX, ReactNode } from 'react';
import { POSTHOG_REPLAY_BLOCK_CLASS } from '@canopy/desktop-instrumentation/posthog-replay-privacy';
import { Popover } from '@canopy/ui-shared/components';

export interface ReviewPopoverShellProps {
  anchorRect: DOMRect;
  label: string;
  onClose: () => void;
  dataTestId?: string;
  children: ReactNode;
}

export function ReviewPopoverShell({
  anchorRect,
  label,
  onClose,
  dataTestId,
  children,
}: ReviewPopoverShellProps): JSX.Element {
  return (
    <Popover
      open
      onOpenChange={(next): void => {
        if (!next) onClose();
      }}
      anchorRect={anchorRect}
      ownerDocument={document}
      width="lg"
      gap={6}
      inset="flush"
      containEvents
      outsidePressSwallowsClick={false}
      aria-label={label}
      data-testid={dataTestId}
    >
      <div className={POSTHOG_REPLAY_BLOCK_CLASS}>{children}</div>
    </Popover>
  );
}
