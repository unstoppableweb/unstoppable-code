import type { ChatComposerToolbarChipConfig } from './ChatComposerToolbar';
import {
  CloseMediumIcon,
  PlanModeIcon,
  QuestionMarkIcon,
} from '../icons/AppIcons';

export function planModeChipLabel(readOnly: boolean): string {
  return readOnly ? 'Read only' : 'Plan';
}

export interface DismissiblePlanChipOptions {
  presentation?: 'dismissible';
  readOnly: boolean;
  disabled: boolean;
  onDisable: () => void;
  compact?: boolean;
  dataTestId?: string;
}

export interface TogglePlanChipOptions {
  presentation: 'toggle';
  active: boolean;
  onToggle: () => void;
  disabled?: boolean;
  dataTestId?: string;
}

export type PlanModeChipOptions =
  | DismissiblePlanChipOptions
  | TogglePlanChipOptions;

export function buildPlanModeChip(
  options: PlanModeChipOptions,
): ChatComposerToolbarChipConfig {
  return options.presentation === 'toggle'
    ? buildToggleChip(options)
    : buildDismissibleChip(options);
}

function buildDismissibleChip({
  readOnly,
  disabled,
  onDisable,
  compact = false,
  dataTestId = 'chat-input-plan-mode-inline-button',
}: DismissiblePlanChipOptions): ChatComposerToolbarChipConfig {
  const label = readOnly ? 'Disable read-only mode' : 'Disable plan mode';
  return {
    onClick: onDisable,
    disabled,
    active: true,
    ariaPressed: true,
    activeTone: 'warning',
    ariaLabel: label,
    title: label,
    icon: <PlanModeIcon size="sm" active />,
    ...(compact
      ? {}
      : {
          label: planModeChipLabel(readOnly),
          trailing: <CloseMediumIcon size="sm" aria-hidden data-plan-remove />,
        }),
    variant: 'capsule',
    dataTestId,
  };
}

function buildToggleChip({
  active,
  onToggle,
  disabled,
  dataTestId,
}: TogglePlanChipOptions): ChatComposerToolbarChipConfig {
  return {
    variant: 'capsule',
    onClick: onToggle,
    ...(disabled === undefined ? {} : { disabled }),
    active,
    ariaPressed: active,
    activeTone: 'warning',
    title: active ? 'Disable plan mode' : 'Enable plan mode',
    ariaLabel: 'Toggle plan mode',
    icon: <PlanModeIcon size="sm" active={active} />,
    label: active ? planModeChipLabel(false) : undefined,
    ...(dataTestId === undefined ? {} : { dataTestId }),
  };
}

export function buildQuestionReadyChip({
  onOpen,
  compact = false,
}: {
  onOpen: () => void;
  compact?: boolean;
}): ChatComposerToolbarChipConfig {
  return {
    onClick: onOpen,
    active: true,
    activeTone: 'warning',
    ariaLabel: 'Question waiting, answer it',
    title: 'Answer the question',
    icon: <QuestionMarkIcon size="sm" />,
    ...(compact ? {} : { label: 'Question' }),
    variant: 'capsule',
    dataTestId: 'chat-input-question-ready-chip',
  };
}
