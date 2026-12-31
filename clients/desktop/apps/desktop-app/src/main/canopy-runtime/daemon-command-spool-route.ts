import { randomUUID } from 'node:crypto';
import { hostPlatformOperatingSystem } from '@canopy/core-platform';
import {
  CanopyOperationError,
  type PlatformOperatingSystem,
} from '@canopy/core-runtime';
import type { CodexDelegationCommandSpoolsContract } from '@canopy/core-runtime/node/agent/providers/codex';
import {
  CORE_AGENT_COMMAND_SPOOL_GRANTS,
  CORE_AGENT_COMMAND_SPOOL_MAX_CHUNK,
  CoreAgentCommandSpoolAcquireParamsSchema,
  CoreAgentCommandSpoolAcquireResultSchema,
  CoreAgentCommandSpoolAppendParamsSchema,
  CoreAgentCommandSpoolAppendResultSchema,
  CoreAgentCommandSpoolCloseParamsSchema,
  CoreAgentCommandSpoolCloseResultSchema,
  CoreAgentCommandSpoolDiscardParamsSchema,
  CoreAgentCommandSpoolDiscardResultSchema,
  CoreAgentCommandSpoolReadParamsSchema,
  CoreAgentCommandSpoolReadResultSchema,
  type CoreAgentCommandSpoolAcquireParams,
  type CoreAgentCommandSpoolAppendParams,
  type CoreAgentCommandSpoolCloseParams,
  type CoreAgentCommandSpoolDiscardParams,
  type CoreAgentCommandSpoolReadParams,
  type CoreAgentCommandSpoolReadResult,
} from '@canopy/protocol/canopy-core';
import type { z } from 'zod';
import {
  getElectronDaemonConnections,
  getElectronDaemonFilesContext,
  isAdmittedAnotherBuildDaemon,
  onElectronDaemonLeaseActive,
} from './electron-daemon-access';
import {
  createElectronDaemonRouteSessions,
  type ElectronDaemonRouteSessionOptions,
} from './electron-daemon-connection';
import { getElectronDaemonHealth } from './electron-daemon-health';
import type { ElectronDaemonClient } from './electron-daemon-host';
import { getDaemonOwnerSession } from './electron-daemon-owner';
import { getDataDir, isSameDataRoot } from '../lib/paths';

const ACQUIRE = 'core.agent.commandSpool.acquire';
const APPEND = 'core.agent.commandSpool.append';
const READ = 'core.agent.commandSpool.read';
const DISCARD = 'core.agent.commandSpool.discard';
const CLOSE = 'core.agent.commandSpool.close';
const OPERATIONS = {
  acquire: ACQUIRE,
  append: APPEND,
  read: READ,
  discard: DISCARD,
  close: CLOSE,
} as const;
type Operation = (typeof OPERATIONS)[keyof typeof OPERATIONS];

export type CommandSpoolCall =
  | {
      operation: typeof OPERATIONS.acquire;
      params: CoreAgentCommandSpoolAcquireParams;
    }
  | {
      operation: typeof OPERATIONS.append;
      params: CoreAgentCommandSpoolAppendParams;
    }
  | {
      operation: typeof OPERATIONS.read;
      params: CoreAgentCommandSpoolReadParams;
    }
  | {
      operation: typeof OPERATIONS.discard;
      params: CoreAgentCommandSpoolDiscardParams;
    }
  | {
      operation: typeof OPERATIONS.close;
      params: CoreAgentCommandSpoolCloseParams;
    };

const NOT_STAGED = "Couldn't stage the delegated command's output.";
const UNAVAILABLE_CODE = 'core.agent.commandSpool.unavailable';

type DelegationCommandSpools = CodexDelegationCommandSpoolsContract;
type CommandSpool = Awaited<ReturnType<DelegationCommandSpools['acquire']>>;

function unavailable(
  message: string,
  cause?: unknown,
  retry: 'same_request' | 'never' = 'same_request',
): CanopyOperationError {
  return new CanopyOperationError(
    {
      kind: 'unavailable',
      code: UNAVAILABLE_CODE,
      message,
      retry:
        retry === 'never'
          ? { kind: 'never' }
          : { kind: 'same_request', delayMs: 1_000 },
    },
    cause,
  );
}

export const DAEMON_COMMAND_SPOOL_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = { darwin: true, linux: true, win32: true };

export const DAEMON_COMMAND_SPOOL_CALL_TIMEOUT_MS = 60_000;

export interface CommandSpoolCalls {
  acquire(generation: string, key: string): Promise<void>;
  append(generation: string, key: string, text: string): Promise<void>;
  read(
    generation: string,
    key: string,
    offset: number,
  ): Promise<CoreAgentCommandSpoolReadResult>;
  discard(generation: string, key: string): Promise<void>;
  close(generation: string): Promise<void>;
}

export interface DaemonCommandSpoolRouteOptions {
  readonly reachable: () => boolean;
  readonly daemonDataRoot: () => Promise<string>;
  readonly sameDataRoot: (daemonRoot: string) => Promise<boolean>;
  readonly send: (call: CommandSpoolCall) => Promise<unknown>;
}

function hostPlatform(): PlatformOperatingSystem | null {
  try {
    return hostPlatformOperatingSystem();
  } catch {
    return null;
  }
}

function withinCallBound<T>(
  pending: Promise<T>,
  signal: AbortSignal,
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void =>
      reject(
        unavailable(
          `${NOT_STAGED} The background service didn't answer in time.`,
        ),
      );
    if (signal.aborted) return onAbort();
    signal.addEventListener('abort', onAbort, { once: true });
    pending.then(
      (value) => {
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener('abort', onAbort);
        reject(error instanceof Error ? error : new Error(String(error)));
      },
    );
  });
}

export function createDaemonCommandSpoolRoute(
  options: DaemonCommandSpoolRouteOptions,
): CommandSpoolCalls {
  const platform = hostPlatform();
  const checkedRoots = new Set<string>();

  async function checkDataRoot(generation: string): Promise<void> {
    if (checkedRoots.has(generation)) return;
    const sameRoot = await withinCallBound(
      options.daemonDataRoot().then(options.sameDataRoot),
      AbortSignal.timeout(DAEMON_COMMAND_SPOOL_CALL_TIMEOUT_MS),
    ).catch((error: unknown) => {
      throw error instanceof CanopyOperationError
        ? error
        : unavailable(
            `${NOT_STAGED} The background service's data folder couldn't be checked.`,
            error,
          );
    });
    if (!sameRoot)
      throw unavailable(
        `${NOT_STAGED} Quit and reopen the app so the background service uses this data folder.`,
        undefined,
        'never',
      );
    checkedRoots.add(generation);
  }

  const call = async <P extends { generation: string }, R extends z.ZodType>(
    operation: Operation,
    params: unknown,
    paramsSchema: z.ZodType<P>,
    toCall: (parsed: P) => CommandSpoolCall,
    resultSchema: R,
  ): Promise<z.output<R>> => {
    if (platform === null || !DAEMON_COMMAND_SPOOL_PLATFORMS[platform])
      throw new CanopyOperationError({
        kind: 'capability_unavailable',
        message: `${NOT_STAGED} This device doesn't support the background service.`,
        retry: { kind: 'never' },
      });
    if (!options.reachable())
      throw unavailable(`${NOT_STAGED} The background service isn't running.`);
    const parsed = paramsSchema.safeParse(params);
    if (!parsed.success)
      throw new CanopyOperationError(
        {
          kind: 'invalid_argument',
          message: `${NOT_STAGED} Its command key or text is outside the allowed limits.`,
          retry: { kind: 'never' },
        },
        parsed.error,
      );
    await checkDataRoot(parsed.data.generation);
    const afterSend =
      operation === OPERATIONS.append ? 'never' : 'same_request';
    const answer = await options
      .send(toCall(parsed.data))
      .catch((error: unknown) => {
        if (
          error instanceof CanopyOperationError &&
          error.message !== `${operation} returned an invalid result.`
        )
          throw error;
        throw unavailable(
          `${NOT_STAGED} The background service's reply couldn't be read.`,
          error,
          afterSend,
        );
      });
    const result = resultSchema.safeParse(answer);
    if (!result.success)
      throw unavailable(
        `${NOT_STAGED} The background service's reply couldn't be read.`,
        undefined,
        afterSend,
      );
    return result.data;
  };

  return {
    acquire: async (generation, key) => {
      await call(
        OPERATIONS.acquire,
        { generation, key },
        CoreAgentCommandSpoolAcquireParamsSchema,
        (params) => ({ operation: OPERATIONS.acquire, params }),
        CoreAgentCommandSpoolAcquireResultSchema,
      );
    },
    append: async (generation, key, text) => {
      await call(
        OPERATIONS.append,
        { generation, key, text },
        CoreAgentCommandSpoolAppendParamsSchema,
        (params) => ({ operation: OPERATIONS.append, params }),
        CoreAgentCommandSpoolAppendResultSchema,
      );
    },
    read: (generation, key, offset) =>
      call(
        OPERATIONS.read,
        { generation, key, offset },
        CoreAgentCommandSpoolReadParamsSchema,
        (params) => ({ operation: OPERATIONS.read, params }),
        CoreAgentCommandSpoolReadResultSchema,
      ),
    discard: async (generation, key) => {
      await call(
        OPERATIONS.discard,
        { generation, key },
        CoreAgentCommandSpoolDiscardParamsSchema,
        (params) => ({ operation: OPERATIONS.discard, params }),
        CoreAgentCommandSpoolDiscardResultSchema,
      );
    },
    close: async (generation) => {
      checkedRoots.delete(generation);
      await call(
        OPERATIONS.close,
        { generation },
        CoreAgentCommandSpoolCloseParamsSchema,
        (params) => ({ operation: OPERATIONS.close, params }),
        CoreAgentCommandSpoolCloseResultSchema,
      );
    },
  };
}

export const DAEMON_COMMAND_SPOOL_FLUSH_CODE_UNITS =
  CORE_AGENT_COMMAND_SPOOL_MAX_CHUNK;
export const DAEMON_COMMAND_SPOOL_FLUSH_DELAY_MS = 250;

interface ClientSpool {
  readonly key: string;
  readonly spool: CommandSpool;
  disposed: boolean;
  failure?: { readonly error: Error };
  pending: string[];
  pendingCodeUnits: number;
  timer?: ReturnType<typeof setTimeout>;
  readPromise?: Promise<string>;
  discardPromise?: Promise<void>;
}

export function createDaemonBackedCommandSpools(
  calls: CommandSpoolCalls,
): DelegationCommandSpools {
  const generation = randomUUID();
  const live = new Map<string, ClientSpool>();
  let tail: Promise<void> = Promise.resolve();
  let closePromise: Promise<void> | undefined;
  let sent = false;

  function enqueue<T>(operation: () => Promise<T>): Promise<T> {
    if (closePromise)
      return Promise.reject(new Error('Command spools are closed'));
    const result = tail.then(operation);
    tail = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  function asError(error: unknown): Error {
    return error instanceof Error ? error : new Error(String(error));
  }

  function closedError(): Error {
    return new Error('Command spool is closed');
  }

  function dropPending(state: ClientSpool): void {
    if (state.timer !== undefined) clearTimeout(state.timer);
    state.timer = undefined;
    state.pending = [];
    state.pendingCodeUnits = 0;
  }

  function flush(state: ClientSpool): Promise<void> {
    if (state.timer !== undefined) clearTimeout(state.timer);
    state.timer = undefined;
    if (state.pendingCodeUnits === 0) return Promise.resolve();
    const text = state.pending.join('');
    state.pending = [];
    state.pendingCodeUnits = 0;
    return enqueue(async (): Promise<void> => {
      if (state.failure) throw state.failure.error;
      if (state.disposed) return;
      try {
        for (
          let start = 0;
          start < text.length;
          start += CORE_AGENT_COMMAND_SPOOL_MAX_CHUNK
        )
          await calls.append(
            generation,
            state.key,
            text.slice(start, start + CORE_AGENT_COMMAND_SPOOL_MAX_CHUNK),
          );
      } catch (error) {
        state.failure ??= { error: asError(error) };
        throw error;
      }
    });
  }

  async function readWhole(key: string): Promise<string> {
    const pages: string[] = [];
    let offset = 0;
    for (;;) {
      const page = await calls.read(generation, key, offset);
      pages.push(page.text);
      offset += page.text.length;
      if (offset >= page.length) return pages.join('');
      if (page.text.length === 0)
        throw new Error("The command's output ended early");
    }
  }

  return {
    acquire(key): Promise<CommandSpool> {
      return enqueue(async (): Promise<CommandSpool> => {
        const existing = live.get(key);
        if (existing) return existing.spool;
        sent = true;
        await calls.acquire(generation, key);
        const state: ClientSpool = {
          key,
          disposed: false,
          pending: [],
          pendingCodeUnits: 0,
          spool: {
            append(text): Promise<void> {
              if (state.failure) return Promise.reject(state.failure.error);
              if (closePromise || state.disposed || state.readPromise)
                return Promise.reject(closedError());
              if (text.length === 0) return Promise.resolve();
              state.pending.push(text);
              state.pendingCodeUnits += text.length;
              if (
                state.pendingCodeUnits >= DAEMON_COMMAND_SPOOL_FLUSH_CODE_UNITS
              )
                return flush(state);
              state.timer ??= setTimeout(() => {
                state.timer = undefined;
                flush(state).catch(() => undefined);
              }, DAEMON_COMMAND_SPOOL_FLUSH_DELAY_MS);
              state.timer.unref?.();
              return Promise.resolve();
            },
            read(): Promise<string> {
              if (state.failure) return Promise.reject(state.failure.error);
              if (closePromise || state.disposed)
                return Promise.reject(closedError());
              state.readPromise ??= flush(state).then(() =>
                enqueue(async (): Promise<string> => {
                  if (state.failure) throw state.failure.error;
                  if (state.disposed) throw closedError();
                  try {
                    return await readWhole(key);
                  } catch (error) {
                    state.failure ??= { error: asError(error) };
                    throw error;
                  }
                }),
              );
              return state.readPromise;
            },
            discard(): Promise<void> {
              dropPending(state);
              if (!state.discardPromise) {
                state.disposed = true;
                state.readPromise = undefined;
                if (live.get(key) === state) live.delete(key);
                state.discardPromise = enqueue(() =>
                  calls.discard(generation, key),
                );
              }
              return state.discardPromise;
            },
          },
        };
        live.set(key, state);
        return state.spool;
      });
    },
    close(): Promise<void> {
      if (!closePromise) {
        for (const state of live.values()) {
          dropPending(state);
          state.disposed = true;
          state.readPromise = undefined;
        }
        live.clear();
        closePromise = tail.then(async (): Promise<void> => {
          if (sent) await calls.close(generation);
        });
      }
      return closePromise;
    },
  };
}

export function commandSpoolSender(
  host: Omit<
    ElectronDaemonRouteSessionOptions<ElectronDaemonClient>,
    'operations' | 'clientInstanceId' | 'grants' | 'unavailable' | 'notOffered'
  >,
): DaemonCommandSpoolRouteOptions['send'] {
  const sessions = createElectronDaemonRouteSessions<ElectronDaemonClient>({
    rpcTimeoutMs: DAEMON_COMMAND_SPOOL_CALL_TIMEOUT_MS,
    ...host,
    operations: Object.values(OPERATIONS),
    clientInstanceId: 'electron-main:command-spools',
    grants: [CORE_AGENT_COMMAND_SPOOL_GRANTS.host],
    unavailable: (busy) =>
      unavailable(
        `${NOT_STAGED} The background service isn't available now.`,
        busy,
      ),
    notOffered: () =>
      new CanopyOperationError({
        kind: 'capability_unavailable',
        message: `${NOT_STAGED} The background service is from an older version. Quit and reopen the app.`,
        retry: { kind: 'never' },
      }),
  });
  return async (call) => {
    const deadline = AbortSignal.timeout(DAEMON_COMMAND_SPOOL_CALL_TIMEOUT_MS);
    for (;;) {
      try {
        return await sessions.run(
          call.operation,
          (session, options): Promise<unknown> => {
            switch (call.operation) {
              case OPERATIONS.acquire:
                return session.instruction(ACQUIRE, call.params, options);
              case OPERATIONS.append:
                return session.instruction(APPEND, call.params, options);
              case OPERATIONS.read:
                return session.instruction(READ, call.params, options);
              case OPERATIONS.discard:
                return session.instruction(DISCARD, call.params, options);
              case OPERATIONS.close:
                return session.instruction(CLOSE, call.params, options);
            }
          },
        );
      } catch (error) {
        const busy =
          error instanceof CanopyOperationError ? error.runtimeCause : null;
        if (
          typeof busy !== 'object' ||
          busy === null ||
          !(await host.connections().idle?.(busy, deadline))
        )
          throw error;
      }
    }
  };
}

let route: CommandSpoolCalls | undefined;

function getDaemonCommandSpoolCalls(): CommandSpoolCalls {
  route ??= createDaemonCommandSpoolRoute({
    reachable: () => !getElectronDaemonHealth().isLatched(),
    daemonDataRoot: async () =>
      (await getElectronDaemonFilesContext()).canonicalDataRoot,
    sameDataRoot: (daemonRoot) => isSameDataRoot(daemonRoot, getDataDir()),
    send: commandSpoolSender({
      selected: () => true,
      connections: getElectronDaemonConnections,
      filesContext: getElectronDaemonFilesContext,
      sameDataRoot: (root) => isSameDataRoot(root, getDataDir()),
      health: {
        isLatched: () => getElectronDaemonHealth().isLatched(),
        enableConsumer: () => undefined,
        noteFallback: () => undefined,
      },
      onLeaseActive: onElectronDaemonLeaseActive,
      adoptOwner: () => getDaemonOwnerSession({ reprobe: true }),
      isAnotherBuild: isAdmittedAnotherBuildDaemon,
    }),
  });
  return route;
}

export function createDaemonCommandSpools(): DelegationCommandSpools {
  return createDaemonBackedCommandSpools(getDaemonCommandSpoolCalls());
}
