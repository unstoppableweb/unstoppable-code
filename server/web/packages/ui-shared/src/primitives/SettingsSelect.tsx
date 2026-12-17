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

/** Settings menus scroll past this height (about six rows). */
const SETTINGS_SELECT_MENU_HEIGHT = 208;

export interface SettingsSelectOption<Value extends string = string> {
  readonly value: Value;
  /** Plain text: the trigger shows it and typing a letter jumps to it. */
  readonly label: string;
  /**
   * A quieter second line under the label in the menu only ("Free", "Uses AI
   * Credits"); the trigger shows the label alone.
   */
  readonly description?: string;
  readonly disabled?: boolean;
  /** A small picture before the label, such as a theme's accent dot. */
  readonly preview?: ReactNode;
  readonly testId?: string;
}

/** A labelled run of options, drawn like a native `<optgroup>`. */
export interface SettingsSelectGroup<Value extends string = string> {
  readonly label: string;
  readonly options: readonly SettingsSelectOption<Value>[];
}

export type SettingsSelectItem<Value extends string = string> =
  | SettingsSelectOption<Value>
  | SettingsSelectGroup<Value>;

/**
 * `control` (the default) is the 144px Settings column, the compact preset
 * of `SETTINGS_CONTROL_WIDTH_CLASS`. `wide` is its 288px preset: a dropdown
 * with long choices, or one in a group beside Settings text fields, so
 * their edges line up on one width. `field` is 208px, for a dropdown beside
 * text fields outside Settings (a dialog's form, an editor).
 * `fit` takes the width of its longest choice, so choosing another never
 * resizes it, for a dropdown inside a sentence or beside other controls.
 * `fill` takes the parent's width, for a column the caller sizes.
 */
export type SettingsSelectWidth = 'control' | 'wide' | 'field' | 'fit' | 'fill';

/**
 * `field` is the 28px rounded rectangle. `quiet` is a ghost capsule (value
 * and chevron, no fill or edge) for the rarer choice that rides beside a
 * row's switch, such as how often a digest goes out; it takes its label's
 * width, so `width` does not apply.
 */
export type SettingsSelectAppearance = 'field' | 'quiet';

export interface SettingsSelectProps<Value extends string = string> {
  readonly options: readonly SettingsSelectItem<Value>[];
  /** The chosen value. A value no option has shows the placeholder. */
  readonly value: Value | null;
  readonly onValueChange: (value: Value) => void;
  readonly width?: SettingsSelectWidth;
  readonly appearance?: SettingsSelectAppearance;
  /**
   * A quiet dropdown's lead-in, in the tertiary ink before the value
   * ("Sound" before "Glass"), when the row's label does not name the choice.
   */
  readonly prefix?: string;
  /** Shown while no option is chosen; defaults to the first option. */
  readonly placeholder?: string;
  readonly disabled?: boolean;
  /**
   * Shows a value that cannot change here: it keeps keyboard focus, so a
   * tooltip can say why, and never opens.
   */
  readonly readOnly?: boolean;
  /**
   * Report a pick of the value already shown. For a select whose shown
   * value can come from somewhere the pick would not save to.
   */
  readonly reportSameValue?: boolean;
  /** Set while the value has not been read or is saving. */
  readonly busy?: boolean;
  readonly id?: string;
  /**
   * Names the trigger and the menu. The menu renders at the page body, so a
   * name that includes user content (a member's name) goes through
   * `aria-labelledby` pointing at in-page elements instead.
   */
  readonly 'aria-label'?: string;
  readonly 'aria-labelledby'?: string;
  readonly 'aria-describedby'?: string;
  /**
   * Marks the dropdown invalid (`FormField` passes it with its error): the
   * destructive edge at rest, edge and halo while focused or open.
   */
  readonly 'aria-invalid'?: boolean;
  readonly 'data-testid'?: string;
  /**
   * The trigger, like `Select`'s ref: a host that opens a surface on the
   * dropdown (a popover's first field) focuses it through this ref.
   */
  readonly ref?: Ref<HTMLButtonElement>;
  /**
   * Host-owned replay markers for option labels that name user content: the
   * block class for personal data, the mask class for user-authored titles
   * such as project names. They go on the label text only (the chosen label
   * on the trigger and every option label in the menu), never on the control
   * itself, and never change how either looks. With either set, `data-value`
   * holds the option's position instead of its value, since replay records
   * the attribute as is; option test ids must carry no content either.
   */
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

/** Every option in order, groups flattened. */
export function settingsSelectOptions<Value extends string>(
  items: readonly SettingsSelectItem<Value>[],
): readonly SettingsSelectOption<Value>[] {
  return items.flatMap((item) => (isGroup(item) ? item.options : [item]));
}

/**
 * The 28px dropdown, for everything except a form of 36px fields (use the
 * 36px `Select` there): Settings rows, dialogs with 28px fields, toolbars,
 * and filters. A dropdown matches the height of the fields and buttons beside
 * it (docs/design/forms.md).
 *
 * The Settings dropdown on desktop and web: a 28px secondary rounded
 * rectangle (`Button size="field"`) that opens Canopy's own picker menu, with a
 * checkmark on the chosen row and no selected-row fill. It is 144px wide by
 * default, so dropdowns in consecutive rows line up; in a dialog's form field
 * (a `FormField` with the dropdown as its children) it fills the dialog's
 * content width.
 *
 * The menu owns the keyboard (`Menu`'s listbox mode): ArrowUp or
 * ArrowDown on the trigger opens it on the chosen option; arrows, Home and
 * End move; typing jumps to a matching label; Enter or Space choose; Escape,
 * Tab or an outside press close with focus back on the trigger.
 *
 * Each option row carries `data-value`, so UI automation can choose by value
 * the way it would on a native `<select>`. With `replayPrivacy` set it is the
 * option's position instead.
 */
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
  // Disabling the dropdown closes its menu for good: enabling it again does
  // not pop the menu back open and take focus.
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
  // Like a native select, no placeholder falls back to the first option.
  const showsPlaceholder = !chosen && placeholder !== undefined;
  const shownLabel = chosen?.label ?? placeholder ?? flat[0]?.label ?? '';
  const menuOpen = open && !disabled && !readOnly;
  const rowDescriptionId = useSettingsRowDescriptionId();
  const describedBy = useFormFieldDescribedBy(
    id,
    [ariaDescribedBy, rowDescriptionId].filter(Boolean).join(' ') || undefined,
  );
  const labelledBy = useFormFieldLabelledBy(id, ariaLabel, ariaLabelledBy);
  // The host's replay markers: they never change how the trigger or menu
  // looks.
  // eslint-disable-next-line shadcn/require-static-classes -- host-owned marker, not styling
  const privacyClassName = [
    replayPrivacy?.blockClassName,
    replayPrivacy?.maskClassName,
  ]
    .filter((name): name is string => Boolean(name))
    .join(' ');
  const dataValue = (option: SettingsSelectOption<Value>): string =>
    privacyClassName ? String(flat.indexOf(option)) : option.value;
  // In a dialog's form field the dropdown fills the dialog's content width
  // instead of a Settings row's column.
  const inFormField = useInFormField();
  const shownWidth: SettingsSelectWidth =
    inFormField && width === 'control' ? 'fill' : width;
  // `fill` sits the trigger in a shrinkable wrapper: the shared button never
  // shrinks, so a full-width trigger beside other controls would overflow.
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
            ? // The two Settings presets, as literal classes (the class
              // linter reads them): keep them in step with
              // `SETTINGS_CONTROL_WIDTH_CLASS`.
              'w-72'
            : 'w-36';
  // A field sized by its label takes its longest choice's width, so the
  // box keeps its size whichever choice shows. A quiet dropdown has no box:
  // it is as wide as the value it shows, so its chevron sits by the text.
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
        // Like a native select, choosing the current value changes nothing,
        // unless the caller asks to hear it.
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
          // A dropdown is a field: the 28px rounded rectangle, not the
          // capsule of the actions beside it. A quiet one is a ghost
          // capsule beside its row's switch.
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
            // Every choice's label shares one grid cell with the shown one:
            // the cell is as wide as the longest, and only the shown label
            // paints.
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
        // The menu renders at the page body, outside any replay-blocked page,
        // so a label naming a person must come by `aria-labelledby` (ids
        // only); a plain `aria-label` is repeated here. With neither, the
        // trigger names the menu.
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
