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

/*
 * Delegated command output spools on core-daemon, their single writer
 * (CAN-9909). A delegated Codex run streams each command's output into a
 * spool and reads it back once when the command completes. Electron main
 * keeps the DelegationCommandSpools interface the run uses, but every spool
 * lives in the daemon: main draws one generation UUID per run owner and
 * names each spool by its command key, never a path, and never writes the
 * spool directory. Fails closed, typed: every refusal is a
 * CanopyOperationError, never a file fallback, so the run's storage error
 * surfaces instead.
 */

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

/** One validated call, its params typed by its operation. */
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

// A delegated run's transcript shows these as its storage error, as they
// are: what failed, why, then what to do (docs/ux-writing/errors.md).
const NOT_STAGED = "Couldn't stage the delegated command's output.";
const UNAVAILABLE_CODE = 'core.agent.commandSpool.unavailable';

/** The owner the Codex host port hands a delegated run. */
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

/** Every desktop platform routes; Windows main is its daemon's proven peer. */
export const DAEMON_COMMAND_SPOOL_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = { darwin: true, linux: true, win32: true };

/** A cold daemon start fits inside it; a stalled one never holds a run. */
export const DAEMON_COMMAND_SPOOL_CALL_TIMEOUT_MS = 60_000;

/** The daemon calls of one generation, each validated before it is sent. */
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
  readonly platform?: PlatformOperatingSystem | null;
  readonly reachable: () => boolean;
  readonly daemonDataRoot: () => Promise<string>;
  readonly sameDataRoot: (daemonRoot: string) => Promise<boolean>;
  /** Sends one validated call on main's route session. */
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
  const platform =
    options.platform === undefined ? hostPlatform() : options.platform;
  // A generation's data root is checked once, before its first send; the
  // route session checks it again with every send.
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
    // Only a restart fixes another data root: never repeat the call.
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
    // Bounded and typed before any send: a UUID, a command key and text only.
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
    // An append is not idempotent: once sent, an unread reply may still have
    // staged its text, so it is never repeated.
    const afterSend =
      operation === OPERATIONS.append ? 'never' : 'same_request';
    const answer = await options
      .send(toCall(parsed.data))
      .catch((error: unknown) => {
        // The client's own check of the reply is not a daemon refusal.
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

/** How a spool owner stages appends before it sends them. */
export interface CommandSpoolCoalescing {
  /**
   * Staged code units that send an append at once; at most the protocol's
   * append limit, which is also the default.
   */
  readonly flushCodeUnits?: number;
  /** An idle spool sends what it staged after this many milliseconds. */
  readonly flushDelayMs?: number;
}

/**
 * Codex streams a command's output in many small deltas, and each send is a
 * round trip on main's shared daemon lane inside the run's serial event
 * lane. A spool stages deltas in main and sends them as one append, so a
 * chatty command costs one send per 512 Ki code units, not one per delta.
 */
export const DAEMON_COMMAND_SPOOL_FLUSH_CODE_UNITS =
  CORE_AGENT_COMMAND_SPOOL_MAX_CHUNK;
/** Bounds how long staged output waits in main while its command is quiet. */
export const DAEMON_COMMAND_SPOOL_FLUSH_DELAY_MS = 250;

interface ClientSpool {
  readonly key: string;
  readonly spool: CommandSpool;
  disposed: boolean;
  /** The first failure, latched: the spool then refuses everything with it. */
  failure?: { readonly error: Error };
  pending: string[];
  pendingCodeUnits: number;
  timer?: ReturnType<typeof setTimeout>;
  readPromise?: Promise<string>;
  discardPromise?: Promise<void>;
}

/**
 * One delegated run generation's spools, kept in the daemon. Same contract as
 * core-runtime's in-process owner: construction sends nothing, a live key
 * answers its spool, a failed spool stays closed, `read` reads once, and
 * `close` is idempotent. Appends are staged and sent coalesced (see
 * DAEMON_COMMAND_SPOOL_FLUSH_CODE_UNITS); every send goes one at a time in
 * order on one lane, and a read first sends what is staged, so the read
 * returns every append in order. A failed send latches the spool, and the
 * next append or read rejects with that failure. Discard and close drop
 * staged text unsent: the daemon removes the spool either way.
 */
export function createDaemonBackedCommandSpools(
  calls: CommandSpoolCalls,
  generation: string = randomUUID(),
  coalescing: CommandSpoolCoalescing = {},
): DelegationCommandSpools {
  const flushCodeUnits = Math.min(
    Math.max(
      1,
      coalescing.flushCodeUnits ?? DAEMON_COMMAND_SPOOL_FLUSH_CODE_UNITS,
    ),
    CORE_AGENT_COMMAND_SPOOL_MAX_CHUNK,
  );
  const flushDelayMs =
    coalescing.flushDelayMs ?? DAEMON_COMMAND_SPOOL_FLUSH_DELAY_MS;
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

  /** Sends what the spool staged, on the lane; latches a failure. */
  function flush(state: ClientSpool): Promise<void> {
    if (state.timer !== undefined) clearTimeout(state.timer);
    state.timer = undefined;
    if (state.pendingCodeUnits === 0) return Promise.resolve();
    const text = state.pending.join('');
    state.pending = [];
    state.pendingCodeUnits = 0;
    return enqueue(async (): Promise<void> => {
      if (state.failure) throw state.failure.error;
      // Discarded or closed while staged: the daemon removes it anyway.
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
      // A short page that ends before the spool does would never finish.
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
              // A full batch goes now, and the append waits for it.
              if (state.pendingCodeUnits >= flushCodeUnits) return flush(state);
              state.timer ??= setTimeout(() => {
                state.timer = undefined;
                // A failure is latched for the next append or read.
                flush(state).catch(() => undefined);
              }, flushDelayMs);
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
        // Sends already on the lane finish first; staged text is dropped.
        closePromise = tail.then(async (): Promise<void> => {
          // A generation that never staged anything has nothing to close.
          if (sent) await calls.close(generation);
        });
      }
      return closePromise;
    },
  };
}

/**
 * The calls on main's shared-lane route session: after a verified owner
 * adoption it replaces a handshake opened before the takeover once, and the
 * daemon refuses a call past its deadline. While another route's call is in
 * flight on that socket, a call waits for it to go idle within its own
 * deadline and retries.
 */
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
        // Only a busy refusal (refused before any send) waits; idle() answers
        // false for anything else and once the deadline passes.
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

/** The production calls, shared by every run's spool owner. */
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
      // A spool call has no in-process fallback to note.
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

/** One delegated run generation's spool owner, kept by core-daemon. */
export function createDaemonCommandSpools(): DelegationCommandSpools {
  return createDaemonBackedCommandSpools(getDaemonCommandSpoolCalls());
}
