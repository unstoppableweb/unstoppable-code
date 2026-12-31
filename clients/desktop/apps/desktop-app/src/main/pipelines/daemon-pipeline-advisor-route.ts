import type { BrowserWindow } from 'electron';
import { loadExecutionState } from '@canopy/execution-engine/node/pipelines/executor';
import type { PipelineAdvisorSnapshot } from '@canopy/execution-engine/types/pipeline';
import type { CorePipelineAdvisorSnapshot } from '@canopy/protocol/canopy-core';
import { getPipelineAdvisorInDaemon } from '../lib/daemon-pipeline-execution-route';
import { selectDaemonPipelineControl } from './daemon-pipeline-route';
import { runPipelineAdvisorInDaemon } from './daemon-pipeline-owner';
import { resolveHelperWorkOwner } from '../ollama/helper-invocation';
import {
  emitAdvisorEvent,
  getPipelineAdvisorService,
} from './pipeline-advisor';

export const PIPELINE_ADVISOR_DAEMON_UNAVAILABLE_MESSAGE =
  'Workflow Advisor needs the background service, which is not available right now. Try again in a moment.';
export const PIPELINE_ADVISOR_OWNER_UNAVAILABLE_MESSAGE =
  'Workflow Advisor could not confirm which account this run belongs to. Try again in a moment.';
export const PIPELINE_ADVISOR_FOLLOW_ENDED_MESSAGE =
  'Workflow Advisor stopped receiving updates for this review. Run it again to refresh.';

export const DAEMON_ADVISOR_FOLLOW_INTERVAL_MS = 2_000;
export const DAEMON_ADVISOR_FOLLOW_WAITING_INTERVAL_MS = 15_000;
export const DAEMON_ADVISOR_FOLLOW_READ_TIMEOUT_MS = 15_000;
export const DAEMON_ADVISOR_FOLLOW_LIMIT_MS = 11 * 60_000;
const DAEMON_ADVISOR_HANDOVER_NULL_LIMIT = 3;

type Project = (
  snapshot: CorePipelineAdvisorSnapshot,
) => PipelineAdvisorSnapshot;

function busy(snapshot: PipelineAdvisorSnapshot): boolean {
  return snapshot.status === 'starting' || snapshot.status === 'running';
}

function settled(snapshot: PipelineAdvisorSnapshot): boolean {
  return !busy(snapshot) && snapshot.nextUpdateAt === undefined;
}

function deadlineFor(snapshot: PipelineAdvisorSnapshot): number {
  const scheduled = Date.parse(snapshot.nextUpdateAt ?? '');
  const from =
    !busy(snapshot) && !Number.isNaN(scheduled)
      ? Math.max(Date.now(), scheduled)
      : Date.now();
  return from + DAEMON_ADVISOR_FOLLOW_LIMIT_MS;
}

interface Follow {
  readonly stop: () => void;
  readonly hasSnapshot: () => boolean;
}

const follows = new Map<string, Follow>();

function startFollow(
  executionId: string,
  initial: PipelineAdvisorSnapshot | undefined,
  project: Project,
  getWindow: () => BrowserWindow | null,
): Promise<void> | undefined {
  follows.get(executionId)?.stop();
  let latest = initial;
  let deadline = initial
    ? deadlineFor(initial)
    : Date.now() + DAEMON_ADVISOR_FOLLOW_LIMIT_MS;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let cancelRead: (() => void) | undefined;
  let stopped = false;
  let nullReads = 0;
  let unsubWrite: (() => void) | undefined;
  const keyOf = (snapshot: PipelineAdvisorSnapshot): string =>
    `${snapshot.status}|${snapshot.lastUpdatedAt}|${snapshot.turnCount}|${
      snapshot.nextUpdateAt ?? ''
    }`;
  const entry: Follow = {
    stop: (): void => {
      if (stopped) return;
      stopped = true;
      unsubWrite?.();
      unsubWrite = undefined;
      if (timer) {
        clearTimeout(timer);
        timer = undefined;
      }
      cancelRead?.();
      cancelRead = undefined;
      if (follows.get(executionId) === entry) follows.delete(executionId);
    },
    hasSnapshot: (): boolean => latest !== undefined,
  };
  follows.set(executionId, entry);
  unsubWrite = getPipelineAdvisorService().onWriteStart(executionId, () => {
    entry.stop();
  });
  const expire = (): void => {
    entry.stop();
    if (latest) {
      emitAdvisorEvent(getWindow, {
        ...latest,
        status: 'failed',
        nextUpdateAt: undefined,
        lastUpdatedAt: new Date().toISOString(),
        lastError: {
          message: PIPELINE_ADVISOR_FOLLOW_ENDED_MESSAGE,
          at: new Date().toISOString(),
          retryable: true,
          consecutiveFailures: (latest.lastError?.consecutiveFailures ?? 0) + 1,
        },
      });
    }
  };
  const readSnapshot = (): Promise<
    Awaited<ReturnType<typeof getPipelineAdvisorInDaemon>>
  > => {
    const timeoutMs = Math.max(
      0,
      Math.min(DAEMON_ADVISOR_FOLLOW_READ_TIMEOUT_MS, deadline - Date.now()),
    );
    const controller = new AbortController();
    return new Promise((resolve, reject) => {
      let settledRead = false;
      let readTimer: ReturnType<typeof setTimeout> | undefined;
      const finish = (cb: () => void): void => {
        if (settledRead) return;
        settledRead = true;
        if (readTimer) {
          clearTimeout(readTimer);
          readTimer = undefined;
        }
        if (cancelRead === abortRead) cancelRead = undefined;
        cb();
      };
      const abortRead = (): void => {
        finish(() => {
          controller.abort();
          reject(new Error('Daemon advisor read cancelled'));
        });
      };
      cancelRead = abortRead;
      readTimer = setTimeout(() => {
        finish(() => {
          controller.abort();
          reject(new Error('Daemon advisor read timed out'));
        });
      }, timeoutMs);
      readTimer.unref?.();
      try {
        getPipelineAdvisorInDaemon(executionId, {
          signal: controller.signal,
        }).then(
          (result) => finish(() => resolve(result)),
          (error: unknown) =>
            finish(() =>
              reject(error instanceof Error ? error : new Error(String(error))),
            ),
        );
      } catch (error) {
        finish(() =>
          reject(error instanceof Error ? error : new Error(String(error))),
        );
      }
    });
  };
  const schedule = (): void => {
    if (stopped) return;
    const untilNext = latest
      ? Date.parse(latest.nextUpdateAt ?? '') - Date.now()
      : Number.NaN;
    timer = setTimeout(
      () => void tick(),
      !latest || busy(latest) || Number.isNaN(untilNext)
        ? DAEMON_ADVISOR_FOLLOW_INTERVAL_MS
        : Math.min(
            DAEMON_ADVISOR_FOLLOW_WAITING_INTERVAL_MS,
            Math.max(DAEMON_ADVISOR_FOLLOW_INTERVAL_MS, untilNext),
          ),
    );
    timer.unref?.();
  };
  const tick = async (): Promise<void> => {
    timer = undefined;
    if (stopped) return;
    if (Date.now() >= deadline) {
      expire();
      return;
    }
    try {
      const { snapshot } = await readSnapshot();
      if (stopped) return;
      if (snapshot?.executionId === executionId) {
        nullReads = 0;
        const projected = project(snapshot);
        if (!latest || keyOf(projected) !== keyOf(latest)) {
          latest = projected;
          deadline = deadlineFor(projected);
          emitAdvisorEvent(getWindow, projected);
        }
        if (settled(projected)) {
          entry.stop();
          return;
        }
      } else if (!latest) {
        nullReads += 1;
        if (nullReads >= DAEMON_ADVISOR_HANDOVER_NULL_LIMIT) {
          entry.stop();
          return;
        }
      }
    } catch {
      nullReads = 0;
    }
    if (stopped) return;
    if (Date.now() >= deadline) {
      expire();
      return;
    }
    schedule();
  };
  if (initial) {
    schedule();
    return undefined;
  }
  return tick();
}

export async function followPipelineAdvisorInDaemon(args: {
  readonly executionId: string;
  readonly project: Project;
  readonly getWindow: () => BrowserWindow | null;
}): Promise<void> {
  if (follows.has(args.executionId)) return;
  await startFollow(args.executionId, undefined, args.project, args.getWindow);
}

export async function runPipelineAdvisorThroughDaemon(args: {
  readonly executionId: string;
  readonly executionsDir: string;
  readonly project: Project;
  readonly getWindow: () => BrowserWindow | null;
}): Promise<PipelineAdvisorSnapshot> {
  if (!selectDaemonPipelineControl())
    throw new Error(PIPELINE_ADVISOR_DAEMON_UNAVAILABLE_MESSAGE);
  const mainWrite: { snapshot?: PipelineAdvisorSnapshot } = {};
  const unsubWrite = getPipelineAdvisorService().onWriteStart(
    args.executionId,
    (written) => {
      mainWrite.snapshot = written;
    },
  );
  let outcome: Awaited<ReturnType<typeof runPipelineAdvisorInDaemon>>;
  try {
    const state = await loadExecutionState(
      args.executionId,
      args.executionsDir,
    );
    if (!state) throw new Error(`Execution "${args.executionId}" not found`);
    const workOwner = await resolveHelperWorkOwner({
      workspaceId: state.project_id,
      executionContext: state.execution_context,
    });
    if (!workOwner) throw new Error(PIPELINE_ADVISOR_OWNER_UNAVAILABLE_MESSAGE);
    if (mainWrite.snapshot) return mainWrite.snapshot;
    outcome = await runPipelineAdvisorInDaemon(args.executionId, workOwner);
  } finally {
    unsubWrite();
  }
  if (mainWrite.snapshot) return mainWrite.snapshot;
  if (!outcome.served)
    throw new Error(PIPELINE_ADVISOR_DAEMON_UNAVAILABLE_MESSAGE);
  const snapshot = args.project(outcome.data.snapshot);
  if (
    !outcome.data.started &&
    !settled(snapshot) &&
    follows.get(args.executionId)?.hasSnapshot()
  )
    return snapshot;
  emitAdvisorEvent(args.getWindow, snapshot);
  if (settled(snapshot)) follows.get(args.executionId)?.stop();
  else
    void startFollow(args.executionId, snapshot, args.project, args.getWindow);
  return snapshot;
}
