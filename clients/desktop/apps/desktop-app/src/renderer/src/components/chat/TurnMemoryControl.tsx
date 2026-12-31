import type { JSX, Ref } from 'react';
import { ControlButton, Tooltip } from '@canopy/ui-shared/components';

export function TurnMemoryControl({
  count,
  onOpen,
  triggerRef,
  leadingSeparator = true,
}: {
  readonly count: number;
  readonly onOpen: () => void;
  readonly triggerRef?: Ref<HTMLButtonElement>;
  readonly leadingSeparator?: boolean;
}): JSX.Element {
  const words = `Used ${count} ${count === 1 ? 'memory' : 'memories'}`;
  return (
    <Tooltip
      label="Show the memories added to your message"
      className="pointer-coarse:min-h-11"
    >
      <ControlButton
        ref={triggerRef}
        type="button"
        presentation="agent-block-output"
        appearance={{ layout: 'wrapped', touch: 'contained' }}
        aria-label={`${words}, show them`}
        data-testid="turn-memory-control"
        onClick={(event): void => {
          event.stopPropagation();
          onOpen();
        }}
      >
        {leadingSeparator ? (
          <>
            <span aria-hidden="true" data-turn-separator="">
              ·
            </span>{' '}
          </>
        ) : null}
        {words}
      </ControlButton>
    </Tooltip>
  );
}
