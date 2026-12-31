'use client';

import {
  Fragment,
  forwardRef,
  useRef,
  useState,
  type ButtonHTMLAttributes,
  type JSX,
  type ReactNode,
} from 'react';
import { CheckIcon, ListFilterIcon } from '../icons/AppIcons';
import {
  MenuDivider,
  MenuItem,
  MenuItemIcon,
  MenuLabel,
  MenuRowStyleProvider,
  QUIET_MENU_ROW_STYLE,
} from '../primitives/MenuItem';
import { Menu } from '../primitives/Menu';
import { NestedMenuFlyout } from '../primitives/NestedMenuFlyout';
import { PickerTrigger, PickerTriggerChevron } from '../primitives/PickerParts';
import { SearchField, type SearchFieldProps } from '../primitives/SearchField';

export function PageSearchRow({
  children,
  className = '',
  testId,
}: {
  readonly children: ReactNode;
  readonly className?: string;
  readonly testId?: string;
}): JSX.Element {
  return (
    <div
      data-testid={testId}
      data-page-search-row=""
      className={`flex min-w-0 flex-wrap items-center gap-2 ${className}`}
    >
      {children}
    </div>
  );
}

export function PageSearchControls({
  children,
}: {
  readonly children: ReactNode;
}): JSX.Element {
  return (
    <div
      data-page-search-controls=""
      className="-mr-2 flex shrink-0 items-center"
    >
      {children}
    </div>
  );
}

export type PageSearchFieldProps = Omit<SearchFieldProps, 'size' | 'actions'>;

export const PageSearchField = forwardRef<
  HTMLInputElement,
  PageSearchFieldProps
>(function PageSearchField({ className = '', ...props }, ref): JSX.Element {
  return (
    <SearchField
      {...props}
      ref={ref}
      size="md"
      className={`min-w-40 flex-1 ${className}`}
    />
  );
});

PageSearchField.displayName = 'PageSearchField';

export interface PageDropdownTriggerProps extends Omit<
  ButtonHTMLAttributes<HTMLButtonElement>,
  'children'
> {
  readonly label: ReactNode;
  readonly open: boolean;
  readonly active?: boolean;
  readonly size?: 'default' | 'page';
  readonly icon?: ReactNode;
  readonly pill?: boolean;
}

export const PageDropdownTrigger = forwardRef<
  HTMLButtonElement,
  PageDropdownTriggerProps
>(function PageDropdownTrigger(
  { label, open, active = false, size = 'page', icon, pill = false, ...props },
  ref,
): JSX.Element {
  return (
    <PickerTrigger
      {...props}
      ref={ref}
      variant="capsule"
      size={size}
      labelOnly
      tone={pill && active ? 'selected' : active ? 'default' : 'secondary'}
      aria-expanded={open}
      aria-haspopup="menu"
      data-active={active ? 'true' : 'false'}
      className="shrink-0"
    >
      {icon ? (
        <span aria-hidden="true" className="flex shrink-0 items-center">
          {icon}
        </span>
      ) : null}
      <span
        className={`whitespace-nowrap ${active && !pill ? 'fg-primary' : ''}`.trim()}
      >
        {label}
      </span>
      <PickerTriggerChevron open={open} />
    </PickerTrigger>
  );
});

PageDropdownTrigger.displayName = 'PageDropdownTrigger';

export interface FilterOption<T extends string> {
  readonly value: T;
  readonly label: string;
  readonly count?: number;
  readonly icon?: ReactNode;
}

interface FilterRowsProps<T extends string> {
  readonly anyLabel?: string;
  readonly options: readonly FilterOption<T>[];
  readonly selected: readonly T[];
  readonly onToggle: (value: T) => void;
  readonly onClear: () => void;
  readonly multiple: boolean;
  readonly testId: string;
  readonly replayPrivacy?: FilterReplayPrivacy;
}

interface FilterReplayPrivacy {
  readonly blockClassName?: string;
  readonly maskClassName?: string;
}

function replayPrivacyClassName(privacy?: FilterReplayPrivacy): string {
  return [privacy?.blockClassName, privacy?.maskClassName]
    .filter((name): name is string => Boolean(name))
    .join(' ');
}

function FilterRows<T extends string>({
  anyLabel,
  options,
  selected,
  onToggle,
  onClear,
  multiple,
  testId,
  replayPrivacy,
}: FilterRowsProps<T>): JSX.Element {
  const valueClassName = replayPrivacyClassName(replayPrivacy);
  const active = selected.length > 0;
  return (
    <>
      {anyLabel === undefined ? null : (
        <MenuItem
          role="menuitemradio"
          aria-checked={!active}
          data-testid={`${testId}-any`}
          onClick={onClear}
        >
          <MenuItemIcon>
            {active ? null : <CheckIcon size="sm" aria-hidden="true" />}
          </MenuItemIcon>
          <span className="truncate">{anyLabel}</span>
        </MenuItem>
      )}
      {options.map((option, index) => {
        const checked = selected.includes(option.value);
        return (
          <MenuItem
            key={option.value}
            role={multiple ? 'menuitemcheckbox' : 'menuitemradio'}
            aria-checked={checked}
            data-testid={`${testId}-option-${valueClassName ? String(index) : option.value}`}
            onClick={(): void => onToggle(option.value)}
          >
            <MenuItemIcon>
              {checked ? <CheckIcon size="sm" aria-hidden="true" /> : null}
            </MenuItemIcon>
            {option.icon ? <MenuItemIcon>{option.icon}</MenuItemIcon> : null}
            <span className={`min-w-0 flex-1 truncate ${valueClassName}`}>
              {option.label}
            </span>
            {option.count !== undefined ? (
              <span className="shrink-0 pl-3 text-xs tabular-nums fg-tertiary">
                {option.count}
              </span>
            ) : null}
          </MenuItem>
        );
      })}
    </>
  );
}

export interface FilterDropdownProps<T extends string> {
  readonly title: string;
  readonly label: string;
  readonly anyLabel?: string;
  readonly options: readonly FilterOption<T>[];
  readonly selected: readonly T[];
  readonly onToggle: (value: T) => void;
  readonly onClear: () => void;
  readonly multiple?: boolean;
  readonly testId: string;
  readonly size?: 'default' | 'page';
  readonly icon?: ReactNode;
  readonly pill?: boolean;
  readonly replayPrivacy?: FilterReplayPrivacy;
}

export function FilterDropdown<T extends string>({
  title,
  label,
  anyLabel,
  options,
  selected,
  onToggle,
  onClear,
  multiple = false,
  testId,
  size = 'page',
  icon,
  pill = false,
  replayPrivacy,
}: FilterDropdownProps<T>): JSX.Element {
  const [open, setOpen] = useState(false);
  const anchorRef = useRef<HTMLButtonElement | null>(null);
  const active = selected.length > 0;
  return (
    <>
      <PageDropdownTrigger
        ref={anchorRef}
        size={size}
        icon={icon}
        pill={pill}
        label={
          active && replayPrivacy ? (
            <span className={replayPrivacyClassName(replayPrivacy)}>
              {label}
            </span>
          ) : (
            label
          )
        }
        open={open}
        active={active}
        aria-label={active && replayPrivacy ? title : `${title}: ${label}`}
        data-testid={testId}
        onClick={(): void => setOpen((current) => !current)}
      />
      <Menu
        open={open}
        onOpenChange={setOpen}
        anchorRef={anchorRef}
        placement="bottom-left"
        closeOnSelect={!multiple}
        className="min-w-52"
        data-testid={`${testId}-menu`}
      >
        <MenuRowStyleProvider value={QUIET_MENU_ROW_STYLE}>
          <MenuLabel>{title}</MenuLabel>
          <FilterRows
            anyLabel={anyLabel}
            options={options}
            selected={selected}
            onToggle={onToggle}
            onClear={onClear}
            multiple={multiple}
            testId={testId}
            replayPrivacy={replayPrivacy}
          />
        </MenuRowStyleProvider>
      </Menu>
    </>
  );
}

export interface PageToggleFilterProps {
  readonly label: string;
  readonly icon?: ReactNode;
  readonly pressed: boolean;
  readonly onPressedChange: (pressed: boolean) => void;
  readonly count?: number;
  readonly testId: string;
  readonly countTestId?: string;
}

export function PageToggleFilter({
  label,
  icon,
  pressed,
  onPressedChange,
  count,
  testId,
  countTestId,
}: PageToggleFilterProps): JSX.Element {
  return (
    <PickerTrigger
      variant="capsule"
      size="page"
      labelOnly
      tone={pressed ? 'selected' : 'secondary'}
      aria-pressed={pressed}
      data-testid={testId}
      data-active={pressed ? 'true' : 'false'}
      className="shrink-0"
      onClick={(): void => onPressedChange(!pressed)}
    >
      {icon ? (
        <span aria-hidden="true" className="flex shrink-0 items-center">
          {icon}
        </span>
      ) : null}
      <span className="whitespace-nowrap">{label}</span>
      {count !== undefined && count > 0 ? (
        <span
          data-testid={countTestId}
          className="text-xs tabular-nums fg-tertiary"
        >
          {count}
        </span>
      ) : null}
    </PickerTrigger>
  );
}

export function filterMenuLabel(activeCount: number): string {
  return activeCount > 0 ? `Filter · ${String(activeCount)}` : 'Filter';
}

export interface FilterMenuTriggerProps extends Omit<
  PageDropdownTriggerProps,
  'label' | 'active' | 'size'
> {
  readonly activeCount: number;
}

export const FilterMenuTrigger = forwardRef<
  HTMLButtonElement,
  FilterMenuTriggerProps
>(function FilterMenuTrigger(
  { activeCount, open, ...props },
  ref,
): JSX.Element {
  const active = activeCount > 0;
  return (
    <PageDropdownTrigger
      aria-label={active ? `Filters: ${String(activeCount)} on` : 'Filter'}
      {...props}
      ref={ref}
      label={filterMenuLabel(activeCount)}
      open={open}
      active={active}
    />
  );
});

FilterMenuTrigger.displayName = 'FilterMenuTrigger';

export interface FilterMenuGroup {
  readonly key: string;
  readonly title: string;
  readonly icon: ReactNode;
  readonly active: boolean;
  readonly multiple: boolean;
  readonly testId: string;
  readonly rows: ReactNode;
}

export interface FilterMenuButtonProps {
  readonly groups: readonly FilterMenuGroup[];
  readonly onClearAll: () => void;
  readonly testId: string;
  readonly name?: string;
  readonly footer?: ReactNode;
}

export function FilterMenuButton({
  groups,
  onClearAll,
  testId,
  name,
  footer,
}: FilterMenuButtonProps): JSX.Element {
  const [open, setOpen] = useState(false);
  const anchorRef = useRef<HTMLButtonElement | null>(null);
  const activeCount = groups.filter((group) => group.active).length;
  const accessibleName =
    name === undefined
      ? undefined
      : activeCount > 0
        ? `${name}: ${String(activeCount)} on`
        : name;
  return (
    <>
      <FilterMenuTrigger
        ref={anchorRef}
        activeCount={activeCount}
        open={open}
        data-testid={testId}
        {...(accessibleName === undefined
          ? {}
          : { 'aria-label': accessibleName })}
        onClick={(): void => setOpen((current) => !current)}
      />
      <Menu
        open={open}
        onOpenChange={setOpen}
        anchorRef={anchorRef}
        placement="bottom-right"
        closeOnSelect={false}
        className="min-w-56"
        data-testid={`${testId}-menu`}
      >
        <MenuRowStyleProvider value={QUIET_MENU_ROW_STYLE}>
          {groups.map((group) => (
            <NestedMenuFlyout
              key={group.key}
              label={group.title}
              leading={group.icon}
              triggerTestId={group.testId}
              menuTestId={`${group.testId}-menu`}
              closeOnSelect={!group.multiple}
              containsSelection={group.active}
            >
              {group.rows}
            </NestedMenuFlyout>
          ))}
          {footer ? (
            <>
              <MenuDivider />
              {footer}
            </>
          ) : null}
          {activeCount > 0 ? (
            <>
              <MenuDivider />
              <MenuItem
                data-testid={`${testId}-clear`}
                onClick={(): void => {
                  onClearAll();
                  setOpen(false);
                  anchorRef.current?.focus();
                }}
              >
                <MenuItemIcon />
                <span className="truncate">Clear filters</span>
              </MenuItem>
            </>
          ) : null}
        </MenuRowStyleProvider>
      </Menu>
    </>
  );
}

export interface SortDropdownProps<T extends string> {
  readonly value: T;
  readonly options: readonly { readonly value: T; readonly label: string }[];
  readonly onChange: (value: T) => void;
  readonly testId: string;
}

export function SortDropdown<T extends string>({
  value,
  options,
  onChange,
  testId,
}: SortDropdownProps<T>): JSX.Element {
  const [open, setOpen] = useState(false);
  const anchorRef = useRef<HTMLButtonElement | null>(null);
  const current = options.find((option) => option.value === value);
  const label = `Sort: ${current?.label ?? ''}`.trim();
  return (
    <>
      <PageDropdownTrigger
        ref={anchorRef}
        label={label}
        open={open}
        aria-label={label}
        data-testid={testId}
        onClick={(): void => setOpen((currentOpen) => !currentOpen)}
      />
      <Menu
        open={open}
        onOpenChange={setOpen}
        anchorRef={anchorRef}
        placement="bottom-right"
        className="min-w-48"
        data-testid={`${testId}-menu`}
      >
        <MenuRowStyleProvider value={QUIET_MENU_ROW_STYLE}>
          <MenuLabel>Sort by</MenuLabel>
          {options.map((option) => {
            const checked = option.value === value;
            return (
              <MenuItem
                key={option.value}
                role="menuitemradio"
                aria-checked={checked}
                data-testid={`${testId}-option-${option.value}`}
                onClick={(): void => onChange(option.value)}
              >
                <MenuItemIcon>
                  {checked ? <CheckIcon size="sm" aria-hidden="true" /> : null}
                </MenuItemIcon>
                <span className="truncate">{option.label}</span>
              </MenuItem>
            );
          })}
        </MenuRowStyleProvider>
      </Menu>
    </>
  );
}

export const PAGE_SEARCH_INLINE_FILTER_LIMIT = 3;

export interface PageFilter {
  readonly key: string;
  readonly active: boolean;
  readonly dropdown: ReactNode;
  readonly group: FilterMenuGroup;
}

export interface PageFilterSpec<T extends string> extends Omit<
  FilterDropdownProps<T>,
  'label' | 'size'
> {
  readonly key: string;
  readonly label?: string;
  readonly groupIcon?: ReactNode;
}

export function pageFilter<T extends string>({
  key,
  label,
  groupIcon = <ListFilterIcon />,
  ...spec
}: PageFilterSpec<T>): PageFilter {
  const picked = spec.selected;
  const first = picked[0];
  const anyText = spec.anyLabel ?? spec.title;
  const pickedLabel =
    first === undefined
      ? anyText
      : (spec.options.find((option) => option.value === first)?.label ??
        anyText);
  return {
    key,
    active: picked.length > 0,
    dropdown: (
      <FilterDropdown<T>
        {...spec}
        label={
          label ??
          (picked.length > 1
            ? `${spec.title}: ${String(picked.length)}`
            : pickedLabel)
        }
      />
    ),
    group: {
      key,
      title: spec.title,
      icon: groupIcon,
      active: picked.length > 0,
      multiple: spec.multiple === true,
      testId: spec.testId,
      rows: (
        <FilterRows<T>
          anyLabel={spec.anyLabel}
          options={spec.options}
          selected={spec.selected}
          onToggle={spec.onToggle}
          onClear={spec.onClear}
          multiple={spec.multiple === true}
          testId={spec.testId}
          replayPrivacy={spec.replayPrivacy}
        />
      ),
    },
  };
}

export interface PageSearchFiltersProps {
  readonly filters: readonly PageFilter[];
  readonly onClearAll: () => void;
  readonly testId: string;
}

export function PageSearchFilters({
  filters,
  onClearAll,
  testId,
}: PageSearchFiltersProps): JSX.Element {
  if (filters.length > PAGE_SEARCH_INLINE_FILTER_LIMIT) {
    return (
      <FilterMenuButton
        groups={filters.map((filter) => filter.group)}
        onClearAll={onClearAll}
        testId={testId}
      />
    );
  }
  return (
    <>
      {filters.map((filter) => (
        <Fragment key={filter.key}>{filter.dropdown}</Fragment>
      ))}
    </>
  );
}
