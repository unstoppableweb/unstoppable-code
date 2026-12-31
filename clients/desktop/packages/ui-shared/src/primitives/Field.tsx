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

const FIELD_INVALID_WITHIN_CLASS =
  'has-[input[aria-invalid=true]]:shadow-field-invalid has-[input[aria-invalid=true]:focus]:shadow-field-invalid-focus';

export type TextInputDensity = 'default' | 'compact' | 'settings';

const TEXT_INPUT_CLASS: Record<TextInputDensity, string> = {
  default: FIELD_CLASS,
  settings: `h-7 rounded-row px-2.5 py-0 pointer-coarse:h-11 ${FIELD_SURFACE_CLASS.replace('text-s ', 'text-xs ').replace('text-wrap placeholder:text-pretty', 'whitespace-nowrap placeholder:whitespace-nowrap')}`,
  compact: `h-7 rounded-row px-2.5 py-0 pointer-coarse:h-11 ${FIELD_SURFACE_CLASS.replace('text-s ', 'text-xs ')}`,
};

const ADORNED_BOX_CLASS: Record<TextInputDensity, string> = {
  default: `min-h-9 rounded-lg px-3 pointer-coarse:min-h-11 text-s pointer-coarse:text-m`,
  compact: `h-7 rounded-row px-2.5 pointer-coarse:h-11 text-xs pointer-coarse:text-m`,
  settings: `h-7 rounded-row px-2.5 pointer-coarse:h-11 text-xs pointer-coarse:text-m whitespace-nowrap`,
};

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

const ADORNMENT_CLASS: Record<AdornmentKind, string> = {
  text: 'shrink-0 fg-tertiary select-none',
  icon: 'flex shrink-0 items-center self-center fg-tertiary select-none pointer-coarse:data-[field-adornment=trailing]:has-[[data-field-button]]:pl-1',
};

type AdornmentKind = 'text' | 'icon';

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

function statedLimit(text: string): number | null {
  const limit = text === '' ? Number.NaN : Number(text);
  return Number.isFinite(limit) ? limit : null;
}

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
  Object.getOwnPropertyDescriptor(
    HTMLInputElement.prototype,
    'value',
  )?.set?.call(input, String(Number(next.toFixed(Math.min(decimals, 20)))));
}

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

function keepFocus(event: { preventDefault(): void }): void {
  event.preventDefault();
}

function NumberFieldStepper({
  disabled,
  atMin = false,
  atMax = false,
  onStep,
}: {
  readonly disabled: boolean;
  readonly atMin?: boolean;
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
  readonly mono?: boolean;
  readonly align?: 'start' | 'center';
  readonly inPlace?: boolean;
  readonly leading?: ReactNode;
  readonly trailing?: ReactNode;
}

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

export type FieldInputError = Extract<AppError, { kind: 'input' }>;

interface FieldErrorBaseProps {
  readonly id: string;
  readonly announce?: boolean;
  readonly action?: ReactNode;
  readonly 'data-testid'?: string;
}

export type FieldErrorProps = FieldErrorBaseProps &
  (
    | { readonly children: ReactNode; readonly error?: never }
    | {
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
      <span aria-hidden="true" className="flex h-4.5 shrink-0 items-center">
        <WarningIcon size={12} exactSize drawnStrokeWidth={1.5} />
      </span>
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
  readonly mono?: boolean;
  readonly variant?: 'field' | 'composer';
  readonly density?: 'default' | 'settings';
  readonly autoGrow?: boolean | 'tall';
  readonly rowsAsMinimum?: boolean;
}

const SETTINGS_TEXT_AREA_CLASS = `block min-h-7 rounded-row px-2.5 py-1.5 pointer-coarse:min-h-11 ${FIELD_SURFACE_CLASS.replace('text-s ', 'text-xs ')}`;

const COMPOSER_TEXT_AREA_CLASS =
  'block w-full resize-none bg-transparent text-s pointer-coarse:text-m fg-primary outline-none field-sizing-content placeholder:fg-tertiary disabled:cursor-not-allowed';

export const TextArea = forwardRef<HTMLTextAreaElement, TextAreaProps>(
  function TextArea(
    {
      rows,
      rowsAsMinimum = false,
      mono = false,
      variant = 'field',
      density = 'default',
      autoGrow = false,
      className = '',
      style,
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
        style={rowsAsMinimum ? { ...style, minHeight: 'min-content' } : style}
        aria-describedby={describedBy}
        aria-labelledby={labelledBy}
        spellCheck={mono ? false : undefined}
        autoCapitalize={mono ? 'off' : undefined}
        autoCorrect={mono ? 'off' : undefined}
        onKeyDown={(event): void => {
          onKeyDown?.(event);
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

export interface SelectOption {
  readonly value: string;
  readonly label: string;
  readonly disabled?: boolean;
  readonly maskInReplay?: boolean;
}

export interface SelectProps {
  readonly options: readonly SelectOption[];
  readonly value: string | null;
  readonly onValueChange: (value: string) => void;
  readonly placeholder?: string;
  readonly blockLabelsInReplay?: boolean;
  readonly disabled?: boolean;
  readonly required?: boolean;
  readonly id?: string;
  readonly 'aria-label'?: string;
  readonly 'aria-labelledby'?: string;
  readonly 'aria-describedby'?: string;
  readonly 'aria-invalid'?: boolean;
  readonly 'data-testid'?: string;
  readonly className?: string;
}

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
    if (disabled && open) setOpen(false);
    const triggerRef = useRef<HTMLButtonElement | null>(null);
    const listboxId = useId();
    const generatedTriggerId = useId();
    const triggerId = id ?? generatedTriggerId;
    const describedBy = useFormFieldDescribedBy(id, ariaDescribedBy);
    const labelledBy = useFormFieldLabelledBy(id, ariaLabel, ariaLabelledBy);
    const chosen = options.find((option) => option.value === value);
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
          gap={MENU_GAP}
          interaction="listbox"
          role="listbox"
          id={listboxId}
          aria-label={ariaLabel}
          aria-labelledby={
            ariaLabelledBy ?? (ariaLabel ? undefined : triggerId)
          }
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

export const FieldPickerTrigger = forwardRef<
  HTMLButtonElement,
  Omit<ButtonHTMLAttributes<HTMLButtonElement>, 'className' | 'type'>
>(function FieldPickerTrigger(props, ref): JSX.Element {
  return (
    <ControlButton
      {...props}
      ref={ref}
      type="button"
      presentation="picker-field"
    />
  );
});

FieldPickerTrigger.displayName = 'FieldPickerTrigger';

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
