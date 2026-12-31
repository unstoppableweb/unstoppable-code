import { useCallback, type JSX, type MouseEvent } from 'react';
import type { IconSize } from '../icons/AppIcons';
import { CheckIcon } from '../icons/CheckIcon';
import { CopyIcon } from '../icons/CopyIcon';
import { Button, type ButtonSize, type ButtonVariant } from './Button';
import { Tooltip } from './Tooltip';
import { CopyStatusRegion, useAnnouncedCopy } from './copy-feedback';
import { ReservedLabel } from './busy-layers';

export { copyTextToClipboard } from './copy-to-clipboard';

const GLYPH_SIZE: Record<ButtonSize, IconSize> = {
  xs: 'sm',
  sm: 'sm',
  md: 'sm',
  lg: 'xl',
  compact: 'sm',
  field: 'sm',
};

export interface CopyButtonProps {
  value: string;
  ariaLabel?: string;
  ariaLabelledBy?: string;
  title?: string;
  variant?: ButtonVariant;
  size?: ButtonSize;
  glyphSize?: IconSize;
  label?: string;
  copiedLabel?: string;
  className?: string;
  dataTestId?: string;
  onCopy?: () => void;
  copiedDurationMs?: number;
  write?: (text: string) => Promise<boolean>;
}

export function CopiedLabelSwap({
  label,
  copiedLabel,
  copied,
}: {
  readonly label: string;
  readonly copiedLabel: string;
  readonly copied: boolean;
}): JSX.Element {
  return (
    <span className="inline-grid">
      <span
        aria-hidden={copied ? true : undefined}
        className={`col-start-1 row-start-1 text-start ${copied ? 'invisible' : ''}`}
      >
        {copied ? <ReservedLabel label={label} /> : label}
      </span>
      <span
        aria-hidden={copied ? undefined : true}
        className={`col-start-1 row-start-1 text-start ${copied ? '' : 'invisible'}`}
      >
        {copied ? copiedLabel : <ReservedLabel label={copiedLabel} />}
      </span>
    </span>
  );
}

export function CopyButton(props: CopyButtonProps): JSX.Element {
  return <CopyButtonControl key={props.value} {...props} />;
}

function CopyButtonControl({
  value,
  ariaLabel,
  ariaLabelledBy,
  title,
  variant = 'ghost',
  size = 'sm',
  glyphSize: glyphSizeOverride,
  label,
  copiedLabel = 'Copied',
  className,
  dataTestId,
  onCopy,
  copiedDurationMs,
  write,
}: CopyButtonProps): JSX.Element {
  const { copied, failed, announcement, copy } = useAnnouncedCopy({
    failureAnnouncement: "Couldn't copy to the clipboard",
    copiedDurationMs,
    onCopy,
    ...(write !== undefined ? { write } : {}),
  });

  const handleClick = useCallback(
    (event: MouseEvent<HTMLButtonElement>): void => {
      event.stopPropagation();
      event.preventDefault();
      void copy(value, event.currentTarget.ownerDocument);
    },
    [copy, value],
  );

  const glyphSize = glyphSizeOverride ?? GLYPH_SIZE[size];
  const glyph = copied ? (
    <CheckIcon size={glyphSize} aria-hidden="true" />
  ) : (
    <CopyIcon size={glyphSize} />
  );
  const iconOnly = label === undefined;
  const iconName = copied ? copiedLabel : (ariaLabel ?? 'Copy');
  const labeledName =
    ariaLabel === undefined ? undefined : copied ? copiedLabel : ariaLabel;
  const tooltip =
    !iconOnly && title === undefined
      ? null
      : copied
        ? copiedLabel
        : (title ?? 'Copy');

  return (
    <Tooltip label={tooltip} disabled={tooltip === null}>
      {iconOnly ? (
        <Button
          iconOnly
          variant={variant}
          size={size}
          className={className}
          data-testid={dataTestId}
          onClick={handleClick}
          aria-label={iconName}
          aria-labelledby={copied ? undefined : ariaLabelledBy}
        >
          {glyph}
        </Button>
      ) : (
        <Button
          variant={variant}
          size={size}
          className={className}
          data-testid={dataTestId}
          onClick={handleClick}
          aria-label={labeledName}
          aria-labelledby={copied ? undefined : ariaLabelledBy}
        >
          {glyph}
          <CopiedLabelSwap
            label={label}
            copiedLabel={copiedLabel}
            copied={copied}
          />
        </Button>
      )}
      {(copied || failed) && <CopyStatusRegion announcement={announcement} />}
    </Tooltip>
  );
}
