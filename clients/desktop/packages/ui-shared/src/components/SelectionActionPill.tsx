'use client';

import {
  forwardRef,
  useCallback,
  useEffect,
  useRef,
  useState,
  type JSX,
  type MouseEvent,
  type ReactNode,
} from 'react';
import { CheckIcon, CopyIcon } from '../icons/AppIcons';
import { Button } from '../primitives/Button';
import { Menu, MenuPointAnchor } from '../primitives/Menu';
import type { PopoverAnchorRect } from '../primitives/Popover';
import { Tooltip } from '../primitives/Tooltip';

const COPIED_DURATION_MS = 1500;
const SELECTION_GAP = 6;

interface SelectionPillActionBase {
  readonly key: string;
  readonly tooltip: string;
  readonly testId: string;
}

export interface SelectionPillButtonAction extends SelectionPillActionBase {
  readonly label: string;
  readonly icon: ReactNode;
  readonly shortcut?: string;
  readonly onSelect: () => void;
}

export interface SelectionPillCopyAction extends SelectionPillActionBase {
  readonly onCopy: () => boolean | Promise<boolean>;
}

export type SelectionPillAction =
  | SelectionPillButtonAction
  | SelectionPillCopyAction;

export type SelectionActionPillPlacement =
  | {
      readonly kind: 'window';
      readonly rect: PopoverAnchorRect;
      readonly ownerDocument: Document;
    }
  | { readonly kind: 'pane'; readonly top: number; readonly left: number };

export interface SelectionActionPillProps {
  readonly placement: SelectionActionPillPlacement;
  readonly actions: readonly SelectionPillAction[];
  readonly role?: 'menu';
  readonly 'aria-label'?: string;
  readonly 'data-testid'?: string;
}

function isCopyAction(
  action: SelectionPillAction,
): action is SelectionPillCopyAction {
  return 'onCopy' in action;
}

function keepSelection(event: MouseEvent<HTMLButtonElement>): void {
  event.preventDefault();
  event.stopPropagation();
}

function CopyAction({
  action,
  itemRole,
}: {
  action: SelectionPillCopyAction;
  itemRole: 'menuitem' | undefined;
}): JSX.Element {
  const [copied, setCopied] = useState(false);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const clearTimer = useCallback((): void => {
    if (timerRef.current !== null) {
      clearTimeout(timerRef.current);
      timerRef.current = null;
    }
  }, []);
  useEffect((): (() => void) => clearTimer, [clearTimer]);

  const label = copied ? 'Copied' : action.tooltip;
  return (
    <Tooltip label={label}>
      <Button
        variant="ghost"
        size="compact"
        role={itemRole}
        data-testid={action.testId}
        aria-label={label}
        onMouseDown={keepSelection}
        onClick={(event): void => {
          keepSelection(event);
          void (async (): Promise<void> => {
            if (!(await action.onCopy())) return;
            clearTimer();
            setCopied(true);
            timerRef.current = setTimeout((): void => {
              setCopied(false);
              timerRef.current = null;
            }, COPIED_DURATION_MS);
          })();
        }}
      >
        {copied ? (
          <CheckIcon aria-hidden="true" />
        ) : (
          <CopyIcon aria-hidden="true" />
        )}
        <span>{copied ? 'Copied' : 'Copy'}</span>
      </Button>
    </Tooltip>
  );
}

function ButtonAction({
  action,
  itemRole,
}: {
  action: SelectionPillButtonAction;
  itemRole: 'menuitem' | undefined;
}): JSX.Element {
  return (
    <Tooltip label={action.tooltip}>
      <Button
        variant="ghost"
        size="compact"
        role={itemRole}
        data-testid={action.testId}
        shortcut={action.shortcut}
        onMouseDown={keepSelection}
        onClick={(event): void => {
          keepSelection(event);
          action.onSelect();
        }}
      >
        {action.icon}
        <span>{action.label}</span>
      </Button>
    </Tooltip>
  );
}

function ignoreOpenChange(): void {}

export const SelectionActionPill = forwardRef<
  HTMLDivElement,
  SelectionActionPillProps
>(function SelectionActionPill(
  {
    placement,
    actions,
    role,
    'aria-label': ariaLabel,
    'data-testid': dataTestId,
  },
  ref,
): JSX.Element {
  const anchorRef = useRef<HTMLSpanElement>(null);
  const itemRole = role === 'menu' ? 'menuitem' : undefined;
  const pill = (
    <div
      ref={ref}
      role={role}
      aria-label={ariaLabel}
      data-testid={dataTestId}
      className="flex gap-0.5 whitespace-nowrap rounded-full bg-card p-0.5 fg-primary shadow-xl"
      onMouseDown={(event): void => event.stopPropagation()}
    >
      {actions.map((action) =>
        isCopyAction(action) ? (
          <CopyAction key={action.key} action={action} itemRole={itemRole} />
        ) : (
          <ButtonAction key={action.key} action={action} itemRole={itemRole} />
        ),
      )}
    </div>
  );

  if (placement.kind === 'pane') {
    return (
      <div
        className="absolute z-20"
        style={{ top: placement.top, left: placement.left }}
      >
        {pill}
      </div>
    );
  }
  const { rect, ownerDocument } = placement;
  return (
    <>
      <MenuPointAnchor
        ref={anchorRef}
        x={rect.left}
        y={rect.top}
        width={rect.width}
        height={rect.height}
        ownerDocument={ownerDocument}
      />
      <Menu
        open
        onOpenChange={ignoreOpenChange}
        anchorRef={anchorRef}
        anchorRect={rect}
        ownerDocument={ownerDocument}
        placement="top-right"
        preserveHeightOnCollision
        gap={SELECTION_GAP}
        viewportPadding={SELECTION_GAP}
        interaction="passive"
        motion="none"
        role="presentation"
        shell="bare"
        padding="none"
        className="w-max"
      >
        {pill}
      </Menu>
    </>
  );
});

SelectionActionPill.displayName = 'SelectionActionPill';
