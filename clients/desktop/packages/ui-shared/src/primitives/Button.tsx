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

export type ButtonVariant =
  | 'primary'
  | 'secondary'
  | 'outline'
  | 'inverse'
  | 'ghost'
  | 'ghost-destructive'
  | 'destructive';

export type ButtonLinkVariant = 'link';

export type ButtonSize = 'xs' | 'sm' | 'md' | 'lg' | 'compact' | 'field';

export type IconButtonSize = ButtonSize | '2xs';

type IconButtonShape = 'default' | 'nested' | keyof typeof ICON_SHAPE_RADIUS;

export type ButtonInk =
  | 'default'
  | 'primary'
  | 'static'
  | 'warning'
  | 'special'
  | 'inherit'
  | 'titlebar';

interface BusyButtonAppearanceProps {
  busyAppearance?: 'default' | 'preserved';
}

interface ButtonLoadingProps {
  loading?: boolean;
  loadingLabel?: ReactNode;
  loadingSpinnerOnly?: boolean;
  spinnerTestId?: string;
}

type ButtonStateFill = boolean | 'accent' | 'subtle';

interface CapsuleButtonBaseProps
  extends
    ButtonHTMLAttributes<HTMLButtonElement>,
    BusyButtonAppearanceProps,
    ButtonLoadingProps {
  variant?: ButtonVariant;
  size?: IconButtonSize;
  ink?: ButtonInk;
  on?: boolean;
  openFill?: boolean;
  fillRow?: boolean;
  groupHover?: boolean;
  pressedHover?: boolean;
  quietWhenDisabled?: boolean;
  contentWidth?: boolean;
  readOnlyAppearance?: boolean;
  touchArea?: ButtonTouchArea;
  stateFill?: ButtonStateFill;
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
        iconOnly: true;
        iconShape?: IconButtonShape;
        'aria-label': string;
        shortcut?: undefined;
        leadingIcon?: undefined;
      }
    | {
        iconOnly?: false;
        size?: ButtonSize;
        iconShape?: Exclude<IconButtonShape, 'avatar'>;
        shortcut?: string;
        leadingIcon?: boolean;
      }
  );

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
  touchArea?: ButtonTouchArea;
  stateFill?: undefined;
  ink?: undefined;
  on?: undefined;
  openFill?: undefined;
  railPlacement?: undefined;
}

export type ButtonHrefProps = ButtonLinkProps & {
  ref?: Ref<HTMLAnchorElement>;
};

export type ButtonProps = CapsuleButtonProps | LinkButtonProps;

export type ButtonActionProps = ButtonProps & {
  href?: undefined;
  ref?: Ref<HTMLButtonElement>;
};

const BASE_CLASS_NAME = `focus-ring inline-flex [-webkit-tap-highlight-color:transparent] shrink-0 select-none items-center justify-center gap-1.5 transition-[opacity,transform,scale] ${BUTTON_PRESS_CLASS} before:absolute before:content-[''] disabled:scale-100 disabled:cursor-not-allowed disabled:not-data-[busy-appearance=preserved]:shadow-none aria-disabled:scale-100 aria-disabled:cursor-not-allowed`;
const ARIA_DISABLED_DIM_CLASS_NAME =
  'aria-disabled:not-data-[busy-appearance=preserved]:opacity-60';
const READ_ONLY_CLASS_NAME = 'aria-disabled:hover:bg-transparent';

const DISABLED_INK_CLASS_NAME =
  'disabled:not-data-[busy-appearance=preserved]:text-[var(--fg-disabled)] disabled:not-data-[busy-appearance=preserved]:opacity-100';
const QUIET_DISABLED_INK_CLASS_NAME =
  'disabled:not-data-[busy-appearance=preserved]:opacity-80';

const DISABLED_FILL_CLASS_NAME =
  'disabled:not-data-[busy-appearance=preserved]:bg-[var(--bg-disabled)]';
const DISABLED_NO_FILL_CLASS_NAME =
  'disabled:bg-transparent aria-busy:data-[busy-appearance=preserved]:bg-transparent';

const VARIANT_CLASS_NAMES: Record<ButtonVariant, string> = {
  primary: `bg-accent fg-emphasis hover:bg-accent-hover ${DISABLED_FILL_CLASS_NAME} aria-busy:data-[busy-appearance=preserved]:bg-accent`,
  secondary: `${SECONDARY_SURFACE_CLASS} ${SECONDARY_SURFACE_OPEN_CLASS} fg-primary ${DISABLED_FILL_CLASS_NAME} disabled:[background-image:none] aria-busy:data-[busy-appearance=preserved]:[background-image:none]`,
  outline: `bg-transparent fg-primary ring-1 ring-line-secondary hover:bg-subtle not-disabled:aria-expanded:bg-subtle ${DISABLED_NO_FILL_CLASS_NAME} disabled:ring-line-disabled aria-busy:data-[busy-appearance=preserved]:fg-primary`,
  inverse: `bg-inverse text-[var(--bg-base)] hover:bg-[color-mix(in_srgb,var(--bg-inverse),var(--bg-base)_12%)] ${DISABLED_FILL_CLASS_NAME} aria-busy:data-[busy-appearance=preserved]:bg-inverse`,
  ghost: `bg-transparent ${DISABLED_NO_FILL_CLASS_NAME}`,
  'ghost-destructive': `bg-transparent fg-destructive hover:bg-destructive-subtle hover:fg-destructive-strong ${DISABLED_NO_FILL_CLASS_NAME}`,
  destructive: `bg-destructive fg-emphasis hover:bg-destructive-hover ${DISABLED_FILL_CLASS_NAME} aria-busy:data-[busy-appearance=preserved]:bg-destructive`,
};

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

const GHOST_STATE_CLASS_NAMES = {
  subtle:
    'not-disabled:aria-pressed:bg-subtle not-disabled:aria-pressed:fg-primary not-disabled:aria-checked:bg-subtle not-disabled:aria-checked:fg-primary',
  accent:
    'not-disabled:aria-pressed:bg-accent-subtle not-disabled:aria-pressed:fg-accent-strong not-disabled:aria-checked:bg-accent-subtle not-disabled:aria-checked:fg-accent-strong',
  grey: 'not-disabled:aria-pressed:bg-muted not-disabled:aria-pressed:fg-primary not-disabled:aria-checked:bg-muted not-disabled:aria-checked:fg-primary',
  warning:
    'not-disabled:aria-pressed:bg-warning-subtle not-disabled:aria-pressed:fg-warning-strong',
  special:
    'not-disabled:aria-pressed:bg-special-subtle not-disabled:aria-pressed:fg-special-strong',
  ink: 'not-disabled:aria-pressed:fg-primary not-disabled:aria-checked:fg-primary',
} as const;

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
  readonly stateFill: ButtonStateFill;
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
        : typeof stateFill === 'string'
          ? stateFill
          : iconOnly
            ? 'accent'
            : 'grey';
  const { rest, open } = GHOST_INK_CLASS_NAMES[ink];
  return `${VARIANT_CLASS_NAMES.ghost} ${rest} ${openFill ? open : ''} ${GHOST_STATE_CLASS_NAMES[state]}`;
}

const GHOST_DESTRUCTIVE_ON_CLASS_NAME = `bg-destructive-subtle fg-destructive-strong ${DISABLED_NO_FILL_CLASS_NAME}`;

const ICON_SHAPE_RADIUS = {
  'nested-banner': 'rounded-[max(0px,calc(var(--radius-row)-2px))]',
  'nested-menu': 'rounded-[calc(var(--radius-md)-2px)]',
  avatar: 'rounded-full',
} as const;

const LINK_CLASS_NAME =
  'focus-ring rounded font-medium fg-accent hover:underline disabled:cursor-not-allowed disabled:no-underline disabled:not-data-[busy-appearance=preserved]:fg-disabled aria-disabled:cursor-not-allowed aria-disabled:no-underline aria-disabled:not-data-[busy-appearance=preserved]:opacity-60';

const FIELD_SIZE_CLASS_NAME = `inline-flex h-7 [-webkit-tap-highlight-color:transparent] shrink-0 select-none items-center justify-center gap-1.5 rounded-row bg-transparent px-2.5 text-xs font-normal fg-primary pointer-coarse:h-11 ${DROPDOWN_FIELD_EDGE_CLASS} aria-disabled:cursor-not-allowed`;

type ActionSize = Exclude<IconButtonSize, 'field'>;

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

const HIT_AREA_CLASS_NAME = 'before:inset-x-0';
const SMALL_HIT_AREA_CLASS_NAME = 'before:-inset-1';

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

const LABEL_SIZE_CLASS_NAMES: Record<ActionSize, string> = {
  '2xs': 'px-0',
  xs: 'px-2',
  sm: 'px-3',
  md: 'px-3',
  lg: 'px-4',
  compact: 'px-3',
};

const LEADING_ICON_SIZE_CLASS_NAMES: Record<ActionSize, string> = {
  ...LABEL_SIZE_CLASS_NAMES,
  compact: 'pl-2 pr-3',
};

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
  '2xs': 'w-5 px-0 [&_svg]:max-h-3.5 [&_svg]:max-w-3.5',
  xs: 'w-6 px-0 [&_svg]:size-3.5',
  sm: 'w-7 px-0',
  md: 'w-8 px-0',
  lg: 'w-9 px-0',
  compact: 'w-7 px-0',
};

const FILL_ROW_CLASS_NAME =
  "before:hidden after:absolute after:inset-0 after:rounded-lg after:content-['']";
const FILL_ROW_STYLE: CSSProperties = {
  position: 'static',
  transform: 'none',
  scale: 'none',
};

const FILL_ROW_HOVER_CLASS_NAMES: Record<ButtonVariant, string> = {
  primary: 'group-hover/checklist:bg-accent-hover',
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
  iconShape?: IconButtonShape;
  groupHover?: boolean;
  pressedHover?: boolean;
  quietWhenDisabled?: boolean;
  readOnlyAppearance?: boolean;
  contentWidth?: boolean;
  touchArea?: ButtonTouchArea;
  stateFill?: ButtonStateFill;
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
  const hitArea = touchArea ?? 'expanded';
  const position = positionsItself(className) ? '' : 'relative ';
  const radiusClassName =
    iconShape === 'nested'
      ? nestedIconButtonRadiusClassName(size)
      : iconShape === 'default'
        ? SIZE_RADIUS_CLASS_NAMES[size]
        : ICON_SHAPE_RADIUS[iconShape];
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
  [
    Name in keyof typeof CONTROL_RECIPES
  ]: (typeof CONTROL_RECIPES)[Name] extends (appearance: infer State) => string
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

const BUSY_LAYERS_PRESENTATION: Partial<
  Record<ControlButtonPresentation, BusyLayersPresentation>
> = {
  'share-lander-primary': 'share-lander',
};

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
    quietSecondary && variant === 'secondary' && size !== 'field'
      ? 'ghost'
      : variant;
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

export function isAriaDisabled(
  value: ButtonHTMLAttributes<HTMLButtonElement>['aria-disabled'],
): boolean {
  return value === true || value === 'true';
}

export function swallowUnavailableClick(event: MouseEvent): void {
  event.preventDefault();
}
