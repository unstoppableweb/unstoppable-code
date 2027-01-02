import {
  createContext,
  forwardRef,
  useContext,
  type ButtonHTMLAttributes,
  type JSX,
  type ReactNode,
} from 'react';
import { Button, type ButtonVariant } from '../primitives/Button';
import { ListRow } from '../primitives/ListRow';
import { Tooltip } from '../primitives/Tooltip';

export type HeaderActionButtonTone =
  | 'accent'
  | 'neutral'
  | 'warning'
  | 'destructive';

interface HeaderActionButtonBaseProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  tone?: HeaderActionButtonTone;
  groupHover?: boolean;
  quietWhenDisabled?: boolean;
  stateStyle?: HeaderActionButtonStateStyle;
  tooltipLabel?: ReactNode;
}

export type HeaderActionButtonProps = HeaderActionButtonBaseProps &
  (
    | {
        iconOnly: true;
        'aria-label': string;
      }
    | {
        iconOnly?: false;
      }
  );

export type HeaderActionButtonStateStyle = 'default' | 'toolbar';

export const HeaderActionDefaultToneContext =
  createContext<HeaderActionButtonTone>('accent');

export type HeaderActionIconStyle = 'capsule' | 'nested' | 'row';

export const HeaderActionIconStyleContext =
  createContext<HeaderActionIconStyle>('capsule');

const TONE_VARIANTS: Record<HeaderActionButtonTone, ButtonVariant> = {
  accent: 'ghost',
  neutral: 'ghost',
  warning: 'ghost',
  destructive: 'ghost-destructive',
};

export const HeaderActionButton = forwardRef<
  HTMLButtonElement,
  HeaderActionButtonProps
>(function HeaderActionButton(
  {
    tone: toneProp,
    groupHover = false,
    quietWhenDisabled = false,
    stateStyle = 'default',
    iconOnly,
    className = '',
    tooltipLabel,
    title,
    'aria-label': ariaLabel,
    children,
    ...buttonProps
  },
  ref,
): JSX.Element | null {
  const defaultTone = useContext(HeaderActionDefaultToneContext);
  const style = useContext(HeaderActionIconStyleContext);
  if (style === 'row') {
    if (buttonProps.disabled && !quietWhenDisabled && !buttonProps['aria-busy'])
      return null;
    return (
      <ListRow {...buttonProps} ref={ref} aria-label={ariaLabel}>
        <span className="text-xs fg-tertiary">{ariaLabel ?? children}</span>
      </ListRow>
    );
  }
  const nestedIcon = style === 'nested';
  const tone = toneProp ?? defaultTone;
  const toolbarStates = stateStyle === 'toolbar';
  const states = {
    ...buttonProps,
    ref,
    variant: TONE_VARIANTS[tone],
    groupHover,
    pressedHover: toolbarStates,
    quietWhenDisabled,
  };
  const label = <span className="contents whitespace-nowrap">{children}</span>;
  const control =
    iconOnly === true ? (
      <Button
        {...states}
        size={nestedIcon ? 'xs' : 'compact'}
        iconOnly
        iconShape={nestedIcon ? 'nested' : 'default'}
        aria-label={ariaLabel}
        data-header-action-button="true"
        className={`electron-no-drag ${className}`}
      >
        {label}
      </Button>
    ) : (
      <Button
        {...states}
        size="compact"
        aria-label={ariaLabel}
        data-header-action-button="true"
        className={`electron-no-drag ${className}`}
      >
        {label}
      </Button>
    );

  const showsNameTooltip =
    iconOnly === true && !(toolbarStates && buttonProps.disabled === true);
  const tooltip =
    tooltipLabel ?? title ?? (showsNameTooltip ? ariaLabel : undefined);
  if (tooltip === undefined) return control;

  return <Tooltip label={tooltip}>{control}</Tooltip>;
});

HeaderActionButton.displayName = 'HeaderActionButton';
