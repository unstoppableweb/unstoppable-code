import type { JSX, Ref } from 'react';
import { ControlButton, Tooltip } from '@canopy/ui-shared/components';

/**
 * "Used 3 memories" beside a turn's "Worked for": the organization
 * memories added to the turn's message when it was sent, said the way the
 * turn's outcomes are ("· 1 failed"). The words open the memories dialog,
 * which the turn renders itself so it stays open, with any feedback typed
 * in it, when the live header gives way to the finished one.
 */
export function TurnMemoryControl({
  count,
  onOpen,
  triggerRef,
  leadingSeparator = true,
}: {
  readonly count: number;
  readonly onOpen: () => void;
  /** The turn's one ref to its mounted trigger, for the dialog's focus. */
  readonly triggerRef?: Ref<HTMLButtonElement>;
  /** Start with a "·"; off right after the header's chevron. */
  readonly leadingSeparator?: boolean;
}): JSX.Element {
  const words = `Used ${count} ${count === 1 ? 'memory' : 'memories'}`;
  return (
    // A full touch target: the wrapper is 44px tall on touch (as the
    // header row is) and the button stretches to it, so a tap beside the
    // words opens the dialog rather than folding the turn.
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
          // The header's toggle stretches under the words.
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
