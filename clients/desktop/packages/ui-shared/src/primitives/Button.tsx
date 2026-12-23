import {
  BUTTON_PRESS_CLASS,
  DROPDOWN_FIELD_EDGE_CLASS,
  RAIL_VISIBILITY_CLASSES,
  RAIL_INSET_CLASSES,
  nestedIconButtonRadiusClassName,
} from './control-button-shared';
export { nestedIconButtonRadiusClassName } from './control-button-shared';
export { BUTTON_PRESS_CLASS } from './control-button-shared';
import { APP_CONTROL_RECIPES } from './app-control-recipes';
import { DESKTOP_CONTROL_RECIPES } from './desktop-control-recipes';
import { SHARED_CONTROL_RECIPES } from './control-button-shared';
import { WEB_CONTROL_RECIPES } from './control-button-web';
import {
  forwardRef,
  type ButtonHTMLAttributes,
  type CSSProperties,
  type JSX,
  type MouseEvent,
  type ReactNode,
  type Ref,
} from 'react';
import {
  SECONDARY_SURFACE_CLASS,
  SECONDARY_SURFACE_OPEN_CLASS,
} from '../lib/row-chips';
import { KbdChip } from './KbdChip';
import { AUTOCAPTURE_EXCLUDE_CLASSES } from '../lib/replay-privacy';
import { ButtonHrefAnchor, type ButtonLinkProps } from './button-href';
import { BusyLayers, type BusyLayersPresentation } from './busy-layers';
import { QuietAwareActionButton } from './quiet-secondary-buttons';

export { QuietSecondaryButtons } from './quiet-secondary-buttons';

/**
 * The seven button looks (design decision, 2026-11-18; `outline` returned
 * 2026-11-30; `inverse` added 2026-12-01). `primary` is the one
 * main action, `secondary` every other filled action, `outline` a 1px
 * bordered action with no fill (a marketing header's Sign up beside its primary),
 * `inverse` the page's inverse surface (white on a dark page) for a marketing
 * header's main action beside a colored hero CTA,
 * `ghost` a quiet action with no fill at rest, and `destructive` /
 * `ghost-destructive` their counterparts for an action that loses something.
 * Nothing else exists: tinted, warning and the other ghost looks were retired.
 */
export type ButtonVariant =
  | 'primary'
  | 'secondary'
  | 'outline'
  | 'inverse'
  | 'ghost'
  | 'ghost-destructive'
  | 'destructive';

/**
 * Inline accent text for an action inside a sentence, with no capsule. It is
 * kept out of `ButtonVariant` so a wrapper that forwards a capsule variant
 * with a `size` stays valid; `variant="link"` takes only the link props.
 */
export type ButtonLinkVariant = 'link';

export type ButtonSize = 'xs' | 'sm' | 'md' | 'lg' | 'compact' | 'field';

/** `2xs` is icon-only: 20px with 4px corners, for an icon inside a tight row. */
export type IconButtonSize = ButtonSize | '2xs';

/**
 * A ghost's own ink, for a control whose colour is part of what it says or
 * matches what it sits on: `primary` beside primary-ink text (the
 * composer's microphone), `warning` for a problem or an attention item,
 * `special` for the purple of Ultra fast, which its chip shows too,
 * `inherit` on a tinted capsule, `titlebar` on the desktop window's sidebar
 * material. `static` answers no hover, for a control mid-transition or one
 * whose content draws its own hover (the usage ring). Never use an ink to
 * decorate a routine action.
 */
export type ButtonInk =
  | 'default'
  | 'primary'
  | 'static'
  | 'warning'
  | 'special'
  | 'inherit'
  | 'titlebar';

interface BusyButtonAppearanceProps {
  /**
   * Keep the normal variant paint while busy. Only opt in when the caller
   * renders a visible loader; `aria-busy` alone keeps the disabled feedback.
   */
  busyAppearance?: 'default' | 'preserved';
}

/**
 * A button that reports its own async work (CAN-2349 decision 5): every
 * async step reports progress with a spinner rather than a bare label swap,
 * and the spinner renders INSIDE the button that started the work, leading
 * the label, so the affordance the user pressed is the thing that reports
 * progress.
 *
 * Passing `loading` (even `false`) lays the resting label and the busy one
 * (spinner plus `loadingLabel`, the verb in progress) on top of each other,
 * so the button keeps one width whether it rests or works and nothing beside
 * it moves. Only the visible layer is exposed to assistive technology.
 *
 * The spinner is decorative, because a descendant `aria-label` folds into the
 * accessible name the button computes from its contents; without it a busy
 * button announces as "Loading Adding…". `aria-busy` carries that signal
 * instead. A busy button is `aria-disabled`, not `disabled`, so keyboard focus
 * stays on it while the work runs, and its click (or its form's submit) does
 * nothing, so the work cannot be started twice.
 */
interface ButtonLoadingProps {
  /** Whether the work this button started is still running. */
  loading?: boolean;
  /** Label while loading. Defaults to the resting label. */
  loadingLabel?: ReactNode;
  /**
   * While loading, the spinner alone takes the label's place, so the button
   * keeps its resting width. `loadingLabel` is then read to assistive
   * technology only. A Settings row's control shows the spinner alone
   * unless this is `false`, so the row's buttons keep their own width.
   */
  loadingSpinnerOnly?: boolean;
  /** Test hook for the spinner, scoped inside this button. */
  spinnerTestId?: string;
}

interface CapsuleButtonBaseProps
  extends
    ButtonHTMLAttributes<HTMLButtonElement>,
    BusyButtonAppearanceProps,
    ButtonLoadingProps {
  /** Visual treatment for the button. */
  variant?: ButtonVariant;
  /**
   * Visible control height, at or below the 36px app maximum. `sm`, `md`
   * and `lg` are the 14px-label pill. `compact` is the 28px capsule with a
   * 13px label: Settings, dialog, section-header and dense-panel actions.
   * `field` is the 28px field rectangle (10px `rounded-row` corners) for a
   * dropdown trigger only
   * (`SettingsSelect`): fields and dropdowns are rectangles, actions are
   * capsules. Never give an action `field`. `2xs` is the 20px icon-only
   * button.
   */
  size?: IconButtonSize;
  /** A `ghost`'s own ink. Defaults to the secondary ink. */
  ink?: ButtonInk;
  /**
   * Draw a ghost's on look without `aria-pressed`, for a button that states
   * it another way (the composer's + while it holds an attention item).
   */
  on?: boolean;
  /**
   * `false` drops a ghost's hover look while `aria-expanded`, for a
   * disclosure whose region stays open for good (an expanded navigation).
   */
  openFill?: boolean;
  /**
   * Let the enclosing `group/checklist` row act as the button: the row's
   * hover paints the variant's hover look, and an overlay covering the row
   * (its 8px radius) takes the click, so the button is positioned by the row
   * rather than itself and does not press-scale. The checklist action's
   * stretched primary CTA.
   */
  fillRow?: boolean;
  /**
   * Keep the hover look while the enclosing `group/gitaction` is hovered. A
   * running action's cancel ✕ sits inside that group but outside the
   * button, so without this the button would drop its hover the moment the
   * pointer reaches the ✕.
   */
  groupHover?: boolean;
  /**
   * A labelled toggle (`aria-pressed`) shows its hover look while pressed,
   * so the on state reads at rest. An icon-only ghost turns light blue
   * instead, with or without it.
   */
  pressedHover?: boolean;
  /**
   * Disabled, keep the variant's ink at 80% instead of the disabled ink, for
   * a control that stays in place while its own action runs (Refresh).
   */
  quietWhenDisabled?: boolean;
  /**
   * An `aria-disabled` button that shows a value the user cannot change here
   * (a read-only status, CAN-5309): it skips the 60% dim and paints no hover
   * fill. The caller sets the label ink that must read at AA. It still
   * swallows clicks under a not-allowed cursor.
   */
  /**
   * An icon-only button takes its width from its content instead of its
   * fixed square, and the content supplies the inset. For a control whose
   * content morphs between its icon and its label (`MorphLabel`): the button
   * follows that content frame by frame, in every browser, with no width of
   * its own to animate.
   */
  contentWidth?: boolean;
  readOnlyAppearance?: boolean;
  /**
   * How far the hit area reaches on a touch screen. `expanded` (the default)
   * grows it to 44px around the button. `contained` keeps it to the button's
   * own box, for a button packed against other controls or stacked rows
   * (a model row's favorite star), where the grown area would take their taps.
   * `grown` makes an icon-only button itself 44px there, so the row around it
   * leaves the room; `grown-with-icon` draws its icon at 20px too.
   */
  touchArea?: ButtonTouchArea;
  /**
   * How a ghost toggle shows that it is pressed or checked. By default an
   * icon-only one turns light blue and a labelled one takes a stronger grey
   * overlay. `accent` gives a labelled icon toggle the light blue too.
   * `false` keeps it unfilled, for a toggle whose icon shows its state (a
   * model row's star).
   */
  stateFill?: boolean | 'accent';
  /** Placement of an action inside a rail's fixed-size slot. */
  railPlacement?: {
    coarsePointerTarget: boolean;
    visibility: keyof typeof RAIL_VISIBILITY_CLASSES;
    inset: keyof typeof RAIL_INSET_CLASSES;
  };
}

export type ButtonTouchArea =
  | 'expanded'
  | 'contained'
  | 'grown'
  | 'grown-with-icon';

type CapsuleButtonProps = CapsuleButtonBaseProps &
  (
    | {
        /** Render a circular icon-only button. */
        iconOnly: true;
        /**
         * Nest the control's corners inside the row it sits 2px inside:
         * `nested` for a sidebar row (10px), `nested-menu` for a menu or
         * picker row (8px), `nested-banner` for a 24px control 2px inside a
         * 28px sidebar banner (row radius minus 2px), so the two curves stay
         * parallel: inner radius = outer radius - inset.
         */
        iconShape?: 'default' | 'nested' | 'nested-menu' | 'nested-banner';
        /** Accessible name required for icon-only controls. */
        'aria-label': string;
        /** An icon-only control names its shortcut in its tooltip instead. */
        shortcut?: undefined;
        leadingIcon?: undefined;
      }
    | {
        iconOnly?: false;
        size?: ButtonSize;
        /** Sidebar text actions share the nested corners of adjacent icons. */
        iconShape?: 'default' | 'nested' | 'nested-menu' | 'nested-banner';
        /**
         * The keys that perform this action (`formatShortcut(id)`: `⌘P`,
         * `Ctrl P`), drawn inside the button after its label as one filled
         * chip. A labelled button carries its shortcut here rather than in a
         * tooltip.
         */
        shortcut?: string;
        /**
         * The label starts with an icon or status glyph. The glyph's own
         * side bearing already reads as space, so the start padding is
         * smaller: 8px on `compact` (12px at the end, as every label). Other
         * sizes keep their padding for now.
         */
        leadingIcon?: boolean;
      }
  );

/**
 * An action inside a sentence: inline accent text that takes the size of the
 * copy around it. The capsule-only props do not apply, so they are not
 * accepted.
 */
interface LinkButtonProps
  extends ButtonHTMLAttributes<HTMLButtonElement>, BusyButtonAppearanceProps {
  variant: ButtonLinkVariant;
  loading?: undefined;
  loadingLabel?: undefined;
  loadingSpinnerOnly?: undefined;
  spinnerTestId?: undefined;
  size?: undefined;
  iconOnly?: false;
  iconShape?: undefined;
  shortcut?: undefined;
  leadingIcon?: undefined;
  fillRow?: undefined;
  groupHover?: undefined;
  pressedHover?: undefined;
  quietWhenDisabled?: undefined;
  readOnlyAppearance?: undefined;
  contentWidth?: undefined;
  /**
   * A text link keeps its own box by default. `expanded` grows it to 44px
   * tall on a touch screen, for a link with room above and below it.
   */
  touchArea?: ButtonTouchArea;
  stateFill?: undefined;
  ink?: undefined;
  on?: undefined;
  openFill?: undefined;
  railPlacement?: undefined;
}

/**
 * `Button` with an `href`: navigation that looks like a button. It renders an
 * `<a>`, so middle-click, open in new tab and copy link keep working, and an
 * absolute web URL opens in a new tab. Use it without `href` for an action,
 * and `TextLink` for a text link.
 */
export type ButtonHrefProps = ButtonLinkProps & {
  ref?: Ref<HTMLAnchorElement>;
};

export type ButtonProps = CapsuleButtonProps | LinkButtonProps;

/** `Button` without an `href`: an action. */
export type ButtonActionProps = ButtonProps & {
  href?: undefined;
  ref?: Ref<HTMLButtonElement>;
};

/**
 * The press every button and dropdown trigger shares: a 3% scale-down while
 * the pointer is down, eased over 150ms. Pair it with `transition-transform`
 * or a property list that names `scale`: Tailwind's `scale-*` sets
 * the CSS `scale` property, which a plain `transform` entry does not ease.
 */

// An `aria-disabled` button stays in the tab order so it can announce a busy
// state (Connecting…); it keeps its variant surface, reads as unavailable at
// 60% under a not-allowed cursor, and, like `disabled`, neither presses nor
// runs its click.
// A `disabled` button stays the click target, so a click on it is swallowed
// rather than handed to a clickable row behind it (no `pointer-events-none`).
// Its look ignores hover and press instead: Tailwind sorts `disabled:` after
// `hover:` and `active:`, so each disabled class below outranks the hover or
// press class for the same property. Loader-equipped busy buttons can opt
// into retaining their variant paint; disabled semantics still block presses.
const BASE_CLASS_NAME = `focus-ring inline-flex [-webkit-tap-highlight-color:transparent] shrink-0 select-none items-center justify-center gap-1.5 transition-[opacity,transform,scale] ${BUTTON_PRESS_CLASS} before:absolute before:content-[''] disabled:scale-100 disabled:cursor-not-allowed disabled:not-data-[busy-appearance=preserved]:shadow-none aria-disabled:scale-100 aria-disabled:cursor-not-allowed`;
const ARIA_DISABLED_DIM_CLASS_NAME =
  'aria-disabled:not-data-[busy-appearance=preserved]:opacity-60';
// A read-only value keeps its ink; only the hover fill is withheld.
const READ_ONLY_CLASS_NAME = 'aria-disabled:hover:bg-transparent';

// Disabled, the label takes the disabled ink; `quietWhenDisabled` keeps the
// variant's ink at 80% instead.
const DISABLED_INK_CLASS_NAME =
  'disabled:not-data-[busy-appearance=preserved]:text-[var(--fg-disabled)] disabled:not-data-[busy-appearance=preserved]:opacity-100';
const QUIET_DISABLED_INK_CLASS_NAME =
  'disabled:not-data-[busy-appearance=preserved]:opacity-80';

// Disabled, a filled variant swaps its fill for the disabled fill. The ghost
// variants (transparent at rest) keep no fill: a disabled ghost reads as a
// dimmed icon or label, never a grey disc, and their hover fill is reset.
const DISABLED_FILL_CLASS_NAME =
  'disabled:not-data-[busy-appearance=preserved]:bg-[var(--bg-disabled)]';
const DISABLED_NO_FILL_CLASS_NAME =
  'disabled:bg-transparent aria-busy:data-[busy-appearance=preserved]:bg-transparent';

const VARIANT_CLASS_NAMES: Record<ButtonVariant, string> = {
  primary: `bg-accent fg-emphasis hover:bg-accent-hover ${DISABLED_FILL_CLASS_NAME} aria-busy:data-[busy-appearance=preserved]:bg-accent`,
  // The house secondary control surface shared with action chips and the
  // header `Open in` split control; only the ink is added here.
  secondary: `${SECONDARY_SURFACE_CLASS} ${SECONDARY_SURFACE_OPEN_CLASS} fg-primary ${DISABLED_FILL_CLASS_NAME} disabled:[background-image:none] aria-busy:data-[busy-appearance=preserved]:[background-image:none]`,
  // A 1px ring (not the hairline: with no fill to hold its edge, the half-pixel
  // ring reads too faint) and no fill, so the page shows through. The hover
  // and open looks are the translucent overlay, like `ghost`.
  outline: `bg-transparent fg-primary ring-1 ring-line-secondary hover:bg-subtle not-disabled:aria-expanded:bg-subtle ${DISABLED_NO_FILL_CLASS_NAME} disabled:ring-line-disabled aria-busy:data-[busy-appearance=preserved]:fg-primary`,
  // The page's inverse surface with the page's ink (white with dark text on a
  // dark page): a marketing header's main action that must not compete with
  // a colored hero CTA. Hover darkens the fill a step.
  inverse: `bg-inverse text-[var(--bg-base)] hover:bg-[color-mix(in_srgb,var(--bg-inverse),var(--bg-base)_12%)] ${DISABLED_FILL_CLASS_NAME} aria-busy:data-[busy-appearance=preserved]:bg-inverse`,
  ghost: `bg-transparent ${DISABLED_NO_FILL_CLASS_NAME}`,
  // A quiet destructive action beside other actions (Delete next to Edit),
  // where the filled `destructive` would outweigh the primary choice.
  'ghost-destructive': `bg-transparent fg-destructive hover:bg-destructive-subtle hover:fg-destructive-strong ${DISABLED_NO_FILL_CLASS_NAME}`,
  destructive: `bg-destructive fg-emphasis hover:bg-destructive-hover ${DISABLED_FILL_CLASS_NAME} aria-busy:data-[busy-appearance=preserved]:bg-destructive`,
};

/**
 * A ghost has no fill at rest. Its hover is the translucent overlay, so it
 * shows on any surface (a page, a card, a hovered row) instead of punching an
 * opaque hole in it. Open (a menu, `aria-expanded`) holds the hover look.
 */
const GHOST_INK_CLASS_NAMES: Record<
  ButtonInk,
  { readonly rest: string; readonly open: string }
> = {
  default: {
    rest: 'fg-secondary hover:bg-subtle hover:fg-primary aria-busy:data-[busy-appearance=preserved]:fg-secondary',
    open: 'not-disabled:aria-expanded:bg-subtle not-disabled:aria-expanded:fg-primary',
  },
  primary: {
    rest: 'fg-primary hover:bg-subtle',
    open: 'not-disabled:aria-expanded:bg-subtle',
  },
  static: { rest: 'fg-secondary', open: '' },
  warning: {
    rest: 'fg-warning hover:bg-warning-subtle hover:fg-warning-strong',
    open: 'not-disabled:aria-expanded:bg-warning-subtle not-disabled:aria-expanded:fg-warning-strong',
  },
  special: {
    rest: 'fg-special hover:bg-special-subtle hover:fg-special-strong',
    open: 'not-disabled:aria-expanded:bg-special-subtle not-disabled:aria-expanded:fg-special-strong',
  },
  inherit: {
    rest: 'hover:bg-subtle',
    open: 'not-disabled:aria-expanded:bg-subtle',
  },
  titlebar: {
    rest: 'titlebar-control-fg hover:bg-subtle',
    open: 'not-disabled:aria-expanded:bg-subtle',
  },
};

/**
 * A pressed (`aria-pressed`) or checked (`aria-checked`) ghost shows its
 * state at rest: light blue for an icon toggle (Daniil, 2026-12-22), a
 * stronger grey overlay than hover for a labelled one, amber or purple for one
 * whose ink is `warning` or `special`. With `stateFill={false}` only the ink answers, for a
 * toggle whose icon is its state (a model row's star; Daniil, 2026-11-30).
 */
const GHOST_STATE_CLASS_NAMES = {
  accent:
    'not-disabled:aria-pressed:bg-accent-subtle not-disabled:aria-pressed:fg-accent-strong not-disabled:aria-checked:bg-accent-subtle not-disabled:aria-checked:fg-accent-strong',
  grey: 'not-disabled:aria-pressed:bg-muted not-disabled:aria-pressed:fg-primary not-disabled:aria-checked:bg-muted not-disabled:aria-checked:fg-primary',
  warning:
    'not-disabled:aria-pressed:bg-warning-subtle not-disabled:aria-pressed:fg-warning-strong',
  special:
    'not-disabled:aria-pressed:bg-special-subtle not-disabled:aria-pressed:fg-special-strong',
  ink: 'not-disabled:aria-pressed:fg-primary not-disabled:aria-checked:fg-primary',
} as const;

/** The on look a caller asks for with `on`, in place of the resting ink. */
const GHOST_ON_CLASS_NAMES = {
  accent: 'bg-accent-subtle fg-accent-strong',
  warning: 'bg-warning-subtle fg-warning-strong',
  special: 'bg-special-subtle fg-special-strong',
} as const;

function ghostClassName({
  ink,
  iconOnly,
  stateFill,
  on,
  openFill,
}: {
  readonly ink: ButtonInk;
  readonly iconOnly: boolean;
  readonly stateFill: boolean | 'accent';
  readonly on: boolean;
  readonly openFill: boolean;
}): string {
  if (on) {
    return `${GHOST_ON_CLASS_NAMES[ink === 'warning' || ink === 'special' ? ink : 'accent']} ${DISABLED_NO_FILL_CLASS_NAME}`;
  }
  const state =
    stateFill === false
      ? 'ink'
      : ink === 'warning' || ink === 'special'
        ? ink
        : iconOnly || stateFill === 'accent'
          ? 'accent'
          : 'grey';
  const { rest, open } = GHOST_INK_CLASS_NAMES[ink];
  return `${VARIANT_CLASS_NAMES.ghost} ${rest} ${openFill ? open : ''} ${GHOST_STATE_CLASS_NAMES[state]}`;
}

/** `ghost-destructive` while `on`: a microphone that is listening. */
const GHOST_DESTRUCTIVE_ON_CLASS_NAME = `bg-destructive-subtle fg-destructive-strong ${DISABLED_NO_FILL_CLASS_NAME}`;

/** A sidebar banner's row corner minus the control's 2px inset. */
const NESTED_BANNER_RADIUS_CLASS_NAME =
  'rounded-[max(0px,calc(var(--radius-row)-2px))]';

/** A menu or picker row's 8px corner minus the control's 2px inset. */
const NESTED_MENU_RADIUS_CLASS_NAME = 'rounded-[calc(var(--radius-md)-2px)]';

// The `link` variant: an action that reads as a text link inside a sentence
// (Retry, Open settings). It takes the size of the copy around it, so no
// height, padding, radius or label size applies, and it does not press-scale.
// Same ink as `TextLink`'s `accent` variant, so a link and a link action match.
const LINK_CLASS_NAME =
  'focus-ring rounded font-medium fg-accent hover:underline disabled:cursor-not-allowed disabled:no-underline disabled:not-data-[busy-appearance=preserved]:fg-disabled aria-disabled:cursor-not-allowed aria-disabled:no-underline aria-disabled:not-data-[busy-appearance=preserved]:opacity-60';

/**
 * `size="field"`: a dropdown or picker, which copies the 28px `TextInput`
 * beside it (docs/design/forms.md). The same box, edge and regular weight, no
 * fill on hover and no press.
 */
const FIELD_SIZE_CLASS_NAME = `inline-flex h-7 [-webkit-tap-highlight-color:transparent] shrink-0 select-none items-center justify-center gap-1.5 rounded-row bg-transparent px-2.5 text-xs font-normal fg-primary pointer-coarse:h-11 ${DROPDOWN_FIELD_EDGE_CLASS} aria-disabled:cursor-not-allowed`;

/** The sizes of an action: all but the dropdown's field. */
type ActionSize = Exclude<IconButtonSize, 'field'>;

// Shape and label size belong to the size, so no two sizes carry each other's
// radius or type.
const SIZE_CLASS_NAMES: Record<ActionSize, string> = {
  '2xs': 'h-5 text-xs',
  xs: 'h-6 text-xs',
  sm: 'h-7 text-s',
  md: 'h-8 text-s',
  lg: 'h-9 text-s',
  compact: 'h-7 text-xs',
};

const SIZE_WEIGHT_CLASS_NAMES: Record<ActionSize, string> = {
  '2xs': 'font-medium',
  xs: 'font-medium',
  sm: 'font-medium',
  md: 'font-medium',
  lg: 'font-medium',
  compact: 'font-medium',
};

const SIZE_RADIUS_CLASS_NAMES: Record<ActionSize, string> = {
  '2xs': 'rounded-sm',
  xs: 'rounded-full',
  sm: 'rounded-full',
  md: 'rounded-full',
  lg: 'rounded-full',
  compact: 'rounded-full',
};

/**
 * Sidebar row corners nest: the 28px control's 2px inset from a 32px row
 * subtracts 2px from the row radius. A control that fills the row keeps its
 * radius. Shared with the rail's native section/destructive tones.
 */

// The `before:` hit area is the button's own box, and 4px more on every side
// for the 20px button, which is small for a mouse too.
const HIT_AREA_CLASS_NAME = 'before:inset-x-0';
const SMALL_HIT_AREA_CLASS_NAME = 'before:-inset-1';

// On a coarse pointer the `before:` hit area grows to 44px: up and down for
// every button, and sideways too for an icon-only one. `touchArea="contained"`
// leaves both out, and `grown` sizes the button itself.
const GROWN_CLASS_NAMES: Record<ButtonTouchArea, string> = {
  expanded: '',
  contained: '',
  grown: 'pointer-coarse:min-h-11 pointer-coarse:min-w-11',
  'grown-with-icon':
    'pointer-coarse:min-h-11 pointer-coarse:min-w-11 pointer-coarse:[&>svg]:size-5',
};
const COARSE_HIT_Y_CLASS_NAMES: Record<ActionSize, string> = {
  '2xs': 'pointer-coarse:before:-inset-y-3',
  xs: 'pointer-coarse:before:-inset-y-2.5',
  sm: 'pointer-coarse:before:-inset-y-2',
  md: 'pointer-coarse:before:-inset-y-1.5',
  lg: 'pointer-coarse:before:-inset-y-1',
  compact: 'pointer-coarse:before:-inset-y-2',
};

const COARSE_HIT_X_CLASS_NAMES: Record<ActionSize, string> = {
  '2xs': 'pointer-coarse:before:-inset-x-3',
  xs: 'pointer-coarse:before:-inset-x-2.5',
  sm: 'pointer-coarse:before:-inset-x-2',
  md: 'pointer-coarse:before:-inset-x-1.5',
  lg: 'pointer-coarse:before:-inset-x-1',
  compact: 'pointer-coarse:before:-inset-x-2',
};

const COARSE_LINK_HIT_CLASS_NAME =
  "pointer-coarse:before:absolute pointer-coarse:before:inset-x-0 pointer-coarse:before:-inset-y-3.5 pointer-coarse:before:content-['']";

// A pill's round ends eat into its side padding, so the small pill gets the
// same 12px as `md` (Daniil, 2026-12-01: 10px read as about 6).
const LABEL_SIZE_CLASS_NAMES: Record<ActionSize, string> = {
  '2xs': 'px-0',
  xs: 'px-2',
  sm: 'px-3',
  md: 'px-3',
  lg: 'px-4',
  compact: 'px-3',
};

// A label that starts with an icon (`leadingIcon`): a smaller start, the
// same end. Only `compact` has its own value so far.
const LEADING_ICON_SIZE_CLASS_NAMES: Record<ActionSize, string> = {
  ...LABEL_SIZE_CLASS_NAMES,
  compact: 'pl-2 pr-3',
};

// With a shortcut chip at the end, the end padding equals the chip's inset
// from the top and bottom ((height - 18px chip) / 2), so the chip's capsule
// stays concentric with the button's end cap.
const SHORTCUT_END_PADDING_CLASS_NAMES: Record<IconButtonSize, string> = {
  '2xs': '',
  xs: 'pr-0.75',
  sm: 'pr-1.25',
  md: 'pr-1.75',
  lg: 'pr-2.25',
  compact: 'pr-1.25',
  field: 'pr-1.25',
};

const ICON_ONLY_SIZE_CLASS_NAMES: Record<ActionSize, string> = {
  // A 14px glyph at most; a smaller one keeps its size.
  '2xs': 'w-5 px-0 [&_svg]:max-h-3.5 [&_svg]:max-w-3.5',
  // The 24px button holds a 14px glyph, whatever size its caller drew.
  xs: 'w-6 px-0 [&_svg]:size-3.5',
  sm: 'w-7 px-0',
  md: 'w-8 px-0',
  lg: 'w-9 px-0',
  compact: 'w-7 px-0',
};

// The overlay replaces the coarse-pointer `before:` hit area; `static` and the
// press scale are inline because Tailwind emits `relative` after `static`.
const FILL_ROW_CLASS_NAME =
  "before:hidden after:absolute after:inset-0 after:rounded-lg after:content-['']";
const FILL_ROW_STYLE: CSSProperties = {
  position: 'static',
  transform: 'none',
  scale: 'none',
};

/** Each variant's hover look, painted by the `group/checklist` row's hover. */
const FILL_ROW_HOVER_CLASS_NAMES: Record<ButtonVariant, string> = {
  primary: 'group-hover/checklist:bg-accent-hover',
  // Written out in full: Tailwind generates only the classes it finds in
  // source, so a class built by string replacement never gets a rule.
  secondary:
    'group-hover/checklist:[background-image:linear-gradient(var(--bg-subtle),var(--bg-subtle))]',
  outline: 'group-hover/checklist:bg-subtle',
  inverse:
    'group-hover/checklist:bg-[color-mix(in_srgb,var(--bg-inverse),var(--bg-base)_12%)]',
  ghost: 'group-hover/checklist:bg-subtle group-hover/checklist:fg-primary',
  'ghost-destructive':
    'group-hover/checklist:bg-destructive-subtle group-hover/checklist:fg-destructive-strong',
  destructive: 'group-hover/checklist:bg-destructive-hover',
};

/**
 * Each variant's hover look, painted by the enclosing `group/gitaction`'s
 * hover (`groupHover`). `enabled:` keeps a disabled button out of it.
 */
const GROUP_HOVER_CLASS_NAMES: Record<ButtonVariant, string> = {
  primary: 'enabled:group-hover/gitaction:bg-accent-hover',
  secondary:
    'enabled:group-hover/gitaction:[background-image:linear-gradient(var(--bg-subtle),var(--bg-subtle))]',
  outline: 'enabled:group-hover/gitaction:bg-subtle',
  inverse:
    'enabled:group-hover/gitaction:bg-[color-mix(in_srgb,var(--bg-inverse),var(--bg-base)_12%)]',
  ghost:
    'enabled:group-hover/gitaction:bg-subtle enabled:group-hover/gitaction:fg-primary',
  'ghost-destructive':
    'enabled:group-hover/gitaction:bg-destructive-subtle enabled:group-hover/gitaction:fg-destructive-strong',
  destructive: 'enabled:group-hover/gitaction:bg-destructive-hover',
};

/** Each variant's hover look, held while the toggle is pressed (`pressedHover`). */
const PRESSED_HOVER_CLASS_NAMES: Record<ButtonVariant, string> = {
  primary: 'enabled:aria-pressed:bg-accent-hover',
  secondary:
    'enabled:aria-pressed:[background-image:linear-gradient(var(--bg-subtle),var(--bg-subtle))]',
  outline: 'enabled:aria-pressed:bg-subtle',
  inverse:
    'enabled:aria-pressed:bg-[color-mix(in_srgb,var(--bg-inverse),var(--bg-base)_12%)]',
  ghost: 'enabled:aria-pressed:bg-subtle enabled:aria-pressed:fg-primary',
  'ghost-destructive':
    'enabled:aria-pressed:bg-destructive-subtle enabled:aria-pressed:fg-destructive-strong',
  destructive: 'enabled:aria-pressed:bg-destructive-hover',
};

// The button is the containing block for its `before:` hit area, so it is
// `relative` unless the caller's placement already positions it: Tailwind
// emits `.relative` after `.absolute`, so both on one element would silently
// drop the caller's `absolute`. An absolute, fixed or sticky button contains
// the hit area itself. A pseudo-element's position (`after:absolute`) is not
// the button's.
const CALLER_POSITIONS = new Set(['absolute', 'fixed', 'sticky']);
const PSEUDO_ELEMENT_VARIANTS = new Set(['before', 'after']);

function positionsItself(className: string): boolean {
  return className.split(/\s+/).some((token) => {
    const parts = token.split(':');
    const utility = (parts.pop() ?? '').replace(/^!|!$/g, '');
    return (
      CALLER_POSITIONS.has(utility) &&
      !parts.some((variant) => PSEUDO_ELEMENT_VARIANTS.has(variant))
    );
  });
}

/**
 * Button styling for elements that must NOT be a `<button>`.
 *
 * A primary navigation rendered as a `<button onClick={navigate}>` loses
 * middle-click, cmd/ctrl-click to open in a new tab, right-click to copy the
 * link, and the browser's status-bar URL preview. An `<a href>` carrying this
 * class keeps all of that while staying pixel-identical to {@link Button}, so
 * the two never drift.
 */
export function buttonClassName({
  variant = 'secondary',
  size = 'md',
  multiline = false,
  iconOnly = false,
  iconShape = 'default',
  leadingIcon = false,
  groupHover = false,
  pressedHover = false,
  quietWhenDisabled = false,
  readOnlyAppearance = false,
  contentWidth = false,
  touchArea,
  stateFill = true,
  ink = 'default',
  on = false,
  openFill = true,
  className = '',
}: {
  variant?: ButtonVariant | ButtonLinkVariant;
  size?: IconButtonSize;
  multiline?: boolean;
  iconOnly?: boolean;
  leadingIcon?: boolean;
  iconShape?: 'default' | 'nested' | 'nested-menu' | 'nested-banner';
  groupHover?: boolean;
  pressedHover?: boolean;
  quietWhenDisabled?: boolean;
  readOnlyAppearance?: boolean;
  contentWidth?: boolean;
  touchArea?: ButtonTouchArea;
  stateFill?: boolean | 'accent';
  ink?: ButtonInk;
  on?: boolean;
  openFill?: boolean;
  className?: string;
} = {}): string {
  if (variant === 'link') {
    const touch =
      touchArea === 'expanded'
        ? `${positionsItself(className) ? '' : 'relative '}${COARSE_LINK_HIT_CLASS_NAME} `
        : '';
    return `${touch}${LINK_CLASS_NAME} ${className}`;
  }
  if (size === 'field') {
    return `${FIELD_SIZE_CLASS_NAME} ${readOnlyAppearance ? '' : ARIA_DISABLED_DIM_CLASS_NAME} ${className}`;
  }
  // A text link keeps its own box by default; a capsule grows its hit area.
  const hitArea = touchArea ?? 'expanded';
  const position = positionsItself(className) ? '' : 'relative ';
  const radiusClassName =
    iconShape === 'nested'
      ? nestedIconButtonRadiusClassName(size)
      : iconShape === 'nested-menu'
        ? NESTED_MENU_RADIUS_CLASS_NAME
        : iconShape === 'nested-banner'
          ? NESTED_BANNER_RADIUS_CLASS_NAME
          : SIZE_RADIUS_CLASS_NAMES[size];
  const contentSizeClassName = iconOnly
    ? contentWidth
      ? 'px-0'
      : ICON_ONLY_SIZE_CLASS_NAMES[size]
    : iconShape === 'nested' && size === 'compact'
      ? 'px-2.5'
      : leadingIcon
        ? LEADING_ICON_SIZE_CLASS_NAMES[size]
        : LABEL_SIZE_CLASS_NAMES[size];
  const states = [
    quietWhenDisabled ? QUIET_DISABLED_INK_CLASS_NAME : DISABLED_INK_CLASS_NAME,
    readOnlyAppearance ? READ_ONLY_CLASS_NAME : ARIA_DISABLED_DIM_CLASS_NAME,
    groupHover ? GROUP_HOVER_CLASS_NAMES[variant] : '',
    // An icon toggle's on look is the ghost's own light blue.
    pressedHover && !(iconOnly && variant === 'ghost')
      ? PRESSED_HOVER_CLASS_NAMES[variant]
      : '',
    size === '2xs' ? SMALL_HIT_AREA_CLASS_NAME : HIT_AREA_CLASS_NAME,
    hitArea === 'expanded' ? COARSE_HIT_Y_CLASS_NAMES[size] : '',
    hitArea === 'expanded' && iconOnly ? COARSE_HIT_X_CLASS_NAMES[size] : '',
    GROWN_CLASS_NAMES[hitArea],
  ]
    .filter(Boolean)
    .join(' ');
  const heightClassName = multiline
    ? 'min-h-11 py-2 text-s'
    : `max-h-9 ${SIZE_CLASS_NAMES[size]}`;
  const variantClassName =
    variant === 'ghost'
      ? ghostClassName({ ink, iconOnly, stateFill, on, openFill })
      : variant === 'ghost-destructive' && on
        ? GHOST_DESTRUCTIVE_ON_CLASS_NAME
        : VARIANT_CLASS_NAMES[variant];
  return `${position}${BASE_CLASS_NAME} ${SIZE_WEIGHT_CLASS_NAMES[size]} ${states} ${variantClassName} ${heightClassName} ${radiusClassName} ${contentSizeClassName} ${className}`;
}

const CONTROL_RECIPES = {
  ...APP_CONTROL_RECIPES,
  ...DESKTOP_CONTROL_RECIPES,
  ...SHARED_CONTROL_RECIPES,
  ...WEB_CONTROL_RECIPES,
};

type ControlAppearance = {
  [Name in keyof typeof CONTROL_RECIPES]: (typeof CONTROL_RECIPES)[Name] extends (
    appearance: infer State,
  ) => string
    ? State
    : undefined;
};

const controlRecipes: {
  [Name in keyof ControlAppearance]:
    | string
    | ((appearance: ControlAppearance[Name]) => string);
} = CONTROL_RECIPES;

export type ControlButtonPresentation = keyof ControlAppearance;

export type ControlButtonProps = ButtonHTMLAttributes<HTMLButtonElement> &
  ButtonLoadingProps & { readonly excludeFromAutocapture?: boolean } & {
    [Name in ControlButtonPresentation]: {
      readonly presentation: Name;
    } & (ControlAppearance[Name] extends undefined
      ? { readonly appearance?: undefined }
      : { readonly appearance: ControlAppearance[Name] });
  }[ControlButtonPresentation];

function controlButtonClasses<Name extends ControlButtonPresentation>(
  presentation: Name,
  appearance: ControlAppearance[Name] | undefined,
): string {
  const recipe = controlRecipes[presentation];
  if (typeof recipe === 'string') return recipe;
  return appearance === undefined ? '' : recipe(appearance);
}

/** A native control whose paint and geometry belong to a named widget. */
export const ControlButton = forwardRef<HTMLButtonElement, ControlButtonProps>(
  function ControlButton(
    {
      presentation,
      appearance,
      className,
      excludeFromAutocapture,
      type = 'button',
      loading,
      loadingLabel,
      loadingSpinnerOnly,
      spinnerTestId,
      children,
      ...props
    },
    ref,
  ): JSX.Element {
    const recipe = controlButtonClasses(presentation, appearance);
    const classes = [
      recipe,
      className,
      excludeFromAutocapture && AUTOCAPTURE_EXCLUDE_CLASSES,
    ]
      .filter(Boolean)
      .join(' ');
    if (loading === undefined) {
      return (
        <button
          {...props}
          ref={ref}
          type={type}
          data-control={presentation}
          className={classes}
        >
          {children}
        </button>
      );
    }
    // A loading control reports its work the way a loading `Button` does.
    const ariaDisabled = loading || props['aria-disabled'];
    return (
      <button
        {...props}
        aria-disabled={ariaDisabled}
        aria-busy={loading}
        onClick={
          isAriaDisabled(ariaDisabled) ? swallowUnavailableClick : props.onClick
        }
        ref={ref}
        type={type}
        data-control={presentation}
        className={classes}
      >
        <BusyLayers
          busy={loading}
          busyLabel={loadingLabel}
          spinnerOnly={loadingSpinnerOnly}
          spinnerTestId={spinnerTestId}
          presentation={BUSY_LAYERS_PRESENTATION[presentation] ?? 'app'}
        >
          {children}
        </BusyLayers>
      </button>
    );
  },
);

/** Controls whose busy label keeps a wider spinner gap than the house pill. */
const BUSY_LAYERS_PRESENTATION: Partial<
  Record<ControlButtonPresentation, BusyLayersPresentation>
> = {
  'share-lander-primary': 'share-lander',
};

/**
 * Canonical button shared by desktop and web: an action, or, with `href`,
 * navigation that looks like one (an `<a>`).
 *
 * Navigation rows, tabs, disclosure controls, and switch tracks should keep
 * their purpose-built semantics instead of using this primitive.
 */
export function Button(props: ButtonHrefProps): JSX.Element;
export function Button(props: ButtonActionProps): JSX.Element;
export function Button(
  props: ButtonHrefProps | ButtonActionProps,
): JSX.Element {
  return props.href === undefined ? (
    <QuietAwareActionButton {...props} />
  ) : (
    renderHrefButton(props)
  );
}

/**
 * The action button's markup. `quietSecondary` is true in a Settings row's
 * control; `QuietAwareActionButton` reads it and is the only caller.
 */
export function renderActionButton(
  {
    variant = 'secondary',
    size = 'md',
    iconOnly = false,
    iconShape = 'default',
    leadingIcon = false,
    fillRow = false,
    groupHover = false,
    pressedHover = false,
    quietWhenDisabled = false,
    readOnlyAppearance = false,
    contentWidth = false,
    busyAppearance = 'default',
    touchArea,
    stateFill,
    ink,
    on,
    openFill,
    railPlacement,
    type = 'button',
    className = '',
    style,
    children,
    shortcut,
    loading,
    loadingLabel,
    loadingSpinnerOnly,
    spinnerTestId,
    ref,
    ...rest
  }: ButtonActionProps,
  quietSecondary: boolean,
): JSX.Element {
  const shownVariant =
    // A `field` button is a dropdown or picker, which keeps its field edge.
    quietSecondary && variant === 'secondary' && size !== 'field'
      ? 'ghost'
      : variant;
  // A loading button reports its work: busy, and unavailable while busy.
  const props =
    loading === undefined
      ? rest
      : {
          ...rest,
          'aria-disabled': loading || rest['aria-disabled'],
          'aria-busy': loading,
        };
  const withShortcut = !iconOnly && shortcut !== undefined && shortcut !== '';
  const railClasses = railPlacement
    ? [
        railPlacement.coarsePointerTarget ? '' : 'pointer-coarse:before:hidden',
        RAIL_VISIBILITY_CLASSES[railPlacement.visibility],
        RAIL_INSET_CLASSES[railPlacement.inset],
      ]
        .filter(Boolean)
        .join(' ')
    : '';
  // A row's ghost text button has no edge to show its inset, so it sits
  // 2px closer to the row's right edge than a filled control would.
  const rowEndAlign =
    quietSecondary &&
    !iconOnly &&
    (shownVariant === 'ghost' || shownVariant === 'ghost-destructive')
      ? 'last:-mr-0.5'
      : '';
  const placementClassName = [
    rowEndAlign,
    withShortcut ? SHORTCUT_END_PADDING_CLASS_NAMES[size] : '',
    className,
    railClasses,
  ]
    .filter(Boolean)
    .join(' ');
  const preserveBusyAppearance =
    busyAppearance === 'preserved' &&
    (props['aria-busy'] === true || props['aria-busy'] === 'true');
  return (
    <button
      ref={ref}
      type={type}
      className={buttonClassName({
        variant: shownVariant,
        size: size,
        iconOnly,
        iconShape,
        leadingIcon,
        groupHover,
        pressedHover,
        quietWhenDisabled,
        readOnlyAppearance,
        contentWidth,
        touchArea,
        ...(stateFill === undefined ? {} : { stateFill }),
        ...(ink === undefined ? {} : { ink }),
        ...(on === undefined ? {} : { on }),
        ...(openFill === undefined ? {} : { openFill }),
        className: fillRow
          ? `${FILL_ROW_CLASS_NAME} ${shownVariant === 'link' ? '' : FILL_ROW_HOVER_CLASS_NAMES[shownVariant]} ${placementClassName}`
          : placementClassName,
      })}
      style={fillRow ? { ...FILL_ROW_STYLE, ...style } : style}
      {...props}
      data-busy-appearance={preserveBusyAppearance ? 'preserved' : undefined}
      onClick={
        isAriaDisabled(props['aria-disabled'])
          ? swallowUnavailableClick
          : props.onClick
      }
    >
      {loading === undefined ? (
        children
      ) : (
        <BusyLayers
          busy={loading}
          busyLabel={loadingLabel}
          spinnerOnly={loadingSpinnerOnly ?? quietSecondary}
          spinnerTestId={spinnerTestId}
        >
          {children}
        </BusyLayers>
      )}
      {withShortcut && <KbdChip shortcut={shortcut} />}
    </button>
  );
}

function renderHrefButton(props: ButtonHrefProps): JSX.Element {
  return <ButtonHrefAnchor {...props} />;
}

/** `aria-disabled` as React accepts it: a boolean or its string form. */
export function isAriaDisabled(
  value: ButtonHTMLAttributes<HTMLButtonElement>['aria-disabled'],
): boolean {
  return value === true || value === 'true';
}

/**
 * The click of a button that is unavailable but focusable: it runs nothing,
 * and cancelling it stops a submit button from submitting its form, Enter in
 * a field included.
 */
export function swallowUnavailableClick(event: MouseEvent): void {
  event.preventDefault();
}
