'use client';

import {
  Fragment,
  useCallback,
  useId,
  useRef,
  useState,
  type JSX,
  type ReactNode,
  type Ref,
} from 'react';
import { ChevronDownIcon } from '../icons/AppIcons';
import { Button } from './Button';
import {
  useFormFieldDescribedBy,
  useFormFieldLabelledBy,
  useInFormField,
} from './form-field-context';
import { useSettingsRowDescriptionId } from './SettingsRowDescription';
import { Picker } from './Picker';
import {
  PickerOption,
  PickerOptionCheck,
  PickerOptionContent,
  PickerOptionDescription,
  PickerOptionLabel,
  PickerSectionLabel,
} from './PickerParts';

const SETTINGS_SELECT_MENU_HEIGHT = 208;

export interface SettingsSelectOption<Value extends string = string> {
  readonly value: Value;
  readonly label: string;
  readonly description?: string;
  readonly disabled?: boolean;
  readonly preview?: ReactNode;
  readonly testId?: string;
}

export interface SettingsSelectGroup<Value extends string = string> {
  readonly label: string;
  readonly options: readonly SettingsSelectOption<Value>[];
}

export type SettingsSelectItem<Value extends string = string> =
  | SettingsSelectOption<Value>
  | SettingsSelectGroup<Value>;

export type SettingsSelectWidth = 'control' | 'wide' | 'field' | 'fit' | 'fill';

export type SettingsSelectAppearance = 'field' | 'quiet';

export interface SettingsSelectProps<Value extends string = string> {
  readonly options: readonly SettingsSelectItem<Value>[];
  readonly value: Value | null;
  readonly onValueChange: (value: Value) => void;
  readonly width?: SettingsSelectWidth;
  readonly appearance?: SettingsSelectAppearance;
  readonly prefix?: string;
  readonly placeholder?: string;
  readonly disabled?: boolean;
  readonly readOnly?: boolean;
  readonly reportSameValue?: boolean;
  readonly busy?: boolean;
  readonly id?: string;
  readonly 'aria-label'?: string;
  readonly 'aria-labelledby'?: string;
  readonly 'aria-describedby'?: string;
  readonly 'aria-invalid'?: boolean;
  readonly 'data-testid'?: string;
  readonly ref?: Ref<HTMLButtonElement>;
  readonly replayPrivacy?: {
    readonly blockClassName?: string;
    readonly maskClassName?: string;
  };
}

function isGroup<Value extends string>(
  item: SettingsSelectItem<Value>,
): item is SettingsSelectGroup<Value> {
  return 'options' in item;
}

export function settingsSelectOptions<Value extends string>(
  items: readonly SettingsSelectItem<Value>[],
): readonly SettingsSelectOption<Value>[] {
  return items.flatMap((item) => (isGroup(item) ? item.options : [item]));
}

export function SettingsSelect<Value extends string>({
  options,
  value,
  onValueChange,
  width = 'control',
  appearance = 'field',
  prefix,
  placeholder,
  disabled = false,
  readOnly = false,
  reportSameValue = false,
  busy = false,
  id,
  'aria-label': ariaLabel,
  'aria-labelledby': ariaLabelledBy,
  'aria-describedby': ariaDescribedBy,
  'aria-invalid': ariaInvalid,
  'data-testid': dataTestId,
  ref,
  replayPrivacy,
}: SettingsSelectProps<Value>): JSX.Element {
  const [open, setOpen] = useState(false);
  if ((disabled || readOnly) && open) setOpen(false);
  const anchorRef = useRef<HTMLButtonElement>(null);
  const setTrigger = useCallback(
    (node: HTMLButtonElement | null): void => {
      anchorRef.current = node;
      if (typeof ref === 'function') ref(node);
      else if (ref) ref.current = node;
    },
    [ref],
  );
  const listId = useId();
  const triggerId = useId();
  const flat = settingsSelectOptions(options);
  const chosen = flat.find((option) => option.value === value);
  const showsPlaceholder = !chosen && placeholder !== undefined;
  const shownLabel = chosen?.label ?? placeholder ?? flat[0]?.label ?? '';
  const menuOpen = open && !disabled && !readOnly;
  const rowDescriptionId = useSettingsRowDescriptionId();
  const describedBy = useFormFieldDescribedBy(
    id,
    [ariaDescribedBy, rowDescriptionId].filter(Boolean).join(' ') || undefined,
  );
  const labelledBy = useFormFieldLabelledBy(id, ariaLabel, ariaLabelledBy);
  // eslint-disable-next-line shadcn/require-static-classes -- host-owned marker, not styling
  const privacyClassName = [
    replayPrivacy?.blockClassName,
    replayPrivacy?.maskClassName,
  ]
    .filter((name): name is string => Boolean(name))
    .join(' ');
  const dataValue = (option: SettingsSelectOption<Value>): string =>
    privacyClassName ? String(flat.indexOf(option)) : option.value;
  const inFormField = useInFormField();
  const shownWidth: SettingsSelectWidth =
    inFormField && width === 'control' ? 'fill' : width;
  const quiet = appearance === 'quiet';
  const widthClassName = quiet
    ? 'max-w-64'
    : shownWidth === 'fill'
      ? 'w-full'
      : shownWidth === 'fit'
        ? 'max-w-64'
        : shownWidth === 'field'
          ? 'w-52'
          : shownWidth === 'wide'
            ? 'w-72'
            : 'w-36';
  const sizedByLongest = !quiet && shownWidth === 'fit';
  const wrapperClassName =
    shownWidth === 'fill' && !quiet ? 'inline-flex w-full min-w-0' : 'contents';

  const renderOption = (option: SettingsSelectOption<Value>): JSX.Element => {
    const selected = option.value === value;
    return (
      <PickerOption
        key={option.value}
        role="option"
        aria-selected={selected}
        selected={selected}
        disabled={option.disabled}
        data-value={dataValue(option)}
        data-testid={option.testId}
        style={{ columnGap: option.preview ? 10 : undefined }}
        onClick={() => {
          if (reportSameValue || option.value !== value)
            onValueChange(option.value);
        }}
      >
        {option.preview}
        <PickerOptionContent>
          <PickerOptionLabel className={privacyClassName}>
            {option.label}
          </PickerOptionLabel>
          {option.description ? (
            <PickerOptionDescription>
              {option.description}
            </PickerOptionDescription>
          ) : null}
        </PickerOptionContent>
        <PickerOptionCheck selected={selected} />
      </PickerOption>
    );
  };

  return (
    <>
      <span className={wrapperClassName}>
        <Button
          ref={setTrigger}
          id={id ?? triggerId}
          size={quiet ? 'compact' : 'field'}
          variant={quiet ? 'ghost' : 'secondary'}
          className={widthClassName}
          style={{
            paddingLeft: chosen?.preview ? 11 : undefined,
            columnGap: chosen?.preview ? 10 : undefined,
          }}
          role="combobox"
          aria-label={ariaLabel}
          aria-labelledby={labelledBy}
          aria-describedby={describedBy}
          aria-invalid={ariaInvalid}
          aria-haspopup="listbox"
          aria-expanded={menuOpen}
          aria-controls={menuOpen ? listId : undefined}
          aria-busy={busy || undefined}
          disabled={disabled}
          aria-disabled={readOnly || undefined}
          data-testid={dataTestId}
          data-value={chosen === undefined ? undefined : dataValue(chosen)}
          onClick={() => {
            if (!readOnly) setOpen((current) => !current);
          }}
        >
          {chosen?.preview}
          {quiet && prefix ? (
            <span className="shrink-0 fg-tertiary">{prefix}</span>
          ) : null}
          {sizedByLongest ? (
            <span className="grid min-w-0 flex-1 text-left">
              {flat.map((option) => (
                <span
                  key={option.value}
                  aria-hidden="true"
                  className={`invisible col-start-1 row-start-1 h-0 truncate ${privacyClassName}`}
                >
                  {option.label}
                </span>
              ))}
              <span
                className={`col-start-1 row-start-1 min-w-0 truncate ${showsPlaceholder ? 'fg-tertiary' : ''} ${privacyClassName}`}
              >
                {shownLabel}
              </span>
            </span>
          ) : (
            <span
              className={`min-w-0 flex-1 truncate text-left ${showsPlaceholder ? 'fg-tertiary' : ''} ${privacyClassName}`}
            >
              {shownLabel}
            </span>
          )}
          <ChevronDownIcon
            size={14}
            aria-hidden="true"
            className="fg-tertiary"
          />
        </Button>
      </span>
      <Picker
        open={menuOpen}
        onOpenChange={setOpen}
        anchorRef={anchorRef}
        placement="bottom-right"
        interaction="listbox"
        heightLimit={SETTINGS_SELECT_MENU_HEIGHT}
        role="listbox"
        id={listId}
        aria-label={ariaLabelledBy ? undefined : ariaLabel}
        aria-labelledby={
          ariaLabelledBy ?? (ariaLabel ? undefined : (id ?? triggerId))
        }
      >
        {options.map((item, index) =>
          isGroup(item) ? (
            <Fragment key={`group-${index}-${item.label}`}>
              <PickerSectionLabel role="presentation">
                {item.label}
              </PickerSectionLabel>
              {item.options.map(renderOption)}
            </Fragment>
          ) : (
            renderOption(item)
          ),
        )}
      </Picker>
    </>
  );
}
