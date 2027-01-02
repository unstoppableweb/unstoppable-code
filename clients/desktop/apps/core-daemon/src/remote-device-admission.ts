import { Buffer } from 'node:buffer';
import { randomUUID } from 'node:crypto';
import {
  CanopyOperationError,
  canopyCancelledError,
  type CanopyHandlerContext,
  type RuntimeWorkerQueryWrap,
} from '@canopy/core-runtime';
import type {
  RemoteControlHostDevicesChange,
  RemoteControlHostState,
} from '@canopy/core-runtime/node/remote-control-host';
import type { AutomationManagePairingAccess } from '@canopy/core-runtime/node/automation/module';
import {
  AUTOMATION_MANAGE_GRANT,
  CanopyWorkspaceScopeSchema,
  WORKER_FILESYSTEM_DOCUMENT_BYTES_QUERY_DEFINITIONS,
  WORKER_FILESYSTEM_GRANTS,
  WORKER_FILESYSTEM_QUERY_DEFINITIONS,
  type CanopyCallerDescriptor,
  type CanopyWorkspaceScope,
  type CoreRemoteControlHostDevice,
} from '@canopy/protocol/canopy-core';
import {
  refuseIfOver,
  whenOver,
  type RemoteDeviceCallLimit,
  type RemoteDeviceFrameSink,
} from './remote-device-call';
import {
  remoteDeviceChatOperations,
  routeRemoteDeviceCalls,
  type RemoteDeviceCalls,
} from './remote-device-chat-route';
import {
  createRemoteDeviceFileRead,
  type RemoteDeviceFileReadSource,
} from './remote-device-file-read';

const PRINCIPAL_PREFIX = 'remote-device:';
const MAX_SESSIONS_PER_DEVICE = 16;
const MAX_FILE_READS_PER_DEVICE = 4;
const MAX_FILE_READS = 64;

const REMOTE_DEVICE_FILE_READS = [
  'worker.filesystem.roots.list',
  'worker.filesystem.directory.list',
  'worker.filesystem.file.read',
] as const;

const READS = [
  ...REMOTE_DEVICE_FILE_READS,
  'core.automation.manage.list',
  'core.automation.manage.workflow.list',
] as const;

const INSTRUCTIONS = [
  'core.automation.manage.create',
  'core.automation.manage.delete',
  'core.automation.manage.setEnabled',
  'core.automation.manage.runNow',
] as const;

const STREAMS = ['core.automation.manage.changes'] as const;

type ChatOperations = ReturnType<typeof remoteDeviceChatOperations>;

export type RemoteDeviceRead =
  | (typeof READS)[number]
  | ChatOperations['reads'][number];
export type RemoteDeviceInstruction =
  | (typeof INSTRUCTIONS)[number]
  | ChatOperations['instructions'][number];
export type RemoteDeviceStream =
  | (typeof STREAMS)[number]
  | ChatOperations['streams'][number];

export function remoteDeviceOperations(): {
  readonly reads: readonly RemoteDeviceRead[];
  readonly instructions: readonly RemoteDeviceInstruction[];
  readonly streams: readonly RemoteDeviceStream[];
} {
  const chats = remoteDeviceChatOperations();
  return {
    reads: [...READS, ...chats.reads],
    instructions: [...INSTRUCTIONS, ...chats.instructions],
    streams: [...STREAMS, ...chats.streams],
  };
}

const FILE_READS: ReadonlySet<string> = new Set(REMOTE_DEVICE_FILE_READS);

const WITHHELD_READS = [
  ...Object.keys(WORKER_FILESYSTEM_QUERY_DEFINITIONS),
  ...Object.keys(WORKER_FILESYSTEM_DOCUMENT_BYTES_QUERY_DEFINITIONS),
].filter((operation) => !FILE_READS.has(operation));

const REMOTE_DEVICE_GRANTS = [
  WORKER_FILESYSTEM_GRANTS.read,
  AUTOMATION_MANAGE_GRANT,
] as const;

interface Session {
  readonly sessionId: string;
  readonly deviceId: string;
  readonly publicKey: string;
  readonly onEnd: () => void;
  readonly reads: AbortController;
  admitted: boolean;
}

interface DeviceTurns {
  running: number;
  readonly waiting: (() => void)[];
}

interface RemoteDeviceCallOptions {
  readonly signal?: AbortSignal;
  readonly deadlineAt?: string;
}

export interface RemoteDeviceSession {
  readonly caller: CanopyCallerDescriptor;
  query(
    operation: RemoteDeviceRead,
    params: unknown,
    options?: RemoteDeviceCallOptions,
  ): Promise<unknown>;
  instruct(
    operation: RemoteDeviceInstruction,
    params: unknown,
    options?: RemoteDeviceCallOptions,
  ): Promise<unknown>;
  openStream(
    operation: RemoteDeviceStream,
    params: unknown,
    onFrame: RemoteDeviceFrameSink,
    options?: RemoteDeviceCallOptions,
  ): Promise<{ close(): void }>;
  close(): void;
}

export interface DaemonRemoteDevices {
  open(
    device: { readonly deviceId: string; readonly publicKey: string },
    onEnd: () => void,
  ): Promise<RemoteDeviceSession>;
  readonly wrapWorkerQuery: Readonly<Record<string, RuntimeWorkerQueryWrap>>;
  readonly remoteDeviceCaller: (context: CanopyHandlerContext) => boolean;
  readonly automationPairing: (
    context: CanopyHandlerContext,
  ) => Promise<AutomationManagePairingAccess>;
  bind(target: RemoteDevicesTarget): void;
  dispose(): void;
}

export interface RemoteDevicesTarget extends RemoteDeviceCalls {
  readonly authorityId: string;
}

function denied(message: string): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'permission_denied',
    message,
    retry: { kind: 'never' },
  });
}

const notPaired = (): CanopyOperationError =>
  denied('This device is not paired with this computer.');

const noSuchRead = (): CanopyOperationError =>
  denied('This device has no such read.');

const noSuchInstruction = (): CanopyOperationError =>
  denied('This device has no such request.');

const noSuchStream = (): CanopyOperationError =>
  denied('This device has no such stream.');

const projectRefused = (): CanopyOperationError =>
  denied("This device can't open this project.");

const stopping = (): CanopyOperationError =>
  new CanopyOperationError({
    kind: 'unavailable',
    message: 'This computer is stopping.',
    retry: { kind: 'never' },
  });

const tooManySessions = (): CanopyOperationError =>
  new CanopyOperationError({
    kind: 'resource_exhausted',
    message: 'This device has too many sessions open. Close one and try again.',
    retry: { kind: 'never' },
  });

const tooManyFileReads = (): CanopyOperationError =>
  new CanopyOperationError({
    kind: 'resource_exhausted',
    message: 'This computer is reading too many files. Try again in a moment.',
    retry: { kind: 'same_request' },
  });

const canonical = (value: string): string =>
  Buffer.from(value, 'base64url').toString('base64url');

function scopeOf(params: unknown): CanopyWorkspaceScope | undefined {
  if (typeof params !== 'object' || params === null) return undefined;
  const scope = CanopyWorkspaceScopeSchema.safeParse(
    Reflect.get(params, 'scope'),
  );
  return scope.success ? scope.data : undefined;
}

const isRemoteDevice = (context: CanopyHandlerContext): boolean =>
  context.caller.principalId.startsWith(PRINCIPAL_PREFIX);

const readToTheEnd =
  (
    forward: Parameters<RuntimeWorkerQueryWrap>[0],
    signal: AbortSignal,
  ): Parameters<RuntimeWorkerQueryWrap>[0] =>
  (params, context) => {
    const { deadlineAt, ...metadata } = context.metadata;
    refuseIfOver({ signal: context.signal, metadata: { deadlineAt } });
    return forward(params, { ...context, metadata, signal });
  };

export function createDaemonRemoteDevices(options: {
  readonly state: RemoteControlHostState;
  readonly fileRead: RemoteDeviceFileReadSource;
}): DaemonRemoteDevices {
  const { state } = options;
  const relayed = remoteDeviceOperations();
  const readFile = createRemoteDeviceFileRead(options.fileRead);
  let target: RemoteDevicesTarget | undefined;
  const sessions = new Map<string, Session>();
  const fileReads = new Map<string, DeviceTurns>();
  const chatLists = new Map<string, DeviceTurns>();
  const stopped = new AbortController();

  const end = (sessionId: string): void => {
    const session = sessions.get(sessionId);
    if (!session || !sessions.delete(sessionId)) return;
    session.reads.abort(notPaired());
    if (!session.admitted) return;
    try {
      session.onEnd();
    } catch {}
  };

  const devicesChanged = ({
    removed,
    disabled,
  }: RemoteControlHostDevicesChange): void => {
    for (const [sessionId, session] of Array.from(sessions))
      if (disabled || removed.includes(session.deviceId)) end(sessionId);
  };
  const stopListening = state.onDevicesChanged(devicesChanged);
  let disposed = false;

  const pairing = async (
    deviceId: string,
    publicKey: string,
  ): Promise<CoreRemoteControlHostDevice | undefined> => {
    let file;
    try {
      file = await state.store.read();
    } catch {
      throw new CanopyOperationError({
        kind: 'unavailable',
        message: "This computer's pairing list can't be read right now.",
        retry: { kind: 'never' },
      });
    }
    return file.enabled
      ? file.devices.find(
          (held) =>
            held.deviceId === deviceId &&
            canonical(held.publicKey) === publicKey,
        )
      : undefined;
  };

  const liveSession = (context: CanopyHandlerContext): Session => {
    const { principalId, clientInstanceId } = context.caller;
    const session = sessions.get(clientInstanceId);
    if (!session || principalId !== `${PRINCIPAL_PREFIX}${session.deviceId}`)
      throw notPaired();
    return session;
  };

  const pairedDevice = async (
    context: CanopyHandlerContext,
  ): Promise<CoreRemoteControlHostDevice> => {
    const session = liveSession(context);
    const device = await pairing(session.deviceId, session.publicKey);
    if (!device || !sessions.has(context.caller.clientInstanceId))
      throw notPaired();
    return device;
  };

  const authorize = async (
    context: CanopyHandlerContext,
    params: unknown,
  ): Promise<boolean> => {
    if (!isRemoteDevice(context)) return false;
    const device = await pairedDevice(context);
    const workspaceId = scopeOf(params)?.workspaceId;
    if (workspaceId === undefined || !device.workspaceIds.includes(workspaceId))
      throw projectRefused();
    return true;
  };

  const remoteDeviceCaller = (context: CanopyHandlerContext): boolean => {
    if (!isRemoteDevice(context)) return false;
    liveSession(context);
    return true;
  };

  const automationPairing = async (
    context: CanopyHandlerContext,
  ): Promise<AutomationManagePairingAccess> => {
    const { deviceId, workspaceIds } = await pairedDevice(context);
    return {
      deviceId,
      workspaceIds: [...workspaceIds],
      refusal: projectRefused,
    };
  };

  const served: RuntimeWorkerQueryWrap = async (forward, params, context) => {
    if (!(await authorize(context, params))) return forward(params, context);
    const result = await forward(params, context);
    if (!sessions.has(context.caller.clientInstanceId)) throw notPaired();
    return result;
  };

  const turnOf = async (
    turns: Map<string, DeviceTurns>,
    most: number,
    deviceId: string,
    call: RemoteDeviceCallLimit & { signal: AbortSignal },
  ): Promise<() => void> => {
    if (call.signal.aborted) throw canopyCancelledError();
    const held = turns.get(deviceId) ?? { running: 0, waiting: [] };
    let all = 0;
    for (const { running } of fileReads.values()) all += running;
    if (turns === fileReads && held.running < most && all >= MAX_FILE_READS)
      throw tooManyFileReads();
    turns.set(deviceId, held);
    if (held.running < most) held.running += 1;
    else
      await new Promise<void>((resolve, reject) => {
        const start = (): void => {
          stay();
          resolve();
        };
        held.waiting.push(start);
        const stay = whenOver(call, (error) => {
          held.waiting.splice(held.waiting.indexOf(start), 1);
          reject(error);
        });
      });
    return () => {
      const next = held.waiting.shift();
      if (next) return next();
      held.running -= 1;
      if (held.running === 0) turns.delete(deviceId);
    };
  };

  const fileServed: RuntimeWorkerQueryWrap = async (
    forward,
    params,
    context,
  ) => {
    if (!(await authorize(context, params))) return forward(params, context);
    const { deviceId } = liveSession(context);
    const release = await turnOf(
      fileReads,
      MAX_FILE_READS_PER_DEVICE,
      deviceId,
      { signal: context.signal },
    );
    try {
      await authorize(context, params);
      refuseIfOver(context);
      const result = await readFile(
        readToTheEnd(forward, stopped.signal),
        params,
        context,
      );
      if (!sessions.has(context.caller.clientInstanceId)) throw notPaired();
      return result;
    } finally {
      release();
    }
  };

  const withheld: RuntimeWorkerQueryWrap = (forward, params, context) =>
    isRemoteDevice(context)
      ? Promise.reject(noSuchRead())
      : Promise.resolve(forward(params, context));

  const wrapWorkerQuery: Record<string, RuntimeWorkerQueryWrap> = {
    ...Object.fromEntries(
      WITHHELD_READS.map((operation) => [operation, withheld]),
    ),
    'worker.filesystem.roots.list': served,
    'worker.filesystem.directory.list': served,
    'worker.filesystem.file.read': fileServed,
  };

  return {
    open: async ({ deviceId, publicKey }, onEnd) => {
      if (disposed) throw stopping();
      const bound = target;
      if (!bound)
        throw new CanopyOperationError({
          kind: 'unavailable',
          message: 'This computer is still starting.',
          retry: { kind: 'same_request', delayMs: 1_000 },
        });
      const key = canonical(publicKey);
      let held = 0;
      for (const other of sessions.values())
        if (other.deviceId === deviceId) held += 1;
      if (held >= MAX_SESSIONS_PER_DEVICE) throw tooManySessions();
      const sessionId = `${PRINCIPAL_PREFIX}${deviceId}:${randomUUID()}`;
      const reads = new AbortController();
      const session: Session = {
        sessionId,
        deviceId,
        publicKey: key,
        onEnd,
        reads,
        admitted: false,
      };
      sessions.set(sessionId, session);
      let device: CoreRemoteControlHostDevice | undefined;
      try {
        device = await pairing(deviceId, key);
      } catch (error) {
        sessions.delete(sessionId);
        throw error;
      }
      if (!device) {
        sessions.delete(sessionId);
        throw notPaired();
      }
      if (!sessions.has(sessionId)) throw notPaired();
      session.admitted = true;
      const calls = routeRemoteDeviceCalls(bound, {
        deviceId,
        pairedAt: device.pairedAt,
      });
      const caller: CanopyCallerDescriptor = {
        principalId: `${PRINCIPAL_PREFIX}${deviceId}`,
        clientInstanceId: sessionId,
        authorityId: bound.authorityId,
        interfaceKind: 'daemon',
        grants: [...REMOTE_DEVICE_GRANTS],
      };
      const sessionCall = ({
        signal,
        deadlineAt,
      }: RemoteDeviceCallOptions): {
        caller: CanopyCallerDescriptor;
        signal: AbortSignal;
        metadata?: { deadlineAt: string };
      } => ({
        caller,
        signal: signal ? AbortSignal.any([reads.signal, signal]) : reads.signal,
        ...(deadlineAt !== undefined && { metadata: { deadlineAt } }),
      });
      return {
        caller,
        query: async (operation, params, options = {}) => {
          if (!relayed.reads.includes(operation)) throw noSuchRead();
          if (!sessions.has(sessionId)) throw notPaired();
          const call = sessionCall(options);
          if (operation !== 'core.chat.list')
            return await calls.query(operation, params, call);
          const release = await turnOf(chatLists, 1, deviceId, call);
          try {
            refuseIfOver(call);
            return await calls.query(operation, params, call);
          } finally {
            release();
          }
        },
        instruct: (operation, params, options = {}) => {
          if (!relayed.instructions.includes(operation))
            return Promise.reject(noSuchInstruction());
          if (!sessions.has(sessionId)) return Promise.reject(notPaired());
          return calls.instruction(operation, params, sessionCall(options));
        },
        openStream: async (operation, params, onFrame, options = {}) => {
          if (!relayed.streams.includes(operation)) throw noSuchStream();
          if (!sessions.has(sessionId)) throw notPaired();
          const handle = await calls.openStream(
            operation,
            params,
            { caller, signal: reads.signal, onFrame },
            sessionCall(options),
          );
          return { close: () => handle.close() };
        },
        close: () => {
          if (!sessions.delete(sessionId)) return;
          reads.abort(notPaired());
        },
      };
    },
    wrapWorkerQuery,
    remoteDeviceCaller,
    automationPairing,
    bind: (next) => {
      if (target) throw new Error('Remote devices are already bound.');
      target = next;
    },
    dispose: () => {
      if (disposed) return;
      disposed = true;
      stopListening();
      for (const sessionId of Array.from(sessions.keys())) end(sessionId);
      stopped.abort();
    },
  };
}
