import { useCallback, type JSX, type MouseEvent } from 'react';
import { Button, type ButtonSize } from './Button';
import { NoticeButton } from './Notice';
import { CopyStatusRegion, useAnnouncedCopy } from './copy-feedback';

export interface CopyDetailsButtonProps {
  /**
   * The raw failure text (a server reason, an exception message). Copied to
   * the clipboard and never rendered.
   */
  readonly details: string;
  /** The action's resting label. */
  readonly label?: string;
  readonly 'data-testid'?: string;
  /** Host clipboard writer; defaults to the browser clipboard. */
  readonly write?: (text: string) => Promise<boolean>;
  /**
   * Render the plain `Button` at this size, as a toast does (`sm`). Omitted,
   * it is a `NoticeButton` and takes the size of the notice or region it
   * sits in (a banner, a settings row).
   */
  readonly size?: ButtonSize;
}

/**
 * `Copy details`: the notice action that hands a raw failure reason to the
 * clipboard for support without showing it. Settings never render server
 * error text (docs/ux-writing.md); the notice says our sentence and this
 * button carries the details.
 */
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
      // Write through the window the button is in; see CopyButton.
      void copy(details, event.currentTarget.ownerDocument);
    },
    [copy, details],
  );
  // Copy details intentionally shrinks to fit Copied (#13811, reverting
  // #13439). Other copy controls reserve their width per docs/design/motion.md.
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
