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

/*
 * Electron main's side of Workflow Advisor's on-demand turn (CAN-9910
 * run-advisor S1). core-daemon owns the run's advisor snapshot and writes
 * every state of the turn. Main resolves the run's work owner from its stored
 * execution context, as its own watcher does, sends the request over its
 * owner session, then reads the snapshot back while the daemon still
 * reviews or monitors the run (a busy snapshot, or one with its next review
 * scheduled) and sends each new state to the window, as its own advisor's
 * events did.
 * Main writes nothing. A run main watches keeps its turn in main until the
 * watcher handover (S2); the IPC handler decides that.
 */

/** No daemon can take the turn: main never writes the snapshot itself. */
export const PIPELINE_ADVISOR_DAEMON_UNAVAILABLE_MESSAGE =
  'Workflow Advisor needs the background service, which is not available right now. Try again in a moment.';
/** The run's owner could not be read: the turn is never bound to navigation. */
export const PIPELINE_ADVISOR_OWNER_UNAVAILABLE_MESSAGE =
  'Workflow Advisor could not confirm which account this run belongs to. Try again in a moment.';
/** Main stopped reading the turn before it settled; the daemon may still finish it. */
export const PIPELINE_ADVISOR_FOLLOW_ENDED_MESSAGE =
  'Workflow Advisor stopped receiving updates for this review. Run it again to refresh.';

/** How often a running turn's snapshot is read back. */
export const DAEMON_ADVISOR_FOLLOW_INTERVAL_MS = 2_000;
/** How often a snapshot waiting for its next review is read back. */
export const DAEMON_ADVISOR_FOLLOW_WAITING_INTERVAL_MS = 15_000;
/** Maximum wait for one daemon snapshot read before treating it as stalled. */
export const DAEMON_ADVISOR_FOLLOW_READ_TIMEOUT_MS = 15_000;
/**
 * A follow gives up when the snapshot has not changed for this long while
 * busy (one review's deadline plus a margin), or this long past its next
 * scheduled review. Each new state restarts it, so a final review after an
 * interim one gets its own.
 */
export const DAEMON_ADVISOR_FOLLOW_LIMIT_MS = 11 * 60_000;
/**
 * Consecutive empty reads before a hand-over follow concludes core-daemon has
 * no snapshot for the run. Retrying rides out a read that overlapped the
 * daemon's atomic snapshot replacement.
 */
const DAEMON_ADVISOR_HANDOVER_NULL_LIMIT = 3;

type Project = (
  snapshot: CorePipelineAdvisorSnapshot,
) => PipelineAdvisorSnapshot;

function busy(snapshot: PipelineAdvisorSnapshot): boolean {
  return snapshot.status === 'starting' || snapshot.status === 'running';
}

/** The daemon neither reviews the run now nor has a review scheduled. */
function settled(snapshot: PipelineAdvisorSnapshot): boolean {
  return !busy(snapshot) && snapshot.nextUpdateAt === undefined;
}

/** When the follow gives up if the snapshot stays as it is. */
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

/** Stops every follow, as at app quit. */
export function stopDaemonPipelineAdvisorFollows(): void {
  for (const { stop } of [...follows.values()]) stop();
}

/**
 * Reads the daemon's snapshot back until it settles, sending each new state
 * to the window once. One follow per run: a new one stops the one before.
 * Failed reads keep it going until the deadline; a follow that ends
 * unsettled after seeing a snapshot tells the window so, so the view never
 * stays busy. When `initial` is omitted (a hand-over follow), the first read
 * runs at once inside the follow registry so teardown, concurrent hand-overs,
 * main's own writes, transient errors, and atomic-replace misses are all
 * handled uniformly.
 */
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
  // A retry or resume handed the run to main's live watcher. Once main begins
  // writing the snapshot, even if its watcher ends before an in-flight read
  // settles or rejects at the deadline, this follow stops at once so no
  // daemon read or synthetic timeout ever replaces main's newer state. Until
  // then (a failed-runs-only or disabled watch writes nothing) this keeps
  // relaying the daemon's snapshot, which the daemon settles when the
  // hand-over fences its turn.
  unsubWrite = getPipelineAdvisorService().onWriteStart(executionId, () => {
    entry.stop();
  });
  const expire = (): void => {
    entry.stop();
    if (latest) {
      // Shown, never written: the daemon owns the stored snapshot.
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
    // Busy or probing: read often. Waiting: read again by the next review's time.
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
      // Checked again after the read: main may have written or stopped it.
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
      // A read outage breaks any empty-read streak and is retried until the
      // deadline.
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

/**
 * Follows core-daemon's snapshot of a run main's watcher took over without
 * writing it (CAN-9910): a failed-runs-only or disabled watch. Reads only
 * the daemon's redacted snapshot; sends its state to the window once and
 * follows it until it settles, so a review the daemon ran before the
 * hand-over, even one this app never followed (it reopened meanwhile),
 * never stays busy in view. A follow already running keeps going.
 */
export async function followPipelineAdvisorInDaemon(args: {
  readonly executionId: string;
  readonly project: Project;
  readonly getWindow: () => BrowserWindow | null;
}): Promise<void> {
  if (follows.has(args.executionId)) return;
  await startFollow(args.executionId, undefined, args.project, args.getWindow);
}

/**
 * Runs one Workflow Advisor turn on core-daemon and answers with the
 * snapshot it wrote. Refuses when no daemon serves the turn or the run's
 * owner cannot be read.
 */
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
    // The owner the run was started for, as main's watcher binds it.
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
  // A request that joined a turn main already follows changes nothing: the
  // follow sends each new state once, in order.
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
