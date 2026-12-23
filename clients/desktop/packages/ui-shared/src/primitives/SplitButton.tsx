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
  /** The action's label. */
  readonly children: ReactNode;
  readonly variant?: SplitButtonVariant;
  /** `md` (32px, the default) matches the composer's send button. */
  readonly size?: SplitButtonSize;
  /** Runs the action. */
  readonly onClick: () => void;
  /** Names the chevron for assistive technology, for example "More allow options". */
  readonly menuLabel: string;
  /** Whether the chevron's menu is open; the chevron keeps its hover look while it is. */
  readonly menuOpen: boolean;
  /** Opens or closes the chevron's menu. The caller renders the menu, anchored to `ref`. */
  readonly onMenuToggle: () => void;
  readonly disabled?: boolean;
  /** The action's own work is running (`aria-busy`); pair it with `disabled`. */
  readonly busy?: boolean;
  /** Names the action half when its label folds away or needs more words. */
  readonly 'aria-label'?: string;
  /** A tip on the action half. */
  readonly tooltip?: string;
  /** A tip on the chevron, closed while its menu is open. */
  readonly menuTooltip?: string;
  /** What the chevron opens. */
  readonly menuKind?: 'menu' | 'listbox';
  /** The id of the open menu. */
  readonly menuId?: string;
  /** Tags the chevron, in place of `<data-testid>-menu-trigger`. */
  readonly menuTestId?: string;
  /** The label is a `MorphLabel` beside an icon, so its padding folds too. */
  readonly foldsLabel?: boolean;
  /** The action half, for callers that move focus to it. */
  readonly actionRef?: Ref<HTMLButtonElement>;
  /** Tags the action half, like a plain `Button`; the chevron gets `-menu-trigger`. */
  readonly 'data-testid'?: string;
}

/**
 * An action joined to a menu of related actions (Allow once beside its
 * "Allow always" options): one capsule, split by a hairline into the action
 * and a chevron, each with its own hover. The forwarded ref is the chevron,
 * so the caller's `Menu` anchors to it.
 */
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
