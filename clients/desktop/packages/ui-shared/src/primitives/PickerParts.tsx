'use client';

import {
  forwardRef,
  type ButtonHTMLAttributes,
  type HTMLAttributes,
  type InputHTMLAttributes,
  type ComponentPropsWithoutRef,
  type JSX,
  type ReactNode,
} from 'react';
import {
  CheckIcon,
  ChevronDownMediumIcon,
  CloseIcon,
  SearchIcon,
} from '../icons/AppIcons';
import { Button } from './Button';
import {
  COARSE_HIT_AREA_CLASS,
  DROPDOWN_FIELD_EDGE_CLASS,
} from './control-button-shared';
import { useContextMenuPlacement } from './context-menu-placement';
import { OverlayScrollArea } from './OverlayScrollArea';
import { SKELETON_KEEP } from './Skeleton';

export type PickerTriggerVariant = 'capsule' | 'field';

export interface PickerTriggerProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: PickerTriggerVariant;
  size?: 'default' | 'compact' | 'page' | 'composer';
  mono?: boolean;
  tone?: 'default' | 'secondary' | 'selected';
  labelOnly?: boolean;
  textLead?: boolean;
  textTrail?: boolean;
  wrapperHover?: boolean;
  unavailable?: boolean;
  coarsePointerTarget?: boolean;
}

const COMPOSER_PICKER_FIELD = 'h-10 bg-base px-3';

export function ComposerPickerPlaceholder({
  children,
  testId,
}: {
  readonly children: ReactNode;
  readonly testId: string;
}): JSX.Element {
  return (
    <span
      data-testid={testId}
      className={`flex min-w-0 max-w-64 items-center text-left opacity-40 fg-primary ${COMPOSER_PICKER_FIELD} ${PICKER_TRIGGER_SHELLS.field}`}
    >
      {children}
    </span>
  );
}

const PICKER_TRIGGER_WRAPPER_HOVERS: Record<PickerTriggerVariant, string> = {
  capsule:
    ' enabled:group-hover/picker-trigger:bg-subtle enabled:group-hover/picker-trigger:fg-primary',
  field: '',
};

const PICKER_TRIGGER_SELECTED_CAPSULE_SHELL =
  'gap-1 rounded-full border-0 bg-muted px-2.5 transition-colors hover:bg-muted hover:fg-primary';

const PICKER_TRIGGER_SHELLS: Record<PickerTriggerVariant, string> = {
  capsule:
    'gap-1 rounded-full border-0 bg-transparent px-2.5 transition-colors hover:bg-subtle hover:fg-primary disabled:hover:bg-transparent disabled:hover:fg-secondary',
  field: `gap-2 rounded-row text-s ${DROPDOWN_FIELD_EDGE_CLASS}`,
};

const PICKER_TRIGGER_HEIGHTS: Record<
  NonNullable<PickerTriggerProps['size']>,
  string
> = {
  default: 'h-8 text-xs pointer-coarse:min-h-11',
  compact: 'h-7 text-xs pointer-coarse:min-h-11',
  page: 'h-7 pl-3 pr-2 text-xs aria-expanded:bg-subtle pointer-coarse:min-h-11',
  composer: 'h-10 text-xs',
};

const PICKER_TRIGGER_FOCUS: Record<PickerTriggerVariant, string> = {
  capsule: 'focus-ring disabled:cursor-not-allowed disabled:opacity-40',
  field: '',
};

const PICKER_TRIGGER_INKS: Record<PickerTriggerVariant, string> = {
  capsule: 'fg-secondary',
  field: 'fg-primary',
};

export const PickerTrigger = forwardRef<HTMLButtonElement, PickerTriggerProps>(
  function PickerTrigger(
    {
      className = '',
      type = 'button',
      variant = 'capsule',
      size = 'default',
      mono = false,
      tone = 'default',
      labelOnly = false,
      textLead = false,
      textTrail = false,
      wrapperHover = false,
      unavailable = false,
      coarsePointerTarget = false,
      ...props
    },
    ref,
  ): JSX.Element {
    return (
      <button
        {...props}
        ref={ref}
        type={type}
        aria-disabled={unavailable || props['aria-disabled']}
        className={`${PICKER_TRIGGER_FOCUS[variant]}${coarsePointerTarget ? ` ${COARSE_HIT_AREA_CLASS}` : ''}${unavailable ? ' cursor-not-allowed opacity-40' : ''} flex min-w-0 items-center text-left ${variant === 'capsule' ? PICKER_TRIGGER_HEIGHTS[size] : size === 'composer' ? COMPOSER_PICKER_FIELD : 'h-8 bg-transparent px-2'} ${tone === 'selected' && variant === 'capsule' ? PICKER_TRIGGER_SELECTED_CAPSULE_SHELL : PICKER_TRIGGER_SHELLS[variant]}${
          variant !== 'capsule' || size === 'page'
            ? ''
            : labelOnly
              ? ' pl-3.5'
              : textLead
                ? ' pl-3'
                : ''
        }${variant === 'capsule' && size !== 'page' && textTrail ? ' pr-3' : ''}${wrapperHover ? PICKER_TRIGGER_WRAPPER_HOVERS[variant] : ''} ${tone === 'secondary' ? 'fg-secondary' : tone === 'selected' ? 'fg-secondary' : PICKER_TRIGGER_INKS[variant]}${mono ? ' font-mono' : ''} ${className}`}
      />
    );
  },
);

PickerTrigger.displayName = 'PickerTrigger';

const PICKER_TRIGGER_CHEVRON_INKS: Record<PickerTriggerVariant, string> = {
  capsule: 'fg-quaternary',
  field: 'fg-tertiary',
};

export function PickerTriggerChevron({
  open,
  variant = 'capsule',
  className = '',
}: {
  readonly open: boolean;
  readonly variant?: PickerTriggerVariant;
  readonly className?: string;
}): JSX.Element {
  return (
    <ChevronDownMediumIcon
      size="sm"
      className={`shrink-0 transition-transform ${PICKER_TRIGGER_CHEVRON_INKS[variant]} ${
        open ? 'rotate-180' : ''
      } ${className}`}
      aria-hidden="true"
    />
  );
}

export const PickerSearchHeader = forwardRef<
  HTMLDivElement,
  HTMLAttributes<HTMLDivElement>
>(function PickerSearchHeader({ className = '', ...props }, ref): JSX.Element {
  return (
    <div
      {...props}
      ref={ref}
      className={`canopy-picker-menu-search -mx-1 shrink-0 border-b px-1 pt-1 pb-1 ${className}`}
    />
  );
});

PickerSearchHeader.displayName = 'PickerSearchHeader';

function usePickerTextClassName(): 'text-xs' | 'text-s' {
  return useContextMenuPlacement() === 'cursor' ? 'text-xs' : 'text-s';
}

export const PickerSearchInput = forwardRef<
  HTMLInputElement,
  InputHTMLAttributes<HTMLInputElement> & {
    onClear?: () => void;
  }
>(function PickerSearchInput(
  { className = '', type = 'text', onClear, ...props },
  ref,
): JSX.Element {
  const textClassName = usePickerTextClassName();
  return (
    <div
      className="canopy-picker-menu-search-field flex h-8 w-full min-w-0 items-center gap-2 rounded-md px-2"
      onMouseDown={(event): void => {
        const input = event.currentTarget.querySelector('input');
        if (
          !input ||
          event.target === input ||
          (event.target instanceof Element && event.target.closest('button'))
        ) {
          return;
        }
        event.preventDefault();
        input.focus();
      }}
    >
      <span
        aria-hidden="true"
        className="canopy-picker-menu-search-icon inline-flex h-4 w-4 shrink-0 items-center justify-center fg-quaternary [&>svg]:!h-4 [&>svg]:!w-4"
      >
        <SearchIcon />
      </span>
      <input
        spellCheck={false}
        autoComplete="off"
        data-1p-ignore=""
        {...props}
        ref={ref}
        type={type}
        className={`min-w-0 flex-1 border-0 bg-transparent ${textClassName} pointer-coarse:text-m outline-none fg-primary placeholder:fg-tertiary ${className}`}
      />
      {onClear && props.value ? (
        <Button
          type="button"
          variant="ghost"
          size="sm"
          iconOnly
          className="-mr-2"
          aria-label="Clear search"
          onMouseDown={(event): void => event.preventDefault()}
          onClick={(event): void => {
            const input = event.currentTarget
              .closest('.canopy-picker-menu-search-field')
              ?.querySelector('input');
            onClear();
            input?.focus();
          }}
        >
          <CloseIcon size="sm" />
        </Button>
      ) : null}
    </div>
  );
});

PickerSearchInput.displayName = 'PickerSearchInput';

export function menuSearchKeyHandler(
  itemSelector: string,
): (event: React.KeyboardEvent<HTMLInputElement>) => void {
  return (event): void => {
    if (event.nativeEvent.isComposing) {
      event.stopPropagation();
      return;
    }
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      const rows = event.currentTarget
        .closest('[role="menu"]')
        ?.querySelectorAll<HTMLElement>(itemSelector);
      const row =
        event.key === 'ArrowDown' ? rows?.[0] : rows?.[rows.length - 1];
      event.preventDefault();
      event.stopPropagation();
      row?.focus();
      row?.scrollIntoView?.({ block: 'nearest' });
    } else if (event.key === 'Enter') {
      const row =
        event.currentTarget.value.trim() === ''
          ? null
          : event.currentTarget
              .closest('[role="menu"]')
              ?.querySelector<HTMLElement>(itemSelector);
      event.stopPropagation();
      if (row) {
        event.preventDefault();
        row.click();
      }
    } else if (event.key !== 'Escape' && event.key !== 'Tab') {
      event.stopPropagation();
    }
  };
}

export const MenuSearchInput = forwardRef<
  HTMLInputElement,
  Omit<ComponentPropsWithoutRef<typeof PickerSearchInput>, 'onKeyDown'> & {
    readonly itemSelector: string;
  }
>(function MenuSearchInput({ itemSelector, ...props }, ref): JSX.Element {
  return (
    <PickerSearchInput
      {...props}
      ref={ref}
      onKeyDown={menuSearchKeyHandler(itemSelector)}
    />
  );
});

export const PickerTabList = forwardRef<
  HTMLDivElement,
  HTMLAttributes<HTMLDivElement>
>(function PickerTabList(
  { className = '', role = 'tablist', ...props },
  ref,
): JSX.Element {
  return (
    <div
      {...props}
      ref={ref}
      role={role}
      className={`canopy-picker-menu-tabs focus-rings-inset -mx-1 shrink-0 border-b px-1 ${className}`}
    />
  );
});

PickerTabList.displayName = 'PickerTabList';

export interface PickerTabProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  active?: boolean;
  highlighted?: boolean;
}

export const PickerTab = forwardRef<HTMLButtonElement, PickerTabProps>(
  function PickerTab(
    {
      active = false,
      highlighted = false,
      className = '',
      type = 'button',
      ...props
    },
    ref,
  ): JSX.Element {
    return (
      <button
        {...props}
        ref={ref}
        type={type}
        data-active={active || undefined}
        data-highlighted={highlighted || undefined}
        className={`canopy-picker-menu-tab focus-ring relative inline-flex h-8 pointer-coarse:h-11 min-w-0 shrink-0 rounded-md items-center justify-center whitespace-nowrap px-2 text-xs font-normal transition-colors ${
          active ? 'fg-primary' : 'fg-secondary hover:fg-primary'
        }${highlighted ? ' outline outline-1 outline-[var(--line-accent)]' : ''} ${className}`}
      />
    );
  },
);

PickerTab.displayName = 'PickerTab';

const HOSTED_PICKER_LIST_CLASS_NAMES = {
  palette: 'p-2',
  'grouped-files': 'py-1',
} as const;

type PickerListProps = HTMLAttributes<HTMLDivElement> & {
  edges?: 'both' | 'right';
  edgeFadeSize?: number;
  clearRail?: boolean;
  presentation?:
    | keyof typeof HOSTED_PICKER_LIST_CLASS_NAMES
    | 'bounded-options'
    | 'scrolling-tabs';
};

export const PickerList = forwardRef<HTMLDivElement, PickerListProps>(
  function PickerList(
    {
      className = '',
      role = 'listbox',
      edges = 'both',
      edgeFadeSize = 0,
      clearRail = false,
      presentation,
      children,
      ...props
    },
    ref,
  ): JSX.Element {
    if (presentation === 'bounded-options') {
      return (
        <OverlayScrollArea
          viewportRef={ref}
          viewportProps={{ ...props, role }}
          viewportClassName={`max-h-40 ${className}`}
          contentClassName="grid grid-cols-1 content-start gap-1"
        >
          {children}
        </OverlayScrollArea>
      );
    }
    if (presentation === 'scrolling-tabs') {
      return (
        <OverlayScrollArea
          viewportRef={ref}
          viewportProps={{ ...props, role }}
          viewportClassName={className}
          railClassName="-right-1"
        >
          <div className="canopy-panel-tab-list-rows">{children}</div>
        </OverlayScrollArea>
      );
    }
    if (presentation) {
      return (
        <div
          {...props}
          ref={ref}
          role={role}
          className={`${HOSTED_PICKER_LIST_CLASS_NAMES[presentation]} ${className}`}
        >
          {children}
        </div>
      );
    }
    return (
      <OverlayScrollArea
        className={
          edges === 'both' ? '-mx-1 min-h-0 flex-1' : '-mr-1 min-h-0 flex-1'
        }
        edgeFadeSize={edgeFadeSize}
        viewport="pickerList"
        contentInset
        viewportRef={ref}
        viewportProps={{ ...props, role }}
        viewportClassName={
          clearRail
            ? `overflow-x-hidden px-4 py-1 ${className}`
            : `overflow-x-hidden ${className}`
        }
        contentClassName="px-1"
        railClassName="right-1"
        thumbEndInset={8}
      >
        {children}
      </OverlayScrollArea>
    );
  },
);

PickerList.displayName = 'PickerList';

export type PickerOptionTone = 'primary' | 'secondary' | 'accent';

export interface PickerOptionProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  active?: boolean;
  activeTone?: 'neutral' | 'accent';
  selected?: boolean;
  tone?: PickerOptionTone;
  unavailable?: boolean;
  trailingControl?: boolean;
  trailingSlots?: PickerOptionTrailingSlots;
  rowHoverSurface?: boolean;
}

export type PickerOptionTrailingSlots =
  | 'none'
  | 'one'
  | 'two'
  | 'one-on-row-hover'
  | 'two-on-row-hover';

const TRAILING_SLOT_CLASS_NAMES: Record<PickerOptionTrailingSlots, string> = {
  none: '',
  one: ' pr-9',
  two: ' pr-16.5',
  'one-on-row-hover':
    ' pr-2 group-hover/model-row:pr-9 group-focus-within/model-row:pr-9 [@media(hover:none)]:pr-9',
  'two-on-row-hover':
    ' pr-9 group-hover/model-row:pr-16.5 group-focus-within/model-row:pr-16.5 [@media(hover:none)]:pr-16.5',
};

const OPTION_TONE_CLASS_NAMES: Record<PickerOptionTone, string> = {
  primary: 'fg-primary',
  secondary: 'fg-secondary',
  accent: 'fg-accent',
};

const OPTION_UNAVAILABLE_CLASS_NAME =
  'cursor-not-allowed fg-secondary opacity-50 hover:bg-transparent focus-visible:bg-transparent';

export const PickerOption = forwardRef<HTMLButtonElement, PickerOptionProps>(
  function PickerOption(
    {
      active = false,
      activeTone = 'neutral',
      className = '',
      selected = false,
      tone = 'primary',
      unavailable = false,
      trailingControl = false,
      trailingSlots = 'none',
      rowHoverSurface = false,
      type = 'button',
      ...props
    },
    ref,
  ): JSX.Element {
    const textClassName = usePickerTextClassName();
    const accentActive = active && !selected && activeTone === 'accent';
    const interactionClassName = accentActive
      ? 'bg-accent-subtle fg-accent-strong hover:bg-accent-subtle focus-visible:bg-accent-subtle'
      : 'hover:bg-subtle focus-visible:bg-subtle';
    return (
      <button
        {...props}
        ref={ref}
        type={type}
        data-active={active || undefined}
        data-selected={selected ? 'true' : undefined}
        data-tone={tone === 'primary' ? undefined : tone}
        className={`canopy-picker-menu-option group/picker-option focus-ring flex min-h-8 pointer-coarse:min-h-11 w-full min-w-0 items-center gap-2 rounded-md px-2 py-2 text-left ${textClassName} font-normal transition-colors ${interactionClassName} disabled:cursor-not-allowed disabled:fg-quaternary disabled:opacity-100 disabled:hover:bg-transparent ${
          accentActive
            ? unavailable
              ? 'cursor-not-allowed opacity-50'
              : ''
            : unavailable
              ? OPTION_UNAVAILABLE_CLASS_NAME
              : OPTION_TONE_CLASS_NAMES[tone]
        }${trailingControl ? ' pr-10' : ''}${TRAILING_SLOT_CLASS_NAMES[trailingSlots]}${
          rowHoverSurface ? ' group-hover/model-row:bg-subtle' : ''
        } ${active && !selected && !accentActive ? 'bg-subtle' : ''} ${className}`}
      />
    );
  },
);

PickerOption.displayName = 'PickerOption';

export type PickerOptionLeadingTone =
  | 'quaternary'
  | 'tertiary'
  | 'secondary'
  | 'primary'
  | 'accent';

const LEADING_TONE_CLASS_NAMES: Record<PickerOptionLeadingTone, string> = {
  quaternary: 'fg-quaternary',
  tertiary: 'fg-tertiary',
  secondary: 'fg-secondary',
  primary: 'fg-primary',
  accent: 'fg-accent',
};

const FOLLOWS_ROW_CLASS_NAME =
  'group-data-[tone=accent]/picker-option:fg-accent group-disabled/picker-option:fg-quaternary';

export interface PickerOptionLeadingProps extends HTMLAttributes<HTMLSpanElement> {
  tone?: PickerOptionLeadingTone;
}

export function PickerOptionLeading({
  className = '',
  tone = 'tertiary',
  ...props
}: PickerOptionLeadingProps): JSX.Element {
  return (
    <span
      {...props}
      aria-hidden="true"
      className={`inline-flex h-4 w-4 shrink-0 items-center justify-center [&>svg]:!h-4 [&>svg]:!w-4 ${LEADING_TONE_CLASS_NAMES[tone]} ${FOLLOWS_ROW_CLASS_NAME} ${className}`}
    />
  );
}

export function PickerOptionContent({
  className = '',
  ...props
}: HTMLAttributes<HTMLSpanElement>): JSX.Element {
  return (
    <span
      {...props}
      className={`flex min-w-0 flex-1 flex-col justify-center gap-1 truncate ${className}`}
    />
  );
}

export interface PickerOptionLabelProps extends HTMLAttributes<HTMLSpanElement> {
  tone?: 'inherit' | 'quiet';
  readonly meta?: ReactNode;
}

export function PickerOptionLabel({
  className = '',
  tone = 'inherit',
  meta,
  ...props
}: PickerOptionLabelProps): JSX.Element {
  const textClassName = usePickerTextClassName();
  const labelClassName = `canopy-picker-menu-option-label block truncate ${textClassName} leading-4${tone === 'quiet' ? ' fg-primary/80' : ''} ${className}`;
  if (meta == null || typeof meta === 'boolean' || meta === '') {
    return <span {...props} className={labelClassName} />;
  }
  return (
    <span {...props} className={labelClassName}>
      {props.children}
      <span className="pl-2 fg-secondary empty:pl-0">{meta}</span>
    </span>
  );
}

export function PickerOptionDescription({
  className = '',
  ...props
}: HTMLAttributes<HTMLSpanElement>): JSX.Element {
  return (
    <span
      {...props}
      className={`block truncate text-2xs leading-3 fg-tertiary group-disabled/picker-option:fg-quaternary ${className}`}
    />
  );
}

export interface PickerOptionTrailingProps extends HTMLAttributes<HTMLSpanElement> {
  tone?: 'quaternary' | 'tertiary';
  interactive?: boolean;
}

export function PickerOptionTrailing({
  className = '',
  tone = 'quaternary',
  interactive = false,
  ...props
}: PickerOptionTrailingProps): JSX.Element {
  return (
    <span
      {...props}
      className={`canopy-picker-menu-option-trailing inline-flex min-w-0 shrink-0 items-center justify-end text-2xs tabular-nums [&>svg]:!h-4 [&>svg]:!w-4 ${
        tone === 'tertiary' ? 'fg-tertiary' : 'fg-quaternary'
      }${interactive ? ' hover:fg-secondary' : ''} ${className}`}
    />
  );
}

export function PickerOptionCheck({
  selected,
  reserveSpace = false,
  className = '',
}: {
  readonly selected: boolean;
  readonly reserveSpace?: boolean;
  readonly className?: string;
}): JSX.Element | null {
  if (!selected && !reserveSpace) {
    return null;
  }

  return (
    <span
      aria-hidden="true"
      data-picker-selected-check={selected ? 'true' : 'false'}
      className={`inline-flex h-4 w-4 shrink-0 items-center justify-center fg-primary ${className}`}
    >
      {selected ? <CheckIcon size="sm" /> : null}
    </span>
  );
}

export function PickerSectionLabel({
  className = '',
  ...props
}: HTMLAttributes<HTMLDivElement>): JSX.Element {
  return (
    <div
      {...props}
      className={`canopy-picker-menu-section-label flex items-center px-2 py-1 text-xs font-normal normal-case fg-tertiary ${className}`}
    />
  );
}

export const PickerSection = forwardRef<
  HTMLDivElement,
  HTMLAttributes<HTMLDivElement>
>(function PickerSection({ className = '', ...props }, ref): JSX.Element {
  return (
    <div
      {...props}
      ref={ref}
      className={`canopy-picker-menu-section relative -mx-1 px-1 pt-2 before:pointer-events-none before:absolute before:inset-x-0 before:top-1 before:h-[var(--border-hairline)] before:bg-line-base ${className}`}
    />
  );
});

PickerSection.displayName = 'PickerSection';

export const PickerFooter = forwardRef<
  HTMLDivElement,
  HTMLAttributes<HTMLDivElement>
>(function PickerFooter({ className = '', ...props }, ref): JSX.Element {
  return (
    <div
      {...props}
      ref={ref}
      className={`canopy-picker-menu-footer -mx-1 shrink-0 border-t px-1 pt-1 pb-1 ${className}`}
    />
  );
});

PickerFooter.displayName = 'PickerFooter';

export function PickerState({
  className = '',
  ...props
}: HTMLAttributes<HTMLDivElement>): JSX.Element {
  return (
    <div
      {...props}
      className={`flex min-h-8 items-center px-2 py-2 text-xs leading-snug text-pretty fg-tertiary ${className}`}
    />
  );
}

export type PickerSampleLabelWidth = 20 | 22 | 24 | 28 | 32 | 34 | 36 | 40;

const SAMPLE_LABELS: Record<PickerSampleLabelWidth, string> = {
  20: 'Release notes',
  22: 'Sample option',
  24: 'Another option',
  28: 'Fix the login form',
  32: 'Update the setup guide',
  34: 'Refresh the sidebar list',
  36: 'Stabilize the checkout test',
  40: 'Move billing to the new page',
};

const SKELETON_LABEL_WIDTHS = [
  32, 24, 40, 28, 36, 20,
] as const satisfies readonly PickerSampleLabelWidth[];

export function PickerSampleOption({
  labelWidth,
  leading = true,
}: {
  readonly labelWidth: PickerSampleLabelWidth;
  readonly leading?: boolean;
}): JSX.Element {
  return (
    <PickerOption tabIndex={-1}>
      {leading ? <PickerOptionLeading {...SKELETON_KEEP} /> : null}
      <PickerOptionContent>
        <PickerOptionLabel>{SAMPLE_LABELS[labelWidth]}</PickerOptionLabel>
      </PickerOptionContent>
    </PickerOption>
  );
}

export interface PickerSampleOptionsProps {
  readonly rows?: number;
  readonly leading?: boolean;
}

export function PickerSampleOptions({
  rows = 6,
  leading = true,
}: PickerSampleOptionsProps): JSX.Element {
  return (
    <div className="flex flex-col">
      {Array.from({ length: rows }, (_, index) => (
        <PickerSampleOption
          key={index}
          leading={leading}
          labelWidth={
            SKELETON_LABEL_WIDTHS[index % SKELETON_LABEL_WIDTHS.length] ?? 32
          }
        />
      ))}
    </div>
  );
}
