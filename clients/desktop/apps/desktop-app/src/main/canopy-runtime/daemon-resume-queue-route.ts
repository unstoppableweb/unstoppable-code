import { hostPlatformOperatingSystem } from '@canopy/core-platform';
import {
  CanopyOperationError,
  type PlatformOperatingSystem,
} from '@canopy/core-runtime';
import {
  CORE_AGENT_RESUME_QUEUE_GRANTS,
  CORE_AGENT_RESUME_QUEUE_INSTRUCTION_DEFINITIONS,
  CORE_AGENT_RESUME_QUEUE_OPERATIONS,
} from '@canopy/protocol/canopy-core';
import type {
  ResumeQueueItem,
  ResumeQueueSnapshot,
} from '@canopy/desktop-shared/types';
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
 * The resume queue on core-daemon, its single writer (CAN-9909, CAN-4708,
 * CAN-9908). Electron main's services/resume-queue-storage.ts and
 * services/resume-queue-host.ts send every load, save, snapshot read, and
 * enqueue here, as the launching desktop's proven peer: chat and pipeline IDs,
 * never a path. Fails closed, typed: every refusal is a CanopyOperationError,
 * never a file fallback.
 */

type Definitions = typeof CORE_AGENT_RESUME_QUEUE_INSTRUCTION_DEFINITIONS;
export type ResumeQueueOperation = keyof Definitions;

/** One call, its params typed by its operation. */
export type ResumeQueueCall = {
  [N in ResumeQueueOperation]: {
    readonly operation: N;
    readonly params: z.input<Definitions[N]['params']>;
  };
}[ResumeQueueOperation];

export interface ResumeQueueDaemonEnqueueParams {
  readonly items: readonly ResumeQueueItem[];
  readonly automatic?: boolean;
  readonly admissionBlocked?: boolean;
  readonly dispatchingId?: string;
}

/** Route input before schema validation; accepts desktop's ResumeQueue types. */
export type ResumeQueueRouteCall =
  | {
      readonly operation: 'core.agent.usageLimit.resumeQueue.load';
      readonly params: Record<string, never>;
    }
  | {
      readonly operation: 'core.agent.usageLimit.resumeQueue.save';
      readonly params: { readonly snapshot: ResumeQueueSnapshot };
    }
  | {
      readonly operation: 'core.agent.usageLimit.resumeQueue.get';
      readonly params: Record<string, never>;
    }
  | {
      readonly operation: 'core.agent.usageLimit.resumeQueue.enqueue';
      readonly params: ResumeQueueDaemonEnqueueParams;
    };

/** Every desktop platform routes; Windows main is its daemon's proven peer. */
export const DAEMON_RESUME_QUEUE_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = { darwin: true, linux: true, win32: true };

/** A cold daemon start fits inside it; a stalled one never holds a caller. */
export const DAEMON_RESUME_QUEUE_CALL_TIMEOUT_MS = 30_000;

const NOT_SAVED = "Couldn't update the resume queue.";

function unavailable(message: string, cause?: unknown): CanopyOperationError {
  return new CanopyOperationError(
    {
      kind: 'unavailable',
      code: 'core.agent.usageLimit.unavailable',
      message,
      retry: { kind: 'same_request', delayMs: 1_000 },
    },
    cause,
  );
}

function hostPlatform(): PlatformOperatingSystem | null {
  try {
    return hostPlatformOperatingSystem();
  } catch {
    return null;
  }
}

export interface DaemonResumeQueueRouteOptions {
  readonly platform?: PlatformOperatingSystem | null;
  readonly reachable: () => boolean;
  /** Sends one validated call on main's route session. */
  readonly send: (call: ResumeQueueCall) => Promise<unknown>;
}

function invalidArgument(cause: unknown): CanopyOperationError {
  return new CanopyOperationError(
    {
      kind: 'invalid_argument',
      message: `${NOT_SAVED} The resume queue payload is outside the allowed limits.`,
      retry: { kind: 'never' },
    },
    cause,
  );
}

/** Checks a call before any send; the caller validates the reply. */
export function createDaemonResumeQueueRoute(
  options: DaemonResumeQueueRouteOptions,
): (call: ResumeQueueRouteCall) => Promise<unknown> {
  const platform =
    options.platform === undefined ? hostPlatform() : options.platform;
  return async (call) => {
    if (platform === null || !DAEMON_RESUME_QUEUE_PLATFORMS[platform])
      throw new CanopyOperationError({
        kind: 'capability_unavailable',
        message: `${NOT_SAVED} This device doesn't support the background service.`,
        retry: { kind: 'never' },
      });
    if (!options.reachable())
      throw unavailable(`${NOT_SAVED} The background service isn't running.`);
    switch (call.operation) {
      case 'core.agent.usageLimit.resumeQueue.load': {
        const parsed = CORE_AGENT_RESUME_QUEUE_INSTRUCTION_DEFINITIONS[
          'core.agent.usageLimit.resumeQueue.load'
        ].params.safeParse(call.params);
        if (!parsed.success) throw invalidArgument(parsed.error);
        return options.send({
          operation: 'core.agent.usageLimit.resumeQueue.load',
          params: parsed.data,
        });
      }
      case 'core.agent.usageLimit.resumeQueue.save': {
        const parsed = CORE_AGENT_RESUME_QUEUE_INSTRUCTION_DEFINITIONS[
          'core.agent.usageLimit.resumeQueue.save'
        ].params.safeParse(call.params);
        if (!parsed.success) throw invalidArgument(parsed.error);
        return options.send({
          operation: 'core.agent.usageLimit.resumeQueue.save',
          params: parsed.data,
        });
      }
      case 'core.agent.usageLimit.resumeQueue.get': {
        const parsed = CORE_AGENT_RESUME_QUEUE_INSTRUCTION_DEFINITIONS[
          'core.agent.usageLimit.resumeQueue.get'
        ].params.safeParse(call.params);
        if (!parsed.success) throw invalidArgument(parsed.error);
        return options.send({
          operation: 'core.agent.usageLimit.resumeQueue.get',
          params: parsed.data,
        });
      }
      case 'core.agent.usageLimit.resumeQueue.enqueue': {
        const parsed = CORE_AGENT_RESUME_QUEUE_INSTRUCTION_DEFINITIONS[
          'core.agent.usageLimit.resumeQueue.enqueue'
        ].params.safeParse(call.params);
        if (!parsed.success) throw invalidArgument(parsed.error);
        return options.send({
          operation: 'core.agent.usageLimit.resumeQueue.enqueue',
          params: parsed.data,
        });
      }
    }
  };
}

/** Main's shared-lane route session; the daemon refuses a late call. */
export function resumeQueueSender(
  host: Omit<
    ElectronDaemonRouteSessionOptions<ElectronDaemonClient>,
    'operations' | 'clientInstanceId' | 'grants' | 'unavailable' | 'notOffered'
  >,
): (call: ResumeQueueCall) => Promise<unknown> {
  const sessions = createElectronDaemonRouteSessions<ElectronDaemonClient>({
    rpcTimeoutMs: DAEMON_RESUME_QUEUE_CALL_TIMEOUT_MS,
    ...host,
    operations: [...CORE_AGENT_RESUME_QUEUE_OPERATIONS],
    clientInstanceId: 'electron-main:resume-queue',
    grants: [CORE_AGENT_RESUME_QUEUE_GRANTS.host],
    unavailable: (busy) =>
      unavailable(
        `${NOT_SAVED} The background service isn't available now.`,
        busy,
      ),
    notOffered: () =>
      new CanopyOperationError({
        kind: 'capability_unavailable',
        message: `${NOT_SAVED} The background service is from an older version. Quit and reopen the app.`,
        retry: { kind: 'never' },
      }),
  });
  return async (call) => {
    const deadline = AbortSignal.timeout(DAEMON_RESUME_QUEUE_CALL_TIMEOUT_MS);
    for (;;) {
      try {
        return await sessions.run(
          call.operation,
          (session, options): Promise<unknown> => {
            switch (call.operation) {
              case 'core.agent.usageLimit.resumeQueue.load':
                return session.instruction(
                  'core.agent.usageLimit.resumeQueue.load',
                  call.params,
                  options,
                );
              case 'core.agent.usageLimit.resumeQueue.save':
                return session.instruction(
                  'core.agent.usageLimit.resumeQueue.save',
                  call.params,
                  options,
                );
              case 'core.agent.usageLimit.resumeQueue.get':
                return session.instruction(
                  'core.agent.usageLimit.resumeQueue.get',
                  call.params,
                  options,
                );
              case 'core.agent.usageLimit.resumeQueue.enqueue':
                return session.instruction(
                  'core.agent.usageLimit.resumeQueue.enqueue',
                  call.params,
                  options,
                );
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

let route: ((call: ResumeQueueRouteCall) => Promise<unknown>) | undefined;

/**
 * Sends one resume-queue call to core-daemon. The reply is unchecked here;
 * each caller parses it with its operation's result schema.
 */
export function sendResumeQueueCall(
  call: ResumeQueueRouteCall,
): Promise<unknown> {
  route ??= createDaemonResumeQueueRoute({
    reachable: () => !getElectronDaemonHealth().isLatched(),
    send: resumeQueueSender({
      selected: () => true,
      connections: getElectronDaemonConnections,
      filesContext: getElectronDaemonFilesContext,
      sameDataRoot: (root) => isSameDataRoot(root, getDataDir()),
      // Resume queue storage has no in-process fallback to note.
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
  return route(call);
}
