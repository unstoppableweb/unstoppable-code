import {
  CORE_ACTIVITY_GRANTS,
  CORE_ACTIVITY_INSTRUCTION_DEFINITIONS,
  CORE_ACTIVITY_STREAM_DEFINITIONS,
  type CanopyGrantName,
  type CoreActivityOutputPollingEventsItem,
  type CoreActivityOutputPollingStartParams,
  type CoreActivityOutputPollingStopParams,
} from '@canopy/protocol/canopy-core';
import {
  defineRuntimeModule,
  type RuntimeModule,
} from '../../kernel/runtime-profile-graph';
import type { PlatformOperatingSystem } from '../../platform/platform-services';
import { isDesktopPeerCaller } from '../../runtime/dispatch-tag-scope';
import { CanopyOperationError } from '../../runtime/errors';
import type { CanopyHandlerContext } from '../../runtime/types';
import { isValidId } from '../identifiers';
import {
  ActivityOutputPathError,
  openOutputFileForRead,
  resolveActivityOutputPath,
} from '../worktree/activity-full-output';

const DEFAULT_POLL_INTERVAL_MS = 1_500;
const FINAL_FLUSH_TIMEOUT_MS = 1_000;
const OUTPUT_CHUNK_BYTES = 64 * 1024;
const MAX_OUTPUT_BYTES_PER_POLL = 512 * 1024;
const SAFE_TASK_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

/** Output-polling operations served on core-daemon (CAN-9912). */
export const CORE_ACTIVITY_OUTPUT_POLLING_OPERATIONS = [
  'core.activity.outputPolling.start',
  'core.activity.outputPolling.stop',
  'core.activity.outputPolling.events',
] as const;

export type ActivityOutputPollingListener = (
  event: CoreActivityOutputPollingEventsItem,
) => void;

export interface DaemonActivityOutputPollerOptions {
  readonly os: PlatformOperatingSystem | null;
  readonly pollIntervalMs?: number;
  readonly finalFlushTimeoutMs?: number;
  readonly openOutputFile?: typeof openOutputFileForRead;
}

interface PollerState {
  key: string;
  sessionKey: string;
  projectId: string;
  worktreeId: string;
  chatId: string;
  taskId: string;
  outputFile: string;
  readPath: string;
  lastOffset: number;
  partialLine: string;
  stopped: boolean;
  inFlightPoll: Promise<boolean> | null;
  intervalId: ReturnType<typeof setInterval>;
}

function createSessionKey(
  projectId: string,
  worktreeId: string,
  chatId: string,
): string {
  return `${projectId}/${worktreeId}/${chatId}`;
}

function createPollerKey(sessionKey: string, taskId: string): string {
  return `${sessionKey}/${taskId}`;
}

function invalidArgument(message: string): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'invalid_argument',
    message,
    retry: { kind: 'never' },
  });
}

function assertDesktopPeer(
  context: CanopyHandlerContext,
  grant: CanopyGrantName,
): void {
  if (
    !isDesktopPeerCaller(context.caller) ||
    !context.caller.grants.includes(grant)
  ) {
    throw new CanopyOperationError({
      kind: 'permission_denied',
      message: 'Activity output polling is limited to the launching desktop.',
      retry: { kind: 'never' },
    });
  }
}

function assertIds(params: {
  readonly projectId: string;
  readonly worktreeId: string;
  readonly chatId: string;
  readonly taskId?: string;
}): void {
  if (!isValidId(params.projectId)) throw invalidArgument('Invalid projectId');
  if (!isValidId(params.worktreeId))
    throw invalidArgument('Invalid worktreeId');
  if (!isValidId(params.chatId)) throw invalidArgument('Invalid chatId');
  if (params.taskId !== undefined && !SAFE_TASK_ID_RE.test(params.taskId)) {
    throw invalidArgument(
      'Invalid taskId: must be alphanumeric with hyphens, dots, or underscores',
    );
  }
}

/**
 * Daemon-hosted confined poller for background task output files (CAN-9912).
 * Only opens files confined beneath this host's own temp folders; never
 * accepts caller-supplied output roots.
 */
export class DaemonActivityOutputPoller {
  private readonly pollers = new Map<string, PollerState>();
  private readonly listeners = new Set<ActivityOutputPollingListener>();
  private readonly os: PlatformOperatingSystem | null;
  private readonly pollIntervalMs: number;
  private readonly finalFlushTimeoutMs: number;
  private readonly openOutputFile: typeof openOutputFileForRead;

  constructor(options: DaemonActivityOutputPollerOptions) {
    this.os = options.os;
    this.pollIntervalMs = options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
    this.finalFlushTimeoutMs =
      options.finalFlushTimeoutMs ?? FINAL_FLUSH_TIMEOUT_MS;
    this.openOutputFile = options.openOutputFile ?? openOutputFileForRead;
  }

  subscribe(listener: ActivityOutputPollingListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private emit(event: CoreActivityOutputPollingEventsItem): void {
    for (const listener of Array.from(this.listeners)) {
      try {
        listener(event);
      } catch {
        // One subscriber failing never drops output for other listeners.
      }
    }
  }

  private async readOutputDelta(
    state: PollerState,
  ): Promise<{ chunks: string[]; hasUnreadBytes: boolean }> {
    const opened = await this.openOutputFile(state.readPath, {
      os: this.os,
      extraRoots: [],
    });
    if (opened === null) return { chunks: [], hasUnreadBytes: false };
    const { file, size } = opened;
    try {
      if (size < state.lastOffset) {
        state.lastOffset = 0;
        state.partialLine = '';
      }
      if (size === state.lastOffset) {
        return { chunks: [], hasUnreadBytes: false };
      }

      const chunks: string[] = [];
      let remainingBytes = Math.min(
        size - state.lastOffset,
        MAX_OUTPUT_BYTES_PER_POLL,
      );

      while (remainingBytes > 0) {
        const length = Math.min(remainingBytes, OUTPUT_CHUNK_BYTES);
        const buffer = Buffer.alloc(length);
        const result = await file.read(buffer, 0, length, state.lastOffset);
        if (result.bytesRead === 0) break;
        state.lastOffset += result.bytesRead;
        remainingBytes -= result.bytesRead;
        chunks.push(buffer.subarray(0, result.bytesRead).toString('utf8'));
      }

      return {
        chunks,
        hasUnreadBytes: state.lastOffset < size,
      };
    } finally {
      await file.close();
    }
  }

  private async readAndEmitOutput(state: PollerState): Promise<boolean> {
    try {
      const { chunks, hasUnreadBytes } = await this.readOutputDelta(state);
      if (state.stopped || chunks.length === 0) return hasUnreadBytes;

      for (const chunk of chunks) {
        const normalized = (state.partialLine + chunk).replace(/\r\n/g, '\n');
        const parts = normalized.split('\n');
        // Keep the trailing unfinished fragment buffered across polls (CAN-9024).
        state.partialLine = parts.pop() ?? '';
        if (parts.length === 0) continue;

        this.emit({
          projectId: state.projectId,
          worktreeId: state.worktreeId,
          chatId: state.chatId,
          taskId: state.taskId,
          outputFile: state.outputFile,
          lines: parts,
        });
      }
      return hasUnreadBytes;
    } catch {
      return false;
    }
  }

  private emitPartialLine(state: PollerState): void {
    if (state.stopped || state.partialLine.length === 0) return;
    const line = state.partialLine;
    state.partialLine = '';
    this.emit({
      projectId: state.projectId,
      worktreeId: state.worktreeId,
      chatId: state.chatId,
      taskId: state.taskId,
      outputFile: state.outputFile,
      lines: [line],
    });
  }

  private pollOutput(state: PollerState): Promise<boolean> {
    if (state.stopped) return Promise.resolve(false);
    const inFlight = state.inFlightPoll;
    if (inFlight) return inFlight;

    const run = this.readAndEmitOutput(state).then(
      (hasUnreadBytes) => {
        state.inFlightPoll = null;
        return hasUnreadBytes;
      },
      () => {
        state.inFlightPoll = null;
        return false;
      },
    );
    state.inFlightPoll = run;
    return run;
  }

  private async drainOutputTail(state: PollerState): Promise<void> {
    let hasUnreadBytes = true;
    while (!state.stopped && hasUnreadBytes) {
      hasUnreadBytes = await this.pollOutput(state);
    }
  }

  private withFlushTimeout(work: Promise<unknown>): Promise<void> {
    return new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, this.finalFlushTimeoutMs);
      const settle = (): void => {
        clearTimeout(timer);
        resolve();
      };
      void work.then(settle, settle);
    });
  }

  async start(params: {
    readonly projectId: string;
    readonly worktreeId: string;
    readonly chatId: string;
    readonly taskId: string;
    readonly outputFile: string;
    readonly displayOutputFile?: string;
  }): Promise<boolean> {
    let resolvedPath: string;
    try {
      resolvedPath = (await resolveActivityOutputPath(params.outputFile, null))
        .path;
    } catch (error) {
      if (error instanceof ActivityOutputPathError) {
        throw invalidArgument(error.message);
      }
      throw invalidArgument('outputFile must be under a temp directory');
    }

    const sessionKey = createSessionKey(
      params.projectId,
      params.worktreeId,
      params.chatId,
    );
    const key = createPollerKey(sessionKey, params.taskId);
    const displayOutputFile = params.displayOutputFile ?? params.outputFile;
    const existing = this.pollers.get(key);

    if (
      existing &&
      existing.outputFile === displayOutputFile &&
      existing.readPath === resolvedPath
    ) {
      return false;
    }

    if (existing) {
      existing.stopped = true;
      clearInterval(existing.intervalId);
      this.pollers.delete(key);
    }

    const state: PollerState = {
      key,
      sessionKey,
      projectId: params.projectId,
      worktreeId: params.worktreeId,
      chatId: params.chatId,
      taskId: params.taskId,
      outputFile: displayOutputFile,
      readPath: resolvedPath,
      lastOffset: 0,
      partialLine: '',
      stopped: false,
      inFlightPoll: null,
      intervalId: setInterval(() => {
        void this.pollOutput(state);
      }, this.pollIntervalMs),
    };

    this.pollers.set(key, state);
    void this.pollOutput(state);
    return true;
  }

  async stop(params: {
    readonly projectId: string;
    readonly worktreeId: string;
    readonly chatId: string;
    readonly taskId?: string;
    readonly flush?: boolean;
  }): Promise<number> {
    const sessionKey = createSessionKey(
      params.projectId,
      params.worktreeId,
      params.chatId,
    );
    const matching: PollerState[] = [];
    if (params.taskId !== undefined) {
      const state = this.pollers.get(
        createPollerKey(sessionKey, params.taskId),
      );
      if (state) matching.push(state);
    } else {
      for (const state of this.pollers.values()) {
        if (state.sessionKey === sessionKey) matching.push(state);
      }
    }
    if (matching.length === 0) return 0;

    for (const state of matching) {
      clearInterval(state.intervalId);
    }

    if (params.flush === true) {
      try {
        await this.withFlushTimeout(
          Promise.all(
            matching.map(async (state) => {
              await state.inFlightPoll;
              await this.drainOutputTail(state);
              this.emitPartialLine(state);
            }),
          ),
        );
      } finally {
        for (const state of matching) {
          state.stopped = true;
          this.pollers.delete(state.key);
        }
      }
    } else {
      for (const state of matching) {
        state.stopped = true;
        this.pollers.delete(state.key);
      }
    }

    return matching.length;
  }

  stopAll(): void {
    for (const state of Array.from(this.pollers.values())) {
      state.stopped = true;
      clearInterval(state.intervalId);
    }
    this.pollers.clear();
  }
}

export type CoreActivityOutputPollingModuleOptions =
  | {
      readonly poller: DaemonActivityOutputPoller;
      readonly pollerOptions?: never;
    }
  | {
      readonly poller?: undefined;
      readonly pollerOptions: DaemonActivityOutputPollerOptions;
    };

/**
 * RuntimeModule serving `core.activity.outputPolling.{start,stop,events}` on
 * core-daemon (CAN-9912).
 */
export function createCoreActivityOutputPollingModule(
  options: CoreActivityOutputPollingModuleOptions,
): RuntimeModule {
  const poller =
    options.poller ?? new DaemonActivityOutputPoller(options.pollerOptions);

  return defineRuntimeModule({
    name: 'core.activity.outputPolling',
    plane: 'core',
    definitions: {
      queries: {},
      instructions: {
        'core.activity.outputPolling.start':
          CORE_ACTIVITY_INSTRUCTION_DEFINITIONS[
            'core.activity.outputPolling.start'
          ],
        'core.activity.outputPolling.stop':
          CORE_ACTIVITY_INSTRUCTION_DEFINITIONS[
            'core.activity.outputPolling.stop'
          ],
      },
      streams: {
        'core.activity.outputPolling.events':
          CORE_ACTIVITY_STREAM_DEFINITIONS[
            'core.activity.outputPolling.events'
          ],
      },
    },
    handlers: {
      queries: {},
      instructions: {
        'core.activity.outputPolling.start': async (
          params: CoreActivityOutputPollingStartParams,
          context: CanopyHandlerContext,
        ) => {
          assertDesktopPeer(context, CORE_ACTIVITY_GRANTS.write);
          assertIds(params);
          const started = await poller.start(params);
          return { started };
        },
        'core.activity.outputPolling.stop': async (
          params: CoreActivityOutputPollingStopParams,
          context: CanopyHandlerContext,
        ) => {
          assertDesktopPeer(context, CORE_ACTIVITY_GRANTS.write);
          assertIds(params);
          const stopped = await poller.stop(params);
          return { stopped };
        },
      },
      streams: {
        'core.activity.outputPolling.events': (_params, context, sink) => {
          assertDesktopPeer(context, CORE_ACTIVITY_GRANTS.read);
          const unsubscribe = poller.subscribe((event) => {
            if (sink.emit(event) === null) unsubscribe();
          });
          return Promise.resolve(unsubscribe);
        },
      },
    },
    services: [
      {
        name: 'core.activity.outputPolling',
        plane: 'core',
        start: (): Promise<void> => Promise.resolve(),
        stop: {
          3: (): Promise<void> => {
            poller.stopAll();
            return Promise.resolve();
          },
        },
      },
    ],
  });
}
