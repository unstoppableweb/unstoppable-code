import { useCallback, type JSX, type MouseEvent } from 'react';
import { CheckIcon } from '../icons/CheckIcon';
import { CopyIcon } from '../icons/CopyIcon';
import { Button } from '../primitives/Button';
import {
  CopyStatusRegion,
  useAnnouncedCopy,
} from '../primitives/copy-feedback';
import { Tooltip } from '../primitives/Tooltip';

const USER_BUBBLE_COPY_LABEL = 'Copy';

export interface BubbleCopyBadgeProps {
  copyText: string | (() => string);
  label?: string;
  failureAnnouncement?: string;
  dataTestId?: string;
}

export function BubbleCopyBadge(props: BubbleCopyBadgeProps): JSX.Element {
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
      {(copied || failed) && <CopyStatusRegion announcement={announcement} />}
    </span>
  );
}
