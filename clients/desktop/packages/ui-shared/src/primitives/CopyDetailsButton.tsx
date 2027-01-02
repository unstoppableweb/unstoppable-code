import { useCallback, type JSX, type MouseEvent } from 'react';
import { Button, type ButtonSize } from './Button';
import { NoticeButton } from './Notice';
import { CopyStatusRegion, useAnnouncedCopy } from './copy-feedback';

export interface CopyDetailsButtonProps {
  readonly details: string;
  readonly label?: string;
  readonly 'data-testid'?: string;
  readonly write?: (text: string) => Promise<boolean>;
  readonly size?: ButtonSize;
}

export function CopyDetailsButton({
  details,
  label = 'Copy details',
  'data-testid': dataTestId,
  write,
  size,
}: CopyDetailsButtonProps): JSX.Element {
  const { copied, failed, announcement, copy } = useAnnouncedCopy({
    failureAnnouncement: "Couldn't copy to the clipboard",
    ...(write !== undefined ? { write } : {}),
  });
  const onClick = useCallback(
    (event: MouseEvent<HTMLButtonElement>): void => {
      void copy(details, event.currentTarget.ownerDocument);
    },
    [copy, details],
  );
  const content = copied ? 'Copied' : label;
  return (
    <span className="relative">
      {size === undefined ? (
        <NoticeButton onClick={onClick} data-testid={dataTestId}>
          {content}
        </NoticeButton>
      ) : (
        <Button size={size} onClick={onClick} data-testid={dataTestId}>
          {content}
        </Button>
      )}
      {(copied || failed) && <CopyStatusRegion announcement={announcement} />}
    </span>
  );
}
