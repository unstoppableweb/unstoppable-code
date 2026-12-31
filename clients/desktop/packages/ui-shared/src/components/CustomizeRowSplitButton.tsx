import { useRef, useState, type JSX } from 'react';
import type {
  InstalledItemStatus,
  InstalledItemTarget,
} from '@canopy/protocol/installed-items';
import { Button } from '../primitives/Button';
import { ChevronDownMediumIcon } from '../icons/AppIcons';
import {
  CustomizeRowMenu,
  type CustomizeRowMenuItem,
} from './CustomizeRowMenu';
import { MenuItem } from '../primitives/MenuItem';
import { Menu } from '../primitives/Menu';
import {
  InstalledItemStatusPicker,
  InstalledItemStatusUnavailable,
  type InstalledItemStatusChoice,
  type InstalledItemStatusGlyph,
} from './InstalledItemStatusPicker';
import type { ItemStateTone } from './ItemStateMark';
import { LoadingSpinner } from '../primitives/LoadingSpinner';
import { SplitButton } from '../primitives/SplitButton';
import { Tooltip } from '../primitives/Tooltip';

/** One status a row's caret menu can switch, as the status picker offers it. */
export interface CustomizeRowSplitStatus {
  readonly targetKey?: string;
  readonly current: InstalledItemStatus;
  /** Names the listing when a row stands for several (a provider). */
  readonly heading?: string;
  readonly targetKind?: InstalledItemTarget['kind'];
  readonly busy?: boolean;
  readonly onChange: InstalledItemStatusChoice;
}

/** What a row's split control shows: one of the shared item states. */
export type CustomizeRowSplitTone = Extract<
  ItemStateTone,
  | 'active'
  | 'available'
  | 'disabled'
  | 'unavailable'
  | 'add'
  | 'run'
  | 'installed'
  | 'sign-in'
>;

/**
 * A Customize row's one action control (CAN-6813): the main segment shows
 * the row's state (Add, Active, Available, Disabled, Run) and the caret
 * opens the row's existing actions. Sign-in and updates never replace the
 * state; the row says them on its own lines. Pure display: the host decides
 * the state and owns every action.
 */
export interface CustomizeRowSplitAction {
  readonly label: string;
  /** The main segment's accessible name. */
  readonly accessibleName: string;
  /** A status glyph before the label; `tone` wins when both are set. */
  readonly glyph?: InstalledItemStatusGlyph;
  /** The state's icon and label ink. */
  readonly tone?: CustomizeRowSplitTone;
  readonly busy?: boolean;
  /** Runs the state's action; omitted, the main segment opens the menu. */
  readonly onPrimary?: () => void;
  /** The action can't run right now; the caret's menu still opens. */
  readonly disabled?: boolean;
  /** Why the state cannot change here; shown on hover and focus. */
  readonly reason?: string;
  readonly primaryTestId?: string;
  /** Status choices, first in the menu. */
  readonly statuses?: readonly CustomizeRowSplitStatus[];
  /** State-specific choices (Add from a provider), before the row's actions. */
  readonly leadingItems?: readonly CustomizeRowMenuItem[];
  /** Row menu items the main segment already runs (Update, Connect). */
  readonly omitItemIds?: readonly string[];
}

export interface CustomizeRowSplitButtonProps {
  readonly entryName: string;
  /** Section-qualified, so repeated entries keep unique identifiers. */
  readonly idPrefix: string;
  readonly action: CustomizeRowSplitAction;
  /** The row's existing actions, as its ⋯ menu lists them. */
  readonly items: readonly CustomizeRowMenuItem[];
  /** The caret's test id; menu rows extend it as the ⋯ menu's do. */
  readonly testId?: string;
}

function MenuRow({
  item,
  testId,
  onClose,
}: {
  readonly item: CustomizeRowMenuItem;
  readonly testId: string | undefined;
  readonly onClose: () => void;
}): JSX.Element {
  return (
    <Tooltip
      label={item.disabledReason}
      clamp={false}
      disabled={!item.disabledReason}
      className="w-full"
    >
      <MenuItem
        data-testid={testId ? `${testId}-${item.id}` : undefined}
        tone={item.destructive ? 'destructive' : 'default'}
        disabled={item.disabled}
        aria-disabled={item.disabled || undefined}
        aria-description={item.disabledReason}
        aria-label={
          item.disabledReason
            ? `${item.label}: ${item.disabledReason}`
            : item.label
        }
        onClick={() => {
          if (item.disabled) return;
          onClose();
          item.onSelect();
        }}
      >
        {item.label}
      </MenuItem>
    </Tooltip>
  );
}

/** The last resort for a disabled control whose caller gave no reason. */
const NO_REASON = 'This can’t be changed here.';

export function CustomizeRowSplitButton({
  entryName,
  idPrefix,
  action,
  items,
  testId,
}: CustomizeRowSplitButtonProps): JSX.Element {
  const [open, setOpen] = useState(false);
  const caretRef = useRef<HTMLButtonElement>(null);
  const statuses = action.statuses ?? [];
  const menuItems = [...(action.leadingItems ?? []), ...items];
  // A status is the standard dropdown: it runs nothing. A row whose status
  // cannot change keeps the control, off, and says why on hover and focus.
  // An action with choices and no default (Add from one of two marketplaces,
  // a workflow's Turn on) is not a status: its button opens the menu.
  const menuOnly =
    action.onPrimary === undefined &&
    statuses.length === 0 &&
    action.reason === undefined &&
    menuItems.length > 0;
  // A status runs nothing, so the row's own actions (Test connection,
  // Remove…) keep their ⋯ menu beside it, under the caret's test id.
  if (action.onPrimary === undefined && !menuOnly) {
    const statusControl = (
      <div className="flex shrink-0 flex-col items-end gap-1">
        {statuses.length === 0 ? (
          <InstalledItemStatusUnavailable
            itemName={entryName}
            label={action.label}
            // A disabled control always says why.
            reason={action.reason ?? NO_REASON}
            testId={action.primaryTestId}
          />
        ) : (
          statuses.map((status, index) => (
            <InstalledItemStatusPicker
              key={status.heading ?? index}
              itemName={status.heading ?? entryName}
              status={status.current}
              onChange={status.onChange}
              busy={status.busy === true || action.busy === true}
              disabledReason={
                action.disabled ? (action.reason ?? NO_REASON) : undefined
              }
              targetKind={status.targetKind}
              prefix={statuses.length > 1 ? status.heading : undefined}
              testId={
                statuses.length > 1
                  ? `${action.primaryTestId ?? idPrefix}-status-${String(index)}`
                  : action.primaryTestId
              }
            />
          ))
        )}
      </div>
    );
    return (
      <div className="flex shrink-0 items-start gap-1">
        {statusControl}
        {menuItems.length > 0 && (
          <span className="flex w-7 shrink-0 justify-end pointer-coarse:w-11">
            <CustomizeRowMenu
              entryName={entryName}
              idPrefix={idPrefix}
              items={menuItems}
              testId={testId}
            />
          </span>
        )}
      </div>
    );
  }
  // An action is a button; with a menu of related actions, a split button.
  const onPrimary = action.onPrimary;
  const label = action.busy ? (
    <LoadingSpinner sizePx={14} decorative />
  ) : (
    action.label
  );
  const disabled = action.busy === true || action.disabled === true;
  const menu = (
    <Menu
      id={`${idPrefix}-menu`}
      open={open}
      onOpenChange={setOpen}
      anchorRef={caretRef}
      placement="bottom-right"
      aria-label={`Actions for ${entryName}`}
      data-testid={testId ? `${testId}-surface` : undefined}
      className="min-w-40"
    >
      {menuItems.map((item) => (
        <MenuRow
          key={item.id}
          item={item}
          testId={testId}
          onClose={(): void => setOpen(false)}
        />
      ))}
    </Menu>
  );
  const control =
    onPrimary === undefined ? (
      <>
        <Button
          ref={caretRef}
          type="button"
          variant="secondary"
          size="compact"
          data-testid={action.primaryTestId}
          aria-label={action.accessibleName}
          aria-busy={action.busy || undefined}
          aria-haspopup="menu"
          aria-expanded={open}
          disabled={disabled}
          onClick={(): void => setOpen((value) => !value)}
        >
          {label}
          <ChevronDownMediumIcon size="xs" aria-hidden="true" />
        </Button>
        {menu}
      </>
    ) : menuItems.length === 0 ? (
      <Button
        type="button"
        variant="secondary"
        size="compact"
        data-testid={action.primaryTestId}
        aria-label={action.accessibleName}
        aria-busy={action.busy || undefined}
        disabled={disabled}
        onClick={onPrimary}
      >
        {label}
      </Button>
    ) : (
      <>
        <SplitButton
          ref={caretRef}
          variant="secondary"
          size="sm"
          data-testid={action.primaryTestId}
          disabled={disabled}
          onClick={onPrimary}
          menuLabel={`More actions for ${entryName}`}
          menuOpen={open}
          onMenuToggle={(): void => setOpen((value) => !value)}
        >
          {label}
        </SplitButton>
        {menu}
      </>
    );
  return (
    <Tooltip label={action.reason} clamp={false} disabled={!action.reason}>
      <span className="flex shrink-0 items-center">{control}</span>
    </Tooltip>
  );
}
