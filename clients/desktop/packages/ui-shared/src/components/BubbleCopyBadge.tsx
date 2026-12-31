import { useCallback, type JSX, type MouseEvent } from 'react';
import { CheckIcon } from '../icons/CheckIcon';
import { CopyIcon } from '../icons/CopyIcon';
import { Button } from '../primitives/Button';
import {
  CopyStatusRegion,
  useAnnouncedCopy,
} from '../primitives/copy-feedback';
import { Tooltip } from '../primitives/Tooltip';

/**
 * The user bubble's copy badge name (CAN-5354). One word, like every copy
 * icon's tooltip: the badge sits on the message it copies.
 */
const USER_BUBBLE_COPY_LABEL = 'Copy';

export interface BubbleCopyBadgeProps {
  /**
   * Plain text written to the clipboard, or a function that reads it when the
   * badge is clicked (a code block reads its rendered text then). Pass a
   * stable function: the badge does not reset its copied state for one.
   */
  copyText: string | (() => string);
  /** Accessible name and tooltip before the copy lands. */
  label?: string;
  /** Announced when the clipboard write fails. Silent without one. */
  failureAnnouncement?: string;
  /** Test ID hook for automation. */
  dataTestId?: string;
}

/**
 * The corner copy action of a message bubble and of a Markdown code block.
 * It shares the copy behavior with `CopyButton` and is drawn as the 28px
 * secondary icon Button, the same recipe as the revert badge beside it. Its
 * name and tooltip are `Copy`, and a polite status announces `Copied`
 * (CAN-5354). The cluster reveals on focus-within, so tabbing to the badge
 * shows it.
 */
export function BubbleCopyBadge(props: BubbleCopyBadgeProps): JSX.Element {
  // New text resets a string badge's copied state; a reader keeps it.
  const key = typeof props.copyText === 'string' ? props.copyText : undefined;
  return <BubbleCopyBadgeControl key={key} {...props} />;
}

function BubbleCopyBadgeControl({
  copyText,
  label = USER_BUBBLE_COPY_LABEL,
  failureAnnouncement,
  dataTestId,
}: BubbleCopyBadgeProps): JSX.Element {
  const { copied, failed, announcement, copy } = useAnnouncedCopy(
    failureAnnouncement === undefined ? {} : { failureAnnouncement },
  );
  const handleClick = useCallback(
    (event: MouseEvent<HTMLButtonElement>): void => {
      event.stopPropagation();
      event.preventDefault();
      const text = typeof copyText === 'string' ? copyText : copyText();
      void copy(text, event.currentTarget.ownerDocument);
    },
    [copy, copyText],
  );
  const name = copied ? 'Copied' : label;
  return (
    <span className="relative inline-flex">
      <Tooltip label={name}>
        <Button
          variant="secondary"
          size="compact"
          iconOnly
          onClick={handleClick}
          aria-label={name}
          data-testid={dataTestId}
        >
          {copied ? <CheckIcon aria-hidden="true" /> : <CopyIcon />}
        </Button>
      </Tooltip>
      {/* Mounted only around a copy, so a long transcript does not carry a
          status per prompt; it mounts empty and fills a beat later. */}
      {(copied || failed) && <CopyStatusRegion announcement={announcement} />}
    </span>
  );
}
