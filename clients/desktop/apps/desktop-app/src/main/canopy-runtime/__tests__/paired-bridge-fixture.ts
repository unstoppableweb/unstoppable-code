import * as electron from 'electron';
import type { BrowserWindow, WebContents } from 'electron';
import type { DeviceKind } from '@canopy/protocol/device-relay';
import { REMOTE_BRIDGE_CHANNELS } from '@canopy/desktop-shared/remote-control/bridge-channels';
import * as bridgeWindow from '../../remote-control/host/bridge-window';

let bridgeReady: ((event: unknown) => void) | undefined;

export async function openTestBridge(options: {
  readonly id: number;
  readonly deviceId: string;
  readonly kind: DeviceKind;
  readonly fullControl: boolean;
  readonly isAuthorized: () => boolean;
  readonly announcesPersistentEffort?: boolean;
}): Promise<{
  readonly bridge: bridgeWindow.HostBridge;
  readonly contents: WebContents;
  readonly restore: () => void;
}> {
  const listens = jest.spyOn(electron.ipcMain, 'on').mockImplementation(((
    channel: string,
    listener: (event: unknown) => void,
  ) => {
    if (channel === REMOTE_BRIDGE_CHANNELS.ready) bridgeReady = listener;
  }) as unknown as typeof electron.ipcMain.on);
  const contents = {
    id: options.id,
    mainFrame: {},
    isDestroyed: (): boolean => false,
    on: jest.fn(),
    once: jest.fn(),
    send: (): never => {
      throw new Error('A bridge window is never sent to.');
    },
  } as unknown as WebContents;
  const windows = electron.BrowserWindow;
  const opens = jest.spyOn(electron, 'BrowserWindow').mockImplementation(
    () =>
      ({
        webContents: contents,
        on: jest.fn(),
        isDestroyed: () => false,
        destroy: jest.fn(),
        loadURL: () => {
          bridgeReady?.({ sender: contents });
          return Promise.resolve();
        },
      }) as unknown as BrowserWindow,
  );
  Object.assign(opens, {
    getAllWindows: (): BrowserWindow[] => windows.getAllWindows(),
  });
  const bridge = await bridgeWindow.createBridgeWindow({
    controllerDeviceId: options.deviceId,
    controllerKind: options.kind,
    exactWorktreeBaseBranch: true,
    preloadPath: 'remote-bridge.js',
    isAuthorized: options.isAuthorized,
    oneWindow: options.kind === 'desktop' && !options.fullControl,
    readsSendRefusal: true,
    holdOwner: 'session-1',
    fullControl: options.fullControl,
    supportsCodexPersistentEffort: options.announcesPersistentEffort ?? true,
  });
  return {
    bridge,
    contents,
    restore: () => {
      listens.mockRestore();
      opens.mockRestore();
    },
  };
}
