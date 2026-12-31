import { hostPlatformOperatingSystem } from '@canopy/core-platform';
import {
  CanopyOperationError,
  type PlatformOperatingSystem,
} from '@canopy/core-runtime';
import {
  CORE_AGENT_CLAUDE_WORKER_RUNTIME_GRANTS,
  CoreAgentClaudeWorkerRuntimeCreateParamsSchema,
  CoreAgentClaudeWorkerRuntimeCreateResultSchema,
  CoreAgentClaudeWorkerRuntimeRemoveParamsSchema,
  CoreAgentClaudeWorkerRuntimeRemoveResultSchema,
  CoreAgentClaudeWorkerRuntimeWriteParamsSchema,
  CoreAgentClaudeWorkerRuntimeWriteResultSchema,
  type CoreAgentClaudeWorkerRuntimeCreateParams,
  type CoreAgentClaudeWorkerRuntimeFile,
  type CoreAgentClaudeWorkerRuntimeRemoveParams,
  type CoreAgentClaudeWorkerRuntimeWriteParams,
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
 * Claude worker runtime folders on core-daemon, their single writer (CAN-9909
 * W-a1', folder custody). Electron main runs each unattended Claude terminal
 * worker but never resolves or writes its runtime folder: the daemon creates
 * it and answers its path, writes the launch and hook files and the
 * transcript cursor main stages, and removes it. Fails closed, typed: every
 * refusal is a CanopyOperationError, never a file fallback, so the worker
 * settles as a launch failure.
 */

const CREATE = 'core.agent.claudeWorkerRuntime.create';
const WRITE = 'core.agent.claudeWorkerRuntime.write';
const REMOVE = 'core.agent.claudeWorkerRuntime.remove';
const OPERATIONS = { create: CREATE, write: WRITE, remove: REMOVE } as const;
type Operation = (typeof OPERATIONS)[keyof typeof OPERATIONS];

/** One validated call, its params typed by its operation. */
export type ClaudeWorkerRuntimeCall =
  | {
      operation: typeof OPERATIONS.create;
      params: CoreAgentClaudeWorkerRuntimeCreateParams;
    }
  | {
      operation: typeof OPERATIONS.write;
      params: CoreAgentClaudeWorkerRuntimeWriteParams;
    }
  | {
      operation: typeof OPERATIONS.remove;
      params: CoreAgentClaudeWorkerRuntimeRemoveParams;
    };

// Worker cards and pipeline steps show these messages as they are: what
// failed, why, then what to do (docs/ux-writing/errors.md).
const NOT_PREPARED = "Couldn't prepare the Claude worker's files.";
const UNAVAILABLE_CODE = 'core.agent.claudeWorkerRuntime.unavailable';

function unavailable(message: string, cause?: unknown): CanopyOperationError {
  return new CanopyOperationError(
    {
      kind: 'unavailable',
      code: UNAVAILABLE_CODE,
      message,
      retry: { kind: 'same_request', delayMs: 1_000 },
    },
    cause,
  );
}

/** Every desktop platform routes; Windows main is its daemon's proven peer. */
export const DAEMON_CLAUDE_WORKER_RUNTIME_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = { darwin: true, linux: true, win32: true };

/** A cold daemon start fits inside it; a stalled one never holds a worker. */
export const DAEMON_CLAUDE_WORKER_RUNTIME_CALL_TIMEOUT_MS = 60_000;

export interface ClaudeWorkerRuntimeCustody {
  /** Creates the worker's folder and answers its path. */
  create(runtimeId: string): Promise<string>;
  /** Replaces the named files in the worker's folder. */
  write(
    runtimeId: string,
    files: readonly CoreAgentClaudeWorkerRuntimeFile[],
  ): Promise<void>;
  /** Removes the worker's folder. */
  remove(runtimeId: string): Promise<void>;
}

export interface DaemonClaudeWorkerRuntimeRouteOptions {
  readonly platform?: PlatformOperatingSystem | null;
  readonly reachable: () => boolean;
  readonly daemonDataRoot: () => Promise<string>;
  readonly sameDataRoot: (daemonRoot: string) => Promise<boolean>;
  /** Sends one validated call on main's route session. */
  readonly send: (call: ClaudeWorkerRuntimeCall) => Promise<unknown>;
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
          `${NOT_PREPARED} The background service didn't answer in time.`,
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

export function createDaemonClaudeWorkerRuntimeRoute(
  options: DaemonClaudeWorkerRuntimeRouteOptions,
): ClaudeWorkerRuntimeCustody {
  const platform =
    options.platform === undefined ? hostPlatform() : options.platform;

  const call = async <P, R extends z.ZodType>(
    operation: Operation,
    params: unknown,
    paramsSchema: z.ZodType<P>,
    toCall: (parsed: P) => ClaudeWorkerRuntimeCall,
    resultSchema: R,
  ): Promise<z.output<R>> => {
    if (platform === null || !DAEMON_CLAUDE_WORKER_RUNTIME_PLATFORMS[platform])
      throw new CanopyOperationError({
        kind: 'capability_unavailable',
        message: `${NOT_PREPARED} This device doesn't support the background service.`,
        retry: { kind: 'never' },
      });
    if (!options.reachable())
      throw unavailable(
        `${NOT_PREPARED} The background service isn't running.`,
      );
    // Bounded and typed before any send: a worker id and relative names only.
    const parsed = paramsSchema.safeParse(params);
    if (!parsed.success)
      throw new CanopyOperationError(
        {
          kind: 'invalid_argument',
          message: `${NOT_PREPARED} Its files must be named inside its folder and fit the size limit.`,
          retry: { kind: 'never' },
        },
        parsed.error,
      );
    // A wrong data root says so before the send; the route session checks it
    // again, bounded, with the send.
    const sameRoot = await withinCallBound(
      options.daemonDataRoot().then(options.sameDataRoot),
      AbortSignal.timeout(DAEMON_CLAUDE_WORKER_RUNTIME_CALL_TIMEOUT_MS),
    ).catch((error: unknown) => {
      throw error instanceof CanopyOperationError
        ? error
        : unavailable(
            `${NOT_PREPARED} The background service's data folder couldn't be checked.`,
            error,
          );
    });
    if (!sameRoot)
      throw unavailable(
        `${NOT_PREPARED} Quit and reopen the app so the background service uses this data folder.`,
      );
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
          `${NOT_PREPARED} The background service's reply couldn't be read.`,
          error,
        );
      });
    const result = resultSchema.safeParse(answer);
    if (!result.success)
      throw unavailable(
        `${NOT_PREPARED} The background service's reply couldn't be read.`,
      );
    return result.data;
  };

  return {
    create: async (runtimeId) =>
      (
        await call(
          OPERATIONS.create,
          { runtimeId },
          CoreAgentClaudeWorkerRuntimeCreateParamsSchema,
          (params) => ({ operation: OPERATIONS.create, params }),
          CoreAgentClaudeWorkerRuntimeCreateResultSchema,
        )
      ).runtimeDir,
    write: async (runtimeId, files) => {
      await call(
        OPERATIONS.write,
        { runtimeId, files },
        CoreAgentClaudeWorkerRuntimeWriteParamsSchema,
        (params) => ({ operation: OPERATIONS.write, params }),
        CoreAgentClaudeWorkerRuntimeWriteResultSchema,
      );
    },
    remove: async (runtimeId) => {
      await call(
        OPERATIONS.remove,
        { runtimeId },
        CoreAgentClaudeWorkerRuntimeRemoveParamsSchema,
        (params) => ({ operation: OPERATIONS.remove, params }),
        CoreAgentClaudeWorkerRuntimeRemoveResultSchema,
      );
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
export function claudeWorkerRuntimeSender(
  host: Omit<
    ElectronDaemonRouteSessionOptions<ElectronDaemonClient>,
    'operations' | 'clientInstanceId' | 'grants' | 'unavailable' | 'notOffered'
  >,
): DaemonClaudeWorkerRuntimeRouteOptions['send'] {
  const sessions = createElectronDaemonRouteSessions<ElectronDaemonClient>({
    rpcTimeoutMs: DAEMON_CLAUDE_WORKER_RUNTIME_CALL_TIMEOUT_MS,
    ...host,
    operations: Object.values(OPERATIONS),
    clientInstanceId: 'electron-main:claude-worker-runtime',
    grants: [CORE_AGENT_CLAUDE_WORKER_RUNTIME_GRANTS.host],
    unavailable: (busy) =>
      unavailable(
        `${NOT_PREPARED} The background service isn't available now.`,
        busy,
      ),
    notOffered: () =>
      new CanopyOperationError({
        kind: 'capability_unavailable',
        message: `${NOT_PREPARED} The background service is from an older version. Quit and reopen the app.`,
        retry: { kind: 'never' },
      }),
  });
  return async (call) => {
    const deadline = AbortSignal.timeout(
      DAEMON_CLAUDE_WORKER_RUNTIME_CALL_TIMEOUT_MS,
    );
    for (;;) {
      try {
        return await sessions.run(
          call.operation,
          (session, options): Promise<unknown> => {
            switch (call.operation) {
              case OPERATIONS.create:
                return session.instruction(CREATE, call.params, options);
              case OPERATIONS.write:
                return session.instruction(WRITE, call.params, options);
              case OPERATIONS.remove:
                return session.instruction(REMOVE, call.params, options);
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

let route: ClaudeWorkerRuntimeCustody | undefined;

/** The production route, behind the Claude worker host port. */
export function getDaemonClaudeWorkerRuntime(): ClaudeWorkerRuntimeCustody {
  route ??= createDaemonClaudeWorkerRuntimeRoute({
    reachable: () => !getElectronDaemonHealth().isLatched(),
    daemonDataRoot: async () =>
      (await getElectronDaemonFilesContext()).canonicalDataRoot,
    sameDataRoot: (daemonRoot) => isSameDataRoot(daemonRoot, getDataDir()),
    send: claudeWorkerRuntimeSender({
      selected: () => true,
      connections: getElectronDaemonConnections,
      filesContext: getElectronDaemonFilesContext,
      sameDataRoot: (root) => isSameDataRoot(root, getDataDir()),
      // A folder call has no in-process fallback to note.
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
