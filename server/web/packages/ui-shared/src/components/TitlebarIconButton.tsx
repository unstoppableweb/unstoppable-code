import { Button, type ButtonInk } from '../primitives/Button';
import {
  forwardRef,
  type ButtonHTMLAttributes,
  type JSX,
  type ReactNode,
} from 'react';
import type { AppIcon } from '../icons/AppIcons';
import { Tooltip } from '../primitives/Tooltip';

/**
 * Which ink drives the glyph. `top-bar` is the shared secondary ink that
 * lifts to primary on hover. `titlebar` is for the persistent window-titlebar
 * corner (sidebar toggle, history arrows): it sits on the translucent sidebar
 * material, which overrides the local `--fg-*` roles, so its controls read
 * the app-window control token the desktop stylesheet captured before that
 * override (`titlebar-control-fg`).
 */
export type TitlebarIconButtonForeground = 'top-bar' | 'titlebar';

/**
 * The chrome row the control sits in. `titlebar` is the window titlebar and
 * the worktree top bars. `panelChrome` is a panel group's control cluster,
 * where the panels stylesheet keeps the arrow cursor. `panelTabStrip` is the
 * strip's `+`, which the strip centers, transitions, and focus-rings inside
 * its own bounds.
 */
export type TitlebarIconButtonSurface =
  | 'titlebar'
  | 'panelChrome'
  | 'panelTabStrip';

export interface TitlebarIconButtonProps extends Omit<
  ButtonHTMLAttributes<HTMLButtonElement>,
  'children' | 'className'
> {
  icon: AppIcon;
  /** App glyph size. Titlebar controls use 16px. */
  iconSize?: number;
  /** Grow the control itself to 44px on touch layouts, without changing desktop geometry. */
  coarsePointerTarget?: boolean;
  /** Defaults to the top-bar ink. */
  foreground?: TitlebarIconButtonForeground;
  surface?: TitlebarIconButtonSurface;
  /**
   * Visible tooltip text. Defaults to `title`, then `aria-label`; pass an
   * empty string to disable the tooltip (e.g. when a caller owns its own).
   */
  tooltipLabel?: ReactNode;
  /**
   * Keys that perform the same action, drawn as caps after the tooltip
   * label (`formatShortcut(id)`).
   */
  tooltipShortcut?: string;
  /**
   * Keep the hover look while `aria-expanded` is true, as every `Button`
   * does: a menu's trigger, or a toggle whose card is open beside it.
   * `false` is for a region that stays open for good.
   */
  holdHoverWhenExpanded?: boolean;
}

const FOREGROUND_INKS: Record<TitlebarIconButtonForeground, ButtonInk> = {
  'top-bar': 'default',
  titlebar: 'titlebar',
};

/**
 * The shared icon-only `Button` (28px, 8px corners) as window chrome: the
 * titlebar corner controls (sidebar toggle, history arrows), the worktree and
 * cowork top bars, and the panel headers. It adds only what chrome needs: the
 * drag-region opt-out, the title-bar ink, the panels stylesheet's hooks, the
 * touch rule and the tooltip.
 */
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
  // `title` feeds the tooltip only — forwarding it to the DOM would stack the
  // native browser tooltip on top of the custom one (RailIconButton parity).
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
        // Chrome controls sit side by side, so the hit area stays the
        // button's own box; a touch layout grows the box itself.
        touchArea={coarsePointerTarget ? 'grown' : 'contained'}
        aria-label={ariaLabel ?? ''}
        className="electron-no-drag"
        // The panels stylesheet nests these corners in the card's.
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
