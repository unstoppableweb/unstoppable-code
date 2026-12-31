import { BrowserWindow, ipcMain, type IpcMainEvent } from 'electron';
import { RpcPublicError } from '../transport/rpc-peer';
import { isAppErrorCode } from '@canopy/protocol/app-errors';
import { CoworkFolderMissingSchema } from '@canopy/protocol/canopy-core';
import { readRemoteOperationFailure } from '@canopy/protocol/remote-control';
import {
  REMOTE_BRIDGE_CHANNELS,
  type RemoteBridgeInvokeMessage,
  type RemoteBridgePostMessage,
} from '@canopy/desktop-shared/remote-control/bridge-channels';
import type { ChatInterestDeclaration } from '@canopy/desktop-shared/types';
import type { DeviceKind } from '@canopy/protocol/device-relay';
import { recordedChatInterest } from '../../ipc/chat-interest-registry';
import {
  interceptWebContentsSends,
  sendToWebContents,
} from '../../lib/web-contents-send';

export interface HostBridge {
  getChatInterest(): ChatInterestDeclaration | undefined;
  readonly window: BrowserWindow | null;
  invoke(channel: string, args: unknown[]): Promise<unknown>;
  post(channel: string, args: unknown[]): void;
  onPush(
    listener: (channel: string, args: ReadonlyArray<unknown>) => void,
  ): () => void;
  onClosed(listener: () => void): () => void;
  destroy(): void;
}

interface BridgeRecord {
  readonly lifetime: AbortController;
  supportsCodexPersistentEffort: boolean;
  controllerDeviceId: string;
  controllerKind: DeviceKind;
  holdOwner: string;
  exactWorktreeBaseBranch: boolean;
  isAuthorized: () => boolean;
  isOwnerDevice: () => boolean;
  oneWindow: boolean;
  readsSendRefusal: boolean;
  fullControl: boolean;
  onReady: () => void;
  onResult: (message: unknown) => void;
}

const bridgesByWebContentsId = new Map<number, BridgeRecord>();
const guardSenders = new WeakMap<
  () => boolean,
  { controllerDeviceId: string; bridgeId: number }
>();

export function remoteBridgeOfGuard(
  guard: () => boolean,
): { controllerDeviceId: string; bridgeId: number } | undefined {
  return guardSenders.get(guard);
}

const goneBridgeWebContentsIds = new Set<number>();
let listenersInstalled = false;

export function listGoneRemoteBridgeIds(): number[] {
  return Array.from(goneBridgeWebContentsIds);
}

function installIpcListeners(): void {
  if (listenersInstalled) return;
  listenersInstalled = true;
  ipcMain.on(REMOTE_BRIDGE_CHANNELS.ready, (event: IpcMainEvent) => {
    bridgesByWebContentsId.get(event.sender.id)?.onReady();
  });
  ipcMain.on(
    REMOTE_BRIDGE_CHANNELS.result,
    (event: IpcMainEvent, message: unknown) => {
      bridgesByWebContentsId.get(event.sender.id)?.onResult(message);
    },
  );
}

const bridgeWindows = new Set<BrowserWindow>();

export function remoteBridgeWindows(): BrowserWindow[] {
  return Array.from(bridgeWindows);
}

export function isRemoteBridgeSender(sender: { id: number }): boolean {
  return bridgesByWebContentsId.has(sender.id);
}

export function remoteBridgeControllerKind(sender: {
  id: number;
}): DeviceKind | null {
  return bridgesByWebContentsId.get(sender.id)?.controllerKind ?? null;
}

export function resolveRemoteBridgeSender(sender: {
  id: number;
}): string | null {
  return bridgesByWebContentsId.get(sender.id)?.controllerDeviceId ?? null;
}

export interface RemoteBridgeOwnerDevice {
  readonly kind: DeviceKind;
  readonly deviceId: string;
  readonly holds: () => boolean;
}

export function remoteBridgeOwnerDevice(sender: {
  id: number;
}): RemoteBridgeOwnerDevice | null {
  const record = bridgesByWebContentsId.get(sender.id);
  const authorized = remoteBridgeCommitGuard(sender);
  if (!record || !authorized) return null;
  const holds = (): boolean => authorized() && record.isOwnerDevice();
  return holds()
    ? {
        kind: record.controllerKind,
        deviceId: record.controllerDeviceId,
        holds,
      }
    : null;
}

export function remoteBridgeCommitGuard(sender: {
  id: number;
}): ((() => boolean) & { readonly signal?: AbortSignal }) | undefined {
  const id = sender.id;
  const record = bridgesByWebContentsId.get(id);
  if (!record) return undefined;
  const guard = Object.assign(
    (): boolean =>
      bridgesByWebContentsId.get(id) === record && record.isAuthorized(),
    { signal: record.lifetime.signal },
  );
  guardSenders.set(guard, {
    controllerDeviceId: record.controllerDeviceId,
    bridgeId: id,
  });
  return guard;
}

export function remoteBridgeHasLegacyEffort(sender: { id: number }): boolean {
  const bridge = bridgesByWebContentsId.get(sender.id);
  return bridge !== undefined && !bridge.supportsCodexPersistentEffort;
}

export function remoteBridgeHoldOwner(sender: {
  id: number;
}): string | undefined {
  return bridgesByWebContentsId.get(sender.id)?.holdOwner;
}

export function remoteBridgeIsOneWindow(sender: { id: number }): boolean {
  return bridgesByWebContentsId.get(sender.id)?.oneWindow === true;
}

export function remoteBridgeIsFullControl(sender: { id: number }): boolean {
  return bridgesByWebContentsId.get(sender.id)?.fullControl === true;
}

export function remoteBridgeReadsSendRefusal(sender: { id: number }): boolean {
  return bridgesByWebContentsId.get(sender.id)?.readsSendRefusal === true;
}

export function usesExactWorktreeBaseCatalogue(sender: {
  id: number;
}): boolean {
  return bridgesByWebContentsId.get(sender.id)?.exactWorktreeBaseBranch ?? true;
}

const BRIDGE_PAGE = `data:text/html;charset=utf-8,${encodeURIComponent(
  '<!doctype html><meta charset="utf-8"><title>Remote control bridge</title>',
)}`;
const READY_TIMEOUT_MS = 15_000;
const BRIDGE_CHANNEL_PREFIX = 'remote-bridge:';

interface PendingInvoke {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

export async function createBridgeWindow(options: {
  controllerDeviceId: string;
  controllerKind: DeviceKind;
  exactWorktreeBaseBranch: boolean;
  preloadPath: string;
  isAuthorized: () => boolean;
  isOwnerDevice?: () => boolean;
  oneWindow: boolean;
  readsSendRefusal: boolean;
  holdOwner: string;
  fullControl?: boolean;
  supportsCodexPersistentEffort: boolean;
}): Promise<HostBridge> {
  installIpcListeners();
  const window = new BrowserWindow({
    show: false,
    width: 640,
    height: 480,
    skipTaskbar: true,
    focusable: false,
    webPreferences: {
      preload: options.preloadPath,
      sandbox: false,
      contextIsolation: true,
      spellcheck: false,
      backgroundThrottling: false,
    },
  });
  bridgeWindows.add(window);
  const webContents = window.webContents;
  const webContentsId = webContents.id;
  const pushListeners = new Set<
    (channel: string, args: ReadonlyArray<unknown>) => void
  >();
  const pending = new Map<number, PendingInvoke>();
  let nextId = 1;
  let destroyed = false;

  const stopIntercepting = interceptWebContentsSends(
    webContents,
    (channel, args): boolean => {
      if (channel.startsWith(BRIDGE_CHANNEL_PREFIX)) return false;
      for (const listener of Array.from(pushListeners)) {
        listener(channel, args);
      }
      return true;
    },
  );

  const failAll = (message: string): void => {
    for (const entry of Array.from(pending.values()))
      entry.reject(new RpcPublicError(message));
    pending.clear();
  };

  let markReady: () => void = () => undefined;
  const ready = new Promise<void>((resolve) => {
    markReady = resolve;
  });

  const record: BridgeRecord = {
    lifetime: new AbortController(),
    controllerDeviceId: options.controllerDeviceId,
    controllerKind: options.controllerKind,
    holdOwner: options.holdOwner,
    exactWorktreeBaseBranch: options.exactWorktreeBaseBranch,
    isAuthorized: options.isAuthorized,
    isOwnerDevice: options.isOwnerDevice ?? ((): boolean => false),
    oneWindow: options.oneWindow,
    readsSendRefusal: options.readsSendRefusal,
    fullControl: options.fullControl === true,
    supportsCodexPersistentEffort: options.supportsCodexPersistentEffort,
    onReady: () => markReady(),
    onResult: (message) => {
      if (!isRecord(message) || typeof message.id !== 'number') return;
      const entry = pending.get(message.id);
      if (!entry) return;
      pending.delete(message.id);
      if (message.ok === true) {
        entry.resolve(message.value);
      } else {
        const missing = CoworkFolderMissingSchema.safeParse(
          message.coworkFolderMissing,
        );
        const error = new RpcPublicError(
          typeof message.message === 'string'
            ? message.message
            : 'Remote call failed.',
          isAppErrorCode(message.appErrorCode)
            ? message.appErrorCode
            : undefined,
          typeof message.appErrorReferenceId === 'string'
            ? message.appErrorReferenceId
            : undefined,
        );
        const operationFailure = readRemoteOperationFailure(message);
        if (operationFailure) Object.assign(error, { operationFailure });
        entry.reject(
          missing.success ? Object.assign(error, missing.data) : error,
        );
      }
    },
  };
  goneBridgeWebContentsIds.delete(webContentsId);
  bridgesByWebContentsId.set(webContentsId, record);

  const closedListeners = new Set<() => void>();
  const destroy = (): void => {
    if (destroyed) return;
    destroyed = true;
    bridgesByWebContentsId.delete(webContentsId);
    record.lifetime.abort();
    goneBridgeWebContentsIds.add(webContentsId);
    bridgeWindows.delete(window);
    stopIntercepting();
    pushListeners.clear();
    failAll('The remote session ended.');
    if (!window.isDestroyed()) window.destroy();
    for (const listener of Array.from(closedListeners)) listener();
    closedListeners.clear();
  };

  window.on('closed', destroy);
  webContents.on('render-process-gone', destroy);

  try {
    await Promise.race([
      Promise.all([window.loadURL(BRIDGE_PAGE), ready]),
      new Promise<never>((_resolve, reject) => {
        setTimeout(
          () =>
            reject(new RpcPublicError('Remote control bridge did not start.')),
          READY_TIMEOUT_MS,
        ).unref?.();
      }),
    ]);
  } catch (error) {
    destroy();
    throw error;
  }

  return {
    getChatInterest: () =>
      destroyed ? undefined : recordedChatInterest(webContents),
    window,
    invoke(channel: string, args: unknown[]): Promise<unknown> {
      if (destroyed) {
        return Promise.reject(new RpcPublicError('The remote session ended.'));
      }
      const id = nextId;
      nextId += 1;
      const message: RemoteBridgeInvokeMessage = { id, channel, args };
      return new Promise<unknown>((resolve, reject) => {
        pending.set(id, { resolve, reject });
        try {
          sendToWebContents(
            webContents,
            REMOTE_BRIDGE_CHANNELS.invoke,
            message,
          );
        } catch (error) {
          pending.delete(id);
          reject(
            error instanceof Error ? error : new Error('Remote call failed.'),
          );
        }
      });
    },
    post(channel: string, args: unknown[]): void {
      if (destroyed) return;
      const message: RemoteBridgePostMessage = { channel, args };
      try {
        sendToWebContents(webContents, REMOTE_BRIDGE_CHANNELS.post, message);
      } catch {}
    },
    onPush(listener) {
      pushListeners.add(listener);
      return () => pushListeners.delete(listener);
    },
    onClosed(listener) {
      if (destroyed) {
        listener();
        return () => undefined;
      }
      closedListeners.add(listener);
      return () => closedListeners.delete(listener);
    },
    destroy,
  };
}
