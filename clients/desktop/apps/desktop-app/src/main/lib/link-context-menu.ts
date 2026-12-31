import { clipboard, ipcMain, Menu } from 'electron';
import type {
  BrowserWindow,
  ContextMenuParams,
  MenuItemConstructorOptions,
  WebContents,
} from 'electron';
import { normalizeSafeExternalBrowserUrl } from '../browser/browser-url-policy';
import { isE2eBuild } from './e2e-gate';
import { logMainProcessDebug } from './main-process-logging';
import type { IpcWindowLabel } from './web-contents-send';

export type LinkContextMenuAction =
  | 'copyLink'
  | 'openInBrowser'
  | 'openExternal';

export interface LinkContextMenuItem {
  id: LinkContextMenuAction;
  label: string;
}

export interface LinkContextMenu {
  url: string;
  items: LinkContextMenuItem[];
}

export interface LinkContextMenuDeps {
  canOpenInBrowser: () => boolean;
  openInBrowser: (url: string) => Promise<boolean>;
  openExternal: (url: string) => Promise<void>;
}

interface LinkContextMenuE2eRecord extends LinkContextMenu {
  count: number;
  windowId: number;
}

declare global {
  var __CANOPY_E2E_LINK_CONTEXT_MENU__: LinkContextMenuE2eRecord | undefined;
}

export const E2E_LINK_CONTEXT_MENU_CLICK_CHANNEL =
  'e2e:link-context-menu-click';

const MENU_ITEMS: ReadonlyArray<LinkContextMenuItem> = [
  { id: 'copyLink', label: 'Copy link' },
  { id: 'openInBrowser', label: 'Open in browser' },
  { id: 'openExternal', label: 'Open in external browser' },
];

export function buildLinkContextMenuItems(
  params: Pick<ContextMenuParams, 'linkURL' | 'isEditable'>,
  options: { canOpenInBrowser: boolean },
): LinkContextMenu | null {
  if (params.isEditable || !params.linkURL) return null;
  const url = normalizeSafeExternalBrowserUrl(params.linkURL);
  if (url === null) return null;
  return {
    url,
    items: MENU_ITEMS.filter(
      (item) => item.id !== 'openInBrowser' || options.canOpenInBrowser,
    ),
  };
}

export function shouldOfferOpenInBrowser(args: {
  label: IpcWindowLabel;
  isMainWindow: boolean;
  available: boolean;
}): boolean {
  return args.available && (args.isMainWindow || args.label === 'aux');
}

let linkBrowserTargetAvailable = false;

export function setLinkBrowserTargetAvailable(available: boolean): void {
  linkBrowserTargetAvailable = available;
}

export function isLinkBrowserTargetAvailable(): boolean {
  return linkBrowserTargetAvailable;
}

export function isLinkContextMenuAction(
  value: unknown,
): value is LinkContextMenuAction {
  return MENU_ITEMS.some((item) => item.id === value);
}

export function runLinkContextMenuAction(
  id: LinkContextMenuAction,
  url: string,
  deps: Pick<LinkContextMenuDeps, 'openInBrowser' | 'openExternal'>,
): void {
  switch (id) {
    case 'copyLink':
      void clipboard.writeText(url).catch(() => undefined);
      return;
    case 'openInBrowser':
      void deps.openInBrowser(url).then(
        (handled) => {
          if (!handled) {
            logMainProcessDebug('Link menu: renderer did not take the link');
          }
        },
        () => undefined,
      );
      return;
    case 'openExternal':
      void deps.openExternal(url).catch(() => undefined);
      return;
  }
}

let e2eLastMenu: { url: string; deps: LinkContextMenuDeps } | null = null;
let e2eClickListenerRegistered = false;

function registerE2eClickListener(): void {
  if (e2eClickListenerRegistered) return;
  e2eClickListenerRegistered = true;
  ipcMain.on(
    E2E_LINK_CONTEXT_MENU_CLICK_CHANNEL,
    (_event: unknown, id: unknown): void => {
      if (!isLinkContextMenuAction(id) || e2eLastMenu === null) return;
      runLinkContextMenuAction(id, e2eLastMenu.url, e2eLastMenu.deps);
    },
  );
}

function presentLinkContextMenu(
  window: BrowserWindow,
  menu: LinkContextMenu,
  deps: LinkContextMenuDeps,
): void {
  if (isE2eBuild()) {
    e2eLastMenu = { url: menu.url, deps };
    globalThis.__CANOPY_E2E_LINK_CONTEXT_MENU__ = {
      count: (globalThis.__CANOPY_E2E_LINK_CONTEXT_MENU__?.count ?? 0) + 1,
      windowId: window.id,
      url: menu.url,
      items: menu.items,
    };
    return;
  }
  const template = menu.items.map((item): MenuItemConstructorOptions => ({
    label: item.label,
    click: (): void => {
      runLinkContextMenuAction(item.id, menu.url, deps);
    },
  }));
  Menu.buildFromTemplate(template).popup({ window });
}

type LinkContextMenuTarget =
  | BrowserWindow
  | {
      readonly contents: WebContents;
      readonly hostWindow: () => BrowserWindow | null;
    };

export function attachLinkContextMenu(
  target: LinkContextMenuTarget,
  deps: LinkContextMenuDeps,
): void {
  const contents = 'contents' in target ? target.contents : target.webContents;
  const hostWindow =
    'contents' in target ? target.hostWindow : (): BrowserWindow => target;
  if (isE2eBuild()) registerE2eClickListener();
  contents.on('context-menu', (_event, params): void => {
    if (params.isEditable || !params.linkURL) return;
    const menu = buildLinkContextMenuItems(params, {
      canOpenInBrowser: deps.canOpenInBrowser(),
    });
    if (menu === null) return;
    const window = hostWindow();
    if (!window) return;
    presentLinkContextMenu(window, menu, deps);
  });
}

export function attachLinkContextMenuToContents(
  contents: WebContents,
  hostWindow: () => BrowserWindow | null,
  deps: LinkContextMenuDeps,
): void {
  attachLinkContextMenu({ contents, hostWindow }, deps);
}
