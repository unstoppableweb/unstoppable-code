import { randomUUID } from 'node:crypto';
import { BrowserWindow, type IpcMainInvokeEvent } from 'electron';
import {
  IPC_CHANNELS,
  type OpenCodeConnectionStatus,
} from '@canopy/desktop-shared/types';
import { registerIpcHandler } from './register';
import { OPENCODE_CONNECTION_TIMEOUT_MS } from '@canopy/desktop-shared/types/opencode-connection';
import type { OpenCodeModelEntry } from '@canopy/execution-engine/types/opencode-models';
import { validateId } from '../lib/validation';
import { sendToWebContents } from '../lib/web-contents-send';
import { peekOpenCodeRuntimeAvailability } from '../opencode/runtime-availability';
import { broadcastModelRegistryUpdated } from '../models/model-registry';
import { notifyModelCatalogChanged } from '../remote-projection/agent-catalog-compatibility';
import type { OpenCodeRevokeOptions } from '../opencode/connection';
import { instructOpenCodeOnDaemon } from '../opencode/daemon-opencode-route';
import { resolveRemoteBridgeSender } from '../remote-control/host/bridge-window';
import {
  SIGN_IN_ALREADY_RUNNING_MESSAGE,
  holdOpenCodeSignInStarts,
  wouldEndAnotherOwnersOpenCodeSignIn,
} from './sign-in-owner-guard';

const operations = new Set<{
  owner: number;
  controller: AbortController;
  done: Promise<unknown>;
  mutation: boolean;
  operationId?: string;
  setupId?: string;
}>();
let shuttingDown = false;

type OpenCodeOwner = IpcMainInvokeEvent['sender'];

function assertOwnerContents(owner: OpenCodeOwner): void {
  if (
    shuttingDown ||
    owner.isDestroyed() ||
    !BrowserWindow.fromWebContents(owner)
  )
    throw new Error('OpenCode setup window is unavailable.');
}

function assertOwner(event: IpcMainInvokeEvent): void {
  if (event.senderFrame !== event.sender.mainFrame)
    throw new Error('OpenCode setup window is unavailable.');
  assertOwnerContents(event.sender);
}

function assertSignInsUntouched(
  sender: OpenCodeOwner,
  isRemote: boolean,
): void {
  if (isRemote && wouldEndAnotherOwnersOpenCodeSignIn(sender))
    throw new Error(SIGN_IN_ALREADY_RUNNING_MESSAGE);
}

async function owned<T>(
  event: IpcMainInvokeEvent,
  mutation: boolean,
  run: (
    signal: AbortSignal,
    progress: (status: OpenCodeConnectionStatus) => void,
  ) => Promise<T>,
  operationId?: string,
  setupId?: string,
): Promise<T> {
  assertOwner(event);
  return ownedBy(event.sender, mutation, run, operationId, undefined, setupId);
}

async function ownedBy<T>(
  owner: OpenCodeOwner,
  mutation: boolean,
  run: (
    signal: AbortSignal,
    progress: (status: OpenCodeConnectionStatus) => void,
  ) => Promise<T>,
  operationId?: string,
  callerSignal?: AbortSignal,
  setupId?: string,
): Promise<T> {
  assertOwnerContents(owner);
  callerSignal?.throwIfAborted();
  if (Array.from(operations).some((operation) => operation.mutation))
    throw new Error('OpenCode setup is already running.');
  const controller = new AbortController();
  const stop = (): void => controller.abort();
  callerSignal?.addEventListener('abort', stop, { once: true });
  owner.once('destroyed', stop);
  owner.once('render-process-gone', stop);
  owner.once('did-start-navigation', stop);
  const previous = mutation ? Array.from(operations) : [];
  const done = Promise.resolve().then(async () => {
    for (const operation of previous) operation.controller.abort();
    await Promise.allSettled(previous.map((operation) => operation.done));
    assertOwnerContents(owner);
    controller.signal.throwIfAborted();
    callerSignal?.throwIfAborted();
    return run(
      AbortSignal.any([
        controller.signal,
        ...(callerSignal ? [callerSignal] : []),
        AbortSignal.timeout(mutation ? OPENCODE_CONNECTION_TIMEOUT_MS : 60_000),
      ]),
      (status) => {
        if (!owner.isDestroyed() && !controller.signal.aborted)
          sendToWebContents(
            owner,
            IPC_CHANNELS.opencodeConnectionProgress,
            status,
          );
      },
    );
  });
  const operation = {
    owner: owner.id,
    controller,
    done,
    mutation,
    operationId,
    setupId,
  };
  operations.add(operation);
  try {
    return await done;
  } finally {
    operations.delete(operation);
    callerSignal?.removeEventListener('abort', stop);
    owner.off('destroyed', stop);
    owner.off('render-process-gone', stop);
    owner.off('did-start-navigation', stop);
  }
}

function parseOperationId(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  validateId(value, 'OpenCode operation id');
  if (value.length > 200) throw new Error('OpenCode operation id is too long.');
  return value;
}

function publish(): void {
  broadcastModelRegistryUpdated();
  void notifyModelCatalogChanged().catch(() => undefined);
}

export async function shutdownOpenCodeConnections(): Promise<void> {
  shuttingDown = true;
  const pending = Array.from(operations);
  for (const operation of pending) operation.controller.abort();
  const { abortOpenCodeSetup, revokeOpenCodeRuntimes } =
    await import('../opencode/connection');
  abortOpenCodeSetup();
  await Promise.allSettled([
    ...pending.flatMap((operation) =>
      operation.setupId === undefined
        ? []
        : [
            instructOpenCodeOnDaemon('core.opencode.connection.cancel', {
              operationId: operation.setupId,
            }),
          ],
    ),
    revokeOpenCodeRuntimes(),
    ...pending.map((operation) => operation.done),
  ]);
}

async function readStatus(): Promise<OpenCodeConnectionStatus> {
  const before = peekOpenCodeRuntimeAvailability();
  const { opencodeConnectionStatus } = await import('../opencode/connection');
  const status = await opencodeConnectionStatus({ fromDaemon: true });
  if (before !== peekOpenCodeRuntimeAvailability()) publish();
  return status;
}

async function listModels(signal: AbortSignal): Promise<OpenCodeModelEntry[]> {
  const { listOpenCodeModels } = await import('../opencode/connection');
  const models = await listOpenCodeModels(signal);
  publish();
  return models;
}

async function connect(
  signal: AbortSignal,
  progress: (status: OpenCodeConnectionStatus) => void,
  options: OpenCodeRevokeOptions = {},
): Promise<OpenCodeConnectionStatus> {
  const { connectOpenCode } = await import('../opencode/connection');
  try {
    return await connectOpenCode(signal, progress, options);
  } finally {
    publish();
  }
}

async function disconnect(options: OpenCodeRevokeOptions = {}): Promise<void> {
  const { disconnectOpenCode } = await import('../opencode/connection');
  await disconnectOpenCode(options);
  publish();
}

async function heldForBridge<T>(
  sender: OpenCodeOwner,
  isRemote: boolean,
  run: () => Promise<T>,
): Promise<T> {
  if (!isRemote) return run();
  const release = holdOpenCodeSignInStarts(sender);
  try {
    return await run();
  } finally {
    release();
  }
}

function revokeOptionsFor(
  sender: OpenCodeOwner,
  isRemote: boolean,
): OpenCodeRevokeOptions {
  return isRemote
    ? { beforeRevoke: () => assertSignInsUntouched(sender, true) }
    : {};
}

async function cancelOwned(
  owner: OpenCodeOwner,
  operationId: string | undefined,
): Promise<void> {
  const pending = Array.from(operations).filter(
    (operation) =>
      operation.owner === owner.id &&
      (operationId === undefined || operation.operationId === operationId),
  );
  for (const operation of pending) operation.controller.abort();
  await Promise.allSettled([
    ...pending.flatMap((operation) =>
      operation.setupId === undefined
        ? []
        : [
            instructOpenCodeOnDaemon('core.opencode.connection.cancel', {
              operationId: operation.setupId,
            }),
          ],
    ),
    ...pending.map((operation) => operation.done),
  ]);
}

export async function runOpenCodeConnectionForWindow(
  window: BrowserWindow,
  operation: 'status' | 'models' | 'connect' | 'cancel' | 'disconnect',
  signal?: AbortSignal,
): Promise<unknown> {
  const owner = window.webContents;
  assertOwnerContents(owner);
  switch (operation) {
    case 'status':
      return readStatus();
    case 'models':
      return ownedBy(owner, false, listModels, undefined, signal);
    case 'connect': {
      const setupId = randomUUID();
      return ownedBy(
        owner,
        true,
        (setupSignal, progress) =>
          connect(setupSignal, progress, { operationId: setupId }),
        undefined,
        signal,
        setupId,
      );
    }
    case 'cancel':
      return cancelOwned(owner, undefined);
    case 'disconnect':
      return ownedBy(owner, true, () => disconnect(), undefined, signal);
  }
}

export function registerOpenCodeConnectionHandlers(): void {
  registerIpcHandler(IPC_CHANNELS.opencodeConnectionStatus, (event) => {
    assertOwner(event);
    return readStatus();
  });
  registerIpcHandler(IPC_CHANNELS.opencodeConnectionModels, (event) =>
    owned(event, false, listModels),
  );
  registerIpcHandler(
    IPC_CHANNELS.opencodeConnectionConnect,
    (event, operationId?: unknown) => {
      const id = parseOperationId(operationId);
      const isRemote = resolveRemoteBridgeSender(event.sender) !== null;
      assertSignInsUntouched(event.sender, isRemote);
      const setupId = randomUUID();
      const options = {
        ...revokeOptionsFor(event.sender, isRemote),
        operationId: setupId,
      };
      return heldForBridge(event.sender, isRemote, () =>
        owned(
          event,
          true,
          (signal, progress) => connect(signal, progress, options),
          id,
          setupId,
        ),
      );
    },
  );
  registerIpcHandler(
    IPC_CHANNELS.opencodeConnectionCancel,
    async (event, operationId?: unknown) => {
      assertOwner(event);
      await cancelOwned(event.sender, parseOperationId(operationId));
    },
  );
  registerIpcHandler(IPC_CHANNELS.opencodeConnectionDisconnect, (event) => {
    const isRemote = resolveRemoteBridgeSender(event.sender) !== null;
    assertSignInsUntouched(event.sender, isRemote);
    const options = revokeOptionsFor(event.sender, isRemote);
    return heldForBridge(event.sender, isRemote, () =>
      owned(event, true, () => disconnect(options)),
    );
  });
}
