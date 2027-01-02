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

export interface CustomizeRowSplitStatus {
  readonly targetKey?: string;
  readonly current: InstalledItemStatus;
  readonly heading?: string;
  readonly targetKind?: InstalledItemTarget['kind'];
  readonly busy?: boolean;
  readonly onChange: InstalledItemStatusChoice;
}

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

export interface CustomizeRowSplitAction {
  readonly label: string;
  readonly accessibleName: string;
  readonly glyph?: InstalledItemStatusGlyph;
  readonly tone?: CustomizeRowSplitTone;
  readonly busy?: boolean;
  readonly onPrimary?: () => void;
  readonly disabled?: boolean;
  readonly reason?: string;
  readonly primaryTestId?: string;
  readonly statuses?: readonly CustomizeRowSplitStatus[];
  readonly leadingItems?: readonly CustomizeRowMenuItem[];
  readonly omitItemIds?: readonly string[];
}

export interface CustomizeRowSplitButtonProps {
  readonly entryName: string;
  readonly idPrefix: string;
  readonly action: CustomizeRowSplitAction;
  readonly items: readonly CustomizeRowMenuItem[];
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
  const menuOnly =
    action.onPrimary === undefined &&
    statuses.length === 0 &&
    action.reason === undefined &&
    menuItems.length > 0;
  if (action.onPrimary === undefined && !menuOnly) {
    const statusControl = (
      <div className="flex shrink-0 flex-col items-end gap-1">
        {statuses.length === 0 ? (
          <InstalledItemStatusUnavailable
            itemName={entryName}
            label={action.label}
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
