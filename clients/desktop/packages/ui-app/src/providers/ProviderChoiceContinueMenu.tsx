'use client';

import { useId, useRef, useState, type JSX } from 'react';
import {
  CHOOSE_PROVIDER_LABEL,
  CONTINUE_MENU_LABEL,
  MenuItem,
  MENU_GAP,
  Menu,
  NoticeButton,
  type NoticeButtonVariant,
} from '@canopy/ui-shared/components';
import { ChevronDown } from '@canopy/ui-shared/icons/AppIcons';

export interface ProviderChoiceContinueMenuProps {
  readonly continueLabel: string;
  readonly onContinue: () => void;
  readonly onChooseProvider: () => void;
  readonly variant: NoticeButtonVariant;
  readonly busy?: boolean;
  readonly testId?: string;
}

export function ProviderChoiceContinueMenu({
  continueLabel,
  onContinue,
  onChooseProvider,
  variant,
  busy = false,
  testId,
}: ProviderChoiceContinueMenuProps): JSX.Element {
  const [open, setOpen] = useState(false);
  const anchorRef = useRef<HTMLSpanElement | null>(null);
  const buttonRef = useRef<HTMLButtonElement | null>(null);
  const menuId = useId();
  const select = (action: () => void) => (): void => {
    setOpen(false);
    buttonRef.current?.focus({ preventScroll: true });
    action();
  };
  return (
    <>
      <span ref={anchorRef} className="inline-flex max-w-full">
        <NoticeButton
          ref={buttonRef}
          variant={variant}
          busy={busy}
          aria-haspopup="menu"
          aria-expanded={open}
          aria-controls={open ? menuId : undefined}
          onClick={(): void => setOpen((current) => !current)}
          {...(testId !== undefined ? { 'data-testid': testId } : {})}
        >
          {CONTINUE_MENU_LABEL}
          <ChevronDown size="sm" aria-hidden="true" />
        </NoticeButton>
      </span>
      <Menu
        id={menuId}
        open={open}
        onOpenChange={setOpen}
        anchorRef={anchorRef}
        returnFocusRef={buttonRef}
        placement="top-right"
        gap={MENU_GAP}
        interaction="menu"
        aria-label={CONTINUE_MENU_LABEL}
        {...(testId !== undefined ? { 'data-testid': `${testId}-menu` } : {})}
      >
        <MenuItem
          onClick={select(onContinue)}
          {...(testId !== undefined
            ? { 'data-testid': `${testId}-continue` }
            : {})}
        >
          {continueLabel}
        </MenuItem>
        <MenuItem
          onClick={select(onChooseProvider)}
          {...(testId !== undefined
            ? { 'data-testid': `${testId}-choose` }
            : {})}
        >
          {CHOOSE_PROVIDER_LABEL}
        </MenuItem>
      </Menu>
    </>
  );
}
