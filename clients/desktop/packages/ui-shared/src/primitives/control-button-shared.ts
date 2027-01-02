import { REPLAY_MASK_CLASS } from '../lib/replay-privacy';
import type { LedgerStatus } from '@canopy/protocol/canopy-core';
import { ledgerStatusTone, type LedgerStatusTone } from '../lib/ledger-display';
import { statusBadgeTone, type StatusBadgeTone } from '../lib/row-chips';
import { badgeClassName, BADGE_BASE_CLASS, type BadgeTone } from '../lib/badge';
import type { IconButtonSize } from './Button';
import { SECONDARY_SURFACE_SHELL_CLASS } from '../lib/row-chips';
import {
  SECONDARY_SURFACE_HOVER_CLASS,
  SECONDARY_SURFACE_OPEN_CLASS,
} from '../lib/row-chips';
import type { FieldButtonNest } from './field-button-nest';
import { OPERATIONAL_STATUS_COLORS } from '../lib/operational-status-colors';

export const COMPOSER_PROMPT_ROW_CLASS =
  'flex w-full items-center gap-3 rounded-full p-1 text-left text-s fg-primary outline-none hover:bg-subtle focus-visible:bg-subtle disabled:opacity-60 disabled:hover:bg-transparent';

export type ComposerSendButtonTapTarget = 'compact' | 'touch';

export type CancelActionButtonTone =
  | 'accent'
  | 'warning'
  | 'destructive'
  | 'merged';

export type ChatComposerToolbarChipActiveTone =
  | 'default'
  | 'warning'
  | 'accent'
  | 'status-active';

export const CAPSULE_TOUCH_FLOOR_CLASS =
  'pointer-coarse:min-h-11 pointer-coarse:min-w-11 pointer-coarse:justify-center';

export interface BarPickerAppearance {
  readonly gap?: 'tight' | 'wide';
  readonly tone?: 'neutral' | 'pending' | 'merging';
  readonly extent?: 'content' | 'fixed' | 'container' | 'fill' | 'line';
  readonly pill?: 'rest' | 'revealed';
  readonly whenDisabled?: 'dim' | 'plain';
}

const BAR_PICKER_TONES = {
  neutral: 'fg-secondary',
  pending: 'fg-warning',
  merging: OPERATIONAL_STATUS_COLORS.merged.foreground,
} as const;

const BAR_PICKER_EXTENTS = {
  content: 'min-w-0',
  fixed: 'shrink-0',
  container: 'min-w-0 max-w-full',
  fill: 'w-full min-w-0',
  line: '-mx-1 min-w-0 max-w-[calc(100%+0.5rem)]',
} as const;

export function barPickerClassName({
  gap = 'tight',
  tone = 'neutral',
  extent = 'content',
  pill,
  whenDisabled = 'dim',
}: BarPickerAppearance): string {
  const hover =
    pill === undefined
      ? 'hover:bg-subtle aria-expanded:bg-subtle disabled:hover:bg-transparent aria-disabled:hover:bg-transparent'
      : '';
  const disabled =
    whenDisabled === 'dim'
      ? 'disabled:cursor-not-allowed disabled:opacity-40 aria-disabled:cursor-not-allowed aria-disabled:opacity-40'
      : '';
  const size =
    extent === 'line'
      ? 'px-1 py-0.5'
      : `h-7 text-s ${pill === 'revealed' ? 'pl-2 pr-1' : 'px-2'}`;
  return `electron-no-drag focus-ring ${COARSE_HIT_AREA_CLASS} inline-flex items-center whitespace-nowrap rounded-md text-left font-normal transition-colors ${gap === 'wide' ? 'gap-2' : 'gap-1'} ${size} ${BAR_PICKER_TONES[tone]} ${BAR_PICKER_EXTENTS[extent]} ${hover} ${disabled}`;
}

export interface QuietTextAppearance {
  readonly tone?: 'quiet' | 'warning' | 'running' | 'stopping';
  readonly layout?:
    | 'text'
    | 'wrapped'
    | 'truncated'
    | 'icon'
    | 'line'
    | 'title'
    | 'inline';
  readonly touch?: 'tall' | 'contained' | 'clipped';
}

const QUIET_TEXT_TONES = {
  quiet: 'fg-tertiary hover:fg-primary',
  warning: 'fg-warning hover:fg-warning-strong',
  running: 'hover:fg-destructive',
  stopping: 'cursor-not-allowed fg-destructive',
} as const;

const QUIET_TEXT_LAYOUTS = {
  text: 'shrink-0 text-xs',
  wrapped: 'whitespace-normal text-pretty',
  truncated: 'min-w-0 truncate text-xs',
  icon: 'inline-flex min-w-0 items-center gap-1 text-xs',
  line: 'flex w-fit min-w-0 max-w-full items-center gap-1.5 whitespace-nowrap text-xs',
  title:
    'flex w-fit min-w-0 max-w-full items-center gap-1.5 whitespace-nowrap pb-1 text-xs',
  inline: 'inline-flex h-4 items-center align-bottom leading-4',
} as const;

const QUIET_TEXT_TOUCH = {
  tall: 'pointer-coarse:min-h-11',
  contained: '',
  clipped:
    'focus-ring-inset shrink-0 justify-center pointer-coarse:min-h-6 pointer-coarse:min-w-6',
} as const;

export interface NameLinkAppearance {
  readonly text?: 'card' | 'medium' | 'inherit';
  readonly overflow?: 'wrap' | 'truncate';
  readonly touch?: 'contained' | 'tall' | 'wide';
  readonly whenDisabled?: 'dim' | 'plain';
}

const NAME_LINK_TEXT = {
  card: 'text-s font-medium',
  medium: 'font-medium',
  inherit: '',
} as const;

const NAME_LINK_TOUCH = {
  contained: '',
  tall: 'pointer-coarse:min-h-11',
  wide: "relative before:absolute before:inset-0 before:content-[''] pointer-coarse:before:-inset-x-2",
} as const;

const STATUS_PILL_TINTS: Readonly<Record<BadgeTone, string>> = {
  neutral: 'bg-muted fg-secondary',
  info: 'bg-info-subtle fg-primary',
  success: 'bg-success-subtle fg-primary',
  warning: 'bg-warning-subtle fg-warning-strong',
  danger: 'bg-destructive-subtle fg-destructive-strong',
  special: 'bg-special-subtle fg-special-strong',
};

const TONE_CLASS_NAMES: Record<CancelActionButtonTone, string> = {
  accent: 'fg-accent hover:bg-accent-subtle hover:fg-accent-strong',
  warning: 'fg-warning hover:bg-warning-subtle hover:fg-warning-strong',
  destructive:
    'fg-destructive hover:bg-destructive-subtle hover:fg-destructive-strong',
  merged: 'fg-special-strong hover:bg-special-subtle',
};

const ROUND_SIZE: Record<ComposerSendButtonTapTarget, string> = {
  compact: 'h-8 w-8',
  touch: 'h-11 w-11 lg:h-8 lg:w-8',
};

const CAPSULE_SIZE: Record<ComposerSendButtonTapTarget, string> = {
  compact: 'h-8 gap-1.5 px-3',
  touch: 'h-11 gap-1.5 px-3 lg:h-8',
};

const BASE_SHAPE =
  'focus-ring inline-flex items-center justify-center rounded-full transition-transform enabled:active:scale-97 disabled:cursor-not-allowed';
const BASE = `${BASE_SHAPE} fg-emphasis`;

const MUTED_DISABLED =
  'disabled:bg-muted disabled:fg-tertiary disabled:opacity-100';

export const FIELD_EDGE_CLASS = 'shadow-field transition-shadow';

export const FIELD_FOCUS_WITHIN_CLASS = 'has-[input:focus]:shadow-field-focus';

export const FIELD_INVALID_CLASS =
  'aria-invalid:shadow-field-invalid aria-invalid:focus-visible:shadow-field-invalid-focus';

const SELECT_OPEN_EDGE_CLASS =
  'aria-expanded:shadow-field-focus aria-invalid:aria-expanded:shadow-field-invalid-focus';

export const BUTTON_PRESS_CLASS = 'duration-150 active:scale-97';

export const COARSE_HIT_AREA_CLASS =
  "relative pointer-coarse:before:absolute pointer-coarse:before:inset-x-0 pointer-coarse:before:top-1/2 pointer-coarse:before:h-11 pointer-coarse:before:-translate-y-1/2 pointer-coarse:before:content-['']";

export const CHIP_SHAPE_CLASS =
  'inline-block max-w-full rounded-sm canopy-inline-chip-geometry no-underline';

export const INLINE_CHIP_CLASS = `${CHIP_SHAPE_CLASS} focus-ring bg-accent-subtle fg-accent-strong transition-colors hover:bg-accent-subtle/80`;

export const STORE_BADGE_CONTROL_CLASS =
  'inline-flex shrink-0 rounded-md focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-line-accent';

const BUTTON_SIZE_CLASS: Record<FieldButtonNest, string> = {
  field: 'h-6 min-w-6 pointer-coarse:h-8 pointer-coarse:min-w-8',
  'field-md': 'h-6 min-w-6 pointer-coarse:h-8 pointer-coarse:min-w-8',
  'field-lg': 'h-7 min-w-7',
  header: 'h-7 min-w-7',
};

const BUTTON_CORNER_CLASS: Record<FieldButtonNest, string> = {
  field: 'rounded-field-button pointer-coarse:rounded-sm',
  'field-md': 'rounded-field-button-md pointer-coarse:rounded-sm',
  'field-lg': 'rounded-field-button-lg pointer-coarse:rounded-sm',
  header: 'rounded-full',
};

const BUTTON_TONE_CLASS = {
  active: 'bg-fg-primary [color:var(--bg-base)]',
  muted:
    'bg-muted fg-secondary hover:bg-subtle hover:fg-primary aria-expanded:bg-subtle aria-expanded:fg-primary',
  ghost: 'bg-transparent fg-tertiary hover:bg-subtle hover:fg-primary',
} as const;

const BUTTON_BASE_CLASS =
  "canopy-small-icon-stroke focus-ring relative inline-flex shrink-0 select-none items-center justify-center px-0 transition-colors before:absolute before:-inset-0.5 before:content-[''] pointer-coarse:before:-inset-2.5 disabled:pointer-events-none disabled:opacity-50";

export const FIELD_SURFACE_CLASS = `w-full bg-transparent text-s pointer-coarse:text-m fg-primary text-wrap placeholder:text-pretty placeholder:fg-tertiary outline-none ${FIELD_EDGE_CLASS} focus-visible:shadow-field-focus ${FIELD_INVALID_CLASS} disabled:cursor-not-allowed disabled:bg-disabled disabled:fg-disabled`;

export const FIELD_CLASS = `min-h-9 rounded-lg px-3 py-2 pointer-coarse:min-h-11 ${FIELD_SURFACE_CLASS}`;

export const DROPDOWN_FIELD_EDGE_CLASS = `outline-none ${FIELD_EDGE_CLASS} focus-visible:shadow-field-focus ${FIELD_INVALID_CLASS} ${SELECT_OPEN_EDGE_CLASS} disabled:cursor-not-allowed disabled:bg-disabled disabled:fg-disabled`;

const PICKER_FIELD_CLASS = `${FIELD_CLASS} ${SELECT_OPEN_EDGE_CLASS} flex items-center pr-9 text-left`;

const COMPOSER_TOOLBAR_ACTIVE_TONES: Record<
  ChatComposerToolbarChipActiveTone,
  string
> = {
  default: 'hover:bg-subtle',
  warning: 'bg-warning-subtle fg-warning-strong hover:bg-warning-subtle',
  accent: 'bg-accent-subtle fg-accent-strong hover:bg-accent-subtle',
  'status-active': 'bg-info-subtle fg-info hover:bg-info-subtle',
};

export type VoiceModeDockTone = 'default' | 'pressed' | 'end';

const VOICE_MODE_DOCK_TONES: Record<VoiceModeDockTone, string> = {
  default: 'bg-muted fg-primary hover:bg-subtle',
  pressed: 'bg-fg-primary [color:var(--bg-base)]',
  end: 'bg-destructive fg-emphasis hover:bg-destructive-hover',
};

const COMPOSER_TOOLBAR_INKS = {
  secondary: 'fg-secondary hover:bg-subtle hover:fg-primary',
  primary: 'fg-primary hover:bg-subtle',
  warning: 'fg-warning-strong hover:bg-subtle',
  inherit: 'hover:bg-subtle',
} as const;

export const USAGE_TOUCH_FLOOR_CLASS =
  'pointer-coarse:min-h-11 pointer-coarse:min-w-11';

export const CHAT_META_TEXT_CLASS = 'text-xs fg-tertiary';

export const AGENT_SENT_TITLE_CLASS = `pb-1 flex min-w-0 items-center gap-1.5 whitespace-nowrap ${CHAT_META_TEXT_CLASS}`;

export const AGENT_SENT_INLINE_TITLE_CLASS = `flex min-w-0 items-center gap-1.5 whitespace-nowrap ${CHAT_META_TEXT_CLASS}`;

const MESSAGE_TILE_CLASS =
  'relative size-16 shrink-0 overflow-hidden rounded-md bg-secondary';

const VIEWER_THUMBNAIL_CLASS =
  'relative block size-12 shrink-0 overflow-hidden rounded-md bg-secondary';

export const TILE_PRESENTATION_CLASS = {
  more: `${MESSAGE_TILE_CLASS} flex items-center justify-center text-xs fg-secondary hover:fg-primary`,
  file: `${MESSAGE_TILE_CLASS} flex flex-col justify-between p-1.5 text-left`,
  image: `${MESSAGE_TILE_CLASS} block`,
  picture:
    'group relative block max-w-full rounded-md disabled:cursor-not-allowed disabled:scale-100',
  card: 'block rounded-xl',
  thumbnail: `${VIEWER_THUMBNAIL_CLASS} opacity-60 hover:opacity-100`,
  'thumbnail-current': `${VIEWER_THUMBNAIL_CLASS} ring-1 ring-fg-secondary ring-offset-2 ring-offset-(--media-ground)`,
};

const TILE_PRESS_CLASS = `transition-[scale] ${BUTTON_PRESS_CLASS}`;

const CARD_OPEN_CORNER_CLASS = {
  inherit: 'rounded-[inherit] before:rounded-[inherit]',
  card: 'before:rounded-lg',
  row: 'before:rounded-row',
  'large-card': 'before:rounded-xl',
} as const;

export function cardOpenClassName({
  content,
  corner = 'inherit',
  passThrough = false,
}: {
  content?: 'hug' | 'fill';
  corner?: keyof typeof CARD_OPEN_CORNER_CLASS;
  passThrough?: boolean;
}): string {
  return `focus-ring focus-ring-stretched focus-ring-inset before:absolute before:inset-0 before:content-[''] ${CARD_OPEN_CORNER_CLASS[corner]}${content === undefined ? ' absolute inset-0 z-0' : ` ${content === 'fill' ? 'block w-full' : 'flex max-w-full'} min-w-0 text-left`}${passThrough ? ' pointer-events-none' : ''} aria-disabled:cursor-not-allowed`;
}

export const CAPABILITY_TILE_CELL_CLASS =
  'h-full w-full supports-[grid-template-rows:subgrid]:row-span-2 supports-[grid-template-rows:subgrid]:grid supports-[grid-template-rows:subgrid]:grid-rows-subgrid';

export const TRIGGER_CLASS = `flex flex-col rounded-lg border bg-card px-4 pt-3.25 pb-4 text-left no-underline supports-[grid-template-rows:subgrid]:grid-cols-1 supports-[grid-template-rows:subgrid]:gap-y-0 ${CAPABILITY_TILE_CELL_CLASS}`;

export const INTERACTIVE_CLASS = `focus-ring ${TRIGGER_CLASS} transition-colors hover:bg-subtle`;

export const ROW_TRIGGER_CLASS =
  'focus-ring flex min-w-0 flex-1 rounded-sm text-left no-underline pointer-coarse:min-h-11';

export function ledgerStatusBadgeTone(status: LedgerStatus): BadgeTone {
  return statusBadgeTone(PILL_TONES[ledgerStatusTone(status)]);
}

export function ledgerStatusPillClassName(status: LedgerStatus): string {
  return `shrink-0 ${badgeClassName(ledgerStatusBadgeTone(status))}`;
}

const PILL_TONES: Readonly<Record<LedgerStatusTone, StatusBadgeTone>> = {
  quiet: 'neutral',
  active: 'active',
  success: 'success',
  failed: 'failed',
  paused: 'paused',
  attention: 'warning',
};

export function nestedIconButtonRadiusClassName(size: IconButtonSize): string {
  if (size === '2xs') return 'rounded-sm';
  if (size === 'md' || size === 'lg') return 'rounded-row';
  if (size === 'xs') return 'rounded-[max(0px,calc(var(--radius-row)-4px))]';
  return 'rounded-[max(0px,calc(var(--radius-row)-2px))]';
}

const DEFERRED_ACTION_PADDING: readonly string[] = [
  '',
  'pointer-fine:group-hover/sidebar-item:pr-8 pointer-fine:group-focus-within/sidebar-item:pr-8 pointer-fine:workspace-header-actions-focused:pr-8',
  'pointer-fine:group-hover/sidebar-item:pr-15 pointer-fine:group-focus-within/sidebar-item:pr-15 pointer-fine:workspace-header-actions-focused:pr-15',
  'pointer-fine:group-hover/sidebar-item:pr-22 pointer-fine:group-focus-within/sidebar-item:pr-22 pointer-fine:workspace-header-actions-focused:pr-22',
  'pointer-fine:group-hover/sidebar-item:pr-29 pointer-fine:group-focus-within/sidebar-item:pr-29 pointer-fine:workspace-header-actions-focused:pr-29',
  'pointer-fine:group-hover/sidebar-item:pr-36 pointer-fine:group-focus-within/sidebar-item:pr-36 pointer-fine:workspace-header-actions-focused:pr-36',
];

export const STEP_ROW_TYPOGRAPHY_CLASS = 'text-s leading-6';
export const STEP_ROW_TEXT_CLASS = `${STEP_ROW_TYPOGRAPHY_CLASS} fg-secondary`;

const STRETCHED_TOGGLE_CLASS =
  "focus-ring-stretched focus-ring-inset before:absolute before:inset-0 before:rounded-sm before:content-['']";

export const RAIL_VISIBILITY_CLASSES = {
  all: '',
  'fine-pointer': 'pointer-coarse:hidden',
  'coarse-pointer': 'pointer-fine:hidden',
} as const;

export const RAIL_INSET_CLASSES = {
  none: '',
  'tight-end': '-my-1 -mr-1',
  'roomy-inline': 'mx-2',
} as const;

export type SplitButtonVariant = 'primary' | 'secondary';

export type SplitButtonSize = 'sm' | 'md';

export interface SplitButtonAppearance {
  readonly variant: SplitButtonVariant;
  readonly size: SplitButtonSize;
}

const SPLIT_BUTTON_SHELL_CLASS_NAMES: Record<SplitButtonVariant, string> = {
  primary: 'bg-accent fg-emphasis',
  secondary: `${SECONDARY_SURFACE_SHELL_CLASS} fg-primary`,
};

const SPLIT_BUTTON_HEIGHT_CLASS_NAMES: Record<SplitButtonSize, string> = {
  sm: 'h-7 pointer-coarse:h-11',
  md: 'h-8 pointer-coarse:h-11',
};

export function splitButtonShellClassName({
  variant,
  size,
}: SplitButtonAppearance): string {
  return `inline-flex shrink-0 select-none items-stretch overflow-hidden rounded-full text-s font-medium transition-[transform,scale] duration-150 has-[button:enabled:active]:scale-97 has-[button:disabled]:bg-[var(--bg-disabled)] has-[button:disabled]:text-[var(--fg-disabled)] has-[button:disabled]:shadow-none ${SPLIT_BUTTON_HEIGHT_CLASS_NAMES[size]} ${SPLIT_BUTTON_SHELL_CLASS_NAMES[variant]}`;
}

const SPLIT_BUTTON_DIVIDER_CLASS_NAMES: Record<SplitButtonVariant, string> = {
  primary: 'bg-fg-emphasis/20',
  secondary: 'bg-line-base',
};

export function splitButtonDividerClassName(
  variant: SplitButtonVariant,
): string {
  return `h-4 w-[var(--border-hairline)] shrink-0 self-center ${SPLIT_BUTTON_DIVIDER_CLASS_NAMES[variant]}`;
}

const SPLIT_BUTTON_HALF_HOVER_CLASS_NAMES: Record<SplitButtonVariant, string> =
  {
    primary:
      'focus-ring-on-accent enabled:hover:bg-accent-hover aria-expanded:bg-accent-hover',
    secondary: `${SECONDARY_SURFACE_HOVER_CLASS} ${SECONDARY_SURFACE_OPEN_CLASS} disabled:[background-image:none]`,
  };

const SPLIT_BUTTON_HALF_CLASS_NAME =
  'focus-ring focus-ring-inset focus-visible:rounded-full flex items-center justify-center gap-1.5 whitespace-nowrap transition-colors disabled:cursor-not-allowed';

const SPLIT_BUTTON_ACTION_PADDING_CLASS_NAME = 'px-3';
const SPLIT_BUTTON_FOLDING_PADDING_CLASS_NAME =
  'canopy-shed px-1.5 @[560px]/prbar:px-3 @[640px]/topbar:px-3';
const SPLIT_BUTTON_MENU_WIDTH_CLASS_NAMES: Record<SplitButtonSize, string> = {
  sm: 'w-7 pointer-coarse:w-11',
  md: 'w-8 pointer-coarse:w-11',
};

export const SHARED_CONTROL_RECIPES = {
  'split-button-action': ({
    variant,
    foldsLabel,
  }: {
    variant: SplitButtonVariant;
    foldsLabel: boolean;
  }) =>
    `${SPLIT_BUTTON_HALF_CLASS_NAME} ${SPLIT_BUTTON_HALF_HOVER_CLASS_NAMES[variant]} ${foldsLabel ? SPLIT_BUTTON_FOLDING_PADDING_CLASS_NAME : SPLIT_BUTTON_ACTION_PADDING_CLASS_NAME}`,
  'split-button-menu': ({ variant, size }: SplitButtonAppearance) =>
    `${SPLIT_BUTTON_HALF_CLASS_NAME} ${SPLIT_BUTTON_HALF_HOVER_CLASS_NAMES[variant]} ${SPLIT_BUTTON_MENU_WIDTH_CLASS_NAMES[size]}`,
  'disclosure-inline': ({ extent }: { extent: 'content' | 'fill' }) =>
    `focus-ring relative items-center gap-1 rounded-md py-0.5 pr-1 text-left text-xs font-medium fg-secondary hover:fg-primary disabled:cursor-not-allowed ${
      extent === 'fill'
        ? 'flex w-full min-w-0 pointer-coarse:min-h-11'
        : "inline-flex max-w-full pointer-coarse:before:absolute pointer-coarse:before:inset-x-0 pointer-coarse:before:-inset-y-3 pointer-coarse:before:content-['']"
    }`,
  'section-heading-toggle': ({ placement }: { placement: 'heading' | 'bar' }) =>
    `focus-ring relative min-w-0 items-center gap-2 rounded-md px-3 text-left hover:bg-subtle pointer-coarse:before:absolute pointer-coarse:before:inset-x-0 pointer-coarse:before:-inset-y-2 pointer-coarse:before:content-[''] ${
      placement === 'bar'
        ? 'flex h-7 flex-1'
        : '-ml-3 inline-flex max-w-[calc(100%+0.75rem)]'
    }`,
  'disclosure-box':
    'focus-ring flex w-full min-w-0 items-center gap-2 rounded-lg px-4 py-3 text-left text-s font-medium fg-primary hover:bg-subtle',
  'dag-job-dot':
    "focus-ring relative inline-flex shrink-0 items-center justify-center rounded-full *:transition-transform hover:*:scale-125 before:absolute before:-inset-x-0.75 before:-inset-y-1.5 before:content-['']",
  'panel-keyboard-drag':
    'sr-only focus:not-sr-only focus:absolute focus:left-0 focus:top-0 focus:z-20 focus:rounded-sm focus:bg-quaternary focus:px-2 focus:py-1 focus:text-2xs focus:font-normal focus:fg-primary focus:shadow-sm',
  'sidebar-group-rail':
    'group/group-rail flex h-full w-2 items-stretch justify-center py-1 pointer-coarse:pointer-events-none',
  'toast-keyboard-open': 'sr-only pointer-events-none',
  'workspace-layout-option': 'option text-xs',
  'agent-block-output': ({
    tone = 'quiet',
    layout = 'text',
    touch = 'tall',
  }: QuietTextAppearance) =>
    `focus-ring relative rounded-sm text-left transition-colors ${QUIET_TEXT_LAYOUTS[layout]} ${QUIET_TEXT_TONES[tone]} ${QUIET_TEXT_TOUCH[touch]}`,
  'table-row-press': 'min-w-0 flex-1 truncate text-left fg-primary focus-ring',
  'ledger-file': `focus-ring inline-flex max-w-full items-center gap-1 rounded-md bg-fg-primary/[0.06] px-2 py-1 font-mono text-2xs fg-secondary transition-colors hover:bg-fg-primary/[0.1] hover:fg-primary relative pointer-coarse:before:absolute pointer-coarse:before:inset-x-0 pointer-coarse:before:-inset-y-[3px] pointer-coarse:before:content-['']`,
  'panel-collapsed-tab': 'canopy-panel-collapsed-tab',
  'panel-tab-close': 'canopy-panel-tab-close focus-ring focus-ring-inset',
  'panel-tab-edge-count': 'canopy-panel-tab-edge-count',
  'panel-tab-list-close': 'canopy-panel-tab-list-close',
  'settings-select-row':
    'focus-ring -mx-4 -my-3 box-content flex min-h-10 min-w-0 flex-1 items-center justify-between gap-6 px-4 py-3 text-left transition-colors hover:bg-subtle focus-visible:bg-subtle disabled:cursor-not-allowed disabled:opacity-60 disabled:hover:bg-transparent in-[[class~="group/settings-button-row"]:first-child]:rounded-t-lg in-[[class~="group/settings-button-row"]:last-child]:rounded-b-lg',
  'settings-action-row':
    "focus-ring focus-ring-stretched flex min-h-10 min-w-0 flex-1 items-center text-left before:absolute before:inset-0 before:transition-colors before:content-[''] hover:before:bg-subtle focus-visible:before:bg-subtle disabled:cursor-not-allowed disabled:opacity-60 disabled:hover:before:bg-transparent in-[[class~='group/settings-button-row']:first-child]:before:rounded-t-lg in-[[class~='group/settings-button-row']:last-child]:before:rounded-b-lg",
  'ledger-composer-prompt': ({
    disabled,
    page,
  }: {
    disabled: boolean;
    page: boolean;
  }) =>
    `focus-ring min-w-0 flex-1 truncate rounded-full bg-subtle px-4 py-2 pointer-coarse:min-h-11 text-left fg-tertiary transition-colors ${disabled ? 'cursor-not-allowed opacity-40' : 'hover:bg-secondary'} ${page ? 'text-s' : 'text-xs'}`,
  'dag-scroll': ({ isLeft }: { isLeft: boolean }) =>
    `focus-ring absolute inset-y-0 ${isLeft ? 'left-0' : 'right-0'} z-10 flex w-5 pointer-coarse:w-8 items-center ${isLeft ? 'justify-start bg-gradient-to-r' : 'justify-end bg-gradient-to-l'} from-base to-transparent`,
  'agent-frame-activate': ({
    needsClick,
    passThrough,
  }: {
    needsClick: boolean;
    passThrough: boolean;
  }) =>
    `focus-ring focus-ring-inset absolute inset-0 bg-transparent ${
      passThrough ? 'pointer-events-none' : needsClick ? '' : 'cursor-default'
    }`,
  'project-choice': ({
    selected,
    layout = 'column',
  }: {
    selected: boolean;
    layout?: 'column' | 'row';
  }) =>
    `focus-ring flex w-full min-w-0 rounded-xl border px-4 py-3 text-left transition-colors disabled:cursor-not-allowed disabled:opacity-60 ${
      layout === 'row'
        ? 'items-start justify-between gap-3'
        : 'flex-col justify-start gap-1'
    } ${
      selected
        ? 'border-line-accent bg-accent-subtle fg-primary'
        : 'fg-secondary hover:bg-subtle'
    }`,
  'turn-file-chip': ({
    presentation,
  }: {
    presentation: 'summary' | 'detail';
  }) =>
    `focus-ring focus-ring-stretched inline-flex min-h-8 min-w-0 max-w-3/5 shrink items-center rounded-sm text-left before:absolute ${presentation === 'summary' ? 'before:inset-1 before:rounded-lg' : 'focus-ring-inset before:inset-0 before:rounded-[calc(var(--radius-xl)-5px)]'} aria-disabled:cursor-default pointer-coarse:min-h-11`,
  'composer-plus': ({
    tapTarget,
    active,
  }: {
    tapTarget: 'touch' | 'desktop';
    active: boolean;
  }) =>
    `focus-ring inline-flex ${tapTarget === 'touch' ? 'h-11 w-11 lg:h-8 lg:w-8' : 'h-8 w-8'} shrink-0 items-center justify-center rounded-full transition-transform enabled:active:scale-97 disabled:cursor-not-allowed disabled:fg-tertiary disabled:opacity-100 ${
      active
        ? 'bg-warning-subtle fg-warning-strong enabled:hover:bg-warning-subtle'
        : 'bg-subtle fg-primary ring-[length:var(--border-hairline)] ring-inset ring-line-tertiary enabled:hover:bg-muted'
    }`,
  'terminal-composer-trigger': ({
    tapTarget,
    failed,
  }: {
    tapTarget: 'touch' | 'desktop';
    failed: boolean;
  }) =>
    `focus-ring inline-flex ${tapTarget === 'touch' ? 'h-11 w-11 lg:h-8 lg:w-8' : 'h-8 w-8'} items-center justify-center rounded-full fg-emphasis transition-transform enabled:active:scale-97 disabled:cursor-not-allowed disabled:bg-muted disabled:fg-tertiary disabled:opacity-100 ${
      failed
        ? 'bg-destructive enabled:hover:bg-destructive-hover'
        : 'bg-warning enabled:hover:bg-warning/90'
    }`,
  'skill-file-tab': ({ closable }: { closable: boolean }) =>
    `focus-ring max-w-48 truncate rounded-md py-1 pointer-coarse:py-3 font-medium ${closable ? 'pl-2.5 pr-1' : 'px-2.5'}`,
  'plan-approval-start': COMPOSER_PROMPT_ROW_CLASS,
  'ask-user-choice': `group/option flex min-h-9 w-full items-start gap-2.5 rounded-lg px-2 py-2 pointer-coarse:py-3 text-left text-s fg-primary outline-none hover:bg-subtle focus-visible:bg-subtle has-[:focus-visible]:bg-subtle disabled:cursor-not-allowed disabled:fg-disabled has-[:disabled]:cursor-not-allowed has-[:disabled]:fg-disabled pointer-coarse:min-h-11`,
  'cancel-action': ({ tone }: { tone: CancelActionButtonTone }) =>
    `electron-no-drag focus-ring flex h-6 w-8 items-center justify-center rounded-full transition-colors ${TONE_CLASS_NAMES[tone]}`,
  'composer-send': ({
    tapTarget,
    tone = 'accent',
  }: {
    tapTarget: ComposerSendButtonTapTarget;
    tone?: 'accent' | 'neutral';
  }) =>
    tone === 'neutral'
      ? `${BASE_SHAPE} ${ROUND_SIZE[tapTarget]} bg-inverse text-[var(--bg-base)] enabled:hover:bg-[color-mix(in_srgb,var(--bg-inverse),var(--bg-base)_12%)] ${MUTED_DISABLED}`
      : `${BASE} ${ROUND_SIZE[tapTarget]} bg-accent enabled:hover:bg-accent/90 ${MUTED_DISABLED}`,
  'composer-stop': ({
    tapTarget,
    showArmed,
  }: {
    tapTarget: ComposerSendButtonTapTarget;
    showArmed: boolean;
  }) =>
    `${BASE} ${
      showArmed ? CAPSULE_SIZE[tapTarget] : ROUND_SIZE[tapTarget]
    } bg-accent enabled:hover:bg-accent/90 disabled:opacity-40`,
  'voice-mode-dock': ({ tone }: { tone: VoiceModeDockTone }) =>
    `focus-ring inline-flex h-14 w-14 shrink-0 items-center justify-center rounded-full transition-transform enabled:active:scale-97 disabled:cursor-not-allowed disabled:opacity-40 ${VOICE_MODE_DOCK_TONES[tone]}`,
  'picker-field': PICKER_FIELD_CLASS,
  'number-field-step':
    'flex h-3 w-4 items-center justify-center fg-tertiary transition-colors hover:fg-primary active:fg-primary disabled:pointer-events-none disabled:fg-disabled pointer-coarse:h-5 pointer-coarse:w-6',
  'inline-mention': INLINE_CHIP_CLASS,
  'bar-picker': barPickerClassName,
  'search-field-endcap': ({
    nest,
    tone,
  }: {
    nest: FieldButtonNest;
    tone: keyof typeof BUTTON_TONE_CLASS;
  }) =>
    `${BUTTON_BASE_CLASS} ${BUTTON_SIZE_CLASS[nest]} ${BUTTON_CORNER_CLASS[nest]} ${BUTTON_TONE_CLASS[tone]}`,
  'vendor-store-badge': STORE_BADGE_CONTROL_CLASS,
  'composer-toolbar-chip': ({
    variant,
    foldable = false,
    labelled = true,
    tight = false,
    shrinks = false,
    active = false,
    activeTone = 'default',
    ink = 'secondary',
  }: {
    variant: 'capsule' | 'chip';
    foldable?: boolean;
    labelled?: boolean;
    tight?: boolean;
    shrinks?: boolean;
    active?: boolean;
    activeTone?: ChatComposerToolbarChipActiveTone;
    ink?: keyof typeof COMPOSER_TOOLBAR_INKS;
  }) => {
    const capsuleClassName = foldable
      ? 'px-2 duration-200 ease-out'
      : tight
        ? 'gap-1 px-1'
        : labelled
          ? 'gap-1.5 px-2.5'
          : 'w-8 justify-center gap-1.5';
    const shapeClassName =
      variant === 'capsule'
        ? `focus-ring h-8 rounded-full text-xs ${capsuleClassName} ${CAPSULE_TOUCH_FLOOR_CLASS}`
        : `gap-1 rounded-md px-1.5 py-0.5 text-2xs ${CAPSULE_TOUCH_FLOOR_CLASS} pointer-coarse:px-2`;
    return `flex ${shrinks ? 'min-w-0 max-w-full' : 'shrink-0'} items-center whitespace-nowrap transition-colors ${
      ink === 'inherit'
        ? 'disabled:cursor-default'
        : 'disabled:cursor-not-allowed disabled:opacity-40'
    } disabled:hover:bg-transparent ${shapeClassName} ${
      active
        ? COMPOSER_TOOLBAR_ACTIVE_TONES[activeTone]
        : COMPOSER_TOOLBAR_INKS[ink]
    }`;
  },
  'mcp-card-title': ({
    text = 'card',
    overflow = 'wrap',
    touch = 'contained',
    whenDisabled = 'dim',
  }: NameLinkAppearance) =>
    `focus-ring rounded text-left fg-primary hover:underline disabled:no-underline aria-disabled:no-underline min-w-0 ${overflow === 'truncate' ? 'max-w-full truncate' : 'break-words'} ${NAME_LINK_TEXT[text]} ${NAME_LINK_TOUCH[touch]} ${
      whenDisabled === 'dim'
        ? 'disabled:cursor-not-allowed disabled:opacity-60 aria-disabled:cursor-not-allowed aria-disabled:opacity-60'
        : ''
    }`,
  'model-harness-tab': ({
    pickerChrome,
    active,
    connected,
    favorite,
  }: {
    pickerChrome: boolean;
    active: boolean;
    connected: boolean;
    favorite: boolean;
  }) =>
    `focus-ring flex items-center justify-center transition-colors ${
      pickerChrome
        ? `size-9 shrink-0 rounded-md [&>span]:!size-4.5 ${
            active
              ? `${SECONDARY_SURFACE_SHELL_CLASS} ${
                  connected ? 'fg-primary' : 'fg-quaternary'
                }`
              : connected
                ? `${favorite ? 'fg-tertiary' : 'fg-secondary'} hover:bg-subtle hover:fg-primary`
                : 'fg-quaternary hover:bg-subtle'
          }`
        : `relative h-10 w-full shrink-0 rounded-none hover:bg-subtle ${
            active
              ? connected
                ? 'bg-subtle fg-primary'
                : 'bg-subtle fg-quaternary'
              : connected
                ? 'fg-secondary hover:fg-primary'
                : 'fg-quaternary'
          }`
    }`,
  'suggestion-row': ({
    tone,
    trailingControl,
    replayMask,
  }: {
    tone: 'default' | 'muted';
    trailingControl: boolean | 'wide';
    replayMask: boolean;
  }) =>
    `focus-ring flex w-full items-center gap-2 rounded-full px-2 py-2 text-left text-s ${
      tone === 'muted' ? 'fg-tertiary' : 'fg-secondary'
    } transition-colors disabled:pointer-events-none disabled:fg-disabled ${
      trailingControl === false
        ? 'hover:bg-subtle hover:fg-primary'
        : `${trailingControl === 'wide' ? 'pr-28' : 'pr-12'} group-hover:bg-subtle group-hover:fg-primary`
    } ${replayMask ? REPLAY_MASK_CLASS : ''}`,
  'message-attachment-tile': ({
    kind,
  }: {
    kind: keyof typeof TILE_PRESENTATION_CLASS;
  }) => `focus-ring ${TILE_PRESS_CLASS} ${TILE_PRESENTATION_CLASS[kind]}`,
  'capability-trigger': ({
    layout,
    selected = false,
    attached = false,
  }: {
    layout: 'tile' | 'stack' | 'inline' | 'row';
    selected?: boolean;
    attached?: boolean;
  }) => {
    if (layout === 'row') return ROW_TRIGGER_CLASS;
    if (layout === 'tile') return INTERACTIVE_CLASS;
    return `focus-ring electron-no-drag flex w-full min-w-0 touch-manipulation select-none ${layout === 'inline' ? 'items-center' : 'flex-col'} gap-3 ${attached ? '' : 'rounded-lg border '}p-4 text-left fg-primary transition-colors ${selected ? 'border-line-accent bg-accent-subtle' : `${attached ? '' : 'bg-card '}enabled:hover:bg-subtle`}`;
  },
  'workspace-header-badge': ({ clickable }: { clickable: boolean }) =>
    `focus-ring relative inline-flex h-5 w-5 shrink-0 items-center justify-center rounded-full ${clickable ? '' : 'cursor-default'}`,
  'workspace-header-primary': ({
    primaryButtonIsDragActivator = false,
    defersPointerHoverActions = false,
    deferredControlCount = 0,
    touchTarget = false,
  }: {
    primaryButtonIsDragActivator?: boolean;
    defersPointerHoverActions?: boolean;
    deferredControlCount?: number;
    touchTarget?: boolean;
  }) => {
    const deferredActionPadding =
      DEFERRED_ACTION_PADDING[
        Math.min(deferredControlCount, DEFERRED_ACTION_PADDING.length - 1)
      ];
    return `focus-ring flex min-w-0 flex-1 items-center gap-2 rounded-row text-left ${primaryButtonIsDragActivator ? 'cursor-default ' : ''}disabled:cursor-default${
      defersPointerHoverActions ? ` ${deferredActionPadding}` : ''
    }${touchTarget ? ' min-h-11 self-stretch' : ''}`;
  },
  'step-row-toggle': ({
    hasIcon,
    stretched,
    extent,
    quiet = false,
    meta = false,
  }: {
    hasIcon: boolean;
    stretched: boolean;
    extent: 'content' | 'fill' | 'remaining';
    quiet?: boolean;
    meta?: boolean;
  }) =>
    `focus-ring rounded-sm transition-colors hover:fg-primary group ${quiet || meta ? CHAT_META_TEXT_CLASS : STEP_ROW_TEXT_CLASS} flex min-w-0 max-w-full items-center gap-2 ${quiet ? 'py-0.5' : `py-1${hasIcon ? ' min-h-8' : ''}`} pointer-coarse:min-h-11 text-left${stretched ? ` ${STRETCHED_TOGGLE_CLASS}` : ''} ${{ content: '', fill: 'w-full', remaining: 'flex-1' }[extent]}`,
  'ledger-status-trigger': ({
    tone,
    tinted = false,
  }: {
    tone: BadgeTone;
    tinted?: boolean;
  }) =>
    `focus-ring shrink-0 ${tinted ? `${BADGE_BASE_CLASS} ${STATUS_PILL_TINTS[tone]}` : badgeClassName(tone)} ${COARSE_HIT_AREA_CLASS} aria-disabled:cursor-not-allowed aria-disabled:opacity-40 disabled:cursor-not-allowed disabled:opacity-40`,
} as const;
