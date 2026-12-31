'use client';

import { useRef, useState, type JSX } from 'react';
import type {
  InstalledItemStatus,
  InstalledItemTarget,
} from '@canopy/protocol/installed-items';
import { InstalledItemStatusGlyphIcon } from '../icons/InstalledItemStatusGlyphIcon';
import { ItemStateMark, useItemStateMarks } from './ItemStateMark';
import {
  INSTALLED_ITEM_STATUS_COPY,
  INSTALLED_ITEM_STATUS_ORDER,
  type InstalledItemMutationOutcome,
} from '../lib/installed-item-status';
import { SettingsSelect } from '../primitives/SettingsSelect';
import { Tooltip } from '../primitives/Tooltip';

/**
 * Active / Available / Disabled picker for one installed item (CAN-4255).
 *
 * Pure display: the host owns the status and the write. Each option pairs its
 * glyph with a label and a one-line description, and the selected option
 * carries a checkmark. A `disabledReason` renders the same trigger shape,
 * disabled and without a menu; it stays focusable, and its reason shows on
 * hover and keyboard focus and is the button's accessible description.
 */

/** A status, or a row whose status cannot be read. */
export type InstalledItemStatusGlyph = InstalledItemStatus | 'unavailable';

/**
 * One glyph per state (CAN-4261, CAN-5309): filled green for Active, filled
 * neutral for Available, an outline for Disabled, and a slashed outline for
 * Unavailable. A dashed circle read as loading. A read-only status keeps its
 * own glyph; the missing chevron and the tooltip say it cannot change.
 */
const STATUS_INK: Record<InstalledItemStatusGlyph, string> = {
  active: 'fg-success',
  available: 'fg-tertiary',
  disabled: 'fg-tertiary',
  unavailable: 'fg-tertiary',
};

/**
 * A state's icon in the picker, its menu and every status surface. New
 * Customize (the `customize-discovery` Labs experiment) draws the shared
 * `ItemStateMark`; with the experiment off the original dots stay.
 */
export function InstalledItemStatusIndicator({
  status,
  size = 14,
}: {
  readonly status: InstalledItemStatusGlyph;
  readonly size?: number;
}): JSX.Element {
  const marks = useItemStateMarks();
  return (
    <span
      aria-hidden
      className="inline-flex shrink-0 items-center justify-center"
      style={{ width: size, height: size }}
    >
      {marks ? (
        <ItemStateMark tone={status} size={size} />
      ) : (
        <InstalledItemStatusGlyphIcon
          status={status}
          className={STATUS_INK[status]}
        />
      )}
    </span>
  );
}

export type InstalledItemStatusChoice = (
  status: InstalledItemStatus,
) => void | Promise<InstalledItemMutationOutcome>;

/** One picker choice at a time, shown only after the controller confirms a fresh read. */
export function useInstalledItemStatusFeedback(
  currentStatus: (key: string) => InstalledItemStatus | undefined,
): {
  readonly message: string | null;
  readonly choose: (
    key: string,
    kind: InstalledItemTarget['kind'] | undefined,
    status: InstalledItemStatus,
    onChange: InstalledItemStatusChoice | undefined,
  ) => void;
} {
  const choice = useRef(0);
  const [saved, setSaved] = useState<{
    key: string;
    kind: InstalledItemTarget['kind'] | undefined;
    requested: InstalledItemStatus;
  } | null>(null);
  const current = saved === null ? undefined : currentStatus(saved.key);
  if (saved !== null && (current === undefined || current === saved.requested))
    setSaved(null);
  return {
    message:
      saved !== null && current !== undefined && current !== saved.requested
        ? `Saved. This ${saved.kind === 'account-mcp' ? 'account' : 'item'} is still ${INSTALLED_ITEM_STATUS_COPY[current].label.toLowerCase()} in this scope.`
        : null,
    choose: (key, kind, requested, onChange) => {
      const id = ++choice.current;
      setSaved(null);
      void onChange?.(requested)?.then((outcome) => {
        if (
          choice.current === id &&
          outcome.ok &&
          outcome.effectiveStatus !== undefined &&
          outcome.effectiveStatus !== requested
        )
          setSaved({ key, kind, requested });
      });
    },
  };
}

export interface InstalledItemStatusPickerProps {
  /** Names the item in the trigger's accessible name. */
  readonly itemName: string;
  readonly status: InstalledItemStatus;
  /** Omit to render the current status read-only. */
  readonly onChange?: InstalledItemStatusChoice;
  /** A write for this item is in flight. */
  readonly busy?: boolean;
  /** Why the status cannot change here; shown on hover and focus. */
  readonly disabledReason?: string;
  readonly testId?: string;
  /** The item's kind: a plugin has no On demand. */
  readonly targetKind?: InstalledItemTarget['kind'];
  /** Names the listing when one row holds several statuses. */
  readonly prefix?: string;
}

/** The standard quiet dropdown, off, with its reason on hover and focus. */
function LockedStatus({
  label,
  ariaLabel,
  reason,
  testId,
}: {
  readonly label: string;
  readonly ariaLabel: string;
  readonly reason?: string;
  readonly testId: string;
}): JSX.Element {
  return (
    <Tooltip label={reason} clamp={false} disabled={!reason}>
      <span className="flex shrink-0">
        <SettingsSelect<string>
          appearance="quiet"
          // The tooltip describes the trigger, so the reason is read on focus.
          aria-label={ariaLabel}
          data-testid={testId}
          readOnly
          value={label}
          options={[{ value: label, label }]}
          onValueChange={(): void => undefined}
        />
      </span>
    </Tooltip>
  );
}

/**
 * A row whose status cannot be read, or has none to set: the same dropdown
 * as the picker, off, with the reason in its tooltip.
 */
export function InstalledItemStatusUnavailable({
  itemName,
  reason,
  label = 'Unavailable',
  testId = 'installed-item-status-unavailable',
}: {
  readonly itemName: string;
  readonly reason?: string;
  readonly label?: string;
  readonly testId?: string;
}): JSX.Element {
  return (
    <LockedStatus
      label={label}
      ariaLabel={`Status for ${itemName}: ${label}`}
      reason={reason}
      testId={testId}
    />
  );
}

/**
 * Always on / On demand / Disabled for one installed item (CAN-4255): the
 * standard quiet dropdown. Pure display: the host owns the status and the
 * write. A status that cannot change keeps the control, off, with its reason.
 */
export function InstalledItemStatusPicker({
  itemName,
  status,
  onChange,
  busy = false,
  disabledReason,
  testId = 'installed-item-status-picker',
  targetKind,
  prefix,
}: InstalledItemStatusPickerProps): JSX.Element {
  const feedback = useInstalledItemStatusFeedback(() => status);
  const copy = INSTALLED_ITEM_STATUS_COPY[status];
  const label = `Status for ${itemName}: ${copy.label}`;
  if (disabledReason !== undefined || onChange === undefined)
    return (
      <LockedStatus
        label={copy.label}
        ariaLabel={label}
        reason={disabledReason}
        testId={testId}
      />
    );
  return (
    <>
      <SettingsSelect<InstalledItemStatus>
        appearance="quiet"
        aria-label={label}
        data-testid={testId}
        prefix={prefix}
        busy={busy}
        value={status}
        options={INSTALLED_ITEM_STATUS_ORDER.filter(
          // A harness loads every enabled plugin, so a plugin has no On
          // demand; one already set that way keeps showing it.
          (option) =>
            option !== 'available' ||
            targetKind !== 'plugin' ||
            status === 'available',
        ).map((option) => ({
          value: option,
          ...INSTALLED_ITEM_STATUS_COPY[option],
        }))}
        // Display is scope-effective; the same choice can still save a
        // different global intent than the project it inherits.
        reportSameValue
        onValueChange={(next): void =>
          feedback.choose('item', targetKind, next, onChange)
        }
      />
      {feedback.message !== null && (
        <span
          role="status"
          className="max-w-40 text-pretty text-xs fg-secondary"
        >
          {feedback.message}
        </span>
      )}
    </>
  );
}

export { InstalledItemStatusIndicator as InstalledItemStatusIcon };
