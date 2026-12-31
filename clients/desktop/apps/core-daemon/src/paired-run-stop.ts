import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import type { CanopyObligationRegistry } from '@canopy/core-runtime/node';
import {
  pairedAccessLost,
  pairedRunDevices,
  type PairedDeviceProjects,
} from '@canopy/core-runtime/node/automation/paired-schedule';
import type { RemoteControlHostState } from '@canopy/core-runtime/node/remote-control-host';
import type { WorkerPipelineExecutionStatus } from '@canopy/protocol/canopy-core';
import { PAIRED_RUN_STOP_HOLD } from './lifetime-health';
import {
  listExecutionSummariesForArchival,
  loadExecutionState,
  readSavedRunOrigin,
} from './pipeline-execution-reads';

const RETRY_PAUSES_MS = [250, 1_000, 3_000] as const;

const REPORTS = {
  stop_failed: "Couldn't stop the workflow runs of a device without access",
  unconfirmed:
    "Stopping a paired device's workflow run, because its access couldn't be confirmed",
  unknown_origin:
    "Left a workflow run alone, because its saved state doesn't show whether a paired device started it",
} as const;

export interface PairedRunStopOptions {
  readonly executionsDir: string;
  readonly projects: PairedDeviceProjects;
  readonly cancel: (
    executionId: string,
  ) => Promise<WorkerPipelineExecutionStatus>;
  readonly hold: () => () => void;
  readonly report: (
    kind: keyof typeof REPORTS,
    executionId: string | null,
    error: unknown,
  ) => void;
  readonly closing: AbortSignal;
}

interface Look {
  readonly id: string;
  readonly access: 'kept' | 'lost' | 'unconfirmed' | 'unknown_origin';
  readonly parentId?: string | undefined;
  readonly error?: unknown;
}

const ENDED: ReadonlySet<unknown> = new Set<WorkerPipelineExecutionStatus>([
  'success',
  'failure',
  'cancelled',
]);

function parentsFirst(looks: readonly Look[]): Look[] {
  const ids = new Set(looks.map(({ id }) => id));
  const isChild = ({ parentId }: Look): boolean =>
    parentId !== undefined && ids.has(parentId);
  return [...looks.filter((look) => !isChild(look)), ...looks.filter(isChild)];
}

export function createPairedRunStop(
  options: PairedRunStopOptions,
): () => Promise<void> {
  const { executionsDir, projects, cancel, hold, report, closing } = options;
  const stopping = new Map<string, Promise<void>>();
  const loadRun = (id: string): ReturnType<typeof loadExecutionState> =>
    loadExecutionState(id, executionsDir);

  const retried = async <T>(attempt: () => Promise<T>): Promise<T> => {
    for (const pause of RETRY_PAUSES_MS) {
      try {
        return await attempt();
      } catch (error) {
        await delay(pause, undefined, { signal: closing }).catch(() => {
          throw error;
        });
      }
    }
    return attempt();
  };

  const activeIds = async (): Promise<string[]> => {
    const { summaries, unreadableFiles } =
      await listExecutionSummariesForArchival(executionsDir);
    return [
      ...summaries
        .filter(({ status }) => !ENDED.has(status))
        .map(({ id }) => id),
      ...unreadableFiles.map((name) => name.slice(0, -'.json'.length)),
    ];
  };

  const startedByPairedDevice = async (
    saved: Awaited<ReturnType<typeof readSavedRunOrigin>>,
    seen: ReadonlySet<string>,
  ): Promise<boolean> => {
    const { fromPairedDevice, parentId } = saved;
    if (fromPairedDevice) return true;
    if (parentId === undefined || seen.has(parentId)) return false;
    return startedByPairedDevice(
      await readSavedRunOrigin(parentId, executionsDir),
      new Set([...seen, parentId]),
    );
  };

  const lookWithoutDevice = async (
    id: string,
    error: unknown,
  ): Promise<Look> => {
    try {
      const saved = await readSavedRunOrigin(id, executionsDir);
      if (ENDED.has(saved.status)) return { id, access: 'kept' };
      return {
        id,
        access: (await startedByPairedDevice(saved, new Set([id])))
          ? 'unconfirmed'
          : 'unknown_origin',
        error,
      };
    } catch {
      return { id, access: 'unknown_origin', error };
    }
  };

  const look = async (id: string): Promise<Look> => {
    let run: Awaited<ReturnType<typeof loadExecutionState>>;
    try {
      run = await loadRun(id);
    } catch (error) {
      return lookWithoutDevice(id, error);
    }
    if (run === null || ENDED.has(run.status)) return { id, access: 'kept' };
    const parentId = run.parent_execution_id;
    if (run.initiator_unreadable && pairedRunDevices(run).size === 0)
      return {
        ...(await lookWithoutDevice(
          id,
          new Error("The run's initiator is unreadable."),
        )),
        parentId,
      };
    try {
      const lost = await pairedAccessLost(run, { projects, loadRun });
      return { id, parentId, access: lost === null ? 'kept' : 'lost' };
    } catch (error) {
      return { id, parentId, access: 'unconfirmed', error };
    }
  };

  const stopNow = (id: string): Promise<void> =>
    retried(async () => {
      if (!ENDED.has(await cancel(id)))
        throw new Error('The run is still stopping.');
    }).catch((error: unknown) => {
      report('stop_failed', id, error);
    });
  const stop = ({ id }: Look): Promise<void> => {
    const current = stopping.get(id);
    if (current) return current;
    const started = stopNow(id).finally(() => {
      stopping.delete(id);
    });
    stopping.set(id, started);
    return started;
  };

  const stopUnconfirmed = (unsure: readonly Look[]): Promise<void>[] => {
    for (const { id, access, error } of unsure)
      if (access === 'unknown_origin') report(access, id, error);
      else report(closing.aborted ? 'stop_failed' : 'unconfirmed', id, error);
    if (closing.aborted) return [];
    return parentsFirst(
      unsure.filter(({ access }) => access === 'unconfirmed'),
    ).map(stop);
  };

  return async () => {
    const release = hold();
    const stops: Promise<void>[] = [];
    try {
      let ids = await retried(activeIds);
      let unsure: Look[] = [];
      await retried(async () => {
        const looks = await Promise.all(ids.map(look));
        const lost = looks.filter(({ access }) => access === 'lost');
        stops.push(...parentsFirst(lost).map(stop));
        unsure = looks.filter(
          ({ access }) =>
            access === 'unconfirmed' || access === 'unknown_origin',
        );
        ids = unsure.map(({ id }) => id);
        if (unsure.length > 0) throw new Error('Some runs are unreadable.');
      }).catch(() => {
        stops.push(...stopUnconfirmed(unsure));
      });
    } catch (error) {
      report('stop_failed', null, error);
    } finally {
      await Promise.all(stops);
      release();
    }
  };
}

function logReport(
  kind: keyof typeof REPORTS,
  executionId: string | null,
  error: unknown,
): void {
  process.stderr.write(
    `${JSON.stringify({
      level: 'warn',
      message: `[remote-control] ${REPORTS[kind]}`,
      ...(executionId !== null && { executionId }),
      error: describeError(error),
    })}\n`,
  );
}

function describeError(error: unknown): string {
  if (error instanceof SyntaxError) return error.name;
  return error instanceof Error
    ? `${error.name}: ${error.message}`
    : String(error);
}

export function watchPairedRuns(options: {
  readonly dataRoot: string;
  readonly state: Pick<RemoteControlHostState, 'store' | 'onDevicesChanged'>;
  readonly projects: PairedDeviceProjects;
  readonly cancel: PairedRunStopOptions['cancel'];
  readonly obligations: Pick<CanopyObligationRegistry, 'hold'>;
}): () => void {
  const { dataRoot, state, projects, cancel, obligations } = options;
  const closing = new AbortController();
  const stopRuns = createPairedRunStop({
    executionsDir: join(dataRoot, 'pipeline-executions'),
    projects,
    cancel,
    hold: () => obligations.hold(PAIRED_RUN_STOP_HOLD),
    report: logReport,
    closing: closing.signal,
  });
  const stopWatching = state.onDevicesChanged(() => void stopRuns());
  void state.store.read().then(
    ({ host }) => (host === null ? undefined : stopRuns()),
    (error: unknown) => {
      logReport('stop_failed', null, error);
      return stopRuns();
    },
  );
  return () => {
    stopWatching();
    closing.abort();
  };
}
