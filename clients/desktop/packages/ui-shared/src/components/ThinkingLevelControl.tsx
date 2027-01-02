import { Button, ControlButton } from '../primitives/Button';
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type JSX,
  type ReactNode,
  type RefObject,
} from 'react';
import {
  isThinkingLevel,
  thinkingDotCount,
  type StandardThinkingLevel,
  type ThinkingLevel,
} from '@canopy/protocol/thinking';
import { CheckIcon, FastModeIcon, FastModeOnIcon } from '../icons/AppIcons';
import { ThinkingLevelIcon } from '../icons/ThinkingLevelIcon';
import {
  thinkingLevelLabel,
  thinkingControlLevels,
  advanceThinkingControlLevel,
} from '../lib/chat-thinking';
import { MenuItem } from '../primitives/MenuItem';
import { COMPOSER_ROW_MENU_GAP, Menu } from '../primitives/Menu';
import { FoldReveal } from './FoldReveal';
import { PickerTrigger, PickerTriggerChevron } from '../primitives/PickerParts';
import { Slider } from '../primitives/Slider';
import { Tooltip } from '../primitives/Tooltip';
import {
  SettingsSelect,
  type SettingsSelectOption,
} from '../primitives/SettingsSelect';

export interface ThinkingLevelControlProps {
  value: ThinkingLevel | undefined;
  supportedLevels: readonly ThinkingLevel[];
  onChange: (next: ThinkingLevel | undefined) => void;
  selectFill?: boolean;
  variant?: 'cycle' | 'capsule' | 'select';
  compact?: boolean;
  disabled?: boolean;
  allowWorkspaceDefault?: boolean;
  testId?: string;
  ariaLabel?: string;
  includeLow?: boolean;
}

interface ThinkingLevelProviderHintProps {
  providerHint: string | undefined;
  children: ReactNode;
}

const ThinkingLevelProviderHintContext = createContext<string | undefined>(
  undefined,
);

export function ThinkingLevelProviderHint({
  providerHint,
  children,
}: ThinkingLevelProviderHintProps): JSX.Element {
  return (
    <ThinkingLevelProviderHintContext.Provider value={providerHint}>
      {children}
    </ThinkingLevelProviderHintContext.Provider>
  );
}

const WORKSPACE_DEFAULT_LABEL = 'Default';
const TOOLTIP_LABEL = 'Effort';
const FAST_MODE_DESCRIPTION = 'Faster replies, 2x usage';
const ULTRA_FAST_DESCRIPTION = 'Fastest replies, more usage';

function ThinkingDots({
  level,
  supportedLevels,
  providerHint,
  includeLow,
}: {
  level: ThinkingLevel;
  supportedLevels: readonly ThinkingLevel[];
  providerHint: string | undefined;
  includeLow: boolean;
}): JSX.Element {
  const active =
    includeLow && level === 'low'
      ? 0
      : thinkingDotCount(level, supportedLevels, providerHint);

  return (
    <span
      className="flex shrink-0 flex-col items-center gap-0.5 fg-secondary"
      aria-hidden="true"
    >
      {[3, 2, 1].map((dot) => (
        <span
          key={dot}
          className={`block h-0.5 w-0.5 rounded-full ${
            dot <= active ? 'bg-current' : 'bg-current opacity-20'
          }`}
        />
      ))}
    </span>
  );
}

export function ThinkingLevelControl(
  props: ThinkingLevelControlProps,
): JSX.Element {
  const {
    value,
    supportedLevels,
    variant = 'cycle',
    selectFill = false,
    compact = false,
    disabled = false,
    allowWorkspaceDefault = false,
    includeLow = false,
    testId,
    ariaLabel,
    onChange,
  } = props;
  const providerHint = useContext(ThinkingLevelProviderHintContext);
  const supportedUiLevels = thinkingControlLevels(supportedLevels, includeLow);
  const normalizedValue = value === 'low' && !includeLow ? 'medium' : value;
  const labelText = thinkingLevelLabel(value, includeLow);
  const valueRef = useRef(value);
  useEffect(() => {
    valueRef.current = value;
  }, [value]);

  const handleAdvance = useCallback((): void => {
    if (disabled) return;
    const firstLevel = supportedUiLevels[0];
    const current = valueRef.current;
    if (current === undefined) {
      valueRef.current = firstLevel;
      onChange(firstLevel);
      return;
    }

    const next = advanceThinkingControlLevel(
      current,
      supportedUiLevels,
      includeLow,
    );
    if (
      allowWorkspaceDefault &&
      firstLevel !== undefined &&
      next === firstLevel
    ) {
      valueRef.current = undefined;
      onChange(undefined);
      return;
    }
    valueRef.current = next;
    onChange(next);
  }, [
    allowWorkspaceDefault,
    disabled,
    includeLow,
    onChange,
    supportedUiLevels,
  ]);

  if (variant === 'select') {
    const workspaceDefaultOption: readonly SettingsSelectOption[] =
      allowWorkspaceDefault
        ? [{ value: '', label: WORKSPACE_DEFAULT_LABEL }]
        : [];
    return (
      <SettingsSelect
        width={selectFill ? 'fill' : 'fit'}
        value={normalizedValue ?? ''}
        disabled={disabled}
        onValueChange={(next): void => {
          if (allowWorkspaceDefault && next === '') {
            onChange(undefined);
          } else if (isThinkingLevel(next)) {
            onChange(next);
          }
        }}
        aria-label="Thinking level"
        data-testid={testId}
        options={[
          ...workspaceDefaultOption,
          ...supportedUiLevels.map((level) => ({
            value: level,
            label: thinkingLevelLabel(level, includeLow),
          })),
        ]}
      />
    );
  }

  const isWorkspaceDefault = value === undefined;
  const isActive = normalizedValue !== undefined && normalizedValue !== 'off';
  const labelVisible = !compact && (isActive || isWorkspaceDefault);
  const capsule = variant === 'capsule';

  return (
    <Tooltip
      label={labelVisible ? TOOLTIP_LABEL : `${TOOLTIP_LABEL}: ${labelText}`}
      delay="long"
    >
      <ControlButton
        type="button"
        onClick={handleAdvance}
        disabled={disabled}
        presentation="composer-toolbar-chip"
        appearance={{
          variant: capsule ? 'capsule' : 'chip',
          ink: isActive ? 'primary' : 'secondary',
        }}
        aria-label={ariaLabel ?? `Thinking: ${labelText}; click to cycle`}
        data-testid={testId}
        data-thinking-level={normalizedValue ?? 'default'}
      >
        <ThinkingLevelIcon value={value} />
        {isActive && normalizedValue !== undefined && (
          <ThinkingDots
            level={normalizedValue}
            supportedLevels={supportedLevels}
            providerHint={providerHint}
            includeLow={includeLow}
          />
        )}
        <FoldReveal
          open={labelVisible}
          className={capsule ? '-ml-1.5' : '-ml-1'}
        >
          <span className={capsule ? 'pl-1.5' : 'pl-1'}>{labelText}</span>
        </FoldReveal>
      </ControlButton>
    </Tooltip>
  );
}

export interface ThinkingLevelPickerProps {
  value: ThinkingLevel | undefined;
  supportedLevels: readonly ThinkingLevel[];
  onChange: (next: ThinkingLevel | undefined) => void;
  disabled?: boolean;
  allowWorkspaceDefault?: boolean;
  includeLow?: boolean;
  menuAlignRef?: RefObject<HTMLElement | null>;
  testId?: string;
}

export function ThinkingLevelPicker({
  value,
  supportedLevels,
  onChange,
  disabled = false,
  allowWorkspaceDefault = false,
  includeLow = false,
  menuAlignRef,
  testId,
}: ThinkingLevelPickerProps): JSX.Element {
  const [open, setOpen] = useState(false);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuId = useId();
  const levels = thinkingControlLevels(supportedLevels, includeLow);
  const current = value === 'low' && !includeLow ? 'medium' : value;
  const options: Array<ThinkingLevel | undefined> = allowWorkspaceDefault
    ? [undefined, ...levels]
    : [...levels];

  useEffect(() => {
    if (disabled) setOpen(false);
  }, [disabled]);

  return (
    <div className="relative shrink-0">
      <Tooltip label={TOOLTIP_LABEL} delay="long" suppressed={open}>
        <PickerTrigger
          ref={triggerRef}
          data-testid={testId}
          textLead
          disabled={disabled}
          onClick={(): void => setOpen((previous) => !previous)}
          className="shrink-0"
          aria-label={`Effort, current level ${thinkingLevelLabel(value, includeLow)}`}
          aria-haspopup="menu"
          aria-expanded={open}
          aria-controls={open ? menuId : undefined}
          data-thinking-level={current ?? 'default'}
        >
          <span className="fg-primary">
            {thinkingLevelLabel(value, includeLow)}
          </span>
          <PickerTriggerChevron open={open} />
        </PickerTrigger>
      </Tooltip>
      <Menu
        id={menuId}
        open={open}
        onOpenChange={setOpen}
        anchorRef={triggerRef}
        {...(menuAlignRef
          ? { alignRef: menuAlignRef, gap: COMPOSER_ROW_MENU_GAP }
          : {})}
        placement="top-right"
        motion="none"
        aria-label="Effort options"
        data-testid={testId ? `${testId}-menu` : undefined}
        className="w-44"
      >
        {options.map((option) => {
          const selected = option === current;
          return (
            <MenuItem
              key={option ?? 'default'}
              role="menuitemradio"
              aria-checked={selected}
              data-testid={
                testId ? `${testId}-option-${option ?? 'default'}` : undefined
              }
              onMouseDown={(event): void => {
                event.preventDefault();
              }}
              onClick={(): void => {
                onChange(option);
                setOpen(false);
              }}
            >
              <span className="min-w-0 flex-1 truncate">
                {thinkingLevelLabel(option, includeLow)}
              </span>
              {selected && (
                <span
                  aria-hidden="true"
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

export interface ThinkingLevelPanelPickerProps {
  value: ThinkingLevel | undefined;
  supportedLevels: readonly ThinkingLevel[];
  onChange: (next: ThinkingLevel | undefined) => void;
  disabled?: boolean;
  allowWorkspaceDefault?: boolean;
  workspaceDefaultSelected?: boolean;
  selectionKey?: string;
  speedOnly?: boolean;
  includeLow?: boolean;
  fastMode?: {
    on: boolean;
    ultra?: boolean;
    disabled?: boolean;
    note?: {
      text: string;
      checking: boolean;
      onCheckAgain: () => void;
    };
    onToggle: () => void;
  };
  menuAlignRef?: RefObject<HTMLElement | null>;
  menuAlignEdge?: 'left' | 'right';
  menuAlignOffset?: number;
  lowestLevel?: 'off' | 'low';
  allowTriggerShrink?: boolean;
  hideTriggerChevron?: boolean;
  testId?: string;
}

function SpeedNote({
  text,
  checking,
  onCheckAgain,
  returnFocusRef,
  testId,
}: {
  text: string;
  checking: boolean;
  onCheckAgain: () => void;
  returnFocusRef: RefObject<HTMLButtonElement | null>;
  testId: string | undefined;
}): JSX.Element {
  const checkRef = useRef<HTMLButtonElement>(null);
  useLayoutEffect(() => {
    const check = checkRef.current;
    return (): void => {
      if (check !== null && check.ownerDocument.activeElement === check)
        returnFocusRef.current?.focus();
    };
  }, [returnFocusRef]);
  return (
    <p className="text-xs text-pretty fg-secondary" data-testid={testId}>
      <span role="status">{text}</span>{' '}
      <Button
        ref={checkRef}
        variant="link"
        aria-disabled={checking}
        onClick={(): void => {
          if (!checking) onCheckAgain();
        }}
      >
        {checking ? 'Checking…' : 'Check again'}
      </Button>
    </p>
  );
}

export function ThinkingLevelPanelPicker({
  value,
  supportedLevels,
  onChange,
  disabled = false,
  allowWorkspaceDefault = false,
  workspaceDefaultSelected = value === undefined,
  selectionKey,
  speedOnly = false,
  includeLow = false,
  fastMode,
  menuAlignRef,
  lowestLevel = 'off',
  menuAlignEdge = 'right',
  menuAlignOffset,
  allowTriggerShrink = false,
  hideTriggerChevron = false,
  testId,
}: ThinkingLevelPanelPickerProps): JSX.Element {
  const [open, setOpen] = useState(false);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const speedButtonRef = useRef<HTMLButtonElement>(null);
  const panelId = useId();
  const lowFloor = lowestLevel === 'low';
  const keepsLow = includeLow || lowFloor;
  const ordinary = thinkingControlLevels(supportedLevels, keepsLow);
  const levels = lowFloor
    ? ordinary.filter((level) => level !== 'off')
    : ordinary;
  const current = value === 'low' && !keepsLow ? 'medium' : value;
  const persistent = current === 'persistent';
  const showPersistent = supportedLevels.includes('persistent') || persistent;
  const [previous, setPrevious] = useState<{
    key?: string;
    level: StandardThinkingLevel;
  } | null>(null);
  const prior = previous?.key === selectionKey ? previous?.level : undefined;
  const standard =
    prior && levels.includes(prior)
      ? prior
      : levels.includes('high')
        ? 'high'
        : levels[0];
  const [draft, setDraft] = useState<StandardThinkingLevel | null>(null);
  const shown = draft ?? (current === 'persistent' ? standard : current);
  const index = shown === undefined ? -1 : levels.indexOf(shown);
  const nameOf = (level: ThinkingLevel | undefined): string =>
    thinkingLevelLabel(level, keepsLow);
  const speedLabel = fastMode?.ultra
    ? 'Ultra fast'
    : fastMode?.on
      ? 'Fast'
      : 'Regular';
  const committedLabel = speedOnly ? speedLabel : nameOf(value);
  const label = draft === null ? committedLabel : nameOf(draft);

  const levelsKey = levels.join(',');
  useEffect(() => {
    setDraft(null);
  }, [value, workspaceDefaultSelected, levelsKey, selectionKey, disabled]);
  useEffect(() => {
    if (disabled) setOpen(false);
  }, [disabled]);
  useEffect(() => {
    if (selectionKey !== undefined) setOpen(false);
  }, [selectionKey]);

  const slider = (
    <Slider
      key={`${selectionKey ?? ''}:${levelsKey}`}
      value={index}
      stops={levels.length}
      label="Effort"
      valueText={persistent && draft === null ? nameOf(standard) : label}
      disabled={disabled}
      onPreview={(next): void => {
        const level = levels[next];
        if (disabled || level === undefined) return;
        setDraft(level);
      }}
      onChange={(next): void => {
        const level = levels[next];
        if (disabled || level === undefined) return;
        setDraft(null);
        if (workspaceDefaultSelected || level !== current) onChange(level);
      }}
      {...(testId ? { dataTestId: `${testId}-slider` } : {})}
    />
  );
  const ultraFast = fastMode?.on === true && fastMode.ultra === true;
  const fastModeName = ultraFast ? 'Ultra fast mode' : 'Fast mode';
  return (
    <div className={`relative ${allowTriggerShrink ? 'min-w-0' : 'shrink-0'}`}>
      <Tooltip
        label={speedOnly ? 'Speed' : TOOLTIP_LABEL}
        delay="long"
        suppressed={open}
        allowShrink={allowTriggerShrink}
        className={allowTriggerShrink ? 'max-w-full' : undefined}
      >
        <PickerTrigger
          ref={triggerRef}
          data-testid={testId}
          textLead
          textTrail={hideTriggerChevron}
          disabled={disabled}
          onClick={(): void => setOpen((previous) => !previous)}
          className={allowTriggerShrink ? 'max-w-full' : 'shrink-0'}
          aria-label={`${speedOnly ? 'Speed, current speed' : 'Effort, current level'} ${committedLabel}${
            fastMode?.on ? `, ${fastModeName.toLowerCase()} on` : ''
          }`}
          aria-haspopup="dialog"
          aria-expanded={open}
          aria-controls={open ? panelId : undefined}
          data-thinking-level={current ?? 'default'}
        >
          {fastMode ? (
            <span
              aria-hidden="true"
              className={`relative -mr-1 inline-flex h-4 shrink-0 transition-[width,margin] duration-200 ease-out motion-reduce:transition-none ${
                fastMode.on ? '-ml-0.5 w-5.5' : 'ml-0 w-0'
              }`}
            >
              <span
                data-testid={testId ? `${testId}-speed-bolt` : undefined}
                className={`absolute left-0 top-0 inline-flex h-4 w-4 items-center justify-center transition-[opacity,scale] duration-200 ease-out motion-reduce:transition-none ${
                  ultraFast ? 'fg-special' : 'fg-secondary'
                } ${
                  fastMode.on ? 'scale-100 opacity-100' : 'scale-50 opacity-0'
                }`}
              >
                <FastModeOnIcon size={14} />
              </span>
            </span>
          ) : null}
          <span
            className={
              allowTriggerShrink ? 'min-w-0 truncate fg-primary' : 'fg-primary'
            }
          >
            {committedLabel}
          </span>
          {hideTriggerChevron ? null : <PickerTriggerChevron open={open} />}
        </PickerTrigger>
      </Tooltip>
      <Menu
        id={panelId}
        role="dialog"
        open={open}
        onOpenChange={setOpen}
        anchorRef={triggerRef}
        {...(menuAlignRef ? { alignRef: menuAlignRef } : {})}
        gap={COMPOSER_ROW_MENU_GAP}
        {...(menuAlignOffset !== undefined
          ? { alignOffset: menuAlignOffset }
          : {})}
        placement={menuAlignEdge === 'left' ? 'top-left' : 'top-right'}
        interaction="manual"
        motion="none"
        trapFocus
        padding="readout"
        aria-label={speedOnly ? 'Speed' : 'Effort'}
        data-testid={testId ? `${testId}-panel` : undefined}
        className={
          showPersistent && !speedOnly ? 'w-72 select-none' : 'w-55 select-none'
        }
      >
        <div className="flex flex-col gap-2">
          <div className="flex items-center justify-between gap-3">
            <div className="flex min-w-0 items-baseline gap-2 text-xs">
              <span className="fg-secondary">
                {speedOnly ? 'Speed' : 'Effort'}
              </span>
              <span
                data-testid={testId ? `${testId}-level` : undefined}
                className="truncate fg-primary"
              >
                {label}
              </span>
            </div>
            {fastMode ? (
              <Tooltip
                label={`${fastModeName}: ${(ultraFast
                  ? ULTRA_FAST_DESCRIPTION
                  : FAST_MODE_DESCRIPTION
                ).toLowerCase()}`}
                delay="long"
              >
                <Button
                  ref={speedButtonRef}
                  variant="ghost"
                  size="sm"
                  iconOnly
                  iconShape="nested"
                  className="-my-1 -mr-1"
                  ink={ultraFast ? 'special' : 'default'}
                  aria-pressed={fastMode.on}
                  aria-label={fastModeName}
                  disabled={fastMode.disabled === true}
                  onClick={(): void => fastMode.onToggle()}
                  data-testid={testId ? `${testId}-fast-mode` : undefined}
                  data-speed={
                    ultraFast ? 'ultrafast' : fastMode.on ? 'fast' : 'standard'
                  }
                >
                  {fastMode.on ? (
                    <FastModeOnIcon size={16} />
                  ) : (
                    <FastModeIcon size={16} />
                  )}
                </Button>
              </Tooltip>
            ) : null}
          </div>
          {fastMode?.note ? (
            <SpeedNote
              {...fastMode.note}
              returnFocusRef={speedButtonRef}
              testId={testId ? `${testId}-speed-note` : undefined}
            />
          ) : null}
          {speedOnly ? null : showPersistent ? (
            <div className="flex items-center gap-2">
              <div className="min-w-0 flex-1">{slider}</div>
              <Tooltip
                label={
                  persistent
                    ? `Return to ${nameOf(standard)}`
                    : 'Keep working on long-running tasks'
                }
                delay="long"
              >
                <Button
                  data-testid={testId ? `${testId}-persistent` : undefined}
                  variant="ghost"
                  size="compact"
                  disabled={disabled}
                  aria-pressed={persistent}
                  onClick={(): void => {
                    setDraft(null);
                    if (persistent) onChange(standard);
                    else {
                      setPrevious(
                        current === undefined
                          ? null
                          : { key: selectionKey, level: current },
                      );
                      onChange('persistent');
                    }
                  }}
                >
                  Persistent
                </Button>
              </Tooltip>
            </div>
          ) : (
            <div className="-mb-1">{slider}</div>
          )}
          {allowWorkspaceDefault && !speedOnly ? (
            <MenuItem
              data-testid={testId ? `${testId}-default` : undefined}
              disabled={disabled}
              aria-pressed={workspaceDefaultSelected}
              onClick={(): void => {
                setDraft(null);
                onChange(undefined);
              }}
            >
              Default
              {workspaceDefaultSelected ? <CheckIcon size={16} /> : null}
            </MenuItem>
          ) : null}
        </div>
      </Menu>
    </div>
  );
}
