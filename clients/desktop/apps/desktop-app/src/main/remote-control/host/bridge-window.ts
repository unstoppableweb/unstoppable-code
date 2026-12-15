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

/**
 * A hidden window that replays one controller's IPC calls on this computer.
 *
 * Calls go through Electron IPC from a real renderer, so every handler sees
 * a real sender exactly as it would for the app window, with no change to
 * the handlers. Messages main sends this window (broadcasts and replies to
 * its calls) are taken before encoding and before they reach the page, and
 * handed to the remote session instead.
 */
export interface HostBridge {
  /** The chat interest the controller's window declared through this bridge. */
  getChatInterest(): ChatInterestDeclaration | undefined;
  /**
   * The hidden window. Main reaches the controller's window behind it by
   * sending to it, like any renderer window; null only in tests.
   */
  readonly window: BrowserWindow | null;
  invoke(channel: string, args: unknown[]): Promise<unknown>;
  post(channel: string, args: unknown[]): void;
  onPush(
    listener: (channel: string, args: ReadonlyArray<unknown>) => void,
  ): () => void;
  /** Called once when the bridge goes away, for example if it crashes. */
  onClosed(listener: () => void): () => void;
  destroy(): void;
}

interface BridgeRecord {
  supportsCodexPersistentEffort: boolean;
  controllerDeviceId: string;
  controllerKind: DeviceKind;
  /** Owns the edit holds this bridge's session takes, across its windows (CAN-8548). */
  windowId: number | null;
  holdOwner: string;
  exactWorktreeBaseBranch: boolean;
  /** Whether the bridge's session still holds its pairing (CAN-7872). */
  isAuthorized: () => boolean;
  /** Whether the bridge serves a one-window session (CAN-7854). */
  oneWindow: boolean;
  /** Whether its controller reads `refusedSend` (CAN-8169). */
  readsSendRefusal: boolean;
  /** Whether its controller is a full-control desktop (CAN-9188). */
  fullControl: boolean;
  onReady: () => void;
  onResult: (message: unknown) => void;
}

const bridgesByWebContentsId = new Map<number, BridgeRecord>();
const goneBridgeWebContentsIds = new Set<number>();
let listenersInstalled = false;

export interface RemoteBridgeUpsertEvent {
  readonly kind: 'upsert';
  readonly wcId: number;
  readonly windowId: number | null;
  readonly authorized: boolean;
  readonly holdOwner: string;
  readonly oneWindow: boolean;
  readonly fullControl: boolean;
  readonly controllerDeviceId: string;
  readonly controllerKind: DeviceKind;
  readonly readsSendRefusal: boolean;
  readonly exactWorktreeBaseBranch: boolean;
}

export type RemoteBridgeChangeEvent =
  | RemoteBridgeUpsertEvent
  | {
      readonly kind: 'gone';
      readonly wcId: number;
    };

export type RemoteBridgeChangeListener = (
  event: RemoteBridgeChangeEvent,
) => void;

const bridgeChangeListeners = new Set<RemoteBridgeChangeListener>();

function emitBridgeChange(event: RemoteBridgeChangeEvent): void {
  if (bridgeChangeListeners.size === 0) return;
  for (const listener of Array.from(bridgeChangeListeners)) {
    try {
      listener(event);
    } catch {
      // A failing observer must never alter bridge window lifecycle.
    }
  }
}

function buildBridgeUpsertEvent(
  wcId: number,
  record: BridgeRecord,
): RemoteBridgeUpsertEvent {
  let authorized: boolean;
  try {
    authorized = record.isAuthorized();
  } catch {
    // Mirror observers fail closed; the shell's own guard is untouched.
    authorized = false;
  }
  return {
    kind: 'upsert',
    wcId,
    windowId: record.windowId,
    authorized,
    holdOwner: record.holdOwner,
    oneWindow: record.oneWindow,
    fullControl: record.fullControl,
    controllerDeviceId: record.controllerDeviceId,
    controllerKind: record.controllerKind,
    readsSendRefusal: record.readsSendRefusal,
    exactWorktreeBaseBranch: record.exactWorktreeBaseBranch,
  };
}

/**
 * Subscribes to bridge record lifecycle and authorization-state notifications
 * (used by the shell to mirror bridge state into B2 without altering local
 * bridge behavior).
 */
export function onRemoteBridgeChange(
  listener: RemoteBridgeChangeListener,
): () => void {
  bridgeChangeListeners.add(listener);
  return (): void => {
    bridgeChangeListeners.delete(listener);
  };
}

/**
 * Returns a snapshot of every live bridge window's current state so a newly
 * created B2 bridge publisher (e.g. on startup or after a B2 restart) can seed
 * the mirror before any bridge invoke is dispatched.
 */
export function listRemoteBridges(): RemoteBridgeUpsertEvent[] {
  return Array.from(bridgesByWebContentsId.entries(), ([id, record]) =>
    buildBridgeUpsertEvent(id, record),
  );
}

/**
 * Evaluates live shell authorization for a bridge window by `webContents.id`,
 * failing closed (`false`) if the bridge is missing or its check throws.
 */
export function isRemoteBridgeAuthorized(wcId: number): boolean {
  const record = bridgesByWebContentsId.get(wcId);
  if (!record) return false;
  try {
    return record.isAuthorized() === true;
  } catch {
    return false;
  }
}

/**
 * Returns every remote-bridge `webContents.id` destroyed in this shell process
 * so a restarted B2 bridge mirror can be seeded with fail-closed `gone`
 * tombstones before any queued invoke from a destroyed bridge can flush.
 */
export function listGoneRemoteBridgeIds(): number[] {
  return Array.from(goneBridgeWebContentsIds);
}

/**
 * Re-emits the current state of one live bridge (or every live bridge when
 * `wcId` is omitted) to registered change listeners, e.g. when a session's
 * `isAuthorized()` flips before its bridge window is destroyed.
 */
// PR 6 wiring requirement: remote-control-service.ts MUST call this synchronously
// on EVERY authorization flip before `destroy()` so the single
// `RemoteBridgeMirrorPublisher` re-evaluates `isAuthorized()`, latches
// revocation monotonically for that `bridgeGeneration`, and emits
// `authChanged(false)` immediately (unwired in PR 5).
export function notifyRemoteBridgeStateChanged(wcId?: number): void {
  if (bridgeChangeListeners.size === 0) return;
  if (wcId !== undefined) {
    const record = bridgesByWebContentsId.get(wcId);
    if (record) emitBridgeChange(buildBridgeUpsertEvent(wcId, record));
    return;
  }
  for (const [id, record] of Array.from(bridgesByWebContentsId.entries())) {
    emitBridgeChange(buildBridgeUpsertEvent(id, record));
  }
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

/**
 * Open bridge windows. Pushes main addresses to each subscribing window
 * separately (`chat:state-changed`) include them, so each controller receives
 * the scopes it declared.
 */
export function remoteBridgeWindows(): BrowserWindow[] {
  return Array.from(bridgeWindows);
}

/**
 * Whether a call comes from a remote controller's bridge, of any kind,
 * rather than one of this computer's own windows (CAN-7865).
 */
export function isRemoteBridgeSender(sender: { id: number }): boolean {
  return bridgesByWebContentsId.has(sender.id);
}

/** The kind of controller behind a bridge sender, or null for this computer's own windows. */
export function remoteBridgeControllerKind(sender: {
  id: number;
}): DeviceKind | null {
  return bridgesByWebContentsId.get(sender.id)?.controllerKind ?? null;
}

/** Controller device behind a bridge sender, for IPC caller attribution. */
export function resolveRemoteBridgeSender(sender: {
  id: number;
}): string | null {
  return bridgesByWebContentsId.get(sender.id)?.controllerDeviceId ?? null;
}

/**
 * For a call a remote controller's bridge replays, a check that its send or
 * new chat may still commit: false once the bridge is gone or its session
 * lost its pairing (CAN-7872). Undefined for this computer's own windows,
 * whose sends are not held to it.
 */
export function remoteBridgeCommitGuard(sender: {
  id: number;
}): (() => boolean) | undefined {
  const id = sender.id;
  const record = bridgesByWebContentsId.get(id);
  if (!record) return undefined;
  return (): boolean =>
    bridgesByWebContentsId.get(id) === record && record.isAuthorized();
}

/** Local windows have no bridge and don't need to negotiate. */
export function remoteBridgeHasLegacyEffort(sender: { id: number }): boolean {
  const bridge = bridgesByWebContentsId.get(sender.id);
  return bridge !== undefined && !bridge.supportsCodexPersistentEffort;
}

/** The edit hold owner of a bridge sender's session, if any (CAN-8548). */
export function remoteBridgeHoldOwner(sender: {
  id: number;
}): string | undefined {
  return bridgesByWebContentsId.get(sender.id)?.holdOwner;
}

/**
 * Whether a call comes from a one-window session's bridge (CAN-7854): its
 * exact-turn Stop stops only the running turn. False for this computer's own
 * windows and every other controller's bridge.
 */
export function remoteBridgeIsOneWindow(sender: { id: number }): boolean {
  return bridgesByWebContentsId.get(sender.id)?.oneWindow === true;
}

/**
 * Whether a call comes from a full-control desktop controller's bridge: a
 * desktop paired outside one-window mode, which drives every tunneled channel
 * and writes a chat's pending system instructions itself (CAN-9188,
 * CAN-9213). False for one-window, mobile, browser and hosted controllers,
 * any unknown one and this computer's own windows.
 */
export function remoteBridgeIsFullControl(sender: { id: number }): boolean {
  return bridgesByWebContentsId.get(sender.id)?.fullControl === true;
}

/**
 * Whether a bridge's controller reads `refusedSend` in a send's result and
 * hands the draft back (CAN-8169). A controller that doesn't would take the
 * refusal for an accepted send, so it is told by a failed call instead.
 */
export function remoteBridgeReadsSendRefusal(sender: { id: number }): boolean {
  return bridgesByWebContentsId.get(sender.id)?.readsSendRefusal === true;
}

/**
 * Local windows and bridges whose desktop or browser controller negotiated
 * the exact mode use the exact catalogue.
 */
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
  /** The owning session's authorization, checked before a send commits. */
  isAuthorized: () => boolean;
  /** Whether the owning session is a one-window session. */
  oneWindow: boolean;
  /** Whether the owning session's controller reads `refusedSend`. */
  readsSendRefusal: boolean;
  /** The owning session's edit hold owner, shared by its windows (CAN-8548). */
  holdOwner: string;
  /** Whether the owning session's controller is a full-control desktop. */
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
    windowId: typeof window.id === 'number' ? window.id : null,
    controllerDeviceId: options.controllerDeviceId,
    controllerKind: options.controllerKind,
    holdOwner: options.holdOwner,
    exactWorktreeBaseBranch: options.exactWorktreeBaseBranch,
    isAuthorized: options.isAuthorized,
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
  notifyRemoteBridgeStateChanged(webContentsId);

  const closedListeners = new Set<() => void>();
  const destroy = (): void => {
    if (destroyed) return;
    destroyed = true;
    bridgesByWebContentsId.delete(webContentsId);
    goneBridgeWebContentsIds.add(webContentsId);
    emitBridgeChange({ kind: 'gone', wcId: webContentsId });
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
      } catch {
        // A fire-and-forget message to a closing bridge is dropped.
      }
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
