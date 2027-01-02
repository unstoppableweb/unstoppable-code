import { randomUUID } from 'node:crypto';
import {
  BrowserWindow,
  dialog,
  shell,
  type BrowserWindowConstructorOptions,
  type WebContents,
} from 'electron';
import {
  IPC_CHANNELS,
  type RemotePathPickerRequest,
  type RemotePathPickerResponse,
} from '@canopy/desktop-shared/types';
import { hostPlatformOperatingSystem } from '@canopy/core-platform';
import { isVoiceDictationPlatform } from '@canopy/desktop-shared/platform-capabilities';
import { encodeRemoteWindowArgument } from '@canopy/desktop-shared/remote-control/window-context';
import type { DevicePlatform } from '@canopy/protocol/device-relay';
import type { RemoteSurface } from '@canopy/desktop-shared/remote-control/surfaces';
import type { RemotePreviewSender } from '../../browser/remote-preview-port';
import type {
  AppAdvisorWindowParams,
  AppAdvisorWindowStateParams,
  DialogOpenParams,
  DialogOpenResult,
} from '../remote-protocol';
import { RpcPublicError } from '../transport/rpc-peer';
import {
  cancelDeferredPresentation,
  hasDeferredPresentation,
  revealWindow,
} from '../../lib/main-window-focus';
import { uploadLocalFiles } from './upload-local-files';
import {
  sendToWebContents,
  sendWrappedToWebContents,
} from '../../lib/web-contents-send';
import { primaryWindowFocus } from '../../lib/window-focus-recency';
import { getUiAutomationWindowWebPreferences } from '../../lib/ui-automation-window';

export interface RemoteWindowHost {
  deviceId: string;
  name: string;
  platform: DevicePlatform;
}

export interface RemoteControlWindows {
  open(host: RemoteWindowHost): void;
  close(deviceId: string): void;
  focusLocal(): void;
  deliverPush(
    deviceId: string,
    channel: string,
    args: unknown[],
    surface?: RemoteSurface,
  ): void;
  reload(deviceId: string): void;
  endSession?(deviceId: string): void;
  appAdvisorWindow(
    deviceId: string,
    params: AppAdvisorWindowParams,
  ): Promise<AppAdvisorWindowStateParams>;
  showDialog(
    deviceId: string,
    params: DialogOpenParams,
    upload: (fileName: string, bytes: Uint8Array) => Promise<string>,
  ): Promise<DialogOpenResult>;
}

export interface RemoteWindowsOptions {
  preloadPath: string;
  title: (host: RemoteWindowHost, surface: RemoteSurface) => string;
  baseWindowOptions: () => BrowserWindowConstructorOptions;
  loadRenderer: (
    window: BrowserWindow,
    surface: RemoteSurface,
  ) => Promise<void>;
  getMainWindow: () => BrowserWindow | null;
  showLocalWindow: () => void;
  isAllowedNavigation: (url: string) => boolean;
  onClosed: (deviceId: string) => void;
  onAppAdvisorStateChanged: (
    deviceId: string,
    state: AppAdvisorWindowStateParams,
  ) => void;
  keepHidden: () => boolean;
  isQuitting: () => boolean;
  onWindowCreated: (window: BrowserWindow) => void;
  openLink: (deviceId: string, url: string) => void;
}

interface AppAdvisorWindowRecord {
  window: BrowserWindow;
  ready: boolean;
  held: Array<{ channel: string; args: unknown[] }>;
}

const MAX_HELD_PUSHES = 2_000;

interface PendingPicker {
  deviceId: string;
  resolve: (path: string | null) => void;
}

const SAFE_EXTERNAL_PROTOCOLS = new Set(['http:', 'https:', 'mailto:']);

export function remoteWindowPartition(deviceId: string): string {
  return `persist:canopy-remote-${deviceId}`;
}

function restrictRemoteWindowPermissions(window: BrowserWindow): void {
  window.webContents.session.setPermissionRequestHandler(
    (_webContents, permission, callback, details) => {
      const mediaTypes =
        'mediaTypes' in details ? (details.mediaTypes ?? []) : [];
      const platform = hostPlatformOperatingSystem();
      callback(
        isVoiceDictationPlatform(platform) &&
          permission === 'media' &&
          mediaTypes.length > 0 &&
          mediaTypes.every((type) => type === 'audio') &&
          (platform !== 'linux' || details.isMainFrame),
      );
    },
  );
}

export function openExternalIfSafe(url: string): void {
  try {
    if (SAFE_EXTERNAL_PROTOCOLS.has(new URL(url).protocol)) {
      void shell.openExternal(url).catch(() => undefined);
    }
  } catch {}
}

export class RemoteMachineWindows implements RemoteControlWindows {
  private readonly windows = new Map<string, BrowserWindow>();
  private readonly hosts = new Map<string, RemoteWindowHost>();
  private readonly appAdvisorWindows = new Map<
    string,
    AppAdvisorWindowRecord
  >();
  private readonly pickers = new Map<string, PendingPicker>();

  constructor(private readonly options: RemoteWindowsOptions) {}

  surfaceForSender(
    sender: WebContents,
  ): { deviceId: string; surface: RemoteSurface } | null {
    for (const [deviceId, window] of Array.from(this.windows)) {
      if (!window.isDestroyed() && window.webContents === sender) {
        return { deviceId, surface: 'main' };
      }
    }
    for (const [deviceId, record] of Array.from(this.appAdvisorWindows)) {
      if (
        !record.window.isDestroyed() &&
        record.window.webContents === sender
      ) {
        return { deviceId, surface: 'app-advisor' };
      }
    }
    return null;
  }

  deviceIdForSender(sender: WebContents): string | null {
    return this.surfaceForSender(sender)?.deviceId ?? null;
  }

  previewSender(sender: WebContents): RemotePreviewSender | null {
    const surface = this.surfaceForSender(sender);
    return surface === null
      ? null
      : {
          deviceId: surface.deviceId,
          hostsPreview: surface.surface === 'main',
        };
  }

  windowFor(deviceId: string): BrowserWindow | null {
    const window = this.windows.get(deviceId);
    return window && !window.isDestroyed() ? window : null;
  }

  liveWindows(): BrowserWindow[] {
    return Array.from(this.windows.values()).filter(
      (window) => !window.isDestroyed(),
    );
  }

  open(host: RemoteWindowHost): void {
    const existing = this.windows.get(host.deviceId);
    if (existing && !existing.isDestroyed()) {
      if (!this.options.keepHidden()) revealWindow(existing);
      return;
    }
    this.hosts.set(host.deviceId, host);
    const window = this.createWindow(host, 'main');
    this.windows.set(host.deviceId, window);
    primaryWindowFocus.track(window);
    window.once('ready-to-show', () => {
      if (!this.options.keepHidden()) revealWindow(window);
    });
    window.on('closed', () => {
      cancelDeferredPresentation(window);
      if (this.windows.get(host.deviceId) === window) {
        this.windows.delete(host.deviceId);
      }
      for (const [requestId, picker] of Array.from(this.pickers)) {
        if (picker.deviceId !== host.deviceId) continue;
        this.pickers.delete(requestId);
        picker.resolve(null);
      }
      const appAdvisor = this.appAdvisorWindows.get(host.deviceId);
      this.appAdvisorWindows.delete(host.deviceId);
      if (appAdvisor && !appAdvisor.window.isDestroyed()) {
        appAdvisor.window.destroy();
      }
      this.options.onClosed(host.deviceId);
    });
    void this.options.loadRenderer(window, 'main').catch(() => undefined);
  }

  appAdvisorWindow(
    deviceId: string,
    params: AppAdvisorWindowParams,
  ): Promise<AppAdvisorWindowStateParams> {
    const host = this.hosts.get(deviceId);
    const main = this.windows.get(deviceId);
    if (!host || !main || main.isDestroyed()) {
      return Promise.reject(
        new RpcPublicError('This computer is not showing that computer.'),
      );
    }
    if (params.action === 'focus_main') {
      if (!this.options.keepHidden()) {
        revealWindow(main, { stillWanted: this.sameSession(deviceId) });
      }
      return Promise.resolve(this.appAdvisorState(deviceId));
    }
    const existing = this.appAdvisorWindows.get(deviceId);
    if (params.action === 'close') {
      if (existing && !existing.window.isDestroyed()) {
        cancelDeferredPresentation(existing.window);
        existing.window.hide();
      }
      return Promise.resolve(this.appAdvisorState(deviceId));
    }
    const record =
      existing && !existing.window.isDestroyed()
        ? existing
        : this.createAppAdvisorWindow(host);
    if (params.action === 'open' && !this.options.keepHidden()) {
      revealWindow(record.window, {
        focus: params.background !== true && params.focus !== false,
        stillWanted: this.sameSession(deviceId),
      });
    }
    return Promise.resolve(this.appAdvisorState(deviceId));
  }

  markAppAdvisorReady(deviceId: string): void {
    const record = this.appAdvisorWindows.get(deviceId);
    if (!record || record.window.isDestroyed()) return;
    record.ready = true;
    this.options.onAppAdvisorStateChanged(
      deviceId,
      this.appAdvisorState(deviceId),
    );
    const held = record.held.splice(0);
    for (const push of held) {
      this.sendPush(record.window, push.channel, push.args);
    }
  }

  private appAdvisorState(deviceId: string): AppAdvisorWindowStateParams {
    const window = this.appAdvisorWindows.get(deviceId)?.window;
    if (!window || window.isDestroyed()) return { open: false, focused: false };
    return {
      open:
        window.isVisible() ||
        (!window.isMinimized() && hasDeferredPresentation(window)),
      focused: window.isFocused(),
    };
  }

  private createAppAdvisorWindow(
    host: RemoteWindowHost,
  ): AppAdvisorWindowRecord {
    const window = this.createWindow(host, 'app-advisor');
    const record: AppAdvisorWindowRecord = { window, ready: false, held: [] };
    this.appAdvisorWindows.set(host.deviceId, record);
    const report = (): void => {
      if (this.appAdvisorWindows.get(host.deviceId) !== record) return;
      this.options.onAppAdvisorStateChanged(
        host.deviceId,
        this.appAdvisorState(host.deviceId),
      );
    };
    window.on('show', report);
    window.on('hide', report);
    window.on('focus', report);
    window.on('blur', report);
    window.on('close', (event) => {
      cancelDeferredPresentation(window);
      if (this.options.isQuitting()) return;
      const main = this.windows.get(host.deviceId);
      if (!main || main.isDestroyed()) return;
      event.preventDefault();
      window.hide();
    });
    window.on('closed', () => {
      cancelDeferredPresentation(window);
      if (this.appAdvisorWindows.get(host.deviceId) === record) {
        this.appAdvisorWindows.delete(host.deviceId);
        this.options.onAppAdvisorStateChanged(host.deviceId, {
          open: false,
          focused: false,
        });
      }
    });
    window.webContents.on('did-navigate', () => {
      record.ready = false;
    });
    void this.options
      .loadRenderer(window, 'app-advisor')
      .catch(() => undefined);
    return record;
  }

  private createWindow(
    host: RemoteWindowHost,
    surface: RemoteSurface,
  ): BrowserWindow {
    const base = this.options.baseWindowOptions();
    const mainBounds = this.options.getMainWindow()?.getBounds();
    const pairedMain =
      surface === 'app-advisor' ? this.windows.get(host.deviceId) : undefined;
    const window = new BrowserWindow({
      ...base,
      ...(pairedMain && !pairedMain.isDestroyed()
        ? { backgroundColor: pairedMain.getBackgroundColor() }
        : {}),
      ...(mainBounds
        ? {
            x: mainBounds.x + 24,
            y: mainBounds.y + 24,
            width: mainBounds.width,
            height: mainBounds.height,
          }
        : {}),
      show: false,
      title: this.options.title(host, surface),
      webPreferences: {
        ...base.webPreferences,
        ...getUiAutomationWindowWebPreferences(),
        preload: this.options.preloadPath,
        sandbox: false,
        contextIsolation: true,
        partition: remoteWindowPartition(host.deviceId),
        additionalArguments: [
          encodeRemoteWindowArgument({
            deviceId: host.deviceId,
            name: host.name,
            platform: host.platform,
            surface,
          }),
        ],
      },
    });
    restrictRemoteWindowPermissions(window);
    const openLink = (url: string): void =>
      this.options.openLink(host.deviceId, url);
    window.webContents.setWindowOpenHandler((details) => {
      openLink(details.url);
      return { action: 'deny' };
    });
    window.webContents.on('will-navigate', (event, url) => {
      if (this.options.isAllowedNavigation(url)) return;
      event.preventDefault();
      openLink(url);
    });
    window.on('page-title-updated', (event) => event.preventDefault());
    this.options.onWindowCreated(window);
    return window;
  }

  close(deviceId: string): void {
    const window = this.windows.get(deviceId);
    if (window && !window.isDestroyed()) window.close();
  }

  focusLocal(): void {
    this.options.showLocalWindow();
  }

  deliverPush(
    deviceId: string,
    channel: string,
    args: unknown[],
    surface?: RemoteSurface,
  ): void {
    if (surface !== 'app-advisor') {
      const window = this.windows.get(deviceId);
      if (window) this.sendPush(window, channel, args);
    }
    if (surface === 'main') return;
    const record = this.appAdvisorWindows.get(deviceId);
    if (!record || record.window.isDestroyed()) return;
    if (record.ready) {
      this.sendPush(record.window, channel, args);
      return;
    }
    record.held.push({ channel, args });
    if (record.held.length > MAX_HELD_PUSHES) record.held.shift();
  }

  private sendPush(
    window: BrowserWindow,
    channel: string,
    args: unknown[],
  ): void {
    if (window.isDestroyed() || window.webContents.isDestroyed()) return;
    sendWrappedToWebContents(
      window.webContents,
      IPC_CHANNELS.remoteControlPush,
      channel,
      args,
    );
  }

  private readonly sessionEpochs = new Map<string, number>();

  private readonly pickerChecks = new WeakMap<BrowserWindow, () => boolean>();

  private pickerCheck(deviceId: string, window: BrowserWindow): () => boolean {
    const cached = this.pickerChecks.get(window);
    if (cached) return cached;
    const check = (): boolean =>
      this.windows.get(deviceId) === window &&
      Array.from(this.pickers.values()).some(
        (picker) => picker.deviceId === deviceId,
      );
    this.pickerChecks.set(window, check);
    return check;
  }

  private readonly sessionChecks = new Map<
    string,
    { epoch: number; check: () => boolean }
  >();

  private sameSession(deviceId: string): () => boolean {
    const epoch = this.sessionEpochs.get(deviceId) ?? 0;
    const cached = this.sessionChecks.get(deviceId);
    if (cached?.epoch === epoch) return cached.check;
    const check = (): boolean =>
      (this.sessionEpochs.get(deviceId) ?? 0) === epoch;
    this.sessionChecks.set(deviceId, { epoch, check });
    return check;
  }

  endSession(deviceId: string): void {
    this.sessionEpochs.set(
      deviceId,
      (this.sessionEpochs.get(deviceId) ?? 0) + 1,
    );
    this.cancelPickers(deviceId);
  }

  private cancelPickers(deviceId: string): void {
    for (const [requestId, picker] of Array.from(this.pickers)) {
      if (picker.deviceId !== deviceId) continue;
      this.pickers.delete(requestId);
      picker.resolve(null);
    }
  }

  reload(deviceId: string): void {
    this.cancelPickers(deviceId);
    const window = this.windows.get(deviceId);
    if (window && !window.isDestroyed()) window.webContents.reload();
    const appAdvisor = this.appAdvisorWindows.get(deviceId)?.window;
    if (appAdvisor && !appAdvisor.isDestroyed()) {
      appAdvisor.webContents.reload();
    }
  }

  resolvePicker(sender: WebContents, response: RemotePathPickerResponse): void {
    const deviceId = this.deviceIdForSender(sender);
    const picker = this.pickers.get(response.requestId);
    if (!picker || picker.deviceId !== deviceId) return;
    this.pickers.delete(response.requestId);
    picker.resolve(response.path);
  }

  async showDialog(
    deviceId: string,
    params: DialogOpenParams,
    upload: (fileName: string, bytes: Uint8Array) => Promise<string>,
  ): Promise<DialogOpenResult> {
    const window = this.windows.get(deviceId);
    if (!window || window.isDestroyed()) {
      return { canceled: true, filePaths: [] };
    }
    if (params.properties.includes('multiSelections')) {
      const result = await dialog.showOpenDialog(window, {
        title: params.title,
        properties: ['openFile', 'multiSelections'],
      });
      if (result.canceled || result.filePaths.length === 0) {
        return { canceled: true, filePaths: [] };
      }
      return {
        canceled: false,
        filePaths: await uploadLocalFiles(result.filePaths, upload),
      };
    }
    const request: RemotePathPickerRequest = {
      requestId: randomUUID(),
      mode: params.properties.includes('openDirectory') ? 'directory' : 'file',
      title: params.title ?? 'Choose a location',
    };
    const path = await new Promise<string | null>((resolve) => {
      this.pickers.set(request.requestId, { deviceId, resolve });
      sendToWebContents(
        window.webContents,
        IPC_CHANNELS.remoteControlPathPickerRequest,
        request,
      );
      if (this.options.keepHidden()) return;
      revealWindow(window, { stillWanted: this.pickerCheck(deviceId, window) });
    });
    return path === null
      ? { canceled: true, filePaths: [] }
      : { canceled: false, filePaths: [path] };
  }
}
