'use client';

import {
  forwardRef,
  useContext,
  useId,
  useLayoutEffect,
  useRef,
  type ForwardedRef,
  type InputHTMLAttributes,
  type FocusEvent,
  type KeyboardEvent,
  type KeyboardEventHandler,
  type JSX,
  type MouseEvent,
  type ReactNode,
} from 'react';
import { CheckIcon } from '../icons/AppIcons';
import { WORKSPACE_GLYPH_RADIUS_CLASS } from '../lib/workspace-glyph';
import { ChoiceListContext } from './choice-list-context';

type ChoiceKind = 'checkbox' | 'radio';

export type ChoiceForcedState = 'hover' | 'pressed';

const SHAPE: Record<ChoiceKind, string> = {
  checkbox: WORKSPACE_GLYPH_RADIUS_CLASS,
  radio: 'rounded-full',
};

const INPUT_MARK_CLASS = [
  'peer size-4 shrink-0 cursor-pointer appearance-none outline-none',
  'ring-1 ring-inset ring-fg-quaternary',
  'enabled:hover:ring-fg-tertiary data-[force-state=hover]:ring-fg-tertiary',
  'enabled:active:ring-fg-secondary data-[force-state=pressed]:ring-fg-secondary',
  'checked:bg-accent checked:ring-0',
  'enabled:checked:hover:[background-image:linear-gradient(var(--glow-on-accent-hover),var(--glow-on-accent-hover))]',
  'checked:data-[force-state=hover]:[background-image:linear-gradient(var(--glow-on-accent-hover),var(--glow-on-accent-hover))]',
  'enabled:checked:active:[background-image:linear-gradient(var(--glow-on-accent-pressed),var(--glow-on-accent-pressed))]',
  'checked:data-[force-state=pressed]:[background-image:linear-gradient(var(--glow-on-accent-pressed),var(--glow-on-accent-pressed))]',
  'disabled:cursor-not-allowed disabled:ring-line-disabled disabled:checked:bg-muted',
].join(' ');

const INPUT_MARK_FOCUS_CLASS =
  'focus-visible:shadow-field-focus focus-visible:ring-fg-secondary';

const INPUT_MARK_INERT_CLASS =
  'peer size-4 shrink-0 cursor-not-allowed appearance-none outline-none ring-1 ring-inset ring-line-disabled checked:bg-muted checked:ring-0';

const CHECKBOX_MIXED_CLASS =
  'indeterminate:bg-accent indeterminate:ring-0 enabled:indeterminate:hover:[background-image:linear-gradient(var(--glow-on-accent-hover),var(--glow-on-accent-hover))] disabled:indeterminate:bg-muted';
const CHECKBOX_MIXED_INERT_CLASS =
  'indeterminate:bg-muted indeterminate:ring-0';

const MARK_REVEAL_CLASS: Record<ChoiceKind, string> = {
  checkbox: 'peer-checked:opacity-100 peer-indeterminate:opacity-100',
  radio: 'peer-checked:opacity-100',
};

const MARK_OFF =
  'ring-1 ring-inset ring-fg-quaternary group-hover/choice-row:ring-fg-tertiary data-[force-state=hover]:ring-fg-tertiary data-[force-state=pressed]:ring-fg-secondary';
const MARK_ON =
  'bg-accent group-hover/choice-row:[background-image:linear-gradient(var(--glow-on-accent-hover),var(--glow-on-accent-hover))] data-[force-state=hover]:[background-image:linear-gradient(var(--glow-on-accent-hover),var(--glow-on-accent-hover))] data-[force-state=pressed]:[background-image:linear-gradient(var(--glow-on-accent-pressed),var(--glow-on-accent-pressed))]';
const MARK_DISABLED_OFF = 'ring-1 ring-inset ring-line-disabled';
const MARK_DISABLED_ON = 'bg-muted';

type Glyph = 'check' | 'dash' | 'dot';

function glyphFor(kind: ChoiceKind, indeterminate: boolean): Glyph {
  if (kind === 'radio') return 'dot';
  return indeterminate ? 'dash' : 'check';
}

function GlyphMark({
  glyph,
  disabled,
}: {
  readonly glyph: Glyph;
  readonly disabled: boolean;
}): JSX.Element {
  if (glyph === 'check') {
    return (
      <span
        className={`flex scale-85 ${disabled ? 'fg-disabled' : 'fg-emphasis'}`}
        data-choice-glyph="check"
      >
        <CheckIcon size="xs" exactSize drawnStrokeWidth={2 / 0.85} />
      </span>
    );
  }
  const fill = disabled ? 'bg-fg-disabled' : 'bg-fg-emphasis';
  return glyph === 'dot' ? (
    <span
      data-choice-glyph="dot"
      className={`block size-1.5 rounded-full ${fill}`}
    />
  ) : (
    <span
      data-choice-glyph="dash"
      className={`block h-0.5 w-2 rounded-full ${fill}`}
    />
  );
}

export interface ChoiceMarkProps {
  kind: ChoiceKind;
  checked: boolean;
  indeterminate?: boolean;
  disabled?: boolean;
  forceState?: ChoiceForcedState;
  className?: string;
}

export function ChoiceMark({
  kind,
  checked,
  indeterminate = false,
  disabled = false,
  forceState,
  className = '',
}: ChoiceMarkProps): JSX.Element {
  const on = checked || indeterminate;
  const surface = disabled
    ? on
      ? MARK_DISABLED_ON
      : MARK_DISABLED_OFF
    : on
      ? MARK_ON
      : MARK_OFF;
  return (
    <span
      aria-hidden="true"
      data-force-state={forceState}
      className={`flex size-4 shrink-0 items-center justify-center ${SHAPE[kind]} ${surface} ${className}`}
    >
      {on ? (
        <GlyphMark glyph={glyphFor(kind, indeterminate)} disabled={disabled} />
      ) : null}
    </span>
  );
}

export type CheckboxProps = Omit<
  InputHTMLAttributes<HTMLInputElement>,
  'type'
> & {
  readonly indeterminate?: boolean;
  readonly forceState?: ChoiceForcedState;
};

function assignRef(
  ref: ForwardedRef<HTMLInputElement>,
  element: HTMLInputElement | null,
): void {
  if (typeof ref === 'function') ref(element);
  else if (ref) ref.current = element;
}

function ChoiceInput({
  kind,
  props: {
    checked,
    indeterminate = false,
    forceState,
    disabled,
    className = '',
    ...props
  },
  forwardedRef,
  inert = false,
  rowFocus = false,
}: {
  readonly kind: ChoiceKind;
  readonly props: CheckboxProps;
  readonly forwardedRef: ForwardedRef<HTMLInputElement>;
  readonly inert?: boolean;
  readonly rowFocus?: boolean;
}): JSX.Element {
  const inputRef = useRef<HTMLInputElement | null>(null);
  const mixed = kind === 'checkbox' && indeterminate;
  useLayoutEffect(() => {
    if (mixed && inputRef.current) inputRef.current.indeterminate = true;
  });
  useLayoutEffect(() => {
    if (!mixed && inputRef.current) inputRef.current.indeterminate = false;
  }, [mixed]);
  return (
    <span className={`relative flex size-4 shrink-0 ${className}`}>
      <input
        ref={(element) => {
          inputRef.current = element;
          assignRef(forwardedRef, element);
        }}
        type={kind}
        checked={checked}
        disabled={disabled}
        data-force-state={forceState}
        className={[
          inert ? INPUT_MARK_INERT_CLASS : INPUT_MARK_CLASS,
          rowFocus ? '' : INPUT_MARK_FOCUS_CLASS,
          SHAPE[kind],
          kind === 'checkbox'
            ? inert
              ? CHECKBOX_MIXED_INERT_CLASS
              : CHECKBOX_MIXED_CLASS
            : '',
        ]
          .filter((part) => part !== '')
          .join(' ')}
        {...props}
      />
      <span
        aria-hidden="true"
        className={`pointer-events-none absolute inset-0 flex items-center justify-center opacity-0 ${MARK_REVEAL_CLASS[kind]}`}
      >
        <GlyphMark
          glyph={glyphFor(kind, mixed)}
          disabled={disabled === true || inert}
        />
      </span>
    </span>
  );
}

export const Checkbox = forwardRef<HTMLInputElement, CheckboxProps>(
  function Checkbox(props, ref): JSX.Element {
    return <ChoiceInput kind="checkbox" props={props} forwardedRef={ref} />;
  },
);

Checkbox.displayName = 'Checkbox';

export type RadioProps = Omit<CheckboxProps, 'indeterminate'>;

export const Radio = forwardRef<HTMLInputElement, RadioProps>(
  function Radio(props, ref): JSX.Element {
    return <ChoiceInput kind="radio" props={props} forwardedRef={ref} />;
  },
);

Radio.displayName = 'Radio';

export type ChoiceFieldProps = CheckboxProps & {
  readonly kind?: ChoiceKind;
  readonly label: ReactNode;
  readonly description?: ReactNode;
  readonly trailing?: ReactNode;
  readonly layout?: ChoiceFieldLayout;
  readonly end?: ReactNode;
  readonly focusableWhenDisabled?: boolean;
  readonly leading?: ReactNode;
  readonly markPosition?: 'start' | 'end';
};

export type ChoiceFieldLayout = 'inline' | 'row';

const FIELD_LAYOUT_CLASS: Record<ChoiceFieldLayout, string> = {
  inline: '',
  row: 'min-h-9 w-full min-w-0 px-2 py-2 pointer-coarse:min-h-11 pointer-coarse:py-3',
};

const LIST_ROW_CLASS =
  'flex w-full min-w-0 items-center gap-3 text-left text-s fg-primary transition-colors first:rounded-t-lg last:rounded-b-lg pointer-coarse:min-h-11 has-[:focus-visible]:bg-subtle has-[:focus-visible]:outline-2 has-[:focus-visible]:-outline-offset-2 has-[:focus-visible]:outline-line-focus';
const LIST_ROW_ENABLED_CLASS =
  'cursor-pointer hover:bg-subtle has-[input:disabled]:cursor-not-allowed has-[input:disabled]:opacity-60 has-[input:disabled]:hover:bg-transparent';
const LIST_ROW_DISABLED_CLASS = 'cursor-not-allowed opacity-60';

function revealFocusedRow(event: FocusEvent<HTMLLabelElement>): void {
  if (event.target.matches(':focus-visible')) {
    event.currentTarget.scrollIntoView({ block: 'nearest' });
  }
}

function pressLikeRow(
  own: KeyboardEventHandler<HTMLInputElement> | undefined,
  enterClicks: boolean,
  repressChosen: boolean,
): KeyboardEventHandler<HTMLInputElement> {
  return (event: KeyboardEvent<HTMLInputElement>): void => {
    own?.(event);
    if (event.defaultPrevented) return;
    const chosenRepress = repressChosen && event.currentTarget.checked;
    const press =
      (event.key === 'Enter' && (enterClicks || chosenRepress)) ||
      (event.key === ' ' && chosenRepress);
    if (!press) return;
    event.preventDefault();
    event.currentTarget.click();
  };
}

function preventToggle(event: MouseEvent<HTMLInputElement>): void {
  event.preventDefault();
}

export const ChoiceField = forwardRef<HTMLInputElement, ChoiceFieldProps>(
  function ChoiceField(
    {
      kind = 'checkbox',
      label,
      description,
      trailing,
      layout = 'inline',
      end,
      className = '',
      disabled,
      indeterminate,
      focusableWhenDisabled = false,
      leading,
      markPosition = 'start',
      ...props
    },
    ref,
  ): JSX.Element {
    const list = useContext(ChoiceListContext);
    const generatedId = useId();
    const inputId = props.id ?? generatedId;
    const inListRow =
      list !== null && layout === 'row' && trailing === undefined;
    const inert = focusableWhenDisabled && disabled === true;
    const inputProps: CheckboxProps = {
      ...props,
      id: inputId,
      name: kind === 'radio' ? (props.name ?? list?.radioName) : props.name,
      onKeyDown: pressLikeRow(
        props.onKeyDown,
        inListRow && !inert,
        kind === 'radio' && props.onClick !== undefined,
      ),
      ...(inert
        ? {
            'aria-disabled': true,
            readOnly: true,
            onChange: undefined,
            onClick: preventToggle,
          }
        : { disabled }),
      ...(kind === 'checkbox' ? { indeterminate } : {}),
    };
    const cursorClass = disabled ? 'cursor-not-allowed' : 'cursor-pointer';
    const toneClass = disabled ? 'fg-disabled' : 'fg-primary';
    const mark = (
      <span className="flex h-5 shrink-0 items-center">
        <ChoiceInput
          kind={kind}
          props={inputProps}
          forwardedRef={ref}
          inert={inert}
          rowFocus={inListRow}
        />
      </span>
    );
    const descriptionLine = description ? (
      <span className="block text-xs text-pretty fg-secondary">
        {description}
      </span>
    ) : null;
    if (inListRow) {
      const insets =
        markPosition === 'end' && leading ? 'py-3 pr-5 pl-3' : 'px-3 py-2';
      return (
        <label
          className={`${LIST_ROW_CLASS} ${insets} ${disabled ? LIST_ROW_DISABLED_CLASS : LIST_ROW_ENABLED_CLASS} ${className}`}
          onFocus={revealFocusedRow}
        >
          {markPosition === 'start' && mark}
          {leading}
          <span className="min-w-0 flex-1">
            {label}
            {descriptionLine}
          </span>
          {end ? (
            <span className="shrink-0 text-xs fg-secondary">{end}</span>
          ) : null}
          {markPosition === 'end' && mark}
        </label>
      );
    }
    if (trailing === undefined) {
      return (
        <label
          className={`flex items-start gap-2 text-s ${FIELD_LAYOUT_CLASS[layout]} ${cursorClass} ${toneClass} ${className}`}
        >
          {mark}
          <span className="flex min-w-0 flex-col gap-0.5">
            <span>{label}</span>
            {descriptionLine}
          </span>
          {end}
        </label>
      );
    }
    return (
      <div
        className={`flex items-start text-s ${FIELD_LAYOUT_CLASS[layout]} ${toneClass} ${className}`}
      >
        <label htmlFor={inputId} className={`pr-2 ${cursorClass}`}>
          {mark}
        </label>
        <span className="min-w-0 text-pretty">
          <label htmlFor={inputId} className={cursorClass}>
            {label}
          </label>{' '}
          <span data-choice-field-trailing="">{trailing}</span>
          {descriptionLine ? (
            <label htmlFor={inputId} className={cursorClass}>
              {descriptionLine}
            </label>
          ) : null}
        </span>
        {end}
      </div>
    );
  },
);

ChoiceField.displayName = 'ChoiceField';
