import { EventEmitter } from 'node:events';
import { mkdtemp, readFile, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import {
  CanopyOperationError,
  type CanopyHandlerContext,
} from '@canopy/core-runtime';
import {
  createFilesystemScopeResolver,
  readNativeRootIdentity,
} from '@canopy/core-runtime/node';
import {
  PipelineHostSupervisor,
  type PipelineHostRequestMessage,
  type PipelineHostLaunch,
} from '@canopy/core-runtime/node/pipeline/host';
import {
  WorkerPipelineExecutionErrorSchema,
  type WorkerPipelineExecutionStartParams,
  type WorkerPipelineHostLaunch,
} from '@canopy/protocol/canopy-core';
import { createDaemonPipelineRuntime } from '@canopy/execution-engine/node/pipelines/daemon-host/runtime';
import {
  executePipeline,
  loadExecutionState,
} from '@canopy/execution-engine/node/pipelines/executor';
import { projectPipelineExecution } from '@canopy/execution-engine/node/pipelines/execution-projection';
import { parsePipelineText } from '@canopy/execution-engine/pipelines/parse-pipeline';
import { createDaemonPipelineModule } from '../pipelines';
import {
  seedFilesystemRecords,
  SCOPES,
  worktreeHome,
} from './filesystem-fixtures';

export const BUNDLED_ACTIONS = path.resolve(
  __dirname,
  '../../../../packages/desktop-shared/resources/actions',
);

export async function seedPipelineWorktree(dataRoot: string): Promise<string> {
  await seedFilesystemRecords(dataRoot);
  return worktreeHome(dataRoot, SCOPES.single.workspaceId);
}

export function pipelineLaunch(
  worktree: string,
  pipeline: WorkerPipelineHostLaunch['pipeline'],
  overrides: Partial<WorkerPipelineHostLaunch> = {},
): WorkerPipelineHostLaunch {
  return {
    pipeline,
    cwd: worktree,
    repoPath: worktree,
    bundledActionsDir: BUNDLED_ACTIONS,
    env: {},
    secretEnv: {},
    ...overrides,
  };
}

export function stalledWorktreeStart(worktree: string): {
  params: WorkerPipelineExecutionStartParams;
  pipelineLaunch: WorkerPipelineHostLaunch;
  processEnvironment: Record<string, string>;
} {
  return {
    params: {
      executionId: 'stalled',
      pipelineId: 'workflow',
      definitionSource: 'inline',
      runScope: 'worktree',
      ...SCOPES.single,
      owner: 'personal',
      initiationSource: 'user',
    },
    pipelineLaunch: pipelineLaunch(worktree, {
      name: 'Workflow',
      on: 'dispatch',
      jobs: {
        run: { steps: [{ id: 'mark', run: 'echo started >> effects.txt' }] },
      },
    }),
    processEnvironment: { PATH: process.env.PATH ?? '' },
  };
}

export async function stalledStartFailure(
  reply: 'timeout' | 'malformed',
  seed = seedPipelineWorktree,
): Promise<CanopyOperationError> {
  const directory = await mkdtemp(path.join(tmpdir(), 'stalled-'));
  try {
    const root = await realpath(directory);
    return await runStalledStart(reply, root, await seed(root));
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

async function runStalledStart(
  reply: 'timeout' | 'malformed',
  root: string,
  worktree: string,
): Promise<CanopyOperationError> {
  const executionsDir = path.join(root, 'pipeline-executions');
  const launch = stalledWorktreeStart(worktree);
  const signal = new AbortController().signal;
  const execution = {
    childEnvironment: launch.processEnvironment,
    pipelineLaunch: launch.pipelineLaunch,
    pipelineOrigin: { desktopPeer: false },
  };
  const saved = Promise.withResolvers<void>();
  const messages: string[] = [];
  const run = async ({
    params,
    launch,
    processEnvironment,
  }: PipelineHostLaunch): Promise<unknown> => {
    const { workspaceId, worktreeId } = SCOPES.single;
    const runtime = createDaemonPipelineRuntime({
      executionsDir,
      bundledActionsDir: launch.bundledActionsDir,
      processEnvironment,
      worktree: { workspaceId, worktreeId, path: launch.cwd },
    });
    const handle = await executePipeline(
      parsePipelineText(JSON.stringify(launch.pipeline)),
      {
        runtime,
        createOnly: true,
        executionId: params.executionId,
        pipelineId: params.pipelineId,
        cwd: launch.cwd,
        repoPath: launch.repoPath,
        env: {},
        scope: 'worktree',
        projectId: workspaceId,
        worktreeId,
        executionContext: 'personal',
        target: {
          scope: 'worktree',
          workspace_id: workspaceId,
          worktree_id: worktreeId,
          path: launch.cwd,
          created: false,
        },
      },
    );
    const state = await handle.waitForCompletion();
    expect(state.status).toBe('success');
    return projectPipelineExecution(state);
  };
  const child = (): EventEmitter & {
    pid: undefined;
    kill: jest.Mock<boolean, []>;
    postMessage: (message: PipelineHostRequestMessage) => void;
  } => {
    const host = Object.assign(new EventEmitter(), {
      pid: undefined,
      kill: jest.fn(() => true),
      postMessage: ({ id, request }: PipelineHostRequestMessage): void => {
        messages.push(request.op);
        const respond = (value: unknown): void => {
          host.emit('message', { kind: 'response', id, ok: true, value });
        };
        if (request.op !== 'start') {
          respond({});
          return;
        }
        void run(request.start).then(
          (value) => {
            if (request.start.params.executionId !== 'stalled')
              return respond(value);
            saved.resolve();
            if (reply === 'malformed') respond({});
          },
          (error: unknown) => {
            if (request.start.params.executionId === 'stalled')
              saved.reject(error);
            host.emit('message', {
              kind: 'response',
              id,
              ok: false,
              error: { code: 'start_failed', message: String(error) },
            });
          },
        );
      },
    });
    return host;
  };
  const host = child();
  const replacement = child();
  const spawn = jest
    .fn()
    .mockReturnValueOnce(host)
    .mockReturnValue(replacement);
  const { module } = createDaemonPipelineModule({
    dataRoot: root,
    secureDataRoot: path.join(root, 'secure'),
    agentCustody: 'daemon',
    codexMcpLauncher: { command: process.execPath, args: [] },
    obligations: {},
    hosts: {
      launch: spawn,
      probe: () => Promise.reject(new Error('Unexpected probe')),
      shutdown: () => Promise.resolve(),
    },
    resolveScope: await createFilesystemScopeResolver({
      canonicalDataRoot: root,
      authorityId: 'authority',
      targetId: 'in_process_worker',
      coworkManagedDirName: '.canopy',
      paths: path,
      rootIdentity: readNativeRootIdentity,
    }),
  });
  const handler =
    module.handlers.instructions['worker.pipeline.execution.start'];
  if (!handler) throw new Error('Missing start handler');
  const start = (executionId: string, ownerBound = false): Promise<unknown> => {
    const context: CanopyHandlerContext = {
      requestId: executionId,
      metadata: { idempotencyKey: executionId },
      signal,
      caller: {
        principalId: 'cli',
        clientInstanceId: 'cli',
        authorityId: 'authority',
        interfaceKind: 'cli',
        grants: [],
      },
      execution: ownerBound
        ? {
            ...execution,
            pipelineLaunch: { ...execution.pipelineLaunch, ownerBound: true },
          }
        : execution,
    };
    return Promise.resolve(handler({ ...launch.params, executionId }, context));
  };
  const starts = jest.spyOn(PipelineHostSupervisor.prototype, 'start');
  try {
    jest.useFakeTimers({
      advanceTimers: true,
      doNotFake: [
        'setImmediate',
        'nextTick',
        'queueMicrotask',
        'performance',
        'Date',
      ],
    });
    await expect(start('finished')).resolves.toMatchObject({
      execution: { status: 'success' },
    });
    const supervisor: unknown = starts.mock.contexts[0];
    if (!(supervisor instanceof PipelineHostSupervisor))
      throw new Error('Missing supervisor');
    const first = start('stalled').catch((error: unknown) => error);
    await Promise.race([
      saved.promise,
      first.then((error) => {
        throw error;
      }),
    ]);
    const joined = start('stalled').catch((error: unknown) => error);
    const repeated = supervisor
      .start(launch.params, signal, { env: {} }, execution)
      .catch((error: unknown) => error);
    const occupied = { payload: { code: 'worker.pipeline.startFailed' } };
    if (reply === 'timeout') await jest.advanceTimersByTimeAsync(30_000);
    else await jest.advanceTimersByTimeAsync(0);
    expect(host.kill).toHaveBeenCalledTimes(1);
    await expect(start('finished')).rejects.toMatchObject(occupied);
    await jest.advanceTimersByTimeAsync(5000);
    expect(messages).toEqual(
      reply === 'timeout'
        ? ['configure', 'start', 'start']
        : ['configure', 'start', 'start', 'get'],
    );
    const failure = await first;
    if (!(failure instanceof CanopyOperationError))
      throw new Error('Expected a typed start failure');
    expect(await joined).toBe(failure);
    expect(await repeated).toBe(failure);
    WorkerPipelineExecutionErrorSchema.parse(failure.payload);
    await expect(start('stalled')).rejects.toMatchObject({
      payload: failure.payload,
    });
    await expect(start('finished')).rejects.toMatchObject(occupied);
    await expect(start('fresh')).rejects.toMatchObject({
      payload: { code: 'worker.pipeline.hostUnavailable' },
    });
    host.emit('exit', 1);
    jest.useRealTimers();
    await expect(start('stalled', true)).rejects.toMatchObject(occupied);
    await expect(
      supervisor.start(launch.params, signal, { env: {} }, execution),
    ).rejects.toMatchObject(occupied);
    await expect(start('finished')).rejects.toMatchObject(occupied);
    expect(spawn).toHaveBeenCalledTimes(1);
    expect((await loadExecutionState('stalled', executionsDir))?.status).toBe(
      'success',
    );
    await expect(start('fresh')).resolves.toMatchObject({
      execution: { status: 'success' },
    });
    await expect(start('stalled')).rejects.toMatchObject(occupied);
    expect(spawn).toHaveBeenCalledTimes(2);
    expect(
      (await readFile(path.join(worktree, 'effects.txt'), 'utf8'))
        .trim()
        .split(/\r?\n/),
    ).toEqual(['started', 'started', 'started']);
    return failure;
  } finally {
    host.emit('exit', 1);
    replacement.emit('exit', 0);
    jest.useRealTimers();
    const supervisor: unknown = starts.mock.contexts[0];
    starts.mockRestore();
    if (supervisor instanceof PipelineHostSupervisor) await supervisor.stop();
  }
}
