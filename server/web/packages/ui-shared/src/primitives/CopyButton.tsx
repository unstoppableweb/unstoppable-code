import { useCallback, type JSX, type MouseEvent } from 'react';
import type { IconSize } from '../icons/AppIcons';
import { CheckIcon } from '../icons/CheckIcon';
import { CopyIcon } from '../icons/CopyIcon';
import { Button, type ButtonSize, type ButtonVariant } from './Button';
import { Tooltip } from './Tooltip';
import { CopyStatusRegion, useAnnouncedCopy } from './copy-feedback';
import { ReservedLabel } from './busy-layers';

export { copyTextToClipboard } from './copy-to-clipboard';

/** Glyph size per button size, matching the icon-only buttons elsewhere. */
const GLYPH_SIZE: Record<ButtonSize, IconSize> = {
  xs: 'sm',
  sm: 'sm',
  md: 'sm',
  lg: 'xl',
  compact: 'sm',
  field: 'sm',
};

export interface CopyButtonProps {
  /** Text to write to the clipboard. */
  value: string;
  /**
   * Accessible name when not in the copied state. An icon-only button
   * defaults to `Copy`; a labeled button is named by its label.
   */
  ariaLabel?: string;
  /** Referenced accessible name when not in the copied state. */
  ariaLabelledBy?: string;
  /**
   * Tooltip when not in the copied state. An icon-only button defaults to
   * `Copy`; a labeled button has none, so it never repeats its own text.
   */
  title?: string;
  /** Button treatment. Defaults to the quiet ghost button. */
  variant?: ButtonVariant;
  /** Button size; the glyph follows it. Defaults to the small button. */
  size?: ButtonSize;
  /**
   * The glyph's step on the icon scale, when it should be smaller than the
   * size's own (an inline copy beside a short value, such as a reference ID).
   */
  glyphSize?: IconSize;
  /** Optional label. With one, this is a labeled button; without, icon-only. */
  label?: string;
  /** Label and accessible name while the copied confirmation shows. */
  copiedLabel?: string;
  /** Placement in the host. The button's look is not the caller's. */
  className?: string;
  /** Test ID hook for automation. */
  dataTestId?: string;
  /** Fires after a successful copy. */
  onCopy?: () => void;
  /** Number of milliseconds the copied confirmation remains visible. */
  copiedDurationMs?: number;
  /** Host clipboard writer; defaults to the browser clipboard. */
  write?: (text: string) => Promise<boolean>;
}

/**
 * A copy control's label and its copied confirmation in one fixed-width
 * slot, for a button whose copied state is set from outside it (the share
 * panel's Copy link, which also copies when access widens).
 *
 * Both labels share one grid cell, so the button is as wide as the wider
 * label in both states and never resizes when it confirms. The label not
 * showing is drawn from an attribute, so the DOM text and accessible name
 * are only the showing one; start alignment keeps the shorter label beside
 * the glyph.
 */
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

/**
 * Copy-to-clipboard as the shared {@link Button}. The caller picks a variant
 * and size like any other action; the copy behavior and the timed copied
 * confirmation come from {@link useCopyToClipboard}.
 */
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
      // Write through the window the button is in: a button in a pulled-out
      // window or the desktop overlay layer is in a document other than the
      // global one, and only the focused document can write the clipboard.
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
  // A labeled button is named by its own text unless the caller names it.
  const labeledName =
    ariaLabel === undefined ? undefined : copied ? copiedLabel : ariaLabel;
  // A labeled button already shows its text, so it has no tooltip of its own.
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
