import { useId, useRef, useState, type JSX } from 'react';
import {
  Dot,
  MenuDivider,
  MenuItem,
  MenuItemIcon,
  Menu,
  ListRow,
  NestedMenuFlyout,
  type DotTone,
} from '@canopy/ui-shared/components';
import {
  CheckIcon,
  ChevronDownMediumIcon,
  MacbookIcon,
  PlusIcon,
  StopIcon,
} from '@canopy/ui-shared/icons/AppIcons';
import {
  AUTOCAPTURE_IGNORE_CLASS,
  REPLAY_MASK_CLASS,
} from '@canopy/ui-shared/lib/replay-privacy';
import {
  ADD_COMPUTER_LABEL,
  COMPUTERS_LABEL,
  remoteHostDotTone,
  type RemoteHostStatus,
} from './remote-control-display';

const PRIVATE_NAME_CLASS = `${REPLAY_MASK_CLASS} ${AUTOCAPTURE_IGNORE_CLASS}`;

export interface RemoteControlComputerRow {
  readonly deviceId: string;
  readonly name: string;
  readonly status: RemoteHostStatus | null;
}

export interface RemoteControlLocalComputer {
  readonly name: string;
  readonly label: string;
}

export interface RemoteControlComputerMenuItemsProps {
  readonly computers: readonly RemoteControlComputerRow[];
  readonly localComputer?: RemoteControlLocalComputer;
  readonly checked?: { readonly deviceId: string | null };
  readonly onChoose: (deviceId: string | null) => void;
  readonly onAdd: () => void;
  readonly stop?: { readonly label: string; readonly onSelect: () => void };
  readonly onClose: () => void;
  readonly testIdPrefix: string;
  readonly dividerBeforeAdd: boolean;
}

export function RemoteControlComputerMenuItems({
  computers,
  localComputer,
  checked,
  onChoose,
  onAdd,
  stop,
  onClose,
  testIdPrefix,
  dividerBeforeAdd,
}: RemoteControlComputerMenuItemsProps): JSX.Element {
  const labelIdPrefix = useId();
  const choose = (deviceId: string | null): void => {
    onClose();
    onChoose(deviceId);
  };
  return (
    <>
      {localComputer ? (
        <MenuItem
          role="menuitemradio"
          aria-checked={checked?.deviceId === null}
          data-testid={`${testIdPrefix}-option-local`}
          onClick={() => choose(null)}
        >
          <MenuItemIcon>
            <MacbookIcon size={16} aria-hidden="true" />
          </MenuItemIcon>
          <span className={`${PRIVATE_NAME_CLASS} min-w-0 flex-1 truncate`}>
            {localComputer.name}
          </span>
          <span className="shrink-0 text-xs fg-secondary">
            {localComputer.label}
          </span>
          {checked?.deviceId === null ? (
            <CheckIcon size={16} aria-hidden="true" className="shrink-0" />
          ) : null}
        </MenuItem>
      ) : null}
      {computers.map((computer) => {
        const selected = checked?.deviceId === computer.deviceId;
        const labelId = `${labelIdPrefix}-${computer.deviceId}`;
        return (
          <MenuItem
            key={computer.deviceId}
            role="menuitemradio"
            aria-checked={selected}
            aria-labelledby={labelId}
            data-testid={`${testIdPrefix}-option-${computer.deviceId}`}
            onClick={() => choose(computer.deviceId)}
          >
            <MenuItemIcon>
              <MacbookIcon size={16} aria-hidden="true" />
            </MenuItemIcon>
            <span id={labelId} hidden className={PRIVATE_NAME_CLASS}>
              {computer.status
                ? `${computer.name}, ${computer.status.label}`
                : computer.name}
            </span>
            <span className={`${PRIVATE_NAME_CLASS} min-w-0 flex-1 truncate`}>
              {computer.name}
            </span>
            {computer.status ? (
              <span className="shrink-0 text-xs fg-secondary">
                {computer.status.label}
              </span>
            ) : null}
            {selected ? (
              <CheckIcon size={16} aria-hidden="true" className="shrink-0" />
            ) : null}
          </MenuItem>
        );
      })}
      {dividerBeforeAdd ? <MenuDivider /> : null}
      <MenuItem
        data-testid={`${testIdPrefix}-add`}
        onClick={() => {
          onClose();
          onAdd();
        }}
      >
        <MenuItemIcon>
          <PlusIcon size={16} aria-hidden="true" />
        </MenuItemIcon>
        <span className="min-w-0 flex-1 truncate">{ADD_COMPUTER_LABEL}</span>
      </MenuItem>
      {stop ? (
        <MenuItem
          data-testid={`${testIdPrefix}-stop`}
          onClick={() => {
            onClose();
            stop.onSelect();
          }}
        >
          <MenuItemIcon>
            <StopIcon size={16} aria-hidden="true" />
          </MenuItemIcon>
          <span className="min-w-0 flex-1 truncate">{stop.label}</span>
        </MenuItem>
      ) : null}
    </>
  );
}

export interface RemoteControlComputersMenuItemProps {
  readonly computers: readonly RemoteControlComputerRow[];
  readonly localComputer?: RemoteControlLocalComputer;
  readonly onChoose: (deviceId: string | null) => void;
  readonly onAdd: () => void;
  readonly onClose: () => void;
  readonly testIdPrefix: string;
}

export function RemoteControlComputersMenuItem({
  computers,
  localComputer,
  onChoose,
  onAdd,
  onClose,
  testIdPrefix,
}: RemoteControlComputersMenuItemProps): JSX.Element {
  return (
    <NestedMenuFlyout
      label={COMPUTERS_LABEL}
      leading={<MacbookIcon size={16} aria-hidden="true" />}
      {...(computers.length > 0 ? { trailing: computers.length } : {})}
      menuWidth="compact"
      triggerTestId={testIdPrefix}
      menuTestId={`${testIdPrefix}-menu`}
      closeOnSelect={false}
    >
      <RemoteControlComputerMenuItems
        computers={computers}
        {...(localComputer ? { localComputer } : {})}
        onChoose={onChoose}
        onAdd={onAdd}
        onClose={onClose}
        testIdPrefix={testIdPrefix}
        dividerBeforeAdd
      />
    </NestedMenuFlyout>
  );
}

function StatusDot({
  tone,
  testId,
}: {
  readonly tone: DotTone;
  readonly testId: string;
}): JSX.Element {
  return (
    <span className="inline-flex h-4 w-4 shrink-0 items-center justify-center">
      <Dot tone={tone} data-testid={testId} />
    </span>
  );
}

export interface RemoteControlComputerPickerProps {
  readonly current: {
    readonly name: string;
    readonly status: RemoteHostStatus;
  };
  readonly menu: Omit<
    RemoteControlComputerMenuItemsProps,
    'onClose' | 'testIdPrefix' | 'dividerBeforeAdd'
  >;
  readonly menuInstantInteractions?: boolean;
}

export function RemoteControlComputerPicker({
  current,
  menu,
  menuInstantInteractions = false,
}: RemoteControlComputerPickerProps): JSX.Element {
  const [open, setOpen] = useState(false);
  const rowRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuId = useId();
  const triggerLabelId = useId();
  const currentDot = remoteHostDotTone(current.status.tone);
  const triggerLabel = `Computer: ${current.name}, ${current.status.label}`;

  const close = (): void => {
    setOpen(false);
    triggerRef.current?.focus();
  };

  return (
    <div className="relative w-full min-w-0">
      <div ref={rowRef} className="flex w-full items-center gap-0">
        <ListRow
          ref={triggerRef}
          onClick={() => setOpen((value) => !value)}
          data-testid="sidebar-machine-picker"
          data-machine-mode="remote"
          aria-expanded={open}
          aria-haspopup="menu"
          aria-controls={open ? menuId : undefined}
          aria-labelledby={triggerLabelId}
          className="min-w-0"
          icon={<MacbookIcon size={16} aria-hidden="true" />}
          trailing={
            <span className="flex items-center gap-2">
              {currentDot ? (
                <StatusDot
                  tone={currentDot}
                  testId="sidebar-machine-picker-status"
                />
              ) : null}
              <ChevronDownMediumIcon
                size={16}
                aria-hidden="true"
                className="shrink-0 fg-secondary"
              />
            </span>
          }
        >
          <span id={triggerLabelId} hidden className={PRIVATE_NAME_CLASS}>
            {triggerLabel}
          </span>
          <span className={PRIVATE_NAME_CLASS}>{current.name}</span>
        </ListRow>
      </div>
      <Menu
        id={menuId}
        open={open}
        onOpenChange={setOpen}
        anchorRef={rowRef}
        returnFocusRef={triggerRef}
        placement="top-left"
        aria-label="Switch computer"
        data-testid="sidebar-machine-picker-menu"
        className={
          menuInstantInteractions ? 'sidebar-instant-interactions w-64' : 'w-64'
        }
        closeOnSelect={false}
      >
        <RemoteControlComputerMenuItems
          {...menu}
          onClose={close}
          testIdPrefix="sidebar-machine"
          dividerBeforeAdd
        />
      </Menu>
    </div>
  );
}
