'use client';

import { ControlButton } from '../../primitives/Button';
import { useId, useRef, useState, type JSX, type MouseEvent } from 'react';
import type { LedgerStatus } from '@canopy/protocol/canopy-core';
import {
  LEDGER_CLOSING_STATUS_OPTIONS,
  LEDGER_OPEN_STATUS_OPTIONS,
  LEDGER_STATUS_LABELS,
} from '../../lib/ledger-display';
import { ledgerStatusBadgeTone } from '../../primitives/control-button-shared';
import { Picker } from '../../primitives/Picker';
import {
  PickerOption,
  PickerOptionCheck,
  PickerOptionContent,
  PickerOptionLabel,
  PickerSection,
  PickerSectionLabel,
  PickerTrigger,
  PickerTriggerChevron,
  type PickerTriggerVariant,
} from '../../primitives/PickerParts';
import { ChevronDownIcon } from '../../icons/AppIcons';
import { LedgerStatusLabel } from './LedgerStatusLabel';
import { LedgerStatusGlyph } from './LedgerStatusPill';

export interface LedgerStatusControlProps {
  status: LedgerStatus;
  saving?: boolean;
  onChange: (status: LedgerStatus) => void;
  variant?: PickerTriggerVariant | 'inline';
  id?: string;
  labelId?: string;
  'data-testid'?: string;
}

export function LedgerStatusControl({
  status,
  saving = false,
  onChange,
  variant = 'capsule',
  id,
  labelId,
  'data-testid': testId = 'ledger-status-control',
}: LedgerStatusControlProps): JSX.Element {
  const [open, setOpen] = useState(false);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const valueId = useId();
  const field = variant === 'field';
  const ariaLabel = `Change status, now ${LEDGER_STATUS_LABELS[status]}`;
  const ariaLabelProps =
    variant === 'field' && labelId !== undefined
      ? { 'aria-labelledby': `${labelId} ${valueId}` }
      : { 'aria-label': ariaLabel };
  const onTriggerClick = (event: MouseEvent<HTMLButtonElement>): void => {
    event.stopPropagation();
    if (saving) return;
    setOpen((previous) => !previous);
  };
  const option = (value: LedgerStatus): JSX.Element => {
    const selected = value === status;
    return (
      <PickerOption
        key={value}
        role="menuitemradio"
        aria-checked={selected}
        selected={selected}
        data-testid={`ledger-status-option-${value.toLowerCase()}`}
        onClick={() => {
          if (!selected) onChange(value);
        }}
      >
        <PickerOptionContent>
          <PickerOptionLabel>{LEDGER_STATUS_LABELS[value]}</PickerOptionLabel>
        </PickerOptionContent>
        <PickerOptionCheck selected={selected} />
      </PickerOption>
    );
  };
  return (
    <div
      className={
        field
          ? 'relative min-w-0'
          : variant === 'inline'
            ? 'relative flex shrink-0'
            : 'relative shrink-0'
      }
    >
      {variant === 'inline' ? (
        <ControlButton
          ref={triggerRef}
          type="button"
          id={id}
          aria-disabled={saving || undefined}
          aria-haspopup="menu"
          aria-expanded={open}
          aria-label={ariaLabel}
          data-testid={testId}
          data-status={status}
          onClick={onTriggerClick}
          presentation="ledger-status-trigger"
          appearance={{ tone: ledgerStatusBadgeTone(status) }}
        >
          <LedgerStatusGlyph status={status} />
          {LEDGER_STATUS_LABELS[status]}
          <ChevronDownIcon size="sm" aria-hidden="true" className="shrink-0" />
        </ControlButton>
      ) : (
        <PickerTrigger
          ref={triggerRef}
          id={id}
          variant={variant}
          unavailable={saving}
          coarsePointerTarget
          aria-haspopup="menu"
          aria-expanded={open}
          {...ariaLabelProps}
          data-testid={testId}
          data-status={status}
          className={field ? 'w-full justify-between' : '-mx-2.5'}
          onClick={onTriggerClick}
        >
          {field ? (
            <span id={valueId} className="truncate">
              {LEDGER_STATUS_LABELS[status]}
            </span>
          ) : (
            <LedgerStatusLabel status={status} />
          )}
          <PickerTriggerChevron open={open} variant={variant} />
        </PickerTrigger>
      )}
      <Picker
        open={open}
        openOnArrowKeys={!saving}
        onOpenChange={setOpen}
        anchorRef={triggerRef}
        placement="bottom-left"
        interaction="menu"
        data-testid="ledger-status-menu"
      >
        {LEDGER_OPEN_STATUS_OPTIONS.map(option)}
        <PickerSection>
          <PickerSectionLabel>Closes the entry</PickerSectionLabel>
          {LEDGER_CLOSING_STATUS_OPTIONS.map(option)}
        </PickerSection>
      </Picker>
    </div>
  );
}
