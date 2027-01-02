import {
  CORE_INITIATED_WORK_QUEUED_HOOK_PIPELINE_KIND,
  OPERATION_LIMITS,
  isTerminalOperationStatus,
  type CoreHookQueuePayload,
  type CoreHookQueuePipelinePayload,
  type OperationRecord,
} from '@canopy/protocol/canopy-core';
import { CanopyOperationError } from '../../runtime/errors';
import type { OperationUnfinishedQuery } from '../operations/ledger';
import {
  OperationCancelRefusedError,
  OperationRecoveryUnavailableError,
  type OperationService,
} from '../operations/service';
import type {
  HookQueue,
  HookQueueEntryRef,
  HookQueueHost,
  HookQueueResumption,
} from './hook-queue';
import type { HookQueueSavedEntry } from './hook-queue-store';

const RETRY_FIRST_MS = 2_000;
const RETRY_MAX_MS = 60_000;
const ACTIVE_RUNS = 'Waiting for active workflow runs to finish.';
const APP_RUNNING = 'Waiting for the desktop app to start this workflow.';
const CANCELLING = 'This queued workflow is being cancelled.';
const STATE_UNREAD =
  "Couldn't read whether this workflow already started. Trying again.";
const START_FAILED = "Couldn't start this workflow. Trying again.";
const ALREADY_STARTED = 'This workflow already started; stop the run itself.';

export interface DaemonHookPipelineWork {
  readonly operation: OperationRecord;
  readonly actionIndex: number;
  readonly pipeline: CoreHookQueuePipelinePayload;
}

export type DaemonHookPipelineStart =
  | { readonly status: 'started' }
  | { readonly status: 'waiting'; readonly reason: string }
  | { readonly status: 'invalidated'; readonly message: string };

export interface DaemonHookPipelineRunner {
  appGone(): Promise<boolean>;
  busy(): boolean;
  onIdle(listener: () => void): () => void;
  onPlaceFree(listener: () => void): () => void;
  hasState(executionId: string): Promise<boolean>;
  start(
    work: DaemonHookPipelineWork,
    signal: AbortSignal,
  ): Promise<DaemonHookPipelineStart>;
}

export interface DaemonHookPipelines {
  readonly host: HookQueueHost;
  readonly serve: (runner: DaemonHookPipelineRunner) => () => void;
  readonly appLeft: () => void;
  readonly waitReason: (queueId: string) => string | undefined;
}

interface Served {
  readonly runner: DaemonHookPipelineRunner;
  readonly stop: AbortController;
}

export function createDaemonHookPipelines(options: {
  readonly app: HookQueueHost;
  readonly appAttached: () => boolean;
  readonly appAsked: (operationId: string) => boolean;
  readonly operations: Pick<
    OperationService,
    'get' | 'listUnfinished' | 'recoverUnowned' | 'subscribe'
  >;
  readonly queue: Pick<
    HookQueue,
    'finishStarted' | 'recoverWaiting' | 'removeCancelledPipelinePayload'
  >;
  readonly portable: (
    saved: HookQueueSavedEntry,
    operation: OperationRecord,
  ) => Promise<CoreHookQueuePayload | null>;
  readonly onError: (error: unknown, context: string) => void;
}): DaemonHookPipelines {
  const { app, appAttached, appAsked, operations, queue, onError } = options;
  const reasons = new Map<string, string>();
  const launching = new Set<string>();
  let served: Served | undefined;
  let unseenRun = false;
  let passing = false;
  let again = false;
  let delay = RETRY_FIRST_MS;
  let timer: ReturnType<typeof setTimeout> | undefined;

  const held = (): boolean =>
    launching.size > 0 || (unseenRun && served?.runner.busy() === true);

  const daemonKeeps = (): boolean =>
    served !== undefined && (!appAttached() || held());

  const wait = (
    ref: HookQueueEntryRef,
    reason: string,
  ): OperationRecoveryUnavailableError => {
    if (daemonKeeps()) reasons.set(ref.queueId, reason);
    return new OperationRecoveryUnavailableError(reason);
  };

  const recoverAll = async ({ runner }: Served): Promise<boolean> => {
    let gone = true;
    let found = false;
    let after: OperationUnfinishedQuery['after'];
    do {
      const page = await operations.listUnfinished({
        kinds: [CORE_INITIATED_WORK_QUEUED_HOOK_PIPELINE_KIND],
        limit: OPERATION_LIMITS.listPageMax,
        after,
      });
      for (const { operationId } of page.items) {
        if (served?.runner !== runner || appAttached()) return false;
        found = true;
        if (gone)
          gone = await operations.recoverUnowned(operationId, () =>
            runner.appGone(),
          );
        const current = await operations.get(operationId);
        if (served?.runner !== runner || appAttached()) return false;
        const queueId = current?.receipt?.idempotencyKey;
        if (current?.status === 'paused' && queueId)
          reasons.set(
            queueId,
            gone ? (reasons.get(queueId) ?? START_FAILED) : APP_RUNNING,
          );
      }
      after = page.next ?? undefined;
    } while (after !== undefined);
    return found;
  };

  const pass = async (): Promise<void> => {
    clearTimeout(timer);
    if (passing) {
      again = true;
      return;
    }
    passing = true;
    let waiting = false;
    try {
      do {
        again = false;
        waiting =
          served !== undefined && !appAttached() && (await recoverAll(served));
      } while (again);
    } catch (error) {
      waiting = true;
      onError(error, 'hook-queue-pipelines');
    } finally {
      passing = false;
    }
    if (!waiting || !served || appAttached()) return;
    timer = setTimeout(() => void pass(), delay);
    timer.unref();
    delay = Math.min(delay * 2, RETRY_MAX_MS);
  };
  const kick = (): void => {
    delay = RETRY_FIRST_MS;
    void pass();
  };
  const idle = (): void => {
    unseenRun = false;
    kick();
    if (appAttached()) queue.recoverWaiting();
  };

  const finish = async (
    ref: HookQueueEntryRef,
    executionId: string,
  ): Promise<HookQueueResumption> => {
    await queue.finishStarted(ref.operationId, ref.queueId, {
      kind: 'pipeline',
      executionId,
      result: 'started',
    });
    app.release(ref);
    kick();
    return { status: 'queued' };
  };

  const start = async (
    { runner, stop }: Served,
    work: DaemonHookPipelineWork,
  ): Promise<DaemonHookPipelineStart> => {
    try {
      return await runner.start(work, stop.signal);
    } catch (error) {
      onError(error, 'hook-queue-pipeline-start');
      return (await runner.hasState(work.pipeline.executionId))
        ? { status: 'started' }
        : {
            status: 'waiting',
            reason:
              error instanceof CanopyOperationError
                ? error.payload.message
                : START_FAILED,
          };
    }
  };

  const launch = async (
    by: Served,
    ref: HookQueueEntryRef,
    work: DaemonHookPipelineWork,
  ): Promise<HookQueueResumption> => {
    launching.add(ref.operationId);
    reasons.delete(ref.queueId);
    try {
      const current = await operations.get(ref.operationId);
      if (!current || isTerminalOperationStatus(current.status)) {
        await queue.removeCancelledPipelinePayload(ref.queueId);
        return { status: 'queued' };
      }
      if (current.cancellation) throw wait(ref, CANCELLING);
      const result = await start(by, work);
      if (result.status === 'waiting') throw wait(ref, result.reason);
      if (result.status !== 'started') return result;
      if (by.runner.busy()) unseenRun = true;
      return await finish(ref, work.pipeline.executionId);
    } finally {
      launching.delete(ref.operationId);
      if (appAttached()) queue.recoverWaiting();
    }
  };

  const hasState = async (
    { runner }: Served,
    executionId: string,
  ): Promise<boolean | null> => {
    try {
      return await runner.hasState(executionId);
    } catch (error) {
      onError(error, 'hook-queue-pipeline-state');
      return null;
    }
  };

  const host: HookQueueHost = {
    ...app,
    attached: () => !held() && app.attached?.() === true,
    release(ref): void {
      reasons.delete(ref.queueId);
      app.release(ref);
    },
    async resume(ref, saved, released) {
      const by = served;
      const payload = by && (await options.portable(saved, ref.operation));
      if (!by || payload?.kind !== 'pipeline')
        return app.resume(ref, saved, released);
      const { pipeline } = payload;
      const started = await hasState(by, pipeline.executionId);
      if (started) return finish(ref, pipeline.executionId);
      if (started === null) {
        if (!appAttached()) throw wait(ref, STATE_UNREAD);
        if (!appAsked(ref.operationId)) {
          reasons.delete(ref.queueId);
          app.release(ref);
        }
        throw new Error(STATE_UNREAD);
      }
      if (appAttached()) {
        if (held()) throw wait(ref, ACTIVE_RUNS);
        return app.resume(ref, saved, released);
      }
      if (!(await by.runner.appGone())) throw wait(ref, APP_RUNNING);
      if (launching.size > 0 || by.runner.busy()) throw wait(ref, ACTIVE_RUNS);
      return launch(by, ref, {
        operation: ref.operation,
        actionIndex: saved.actionIndex,
        pipeline,
      });
    },
    async reconcile(ref, saved) {
      const by = served;
      const payload = by && (await options.portable(saved, ref.operation));
      if (!by || payload?.kind !== 'pipeline') return app.reconcile(ref, saved);
      const { executionId } = payload.pipeline;
      const started = await hasState(by, executionId);
      if (started)
        return {
          status: 'started',
          outcome: { kind: 'pipeline', executionId, result: 'started' },
        };
      if (appAttached()) return app.reconcile(ref, saved);
      if (started === null) throw wait(ref, STATE_UNREAD);
      if (!(await by.runner.appGone())) throw wait(ref, APP_RUNNING);
      return { status: 'not_started' };
    },
    async cancel(ref) {
      if (launching.has(ref.operationId))
        throw new OperationCancelRefusedError(ALREADY_STARTED);
      const by = served;
      if (!by || appAttached() || ref.operation.status !== 'paused')
        return app.cancel(ref);
      const { executionId } = ref.operation.scope;
      const started =
        executionId !== undefined && (await hasState(by, executionId));
      if (started !== false || launching.has(ref.operationId))
        throw new OperationCancelRefusedError(
          started === null ? STATE_UNREAD : ALREADY_STARTED,
        );
    },
  };

  return {
    host,
    serve(runner): () => void {
      const mine: Served = { runner, stop: new AbortController() };
      served = mine;
      const stopIdle = runner.onIdle(idle);
      const stopPlaceFree = runner.onPlaceFree(kick);
      const stopOperations = operations.subscribe(({ operation }) => {
        const queueId = operation.receipt?.idempotencyKey;
        if (
          operation.kind === CORE_INITIATED_WORK_QUEUED_HOOK_PIPELINE_KIND &&
          operation.status !== 'paused' &&
          queueId
        )
          reasons.delete(queueId);
      });
      kick();
      return (): void => {
        if (served === mine) served = undefined;
        mine.stop.abort();
        clearTimeout(timer);
        stopIdle();
        stopPlaceFree();
        stopOperations();
        reasons.clear();
      };
    },
    appLeft: kick,
    waitReason: (queueId) => (daemonKeeps() ? reasons.get(queueId) : undefined),
  };
}
