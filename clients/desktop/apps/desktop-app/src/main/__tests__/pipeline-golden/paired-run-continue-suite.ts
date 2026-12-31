import { randomUUID } from 'node:crypto';
import { readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import {
  PAIRED_SCHEDULE_PROJECT_MESSAGE,
  PAIRED_SCHEDULE_UNPAIRED_MESSAGE,
} from '@canopy/protocol/automations/schedule-manage';
import { brandEnvName } from '@canopy/execution-engine/brand/env';
import { listExecutionSummaries } from '@canopy/execution-engine/node/pipelines/executor';
import type { ExecutionState } from '@canopy/execution-engine/types/pipeline';
import {
  PHONE,
  writePairedDevice,
} from '../../automations/__tests__/scheduled-run-through-service';
import { waitForExecution } from './executions';
import { cancelAsPipelineHost, GOLDEN_WORKSPACE_ID } from './world';

const ENDED: ReadonlySet<string> = new Set(['success', 'failure', 'cancelled']);

const PAUSES = `pipeline:
  name: Pauses once
  on: dispatch
  jobs:
    run:
      steps:
        - id: hold
          run: |
            if [ ! -f "$OBSERVED" ]; then touch "$OBSERVED"; echo '${brandEnvName('PAUSE')}=true' >> "$PIPELINE_OUTPUT"; fi
        - id: work
          run: echo ran >> "$AFTER"
`;
const FAILS = `pipeline:
  name: Fails
  on: dispatch
  jobs:
    main:
      strategy:
        matrix:
          target: [one]
      steps:
        - id: work
          run: echo ran >> "$AFTER"; exit 1
`;
const CONTINUES = [
  ['a resume', PAUSES],
  ['a scheduled resume', PAUSES],
  ['a retry', FAILS],
  ['a matrix job retry', FAILS],
  ['a start over', FAILS],
] as const;
type Continue = (typeof CONTINUES)[number][0];

export function registerPairedRunContinueSuite(world: {
  readonly startRun: (name: string, source: string) => Promise<ExecutionState>;
  readonly root: () => string;
  readonly executionsDir: () => string;
}): void {
  const posix = process.platform === 'win32' ? describe.skip : describe;
  posix('a run from a paired device is checked again to go on', () => {
    const dataDir = (): string => dirname(world.executionsDir());
    const approve = (projects: readonly string[] | undefined): Promise<void> =>
      writePairedDevice(dataDir(), projects);
    afterEach(() =>
      rm(join(dataDir(), 'remote-control'), { recursive: true, force: true }),
    );

    const ranTimes = async (name: string): Promise<number> =>
      (
        await readFile(join(world.root(), `${name}-after.env`), 'utf8').catch(
          () => '',
        )
      ).split('ran').length - 1;
    const fileOf = (id: string): string =>
      join(world.executionsDir(), `${id}.json`);
    const savedRuns = async (): Promise<string[]> =>
      (await readdir(world.executionsDir()))
        .filter((name) => name.endsWith('.json'))
        .sort();
    const ended = async (id: string): Promise<void> => {
      const { getActiveExecutionHandle } =
        await import('../../pipelines/pipeline-execution-registry');
      await getActiveExecutionHandle(id)?.waitForCompletion();
    };
    const cancelRunsLeftInSharedWorktree = async (
      earlier: ReadonlySet<string>,
    ): Promise<void> => {
      for (const { id, status } of await listExecutionSummaries(
        world.executionsDir(),
      )) {
        if (earlier.has(id) || ENDED.has(status)) continue;
        await cancelAsPipelineHost(id);
        await ended(id);
      }
    };
    let earlierRuns: ReadonlySet<string> = new Set();
    beforeEach(async () => {
      const runs = await listExecutionSummaries(world.executionsDir());
      earlierRuns = new Set(runs.map(({ id }) => id));
    });
    afterEach(async () => {
      jest.useRealTimers();
      await cancelRunsLeftInSharedWorktree(earlierRuns);
    });
    const stopped = async (
      name: string,
      source: string,
      fromPhone: boolean,
    ): Promise<ExecutionState> => {
      const { id } = await world.startRun(name, source);
      const state = await waitForExecution(world.executionsDir(), id, [
        source === PAUSES ? 'paused' : 'failure',
      ]);
      await ended(id);
      if (fromPhone)
        await writeFile(
          fileOf(id),
          JSON.stringify({
            ...(JSON.parse(await readFile(fileOf(id), 'utf8')) as object),
            initiator: {
              kind: 'automation',
              automationId: 'schedule-1',
              pairedDeviceId: PHONE.deviceId,
            },
            paired_device_id: PHONE.deviceId,
          }),
        );
      return state;
    };
    const goOn = async (
      how: Continue,
      executionId: string,
    ): Promise<string> => {
      const getWindow = (): null => null;
      const { resumePipelineExecutionFromMain } =
        await import('../../pipelines/pipeline-resume-service');
      const {
        rerunPipelineExecutionFromMain,
        retryMatrixJobFromMain,
        retryPipelineExecutionFromMain,
      } = await import('../../pipelines/pipeline-handlers');
      switch (how) {
        case 'a resume':
          return (
            await resumePipelineExecutionFromMain({
              executionId,
              initiationSource: 'user',
              getWindow,
            })
          ).state.id;
        case 'a scheduled resume':
          return (
            await resumePipelineExecutionFromMain({
              executionId,
              allowStaleNoop: true,
              initiationSource: 'automation',
              persistInitiationSource: true,
              getWindow,
            })
          ).state.id;
        case 'a matrix job retry':
          return (
            await retryMatrixJobFromMain({
              request: { executionId, jobId: 'main', mode: 'failed' },
              getWindow,
            })
          ).id;
        case 'a retry':
        case 'a start over': {
          const again =
            how === 'a retry'
              ? retryPipelineExecutionFromMain
              : rerunPipelineExecutionFromMain;
          const result = await again({ executionId, getWindow });
          if (!result.success) throw new Error(result.error);
          return result.data.id;
        }
      }
    };

    it.each(CONTINUES)(
      'refuses %s without its access, starting and saving nothing, and takes it again with it',
      async (how, source) => {
        const name = `phone-${how.replaceAll(' ', '-')}`;
        const { id } = await stopped(name, source, true);
        const before = [await readFile(fileOf(id), 'utf8'), await savedRuns()];
        const times = await ranTimes(name);
        await approve(undefined);
        await expect(goOn(how, id)).rejects.toThrow(
          PAIRED_SCHEDULE_UNPAIRED_MESSAGE,
        );
        await approve(['ws-other']);
        await expect(goOn(how, id)).rejects.toThrow(
          PAIRED_SCHEDULE_PROJECT_MESSAGE,
        );
        expect([await readFile(fileOf(id), 'utf8'), await savedRuns()]).toEqual(
          before,
        );
        expect(await ranTimes(name)).toBe(times);

        await approve([GOLDEN_WORKSPACE_ID]);
        await ended(await goOn(how, id));
        expect(await ranTimes(name)).toBe(times + 1);
      },
    );

    it.each(CONTINUES)(
      'takes %s of a run the person started here, whatever is paired',
      async (how, source) => {
        const name = `person-${how.replaceAll(' ', '-')}`;
        const { id } = await stopped(name, source, false);
        const times = await ranTimes(name);
        await approve(undefined);
        await ended(await goOn(how, id));
        expect(await ranTimes(name)).toBe(times + 1);
      },
    );

    it('tries a refused automatic retry only once', async () => {
      const { PIPELINE_REFUSED_RETRY_DELAY_MS, PipelineTransientRetries } =
        await import('../../pipelines/transient-error-retry-scheduler');
      const paused = await stopped('phone-automatic-retry', PAUSES, true);
      await approve(undefined);
      const refusal = await goOn('a scheduled resume', paused.id).catch(
        (error: unknown) => error,
      );
      expect(refusal).toMatchObject({
        message: PAIRED_SCHEDULE_UNPAIRED_MESSAGE,
      });
      const state = {
        ...paused,
        status_reasons: [
          {
            id: randomUUID(),
            kind: 'provider_temporarily_unavailable',
            code: 'provider_overloaded',
            detected_at: new Date().toISOString(),
            source: {
              job_id: 'run',
              step_id: 'work',
              attempt: 0,
              iteration: 0,
            },
          },
        ],
      } as unknown as ExecutionState;
      const engine = {
        acceptOccurrence: (): Promise<unknown> =>
          Promise.resolve([{ status: 'accepted', operationId: 'retry-1' }]),
        runAccepted: (
          operationId: string,
          { execute }: { execute: (control: unknown) => Promise<unknown> },
        ): Promise<unknown> =>
          execute({
            operationId,
            signal: new AbortController().signal,
            recordArtifact: () => undefined,
          }),
        cancelWhere: (): Promise<void> => Promise.resolve(),
        liveRuns: (): unknown[] => [],
        registerResumer: (): void => undefined,
        whenRecovered: (): Promise<void> => Promise.resolve(),
        waitForRun: (): Promise<never> => new Promise(() => undefined),
      };
      const retries = new PipelineTransientRetries(
        engine as unknown as ConstructorParameters<
          typeof PipelineTransientRetries
        >[0],
      );
      const resume = jest.fn().mockRejectedValue(refusal);
      jest.useFakeTimers();
      try {
        retries.start({
          resume,
          readPreferences: () =>
            Promise.resolve({ autoRetryTransientErrorsPipelines: true }),
          listRetryRuns: () => Promise.resolve([]),
          listExecutionControls: () => Promise.resolve([]),
          readExecution: () => Promise.resolve(state),
          listPausedExecutions: () => Promise.resolve([]),
          getWindow: () => null,
        });
        retries.noteEvent(
          {
            executionId: state.id,
            type: 'execution.paused',
            state,
            timestamp: new Date().toISOString(),
          },
          () => null,
        );
        await jest.advanceTimersByTimeAsync(
          PIPELINE_REFUSED_RETRY_DELAY_MS * 3,
        );
        expect(resume).toHaveBeenCalledTimes(1);
        expect(retries.withDisplay(state).transient_retry).toBeUndefined();
      } finally {
        jest.useRealTimers();
      }
    });
  });
}
