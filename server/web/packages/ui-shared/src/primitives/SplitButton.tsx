import { forwardRef, type JSX, type ReactNode, type Ref } from 'react';
import { ControlButton } from './Button';
import {
  splitButtonDividerClassName,
  splitButtonShellClassName,
  type SplitButtonSize,
  type SplitButtonVariant,
} from './control-button-shared';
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
      actionRef,
      'data-testid': testId,
    },
    menuRef,
  ): JSX.Element {
    const appearance = { variant, size };
    return (
      <div className={splitButtonShellClassName(appearance)}>
        <ControlButton
          ref={actionRef}
          presentation="split-button-action"
          appearance={appearance}
          disabled={disabled}
          onClick={onClick}
          data-testid={testId}
        >
          {children}
        </ControlButton>
        <span aria-hidden className={splitButtonDividerClassName(variant)} />
        <ControlButton
          ref={menuRef}
          presentation="split-button-menu"
          appearance={appearance}
          disabled={disabled}
          aria-label={menuLabel}
          aria-haspopup="menu"
          aria-expanded={menuOpen}
          onClick={onMenuToggle}
          data-testid={testId ? `${testId}-menu-trigger` : undefined}
        >
          <ChevronDownMediumIcon size="sm" className="shrink-0" />
        </ControlButton>
      </div>
    );
  },
);
