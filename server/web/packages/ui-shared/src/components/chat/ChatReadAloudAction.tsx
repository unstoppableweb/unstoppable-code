import { useCallback, type JSX, type MouseEvent } from 'react';
import { SpeakerIcon, StopIcon } from '../../icons/AppIcons';
import { Button } from '../../primitives/Button';
import { LoadingSpinner } from '../../primitives/LoadingSpinner';
import { ProgressRing } from '../../primitives/Progress';
import { StatusLabel } from '../../primitives/StatusLabel';
import { Tooltip } from '../../primitives/Tooltip';
import { CLEAN_ICON_BUTTON_VARIANT } from '../chat-look';

export type ReadAloudActionState =
  | { readonly phase: 'idle' }
  | { readonly phase: 'preparing'; readonly percent: number | null }
  | { readonly phase: 'loading' }
  | { readonly phase: 'playing' }
  | { readonly phase: 'failed'; readonly message: string };

interface ChatReadAloudActionProps {
  readonly state: ReadAloudActionState;
  readonly onToggle: () => void;
  readonly dataTestId?: string;
}

const READ_LABEL = 'Read aloud';
const STOP_LABEL = 'Stop reading aloud';

function statusText(state: ReadAloudActionState): string | null {
  switch (state.phase) {
    case 'preparing':
      return state.percent === null
        ? 'Getting voice ready…'
        : `Getting voice ready, ${state.percent}%`;
    case 'loading':
      return 'Getting voice ready…';
    default:
      return null;
  }
}

export function ChatReadAloudAction({
  state,
  onToggle,
  dataTestId,
}: ChatReadAloudActionProps): JSX.Element {
  const busy = state.phase !== 'idle' && state.phase !== 'failed';
  const label = busy ? STOP_LABEL : READ_LABEL;
  const handleClick = useCallback(
    (event: MouseEvent<HTMLButtonElement>): void => {
      event.stopPropagation();
      onToggle();
    },
    [onToggle],
  );
  const status = statusText(state);
  return (
    <span className="relative inline-flex shrink-0 items-center gap-1">
      <Tooltip label={label}>
        <Button
          variant={CLEAN_ICON_BUTTON_VARIANT}
          size="sm"
          iconOnly
          onClick={handleClick}
          aria-label={label}
          data-testid={dataTestId}
          data-phase={state.phase}
        >
          {state.phase === 'preparing' && state.percent !== null ? (
            <ProgressRing value={state.percent} tone="neutral" />
          ) : state.phase === 'preparing' || state.phase === 'loading' ? (
            <LoadingSpinner sizePx={14} decorative />
          ) : state.phase === 'playing' ? (
            <StopIcon size="sm" aria-hidden="true" />
          ) : (
            <SpeakerIcon size="sm" aria-hidden="true" />
          )}
        </Button>
      </Tooltip>
      <span
        role="status"
        aria-live="polite"
        className="whitespace-nowrap text-xs fg-tertiary"
        {...(dataTestId === undefined
          ? {}
          : { 'data-testid': `${dataTestId}-status` })}
      >
        {status ??
          (state.phase === 'failed' ? (
            <StatusLabel tone="attention" size="xs">
              {state.message}
            </StatusLabel>
          ) : null)}
      </span>
    </span>
  );
}
