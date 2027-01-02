import {
  Menu,
  type BrowserWindow,
  type Input,
  type MenuItemConstructorOptions,
  type WebContents,
} from 'electron';
import { is } from '@electron-toolkit/utils';
import type { UiScaleAdjustment } from '@canopy/desktop-shared/lib/ui-scale';
import { applyUiScaleCommand } from './lib/ui-scale-commands';

export interface ApplicationMenuTemplateOptions {
  isMac: boolean;
  isDev: boolean;
}

function uiScaleMenuItems(): MenuItemConstructorOptions[] {
  const step = (adjustment: UiScaleAdjustment): (() => void) => {
    return (): void => {
      void applyUiScaleCommand(adjustment).catch((error: unknown) => {
        // eslint-disable-next-line no-console
        console.error('Failed to change the interface scale:', error);
      });
    };
  };
  return [
    { type: 'separator' },
    {
      label: 'Zoom In',
      accelerator: 'CommandOrControl+Plus',
      click: step('in'),
    },
    {
      label: 'Zoom In',
      accelerator: 'CommandOrControl+=',
      visible: false,
      acceleratorWorksWhenHidden: true,
      click: step('in'),
    },
    {
      label: 'Zoom Out',
      accelerator: 'CommandOrControl+-',
      click: step('out'),
    },
    {
      label: 'Actual Size',
      accelerator: 'CommandOrControl+0',
      click: step('actual-size'),
    },
  ];
}

export function handleCloseWindowClick(
  focusedWindow: { close: () => void } | undefined,
): void {
  focusedWindow?.close();
}

export function buildApplicationMenuTemplate(
  options: ApplicationMenuTemplateOptions,
): MenuItemConstructorOptions[] {
  const { isMac, isDev } = options;

  const viewSubmenu: MenuItemConstructorOptions[] = [];
  if (isDev) {
    viewSubmenu.push(
      { role: 'reload', accelerator: 'CmdOrCtrl+Shift+R' },
      { type: 'separator' },
    );
  }
  viewSubmenu.push(
    { role: 'toggleDevTools' },
    { type: 'separator' },
    {
      role: 'togglefullscreen',
    },
    ...uiScaleMenuItems(),
  );

  const closeWindowItem: MenuItemConstructorOptions = {
    label: 'Close Window',
    click: (_item, focusedWindow): void => {
      handleCloseWindowClick(focusedWindow);
    },
  };

  const template: MenuItemConstructorOptions[] = [];
  if (isMac) {
    template.push({ role: 'appMenu' });
  }
  template.push(
    isMac
      ? { label: 'File', submenu: [closeWindowItem] }
      : { role: 'fileMenu' },
    { role: 'editMenu' },
    { label: 'View', submenu: viewSubmenu },
    isMac
      ? { role: 'windowMenu' }
      : {
          label: 'Window',
          submenu: [{ role: 'minimize' }, closeWindowItem],
        },
  );
  if (isMac) {
    template.push({ role: 'help' });
  }
  return template;
}

export function installApplicationMenu(): void {
  const template = buildApplicationMenuTemplate({
    isMac: process.platform === 'darwin',
    isDev: is.dev,
  });
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

export type BeforeInputGuardInput = Pick<
  Input,
  'type' | 'code' | 'alt' | 'control' | 'meta' | 'shift'
>;

export function shouldBlockBeforeInput(
  input: BeforeInputGuardInput,
  options: { isDev: boolean },
): boolean {
  if (input.type !== 'keyDown') {
    return false;
  }
  if (
    !options.isDev &&
    input.code === 'KeyI' &&
    ((input.alt && input.meta) || (input.control && input.shift))
  ) {
    return true;
  }
  return false;
}

export function attachWindowInputGuards(window: BrowserWindow): void {
  attachInputGuardsToContents(window.webContents);
}

export function attachInputGuardsToContents(webContents: WebContents): void {
  webContents.on('before-input-event', (event, input): void => {
    if (shouldBlockBeforeInput(input, { isDev: is.dev })) {
      event.preventDefault();
      return;
    }
    if (is.dev && input.type === 'keyDown' && input.code === 'F12') {
      if (webContents.isDevToolsOpened()) {
        webContents.closeDevTools();
      } else {
        webContents.openDevTools({ mode: 'undocked' });
      }
    }
  });
}
