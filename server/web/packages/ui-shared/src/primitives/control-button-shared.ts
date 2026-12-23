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

/**
 * An answer: a list row that acts on click (nothing is selected first), so
 * it lights up only under the pointer or keyboard focus. Its 4px padding is
 * even on every side and its ends fully round, so a highlighted circle sits
 * concentric in it.
 */
export const COMPOSER_PROMPT_ROW_CLASS =
  'flex w-full items-center gap-3 rounded-full p-1 text-left text-s fg-primary outline-none hover:bg-subtle focus-visible:bg-subtle disabled:opacity-60 disabled:hover:bg-transparent';

/**
 * How large the control's hit area is. `compact` is the 32px pointer control;
 * `touch` keeps a 44px tap target below `lg` and returns to 32px from `lg`
 * up. A host picks this from its own input model, not from the viewport.
 */
export type ComposerSendButtonTapTarget = 'compact' | 'touch';

/**
 * The pill's own tone: the `HeaderActionButton` intents plus `merged`, the
 * Merge PR button's status ink. The ✕ replaces the pill's leading glyph, so
 * it wears the same ink as the text beside it instead of a generic grey, and
 * its direct-hover wash is the same hue: it stacks on the pill's group-hover
 * tint, so even the same opacity reads one step deeper — which is exactly the
 * direct-hover cue.
 */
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
  /** Between the name and what sits beside it: 4px, or 8px after an icon. */
  readonly gap?: 'tight' | 'wide';
  /** The merge queue keeps its state's ink; everything else is grey. */
  readonly tone?: 'neutral' | 'pending' | 'merging';
  /**
   * - `content`: as wide as its name, which truncates when the bar runs out.
   * - `fixed`: never gives up width.
   * - `container`: `content`, capped at the box around it.
   * - `fill`: as wide as the box around it.
   * - `line`: inside a line of text, at that line's own size. The hover
   *   reaches 4px past the name, so the name lines up with the words around it.
   */
  readonly extent?: 'content' | 'fixed' | 'container' | 'fill' | 'line';
  /**
   * The name shares a pill with a button that shows on hover. The pill draws
   * the hover, and while the button shows (`revealed`) the name's end padding
   * is the 4px gap to it.
   */
  readonly pill?: 'rest' | 'revealed';
  /** `plain`: a disabled name reads as text instead of fading. */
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

/**
 * A small dropdown or place name in a top bar or a panel: 28px tall with 8px
 * corners, 14px grey text and one grey hover, held while its menu is open. A
 * function so a host's own link can wear it (`CustomizeBreadcrumbs`).
 */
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
  /**
   * `running` and `stopping` are the name of a launch that a click stops: it
   * keeps the line's ink until hover turns it red.
   */
  readonly tone?: 'quiet' | 'warning' | 'running' | 'stopping';
  /**
   * - `text`: a few words.
   * - `wrapped`: words that break over lines, at the text size around them.
   * - `truncated`: one line that ends in an ellipsis.
   * - `icon`: a small icon and a name.
   * - `line`, `title`: a caption line of icon and names; `title` sits above a
   *   message and keeps 4px under it.
   * - `inline`: a name inside a 16px line, at that line's text size.
   */
  readonly layout?:
    | 'text'
    | 'wrapped'
    | 'truncated'
    | 'icon'
    | 'line'
    | 'title'
    | 'inline';
  /**
   * On a touch screen: `tall` grows to 44px, `contained` keeps its own box
   * beside other targets, `clipped` keeps 24px and an inset focus ring inside
   * a line that cuts its overflow.
   */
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
  /** `card` is 14px medium; the others keep the size of the copy around. */
  readonly text?: 'card' | 'medium' | 'inherit';
  readonly overflow?: 'wrap' | 'truncate';
  /** On a touch screen: 44px tall, or 8px more on each side. */
  readonly touch?: 'contained' | 'tall' | 'wide';
  /** `plain`: a disabled name reads as text instead of fading. */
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

/** A workflow's status pill carries its state in the fill as well. */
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

/**
 * The neutral field focus, for a box whose input has focus. A field never
 * fills on hover or focus: the edge and halo alone show focus. Here rather
 * than in `Field`, so `SearchField` can take it without importing `Field`,
 * which imports the picker that holds a `SearchField`.
 */
export const FIELD_FOCUS_WITHIN_CLASS = 'has-[input:focus]:shadow-field-focus';

export const FIELD_INVALID_CLASS =
  'aria-invalid:shadow-field-invalid aria-invalid:focus-visible:shadow-field-invalid-focus';

/** Open, focus is in the menu, so a dropdown keeps the focus edge itself. */
const SELECT_OPEN_EDGE_CLASS =
  'aria-expanded:shadow-field-focus aria-invalid:aria-expanded:shadow-field-invalid-focus';

export const BUTTON_PRESS_CLASS = 'duration-150 active:scale-97';

/**
 * A 44px-tall hit area on coarse pointers, centred on a control of any
 * height, without changing its layout. It extends only vertically, so
 * controls side by side on one line never share a hit area. The control
 * must not clip its overflow.
 */
export const COARSE_HIT_AREA_CLASS =
  "relative pointer-coarse:before:absolute pointer-coarse:before:inset-x-0 pointer-coarse:before:top-1/2 pointer-coarse:before:h-11 pointer-coarse:before:-translate-y-1/2 pointer-coarse:before:content-['']";

export const CHIP_SHAPE_CLASS =
  'inline-block max-w-full rounded-sm canopy-inline-chip-geometry no-underline';

export const INLINE_CHIP_CLASS = `${CHIP_SHAPE_CLASS} focus-ring bg-accent-subtle fg-accent-strong transition-colors hover:bg-accent-subtle/80`;

export const STORE_BADGE_CONTROL_CLASS =
  'inline-flex shrink-0 rounded-md focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-line-accent';

/**
 * A button nested in a field's end: 24px in the 28px and 32px fields, 28px in
 * the 36px field and in the palette header. Coarse pointers make every field
 * 44px; the 10px-cornered fields then hold a 32px button 6px in (10 - 6 =
 * the 4px corner below), and the 12px-cornered one its 28px button 8px in.
 */
const BUTTON_SIZE_CLASS: Record<FieldButtonNest, string> = {
  field: 'h-6 min-w-6 pointer-coarse:h-8 pointer-coarse:min-w-8',
  'field-md': 'h-6 min-w-6 pointer-coarse:h-8 pointer-coarse:min-w-8',
  'field-lg': 'h-7 min-w-7',
  header: 'h-7 min-w-7',
};

/**
 * Its corner is the field's corner less the button's inset, so the two arcs
 * share a centre (docs/design/forms.md); the header has no edge of its own,
 * so its buttons stay round. Coarse pointers get a taller field around the
 * same button, so the inset grows and the corner tightens to the 4px floor.
 */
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

/**
 * A dropdown field's edge: the text input's own at rest, focused, open,
 * invalid and disabled, with no fill on hover and no press.
 */
export const DROPDOWN_FIELD_EDGE_CLASS = `outline-none ${FIELD_EDGE_CLASS} focus-visible:shadow-field-focus ${FIELD_INVALID_CLASS} ${SELECT_OPEN_EDGE_CLASS} disabled:cursor-not-allowed disabled:bg-disabled disabled:fg-disabled`;

const PICKER_FIELD_CLASS = `${FIELD_CLASS} ${SELECT_OPEN_EDGE_CLASS} flex items-center pr-9 text-left`;

const COMPOSER_TOOLBAR_ACTIVE_TONES: Record<
  ChatComposerToolbarChipActiveTone,
  string
> = {
  default: 'hover:bg-subtle',
  warning: 'bg-warning-subtle fg-warning-strong hover:bg-warning-subtle',
  accent: 'bg-accent-subtle fg-accent-strong hover:bg-accent-subtle',
  // Something running on the chat's behalf (its watchers).
  'status-active': 'bg-info-subtle fg-info hover:bg-info-subtle',
};

/** Voice mode's dock controls: at rest, a toggle that is on, and End. */
export type VoiceModeDockTone = 'default' | 'pressed' | 'end';

const VOICE_MODE_DOCK_TONES: Record<VoiceModeDockTone, string> = {
  default: 'bg-muted fg-primary hover:bg-subtle',
  pressed: 'bg-fg-primary [color:var(--bg-base)]',
  end: 'bg-destructive fg-emphasis hover:bg-destructive-hover',
};

/**
 * A chip's resting ink. `primary` is the model's name and a set effort,
 * `warning` a model this account can't run, and `inherit` a chip on a tinted
 * capsule (the scheduled send), which keeps the capsule's ink while disabled.
 */
const COMPOSER_TOOLBAR_INKS = {
  secondary: 'fg-secondary hover:bg-subtle hover:fg-primary',
  primary: 'fg-primary hover:bg-subtle',
  warning: 'fg-warning-strong hover:bg-subtle',
  inherit: 'hover:bg-subtle',
} as const;

export const USAGE_TOUCH_FLOOR_CLASS =
  'pointer-coarse:min-h-11 pointer-coarse:min-w-11';

/**
 * The one size and ink for every minor informational line in a chat
 * transcript ("Message from", turn footers, queued labels, app
 * notes, event rows), in project and cowork chats alike.
 */
export const CHAT_META_TEXT_CLASS = 'text-xs fg-tertiary';

export const AGENT_SENT_TITLE_CLASS = `pb-1 flex min-w-0 items-center gap-1.5 whitespace-nowrap ${CHAT_META_TEXT_CLASS}`;

export const AGENT_SENT_INLINE_TITLE_CLASS = `flex min-w-0 items-center gap-1.5 whitespace-nowrap ${CHAT_META_TEXT_CLASS}`;

/** A message's 64px tile, with the corner 6px inside the bubble's. */
const MESSAGE_TILE_CLASS =
  'relative size-16 shrink-0 overflow-hidden rounded-md bg-secondary';

/** The media viewer's 48px strip tile, on the message tile's corner. */
const VIEWER_THUMBNAIL_CLASS =
  'relative block size-12 shrink-0 overflow-hidden rounded-md bg-secondary';

/**
 * The box of every attachment tile, whether it is pressable or a named
 * picture: a message's row (`more`, `file`, `image`) and the media viewer's
 * strip, whose item on screen carries a hairline ring 2px outside its edge
 * while the others dim until hovered. `picture` takes its picture's own size
 * (one large picture, an organization's logo), and `card` is the composer's
 * attachment card, whose face draws the 12px corner it shares with the cards
 * beside it.
 */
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

/**
 * The press of a whole card or row that also holds other controls: it lies
 * under them and reaches the edges of the nearest positioned box. Empty, it
 * takes its parent's corners and needs a name (`aria-label` or
 * `aria-labelledby`); with `content` it wraps what names it, at that
 * content's width (`hug`) or the row's (`fill`), and says which corners the
 * box has. The ring sits inside, since lists clip outside.
 */
export function cardOpenClassName({
  content,
  corner = 'inherit',
  passThrough = false,
}: {
  content?: 'hug' | 'fill';
  corner?: keyof typeof CARD_OPEN_CORNER_CLASS;
  /** Keyboard only: the card takes the pointer, so links in it still work. */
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

/** The badge tone an entry's status takes, on its pill and its control. */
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
  // 24px in a 32px row: 4px in from the row's edge.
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

/** Presentations for specialized shared widget controls. */
/**
 * `SplitButton`'s looks: the main action (`primary`) and every other action
 * (`secondary`, the house secondary surface).
 */
export type SplitButtonVariant = 'primary' | 'secondary';

/** `SplitButton` heights match `Button`: `sm` is 28px, `md` 32px. */
export type SplitButtonSize = 'sm' | 'md';

export interface SplitButtonAppearance {
  readonly variant: SplitButtonVariant;
  readonly size: SplitButtonSize;
}

const SPLIT_BUTTON_SHELL_CLASS_NAMES: Record<SplitButtonVariant, string> = {
  primary: 'bg-accent fg-emphasis',
  secondary: `${SECONDARY_SURFACE_SHELL_CLASS} fg-primary`,
};

// On a coarse pointer the capsule grows to 44px tall and the chevron to 44px
// wide: the shell clips its overflow, so a ::before hit area can't do it.
const SPLIT_BUTTON_HEIGHT_CLASS_NAMES: Record<SplitButtonSize, string> = {
  sm: 'h-7 pointer-coarse:h-11',
  md: 'h-8 pointer-coarse:h-11',
};

/**
 * The joined capsule both halves sit in. It presses and disables as one
 * `Button`: a 3% scale while either half is down, the disabled fill and ink.
 */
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

/** The hairline between the action and the chevron. */
export function splitButtonDividerClassName(
  variant: SplitButtonVariant,
): string {
  return `h-4 w-[var(--border-hairline)] shrink-0 self-center ${SPLIT_BUTTON_DIVIDER_CLASS_NAMES[variant]}`;
}

// Each half lights up on its own, so the hover sits on the halves, not the shell.
const SPLIT_BUTTON_HALF_HOVER_CLASS_NAMES: Record<SplitButtonVariant, string> =
  {
    // The inset focus ring sits on the accent fill, so it takes the fill's ink.
    primary:
      'focus-ring-on-accent enabled:hover:bg-accent-hover aria-expanded:bg-accent-hover',
    secondary: `${SECONDARY_SURFACE_HOVER_CLASS} ${SECONDARY_SURFACE_OPEN_CLASS} disabled:[background-image:none]`,
  };

// A focused half rounds itself, so its inset ring is a capsule of its own
// instead of a rectangle the shell's round ends cut off.
const SPLIT_BUTTON_HALF_CLASS_NAME =
  'focus-ring focus-ring-inset focus-visible:rounded-full flex items-center justify-center gap-1.5 whitespace-nowrap transition-colors disabled:cursor-not-allowed';

// The label's inset matches `Button` at the same size; the chevron half is
// square, as wide as the control is tall.
// A label that folds to its icon in a narrow bar takes 6px beside the icon.
// Each bar matches only its own query (the Cowork bar's `prbar` at 560px, the
// worktree top bar's `topbar` at 640px, where its label unfolds; CAN-10561).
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
  // `fill` is a row in a list: the heading takes the whole line, and on touch
  // it grows to 44px, where a wider hit area would cover the next row.
  'disclosure-inline': ({ extent }: { extent: 'content' | 'fill' }) =>
    `focus-ring relative items-center gap-1 rounded-md py-0.5 pr-1 text-left text-xs font-medium fg-secondary hover:fg-primary disabled:cursor-not-allowed ${
      extent === 'fill'
        ? 'flex w-full min-w-0 pointer-coarse:min-h-11'
        : // On touch the ::before grows the 22px line to a 46px target without moving it.
          "inline-flex max-w-full pointer-coarse:before:absolute pointer-coarse:before:inset-x-0 pointer-coarse:before:-inset-y-3 pointer-coarse:before:content-['']"
    }`,
  // A section heading that folds its section: it keeps the heading's own type
  // and takes a quiet fill on hover, chevron and title together. The fill
  // reaches 12px left of the chevron through -ml-3, so the heading measures
  // 12px less than the button and the cap allows those 12px back. A -mr-3 or
  // max-w-full would squeeze the title to "Ins…" (CAN-7494). `bar` is a
  // drawer's 28px top line: it starts at the edge and fills the line.
  'section-heading-toggle': ({ placement }: { placement: 'heading' | 'bar' }) =>
    `focus-ring relative min-w-0 items-center gap-2 rounded-md px-3 text-left hover:bg-subtle pointer-coarse:before:absolute pointer-coarse:before:inset-x-0 pointer-coarse:before:-inset-y-2 pointer-coarse:before:content-[''] ${
      placement === 'bar'
        ? 'flex h-7 flex-1'
        : '-ml-3 inline-flex max-w-[calc(100%+0.75rem)]'
    }`,
  'disclosure-box':
    'focus-ring flex w-full min-w-0 items-center gap-2 rounded-lg px-4 py-3 text-left text-s font-medium fg-primary hover:bg-subtle',
  // A job on the pipeline strip: the button is the 4px dot (or the 12px
  // running comet) itself. Dots sit 6px apart, so the hit area reaches 3px
  // into each gap and neighbours' areas meet without overlapping; it reaches
  // 6px above and below, so a dot's target is 16px tall. Hover zooms the
  // mark inside, never the button, so the hit areas stay put.
  'dag-job-dot':
    "focus-ring relative inline-flex shrink-0 items-center justify-center rounded-full *:transition-transform hover:*:scale-125 before:absolute before:-inset-x-0.75 before:-inset-y-1.5 before:content-['']",
  'panel-keyboard-drag':
    'sr-only focus:not-sr-only focus:absolute focus:left-0 focus:top-0 focus:z-20 focus:rounded-sm focus:bg-quaternary focus:px-2 focus:py-1 focus:text-2xs focus:font-normal focus:fg-primary focus:shadow-sm',
  'sidebar-group-rail':
    'group/group-rail flex h-full w-2 items-stretch justify-center py-1 pointer-coarse:pointer-events-none',
  'toast-keyboard-open': 'sr-only pointer-events-none',
  'workspace-layout-option': 'option text-xs',
  // Quiet text you can click (an agent's Show result, a file in a message, a
  // parent chat): it darkens on hover. A name that opens its own page is
  // `mcp-card-title`, which underlines instead.
  'agent-block-output': ({
    tone = 'quiet',
    layout = 'text',
    touch = 'tall',
  }: QuietTextAppearance) =>
    `focus-ring relative rounded-sm text-left transition-colors ${QUIET_TEXT_LAYOUTS[layout]} ${QUIET_TEXT_TONES[tone]} ${QUIET_TEXT_TOUCH[touch]}`,
  // The name in a table row that presses as a whole (`DataTableRow
  // onActivate`): the keyboard's way to select it.
  'table-row-press': 'min-w-0 flex-1 truncate text-left fg-primary focus-ring',
  'ledger-file': `focus-ring inline-flex max-w-full items-center gap-1 rounded-md bg-fg-primary/[0.06] px-2 py-1 font-mono text-2xs fg-secondary transition-colors hover:bg-fg-primary/[0.1] hover:fg-primary relative pointer-coarse:before:absolute pointer-coarse:before:inset-x-0 pointer-coarse:before:-inset-y-[3px] pointer-coarse:before:content-['']`,
  'panel-collapsed-tab': 'canopy-panel-collapsed-tab',
  // The tab clips, so the ring is drawn inside the button.
  'panel-tab-close': 'canopy-panel-tab-close focus-ring focus-ring-inset',
  'panel-tab-edge-count': 'canopy-panel-tab-edge-count',
  'panel-tab-list-close': 'canopy-panel-tab-list-close',
  // The highlight runs edge to edge between the dividers, square except
  // where the row meets the group's own rounded corners.
  'settings-select-row':
    'focus-ring -mx-4 -my-3 box-content flex min-h-10 min-w-0 flex-1 items-center justify-between gap-6 px-4 py-3 text-left transition-colors hover:bg-subtle focus-visible:bg-subtle disabled:cursor-not-allowed disabled:opacity-60 disabled:hover:bg-transparent in-[[class~="group/settings-button-row"]:first-child]:rounded-t-lg in-[[class~="group/settings-button-row"]:last-child]:rounded-b-lg',
  // A settings row that opens something and also carries an action of its
  // own (`SettingsButtonRow` with `action`). The button holds the label; its
  // `::before` stretches the press target and the highlight over the whole
  // row, under the action, square except where the row meets the group's
  // rounded corners. The highlight goes while the pointer is on the action,
  // which shows its own.
  'settings-action-row':
    "focus-ring focus-ring-stretched flex min-h-10 min-w-0 flex-1 items-center text-left before:absolute before:inset-0 before:transition-colors before:content-[''] hover:before:bg-subtle focus-visible:before:bg-subtle disabled:cursor-not-allowed disabled:opacity-60 disabled:hover:before:bg-transparent in-[[class~='group/settings-button-row']:first-child]:before:rounded-t-lg in-[[class~='group/settings-button-row']:last-child]:before:rounded-b-lg",
  'ledger-composer-prompt': ({
    disabled,
    page,
  }: {
    disabled: boolean;
    page: boolean;
  }) =>
    // It truncates, which would clip a hit area drawn outside it, so on
    // coarse pointers it grows to 44px instead.
    `focus-ring min-w-0 flex-1 truncate rounded-full bg-subtle px-4 py-2 pointer-coarse:min-h-11 text-left fg-tertiary transition-colors ${disabled ? 'cursor-not-allowed opacity-40' : 'hover:bg-secondary'} ${page ? 'text-s' : 'text-xs'}`,
  'dag-scroll': ({ isLeft }: { isLeft: boolean }) =>
    `focus-ring absolute inset-y-0 ${isLeft ? 'left-0' : 'right-0'} z-10 flex w-5 pointer-coarse:w-8 items-center ${isLeft ? 'justify-start bg-gradient-to-r' : 'justify-end bg-gradient-to-l'} from-base to-transparent`,
  // `passThrough`: for the keyboard only, so touches reach the visual under it.
  'agent-frame-activate': ({
    needsClick,
    passThrough,
  }: {
    needsClick: boolean;
    passThrough: boolean;
  }) =>
    `focus-ring focus-ring-inset absolute inset-0 bg-transparent ${
      passThrough
        ? 'pointer-events-none'
        : needsClick
          ? ''
          : // Nobody clicks this one: the visual under it takes the pointer.
            'cursor-default'
    }`,
  // A card you choose from: the accent edge and tint while chosen. `row` runs
  // its parts across.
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
        : // A one-device-pixel inset rim in the quiet line role
          // keeps the + defined against the composer's surface.
          'bg-subtle fg-primary ring-[length:var(--border-hairline)] ring-inset ring-line-tertiary enabled:hover:bg-muted'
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
    /**
     * `neutral`: the message starts no turn (a live share room message,
     * CAN-10563), so send drops the accent that marks asking the agent. It
     * takes the inverse fill with the page's ink, as `Button`'s `inverse`
     * does: plainly enabled, and not the accent (CAN-10560).
     */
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
  // Voice mode's dock (CAN-8468): a 56px round control under its own label,
  // sized for a thumb. `pressed` is a toggle that is on (Mute); `end` is the
  // destructive way out of the call.
  'voice-mode-dock': ({ tone }: { tone: VoiceModeDockTone }) =>
    `focus-ring inline-flex h-14 w-14 shrink-0 items-center justify-center rounded-full transition-transform enabled:active:scale-97 disabled:cursor-not-allowed disabled:opacity-40 ${VOICE_MODE_DOCK_TONES[tone]}`,
  'picker-field': PICKER_FIELD_CLASS,
  // One of the two chevrons at the end of a number field (`TextInput`
  // `type="number"`): half the field's 24px inner height each, in the
  // adornment ink, primary on hover and press.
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
    /** Icons with a chevron and no room for the label: 4px at each end. */
    tight?: boolean;
    /** Gives up width to its label's ellipsis when the row is short. */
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
  // A name that opens its item (a connector, a workflow, a changed file): it
  // underlines on hover.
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
  // A card you press to open: `tile` lines its rows up in a grid of cards,
  // `stack` runs its parts down, `inline` runs them across after an icon.
  // `row` is the same press without the box, inside a row that draws it.
  'capability-trigger': ({
    layout,
    selected = false,
    attached = false,
  }: {
    layout: 'tile' | 'stack' | 'inline' | 'row';
    selected?: boolean;
    /** It heads a card that continues below and draws the box itself. */
    attached?: boolean;
  }) => {
    if (layout === 'row') return ROW_TRIGGER_CLASS;
    if (layout === 'tile') return INTERACTIVE_CLASS;
    return `focus-ring electron-no-drag flex w-full min-w-0 touch-manipulation select-none ${layout === 'inline' ? 'items-center' : 'flex-col'} gap-3 ${attached ? '' : 'rounded-lg border '}p-4 text-left fg-primary transition-colors ${selected ? 'border-line-accent bg-accent-subtle' : `${attached ? '' : 'bg-card '}enabled:hover:bg-subtle`}`;
  },
  // Not `clickable`: a drag handle, which keeps the arrow.
  'workspace-header-badge': ({ clickable }: { clickable: boolean }) =>
    `focus-ring relative inline-flex h-5 w-5 shrink-0 items-center justify-center rounded-full ${clickable ? '' : 'cursor-default'}`,
  // A sidebar heading that opens or folds its list. The heading's frame draws
  // the fill and the inset; hover controls take the space on its right.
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
    /** Chat meta text with tight padding, for transcript event rows. */
    quiet?: boolean;
    /** Chat meta text with normal row padding. */
    meta?: boolean;
  }) =>
    `focus-ring rounded-sm transition-colors hover:fg-primary group ${quiet || meta ? CHAT_META_TEXT_CLASS : STEP_ROW_TEXT_CLASS} flex min-w-0 max-w-full items-center gap-2 ${quiet ? 'py-0.5' : `py-1${hasIcon ? ' min-h-8' : ''}`} pointer-coarse:min-h-11 text-left${stretched ? ` ${STRETCHED_TOGGLE_CLASS}` : ''} ${{ content: '', fill: 'w-full', remaining: 'flex-1' }[extent]}`,
  // The status pill that changes its status. `tinted` fills it with the
  // state's colour, for a workflow; its own dot sits inside.
  'ledger-status-trigger': ({
    tone,
    tinted = false,
  }: {
    tone: BadgeTone;
    tinted?: boolean;
  }) =>
    `focus-ring shrink-0 ${tinted ? `${BADGE_BASE_CLASS} ${STATUS_PILL_TINTS[tone]}` : badgeClassName(tone)} ${COARSE_HIT_AREA_CLASS} aria-disabled:cursor-not-allowed aria-disabled:opacity-40 disabled:cursor-not-allowed disabled:opacity-40`,
} as const;
