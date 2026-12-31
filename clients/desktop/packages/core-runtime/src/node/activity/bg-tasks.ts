import { createHash } from 'node:crypto';
import type { FileHandle } from 'node:fs/promises';
import {
  CORE_ACTIVITY_GRANTS,
  CORE_ACTIVITY_INSTRUCTION_DEFINITIONS,
  CORE_ACTIVITY_QUERY_DEFINITIONS,
  CORE_ACTIVITY_STREAM_DEFINITIONS,
  type CanopyGrantName,
  type CoreActivityBgProcessStopOutcome,
  type CoreActivityBgProcessStopParams,
  type CoreActivityBgTasksHostRequestRespondParams,
  type CoreActivityLiveBgTasksListParams,
  type CoreActivityTaskOutputReadParams,
  type CoreActivityTaskOutputReadResult,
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
import { openConfinedOutputFile } from '../worktree/activity-full-output';
import {
  activityBgTasksHostUnavailableError,
  createCoreActivityBgTasksHostBridge,
  type CoreActivityBgTasksHostBridge,
  type CoreActivityBgTasksHostPort,
} from './bg-tasks-host-bridge';

const TAIL_BYTES = 256 * 1024;
const TAIL_LINES = 2_000;
const DELTA_BYTES = 64 * 1024;
const DELTA_LINES = 500;
const SAFE_TASK_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

/** Grants issued exclusively to the launching desktop's proven peer. */
export const CORE_ACTIVITY_CALLER_GRANTS = [
  CORE_ACTIVITY_GRANTS.read,
  CORE_ACTIVITY_GRANTS.write,
] as const;

/**
 * The daemon's live background-task host operations (CAN-9912): the three
 * activity-panel controls and the reverse bridge to the agent session host.
 */
export const CORE_ACTIVITY_BG_TASKS_OPERATIONS = [
  'core.activity.bgProcess.stop',
  'core.activity.liveBgTasks.list',
  'core.activity.taskOutput.read',
  'core.activity.bgTasks.hostRequests',
  'core.activity.bgTasks.hostRequest.respond',
] as const;

export interface DaemonTaskOutputSlice {
  lines: string[];
  nextOffset: number;
  reset: boolean;
  truncated: boolean;
  atEnd: boolean;
  wholeLines: boolean;
  generation: string;
}

export interface CoreActivityRecordedTaskOutput {
  readonly outputFile: string;
  readonly live: boolean;
}

/**
 * The agent session host the daemon's activity host asks for live-task state
 * and the stop effect: Electron main over the reverse bridge today, the
 * daemon's own session runtime once #12932 moves agent sessions.
 */
export type CoreActivityBgTasksHost = CoreActivityBgTasksHostPort;

function generationOf(path: string, dev: number, ino: number): string {
  return createHash('sha256')
    .update(`${path}\0${dev}\0${ino}`)
    .digest('hex')
    .slice(0, 16);
}

async function readAt(
  file: FileHandle,
  position: number,
  length: number,
): Promise<Buffer> {
  const buffer = Buffer.alloc(Math.max(0, length));
  const { bytesRead } = await file.read(buffer, 0, buffer.length, position);
  return buffer.subarray(0, bytesRead);
}

function takeLines(
  data: Buffer,
  maxLines: number,
  final: boolean,
): { lines: string[]; consumed: number } {
  const lines: string[] = [];
  let consumed = 0;
  while (lines.length < maxLines) {
    const end = data.indexOf(0x0a, consumed);
    if (end < 0) break;
    lines.push(data.toString('utf8', consumed, end).replace(/\r$/, ''));
    consumed = end + 1;
  }
  if (final && lines.length < maxLines && consumed < data.length) {
    lines.push(data.toString('utf8', consumed).replace(/\r$/, ''));
    consumed = data.length;
  }
  return { lines, consumed };
}

function cutAtEnd(data: Buffer, consumed: number, more: boolean): boolean {
  return more && consumed === data.length && data[data.length - 1] !== 0x0a;
}

/**
 * Portable confined by-id task output reader (CAN-8752 / CAN-9912), shared
 * with `openConfinedOutputFile`.
 */
export async function readDaemonTaskOutputFile(
  outputFile: string,
  fromOffset: number | undefined,
  final: boolean,
  options: {
    readonly os: PlatformOperatingSystem | null;
    readonly extraRoots?: readonly string[];
    readonly holdLastLine?: boolean;
    readonly fromGeneration?: string;
  },
): Promise<DaemonTaskOutputSlice | null> {
  const holdLastLine = options.holdLastLine === true;
  const lastLine = final && !holdLastLine;
  const settled = (rest: Buffer, more: boolean): boolean =>
    !more &&
    (rest.length === 0 || (final && holdLastLine && !rest.includes(0x0a)));

  const opened = await openConfinedOutputFile(outputFile, {
    os: options.os,
    extraRoots: options.extraRoots ?? [],
  });
  if (opened === null) return null;
  const { file, resolved, size } = opened;
  try {
    const generation = generationOf(resolved, opened.dev, opened.ino);
    const reset =
      fromOffset !== undefined &&
      (fromOffset > size ||
        (options.fromGeneration !== undefined &&
          options.fromGeneration !== generation));
    if (fromOffset === undefined || reset) {
      const start = Math.max(0, size - TAIL_BYTES);
      const lead = start > 0 ? 1 : 0;
      const length = size - start;
      const read = await readAt(file, start - lead, lead + length + 1);
      const data = read.subarray(lead, lead + length);
      const more = read.length > lead + length;
      const before = lead === 0 ? 0x0a : read[0];
      const first = data.indexOf(0x0a) + 1;
      const skip =
        before !== 0x0a && first > 0 && data.indexOf(0x0a, first) >= 0
          ? first
          : 0;
      const tail = takeLines(data.subarray(skip), Infinity, lastLine && !more);
      const nextOffset = start + skip + tail.consumed;
      return {
        lines: tail.lines.slice(-TAIL_LINES),
        nextOffset,
        reset,
        truncated: start + skip > 0 || tail.lines.length > TAIL_LINES,
        atEnd: settled(data.subarray(skip + tail.consumed), more),
        wholeLines:
          (before === 0x0a || skip > 0) &&
          !cutAtEnd(data, skip + tail.consumed, more),
        generation,
      };
    }

    const lead = fromOffset > 0 ? 1 : 0;
    const read = await readAt(file, fromOffset - lead, lead + DELTA_BYTES + 1);
    const data = read.subarray(lead, lead + DELTA_BYTES);
    const more = read.length > lead + DELTA_BYTES;
    let wholeLines = lead === 0 || read[0] === 0x0a;
    let { lines, consumed } = takeLines(data, DELTA_LINES, lastLine && !more);
    if (consumed === 0 && data.length === DELTA_BYTES) {
      let cut = data.length - 1;
      while (cut > data.length - 4 && ((data[cut] ?? 0) & 0xc0) === 0x80) cut--;
      const first = data[cut] ?? 0;
      const width =
        first >= 0xf0 ? 4 : first >= 0xe0 ? 3 : first >= 0xc0 ? 2 : 1;
      consumed = cut + width > data.length ? cut : data.length;
      lines = [data.toString('utf8', 0, consumed)];
      wholeLines = false;
    }
    const nextOffset = fromOffset + consumed;
    if (cutAtEnd(data, consumed, more)) wholeLines = false;
    const atEnd = settled(data.subarray(consumed), more);
    return {
      lines,
      nextOffset,
      reset,
      truncated: !atEnd && (lines.length >= DELTA_LINES || more),
      atEnd,
      wholeLines,
      generation,
    };
  } finally {
    await file.close();
  }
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
      message: 'Activity background task operations are limited to desktop.',
      retry: { kind: 'never' },
    });
  }
}

export interface CoreActivityBgTasksModuleOptions {
  /**
   * An in-process agent session host. When it answers `undefined`, the
   * module serves through its reverse host-request bridge.
   */
  readonly getHost: () => CoreActivityBgTasksHost | undefined;
  readonly os: PlatformOperatingSystem | null;
  readonly hostBridge?: CoreActivityBgTasksHostBridge;
}

function stopKeyOf(params: CoreActivityBgProcessStopParams): string {
  return JSON.stringify([
    params.projectId,
    params.worktreeId,
    params.chatId,
    params.taskId,
  ]);
}

/**
 * RuntimeModule for the daemon's live background-task host (CAN-9912):
 * `core.activity.bgProcess.stop`, `core.activity.liveBgTasks.list`,
 * `core.activity.taskOutput.read`, and the peer-bound
 * `core.activity.bgTasks.hostRequests` / `.hostRequest.respond` bridge to the
 * agent session host. The daemon owns admission, ids, the confined output
 * read and paging, and coalesces concurrent stops of one task.
 */
export function createCoreActivityBgTasksModule(
  options: CoreActivityBgTasksModuleOptions,
): RuntimeModule {
  const hostBridge =
    options.hostBridge ?? createCoreActivityBgTasksHostBridge();
  const resolveHost = (): CoreActivityBgTasksHost => {
    const host = options.getHost();
    if (host) return host;
    if (!hostBridge.hasSubscriber())
      throw activityBgTasksHostUnavailableError();
    return hostBridge.port;
  };
  const stopsInFlight = new Map<
    string,
    Promise<CoreActivityBgProcessStopOutcome>
  >();

  return defineRuntimeModule({
    name: 'core.activity.bgTasks',
    plane: 'core',
    definitions: {
      queries: CORE_ACTIVITY_QUERY_DEFINITIONS,
      instructions: {
        'core.activity.bgProcess.stop':
          CORE_ACTIVITY_INSTRUCTION_DEFINITIONS['core.activity.bgProcess.stop'],
        'core.activity.bgTasks.hostRequest.respond':
          CORE_ACTIVITY_INSTRUCTION_DEFINITIONS[
            'core.activity.bgTasks.hostRequest.respond'
          ],
      },
      streams: {
        'core.activity.bgTasks.hostRequests':
          CORE_ACTIVITY_STREAM_DEFINITIONS[
            'core.activity.bgTasks.hostRequests'
          ],
      },
    },
    handlers: {
      queries: {
        'core.activity.liveBgTasks.list': async (
          params: CoreActivityLiveBgTasksListParams,
          context: CanopyHandlerContext,
        ) => {
          assertDesktopPeer(context, CORE_ACTIVITY_GRANTS.read);
          if (!isValidId(params.projectId))
            throw invalidArgument('Invalid projectId');
          if (!isValidId(params.worktreeId))
            throw invalidArgument('Invalid worktreeId');
          const host = resolveHost();
          return {
            chats: await host.getLiveBackgroundTaskSnapshot(
              params.projectId,
              params.worktreeId,
              context.signal,
            ),
          };
        },
        'core.activity.taskOutput.read': async (
          params: CoreActivityTaskOutputReadParams,
          context: CanopyHandlerContext,
        ): Promise<CoreActivityTaskOutputReadResult> => {
          assertDesktopPeer(context, CORE_ACTIVITY_GRANTS.read);
          if (!isValidId(params.projectId))
            throw invalidArgument('Invalid projectId');
          if (!isValidId(params.worktreeId))
            throw invalidArgument('Invalid worktreeId');
          if (!isValidId(params.chatId))
            throw invalidArgument('Invalid chatId');
          if (!SAFE_TASK_ID_RE.test(params.taskId))
            throw invalidArgument('Invalid taskId');
          const host = resolveHost();
          const recorded = await host.getRecordedTaskOutput(
            params.projectId,
            params.worktreeId,
            params.chatId,
            params.taskId,
            context.signal,
          );
          if (!recorded) return { status: 'not_found' };
          const requireWholeLines = params.requireWholeLines === true;
          const slice = await readDaemonTaskOutputFile(
            recorded.outputFile,
            params.fromOffset,
            !recorded.live,
            {
              os: options.os,
              holdLastLine: requireWholeLines,
              ...(params.generation !== undefined
                ? { fromGeneration: params.generation }
                : {}),
            },
          ).catch(() => null);
          if (!slice) return { status: 'not_found' };
          if (requireWholeLines && !slice.wholeLines) {
            return { status: 'not_found' };
          }
          return {
            status: 'ok',
            lines: slice.lines,
            nextOffset: slice.nextOffset,
            reset: slice.reset,
            truncated: slice.truncated,
            done: !recorded.live && slice.atEnd,
            generation: slice.generation,
          };
        },
      },
      instructions: {
        'core.activity.bgProcess.stop': async (
          params: CoreActivityBgProcessStopParams,
          context: CanopyHandlerContext,
        ) => {
          assertDesktopPeer(context, CORE_ACTIVITY_GRANTS.write);
          if (!isValidId(params.projectId))
            throw invalidArgument('Invalid projectId');
          if (!isValidId(params.worktreeId))
            throw invalidArgument('Invalid worktreeId');
          if (!isValidId(params.chatId))
            throw invalidArgument('Invalid chatId');
          if (!SAFE_TASK_ID_RE.test(params.taskId))
            throw invalidArgument('Invalid taskId');
          const host = resolveHost();
          // A second stop of the same task while the first is in flight
          // shares its outcome instead of stopping the process twice.
          const key = stopKeyOf(params);
          let stopping = stopsInFlight.get(key);
          if (!stopping) {
            stopping = Promise.resolve()
              .then(() =>
                host.stopTaskForSession(
                  params.projectId,
                  params.worktreeId,
                  params.chatId,
                  params.taskId,
                ),
              )
              .finally(() => {
                stopsInFlight.delete(key);
              });
            stopsInFlight.set(key, stopping);
          }
          return { outcome: await stopping };
        },
        'core.activity.bgTasks.hostRequest.respond': (
          params: CoreActivityBgTasksHostRequestRespondParams,
          context: CanopyHandlerContext,
        ) => {
          assertDesktopPeer(context, CORE_ACTIVITY_GRANTS.write);
          return Promise.resolve(
            hostBridge.respond(
              context.caller.clientInstanceId,
              params.requestId,
              params.outcome,
            ),
          );
        },
      },
      streams: {
        'core.activity.bgTasks.hostRequests': (_params, context, sink) => {
          assertDesktopPeer(context, CORE_ACTIVITY_GRANTS.write);
          return Promise.resolve(
            hostBridge.subscribe(context.caller.clientInstanceId, (item) =>
              sink.emit(item),
            ),
          );
        },
      },
    },
  });
}
