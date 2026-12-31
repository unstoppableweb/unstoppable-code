import { createStore, type StoreApi } from 'zustand/vanilla';
import {
  CLOUD_PIPELINE_RUN_TARGET_ID,
  WORKER_PIPELINE_TERMINAL_STATUSES,
  WorkerPipelineExecutionGetResultSchema,
  WorkerPipelineExecutionListResultSchema,
  type CanopyErrorPayload,
  type WorkerPipelineExecution,
  type WorkerPipelineExecutionListResult,
  type WorkerPipelineExecutionView,
} from '@canopy/protocol/canopy-core';
import type { CoreCoworkInvoker } from '../core-cowork/invoker';
import { cloudErrorOf, requestCloud } from './request';

export const CLOUD_RUNS_PAGE_LIMIT = 50;
export const CLOUD_RUNS_ACTIVE_REFRESH_MS = 10_000;
export const CLOUD_RUNS_IDLE_REFRESH_MS = 60_000;
export const CLOUD_RUNS_OLDER_ACTIVE_REFRESH_MAX = 20;

const TERMINAL: ReadonlySet<string> = new Set(
  WORKER_PIPELINE_TERMINAL_STATUSES,
);

export function isTerminalCloudRun(
  execution: Pick<WorkerPipelineExecution, 'status'>,
): boolean {
  return TERMINAL.has(execution.status);
}

export interface CloudPipelineRunsState {
  readonly runs: readonly WorkerPipelineExecutionView[];
  readonly nextCursor: string | null;
  readonly loaded: boolean;
  readonly loading: boolean;
  readonly loadingMore: boolean;
  readonly error: CanopyErrorPayload | null;
}

export interface CloudPipelineRunsStore extends StoreApi<CloudPipelineRunsState> {
  refresh(): Promise<void>;
  loadMore(): Promise<void>;
  upsert(view: WorkerPipelineExecutionView): void;
  retain(): () => void;
  reset(): void;
  dispose(): void;
}

export interface CloudPipelineRunsStoreOptions {
  readonly invoker: CoreCoworkInvoker;
  readonly setTimer?: (callback: () => void, ms: number) => Timer;
  readonly clearTimer?: (timer: Timer) => void;
}

type Timer = ReturnType<typeof setTimeout>;

const startedAt = (view: WorkerPipelineExecutionView): number =>
  Date.parse(view.execution.startedAt);

export function mergeCloudRunsPage(
  current: readonly WorkerPipelineExecutionView[],
  page: readonly WorkerPipelineExecutionView[],
  pageIsLast: boolean,
): {
  readonly runs: readonly WorkerPipelineExecutionView[];
  readonly keptOlder: boolean;
} {
  const listed = new Set(page.map((view) => view.execution.executionId));
  const oldest = page[page.length - 1];
  const overlaps = current.some((view) =>
    listed.has(view.execution.executionId),
  );
  const older =
    pageIsLast || oldest === undefined || !overlaps
      ? []
      : current.filter(
          (view) =>
            !listed.has(view.execution.executionId) &&
            startedAt(view) <= startedAt(oldest),
        );
  return { runs: [...page, ...older], keptOlder: older.length > 0 };
}

export function createCloudPipelineRunsStore({
  invoker,
  setTimer = (callback, ms): Timer => setTimeout(callback, ms),
  clearTimer = (timer): void => clearTimeout(timer),
}: CloudPipelineRunsStoreOptions): CloudPipelineRunsStore {
  const initial: CloudPipelineRunsState = {
    runs: [],
    nextCursor: null,
    loaded: false,
    loading: false,
    loadingMore: false,
    error: null,
  };
  const store = createStore<CloudPipelineRunsState>(() => initial);
  let epoch = 0;
  let cursorGeneration = 0;
  let refreshing: Promise<void> | null = null;
  let holders = 0;
  let timer: Timer | null = null;
  let disposed = false;

  const list = (cursor?: string): Promise<WorkerPipelineExecutionListResult> =>
    requestCloud(
      invoker,
      'worker.pipeline.execution.list',
      {
        scope: { targetId: CLOUD_PIPELINE_RUN_TARGET_ID },
        detail: true,
        limit: CLOUD_RUNS_PAGE_LIMIT,
        ...(cursor === undefined ? {} : { cursor }),
      },
      WorkerPipelineExecutionListResultSchema,
    );

  const schedule = (): void => {
    if (timer !== null) clearTimer(timer);
    timer = null;
    if (disposed || holders === 0) return;
    const active = store
      .getState()
      .runs.some((view) => !isTerminalCloudRun(view.execution));
    timer = setTimer(
      () => {
        timer = null;
        void refresh();
      },
      active ? CLOUD_RUNS_ACTIVE_REFRESH_MS : CLOUD_RUNS_IDLE_REFRESH_MS,
    );
  };

  const refresh = (): Promise<void> => {
    if (refreshing) return refreshing;
    store.setState({ loading: true });
    const started = epoch;
    refreshing = (async (): Promise<void> => {
      try {
        const page = await list();
        if (started !== epoch) return;
        const current = store.getState();
        const { runs, keptOlder } = mergeCloudRunsPage(
          current.runs,
          page.executions,
          page.nextCursor === null,
        );
        if (!keptOlder) cursorGeneration += 1;
        store.setState({
          runs,
          nextCursor: keptOlder ? current.nextCursor : page.nextCursor,
          ...(keptOlder ? {} : { loadingMore: false }),
          loaded: true,
          loading: false,
          error: null,
        });
        await refreshOlderActive(started, page.executions.length);
      } catch (error) {
        if (started !== epoch) return;
        store.setState({
          loaded: true,
          loading: false,
          error: cloudErrorOf(error),
        });
      } finally {
        if (started === epoch) {
          refreshing = null;
          schedule();
        }
      }
    })();
    return refreshing;
  };

  const refreshOlderActive = async (
    started: number,
    fromIndex: number,
  ): Promise<void> => {
    const active = store
      .getState()
      .runs.slice(fromIndex)
      .filter((view) => !isTerminalCloudRun(view.execution))
      .slice(0, CLOUD_RUNS_OLDER_ACTIVE_REFRESH_MAX);
    const views = await Promise.all(
      active.map((view) =>
        requestCloud(
          invoker,
          'worker.pipeline.execution.get',
          { executionId: view.execution.executionId, detail: true },
          WorkerPipelineExecutionGetResultSchema,
        ).catch(() => null),
      ),
    );
    if (started !== epoch) return;
    for (const view of views) if (view !== null) upsertQuietly(view);
  };

  const loadMore = async (): Promise<void> => {
    const { nextCursor, loadingMore } = store.getState();
    if (nextCursor === null || loadingMore) return;
    store.setState({ loadingMore: true });
    const started = epoch;
    const generation = cursorGeneration;
    const current = (): boolean =>
      started === epoch && generation === cursorGeneration;
    try {
      const page = await list(nextCursor);
      if (!current()) return;
      const listed = new Set(
        store.getState().runs.map((view) => view.execution.executionId),
      );
      store.setState({
        runs: [
          ...store.getState().runs,
          ...page.executions.filter(
            (view) => !listed.has(view.execution.executionId),
          ),
        ],
        nextCursor: page.nextCursor,
        loadingMore: false,
        error: null,
      });
    } catch (error) {
      if (!current()) return;
      store.setState({ loadingMore: false, error: cloudErrorOf(error) });
    }
  };

  const upsertQuietly = (view: WorkerPipelineExecutionView): void => {
    const runs = store.getState().runs;
    const index = runs.findIndex(
      (entry) => entry.execution.executionId === view.execution.executionId,
    );
    const merged =
      index === -1 || view.detail !== undefined
        ? view
        : { ...view, detail: runs[index]?.detail };
    store.setState({
      runs:
        index === -1
          ? [merged, ...runs]
          : runs.map((entry, at) => (at === index ? merged : entry)),
    });
  };

  const upsert = (view: WorkerPipelineExecutionView): void => {
    upsertQuietly(view);
    schedule();
  };

  return {
    ...store,
    refresh,
    loadMore,
    upsert,
    retain: (): (() => void) => {
      if (disposed) return (): void => {};
      holders += 1;
      if (holders === 1) void refresh();
      let released = false;
      return (): void => {
        if (released || disposed) return;
        released = true;
        holders -= 1;
        if (holders === 0) schedule();
      };
    },
    reset: (): void => {
      epoch += 1;
      refreshing = null;
      store.setState(initial);
      if (holders > 0) void refresh();
      else schedule();
    },
    dispose: (): void => {
      disposed = true;
      holders = 0;
      schedule();
    },
  };
}
