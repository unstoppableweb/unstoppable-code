import { useCallback, useId, type JSX, type MouseEvent } from 'react';
import { CheckIcon, CopyIcon } from '../icons/AppIcons';
import { REPLAY_BLOCK_CLASS } from '../lib/replay-privacy';
import { Button, type ButtonSize } from '../primitives/Button';
import { CopyButton } from '../primitives/CopyButton';
import { useCopyToClipboard } from '../primitives/copy-to-clipboard';

export const COPY_LINK_CONFIRMATION_MS = 2000;

export type CopyLinkButtonVariant = 'button' | 'notice';

export interface CopyLinkButtonProps {
  url: string;
  variant?: CopyLinkButtonVariant;
  size?: ButtonSize;
  className?: string;
  dataTestId?: string;
  onCopy?: () => void;
  write?: (text: string) => Promise<boolean>;
  ariaLabel?: string;
}

function NoticeCopyLinkButton({
  url,
  className,
  dataTestId,
  onCopy,
  write,
  ariaLabel,
}: Omit<CopyLinkButtonProps, 'variant'>): JSX.Element {
  const labelId = useId();
  const { copied, copy } = useCopyToClipboard({
    copiedDurationMs: COPY_LINK_CONFIRMATION_MS,
    onCopy,
    ...(write !== undefined ? { write } : {}),
  });

  const handleClick = useCallback(
    (event: MouseEvent<HTMLButtonElement>): void => {
      event.stopPropagation();
      event.preventDefault();
      void copy(url);
    },
    [copy, url],
  );

  const glyph = copied ? (
    <CheckIcon size="sm" aria-hidden="true" />
  ) : (
    <CopyIcon size="sm" aria-hidden="true" />
  );

  return (
    <>
      <Button
        size="sm"
        leadingIcon
        data-testid={dataTestId}
        onClick={handleClick}
        {...(ariaLabel !== undefined && !copied
          ? { 'aria-labelledby': labelId }
          : {})}
        {...(className !== undefined ? { className } : {})}
      >
        {glyph}
        {copied ? 'Copied' : 'Copy link'}
      </Button>
      {ariaLabel !== undefined && (
        <span id={labelId} className={`sr-only ${REPLAY_BLOCK_CLASS}`}>
          {ariaLabel}
        </span>
      )}
    </>
  );
}

export function CopyLinkButton({
  url,
  variant = 'button',
  size = 'sm',
  className,
  dataTestId,
  onCopy,
  write,
  ariaLabel,
}: CopyLinkButtonProps): JSX.Element {
  const labelId = useId();
  if (variant === 'notice') {
    return (
      <NoticeCopyLinkButton
        url={url}
        {...(className !== undefined ? { className } : {})}
        {...(dataTestId !== undefined ? { dataTestId } : {})}
        {...(onCopy !== undefined ? { onCopy } : {})}
        {...(write !== undefined ? { write } : {})}
        {...(ariaLabel !== undefined ? { ariaLabel } : {})}
      />
    );
  }
  return (
    <>
      <CopyButton
        value={url}
        label="Copy link"
        copiedLabel="Copied"
        ariaLabel="Copy link"
        {...(ariaLabel !== undefined ? { ariaLabelledBy: labelId } : {})}
        title="Copy link"
        variant="ghost"
        size={size}
        copiedDurationMs={COPY_LINK_CONFIRMATION_MS}
        {...(className !== undefined ? { className } : {})}
        {...(dataTestId !== undefined ? { dataTestId } : {})}
        {...(onCopy !== undefined ? { onCopy } : {})}
        {...(write !== undefined ? { write } : {})}
      />
      {ariaLabel !== undefined && (
        <span id={labelId} className={`sr-only ${REPLAY_BLOCK_CLASS}`}>
          {ariaLabel}
        </span>
      )}
    </>
  );
}
