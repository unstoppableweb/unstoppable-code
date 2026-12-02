import { useCallback, type JSX, type MouseEvent } from 'react';
import { SpeakerIcon, StopIcon } from '../../icons/AppIcons';
import { Button } from '../../primitives/Button';
import { LoadingSpinner } from '../../primitives/LoadingSpinner';
import { ProgressRing } from '../../primitives/Progress';
import { StatusLabel } from '../../primitives/StatusLabel';
import { Tooltip } from '../../primitives/Tooltip';
import { CLEAN_ICON_BUTTON_VARIANT } from '../chat-look';

/**
 * Where a reply's read aloud is. `preparing`: the voices are downloading
 * (`percent`, or null before the first progress). `loading`: the speech
 * engine is starting. `playing`: the reply is being read. `failed`: the
 * last try could not play; `message` says why.
 */
export type ReadAloudActionState =
  | { readonly phase: 'idle' }
  | { readonly phase: 'preparing'; readonly percent: number | null }
  | { readonly phase: 'loading' }
  | { readonly phase: 'playing' }
  | { readonly phase: 'failed'; readonly message: string };

interface ChatReadAloudActionProps {
  readonly state: ReadAloudActionState;
  /** Starts reading, or stops a read that is getting ready or playing. */
  readonly onToggle: () => void;
  readonly dataTestId?: string;
}

const READ_LABEL = 'Read aloud';
const STOP_LABEL = 'Stop reading aloud';

/** What the row says beside the button while the voice gets ready. */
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

/**
 * A reply's read aloud action (CAN-8467): one quiet icon button in its
 * action row, beside Copy, the same size and ink. The same button stops
 * it. While the voices download on first use, a ring shows the progress
 * and the row says how far along it is; a failure says why, beside the
 * button, until the next try.
 */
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
