import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { brandEnvName } from '@canopy/execution-engine/brand/env';
import {
  executePipeline,
  rerunPipelineExecution,
  resumePipeline,
  retryMatrixJobExecution,
  retryPipelineExecution,
} from '@canopy/execution-engine/node/pipelines/executor';
import type { ExecutionRuntime } from '@canopy/execution-engine/node/pipelines/executor/types';
import { parsePipelineText } from '@canopy/execution-engine/pipelines/parse-pipeline';
import type { PipelineExecutionInitiator } from '@canopy/execution-engine/types/pipeline';

const ACTIONS = resolve(
  __dirname,
  '../../../../../..',
  'packages/desktop-shared/resources/actions',
);

export type RetriedPart = 'the run' | 'its matrix job';

export interface PausedScheduleRun {
  readonly retry: (
    by: 'a person' | 'an agent' | 'an older core-daemon',
    part: RetriedPart,
  ) => Promise<void>;
  readonly resume: (by: 'a person' | 'an agent' | 'a Bot') => Promise<void>;
  readonly change: (
    initiator: Readonly<Record<string, unknown>>,
  ) => Promise<void>;
  readonly remove: () => Promise<void>;
  readonly resumedByOlderDaemon: (starter: 'kept' | 'lost') => Promise<void>;
  readonly damage: () => Promise<void>;
  readonly isCalledBy: (
    parentExecutionId: string,
    how: { readonly stopped: boolean },
  ) => Promise<void>;
  readonly startOver: (executionId: string) => Promise<PausedScheduleRun>;
}

export function pauseScheduleRun(
  dataRoot: string,
  executionId: string,
  initiator: PipelineExecutionInitiator,
): Promise<PausedScheduleRun> {
  const steps = [1, 2, 3].map((step) => ({
    id: `hold_${step}`,
    run: `printf '%s=true\n' '${brandEnvName('PAUSE')}' >> "$PIPELINE_OUTPUT"`,
  }));
  return stopScheduleRun(dataRoot, executionId, initiator, { steps }, 'paused');
}

export function failScheduleRun(
  dataRoot: string,
  executionId: string,
  initiator: PipelineExecutionInitiator,
): Promise<PausedScheduleRun> {
  const failed = join(dataRoot, `failed-${executionId}`);
  const pause = `printf '%s=true\n' '${brandEnvName('PAUSE')}' >> "$PIPELINE_OUTPUT"`;
  return stopScheduleRun(
    dataRoot,
    executionId,
    initiator,
    {
      strategy: { matrix: { target: ['one'] } },
      steps: [
        { id: 'ready', run: 'true' },
        {
          id: 'work',
          run: `if [ ! -f '${failed}' ]; then touch '${failed}'; exit 1; fi; ${pause}`,
        },
        { id: 'hold', run: pause },
      ],
    },
    'failure',
  );
}

async function stopScheduleRun(
  dataRoot: string,
  executionId: string,
  initiator: PipelineExecutionInitiator,
  main: object,
  stopsAs: 'paused' | 'failure',
): Promise<PausedScheduleRun> {
  const executionsDir = join(dataRoot, 'pipeline-executions');
  await mkdir(executionsDir, { recursive: true });
  const runtime: ExecutionRuntime = {
    isModelBlockedByOrgPolicy: () => Promise.resolve(false),
    isOrgModelPolicyActive: () => Promise.resolve(false),
    executionsDir,
    tempRootDir: join(dataRoot, 'paused-run-temp'),
    bundledActionsDir: ACTIONS,
    getProjectActionsDir: (repoPath) => join(repoPath, 'actions'),
    getProjectPipelinesDir: (repoPath) => join(repoPath, 'pipelines'),
  };
  const handle = await executePipeline(
    parsePipelineText(
      JSON.stringify({
        name: 'Report',
        on: 'dispatch',
        jobs: { main },
      }),
    ),
    {
      cwd: dataRoot,
      pipelineId: 'report',
      executionId,
      scope: 'directory',
      target: { scope: 'directory', path: dataRoot },
      runtime,
      initiationSource: 'automation',
      initiator,
    },
  );
  const { status } = await handle.waitForCompletion();
  if (status !== stopsAs)
    throw new Error(`Expected ${stopsAs}, got ${status}.`);
  return stoppedRun({ dataRoot, executionId, executionsDir, runtime });
}

function stoppedRun(run: {
  readonly dataRoot: string;
  readonly executionId: string;
  readonly executionsDir: string;
  readonly runtime: ExecutionRuntime;
}): PausedScheduleRun {
  const { dataRoot, executionId, executionsDir, runtime } = run;
  const file = join(executionsDir, `${executionId}.json`);
  const read = async (): Promise<Record<string, unknown>> =>
    JSON.parse(await readFile(file, 'utf8')) as Record<string, unknown>;
  return {
    remove: async () => {
      await rm(file, { force: true });
      await rm(join(executionsDir, executionId), {
        recursive: true,
        force: true,
      });
    },
    resume: async (by) => {
      const options = {
        cwd: dataRoot,
        runtime,
        ...(by === 'a person' && { keepsStarter: true as const }),
      };
      await (await resumePipeline(executionId, options)).waitForCompletion();
    },
    retry: async (by, part) => {
      const options = {
        cwd: dataRoot,
        runtime,
        ...(by === 'a person' && { keepsStarter: true as const }),
      };
      const handle = await (part === 'the run'
        ? retryPipelineExecution(executionId, options)
        : retryMatrixJobExecution(
            { executionId, jobId: 'main', mode: 'failed' },
            options,
          ));
      const { status } = await handle.waitForCompletion();
      if (status !== 'paused')
        throw new Error(`Expected a pause, got ${status}.`);
      if (by !== 'an older core-daemon') return;
      const state = await read();
      const {
        startedWithoutAgent: _starter,
        provenPausedMs: _stops,
        provenRetried: _retried,
        ...initiator
      } = state.initiator as Record<string, unknown>;
      void [_starter, _stops, _retried];
      await writeFile(file, JSON.stringify({ ...state, initiator }));
    },
    resumedByOlderDaemon: async (starter) => {
      const state = await read();
      const { startedWithoutAgent, provenPausedMs, ...initiator } =
        state.initiator as Record<string, unknown>;
      await writeFile(
        file,
        JSON.stringify({
          ...state,
          paused_ms: Number(state.paused_ms ?? 0) + 1_000,
          initiator:
            starter === 'kept'
              ? { ...initiator, startedWithoutAgent, provenPausedMs }
              : initiator,
        }),
      );
    },
    damage: () => writeFile(file, '{'),
    isCalledBy: async (parentExecutionId, { stopped }) => {
      const { paused_at: pausedAt, ...state } = await read();
      await writeFile(
        file,
        JSON.stringify({
          ...state,
          ...(stopped ? { paused_at: pausedAt } : { status: 'running' }),
          parent_execution_id: parentExecutionId,
          execution_context: 'personal',
        }),
      );
    },
    startOver: async (newId) => {
      const { paused_at: _pausedAt, ...state } = await read();
      void _pausedAt;
      await writeFile(
        file,
        JSON.stringify({
          ...state,
          status: 'failure',
          completed_at: new Date().toISOString(),
        }),
      );
      const handle = await rerunPipelineExecution(executionId, {
        cwd: dataRoot,
        runtime,
        executionId: newId,
      });
      const { status } = await handle.waitForCompletion();
      if (status !== 'paused')
        throw new Error(`Expected a pause, got ${status}.`);
      return stoppedRun({ ...run, executionId: newId });
    },
    change: async (fields) => {
      const state = await read();
      await writeFile(
        file,
        JSON.stringify({
          ...state,
          initiator: { ...(state.initiator as object), ...fields },
        }),
      );
    },
  };
}
