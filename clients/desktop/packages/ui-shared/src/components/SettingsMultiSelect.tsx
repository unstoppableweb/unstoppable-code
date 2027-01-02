'use client';

import { useId, useRef, useState, type JSX } from 'react';
import { ChevronDownIcon } from '../icons/AppIcons';
import { REPLAY_MASK_CLASS } from '../lib/replay-privacy';
import { Button } from '../primitives/Button';
import { FieldPickerChevron, FieldPickerTrigger } from '../primitives/Field';
import { Picker } from '../primitives/Picker';
import {
  PickerOption,
  PickerOptionCheck,
  PickerOptionContent,
  PickerOptionLabel,
} from '../primitives/PickerParts';

const SETTINGS_MULTI_SELECT_MENU_HEIGHT = 208;

export interface SettingsMultiSelectOption<Value extends string = string> {
  readonly value: Value;
  readonly label: string;
  readonly testId?: string;
}

export interface SettingsMultiSelectProps<Value extends string = string> {
  readonly options: readonly SettingsMultiSelectOption<Value>[];
  readonly values: readonly Value[];
  readonly onValuesChange: (values: readonly Value[]) => void;
  readonly 'aria-label': string;
  readonly summary?: (on: number, total: number) => string;
  readonly disabled?: boolean;
  readonly appearance?: 'field' | 'quiet' | 'form';
  readonly fill?: boolean;
  readonly id?: string;
  readonly maskLabels?: boolean;
  readonly summarizeByLabel?: boolean;
  readonly 'data-testid'?: string;
}

export function settingsMultiSelectSummary(on: number, total: number): string {
  if (on === 0) return 'None on';
  if (on === total) return `All ${total} on`;
  return `${on} of ${total} on`;
}

export function SettingsMultiSelect<Value extends string>({
  options,
  values,
  onValuesChange,
  'aria-label': ariaLabel,
  summary = settingsMultiSelectSummary,
  disabled = false,
  appearance = 'field',
  fill = false,
  id,
  maskLabels = false,
  summarizeByLabel = false,
  'data-testid': dataTestId,
}: SettingsMultiSelectProps<Value>): JSX.Element {
  const quiet = appearance === 'quiet';
  const form = appearance === 'form';
  const [open, setOpen] = useState(false);
  if (disabled && open) setOpen(false);
  const anchorRef = useRef<HTMLButtonElement>(null);
  const listId = useId();
  const on = new Set(values);
  const onOptions = options.filter((option) => on.has(option.value));
  const onCount = onOptions.length;
  const onNames =
    summarizeByLabel && onCount > 0
      ? onOptions.map((option) => option.label).join(', ')
      : null;
  const menuOpen = open && !disabled;

  const toggle = (value: Value): void => {
    const next = options
      .map((option) => option.value)
      .filter((candidate) =>
        candidate === value ? !on.has(candidate) : on.has(candidate),
      );
    onValuesChange(next);
  };

  const trigger = {
    ref: anchorRef,
    id,
    'aria-label': ariaLabel,
    'aria-haspopup': 'listbox',
    'aria-expanded': menuOpen,
    'aria-controls': menuOpen ? listId : undefined,
    disabled,
    'data-testid': dataTestId,
    onClick: () => setOpen((current) => !current),
  } as const;
  const label = (
    <span className="min-w-0 flex-1 truncate text-left">
      {onNames === null ? (
        summary(onCount, options.length)
      ) : maskLabels ? (
        <span className={REPLAY_MASK_CLASS}>{onNames}</span>
      ) : (
        onNames
      )}
    </span>
  );
  return (
    <>
      {form ? (
        <span className="relative flex w-full">
          <FieldPickerTrigger {...trigger} role="combobox">
            {label}
          </FieldPickerTrigger>
          <FieldPickerChevron />
        </span>
      ) : (
        <Button
          {...trigger}
          size={quiet ? 'compact' : 'field'}
          variant={quiet ? 'ghost' : 'secondary'}
          className={fill ? 'w-full justify-between' : 'max-w-64'}
        >
          {label}
          <ChevronDownIcon
            size={14}
            aria-hidden="true"
            className="fg-tertiary"
          />
        </Button>
      )}
      <Picker
        open={menuOpen}
        onOpenChange={setOpen}
        anchorRef={anchorRef}
        placement={form ? 'bottom-left' : 'bottom-right'}
        {...(form
          ? { maximumWidth: 'var(--canopy-picker-trigger-width)' }
          : {})}
        interaction="listbox"
        closeOnSelect={false}
        heightLimit={SETTINGS_MULTI_SELECT_MENU_HEIGHT}
        role="listbox"
        aria-multiselectable="true"
        id={listId}
        aria-label={ariaLabel}
      >
        {options.map((option) => {
          const selected = on.has(option.value);
          return (
            <PickerOption
              key={option.value}
              role="option"
              aria-selected={selected}
              selected={selected}
              data-value={option.value}
              data-testid={option.testId}
              onClick={() => toggle(option.value)}
            >
              <PickerOptionContent>
                <PickerOptionLabel>
                  {maskLabels ? (
                    <span className={REPLAY_MASK_CLASS}>{option.label}</span>
                  ) : (
                    option.label
                  )}
                </PickerOptionLabel>
              </PickerOptionContent>
              <PickerOptionCheck selected={selected} />
            </PickerOption>
          );
        })}
      </Picker>
    </>
  );
}
