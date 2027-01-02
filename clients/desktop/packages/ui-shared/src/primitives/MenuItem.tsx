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

export type MenuItemTone =
  | 'default'
  | 'tertiary'
  | 'accent'
  | 'info'
  | 'destructive'
  | 'status-success'
  | 'status-active'
  | 'status-failed';

export type MenuItemStatus = 'active' | 'unread';

export type MenuItemAlert = 'warning' | 'critical';

export type MenuSurfacePadding =
  | 'menu'
  | 'controls'
  | 'readout'
  | 'content'
  | 'none';

export type MenuSurfaceShell =
  | 'menu'
  | 'content-menu'
  | 'picker'
  | 'model-picker'
  | 'model-picker-highlight'
  | 'model-browser'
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
  readonly asButton?: boolean;
  readonly presentation?: 'standard' | 'composer-overflow';
  tone?: MenuItemTone;
  selected?: boolean;
  expanded?: boolean;
  highlight?: 'active' | 'quiet';
  deferOffscreen?: boolean;
  multiline?: boolean;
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

const ITEM_TONE_HOVER_CLASS_NAMES: Partial<Record<MenuItemTone, string>> = {
  accent:
    'enabled:hover:[background-image:linear-gradient(var(--bg-subtle),var(--bg-subtle))]',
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

const SURFACE_EDGE_CLASS_NAME =
  'ring-[length:var(--border-hairline)] ring-line-secondary';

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
        className={`${shell === 'bare' ? '' : `rounded-lg bg-quaternary shadow-xl ${SURFACE_EDGE_CLASS_NAME} `}outline-none ${SURFACE_PADDING_CLASS_NAMES[padding]}${SURFACE_SHELL_CLASS_NAMES[shell]} ${className}`}
        {...props}
      />
    );
  },
);

MenuSurface.displayName = 'MenuSurface';

export interface MenuRowStyle {
  readonly textStyle: 'body' | 'small';
  readonly iconTone: 'inherit' | 'tertiary';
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

export const COMPOSER_MENU_ROW_STYLE: MenuRowStyle = {
  textStyle: 'body',
  iconTone: 'inherit',
  corners: 'large',
};

export const QUIET_MENU_ROW_STYLE: MenuRowStyle = {
  textStyle: 'small',
  iconTone: 'tertiary',
};

const MenuRowStyleContext = createContext<MenuRowStyle>(DEFAULT_MENU_ROW_STYLE);

export function useMenuRowStyle(): MenuRowStyle {
  return useContext(MenuRowStyleContext);
}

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
      ? `flex w-full items-center gap-2 ${cornersClassName} px-2 py-2`
      : `flex h-8 w-full items-center gap-2 ${cornersClassName} px-2`;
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
  readonly choice?: {
    readonly type: 'radio' | 'checkbox';
    readonly checked: boolean;
  };
};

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

function MenuItemIconSlot({
  className = '',
  tone: toneProp,
  ...props
}: MenuItemIconProps): JSX.Element {
  const rowStyle = useContext(MenuRowStyleContext);
  const plainRow = useContext(PlainRowContext);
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
  tone?: MenuItemTrailingTone;
}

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
  mono?: boolean;
  spacing?: 'default' | 'relaxed';
}

export function MenuLabel({
  className = '',
  mono = false,
  spacing = 'default',
  ...props
}: MenuLabelProps): JSX.Element {
  const rowStyle = useContext(MenuRowStyleContext);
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
