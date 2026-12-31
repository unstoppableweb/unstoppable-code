import { forwardRef, type JSX, type ReactNode, type Ref } from 'react';
import { ControlButton } from './Button';
import {
  splitButtonDividerClassName,
  splitButtonShellClassName,
  type SplitButtonSize,
  type SplitButtonVariant,
} from './control-button-shared';
import { Tooltip } from './Tooltip';
import { ChevronDownMediumIcon } from '../icons/AppIcons';

export type {
  SplitButtonSize,
  SplitButtonVariant,
} from './control-button-shared';

export interface SplitButtonProps {
  readonly children: ReactNode;
  readonly variant?: SplitButtonVariant;
  readonly size?: SplitButtonSize;
  readonly onClick: () => void;
  readonly menuLabel: string;
  readonly menuOpen: boolean;
  readonly onMenuToggle: () => void;
  readonly disabled?: boolean;
  readonly busy?: boolean;
  readonly loading?: boolean;
  readonly 'aria-label'?: string;
  readonly tooltip?: string;
  readonly menuTooltip?: string;
  readonly menuKind?: 'menu' | 'listbox';
  readonly menuId?: string;
  readonly menuTestId?: string;
  readonly foldsLabel?: boolean;
  readonly actionRef?: Ref<HTMLButtonElement>;
  readonly 'data-testid'?: string;
}

export const SplitButton = forwardRef<HTMLButtonElement, SplitButtonProps>(
  function SplitButton(
    {
      children,
      variant = 'secondary',
      size = 'md',
      onClick,
      menuLabel,
      menuOpen,
      onMenuToggle,
      disabled = false,
      busy,
      loading,
      'aria-label': actionLabel,
      tooltip,
      menuTooltip,
      menuKind = 'menu',
      menuId,
      menuTestId,
      foldsLabel = false,
      actionRef,
      'data-testid': testId,
    },
    menuRef,
  ): JSX.Element {
    const appearance = { variant, size };
    const action = (
      <ControlButton
        ref={actionRef}
        presentation="split-button-action"
        appearance={{ variant, foldsLabel }}
        disabled={disabled}
        aria-busy={busy}
        loading={loading}
        loadingSpinnerOnly
        aria-label={actionLabel}
        onClick={onClick}
        data-testid={testId}
      >
        {children}
      </ControlButton>
    );
    const chevron = (
      <ControlButton
        ref={menuRef}
        presentation="split-button-menu"
        appearance={appearance}
        disabled={disabled}
        aria-label={menuLabel}
        aria-haspopup={menuKind}
        aria-expanded={menuOpen}
        aria-controls={menuOpen ? menuId : undefined}
        onClick={onMenuToggle}
        data-testid={
          menuTestId ?? (testId ? `${testId}-menu-trigger` : undefined)
        }
      >
        <ChevronDownMediumIcon size="sm" className="shrink-0" />
      </ControlButton>
    );
    return (
      <div className={splitButtonShellClassName(appearance)}>
        {tooltip === undefined ? (
          action
        ) : (
          <Tooltip label={tooltip} className="items-stretch">
            {action}
          </Tooltip>
        )}
        <span aria-hidden className={splitButtonDividerClassName(variant)} />
        {menuTooltip === undefined ? (
          chevron
        ) : (
          <Tooltip
            label={menuTooltip}
            className="items-stretch"
            suppressed={menuOpen}
          >
            {chevron}
          </Tooltip>
        )}
      </div>
    );
  },
);
