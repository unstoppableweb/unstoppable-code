'use client';

import { useId, useRef, useState, type JSX } from 'react';
import { MoreHorizontalIcon, SettingsIcon, TrashIcon } from '../icons/AppIcons';
import {
  ActionMenuItems,
  ActionMenuRowStyle,
  type ActionMenuItem,
} from '../primitives/ActionMenuItems';
import { Button } from '../primitives/Button';
import { MENU_GAP, Menu } from '../primitives/Menu';
import { UninstallConfirmDialog } from './UninstallConfirmDialog';

export interface InstalledShareMenuTestIds {
  readonly kebab: string;
  readonly menu: string;
  readonly manage: string;
  readonly uninstall: string;
  readonly uninstallConfirm: string;
  readonly uninstallDialog: string;
}

const DEFAULT_TEST_IDS: InstalledShareMenuTestIds = {
  kebab: 'installed-share-kebab',
  menu: 'installed-share-menu',
  manage: 'installed-share-manage',
  uninstall: 'installed-share-uninstall',
  uninstallConfirm: 'installed-share-uninstall-confirm',
  uninstallDialog: 'installed-share-uninstall-dialog',
};

export interface InstalledShareMenuProps {
  readonly uninstallTitle?: string;
  readonly onManage: () => void;
  readonly onUninstall?: () => Promise<boolean>;
  readonly busy?: boolean;
  readonly manageLabel?: string;
  readonly uninstallErrorMessage?: string;
  readonly uninstallErrorRecorded?: boolean;
  readonly placement?: 'above' | 'below';
  readonly testIds?: Partial<InstalledShareMenuTestIds>;
}

type InstalledShareMenuAction = 'manage' | 'uninstall';

export function InstalledShareMenu({
  uninstallTitle = 'Uninstall this item?',
  onManage,
  onUninstall,
  busy = false,
  manageLabel = 'Manage',
  uninstallErrorMessage = 'Could not uninstall. Try again.',
  uninstallErrorRecorded = false,
  placement = 'below',
  testIds,
}: InstalledShareMenuProps): JSX.Element {
  const ids = { ...DEFAULT_TEST_IDS, ...testIds };
  const [open, setOpen] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const kebabRef = useRef<HTMLButtonElement>(null);
  const menuId = useId();

  const items: ActionMenuItem<InstalledShareMenuAction>[] = [
    {
      key: 'manage',
      label: manageLabel,
      icon: <SettingsIcon />,
      disabled: busy,
      testId: ids.manage,
      onSelect: onManage,
    },
  ];
  if (onUninstall) {
    items.push({
      key: 'uninstall',
      label: 'Uninstall',
      icon: <TrashIcon />,
      tone: 'destructive',
      disabled: busy,
      separatorBefore: true,
      testId: ids.uninstall,
      onSelect: (): void => {
        setConfirming(true);
      },
    });
  }

  return (
    <div className="relative inline-flex shrink-0">
      <Button
        ref={kebabRef}
        variant="secondary"
        size="lg"
        iconOnly
        data-testid={ids.kebab}
        aria-label="More actions"
        aria-expanded={open}
        aria-haspopup="menu"
        aria-controls={open ? menuId : undefined}
        disabled={busy}
        onClick={(): void => {
          setOpen((value) => !value);
        }}
      >
        <MoreHorizontalIcon size="sm" aria-hidden />
      </Button>
      <Menu
        id={menuId}
        open={open}
        onOpenChange={setOpen}
        anchorRef={kebabRef}
        placement={placement === 'above' ? 'top-right' : 'bottom-right'}
        gap={MENU_GAP}
        interaction="menu"
        data-testid={ids.menu}
        className="w-52"
      >
        <ActionMenuRowStyle>
          <ActionMenuItems
            items={items}
            onSelect={(item): void => {
              setOpen(false);
              kebabRef.current?.focus({ preventScroll: true });
              item.onSelect?.();
            }}
          />
        </ActionMenuRowStyle>
      </Menu>
      {confirming && onUninstall && (
        <UninstallConfirmDialog
          {...(uninstallErrorRecorded
            ? { errorRecordingDisabled: true as const }
            : { errorSource: 'uninstall-installed-share' })}
          title={uninstallTitle}
          message="This removes your installed copy. You can install it again later."
          dataTestId={ids.uninstallDialog}
          confirmTestId={ids.uninstallConfirm}
          restoreFocusRef={kebabRef}
          fallbackErrorMessage={uninstallErrorMessage}
          onConfirm={async (): Promise<string | null> =>
            (await onUninstall()) ? null : uninstallErrorMessage
          }
          onUninstalled={(): void => {
            setConfirming(false);
          }}
          onCancel={(): void => {
            setConfirming(false);
          }}
        />
      )}
    </div>
  );
}
