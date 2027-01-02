import {
  forwardRef,
  type ButtonHTMLAttributes,
  type JSX,
  type ReactNode,
} from 'react';
import type { AppIcon } from '../icons/AppIcons';
import { Button } from '../primitives/Button';
import { Tooltip } from '../primitives/Tooltip';

export type RailIconButtonSize = 'compact' | 'row';

export interface RailIconButtonProps extends Omit<
  ButtonHTMLAttributes<HTMLButtonElement>,
  'children' | 'className'
> {
  icon: AppIcon;
  iconSize?: number;
  iconClassName?: string;
  size?: RailIconButtonSize;
  revealOnItemHover?: boolean;
  coarsePointerTarget?: boolean;
  touchTarget?: boolean;
  visibility?: 'all' | 'fine-pointer' | 'coarse-pointer';
  inset?: 'none' | 'tight-end' | 'roomy-inline';
  tooltipLabel?: ReactNode;
}

export const RailIconButton = forwardRef<
  HTMLButtonElement,
  RailIconButtonProps
>(function RailIconButton(
  {
    revealOnItemHover = false,
    coarsePointerTarget = false,
    touchTarget = false,
    size = 'compact',
    icon: Icon,
    iconSize = 16,
    iconClassName,
    tooltipLabel,
    title,
    'aria-label': ariaLabel,
    type = 'button',
    visibility = 'all',
    inset = 'none',
    ...props
  },
  ref,
): JSX.Element {
  const resolvedTooltipLabel = tooltipLabel ?? title ?? ariaLabel;
  const revealClassName =
    'inline-flex opacity-0 pointer-events-none transition-opacity group-hover/sidebar-item:opacity-100 group-hover/sidebar-item:pointer-events-auto group-focus-within/sidebar-item:opacity-100 group-focus-within/sidebar-item:pointer-events-auto focus-within:opacity-100 focus-within:pointer-events-auto pointer-coarse:opacity-100 pointer-coarse:pointer-events-auto';
  const glyph = <Icon size={iconSize} className={iconClassName} />;
  const floorClassName = `${coarsePointerTarget ? 'pointer-coarse:min-h-11 pointer-coarse:min-w-11' : ''} ${touchTarget ? 'min-h-11' : ''}`;

  const button = (
    <Button
      ref={ref}
      type={type}
      variant="ghost"
      size={size === 'row' ? 'md' : 'sm'}
      iconOnly
      iconShape="nested"
      aria-label={ariaLabel ?? ''}
      railPlacement={{ coarsePointerTarget, visibility, inset }}
      {...props}
    >
      {glyph}
    </Button>
  );

  const control = (
    <Tooltip
      label={resolvedTooltipLabel}
      disabled={resolvedTooltipLabel == null || resolvedTooltipLabel === ''}
    >
      {button}
    </Tooltip>
  );

  return (
    <span
      className={`${revealOnItemHover ? revealClassName : 'inline-flex'} shrink-0 items-center justify-center ${floorClassName}`}
    >
      {control}
    </span>
  );
});

RailIconButton.displayName = 'RailIconButton';
