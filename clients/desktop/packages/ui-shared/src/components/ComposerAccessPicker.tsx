'use client';
import { useEffect, useRef, useState, type JSX, type RefObject } from 'react';
import {
  MenuItem,
  MenuItemIcon,
  type MenuItemIconTone,
} from '../primitives/MenuItem';
import { Menu, COMPOSER_ROW_MENU_GAP } from '../primitives/Menu';
import { FoldReveal } from './FoldReveal';
import { PickerTrigger, PickerTriggerChevron } from '../primitives/PickerParts';
import { Inline } from '../primitives/Stack';
import { Tooltip } from '../primitives/Tooltip';
import { CheckIcon, type AppIcon } from '../icons/AppIcons';

export interface ComposerAccessOption<Value extends string> {
  value: Value;
  label: string;
  description: string;
  icon: AppIcon;
  tone: MenuItemIconTone;
  className?: string;
  disabled?: boolean;
}

export interface ComposerAccessPickerCopy {
  tooltip: string;
  compactPrefix: string;
  trigger: string;
  menu: string;
}

export interface ComposerAccessPickerProps<Value extends string> {
  options: readonly ComposerAccessOption<Value>[];
  mode: Value;
  onChange: (mode: Value) => void;
  anchorRef?: RefObject<HTMLElement | null>;
  openSignal?: number;
  returnFocusRef?: RefObject<HTMLElement | null>;
  disabled?: boolean;
  compact?: boolean;
  compactStyle?: 'icon' | 'label';
  hideTriggerIcon?: boolean;
  menuAlignRef?: RefObject<HTMLElement | null>;
  menuAlignEdge?: 'left' | 'right';
  hideTriggerChevron?: boolean;
  copy?: ComposerAccessPickerCopy;
  testIdPrefix?: string;
}

const APPROVAL_COPY: ComposerAccessPickerCopy = {
  tooltip: 'Change permissions',
  compactPrefix: 'Permissions',
  trigger: 'Tool approval mode, current mode',
  menu: 'Approval mode options',
};

export function ComposerAccessPicker<Value extends string>({
  options,
  mode,
  onChange,
  disabled = false,
  compact = false,
  compactStyle = 'icon',
  hideTriggerIcon = false,
  anchorRef,
  menuAlignRef,
  menuAlignEdge = 'left',
  hideTriggerChevron = false,
  openSignal,
  returnFocusRef,
  copy = APPROVAL_COPY,
  testIdPrefix = 'approval-mode',
}: ComposerAccessPickerProps<Value>): JSX.Element {
  const [open, setOpen] = useState(false);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const triggerless = anchorRef !== undefined;
  const menuId = `${testIdPrefix}-picker-menu`;

  const lastOpenSignalRef = useRef(openSignal);
  useEffect(() => {
    if (openSignal === undefined || openSignal === lastOpenSignalRef.current) {
      return;
    }
    lastOpenSignalRef.current = openSignal;
    setOpen(true);
  }, [openSignal]);

  useEffect(() => {
    if (disabled) {
      setOpen(false);
    }
  }, [disabled]);

  const selectedOption =
    options.find((option) => option.value === mode) ?? options[0];
  if (!selectedOption) return <></>;
  const label = selectedOption.label;
  const SelectedIcon = selectedOption.icon;

  return (
    <div className="relative shrink-0">
      {triggerless ? null : (
        <Tooltip
          label={
            compact && compactStyle === 'icon'
              ? `${copy.compactPrefix}: ${label}`
              : copy.tooltip
          }
          delay="long"
          suppressed={open}
        >
          <PickerTrigger
            ref={triggerRef}
            data-testid={`${testIdPrefix}-picker`}
            textLead={hideTriggerIcon || (compact && compactStyle === 'label')}
            textTrail={
              hideTriggerChevron && (!compact || compactStyle === 'label')
            }
            disabled={disabled}
            onClick={(): void => setOpen((prev) => !prev)}
            className="shrink-0"
            aria-label={`${copy.trigger} ${label}`}
            aria-haspopup="menu"
            aria-expanded={open}
            aria-controls={open ? menuId : undefined}
          >
            {compact && compactStyle === 'icon' ? (
              <span
                data-testid={`${testIdPrefix}-icon`}
                data-approval-mode={mode}
                className={`inline-flex shrink-0 -translate-y-[var(--border-hairline)] ${selectedOption.className ?? 'fg-secondary'}`}
              >
                <SelectedIcon size="sm" />
              </span>
            ) : (
              <FoldReveal open={!compact && !hideTriggerIcon} className="-mr-1">
                <span
                  data-testid={`${testIdPrefix}-icon`}
                  data-approval-mode={mode}
                  className={`inline-flex shrink-0 -translate-y-[var(--border-hairline)] pr-1.5 ${selectedOption.className ?? 'fg-secondary'}`}
                >
                  <SelectedIcon size="sm" />
                </span>
              </FoldReveal>
            )}
            {(!compact || compactStyle === 'label') && (
              <>
                <span className="fg-primary">{label}</span>
                {hideTriggerChevron ? null : (
                  <PickerTriggerChevron open={open} />
                )}
              </>
            )}
          </PickerTrigger>
        </Tooltip>
      )}

      <Menu
        id={menuId}
        open={open}
        onOpenChange={setOpen}
        anchorRef={anchorRef ?? triggerRef}
        {...(menuAlignRef
          ? { alignRef: menuAlignRef, gap: COMPOSER_ROW_MENU_GAP }
          : {})}
        returnFocusRef={returnFocusRef}
        placement={menuAlignEdge === 'right' ? 'top-right' : 'top-left'}
        motion="none"
        aria-label={copy.menu}
        data-canopy-browser-native-overlay="true"
        data-testid={`${testIdPrefix}-menu`}
        className="w-70"
      >
        {options.map((entry) => {
          const option = entry.value;
          const OptionIcon = entry.icon;
          const selected = option === mode;
          return (
            <MenuItem
              key={option}
              role="menuitemradio"
              data-testid={`${testIdPrefix}-option-${option}`}
              aria-checked={selected}
              disabled={entry.disabled}
              onMouseDown={(event): void => {
                event.preventDefault();
              }}
              onClick={(): void => {
                onChange(option);
                setOpen(false);
              }}
              multiline
            >
              <Inline gap="item" as="span" className="min-w-0 flex-1">
                <MenuItemIcon tone={entry.tone}>
                  <OptionIcon
                    data-testid={`${testIdPrefix}-option-icon-${option}`}
                    size="sm"
                  />
                </MenuItemIcon>
                <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                  <span className="truncate">{entry.label}</span>
                  <span
                    data-testid={`${testIdPrefix}-option-description-${option}`}
                    className="text-pretty whitespace-normal text-xs fg-secondary"
                  >
                    {entry.description}
                  </span>
                </span>
              </Inline>
              {selected && (
                <span
                  aria-hidden="true"
                  data-testid={`${testIdPrefix}-option-check-${option}`}
                  className="ml-auto inline-flex h-4 w-4 shrink-0 items-center justify-center"
                >
                  <CheckIcon size="sm" />
                </span>
              )}
            </MenuItem>
          );
        })}
      </Menu>
    </div>
  );
}
