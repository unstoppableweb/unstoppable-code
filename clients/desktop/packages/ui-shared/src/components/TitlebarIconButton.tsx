import { Button, type ButtonInk, type ButtonProps } from '../primitives/Button';
import {
  forwardRef,
  type ButtonHTMLAttributes,
  type JSX,
  type ReactNode,
} from 'react';
import type { AppIcon } from '../icons/AppIcons';
import { Tooltip } from '../primitives/Tooltip';

export type TitlebarIconButtonForeground = 'top-bar' | 'titlebar';

export type TitlebarIconButtonSurface =
  | 'titlebar'
  | 'panelChrome'
  | 'panelTabStrip';

export interface TitlebarIconButtonProps extends Omit<
  ButtonHTMLAttributes<HTMLButtonElement>,
  'children' | 'className'
> {
  icon: AppIcon;
  iconSize?: number;
  coarsePointerTarget?: boolean;
  foreground?: TitlebarIconButtonForeground;
  surface?: TitlebarIconButtonSurface;
  tooltipLabel?: ReactNode;
  tooltipShortcut?: string;
  holdHoverWhenExpanded?: boolean;
  stateFill?: NonNullable<ButtonProps['stateFill']>;
}

const FOREGROUND_INKS: Record<TitlebarIconButtonForeground, ButtonInk> = {
  'top-bar': 'default',
  titlebar: 'titlebar',
};

export const TitlebarIconButton = forwardRef<
  HTMLButtonElement,
  TitlebarIconButtonProps
>(function TitlebarIconButton(
  {
    icon: Icon,
    iconSize = 16,
    coarsePointerTarget = false,
    foreground = 'top-bar',
    surface = 'titlebar',
    tooltipLabel,
    tooltipShortcut,
    holdHoverWhenExpanded = true,
    title,
    'aria-label': ariaLabel,
    type = 'button',
    ...props
  },
  ref,
): JSX.Element {
  const resolvedTooltipLabel = tooltipLabel ?? title ?? ariaLabel;
  return (
    <Tooltip
      label={resolvedTooltipLabel}
      shortcut={tooltipShortcut}
      disabled={resolvedTooltipLabel == null || resolvedTooltipLabel === ''}
    >
      <Button
        ref={ref}
        type={type}
        variant="ghost"
        size="sm"
        iconOnly
        iconShape="nested"
        ink={FOREGROUND_INKS[foreground]}
        openFill={holdHoverWhenExpanded}
        touchArea={coarsePointerTarget ? 'grown' : 'contained'}
        aria-label={ariaLabel ?? ''}
        className="electron-no-drag"
        data-panel-control={
          surface === 'titlebar'
            ? undefined
            : surface === 'panelChrome'
              ? 'chrome'
              : 'add-tab'
        }
        {...props}
      >
        <Icon size={iconSize} aria-hidden="true" />
      </Button>
    </Tooltip>
  );
});

TitlebarIconButton.displayName = 'TitlebarIconButton';
