'use client';

export { FIELD_INVALID_CLASS } from './control-button-shared';

import {
  FIELD_EDGE_CLASS,
  FIELD_FOCUS_WITHIN_CLASS,
} from './control-button-shared';
export {
  FIELD_EDGE_CLASS,
  FIELD_FOCUS_WITHIN_CLASS,
} from './control-button-shared';

import { FIELD_CLASS, FIELD_SURFACE_CLASS } from './control-button-shared';

import {
  forwardRef,
  useId,
  useRef,
  useState,
  type ButtonHTMLAttributes,
  type InputHTMLAttributes,
  type JSX,
  type ReactNode,
  type TextareaHTMLAttributes,
} from 'react';
import type { AppError } from '@canopy/protocol/app-errors';
import {
  ChevronDownMediumIcon,
  ChevronTopMediumIcon,
  WarningIcon,
} from '../icons/AppIcons';
import { REPLAY_BLOCK_CLASS, REPLAY_MASK_CLASS } from '../lib/replay-privacy';
import { ControlButton } from './Button';
import {
  useFormFieldDescribedBy,
  useFormFieldLabelledBy,
} from './form-field-context';
import {
  FieldButtonNestProvider,
  type FieldButtonNest,
} from './field-button-nest';
import { MENU_GAP } from './Menu';
import { Picker } from './Picker';
import {
  PickerOption,
  PickerOptionCheck,
  PickerOptionContent,
  PickerOptionLabel,
} from './PickerParts';

/**
 * Canonical form fields shared by desktop and web: `TextInput`, `TextArea`,
 * and `Select`. One recipe owns the box so every field reads the same:
 *
 * - Edge: `shadow-field`, the UI-Kit 1px inset `line-base` edge. It is a
 *   box-shadow rather than a border so focus can replace it outright.
 * - Focus: `shadow-field-focus`, a neutral grey edge with a soft halo,
 *   swapped in on `:focus-visible` (text fields match it for pointer focus
 *   too). No accent and no outline stacked around the edge.
 * - Inset: 12px across, 8px down, so a single-line field is 36px from its
 *   padding and a textarea's first line sits where single-line text does.
 *   A `compact` text input is the 28px toolbar field (the browser's address
 *   bar): 10px across, with the 10px radius of the 28px fields beside it,
 *   and 13px text like the tab titles above it.
 * - Text: typed values wrap normally, because `text-wrap: pretty` re-breaks
 *   finished lines as the last one grows; placeholders never change and
 *   stay pretty.
 *
 * `className` is for placement only (width, margins, flex). Surface, edge,
 * radius, inset, typography, and states belong here.
 */
/**
 * The field edge at rest. A composite field (`SearchField`) draws it on the
 * box around its input and swaps in {@link FIELD_FOCUS_WITHIN_CLASS}.
 */

/**
 * The invalid field (`aria-invalid`): the destructive edge at rest and the
 * destructive focus (edge + soft halo) while focused, never the grey focus
 * halo around a red edge. For a field whose own element is focused.
 */

/** The same for a box around an input (`TextInput` adornments). */
const FIELD_INVALID_WITHIN_CLASS =
  'has-[input[aria-invalid=true]]:shadow-field-invalid has-[input[aria-invalid=true]:focus]:shadow-field-invalid-focus';

// Touch screens get 16px text: iOS Safari zooms the page into a focused
// field set smaller than 16px.

/**
 * Field size. `default` is the 36px form field (12px corners). `compact` is
 * the 28px field that sits in a toolbar row of 28px controls. `settings` is
 * the same 28px rounded rectangle (10px `rounded-row` corners, about the
 * 36px field's 12px scaled to 28px; 10px insets) on a Settings,
 * account, or organization page: it keeps the value on one line. Every
 * density marks an invalid value with the destructive edge. Fields are rounded rectangles and
 * only buttons are capsules (design decision, 2026-10-30).
 */
export type TextInputDensity = 'default' | 'compact' | 'settings';

const TEXT_INPUT_CLASS: Record<TextInputDensity, string> = {
  default: FIELD_CLASS,
  settings: `h-7 rounded-row px-2.5 py-0 pointer-coarse:h-11 ${FIELD_SURFACE_CLASS.replace('text-s ', 'text-xs ').replace('text-wrap placeholder:text-pretty', 'whitespace-nowrap placeholder:whitespace-nowrap')}`,
  // The toolbar field reads at the 13px of the tab titles and controls
  // around it, one step under a form field's 14px.
  compact: `h-7 rounded-row px-2.5 py-0 pointer-coarse:h-11 ${FIELD_SURFACE_CLASS.replace('text-s ', 'text-xs ')}`,
};

/**
 * The box of a field with a `leading` or `trailing` adornment: the same
 * height, corners, insets, and edge as the plain field, drawn around the
 * adornments and a borderless input, with the neutral focus edge while the
 * input has focus.
 */
const ADORNED_BOX_CLASS: Record<TextInputDensity, string> = {
  default: `min-h-9 rounded-lg px-3 pointer-coarse:min-h-11 text-s pointer-coarse:text-m`,
  compact: `h-7 rounded-row px-2.5 pointer-coarse:h-11 text-xs pointer-coarse:text-m`,
  settings: `h-7 rounded-row px-2.5 pointer-coarse:h-11 text-xs pointer-coarse:text-m whitespace-nowrap`,
};

/**
 * A `FieldButton` in the trailing adornment nests in the field's end: the
 * field's end inset drops to the button's inset above and below it (4px
 * around the 28px button of a 36px field, 2px around the 24px button of a
 * 28px one), and the button takes the field's corner less that inset. Coarse
 * pointers make every density 44px: 8px around the 28px button of the
 * 12px-cornered field, 6px around the 32px button of the 10px-cornered ones,
 * so both buttons take 4px corners.
 */
const ADORNED_BUTTON_INSET_CLASS: Record<TextInputDensity, string> = {
  default:
    'has-[[data-field-adornment=trailing]_[data-field-button]]:pr-1 pointer-coarse:has-[[data-field-adornment=trailing]_[data-field-button]]:pr-2',
  compact:
    'has-[[data-field-adornment=trailing]_[data-field-button]]:pr-0.5 pointer-coarse:has-[[data-field-adornment=trailing]_[data-field-button]]:pr-1.5',
  settings:
    'has-[[data-field-adornment=trailing]_[data-field-button]]:pr-0.5 pointer-coarse:has-[[data-field-adornment=trailing]_[data-field-button]]:pr-1.5',
};

const ADORNED_BUTTON_NEST: Record<TextInputDensity, FieldButtonNest> = {
  default: 'field-lg',
  compact: 'field',
  settings: 'field',
};

const ADORNED_SHELL_CLASS = `flex w-full min-w-0 items-baseline gap-1.5 bg-transparent fg-primary ${FIELD_EDGE_CLASS} ${FIELD_FOCUS_WITHIN_CLASS} ${FIELD_INVALID_WITHIN_CLASS} has-[input:disabled]:cursor-not-allowed has-[input:disabled]:bg-disabled has-[input:disabled]:fg-disabled`;

const ADORNED_INPUT_CLASS: Record<TextInputDensity, string> = {
  default: 'py-2',
  compact: 'h-full py-0',
  settings: 'h-full py-0',
};

/**
 * Text adornments (`@`, `days`, `$`) inherit the value's size and line and
 * sit on its baseline (the shell aligns its items to the baseline). Icon
 * adornments centre in the field box instead, which for a single line is the
 * optical centre of the value, the way a button centres its icon beside its
 * label.
 */
const ADORNMENT_CLASS: Record<AdornmentKind, string> = {
  text: 'shrink-0 fg-tertiary select-none',
  // A nested button's touch area reaches 10px past it; the extra 4px here
  // (on the shell's 6px gap) keeps that area off the input beside it.
  icon: 'flex shrink-0 items-center self-center fg-tertiary select-none pointer-coarse:data-[field-adornment=trailing]:has-[[data-field-button]]:pl-1',
};

type AdornmentKind = 'text' | 'icon';

/** A string or number is text; any element is an icon. */
function adornmentKind(node: ReactNode): AdornmentKind {
  return typeof node === 'string' || typeof node === 'number' ? 'text' : 'icon';
}

function Adornment({
  side,
  children,
}: {
  readonly side: 'leading' | 'trailing';
  readonly children: ReactNode;
}): JSX.Element {
  const kind = adornmentKind(children);
  return (
    <span
      data-field-adornment={side}
      data-field-adornment-kind={kind}
      className={ADORNMENT_CLASS[kind]}
    >
      {children}
    </span>
  );
}

/**
 * The in-place field: no edge until hover, the value's own width, and
 * medium-weight text. Focus and the invalid edge stay the field's.
 */
function inPlaceFieldClass(base: string): string {
  return `${base
    .replace('w-full ', 'w-auto max-w-full field-sizing-content ')
    .replace(
      'shadow-field transition-shadow',
      'transition-shadow hover:shadow-field',
    )} font-medium`;
}

function withPlacement(base: string, className: string): string {
  return className ? `${base} ${className}` : base;
}

/** A limit an input states (`min`, `max`), or `null` when it states none. */
function statedLimit(text: string): number | null {
  const limit = text === '' ? Number.NaN : Number(text);
  return Number.isFinite(limit) ? limit : null;
}

/**
 * Steps a `step="any"` input by 1. Such a field has no step, so `stepUp()`
 * and `stepDown()` throw for it. An empty field counts from 0, the result
 * stays within `min` and `max`, and it keeps the decimals the value had
 * (0.57 becomes 1.57, never 1.5699999999999998).
 */
function stepAnyNumberInput(
  input: HTMLInputElement,
  direction: 'up' | 'down',
): void {
  const text = input.value;
  const current = text === '' ? 0 : Number(text);
  if (!Number.isFinite(current)) return;
  const min = statedLimit(input.min);
  const max = statedLimit(input.max);
  let next = current + (direction === 'up' ? 1 : -1);
  if (max !== null && next > max) next = max;
  if (min !== null && next < min) next = min;
  const decimals = /\.(\d+)$/.exec(text)?.[1]?.length ?? 0;
  // The input's own setter, not the one React tracks the value through: the
  // `input` event below then reports a change, as it does after `stepUp()`.
  Object.getOwnPropertyDescriptor(
    HTMLInputElement.prototype,
    'value',
  )?.set?.call(input, String(Number(next.toFixed(Math.min(decimals, 20)))));
}

/**
 * Steps a number input by its own `step`, within its `min` and `max`, as its
 * arrow keys do, and tells React the value changed. The input takes focus,
 * so the arrow keys carry on from there.
 */
function stepNumberInput(
  input: HTMLInputElement | null,
  direction: 'up' | 'down',
): void {
  if (!input || input.disabled || input.readOnly) return;
  if (input.step.toLowerCase() === 'any') {
    stepAnyNumberInput(input, direction);
  } else if (direction === 'up') {
    input.stepUp();
  } else {
    input.stepDown();
  }
  input.dispatchEvent(new Event('input', { bubbles: true }));
  input.focus();
}

/**
 * Whether a controlled number field's value sits at its `min` or `max`. An
 * empty or uncontrolled field is at neither.
 */
function numberFieldLimits(
  value: InputHTMLAttributes<HTMLInputElement>['value'],
  min: InputHTMLAttributes<HTMLInputElement>['min'],
  max: InputHTMLAttributes<HTMLInputElement>['max'],
): { readonly atMin: boolean; readonly atMax: boolean } {
  const current =
    typeof value === 'number' || (typeof value === 'string' && value !== '')
      ? Number(value)
      : Number.NaN;
  if (!Number.isFinite(current)) return { atMin: false, atMax: false };
  return {
    atMin: min !== undefined && min !== '' && current <= Number(min),
    atMax: max !== undefined && max !== '' && current >= Number(max),
  };
}

/** The press stays off the field, so the input keeps the focus it has. */
function keepFocus(event: { preventDefault(): void }): void {
  event.preventDefault();
}

/**
 * The two chevrons at the end of a number field, in place of the browser's
 * spin buttons: up and down, stacked. Pointer only (the arrow keys already
 * step the value), so they stay out of the tab order.
 */
function NumberFieldStepper({
  disabled,
  atMin = false,
  atMax = false,
  onStep,
}: {
  readonly disabled: boolean;
  /** The value is at its minimum: Decrease has nowhere to go. */
  readonly atMin?: boolean;
  /** The value is at its maximum: Increase has nowhere to go. */
  readonly atMax?: boolean;
  readonly onStep: (direction: 'up' | 'down') => void;
}): JSX.Element {
  return (
    <span
      data-field-stepper=""
      className="-mr-1.5 flex shrink-0 flex-col self-center"
    >
      <ControlButton
        type="button"
        presentation="number-field-step"
        tabIndex={-1}
        aria-label="Increase"
        disabled={disabled || atMax}
        onMouseDown={keepFocus}
        onClick={(): void => onStep('up')}
      >
        <ChevronTopMediumIcon
          size={12}
          exactSize
          drawnStrokeWidth={1.5}
          aria-hidden
        />
      </ControlButton>
      <ControlButton
        type="button"
        presentation="number-field-step"
        tabIndex={-1}
        aria-label="Decrease"
        disabled={disabled || atMin}
        onMouseDown={keepFocus}
        onClick={(): void => onStep('down')}
      >
        <ChevronDownMediumIcon
          size={12}
          exactSize
          drawnStrokeWidth={1.5}
          aria-hidden
        />
      </ControlButton>
    </span>
  );
}

export interface TextInputProps extends InputHTMLAttributes<HTMLInputElement> {
  readonly density?: TextInputDensity;
  /** Monospace for code, commands, and patterns. */
  readonly mono?: boolean;
  /**
   * `center` centers the value, for a field that shows a short summary of
   * its value at rest (an address bar showing only the host).
   */
  readonly align?: 'start' | 'center';
  /**
   * A value edited in place, such as a name under a profile photo: it reads
   * as medium-weight text at rest, is as wide as its value, and shows the
   * field edge on hover and the field focus while editing. Not for a field
   * with `leading` or `trailing`.
   */
  readonly inPlace?: boolean;
  /**
   * Fixed text or a glyph inside the field edge before the value (`@` before
   * a username), in the tertiary ink like `SearchField`'s icon.
   */
  readonly leading?: ReactNode;
  /**
   * Fixed text or a glyph inside the field edge after the value (a unit), or
   * one `FieldButton` (Show or Hide a secret), which nests in the field's
   * end. Never a `Button`: a capsule does not nest in a rounded rectangle.
   */
  readonly trailing?: ReactNode;
}

/**
 * Single-line text, number, date, password, email, or URL field. With
 * `leading` or `trailing`, the field box moves to a wrapper around the
 * adornments and the input; `ref`, `id`, and every input prop stay on the
 * input, and `className` places the box.
 *
 * A number field ends in the app's two chevrons instead of the browser's
 * spin buttons (Daniil, 2026-11-26), so it always draws the wrapped box.
 */
export const TextInput = forwardRef<HTMLInputElement, TextInputProps>(
  function TextInput(
    {
      type = 'text',
      density = 'default',
      mono = false,
      align = 'start',
      inPlace = false,
      className = '',
      leading,
      trailing,
      'aria-describedby': ariaDescribedBy,
      ...props
    },
    ref,
  ): JSX.Element {
    const describedBy = useFormFieldDescribedBy(props.id, ariaDescribedBy);
    const labelledBy = useFormFieldLabelledBy(
      props.id,
      props['aria-label'],
      props['aria-labelledby'],
    );
    const inputRef = useRef<HTMLInputElement | null>(null);
    const setInputRef = (node: HTMLInputElement | null): void => {
      inputRef.current = node;
      if (typeof ref === 'function') ref(node);
      else if (ref) ref.current = node;
    };
    const numberField = type === 'number' && !inPlace;
    if (leading !== undefined || trailing !== undefined || numberField) {
      return (
        <span
          className={withPlacement(
            `${ADORNED_SHELL_CLASS} ${ADORNED_BOX_CLASS[density]} ${ADORNED_BUTTON_INSET_CLASS[density]}`,
            className,
          )}
          onMouseDown={(event): void => {
            // A press on the box's padding or a text or glyph adornment
            // focuses the input, as a press on a field's edge does; a
            // control inside an adornment (Show password) keeps its press.
            const target = event.target;
            if (
              !(target instanceof Element) ||
              target.closest('input, button, a, select, textarea, [tabindex]')
            ) {
              return;
            }
            event.preventDefault();
            event.currentTarget.querySelector('input')?.focus();
          }}
        >
          {leading !== undefined ? (
            <Adornment side="leading">{leading}</Adornment>
          ) : null}
          <input
            ref={setInputRef}
            type={type}
            data-number-field={numberField ? '' : undefined}
            className={`min-w-0 flex-1 bg-transparent outline-none placeholder:fg-tertiary disabled:placeholder:fg-disabled disabled:cursor-not-allowed ${ADORNED_INPUT_CLASS[density]} ${align === 'center' ? 'text-center' : ''} ${mono ? 'font-mono' : ''}`}
            aria-describedby={describedBy}
            aria-labelledby={labelledBy}
            spellCheck={mono ? false : undefined}
            autoCapitalize={mono ? 'off' : undefined}
            autoCorrect={mono ? 'off' : undefined}
            {...props}
          />
          {trailing !== undefined ? (
            <FieldButtonNestProvider value={ADORNED_BUTTON_NEST[density]}>
              <Adornment side="trailing">{trailing}</Adornment>
            </FieldButtonNestProvider>
          ) : null}
          {numberField ? (
            <NumberFieldStepper
              disabled={props.disabled === true || props.readOnly === true}
              {...numberFieldLimits(props.value, props.min, props.max)}
              onStep={(direction): void =>
                stepNumberInput(inputRef.current, direction)
              }
            />
          ) : null}
        </span>
      );
    }
    const base =
      align === 'center'
        ? `${TEXT_INPUT_CLASS[density]} text-center`
        : TEXT_INPUT_CLASS[density];
    const sized = inPlace ? inPlaceFieldClass(base) : base;
    const treatment = mono ? `${sized} font-mono` : sized;
    return (
      <input
        ref={setInputRef}
        type={type}
        className={withPlacement(treatment, className)}
        aria-describedby={describedBy}
        aria-labelledby={labelledBy}
        spellCheck={mono ? false : undefined}
        autoCapitalize={mono ? 'off' : undefined}
        autoCorrect={mono ? 'off' : undefined}
        {...props}
      />
    );
  },
);

TextInput.displayName = 'TextInput';

/**
 * A field's validation message, directly under the field it is about. Point
 * the field at it with `aria-describedby={id}` and set `aria-invalid`.
 *
 * Show it only after the person submits, keep what they typed, and drop it as
 * soon as they edit the field: a message about a value they are still
 * changing is not news. Say what is needed (`Enter a name.`), never
 * `invalid`. The glyph and the copy carry the destructive ink; the field keeps
 * its shape.
 */
/** Only input errors belong under a field; anything else is a banner. */
export type FieldInputError = Extract<AppError, { kind: 'input' }>;

interface FieldErrorBaseProps {
  readonly id: string;
  /**
   * Announce the message when it appears (`role="alert"`). Set it when the
   * message arrives after an action (a submit, a failed save, a stale value)
   * rather than as the person types.
   */
  readonly announce?: boolean;
  /** A corrective action after the message (`Use suggested name`). */
  readonly action?: ReactNode;
  readonly 'data-testid'?: string;
}

export type FieldErrorProps = FieldErrorBaseProps &
  (
    | { readonly children: ReactNode; readonly error?: never }
    | {
        /**
         * An input error's catalog copy (or its allowed override). Input
         * failures are the person's to fix, so nothing records them.
         */
        readonly error: FieldInputError;
        readonly children?: never;
      }
  );

export function FieldError({
  id,
  announce = false,
  children,
  error,
  action,
  'data-testid': dataTestId,
}: FieldErrorProps): JSX.Element {
  const copy = error
    ? [error.copy.title, error.copy.description].filter(Boolean).join(' ')
    : children;
  return (
    <p
      id={id}
      role={announce ? 'alert' : undefined}
      data-testid={dataTestId}
      className="flex items-start gap-1 text-xs fg-destructive text-pretty"
    >
      {/* One 18px line of the 13px text, so the 12px glyph (the Badge
          recipe: exact size, 1.5px drawn stroke) sits on the first line. */}
      <span aria-hidden="true" className="flex h-4.5 shrink-0 items-center">
        <WarningIcon size={12} exactSize drawnStrokeWidth={1.5} />
      </span>
      {/* A string child can be a caught message quoting paths and command
          output, so replay skips it (CAN-7102). Catalog copy stays recorded. */}
      <span
        className={
          !error && typeof children === 'string'
            ? REPLAY_BLOCK_CLASS
            : undefined
        }
      >
        {copy}
      </span>
      {action ? <span className="shrink-0 fg-primary">{action}</span> : null}
    </p>
  );
}

export interface TextAreaProps extends TextareaHTMLAttributes<HTMLTextAreaElement> {
  /** Monospace for code, commands, and patterns. */
  readonly mono?: boolean;
  /**
   * `field` (the default) is the form field. `composer` is the editor of a
   * composer prompt's text row where the chat's own composer is not there
   * to supply one (the Feed's plan reply): the composer's text with no
   * field edge, one line that grows with what is typed, never resized.
   */
  readonly variant?: 'field' | 'composer';
  /**
   * `settings` is the text area beside 28px settings fields: their 13px
   * text, 10px corners and 10px side inset, so a row's text area and the
   * inputs around it read as one size. `default` is the form field.
   */
  readonly density?: 'default' | 'settings';
  /**
   * Grow with what is typed, from `rows` up to about twelve lines, then
   * scroll. Dragging the grip still sets a height by hand. For a short free
   * text (a bio) whose box should not hide most of it behind a scrollbar.
   * Off by default: the field keeps the height `rows` gives it. `tall`
   * starts at about eight lines and grows to about twenty, for long text
   * such as a Bot's instructions (CAN-10616 P2).
   */
  readonly autoGrow?: boolean | 'tall';
}

/** The settings-density text area: the 28px fields' text, corner and inset. */
// `block`: an inline text area leaves a text line's descender space under
// it, which reads as extra padding at the bottom of its row.
const SETTINGS_TEXT_AREA_CLASS = `block min-h-7 rounded-row px-2.5 py-1.5 pointer-coarse:min-h-11 ${FIELD_SURFACE_CLASS.replace('text-s ', 'text-xs ')}`;

/** The composer prompt's text row: the composer's text, no field edge. */
const COMPOSER_TEXT_AREA_CLASS =
  'block w-full resize-none bg-transparent text-s pointer-coarse:text-m fg-primary outline-none field-sizing-content placeholder:fg-tertiary disabled:cursor-not-allowed';

/**
 * Multi-line field. Keeps native vertical resizing; `field-resize-grip`
 * repaints Chromium's grip 4px clear of the edge instead of flush in the
 * rounded corner.
 */
export const TextArea = forwardRef<HTMLTextAreaElement, TextAreaProps>(
  function TextArea(
    {
      rows,
      mono = false,
      variant = 'field',
      density = 'default',
      autoGrow = false,
      className = '',
      'aria-describedby': ariaDescribedBy,
      onKeyDown,
      ...props
    },
    ref,
  ): JSX.Element {
    const describedBy = useFormFieldDescribedBy(props.id, ariaDescribedBy);
    const labelledBy = useFormFieldLabelledBy(
      props.id,
      props['aria-label'],
      props['aria-labelledby'],
    );
    const treatment =
      variant === 'composer'
        ? COMPOSER_TEXT_AREA_CLASS
        : `${density === 'settings' ? SETTINGS_TEXT_AREA_CLASS : FIELD_CLASS} field-resize-grip resize-y${
            // Sized by its text, never under two lines of it (the field
            // ignores `rows` once its content sizes it).
            autoGrow === 'tall'
              ? ' field-sizing-content min-h-40 max-h-112'
              : autoGrow
                ? ' field-sizing-content min-h-12 max-h-60'
                : ''
          }${mono ? ' font-mono' : ''}`;
    return (
      <textarea
        ref={ref}
        rows={rows ?? (variant === 'composer' ? 1 : 2)}
        className={withPlacement(treatment, className)}
        aria-describedby={describedBy}
        aria-labelledby={labelledBy}
        spellCheck={mono ? false : undefined}
        autoCapitalize={mono ? 'off' : undefined}
        autoCorrect={mono ? 'off' : undefined}
        onKeyDown={(event): void => {
          onKeyDown?.(event);
          // Cmd/Ctrl+Enter submits the field's form. Outside a form the key
          // stays with whatever handles it above.
          const form = event.currentTarget.form;
          if (
            !form ||
            variant !== 'field' ||
            event.defaultPrevented ||
            !(event.metaKey || event.ctrlKey) ||
            event.key !== 'Enter' ||
            event.nativeEvent.isComposing
          ) {
            return;
          }
          event.preventDefault();
          form.requestSubmit();
        }}
        {...props}
      />
    );
  },
);

TextArea.displayName = 'TextArea';

/**
 * An open `Select` shows the focus edge (destructive when invalid) while
 * focus is in its menu, like the 28px dropdowns' `DROPDOWN_INVALID_CLASS`.
 */

export interface SelectOption {
  readonly value: string;
  readonly label: string;
  readonly disabled?: boolean;
  /** The label is a user-authored title, masked in session replay. */
  readonly maskInReplay?: boolean;
}

export interface SelectProps {
  readonly options: readonly SelectOption[];
  /** The chosen value, or `null` while nothing is chosen. */
  readonly value: string | null;
  readonly onValueChange: (value: string) => void;
  /** Shown in the tertiary ink while nothing is chosen. */
  readonly placeholder?: string;
  /**
   * The labels and placeholder are conversation content: session replay
   * blocks them and records the field and its options. Option values are
   * recorded (`data-value`), so they must carry no content.
   */
  readonly blockLabelsInReplay?: boolean;
  readonly disabled?: boolean;
  readonly required?: boolean;
  readonly id?: string;
  readonly 'aria-label'?: string;
  readonly 'aria-labelledby'?: string;
  /** The error and help text that describe the field (`FormField` sets it). */
  readonly 'aria-describedby'?: string;
  readonly 'aria-invalid'?: boolean;
  readonly 'data-testid'?: string;
  /** Placement only (width, margins, flex). */
  readonly className?: string;
}

/**
 * The 36px dropdown, for a form whose single-line fields are the 36px
 * `TextInput`. Everywhere else (Settings rows, dialogs with 28px fields,
 * toolbars, filters) use the 28px `SettingsSelect`: a dropdown matches the
 * height of the fields and buttons beside it (docs/design/forms.md).
 *
 * Single-choice select drawn by Canopy rather than the operating system. The
 * trigger is a field (same edge, focus, inset, and app chevron as
 * `TextInput`); the menu is the shared picker (`Picker` with
 * `PickerOption` rows and a checkmark on the chosen one), at least as wide
 * as the field.
 *
 * `Menu`'s listbox mode owns the keyboard: ArrowUp/ArrowDown on the
 * trigger open the menu on the chosen option, arrows, Home, and End move,
 * typing jumps to a matching label, Enter or Space choose, and Escape, Tab,
 * or an outside press close with focus back on the trigger.
 *
 * For several choices use `Checkbox` rows; there is no multiple mode.
 *
 * The ref is the trigger (to focus it on open). The trigger and each option
 * carry `data-value`, so UI automation can read and choose by value as it
 * would on a native `<select>`.
 */
export const Select = forwardRef<HTMLButtonElement, SelectProps>(
  function Select(
    {
      options,
      value,
      onValueChange,
      placeholder = 'Choose an option',
      blockLabelsInReplay = false,
      disabled = false,
      required,
      id,
      'aria-label': ariaLabel,
      'aria-labelledby': ariaLabelledBy,
      'aria-describedby': ariaDescribedBy,
      'aria-invalid': ariaInvalid,
      'data-testid': dataTestId,
      className = '',
    }: SelectProps,
    forwardedRef,
  ): JSX.Element {
    const [open, setOpen] = useState(false);
    // Disabling the field closes its menu for good: enabling it again does
    // not pop the menu back open.
    if (disabled && open) setOpen(false);
    const triggerRef = useRef<HTMLButtonElement | null>(null);
    const listboxId = useId();
    const generatedTriggerId = useId();
    const triggerId = id ?? generatedTriggerId;
    const describedBy = useFormFieldDescribedBy(id, ariaDescribedBy);
    const labelledBy = useFormFieldLabelledBy(id, ariaLabel, ariaLabelledBy);
    const chosen = options.find((option) => option.value === value);
    // Click autocapture records an element's own text and masks it only
    // beneath a mask class, so a user-authored label is masked from the row
    // (and, while chosen, from the field) down, not only on its span.
    const chosenMasked =
      chosen !== undefined && (blockLabelsInReplay || chosen.maskInReplay);

    return (
      <span
        className={withPlacement(
          `relative flex w-full${chosenMasked ? ` ${REPLAY_MASK_CLASS}` : ''}`,
          className,
        )}
      >
        <FieldPickerTrigger
          ref={(element) => {
            triggerRef.current = element;
            if (typeof forwardedRef === 'function') forwardedRef(element);
            else if (forwardedRef) forwardedRef.current = element;
          }}
          id={triggerId}
          role="combobox"
          aria-haspopup="listbox"
          aria-expanded={open}
          aria-controls={open ? listboxId : undefined}
          aria-label={ariaLabel}
          aria-labelledby={labelledBy}
          aria-describedby={describedBy}
          aria-invalid={ariaInvalid}
          aria-required={required}
          disabled={disabled}
          data-testid={dataTestId}
          data-value={chosen?.value}
          onClick={() => setOpen((current) => !current)}
        >
          <span
            className={`min-w-0 flex-1 truncate ${chosen ? '' : 'fg-tertiary'}${blockLabelsInReplay ? ` ${REPLAY_BLOCK_CLASS}` : chosen?.maskInReplay ? ` ${REPLAY_MASK_CLASS}` : ''}`}
          >
            {chosen?.label ?? placeholder}
          </span>
        </FieldPickerTrigger>
        <FieldPickerChevron />
        <Picker
          open={open}
          onOpenChange={setOpen}
          anchorRef={triggerRef}
          placement="bottom-left"
          // A field-attached menu sits closer than a free-standing picker.
          gap={MENU_GAP}
          interaction="listbox"
          role="listbox"
          id={listboxId}
          // With no name of its own (a `FormField` names the trigger with a
          // `<label>`), the trigger names the menu.
          aria-label={ariaLabel}
          aria-labelledby={
            ariaLabelledBy ?? (ariaLabel ? undefined : triggerId)
          }
          // A field-wide select opens a menu as wide as the field.
          maximumWidth="max(20rem, var(--canopy-picker-trigger-width))"
        >
          {options.map((option) => {
            const selected = option.value === value;
            return (
              <PickerOption
                key={option.value}
                role="option"
                data-value={option.value}
                aria-selected={selected}
                selected={selected}
                disabled={option.disabled}
                {...(blockLabelsInReplay || option.maskInReplay
                  ? { className: REPLAY_MASK_CLASS }
                  : {})}
                onClick={() => onValueChange(option.value)}
              >
                <PickerOptionContent>
                  <PickerOptionLabel>
                    {blockLabelsInReplay ? (
                      <span className={REPLAY_BLOCK_CLASS}>{option.label}</span>
                    ) : option.maskInReplay ? (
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
      </span>
    );
  },
);

Select.displayName = 'Select';

/**
 * The 36px field that opens a Canopy-drawn picker: `Select`'s listbox and
 * `DateField`'s calendar. Same edge, focus, inset, and press as `TextInput`;
 * open, it keeps the focus edge while focus is in the picker. Pair it with
 * `FieldPickerChevron` inside a `relative` wrapper.
 */
export const FieldPickerTrigger = forwardRef<
  HTMLButtonElement,
  Omit<ButtonHTMLAttributes<HTMLButtonElement>, 'className' | 'type'>
>(function FieldPickerTrigger(props, ref): JSX.Element {
  return (
    <ControlButton
      {...props}
      ref={ref}
      type="button"
      // Presses, hovers, and holds its open look like the secondary Button;
      // the transition keeps the focus edge and adds the press (the
      // press sets `scale`, not `transform`). Open, focus is in the menu,
      // so the trigger keeps the focus edge itself, as SettingsSelect does.
      presentation="picker-field"
    />
  );
});

FieldPickerTrigger.displayName = 'FieldPickerTrigger';

/** The app chevron at the end of a `FieldPickerTrigger`. */
export function FieldPickerChevron(): JSX.Element {
  return (
    <span
      aria-hidden="true"
      className="pointer-events-none absolute right-3 top-1/2 flex -translate-y-1/2 fg-tertiary"
    >
      <ChevronDownMediumIcon size={16} />
    </span>
  );
}
