import type {
  CanopyHostExecution,
  WorkerScriptExecuteParams,
  WorkerScriptExecuteResult,
  WorkerScriptExecution,
  WorkerScriptExecutionCancelParams,
  WorkerScriptExecutionCancelResult,
  WorkerScriptExecutionOutputItem,
  WorkerScriptExecutionOutputParams,
  WorkerScriptScope,
} from '@canopy/protocol/canopy-core';

import { CanopyOperationError } from '../../../runtime/errors';
import { MAX_SCRIPT_OUTPUT_BYTES } from './process-runner';

export interface RemoteScriptTransport {
  openOutput(
    params: WorkerScriptExecutionOutputParams,
    onFrame: (frame: RemoteScriptOutputFrame) => void,
  ): Promise<{ close(): void }>;
  execute(
    params: WorkerScriptExecuteParams,
    options: {
      readonly idempotencyKey: string;
      readonly execution: CanopyHostExecution;
    },
  ): Promise<WorkerScriptExecuteResult>;
  cancel(
    params: WorkerScriptExecutionCancelParams,
    options: { readonly idempotencyKey: string },
  ): Promise<WorkerScriptExecutionCancelResult>;
  readRun(
    scope: WorkerScriptScope,
    scriptKey: string,
  ): Promise<WorkerScriptExecution | null>;
  isUnreachable(error: unknown): boolean;
}

export type RemoteScriptOutputFrame =
  | { readonly kind: 'item'; readonly item: WorkerScriptExecutionOutputItem }
  | {
      readonly kind: 'end';
      readonly completed?: boolean;
    };

export interface RemoteScriptRelay {
  started(): void;
  lines(lines: string[]): void;
}

export interface RemoteScriptRunRequest {
  readonly params: WorkerScriptExecuteParams;
  readonly execution: CanopyHostExecution;
  readonly signal: AbortSignal;
  readonly relay: RemoteScriptRelay;
  readonly createIdempotencyKey: () => string;
  readonly pollIntervalMs?: number;
  readonly appearanceTimeoutMs?: number;
  readonly drainTimeoutMs?: number;
}

export type RemoteScriptRunOutcome =
  | { readonly kind: 'not-started'; readonly reason: 'unreachable' | 'refused' }
  | {
      readonly kind: 'finished';
      readonly result: WorkerScriptExecuteResult;
      readonly output: string;
    };

export function scriptPlacementUnreachableError(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'failed_precondition',
    code: 'worker.script.placementUnreachable',
    message:
      "The background service stopped answering before this script's outcome was known. It may still be running there; check its output.",
    retry: { kind: 'never' },
  });
}

function settledStatus(
  status: WorkerScriptExecution['status'],
): WorkerScriptExecuteResult['status'] {
  if (status === 'success') return 'success';
  if (status === 'cancelled') return 'cancelled';
  return 'failed';
}

export async function runScriptRemotely(
  transport: RemoteScriptTransport,
  request: RemoteScriptRunRequest,
): Promise<RemoteScriptRunOutcome> {
  const { params, execution, signal, relay, createIdempotencyKey } = request;
  const pollIntervalMs = request.pollIntervalMs ?? 1_000;
  const appearanceTimeoutMs = request.appearanceTimeoutMs ?? 30_000;
  const drainTimeoutMs = request.drainTimeoutMs ?? 2_000;
  const { record, executionId } = params;
  const { workspaceId, worktreeId, authorityId, targetId } = params.scope;
  if (
    record === undefined ||
    workspaceId === undefined ||
    worktreeId === undefined ||
    params.secrets !== undefined
  )
    throw new Error(
      'A remote script run needs a recorded, scoped run without secret bindings.',
    );
  const scope: WorkerScriptScope = {
    workspaceId,
    worktreeId,
    ...(authorityId !== undefined ? { authorityId } : {}),
    ...(targetId !== undefined ? { targetId } : {}),
  };
  const scriptKey = record.script.scriptKey;
  const outcomeUnknown = (error: unknown): boolean =>
    transport.isUnreachable(error) ||
    (error instanceof CanopyOperationError &&
      error.payload.kind === 'deadline_exceeded');

  let output = '';
  let outputBytes = 0;
  let outputFull = false;
  let outputIncomplete = false;
  let anyLine = false;
  let started = false;
  let seen = false;
  let detached = false;
  let onDetached: (() => void) | null = null;
  const collect = (lines: string[]): void => {
    for (const line of lines) {
      if (outputFull) return;
      const piece = anyLine ? `\n${line}` : line;
      const bytes = Buffer.byteLength(piece, 'utf8');
      if (outputBytes + bytes > MAX_SCRIPT_OUTPUT_BYTES) {
        outputFull = true;
        return;
      }
      output += piece;
      outputBytes += bytes;
      anyLine = true;
    }
  };
  const onFrame = (frame: RemoteScriptOutputFrame): void => {
    if (frame.kind === 'end') {
      detached = true;
      if (frame.completed !== true) outputIncomplete = true;
      onDetached?.();
      return;
    }
    const { item } = frame;
    if (item.kind === 'started') {
      seen = true;
      if (started) return;
      started = true;
      relay.started();
    } else if (item.kind === 'lines') {
      if (item.truncated) outputIncomplete = true;
      collect(item.lines);
      relay.lines(item.lines);
    } else {
      outputIncomplete = true;
    }
  };

  let stream: { close(): void };
  try {
    stream = await transport.openOutput(
      { scope, executionId, awaitStart: true },
      onFrame,
    );
  } catch (error) {
    return {
      kind: 'not-started',
      reason: transport.isUnreachable(error) ? 'unreachable' : 'refused',
    };
  }

  const timers = new Set<ReturnType<typeof setTimeout>>();
  const wait = (ms: number): Promise<void> =>
    new Promise((resolve) => {
      const timer = setTimeout(() => {
        timers.delete(timer);
        resolve();
      }, ms);
      timers.add(timer);
    });
  const drain = async (): Promise<void> => {
    if (detached) return;
    await new Promise<void>((resolve) => {
      onDetached = resolve;
      const timer = setTimeout(() => {
        timers.delete(timer);
        resolve();
      }, drainTimeoutMs);
      timers.add(timer);
    });
    onDetached = null;
    if (!detached) outputIncomplete = true;
  };

  if (signal.aborted) {
    stream.close();
    return {
      kind: 'finished',
      result: {
        executionId,
        status: 'cancelled',
        exitCode: null,
        timedOut: false,
        durationMs: 0,
        outputBytes: 0,
        outputTruncated: false,
        recorded: false,
      },
      output: '',
    };
  }

  let cancelKey: string | null = null;
  let cancelDone = false;
  let cancelling: Promise<void> | null = null;
  const sendCancel = (): Promise<void> => {
    if (cancelDone) return Promise.resolve();
    cancelKey ??= createIdempotencyKey();
    const idempotencyKey = cancelKey;
    cancelling ??= transport
      .cancel({ scope, scriptKey, executionId }, { idempotencyKey })
      .then(
        ({ stopped }): void => {
          if (stopped.length > 0) cancelDone = true;
          else cancelKey = null;
        },
        (error: unknown): void => {
          if (!outcomeUnknown(error)) cancelDone = true;
        },
      )
      .finally(() => {
        cancelling = null;
      });
    return cancelling;
  };
  let settled = false;
  const onAbort = (): void => {
    void (async (): Promise<void> => {
      await sendCancel();
      while (!cancelDone && !settled) {
        await wait(pollIntervalMs);
        if (!settled) await sendCancel();
      }
    })();
  };
  signal.addEventListener('abort', onAbort, { once: true });

  try {
    try {
      const result = await transport.execute(params, {
        idempotencyKey: createIdempotencyKey(),
        execution,
      });
      await drain();
      return {
        kind: 'finished',
        result: {
          ...result,
          outputTruncated:
            result.outputTruncated || outputFull || outputIncomplete,
        },
        output,
      };
    } catch (error) {
      if (!outcomeUnknown(error)) throw error;
    }

    let missingMs = 0;
    for (;;) {
      await wait(pollIntervalMs);
      missingMs += pollIntervalMs;
      if (signal.aborted) await sendCancel();
      const run = await transport
        .readRun(scope, scriptKey)
        .catch((): null => null);
      if (run?.executionId === executionId) {
        missingMs = 0;
        seen = true;
        if (run.status !== 'running') {
          await drain();
          return {
            kind: 'finished',
            result: {
              executionId,
              status: settledStatus(run.status),
              exitCode: run.exitCode,
              timedOut: run.timedOut,
              durationMs: run.durationMs,
              outputBytes: Buffer.byteLength(output, 'utf8'),
              outputTruncated: outputFull || outputIncomplete,
              recorded: true,
            },
            output,
          };
        }
        if (detached) {
          outputIncomplete = true;
          detached = false;
          const reopened = await transport
            .openOutput({ scope, executionId, awaitStart: false }, onFrame)
            .catch((): null => null);
          if (reopened === null) {
            detached = true;
          } else {
            stream.close();
            stream = reopened;
          }
        }
        continue;
      }
      if (run !== null && seen) throw scriptPlacementUnreachableError();
      if (missingMs >= appearanceTimeoutMs)
        throw scriptPlacementUnreachableError();
    }
  } finally {
    settled = true;
    signal.removeEventListener('abort', onAbort);
    timers.forEach((timer) => clearTimeout(timer));
    stream.close();
  }
}
