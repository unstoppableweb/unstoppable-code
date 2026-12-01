'use client';

import { useId, useRef, useState, type JSX } from 'react';
import { ChevronDownIcon } from '../icons/AppIcons';
import { Button } from '../primitives/Button';
import { Picker } from '../primitives/Picker';
import {
  PickerOption,
  PickerOptionCheck,
  PickerOptionContent,
  PickerOptionLabel,
} from '../primitives/PickerParts';

/** Settings menus scroll past this height (about six rows). */
const SETTINGS_MULTI_SELECT_MENU_HEIGHT = 208;

export interface SettingsMultiSelectOption<Value extends string = string> {
  readonly value: Value;
  readonly label: string;
  readonly testId?: string;
}

export interface SettingsMultiSelectProps<Value extends string = string> {
  readonly options: readonly SettingsMultiSelectOption<Value>[];
  /** The options that are on, in any order. */
  readonly values: readonly Value[];
  readonly onValuesChange: (values: readonly Value[]) => void;
  /** Names the trigger and the menu. */
  readonly 'aria-label': string;
  /**
   * The trigger's text for what is on. Defaults to "All 12 on", "3 of 12
   * on" and "None on"; a host whose options are places can say "Everywhere".
   */
  readonly summary?: (on: number, total: number) => string;
  readonly disabled?: boolean;
  /**
   * `field` (the default) is the dropdown's own look, the 28px rounded
   * rectangle of every Settings dropdown. `quiet` is the ghost capsule, only
   * for a dropdown that sits beside another control of its row, such as the
   * row's switch (Daniil, 2026-11-26).
   */
  readonly appearance?: 'field' | 'quiet';
  readonly 'data-testid'?: string;
}

export function settingsMultiSelectSummary(on: number, total: number): string {
  if (on === 0) return 'None on';
  if (on === total) return `All ${total} on`;
  return `${on} of ${total} on`;
}

/**
 * A dropdown that turns several options on or off, for a long built-in set
 * that would otherwise take one row each (the folders search skips, the plan
 * files it recognizes). Its trigger summarizes what is on; its menu stays
 * open while options are switched, with a checkmark on each one that is on.
 * It looks like a `SettingsSelect`: a field on its own, a ghost capsule
 * (`appearance="quiet"`) beside its row's switch.
 */
export function SettingsMultiSelect<Value extends string>({
  options,
  values,
  onValuesChange,
  'aria-label': ariaLabel,
  summary = settingsMultiSelectSummary,
  disabled = false,
  appearance = 'field',
  'data-testid': dataTestId,
}: SettingsMultiSelectProps<Value>): JSX.Element {
  const quiet = appearance === 'quiet';
  const [open, setOpen] = useState(false);
  if (disabled && open) setOpen(false);
  const anchorRef = useRef<HTMLButtonElement>(null);
  const listId = useId();
  const on = new Set(values);
  const onCount = options.filter((option) => on.has(option.value)).length;
  const menuOpen = open && !disabled;

  const toggle = (value: Value): void => {
    // Keep the options' own order, so the saved list reads predictably.
    const next = options
      .map((option) => option.value)
      .filter((candidate) =>
        candidate === value ? !on.has(candidate) : on.has(candidate),
      );
    onValuesChange(next);
  };

  return (
    <>
      <Button
        ref={anchorRef}
        size={quiet ? 'compact' : 'field'}
        variant={quiet ? 'ghost' : 'secondary'}
        className="max-w-64"
        aria-label={ariaLabel}
        aria-haspopup="listbox"
        aria-expanded={menuOpen}
        aria-controls={menuOpen ? listId : undefined}
        disabled={disabled}
        data-testid={dataTestId}
        onClick={() => setOpen((current) => !current)}
      >
        <span className="min-w-0 flex-1 truncate text-left">
          {summary(onCount, options.length)}
        </span>
        <ChevronDownIcon size={14} aria-hidden="true" className="fg-tertiary" />
      </Button>
      <Picker
        open={menuOpen}
        onOpenChange={setOpen}
        anchorRef={anchorRef}
        placement="bottom-right"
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
                <PickerOptionLabel>{option.label}</PickerOptionLabel>
              </PickerOptionContent>
              <PickerOptionCheck selected={selected} />
            </PickerOption>
          );
        })}
      </Picker>
    </>
  );
}
