import { randomUUID } from 'node:crypto';
import { readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { PIPELINE_CHANNELS } from '@canopy/desktop-shared/constants/ipc-channels';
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
import { openTestBridge } from '../../canopy-runtime/__tests__/paired-bridge-fixture';
import { waitForExecution } from './executions';
import { projectIdForCustomBotId } from '@canopy/protocol/chat-targets';
import { holdStatedDaemonTurn } from '../../approvals/stated-daemon-turns';
import { botsBehindRun } from '../../pipelines/run-bots';
import { goldenWorktreeActionRuntime, invokeIpcFromSender } from './harness';
import { cancelAsPipelineHost, GOLDEN_WORKSPACE_ID } from './world';

const BOT = 'bot_00000000000000000000000001';
const BOT_CHAT = {
  projectId: projectIdForCustomBotId(BOT),
  worktreeId: 'bot-task',
  chatId: 'bot-chat',
};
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

    const resumeForAnotherCaller = async (
      who: 'an agent' | 'a caller it does not know',
      executionId: string,
    ): Promise<void> => {
      const { resumePipelineExecutionFromMain } =
        await import('../../pipelines/pipeline-resume-service');
      await resumePipelineExecutionFromMain({
        executionId,
        initiationSource: who === 'an agent' ? 'automation' : 'user',
        ...(who === 'an agent' && { persistInitiationSource: true }),
        getWindow: () => null,
      });
    };

    const NOTED: Readonly<Record<string, unknown>> = {
      'the tool of an agent': 'floor',
      'the tool of a Bot': [BOT],
    };
    let endBotTurn = (): void => undefined;
    beforeEach(() => {
      endBotTurn = holdStatedDaemonTurn(BOT_CHAT, 'full-access', {
        kind: 'set',
        origins: [BOT],
      });
    });
    afterEach(() => endBotTurn());

    it.each([
      { type: 'pipeline.execution_resume' },
      { type: 'pipeline.execution_retry' },
      {
        type: 'pipeline.execution_retry_matrix_job',
        jobId: 'main',
        mode: 'failed',
      },
      {
        type: 'pipeline.execution_cancel_matrix_variant',
        jobId: 'main',
        variantJobId: 'main-0',
      },
    ] as const)(
      'keeps a Bot on record for a run that it continues from its own chat with $type',
      async (action) => {
        const { id } = await stopped(
          `own-chat-${action.type.split('.').join('-')}`,
          FAILS,
          false,
        );
        const { createAppAdvisorToolRuntime } =
          await import('../../app-advisor/runtime');
        const ownChat = createAppAdvisorToolRuntime(
          {
            getMainWindow: () => null,
            getAppAdvisorWindow: () => null,
            openAppAdvisorWindow: () =>
              Promise.reject(new Error('No window in this golden.')),
            ensureAppAdvisorWindow: () =>
              Promise.reject(new Error('No window in this golden.')),
          },
          BOT_CHAT,
        );
        await expect(
          ownChat.dispatchRendererAction({ ...action, executionId: id }),
        ).resolves.toMatchObject({ ok: false });
        expect(await botsBehindRun(id)).toEqual([BOT]);
      },
    );

    it('keeps a Bot on record when its tool cancels a matrix variant, also when the run does not go on', async () => {
      const { id, cwd, job_groups } = await stopped(
        'tool-cancels-variant',
        FAILS,
        false,
      );
      const { dispatchWorktreeAction } =
        await import('../../canopy-tools/worktree-actions');
      await dispatchWorktreeAction(
        {
          action: {
            type: 'pipeline.execution_cancel_matrix_variant',
            executionId: id,
            jobId: 'main',
            variantJobId: job_groups.main?.variant_job_ids[0] ?? '',
          },
        },
        { ...goldenWorktreeActionRuntime(cwd), approvalChat: BOT_CHAT },
      );
      await ended(id);
      expect(await botsBehindRun(id)).toEqual([BOT]);
    });

    const FORGED = {
      startedWithoutAgent: 'forged',
      provenPausedMs: 5,
      provenRetried: true,
      keepsStarter: true,
      initiator: {
        kind: 'automation',
        automationId: 'schedule-1',
        startedWithoutAgent: 'forged',
        provenPausedMs: 5,
        provenRetried: true,
      },
    } as const;

    it.each([
      ['its own window', 'proof'],
      ['a browser step that goes on', 'proof'],
      ['a paired device', false],
      ['an agent', false],
      ['the tool of an agent', false],
      ['the tool of a Bot', false],
      ['a caller it does not know', false],
    ] as const)(
      'keeps the proof that no agent started a run when %s resumes it, and nowhere else',
      async (who, kept) => {
        const { id, status_reasons: reasons } = await stopped(
          `starter-${who.replaceAll(' ', '-')}`,
          PAUSES,
          false,
        );
        const saved = JSON.parse(await readFile(fileOf(id), 'utf8')) as object;
        await writeFile(
          fileOf(id),
          JSON.stringify({
            ...saved,
            initiator: {
              kind: 'automation',
              automationId: 'schedule-1',
              startedWithoutAgent: 'proof',
            },
          }),
        );
        if (who === 'an agent' || who === 'a caller it does not know')
          await resumeForAnotherCaller(who, id);
        else if (
          who === 'the tool of an agent' ||
          who === 'the tool of a Bot'
        ) {
          const { resumeExecution } =
            await import('../../canopy-tools/worktree-actions');
          const runtime = goldenWorktreeActionRuntime(
            (JSON.parse(await readFile(fileOf(id), 'utf8')) as { cwd: string })
              .cwd,
          );
          expect(
            await resumeExecution(
              {
                type: 'pipeline.execution_resume',
                executionId: id,
                statusReasonIds: reasons.map((reason) => reason.id),
              },
              {
                ...runtime,
                ...(who === 'the tool of a Bot' && {
                  approvalChat: BOT_CHAT,
                }),
              },
            ),
          ).toMatchObject({ ok: true });
        } else if (who === 'a browser step that goes on') {
          const { resumePausedBrowserStep } =
            await import('../../pipelines/browser-step-resume');
          await resumePausedBrowserStep({
            place: () => ({
              executionId: id,
              jobId: 'run',
              pauseId: reasons[0]?.id ?? null,
            }),
            pausedAlready: true,
            done: () => false,
          });
        } else {
          const { registerExecutionHandlers } =
            await import('../../pipelines/pipeline-handlers');
          registerExecutionHandlers(() => null);
          const phone =
            who === 'a paired device'
              ? await openTestBridge({
                  id: 51,
                  deviceId: 'phone-1',
                  kind: 'mobile',
                  fullControl: true,
                  isAuthorized: () => true,
                })
              : undefined;
          try {
            expect(
              await invokeIpcFromSender(
                phone?.contents.id ?? 1,
                PIPELINE_CHANNELS.RESUME,
                id,
                FORGED,
              ),
            ).toMatchObject({ success: true });
          } finally {
            phone?.bridge.destroy();
            phone?.restore();
          }
        }
        await ended(id);
        expect(JSON.parse(await readFile(fileOf(id), 'utf8'))).toMatchObject({
          initiator: { startedWithoutAgent: kept },
        });
        expect(await botsBehindRun(id)).toEqual(NOTED[who]);
      },
    );

    it.each(
      (['the run', 'its matrix job'] as const).flatMap((part) =>
        (
          [
            ['its own window', 'proof'],
            ['a paired device', false],
            ['the tool of an agent', false],
            ['the tool of a Bot', false],
            ['a caller it does not know', false],
          ] as const
        ).map(([who, kept]) => ({ part, who, kept })),
      ),
    )(
      'keeps the proof that no agent started a run when its own window retries it, and nowhere else: $who retries $part',
      async ({ part, who, kept }) => {
        const { id } = await stopped(
          `retried-${part}-${who}`.replaceAll(' ', '-'),
          FAILS,
          false,
        );
        const saved = JSON.parse(await readFile(fileOf(id), 'utf8')) as {
          readonly cwd: string;
        };
        await writeFile(
          fileOf(id),
          JSON.stringify({
            ...saved,
            initiator: {
              kind: 'automation',
              automationId: 'schedule-1',
              startedWithoutAgent: 'proof',
            },
          }),
        );
        const request = {
          executionId: id,
          jobId: 'main',
          mode: 'failed',
        } as const;
        if (who === 'a caller it does not know')
          await goOn(part === 'the run' ? 'a retry' : 'a matrix job retry', id);
        else if (who.startsWith('the tool of')) {
          const { dispatchWorktreeAction } =
            await import('../../canopy-tools/worktree-actions');
          expect(
            await dispatchWorktreeAction(
              {
                action:
                  part === 'the run'
                    ? { type: 'pipeline.execution_retry', executionId: id }
                    : {
                        type: 'pipeline.execution_retry_matrix_job',
                        ...request,
                      },
              },
              {
                ...goldenWorktreeActionRuntime(saved.cwd),
                ...(who === 'the tool of a Bot' && {
                  approvalChat: BOT_CHAT,
                }),
              },
            ),
          ).toMatchObject({ ok: true });
        } else {
          const { registerExecutionHandlers } =
            await import('../../pipelines/pipeline-handlers');
          registerExecutionHandlers(() => null);
          const phone =
            who === 'a paired device'
              ? await openTestBridge({
                  id: 52,
                  deviceId: 'phone-1',
                  kind: 'mobile',
                  fullControl: true,
                  isAuthorized: () => true,
                })
              : undefined;
          try {
            expect(
              await (part === 'the run'
                ? invokeIpcFromSender(
                    phone?.contents.id ?? 1,
                    PIPELINE_CHANNELS.RETRY_EXECUTION,
                    id,
                    FORGED,
                  )
                : invokeIpcFromSender(
                    phone?.contents.id ?? 1,
                    PIPELINE_CHANNELS.RETRY_MATRIX_JOB,
                    { ...request, ...FORGED },
                    FORGED,
                  )),
            ).toMatchObject(part === 'the run' ? { success: true } : { id });
          } finally {
            phone?.bridge.destroy();
            phone?.restore();
          }
        }
        await ended(id);
        expect(
          (
            JSON.parse(await readFile(fileOf(id), 'utf8')) as {
              readonly initiator: unknown;
            }
          ).initiator,
        ).toEqual({
          kind: 'automation',
          automationId: 'schedule-1',
          startedWithoutAgent: kept,
          ...(kept && { provenRetried: true }),
        });
        expect(await botsBehindRun(id)).toEqual(NOTED[who]);
      },
    );

    it.each(['its own window', 'a paired device'] as const)(
      'saves no record of how a run started that %s sends with a start over',
      async (who) => {
        const { id } = await stopped(
          `over-${who.replaceAll(' ', '-')}`,
          FAILS,
          false,
        );
        const schedule = { kind: 'automation', automationId: 'schedule-1' };
        const saved = JSON.parse(await readFile(fileOf(id), 'utf8')) as object;
        await writeFile(
          fileOf(id),
          JSON.stringify({
            ...saved,
            initiator: { ...schedule, startedWithoutAgent: 'proof' },
          }),
        );
        const { registerExecutionHandlers } =
          await import('../../pipelines/pipeline-handlers');
        registerExecutionHandlers(() => null);
        const phone =
          who === 'a paired device'
            ? await openTestBridge({
                id: 53,
                deviceId: 'phone-1',
                kind: 'mobile',
                fullControl: true,
                isAuthorized: () => true,
              })
            : undefined;
        try {
          const result = (await invokeIpcFromSender(
            phone?.contents.id ?? 1,
            PIPELINE_CHANNELS.RERUN_EXECUTION,
            id,
            FORGED,
          )) as { success: boolean; data: ExecutionState };
          expect(result.success).toBe(true);
          await ended(result.data.id);
          expect(
            (
              JSON.parse(await readFile(fileOf(result.data.id), 'utf8')) as {
                readonly initiator: unknown;
              }
            ).initiator,
          ).toEqual(schedule);
        } finally {
          phone?.bridge.destroy();
          phone?.restore();
        }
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
