import { clipboard, ipcMain, Menu } from 'electron';
import type {
  BrowserWindow,
  ContextMenuParams,
  MenuItemConstructorOptions,
  WebContents,
} from 'electron';
import { hostPlatformOperatingSystem } from '@canopy/core-platform';
import { lookUpMenuLabel } from '@canopy/ui-shared/lib/look-up-label';
import { isE2eBuild } from './e2e-gate';

export type EditableContextMenuAction =
  | 'cut'
  | 'copy'
  | 'paste'
  | 'selectAll'
  | 'lookUp';

export interface EditableContextMenuItem {
  id: EditableContextMenuAction;
  label: string;
  accelerator?: string;
  enabled: boolean;
  separatorBefore?: boolean;
}

export interface EditableContextMenuEnvironment {
  clipboardHasContent: boolean;
  platform: NodeJS.Platform;
}

interface EditableContextMenuE2eRecord {
  count: number;
  windowId: number;
  items: EditableContextMenuItem[];
}

declare global {
  var __CANOPY_E2E_EDITABLE_CONTEXT_MENU__:
    | EditableContextMenuE2eRecord
    | undefined;
}

export const E2E_EDITABLE_CONTEXT_MENU_CLICK_CHANNEL =
  'e2e:editable-context-menu-click';

const MENU_ITEMS: ReadonlyArray<{
  id: Exclude<EditableContextMenuAction, 'lookUp'>;
  label: string;
  accelerator: string;
}> = [
  { id: 'cut', label: 'Cut', accelerator: 'CmdOrCtrl+X' },
  { id: 'copy', label: 'Copy', accelerator: 'CmdOrCtrl+C' },
  { id: 'paste', label: 'Paste', accelerator: 'CmdOrCtrl+V' },
  { id: 'selectAll', label: 'Select All', accelerator: 'CmdOrCtrl+A' },
];

export function buildEditableContextMenuItems(
  params: Pick<ContextMenuParams, 'isEditable' | 'editFlags' | 'selectionText'>,
  environment: EditableContextMenuEnvironment,
): EditableContextMenuItem[] | null {
  if (!params.isEditable) return null;
  const { editFlags } = params;
  const enabled: Record<(typeof MENU_ITEMS)[number]['id'], boolean> = {
    cut: editFlags.canCut,
    copy: editFlags.canCopy,
    paste: editFlags.canPaste && environment.clipboardHasContent,
    selectAll: editFlags.canSelectAll,
  };
  const showAccelerators = environment.platform === 'win32';
  const items = MENU_ITEMS.map(
    ({ id, label, accelerator }): EditableContextMenuItem => ({
      id,
      label,
      ...(showAccelerators ? { accelerator } : {}),
      enabled: enabled[id],
    }),
  );
  const lookUpLabel =
    environment.platform === 'darwin'
      ? lookUpMenuLabel(params.selectionText)
      : null;
  if (lookUpLabel !== null) {
    items.push({
      id: 'lookUp',
      label: lookUpLabel,
      enabled: true,
      separatorBefore: true,
    });
  }
  return items;
}

export function isEditableContextMenuAction(
  value: unknown,
): value is EditableContextMenuAction {
  return value === 'lookUp' || MENU_ITEMS.some((item) => item.id === value);
}

export function runEditableContextMenuAction(
  contents: WebContents,
  id: EditableContextMenuAction,
): void {
  if (contents.isDestroyed()) return;
  switch (id) {
    case 'cut':
      contents.cut();
      return;
    case 'copy':
      contents.copy();
      return;
    case 'paste':
      contents.paste();
      return;
    case 'selectAll':
      contents.selectAll();
      return;
    case 'lookUp':
      if (hostPlatformOperatingSystem() === 'darwin') {
        contents.showDefinitionForSelection();
      }
      return;
  }
}

let e2eLastMenuContents: WebContents | null = null;
let e2eClickListenerRegistered = false;

function registerE2eClickListener(): void {
  if (e2eClickListenerRegistered) return;
  e2eClickListenerRegistered = true;
  ipcMain.on(
    E2E_EDITABLE_CONTEXT_MENU_CLICK_CHANNEL,
    (_event: unknown, id: unknown): void => {
      if (!isEditableContextMenuAction(id) || e2eLastMenuContents === null) {
        return;
      }
      runEditableContextMenuAction(e2eLastMenuContents, id);
    },
  );
}

const MENU_SEPARATOR: MenuItemConstructorOptions = { type: 'separator' };

function presentEditableContextMenu(
  window: BrowserWindow,
  contents: WebContents,
  items: EditableContextMenuItem[],
): void {
  if (isE2eBuild()) {
    e2eLastMenuContents = contents;
    globalThis.__CANOPY_E2E_EDITABLE_CONTEXT_MENU__ = {
      count: (globalThis.__CANOPY_E2E_EDITABLE_CONTEXT_MENU__?.count ?? 0) + 1,
      windowId: window.id,
      items,
    };
    return;
  }
  const template = items.flatMap((item): MenuItemConstructorOptions[] => [
    ...(item.separatorBefore ? [MENU_SEPARATOR] : []),
    {
      label: item.label,
      enabled: item.enabled,
      ...(item.accelerator
        ? { accelerator: item.accelerator, registerAccelerator: false }
        : {}),
      click: (): void => {
        runEditableContextMenuAction(contents, item.id);
      },
    },
  ]);
  Menu.buildFromTemplate(template).popup({ window });
}

type EditableContextMenuTarget =
  | BrowserWindow
  | {
      readonly contents: WebContents;
      readonly hostWindow: () => BrowserWindow | null;
    };

export function attachEditableContextMenu(
  target: EditableContextMenuTarget,
): void {
  const contents = 'contents' in target ? target.contents : target.webContents;
  const hostWindow =
    'contents' in target ? target.hostWindow : (): BrowserWindow => target;
  if (isE2eBuild()) registerE2eClickListener();
  let latestRequest = 0;
  contents.on('context-menu', (_event, params): void => {
    const request = ++latestRequest;
    if (!params.isEditable) return;
    void clipboardHasContent().then((hasContent): void => {
      if (request !== latestRequest || contents.isDestroyed()) return;
      const items = buildEditableContextMenuItems(params, {
        clipboardHasContent: hasContent,
        platform: process.platform,
      });
      if (items === null) return;
      const window = hostWindow();
      if (!window) return;
      presentEditableContextMenu(window, contents, items);
    });
  });
}

async function clipboardHasContent(): Promise<boolean> {
  try {
    const items = await clipboard.read();
    return items.some((item) => item.types.length > 0);
  } catch {
    return true;
  }
}

export function attachEditableContextMenuToContents(
  contents: WebContents,
  hostWindow: () => BrowserWindow | null,
): void {
  attachEditableContextMenu({ contents, hostWindow });
}
