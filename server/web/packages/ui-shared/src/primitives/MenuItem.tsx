import {
  createContext,
  forwardRef,
  useContext,
  type AnchorHTMLAttributes,
  type ButtonHTMLAttributes,
  type HTMLAttributes,
  type JSX,
  type ReactNode,
} from 'react';
import { ControlButton, type ControlButtonProps } from './Button';
import { OPERATIONAL_STATUS_COLORS } from '../lib/operational-status-colors';

/**
 * The row's ink and hover surface. The `status-*` tones are the operational
 * inks for a row whose label reports its subject's own state: the sidebar's
 * More menu inks the Remote Control row `status-success` while connected,
 * `status-active` while reconnecting, and `status-failed` once disconnected.
 * They bind to the hue-stable `fg-status-*` roles rather than the theme
 * intents, matching the app's other operational indicators, and keep the
 * default hover surface.
 */
export type MenuItemTone =
  | 'default'
  /** Supporting ink, for disclosure rows such as a picker's Legacy models. */
  | 'tertiary'
  | 'accent'
  | 'info'
  | 'destructive'
  | 'status-success'
  | 'status-active'
  | 'status-failed';

/**
 * Operational tint for a row whose subject is currently running (`active`) or
 * has something new to look at (`unread`): the sidebar's More menu paints the
 * App Advisor and Claude Workers rows this way. The row keeps its default ink
 * and hover surface; only the resting background is tinted.
 */
export type MenuItemStatus = 'active' | 'unread';

/**
 * Attention ink for a row whose subject needs the user: the account menu's
 * Usage row turns amber (`warning`) as a quota nears its limit and red
 * (`critical`) once it is reached. Only the ink changes; the hover surface,
 * and the muted surface when `selected`, stay the row's own. The alert
 * replaces the default ink rather than riding beside it: `fg-destructive`
 * sorts before `fg-primary` in the stylesheet, so an appended class never
 * painted.
 */
export type MenuItemAlert = 'warning' | 'critical';

/**
 * Inset between the surface edge and its contents. `menu` is the 4px row
 * inset that keeps the 12px surface and 8px row corners concentric. `controls`
 * (8px) suits a grouped control such as a segmented toggle, `readout`
 * (12px) a read-only popover whose text sits where a menu's row text does
 * (4px surface plus 8px row), `content` (16px) a dialog-style popover
 * with copy, switches, and fields, and `none` a popover body that lays out
 * its own sections to the surface's edges (a sticky header, a rule).
 */
export type MenuSurfacePadding =
  | 'menu'
  | 'controls'
  | 'readout'
  | 'content'
  | 'none';

/**
 * `picker` is the flagship picker anatomy (`.canopy-picker-menu`): the
 * surface's width follows its longest option between the shared 160px/trigger
 * minimum and the 320px/viewport cap, it lays out as a clipping flex column, and its
 * vertical inset moves to the list content. `Picker` sets it.
 */
export type MenuSurfaceShell =
  | 'menu'
  | 'content-menu'
  | 'picker'
  /**
   * The harness model picker's framed shell. Its width comes from
   * `.canopy-picker-menu` and the picker's width variables, which the model
   * picker sets.
   */
  | 'model-picker'
  /** `model-picker` with the tinted selected row. */
  | 'model-picker-highlight'
  /** The older fixed-height harness browser. */
  | 'model-browser'
  /**
   * No surface of its own, for floating content that draws its own (a pill,
   * a hover card): the floating layer only places it. Padding still applies,
   * as the pointer bridge between a hover card and its trigger.
   */
  | 'bare';

const SURFACE_SHELL_CLASS_NAMES: Record<MenuSurfaceShell, string> = {
  menu: '',
  'content-menu': ' canopy-floating-menu-content',
  picker: ' canopy-picker-menu',
  'model-picker':
    ' canopy-picker-menu canopy-model-picker-shell relative flex flex-col',
  'model-picker-highlight':
    ' canopy-picker-menu canopy-model-picker-shell canopy-model-picker-highlight-selection relative flex flex-col',
  'model-browser': ' h-76 max-h-[calc(100dvh-16px)] w-92',
  bare: '',
};

export interface MenuSurfaceProps extends HTMLAttributes<HTMLDivElement> {
  padding?: MenuSurfacePadding;
  shell?: MenuSurfaceShell;
}

export interface MenuItemProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  /** Use native button semantics when the control is outside a menu. */
  readonly asButton?: boolean;
  /** Touch-sized overflow rows in the chat composer toolbar. */
  readonly presentation?: 'standard' | 'composer-overflow';
  tone?: MenuItemTone;
  /**
   * The row is where you are: it opens the page or window already shown, so
   * it keeps a lasting fill, like a list's selected row. The caller exposes
   * that state (`aria-current`, `aria-pressed`). A chosen option takes a
   * checkmark instead (`role="menuitemradio"` with `aria-checked`), never
   * this fill (interaction.md, Decisions, 2026-12-12). A `composer-overflow`
   * row draws no fill; there it only raises a checked toggle's ink.
   */
  selected?: boolean;
  /** The row's submenu is open; it keeps a hover surface while it is. */
  expanded?: boolean;
  /**
   * Set by a list whose arrow keys move a highlight while focus stays in a
   * text field (the composer's + menu). `active` is the highlighted row and
   * takes the hover surface; `quiet` is every other row, which draws no hover
   * fill, so a resting pointer never lights a second row. Leave it out while
   * the pointer leads.
   */
  highlight?: 'active' | 'quiet';
  /**
   * Skips layout and paint while the row is off screen, for a long catalog
   * that is not windowed. The row's height is fixed, so scrolling is stable.
   */
  deferOffscreen?: boolean;
  /**
   * A two-line row: a label with its description beneath it. The fixed 32px
   * height gives way to 8px of vertical padding; the icon sits the shared 8px
   * from the text.
   */
  multiline?: boolean;
  /**
   * Raises the row to the 44px touch-target floor on every pointer. Rows
   * already reach it on a coarse pointer, so `'coarse'` is the default
   * behaviour; `true` is for a touch surface a fine pointer can still drive.
   * A minimum, so the fixed height and centered content are otherwise
   * unchanged.
   */
  touchTarget?: boolean | 'coarse';
  status?: MenuItemStatus;
  alert?: MenuItemAlert;
}

const ITEM_TONE_CLASS_NAMES: Record<MenuItemTone, string> = {
  default: 'fg-primary',
  tertiary: 'fg-tertiary',
  accent: 'bg-accent fg-emphasis',
  info: 'fg-info',
  destructive: 'fg-destructive',
  'status-success': OPERATIONAL_STATUS_COLORS.success.foreground,
  'status-active': OPERATIONAL_STATUS_COLORS.active.foreground,
  'status-failed': OPERATIONAL_STATUS_COLORS.failed.foreground,
};

/** The hover surface of a tone that does not use the shared subtle fill. */
const ITEM_TONE_HOVER_CLASS_NAMES: Partial<Record<MenuItemTone, string>> = {
  accent:
    'enabled:hover:[background-image:linear-gradient(var(--bg-subtle),var(--bg-subtle))]',
  // Half the `-subtle` tint (8% red): at the full 16% the hovered row was the
  // loudest thing in the menu.
  destructive: 'enabled:hover:bg-destructive-subtle/50',
};

const ITEM_STATUS_CLASS_NAMES: Record<MenuItemStatus, string> = {
  active: OPERATIONAL_STATUS_COLORS.active.backgroundSubtle,
  unread: OPERATIONAL_STATUS_COLORS.unread.backgroundSubtle,
};

const ITEM_ALERT_INK_CLASS_NAMES: Record<MenuItemAlert, string> = {
  warning: 'fg-warning',
  critical: 'fg-destructive',
};

const SURFACE_PADDING_CLASS_NAMES: Record<MenuSurfacePadding, string> = {
  menu: 'p-1',
  controls: 'p-2',
  readout: 'p-3',
  content: 'p-4',
  none: 'p-0',
};

/**
 * The surface's hairline edge (CAN-8222). An outer ring, not an inset one:
 * an inset ring paints under the surface's children, so a band that bleeds
 * to the edge (a picker's search header, a popover footer, `padding="none"`
 * content) would cover it. A ring is its own box-shadow layer, so it adds to
 * `shadow-xl` instead of replacing it.
 */
const SURFACE_EDGE_CLASS_NAME =
  'ring-[length:var(--border-hairline)] ring-line-secondary';

/**
 * Canonical dropdown surface shared by desktop and web.
 *
 * The 12px outer radius, 4px inset, and 8px item radius form concentric
 * corners. Callers may set positioning, width, and max-height; visual surface
 * geometry belongs here so every menu responds to design-system changes.
 */
export const MenuSurface = forwardRef<HTMLDivElement, MenuSurfaceProps>(
  function MenuSurface(
    {
      className = '',
      padding = 'menu',
      shell = 'menu',
      role = 'menu',
      ...props
    },
    ref,
  ): JSX.Element {
    return (
      <div
        ref={ref}
        role={role}
        // A surface can hold focus itself (menus and dialogs fall back to it);
        // as a container it draws no outline, which would otherwise be the
        // browser's default ring in the system accent colour. Its rows and
        // controls keep their own focus rings.
        className={`${shell === 'bare' ? '' : `rounded-lg bg-quaternary shadow-xl ${SURFACE_EDGE_CLASS_NAME} `}outline-none ${SURFACE_PADDING_CLASS_NAMES[padding]}${SURFACE_SHELL_CLASS_NAMES[shell]} ${className}`}
        {...props}
      />
    );
  },
);

MenuSurface.displayName = 'MenuSurface';

/**
 * How a menu draws its rows, set once by the menu. `body` text with icons in
 * the row's ink is the default. A quieter menu (the sidebar's row menus)
 * takes `small` text, one step down the type scale, and `tertiary` icons, so
 * the labels lead and the glyphs recede. A row whose ink carries meaning
 * (destructive, an alert) or that is disabled keeps its own icon ink.
 */
export interface MenuRowStyle {
  readonly textStyle: 'body' | 'small';
  readonly iconTone: 'inherit' | 'tertiary';
  /**
   * The rows' corner radius: the menu's own (`menu`, the default), or the
   * sidebar rows' `--radius-row` (`row`) for a list of rows that sits beside
   * the sidebar, such as the Activity card. `large` (16px) nests in a surface
   * with 20px corners: the composer's menus, which match the composer's box.
   */
  readonly corners?: 'menu' | 'row' | 'large';
}

const ROW_CORNER_CLASS_NAMES: Record<
  NonNullable<MenuRowStyle['corners']>,
  string
> = {
  menu: 'rounded-md',
  row: 'rounded-row',
  large: 'rounded-xl',
};

export const DEFAULT_MENU_ROW_STYLE: MenuRowStyle = {
  textStyle: 'body',
  iconTone: 'inherit',
};

/** The composer's menus: standard rows whose corners nest in its 20px box. */
export const COMPOSER_MENU_ROW_STYLE: MenuRowStyle = {
  textStyle: 'body',
  iconTone: 'inherit',
  corners: 'large',
};

/** Small text and tertiary icons: the sidebar's row menus (early access). */
export const QUIET_MENU_ROW_STYLE: MenuRowStyle = {
  textStyle: 'small',
  iconTone: 'tertiary',
};

const MenuRowStyleContext = createContext<MenuRowStyle>(DEFAULT_MENU_ROW_STYLE);

/** The row style of the nearest menu; a menu's plain labels follow it. */
export function useMenuRowStyle(): MenuRowStyle {
  return useContext(MenuRowStyleContext);
}

/** True inside a plain row, whose icon may take the menu's quieter tone. */
const PlainRowContext = createContext(false);

export function MenuRowStyleProvider({
  value,
  children,
}: {
  readonly value: MenuRowStyle;
  readonly children: ReactNode;
}): JSX.Element {
  return (
    <MenuRowStyleContext.Provider value={value}>
      {children}
    </MenuRowStyleContext.Provider>
  );
}

/** Canonical action row for a dropdown menu. */
export const MenuItem = forwardRef<HTMLButtonElement, MenuItemProps>(
  function MenuItem(
    {
      className = '',
      tone = 'default',
      selected = false,
      expanded = false,
      highlight,
      deferOffscreen = false,
      multiline = false,
      touchTarget = false,
      status,
      alert,
      type = 'button',
      asButton = false,
      presentation = 'standard',
      role = asButton ? undefined : 'menuitem',
      children,
      ...props
    },
    ref,
  ): JSX.Element {
    const rowStyle = useContext(MenuRowStyleContext);
    const plainRow =
      alert === undefined &&
      !selected &&
      props.disabled !== true &&
      (tone === 'default' || tone === 'tertiary');
    const textClassName = rowStyle.textStyle === 'small' ? 'text-xs' : 'text-s';
    const cornersClassName = ROW_CORNER_CLASS_NAMES[rowStyle.corners ?? 'menu'];
    const geometryClassName = multiline
      ? // Two-line rows get 8px above and below, like the menu's 32px rows
        // give a single line (8px over a 16px icon).
        `flex w-full items-center gap-2 ${cornersClassName} px-2 py-2`
      : `flex h-8 w-full items-center gap-2 ${cornersClassName} px-2`;
    // Selected outranks the tone; an alert keeps the selected surface but takes
    // over the ink.
    const surfaceClassName = alert
      ? `${ITEM_ALERT_INK_CLASS_NAMES[alert]} ${
          selected
            ? 'bg-muted enabled:hover:bg-muted'
            : 'enabled:hover:bg-subtle'
        }`
      : selected
        ? 'bg-muted fg-primary enabled:hover:bg-muted'
        : `${ITEM_TONE_CLASS_NAMES[tone]}${
            highlight === 'quiet'
              ? ''
              : ` ${ITEM_TONE_HOVER_CLASS_NAMES[tone] ?? 'enabled:hover:bg-subtle'}`
          }${expanded || highlight === 'active' ? ' bg-subtle' : ''}`;
    // Keyboard focus takes the row's hover fill, so a destructive row keeps
    // its red tint whether it is pointed at or arrowed onto.
    const focusClassName =
      !alert && !selected && tone === 'destructive'
        ? 'focus-visible:bg-destructive-subtle/50'
        : 'focus-visible:bg-subtle';
    const presentationClassName =
      presentation === 'composer-overflow'
        ? `flex min-h-11 w-full items-center gap-2.5 px-3 rounded-md text-left text-s transition-colors enabled:hover:bg-subtle focus-visible:bg-subtle focus:outline-none disabled:cursor-not-allowed disabled:fg-disabled ${selected ? 'fg-primary' : 'fg-secondary'}`
        : `canopy-dropdown-menu-item outline-none ${geometryClassName} text-left ${textClassName} font-normal transition-colors ${focusClassName} disabled:cursor-not-allowed disabled:fg-disabled disabled:opacity-100 disabled:hover:bg-transparent ${surfaceClassName} ${status ? ITEM_STATUS_CLASS_NAMES[status] : ''} ${touchTarget === true ? 'min-h-11' : 'pointer-coarse:min-h-11'}${deferOffscreen && highlight !== 'active' ? ' content-auto focus-within:content-visible' : ''}`;
    return (
      <button
        ref={ref}
        type={type}
        role={role}
        // Keyboard focus paints the row like hover (`focusClassName`) rather
        // than drawing the accent ring around it.
        className={`${presentationClassName} ${className}`}
        {...props}
      >
        <PlainRowContext.Provider value={plainRow}>
          {children}
        </PlainRowContext.Provider>
      </button>
    );
  },
);

MenuItem.displayName = 'MenuItem';

type MenuControlProps = Extract<
  ControlButtonProps,
  {
    presentation: 'workspace-layout-option' | 'model-harness-tab';
  }
> & {
  /** Checkbox and radio controls use their native menu checked semantics. */
  readonly choice?: {
    readonly type: 'radio' | 'checkbox';
    readonly checked: boolean;
  };
};

/** Menu item with widget-specific geometry, including non-row radio cards. */
export const MenuControl = forwardRef<HTMLButtonElement, MenuControlProps>(
  function MenuControl({ choice, ...props }, ref): JSX.Element {
    return (
      <ControlButton
        {...props}
        ref={ref}
        role={
          choice
            ? choice.type === 'radio'
              ? 'menuitemradio'
              : 'menuitemcheckbox'
            : 'menuitem'
        }
        aria-checked={choice?.checked}
      />
    );
  },
);

export interface MenuLinkItemProps extends AnchorHTMLAttributes<HTMLAnchorElement> {
  readonly href: string;
  readonly touchTarget?: boolean;
}

/**
 * A menu row that navigates: a real anchor, so opening it in a new tab and
 * copying its address work, in the action row's geometry, ink and icon column.
 */
export const MenuLinkItem = forwardRef<HTMLAnchorElement, MenuLinkItemProps>(
  function MenuLinkItem(
    {
      className = '',
      role = 'menuitem',
      children,
      touchTarget = false,
      ...props
    },
    ref,
  ): JSX.Element {
    const rowStyle = useContext(MenuRowStyleContext);
    const textClassName = rowStyle.textStyle === 'small' ? 'text-xs' : 'text-s';
    const cornersClassName = ROW_CORNER_CLASS_NAMES[rowStyle.corners ?? 'menu'];
    return (
      <a
        ref={ref}
        role={role}
        className={`canopy-dropdown-menu-item outline-none flex h-8 w-full items-center gap-2 ${cornersClassName} px-2 text-left ${textClassName} font-normal fg-primary transition-colors hover:bg-subtle focus-visible:bg-subtle ${touchTarget ? 'min-h-11' : 'pointer-coarse:min-h-11'} ${className}`}
        {...props}
      >
        <PlainRowContext.Provider value={true}>
          {children}
        </PlainRowContext.Provider>
      </a>
    );
  },
);

MenuLinkItem.displayName = 'MenuLinkItem';

/**
 * A row that reports a state instead of acting: the account menu's
 * `Sync paused` (desktop early access). It takes an action row's height,
 * inset, type, ink, and icon column so it lines up with the rows around it,
 * but it is not a menu item: the arrow keys pass over it, and it has no hover
 * surface or focus ring. A trailing status dot goes in the same 16px frame
 * the Usage row's alert dot uses.
 */
export const MenuStatusRow = forwardRef<
  HTMLDivElement,
  HTMLAttributes<HTMLDivElement>
>(function MenuStatusRow(
  { className = '', role = 'status', children, ...props },
  ref,
): JSX.Element {
  const rowStyle = useContext(MenuRowStyleContext);
  const textClassName = rowStyle.textStyle === 'small' ? 'text-xs' : 'text-s';
  return (
    <div
      ref={ref}
      role={role}
      className={`flex h-8 w-full items-center gap-2 rounded-md px-2 text-left ${textClassName} font-normal fg-primary ${className}`}
      {...props}
    >
      <PlainRowContext.Provider value={true}>
        {children}
      </PlainRowContext.Provider>
    </div>
  );
});

MenuStatusRow.displayName = 'MenuStatusRow';

/**
 * `inherit` takes the row's ink; `secondary` quiets a catalog glyph (the
 * add-tab menu's panel icons); `accent` marks the row that holds the current
 * selection. A glyph that carries a meaning of its own beside the row's label
 * takes an intent: the approval picker's shields step from `success` through
 * `info` to `destructive` as a mode's reach grows.
 */
export type MenuItemIconTone =
  | 'inherit'
  | 'secondary'
  | 'tertiary'
  | 'accent'
  | 'success'
  | 'info'
  | 'destructive';

const ITEM_ICON_TONE_CLASS_NAMES: Record<MenuItemIconTone, string> = {
  inherit: '',
  secondary: 'fg-secondary',
  tertiary: 'fg-tertiary',
  accent: 'fg-accent',
  success: 'fg-success',
  info: 'fg-info',
  destructive: 'fg-destructive',
};

export interface MenuItemIconProps extends HTMLAttributes<HTMLSpanElement> {
  tone?: MenuItemIconTone;
}

/**
 * Fixed-width leading slot that keeps labels aligned across menu rows. Catalog
 * glyphs in it always draw at the compact 14px size (app-icons.css), so every
 * menu's icons share one optical size and stroke, whatever size a caller asks
 * for.
 */
function MenuItemIconSlot({
  className = '',
  tone: toneProp,
  ...props
}: MenuItemIconProps): JSX.Element {
  const rowStyle = useContext(MenuRowStyleContext);
  const plainRow = useContext(PlainRowContext);
  // An explicit tone wins; otherwise a plain row takes the menu's icon tone.
  const tone: MenuItemIconTone =
    toneProp ??
    (plainRow && rowStyle.iconTone === 'tertiary' ? 'tertiary' : 'inherit');
  return (
    <span
      aria-hidden="true"
      className={`canopy-dropdown-menu-icon inline-flex h-4 w-4 shrink-0 items-center justify-center [&>svg]:!h-4 [&>svg]:!w-4${tone === 'inherit' ? '' : ` ${ITEM_ICON_TONE_CLASS_NAMES[tone]}`} ${className}`}
      {...props}
    />
  );
}

export type MenuItemTrailingTone = 'tertiary' | 'quaternary' | 'destructive';

const ITEM_TRAILING_TONE_CLASS_NAMES: Record<MenuItemTrailingTone, string> = {
  tertiary: 'fg-tertiary',
  quaternary: 'fg-quaternary',
  destructive: 'fg-destructive',
};

export interface MenuItemTrailingProps extends HTMLAttributes<HTMLSpanElement> {
  /**
   * `tertiary` (default) for a status or current value; `quaternary` for a
   * count or shortcut glyphs (colors.md, CAN-9722); `destructive` for an
   * alert.
   */
  tone?: MenuItemTrailingTone;
}

/**
 * Trailing text on a menu row (a count, a status, a shortcut). It sets no
 * size of its own, so it always reads at the row label's size; only its ink
 * is quieter, or carries an alert.
 */
export function MenuItemTrailing({
  className = '',
  tone = 'tertiary',
  ...props
}: MenuItemTrailingProps): JSX.Element {
  return (
    <span
      className={`ml-auto shrink-0 tabular-nums ${ITEM_TRAILING_TONE_CLASS_NAMES[tone]} ${className}`}
      {...props}
    />
  );
}

export interface MenuLabelProps extends HTMLAttributes<HTMLDivElement> {
  /** Set a command, path, or other code-like value in the mono face. */
  mono?: boolean;
  /**
   * `relaxed` doubles the vertical inset to 8px for an identity block (name,
   * email, plan) rather than a one-line section label.
   */
  spacing?: 'default' | 'relaxed';
}

export function MenuLabel({
  className = '',
  mono = false,
  spacing = 'default',
  ...props
}: MenuLabelProps): JSX.Element {
  const rowStyle = useContext(MenuRowStyleContext);
  // A quiet menu's section labels step back with its icons; an identity
  // block (`relaxed`) keeps its ink.
  const inkClassName =
    rowStyle.iconTone === 'tertiary' && spacing === 'default'
      ? 'fg-tertiary'
      : 'fg-secondary';
  return (
    <div
      className={`truncate px-2 ${spacing === 'relaxed' ? 'py-2' : 'py-1'} text-xs font-normal ${inkClassName}${mono ? ' font-mono' : ''} ${className}`}
      {...props}
    />
  );
}

/**
 * A group divider, inset to the rows' 8px padding so it starts at the icon
 * column and ends at the row's trailing edge (a submenu chevron).
 */
export function MenuDivider({
  className = '',
  ...props
}: HTMLAttributes<HTMLDivElement>): JSX.Element {
  return (
    <div
      role="separator"
      data-menu-divider=""
      className={`px-2 py-1 ${className}`}
      {...props}
    >
      <div className="border-t" />
    </div>
  );
}

export { MenuItemIconSlot as MenuItemIcon };
