import { BrowserWindow, type HandlerDetails, type WebContents } from 'electron';
import {
  isPanelAuxWindowFrameName,
  makePanelAuxWindowFrameName,
  type SerializablePanelLayoutFile,
} from '@canopy/protocol';
import { BRAND } from '@canopy/brand/current';
import { hostPlatformOperatingSystem } from '@canopy/core-platform';
import { validateWindowBounds } from '../lib/window-state';
import { getWindowTitleBarOptions } from '../lib/window-title-bar';
import {
  isOpenExternallyClick,
  openExternalGuarded,
} from '../lib/open-external';
import { shouldShowUiAutomationWindow } from '../lib/ui-automation-window';
import { registerUiZoomMinimumSize, scaledMinimumSize } from '../lib/ui-zoom';

const AUX_WINDOW_MIN_WIDTH = 400;
const AUX_WINDOW_MIN_HEIGHT = 300;
const AUX_WINDOW_MIN_SIZE = {
  width: AUX_WINDOW_MIN_WIDTH,
  height: AUX_WINDOW_MIN_HEIGHT,
};

const SAFE_EXTERNAL_SCHEMES = new Set(['http:', 'https:', 'mailto:']);

export function canonicalizePanelAuxWindowBounds(
  layout: SerializablePanelLayoutFile,
  sender: WebContents,
): SerializablePanelLayoutFile {
  if (hostPlatformOperatingSystem() !== 'linux' || !layout.poppedOut?.length)
    return layout;
  try {
    if (sender.isDestroyed()) return layout;
    const owner = sender.mainFrame;
    if (owner.detached) return layout;
    const windows = BrowserWindow.getAllWindows();
    return {
      ...layout,
      poppedOut: layout.poppedOut.map((entry) => {
        for (const win of windows) {
          try {
            if (win.isDestroyed() || win.webContents.isDestroyed()) continue;
            const contents = win.webContents;
            const frame = contents.mainFrame;
            const opener = contents.opener;
            if (
              frame.detached ||
              !opener ||
              opener.detached ||
              opener.frameTreeNodeId !== owner.frameTreeNodeId ||
              frame.name !== makePanelAuxWindowFrameName(entry.windowId) ||
              !isAllowedPanelAuxNavigation(contents.getURL())
            ) {
              continue;
            }
            const bounds = win.getNormalBounds();
            if (
              [bounds.x, bounds.y, bounds.width, bounds.height].every(
                Number.isFinite,
              ) &&
              bounds.width > 0 &&
              bounds.height > 0
            ) {
              return { ...entry, bounds };
            }
          } catch {
            continue;
          }
        }
        return entry;
      }),
    };
  } catch {
    return layout;
  }
}

export interface PanelAuxWindowHardeningOptions {
  routeAppLink: (url: string) => Promise<unknown>;
}

function routeExternalIfSafe(
  url: string,
  options: PanelAuxWindowHardeningOptions,
  openExternally = false,
): void {
  try {
    const parsed = new URL(url);
    if (
      !openExternally &&
      (parsed.protocol === 'http:' || parsed.protocol === 'https:')
    ) {
      void options.routeAppLink(url).catch(() => undefined);
    } else if (SAFE_EXTERNAL_SCHEMES.has(parsed.protocol)) {
      void openExternalGuarded(url);
    }
  } catch {}
}

export function isAllowedPanelAuxNavigation(url: string): boolean {
  return url === 'about:blank';
}

export function decidePanelAuxWindowOpen(
  details: Pick<HandlerDetails, 'url' | 'frameName'>,
  sourceWebContentsId?: number,
  mainWindowWebContentsId?: number,
  options: {
    zoomFactor?: number;
  } = {},
): Electron.WindowOpenHandlerResponse | null {
  if (
    sourceWebContentsId !== undefined &&
    mainWindowWebContentsId !== undefined &&
    sourceWebContentsId !== mainWindowWebContentsId
  ) {
    return null;
  }
  if (details.url !== 'about:blank') {
    return null;
  }
  if (!isPanelAuxWindowFrameName(details.frameName)) {
    return null;
  }

  const minimum = scaledMinimumSize(
    AUX_WINDOW_MIN_SIZE,
    options.zoomFactor ?? 1,
  );
  return {
    action: 'allow',
    overrideBrowserWindowOptions: {
      minWidth: minimum.width,
      minHeight: minimum.height,
      show: shouldShowUiAutomationWindow(),
      title: BRAND.displayName,
      ...getWindowTitleBarOptions({
        titleBarStyle: 'hidden',
        trafficLightPosition: { x: 15, y: 12 },
      }),
      autoHideMenuBar: true,
      webPreferences: {
        contextIsolation: true,
        sandbox: false,
        nodeIntegration: false,
        ...(options.zoomFactor !== undefined
          ? { zoomFactor: options.zoomFactor }
          : {}),
      },
    },
  };
}

export function hardenPanelAuxWindow(
  win: BrowserWindow,
  options: PanelAuxWindowHardeningOptions,
): void {
  const validated = validateWindowBounds(win.getBounds(), {
    minWidth: AUX_WINDOW_MIN_WIDTH,
    minHeight: AUX_WINDOW_MIN_HEIGHT,
  });
  if (validated) {
    win.setBounds(validated);
  }
  registerUiZoomMinimumSize(win, AUX_WINDOW_MIN_SIZE);

  win.webContents.setWindowOpenHandler((details) => {
    routeExternalIfSafe(details.url, options, isOpenExternallyClick(details));
    return { action: 'deny' };
  });

  win.webContents.on('will-navigate', (event, url): void => {
    if (isAllowedPanelAuxNavigation(url)) {
      return;
    }
    event.preventDefault();
    routeExternalIfSafe(url, options);
  });

  win.webContents.on('will-frame-navigate', (details): void => {
    if (isAllowedPanelAuxNavigation(details.url)) {
      return;
    }
    details.preventDefault();
  });
}
