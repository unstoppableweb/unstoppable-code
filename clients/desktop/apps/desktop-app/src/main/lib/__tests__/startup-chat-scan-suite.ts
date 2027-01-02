import { EventEmitter } from 'node:events';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type * as StartupModule from '../interrupted-work-recovery';
import {
  scanInterruptedWork,
  type InterruptedWorkScan,
} from '../interrupted-work-scan-worker';

const SCOPE = { projectId: 'p', worktreeId: 'w' };

class Helper extends EventEmitter {
  kill(): boolean {
    return true;
  }
  postMessage(): void {}
  answer(result: Partial<InterruptedWorkScan>): void {
    this.emit('message', {
      result: {
        chatScopes: [],
        pipelineIds: [],
        daemonCommitHookIds: [],
        errors: [],
        ...result,
      },
    });
  }
}

const helpers: Helper[] = [];
const settle = jest.fn(() => Promise.resolve());
const sweep = jest.fn(() => Promise.resolve(0));

const MOCKS: Readonly<Record<string, () => unknown>> = {
  '../helper-process': () => ({
    forkHelperProcess: (): Helper => {
      const helper = new Helper();
      helpers.push(helper);
      return helper;
    },
  }),
  '../interrupted-work-scan-message': () => ({
    interruptedWorkScanStartMessage: (): unknown => ({}),
  }),
  '../main-process-logging': () => ({
    logMainProcessWarn: (): void => undefined,
  }),
  '@canopy/desktop-instrumentation/node': () => ({
    reportMainAppError: (): void => undefined,
  }),
  '../../pipelines/execution-runtime': () => ({
    createElectronExecutionRuntime: (): unknown => ({
      executionsDir: 'unused',
    }),
  }),
  '../../pipelines/pipeline-install-intents': () => ({
    whenPipelineInstallsRecovered: (): Promise<void> => Promise.resolve(),
  }),
  '../../pipelines/pipeline-owner-fence': () => ({
    configureDesktopPipelineOwnerFence: (): Promise<void> => Promise.resolve(),
  }),
  '../../pipelines/pipeline-worker-dispatch': () => ({
    sweepOrphanedPipelinesThroughLocalWorker: sweep,
  }),
  '../../pipelines/daemon-pipeline-route-context': () => ({
    resolvePipelineDaemonRoute: (): Promise<unknown> =>
      Promise.resolve({
        catchUpDaemonCommitHooksFor: (): Promise<void> => Promise.resolve(),
        followSurvivingDaemonRuns: (): Promise<void> => Promise.resolve(),
      }),
  }),
  '../../terminal/claude-terminal-turn-recovery': () => ({
    recoverClaudeTerminalTurns: settle,
  }),
  '../../terminal/claude-terminal-watcher-recovery': () => ({
    recoverTerminalWatchersAtStartup: (): void => undefined,
  }),
};

async function withStartup(
  test: (startup: typeof StartupModule) => Promise<void>,
): Promise<void> {
  jest.resetModules();
  for (const [module, factory] of Object.entries(MOCKS))
    jest.doMock(module, factory);
  try {
    await jest.isolateModulesAsync(async () => {
      await test(await import('../interrupted-work-recovery'));
    });
  } finally {
    for (const module of Object.keys(MOCKS)) jest.dontMock(module);
  }
}

const settled = async (): Promise<void> => {
  for (let turn = 0; turn < 20; turn += 1)
    await new Promise((resolve) => {
      setImmediate(resolve);
    });
};

async function helperAt(index: number): Promise<Helper> {
  await settled();
  const helper = helpers[index];
  if (!helper) throw new Error(`Helper ${index} was not started`);
  return helper;
}

export function registerStartupChatScanGolden(): void {
  describe('the search for work an earlier app run left', () => {
    beforeEach(() => {
      helpers.length = 0;
      settle.mockClear();
      sweep.mockClear();
    });

    it('recovers the workflow runs and the chats it found, though each half also met an error', () =>
      withStartup(async (startup) => {
        const recovered = startup.recoverInterruptedWorkAtStartup();
        (await helperAt(0)).answer({
          pipelineIds: ['run-1'],
          errors: ['workflow error'],
        });
        await expect(recovered).rejects.toThrow('workflow error');
        await startup.sweepInterruptedPipelinesAtStartup();
        expect(sweep).toHaveBeenCalledWith(['run-1']);
        (await helperAt(1)).answer({
          chatScopes: [SCOPE],
          errors: ['chat error'],
        });
        await settled();
        expect(settle).toHaveBeenCalledWith([SCOPE], expect.any(Number));
      }));

    it('still recovers the chats after the search for workflow runs died', () =>
      withStartup(async (startup) => {
        const recovered = startup.recoverInterruptedWorkAtStartup();
        (await helperAt(0)).emit('exit', 7);
        await expect(recovered).rejects.toThrow('exited (7)');
        expect(startup.sweepInterruptedPipelinesAtStartup()).toBeNull();
        (await helperAt(1)).answer({ chatScopes: [SCOPE] });
        await settled();
        expect(settle).toHaveBeenCalledWith([SCOPE], expect.any(Number));
      }));

    it('finds a workflow run that was still running, and a chat file in the old format also when it is damaged', async () => {
      const root = await mkdtemp(join(tmpdir(), 'startup-chat-scan-'));
      try {
        const workspaces = join(root, 'workspaces');
        const executions = join(root, 'executions');
        const chats = join(workspaces, 'ws', 'chats');
        await mkdir(chats, { recursive: true });
        await writeFile(join(chats, 'wt.json'), '{damaged');
        await mkdir(executions);
        await writeFile(join(executions, 'run-1.json'), '{"status":"running"}');
        await writeFile(
          join(executions, 'run-2.json'),
          '{"status":"completed"}',
        );
        const found = await scanInterruptedWork([workspaces], executions);
        expect(found.pipelineIds).toEqual(['run-1']);
        expect(found.chatScopes).toHaveLength(1);
        expect(found.errors).toHaveLength(1);
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    });
  });
}
