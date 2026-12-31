'use client';

import { FastModeIcon, WarningIcon } from '../icons/AppIcons';
import type { ChatComposerToolbarChipConfig } from './ChatComposerToolbar';

export type CodexSpeedChoice = 'standard' | 'fast' | 'ultrafast';

export type CodexSpeedSelection = CodexSpeedChoice | 'default';

export const CODEX_SPEED_CHOICES: readonly CodexSpeedChoice[] = [
  'standard',
  'fast',
  'ultrafast',
];

export const CODEX_SPEED_LABELS: Readonly<Record<CodexSpeedChoice, string>> = {
  standard: 'Regular',
  fast: 'Fast',
  ultrafast: 'Ultra fast',
};

export const CODEX_SPEED_DEFAULT_LABEL = 'Use default';

export const CODEX_SPEED_USAGE_HELP =
  'Higher speeds may use more of your subscription allowance.';

export const CODEX_SPEED_HELP_URL =
  'https://learn.chatgpt.com/docs/agent-configuration/speed';

export interface CodexSpeedChoiceState {
  selectable: boolean;
  shortReason?: string;
  reason?: string;
  definite?: boolean;
}

export type CodexSpeedChoiceStates = Readonly<
  Record<CodexSpeedChoice, CodexSpeedChoiceState>
>;

export function codexSpeedSelectionLabel(
  selection: CodexSpeedSelection,
): string {
  return selection === 'default'
    ? CODEX_SPEED_DEFAULT_LABEL
    : CODEX_SPEED_LABELS[selection];
}

export function nextCodexSpeedSelection(
  current: CodexSpeedSelection,
  states: CodexSpeedChoiceStates,
  options: { includeDefault?: boolean } = {},
): CodexSpeedSelection {
  const order: CodexSpeedSelection[] = options.includeDefault
    ? ['default', ...CODEX_SPEED_CHOICES]
    : [...CODEX_SPEED_CHOICES];
  const start = order.indexOf(current);
  for (let step = 1; step <= order.length; step += 1) {
    const candidate = order[(start + step) % order.length];
    if (candidate === undefined) continue;
    if (candidate === 'default' || states[candidate].selectable) {
      return candidate;
    }
  }
  return current;
}

export function nextCodexSpeed(
  current: CodexSpeedChoice,
  states: CodexSpeedChoiceStates,
): CodexSpeedChoice {
  const next = nextCodexSpeedSelection(current, states);
  return next === 'default' ? 'standard' : next;
}

export interface CodexSpeedChipInput {
  selection: CodexSpeedSelection;
  effectiveSpeed?: CodexSpeedChoice;
  next: CodexSpeedSelection;
  blockedReason?: string | null;
  skippedNote?: string | null;
  onClick: () => void;
  disabled?: boolean;
  dataTestId?: string;
  variant?: 'chip' | 'capsule';
}

export function buildCodexSpeedChip({
  selection,
  effectiveSpeed,
  next,
  blockedReason,
  skippedNote,
  onClick,
  disabled,
  dataTestId,
  variant = 'capsule',
}: CodexSpeedChipInput): ChatComposerToolbarChipConfig {
  const blocked = Boolean(blockedReason);
  const current =
    selection !== 'default'
      ? CODEX_SPEED_LABELS[selection]
      : effectiveSpeed
        ? `${CODEX_SPEED_DEFAULT_LABEL} (${CODEX_SPEED_LABELS[effectiveSpeed]})`
        : CODEX_SPEED_DEFAULT_LABEL;
  const state = blocked ? `${current}, can't run now` : current;
  const target =
    next === 'default' ? 'the default speed' : CODEX_SPEED_LABELS[next];
  const elevated =
    effectiveSpeed !== undefined && effectiveSpeed !== 'standard';
  return {
    variant,
    icon: <FastModeIcon size="sm" active={elevated} />,
    label: codexSpeedSelectionLabel(selection),
    trailing: blocked ? (
      <WarningIcon aria-hidden size="sm" data-speed-blocked />
    ) : undefined,
    active: elevated || blocked,
    activeTone: blocked ? 'warning' : 'default',
    activeStyle: blocked
      ? undefined
      : {
          backgroundColor: 'var(--codex-fast-mode-background)',
          color: 'var(--codex-fast-mode-foreground)',
        },
    disabled,
    onClick,
    title: blockedReason || skippedNote || CODEX_SPEED_USAGE_HELP,
    ariaLabel: `Speed: ${state}. Select to use ${target}.`,
    dataTestId,
  };
}
