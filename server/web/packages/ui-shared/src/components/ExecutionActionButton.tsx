import type {
  AriaAttributes,
  JSX,
  KeyboardEvent,
  MouseEvent,
  ReactNode,
  Ref,
} from 'react';
import { Button, type ButtonVariant } from '../primitives/Button';
import { Tooltip } from '../primitives/Tooltip';
import { MorphLabel, useTopBarMorphOpen } from './MorphLabel';

export type ExecutionActionButtonVariant =
  | 'default'
  | 'primary'
  | 'warning'
  | 'destructive'
  | 'destructive-chip'
  | 'ghost'
  | 'text'
  | 'ghost-destructive';

export interface ExecutionActionButtonProps extends Pick<
  AriaAttributes,
  'aria-describedby' | 'aria-haspopup'
> {
  /** Visible label. Pass an empty string to render an icon-only button. */
  label: ReactNode;
  /** Icon glyph rendered to the left of the label. */
  icon?: ReactNode;
  onClick: () => void;
  disabled?: boolean;
  /** Test ID hook for automation. */
  dataTestId?: string;
  /** Optional `data-state` hook for hosts that expose a CTA state. */
  dataState?: string;
  /** Accessible label — required when the visible label is empty so the
   * button still announces meaningfully. */
  ariaLabel: string;
  variant?: ExecutionActionButtonVariant;
  /**
   * Where the action sits: an execution row, or a detail page's header
   * beside Share. Both draw the same 28px `compact` capsule, whose own hit
   * area grows to 44px on a coarse pointer.
   */
  placement?: 'row' | 'detail';
  /**
   * In a top bar narrower than 640px, the `primary` capsule morphs into a
   * 28px circle showing only its icon, so the status region keeps its room;
   * from 640px it shows only its label. A measured bar unfolds it again only
   * past a margin (`top-bar-compact.ts`). The accessible name and tooltip
   * carry the meaning. The other variants keep their label.
   */
  iconOnlyWhenNarrow?: boolean;
  className?: string;
  labelClassName?: string;
  /** Draws the label in the shimmer that marks work in progress. */
  shimmer?: boolean;
  /**
   * The work this action started is running: `Button`'s busy layers keep the
   * resting width, show `loadingLabel` (the verb in progress) with a spinner,
   * and hold focus through `aria-disabled` and `aria-busy`. Labelled only.
   */
  loading?: boolean;
  loadingLabel?: ReactNode;
  /**
   * Busy, the spinner alone takes the label's place and `loadingLabel` is
   * read to assistive technology only, so the button keeps its resting width
   * and its label's left edge (a run card's packed actions).
   */
  loadingSpinnerOnly?: boolean;
  /** Hover/focus help shown in the shared rich tooltip (never a native title). */
  title?: string;
  /**
   * Whether keydown events stop at the button. Defaults to `true` for the
   * execution rows this was built for, where a row-level key handler must
   * not fire from a focused action. Pass `false` inside a detail page or
   * dialog that closes on a document-level Escape listener, or the focused
   * action swallows that shortcut.
   */
  stopKeyDownPropagation?: boolean;
  /**
   * Icon-only: `contained` (the default) keeps the 28px target, for an action
   * packed beside others; `expanded` grows it to 44px on a touch screen.
   */
  touchArea?: 'contained' | 'expanded';
  /** The rendered button, so a host can return focus to it. */
  buttonRef?: Ref<HTMLButtonElement>;
}

/**
 * Each variant is a `Button` variant (docs/design/buttons.md). Labelled
 * actions are the 28px `compact` capsule; an empty label renders the 28px
 * `sm` icon-only circle. The chip tones are the ghosts that resolve or
 * destroy beside routine actions (`ghost`, `ghost-destructive`); `text` is
 * the same ghost repeated on every row; `destructive` (the Stop caption) is
 * the destructive ghost too, never a solid fill.
 */
const BUTTON_VARIANTS: Record<ExecutionActionButtonVariant, ButtonVariant> = {
  default: 'secondary',
  primary: 'primary',
  warning: 'ghost',
  destructive: 'ghost-destructive',
  'destructive-chip': 'ghost-destructive',
  ghost: 'ghost',
  text: 'ghost',
  'ghost-destructive': 'ghost-destructive',
};

/**
 * Run/rerun/retry/stop and similar execution actions, on `Button` (see
 * {@link BUTTON_VARIANTS}). Pure display: parent owns the dispatch. The
 * wrapper adds only the click and keydown containment an execution row
 * needs, and keeps the action out of the window drag region.
 */
export function ExecutionActionButton({
  label,
  'aria-describedby': describedBy,
  'aria-haspopup': hasPopup,
  icon,
  onClick,
  disabled = false,
  dataTestId,
  dataState,
  ariaLabel,
  variant = 'default',
  iconOnlyWhenNarrow = false,
  className = '',
  labelClassName = '',
  shimmer = false,
  loading,
  loadingLabel,
  loadingSpinnerOnly,
  title,
  stopKeyDownPropagation = true,
  touchArea = 'contained',
  buttonRef,
}: ExecutionActionButtonProps): JSX.Element {
  const collapses = iconOnlyWhenNarrow && variant === 'primary';
  // The capsule's inset follows its label: open from 640px of top bar, with
  // the bar's margin once it has measured itself.
  const padOpen = useTopBarMorphOpen('topbar-640', 'wide');
  const labelNode = label ? (
    <span
      data-execution-action-label
      className={`whitespace-nowrap ${collapses ? '' : labelClassName}${shimmer ? ' canopy-text-shimmer' : ''}`}
    >
      {label}
    </span>
  ) : null;
  const shared = {
    ref: buttonRef,
    variant: BUTTON_VARIANTS[variant],
    disabled,
    'data-testid': dataTestId,
    'data-state': dataState,
    'data-execution-action-button': 'true',
    'aria-describedby': describedBy,
    'aria-haspopup': hasPopup,
    onClick: (event: MouseEvent<HTMLButtonElement>): void => {
      event.stopPropagation();
      onClick();
    },
    onKeyDown: stopKeyDownPropagation
      ? (event: KeyboardEvent<HTMLButtonElement>): void => {
          event.stopPropagation();
        }
      : undefined,
  };
  return (
    <Tooltip label={title} disabled={title === undefined}>
      {collapses ? (
        <Button
          {...shared}
          size="compact"
          iconOnly
          // Narrow, the 28px icon circle; from 640px of top bar, the
          // labelled capsule. The content morphs between the two (icon out,
          // label in) and the button follows its width.
          contentWidth
          touchArea="contained"
          aria-label={ariaLabel}
          // Never a window drag handle: the top bar is a drag region and the
          // class is inert everywhere else, including the web.
          className={`electron-no-drag ${className}`}
        >
          <span
            className="canopy-morph-pad"
            data-morph-at={padOpen === null ? 'topbar-640' : undefined}
            data-morph-state={
              padOpen === null ? undefined : padOpen ? 'open' : 'closed'
            }
          >
            <MorphLabel at="topbar-640" show="narrow">
              {icon}
            </MorphLabel>
            <MorphLabel at="topbar-640">{labelNode}</MorphLabel>
          </span>
        </Button>
      ) : labelNode === null ? (
        <Button
          {...shared}
          size="sm"
          iconOnly
          aria-label={ariaLabel}
          touchArea={touchArea}
          className={`electron-no-drag ${className}`}
        >
          {icon}
        </Button>
      ) : (
        <Button
          {...shared}
          size="compact"
          leadingIcon={icon !== undefined}
          loading={loading}
          loadingLabel={loadingLabel}
          loadingSpinnerOnly={loadingSpinnerOnly}
          // `aria-label` overrides the busy layer's text, so busy names the
          // verb in progress itself; otherwise a spinner-only button stays mute.
          aria-label={
            loading === true && typeof loadingLabel === 'string'
              ? loadingLabel
              : ariaLabel
          }
          className={`electron-no-drag ${className}`}
        >
          {icon}
          {labelNode}
        </Button>
      )}
    </Tooltip>
  );
}
