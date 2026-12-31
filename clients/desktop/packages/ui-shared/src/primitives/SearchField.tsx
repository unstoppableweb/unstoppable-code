'use client';

import {
  forwardRef,
  useCallback,
  useEffect,
  useRef,
  type ButtonHTMLAttributes,
  type InputHTMLAttributes,
  type JSX,
  type KeyboardEvent,
  type ReactNode,
} from 'react';
import { CloseIcon, SearchIcon, SearchXIcon } from '../icons/AppIcons';
import {
  DIALOG_INITIAL_FOCUS_TARGET_EVENT,
  DIALOG_INITIAL_FOCUS_TARGET_SELECTOR,
} from '../lib/dialog-initial-focus';
import { Button, ControlButton } from './Button';
import {
  FIELD_EDGE_CLASS,
  FIELD_FOCUS_WITHIN_CLASS,
} from './control-button-shared';
import {
  FieldButtonNestProvider,
  useFieldButtonNest,
  type FieldButtonNest,
} from './field-button-nest';
import { Kbd, type KbdNest } from './Kbd';
import { EmptyState } from './StatusBlocks';
import { Tooltip } from './Tooltip';

export type SearchFieldSize = 'sm' | 'md' | 'lg' | 'rail';

const FIELD_SIZE_CLASS: Record<SearchFieldSize, string> = {
  sm: `h-7 gap-2 rounded-row pl-2.5 pr-0.5 text-xs pointer-coarse:h-11 pointer-coarse:pr-1.5 ${FIELD_EDGE_CLASS} ${FIELD_FOCUS_WITHIN_CLASS}`,
  md: `h-8 gap-2 rounded-row pl-3 pr-1 text-xs pointer-coarse:h-11 pointer-coarse:pr-1.5 ring-[length:var(--border-hairline)] ring-inset ring-line-base transition-shadow has-[input:focus]:ring-0 ${FIELD_FOCUS_WITHIN_CLASS}`,
  lg: 'h-11 gap-2.5 pl-4 pr-2 text-s',
  rail: `h-8 gap-2.25 rounded-row pl-2.25 pr-1 text-s pointer-coarse:h-11 pointer-coarse:pr-1.5 ${FIELD_EDGE_CLASS} ${FIELD_FOCUS_WITHIN_CLASS}`,
};

const FIELD_FILL_CLASS: Record<SearchFieldSize, string> = {
  sm: 'bg-transparent',
  md: 'bg-subtle',
  lg: 'bg-transparent',
  rail: 'bg-transparent',
};

const CLEAR_ICON_SIZE: Record<SearchFieldSize, number> = {
  sm: 14,
  md: 12,
  lg: 14,
  rail: 14,
};

const BUTTON_NEST: Record<SearchFieldSize, FieldButtonNest> = {
  sm: 'field',
  md: 'field-md',
  lg: 'header',
  rail: 'field-md',
};

const SHORTCUT_NEST: Record<SearchFieldSize, KbdNest | undefined> = {
  sm: 'field',
  md: 'field-md',
  lg: undefined,
  rail: 'field-md',
};

const SHORTCUT_INSET_CLASS: Record<SearchFieldSize, string> = {
  sm: 'pr-0.75 pointer-coarse:pr-1.75',
  md: 'pr-0.75 pointer-coarse:pr-1.75',
  lg: 'pr-1.25',
  rail: 'pr-0.75 pointer-coarse:pr-1.75',
};

export interface SearchFieldProps extends Omit<
  InputHTMLAttributes<HTMLInputElement>,
  | 'size'
  | 'type'
  | 'value'
  | 'defaultValue'
  | 'onChange'
  | 'className'
  | 'aria-label'
  | 'children'
> {
  readonly value: string;
  readonly onValueChange: (value: string) => void;
  readonly 'aria-label': string;
  readonly size?: SearchFieldSize;
  readonly count?: ReactNode;
  readonly trailing?: ReactNode;
  readonly shortcut?: string | readonly string[];
  readonly actions?: ReactNode;
  readonly clearLabel?: string;
  readonly clearTestId?: string;
  readonly 'data-dialog-initial-focus'?: string;
  readonly clearOnEscape?: boolean;
  readonly onEscapeEmpty?: () => void;
  readonly fieldTestId?: string;
  readonly className?: string;
  readonly inputClassName?: string;
  readonly inputType?: 'search' | 'text';
}

export const SearchField = forwardRef<HTMLInputElement, SearchFieldProps>(
  function SearchField(
    {
      value,
      onValueChange,
      size = 'sm',
      count,
      trailing,
      shortcut,
      actions,
      clearLabel = 'Clear search',
      clearTestId,
      'data-dialog-initial-focus': dialogInitialFocus,
      clearOnEscape = true,
      onEscapeEmpty,
      fieldTestId,
      className = '',
      inputClassName = '',
      inputType = 'search',
      onKeyDown,
      disabled,
      ...inputProps
    },
    ref,
  ): JSX.Element {
    const inputRef = useRef<HTMLInputElement | null>(null);
    const setInput = useCallback(
      (node: HTMLInputElement | null): void => {
        inputRef.current = node;
        if (typeof ref === 'function') ref(node);
        else if (ref) ref.current = node;
      },
      [ref],
    );
    const hasValue = value !== '';
    const hasCount = hasValue && count !== undefined && count !== null;
    const hasTrailing = trailing !== undefined && trailing !== null;

    useEffect(() => {
      const input = inputRef.current;
      const EventConstructor = input?.ownerDocument.defaultView?.Event;
      if (
        !input ||
        !EventConstructor ||
        dialogInitialFocus === undefined ||
        !input.matches(DIALOG_INITIAL_FOCUS_TARGET_SELECTOR)
      )
        return;
      input.dispatchEvent(
        new EventConstructor(DIALOG_INITIAL_FOCUS_TARGET_EVENT, {
          bubbles: true,
        }),
      );
    }, [dialogInitialFocus]);

    const handleKeyDown = (event: KeyboardEvent<HTMLInputElement>): void => {
      onKeyDown?.(event);
      if (
        !clearOnEscape ||
        event.defaultPrevented ||
        event.key !== 'Escape' ||
        event.nativeEvent.isComposing ||
        event.keyCode === 229
      ) {
        return;
      }
      if (hasValue) {
        event.preventDefault();
        event.stopPropagation();
        onValueChange('');
        return;
      }
      if (onEscapeEmpty) {
        event.preventDefault();
        onEscapeEmpty();
        return;
      }
      event.currentTarget.blur();
    };

    return (
      <FieldButtonNestProvider value={BUTTON_NEST[size]}>
        <div
          data-search-field={size}
          data-testid={fieldTestId}
          className={`flex min-w-0 cursor-text items-center fg-primary ${FIELD_SIZE_CLASS[size]} ${disabled ? 'cursor-not-allowed bg-disabled fg-disabled' : FIELD_FILL_CLASS[size]} ${className}`}
          onMouseDown={(event): void => {
            const target = event.target;
            if (
              !(target instanceof Element) ||
              target.closest('input, button, a, select, textarea, [tabindex]')
            ) {
              return;
            }
            event.preventDefault();
            inputRef.current?.focus();
          }}
        >
          <SearchIcon
            size="sm"
            aria-hidden="true"
            className="pointer-events-none shrink-0 fg-tertiary"
          />
          <input
            {...inputProps}
            data-dialog-initial-focus={dialogInitialFocus}
            ref={setInput}
            type={inputType}
            value={value}
            disabled={disabled}
            autoComplete="off"
            spellCheck={false}
            data-1p-ignore
            data-lpignore="true"
            onChange={(event): void => onValueChange(event.target.value)}
            onKeyDown={handleKeyDown}
            className={`h-full min-w-0 flex-1 appearance-none truncate bg-transparent pointer-coarse:text-m outline-none placeholder:fg-tertiary disabled:cursor-not-allowed [&::-webkit-search-cancel-button]:appearance-none [&::-webkit-search-decoration]:appearance-none ${inputClassName}`}
          />
          {hasCount ? (
            <span
              className="pointer-events-none shrink-0 whitespace-nowrap text-xs tabular-nums fg-tertiary"
              data-search-field-count=""
            >
              {count}
            </span>
          ) : null}
          {hasTrailing ? (
            <span className="flex shrink-0 items-center">{trailing}</span>
          ) : null}
          {shortcut !== undefined && !hasValue ? (
            <span
              className={`pointer-events-none flex shrink-0 items-center ${SHORTCUT_INSET_CLASS[size]}`}
            >
              <Kbd shortcut={shortcut} nest={SHORTCUT_NEST[size]} aria-hidden />
            </span>
          ) : null}
          {hasValue ? (
            <SearchFieldButton
              tone="ghost"
              icon={
                <CloseIcon
                  size={CLEAR_ICON_SIZE[size]}
                  exactSize={CLEAR_ICON_SIZE[size] === 12}
                  aria-hidden="true"
                />
              }
              aria-label={clearLabel}
              data-testid={clearTestId}
              disabled={disabled}
              onMouseDown={(event): void => event.preventDefault()}
              onClick={(): void => {
                onValueChange('');
                inputRef.current?.focus();
              }}
            />
          ) : null}
          {actions ? (
            <>
              {hasValue ? (
                <span
                  aria-hidden="true"
                  className="h-3.5 w-[var(--border-hairline)] shrink-0 bg-line-base"
                />
              ) : null}
              <span className="flex shrink-0 items-center gap-0.5">
                {actions}
              </span>
            </>
          ) : null}
        </div>
      </FieldButtonNestProvider>
    );
  },
);

SearchField.displayName = 'SearchField';

export interface FieldButtonProps extends Omit<
  ButtonHTMLAttributes<HTMLButtonElement>,
  'className'
> {
  readonly 'aria-label': string;
  readonly icon: ReactNode;
  readonly active?: boolean;
  readonly tone?: 'muted' | 'ghost';
  readonly tooltip?: string;
}

export const FieldButton = forwardRef<HTMLButtonElement, FieldButtonProps>(
  function FieldButton(
    {
      icon,
      active = false,
      tone = 'muted',
      tooltip,
      type = 'button',
      ...props
    },
    ref,
  ): JSX.Element {
    const nest = useFieldButtonNest();
    const expanded =
      props['aria-expanded'] === true || props['aria-expanded'] === 'true';
    return (
      <Tooltip label={tooltip ?? props['aria-label']} suppressed={expanded}>
        <ControlButton
          {...props}
          ref={ref}
          type={type}
          data-field-button={nest}
          data-active={active ? 'true' : undefined}
          presentation="search-field-endcap"
          appearance={{ nest, tone: active ? 'active' : tone }}
        >
          {icon}
        </ControlButton>
      </Tooltip>
    );
  },
);

FieldButton.displayName = 'FieldButton';

export type SearchFieldButtonProps = FieldButtonProps;

export const SearchFieldButton = FieldButton;

export interface SearchEmptyStateProps {
  readonly title: ReactNode;
  readonly actionLabel?: string;
  readonly onAction?: () => void;
  readonly actionTestId?: string;
  readonly testId?: string;
}

export function SearchEmptyState({
  title,
  actionLabel,
  onAction,
  actionTestId,
  testId,
}: SearchEmptyStateProps): JSX.Element {
  return (
    <EmptyState
      testId={testId}
      icon={
        <SearchXIcon size="xl" aria-hidden="true" className="fg-tertiary" />
      }
      title={<span className="text-pretty">{title}</span>}
      titleWeight="normal"
      spacing="relaxed"
      action={
        actionLabel && onAction ? (
          <Button
            variant="secondary"
            size="sm"
            data-testid={actionTestId}
            onClick={onAction}
          >
            {actionLabel}
          </Button>
        ) : undefined
      }
    />
  );
}
