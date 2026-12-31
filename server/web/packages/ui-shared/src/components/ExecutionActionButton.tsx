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
  label: ReactNode;
  icon?: ReactNode;
  onClick: () => void;
  disabled?: boolean;
  dataTestId?: string;
  dataState?: string;
  ariaLabel: string;
  variant?: ExecutionActionButtonVariant;
  placement?: 'row' | 'detail';
  iconOnlyWhenNarrow?: boolean;
  className?: string;
  labelClassName?: string;
  shimmer?: boolean;
  loading?: boolean;
  loadingLabel?: ReactNode;
  loadingSpinnerOnly?: boolean;
  title?: string;
  stopKeyDownPropagation?: boolean;
  touchArea?: 'contained' | 'expanded';
  buttonRef?: Ref<HTMLButtonElement>;
}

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
          contentWidth
          touchArea="contained"
          aria-label={ariaLabel}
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
