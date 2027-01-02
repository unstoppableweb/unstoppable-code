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

export type InstalledItemStatusGlyph = InstalledItemStatus | 'unavailable';

const STATUS_INK: Record<InstalledItemStatusGlyph, string> = {
  active: 'fg-success',
  available: 'fg-tertiary',
  disabled: 'fg-tertiary',
  unavailable: 'fg-tertiary',
};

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
  readonly itemName: string;
  readonly status: InstalledItemStatus;
  readonly onChange?: InstalledItemStatusChoice;
  readonly busy?: boolean;
  readonly disabledReason?: string;
  readonly testId?: string;
  readonly targetKind?: InstalledItemTarget['kind'];
  readonly prefix?: string;
}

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
          (option) =>
            option !== 'available' ||
            targetKind !== 'plugin' ||
            status === 'available',
        ).map((option) => ({
          value: option,
          ...INSTALLED_ITEM_STATUS_COPY[option],
        }))}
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
