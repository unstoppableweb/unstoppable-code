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
const SOURCE = { source: 'startup.service.interrupted_work_recovery' };
const EMPTY: InterruptedWorkScan = {
  chatScopes: [],
  pipelineIds: [],
  daemonCommitHookIds: [],
  errors: [],
};

class Helper extends EventEmitter {
  part = '';
  kills = 0;
  kill(): boolean {
    this.kills += 1;
    return true;
  }
  postMessage(message: { part: string }): void {
    this.part = message.part;
  }
  answer(result: Partial<InterruptedWorkScan>): void {
    this.emit('message', { result: { ...EMPTY, ...result } });
  }
}

const helpers: Helper[] = [];
const settle = jest.fn<Promise<void>, [unknown, unknown]>(() =>
  Promise.resolve(),
);
const getState = jest.fn<Promise<void>, [unknown]>(() => Promise.resolve());
const report = jest.fn<void, [Error, unknown]>();
const logWarn = jest.fn<void, [string, unknown]>();
const sweep = jest.fn<Promise<number>, [unknown]>(() => Promise.resolve(0));

const MOCKS: Readonly<Record<string, () => unknown>> = {
  '../helper-process': () => ({
    forkHelperProcess: (): Helper => {
      const helper = new Helper();
      helpers.push(helper);
      return helper;
    },
  }),
  '../interrupted-work-scan-message': () => ({
    interruptedWorkScanStartMessage: (_dir: string, part: string): unknown => ({
      part,
    }),
  }),
  '../main-process-logging': () => ({ logMainProcessWarn: logWarn }),
  '@canopy/desktop-instrumentation/node': () => ({
    reportMainAppError: report,
  }),
  '../../services/chat-state-service': () => ({
    getChatStateService: (): unknown => ({ getState }),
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
  '@canopy/execution-engine/pipelines/store': () => ({
    reconcileStoredPipelineIndex: (): unknown => ({ ok: true }),
  }),
  '@canopy/core-runtime/node/pipeline': () => ({
    isDaemonPipelineDefinitionOwner: (): boolean => true,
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

const reported = (): unknown[] =>
  report.mock.calls.map(([error, source]) => [error.message, source]);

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
  describe('CAN-9913: the startup chat scan', () => {
    let exitListeners: number;

    beforeEach(() => {
      helpers.length = 0;
      for (const mock of [settle, getState, report, logWarn, sweep])
        mock.mockClear();
      exitListeners = process.listenerCount('exit');
    });

    afterEach(() => {
      jest.useRealTimers();
      expect(process.listenerCount('exit')).toBe(exitListeners);
    });

    it('opens on the workflow half and settles the chats when their scan ends', () =>
      withStartup(
        async ({
          recoverInterruptedWorkAtStartup,
          sweepInterruptedPipelinesAtStartup,
        }) => {
          const recovered = recoverInterruptedWorkAtStartup();
          const workflows = await helperAt(0);
          expect(workflows.part).toBe('workflows');
          workflows.answer({ pipelineIds: ['run-1'] });
          await recovered;
          expect(workflows.kills).toBe(1);
          expect(helpers).toHaveLength(1);

          await sweepInterruptedPipelinesAtStartup();
          expect(sweep).toHaveBeenCalledWith(['run-1']);
          expect(settle).not.toHaveBeenCalled();

          const chats = await helperAt(1);
          expect(chats.part).toBe('chats');
          chats.answer({ chatScopes: [SCOPE] });
          await settled();
          expect(chats.kills).toBe(1);
          expect(settle).toHaveBeenCalledTimes(1);
          expect(settle.mock.calls[0]?.[0]).toEqual([SCOPE]);
          expect(getState).not.toHaveBeenCalled();
          expect(report).not.toHaveBeenCalled();
          expect(sweepInterruptedPipelinesAtStartup()).toBeNull();
          await settled();
          expect(helpers).toHaveLength(2);
        },
      ));

    it('keeps the errors of the two halves apart and uses what each found', () =>
      withStartup(
        async ({
          recoverInterruptedWorkAtStartup,
          sweepInterruptedPipelinesAtStartup,
        }) => {
          const recovered = recoverInterruptedWorkAtStartup();
          (await helperAt(0)).answer({
            pipelineIds: ['run-1'],
            errors: ['workflow error'],
          });
          await expect(recovered).rejects.toThrow('workflow error');
          await sweepInterruptedPipelinesAtStartup();
          expect(sweep).toHaveBeenCalledWith(['run-1']);
          (await helperAt(1)).answer({
            chatScopes: [SCOPE],
            errors: ['chat error'],
          });
          await settled();
          expect(settle).toHaveBeenCalledTimes(1);
          expect(logWarn).toHaveBeenCalledTimes(1);
          expect(report).toHaveBeenCalledTimes(1);
          expect(reported()).toEqual([['chat error', SOURCE]]);
        },
      ));

    it('still scans the chats after the workflow helper died, and reports a dead chat helper', () =>
      withStartup(
        async ({
          recoverInterruptedWorkAtStartup,
          sweepInterruptedPipelinesAtStartup,
        }) => {
          const recovered = recoverInterruptedWorkAtStartup();
          (await helperAt(0)).emit('exit', 7);
          await expect(recovered).rejects.toThrow('exited (7)');
          expect(sweepInterruptedPipelinesAtStartup()).toBeNull();
          const chats = await helperAt(1);
          chats.emit('exit', 9);
          await settled();
          expect(chats.kills).toBe(1);
          expect(settle).not.toHaveBeenCalled();
          expect(reported()).toEqual([
            ['Interrupted work scan exited (9)', SOURCE],
          ]);
        },
      ));

    it('stops each helper after its own 120 s', () =>
      withStartup(
        async ({
          recoverInterruptedWorkAtStartup,
          sweepInterruptedPipelinesAtStartup,
        }) => {
          jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick'] });
          const recovered = recoverInterruptedWorkAtStartup();
          const refused = expect(recovered).rejects.toThrow('timed out');
          const workflows = await helperAt(0);
          jest.advanceTimersByTime(119_999);
          expect(workflows.kills).toBe(0);
          jest.advanceTimersByTime(1);
          await refused;
          expect(workflows.kills).toBe(1);
          void sweepInterruptedPipelinesAtStartup();
          const chats = await helperAt(1);
          jest.advanceTimersByTime(119_999);
          expect(chats.kills).toBe(0);
          jest.advanceTimersByTime(1);
          await settled();
          expect(chats.kills).toBe(1);
          expect(report).toHaveBeenCalledTimes(1);
        },
      ));

    it('stops a running chat helper when the app exits', () =>
      withStartup(
        async ({
          recoverInterruptedWorkAtStartup,
          sweepInterruptedPipelinesAtStartup,
        }) => {
          const before = new Set(process.listeners('exit'));
          const recovered = recoverInterruptedWorkAtStartup();
          (await helperAt(0)).answer({});
          await recovered;
          void sweepInterruptedPipelinesAtStartup();
          const chats = await helperAt(1);
          const added = process
            .listeners('exit')
            .filter((listener) => !before.has(listener));
          expect(added).toHaveLength(1);
          for (const listener of added) Reflect.apply(listener, process, [0]);
          expect(chats.kills).toBe(1);
          chats.answer({});
          await settled();
        },
      ));

    it('reads no chat scope in the workflow half and no workflow run in the chat half', async () => {
      const root = await mkdtemp(join(tmpdir(), 'startup-chat-scan-'));
      try {
        const workspaces = join(root, 'workspaces');
        const executions = join(root, 'executions');
        for (let index = 0; index < 5; index += 1) {
          const chats = join(workspaces, `ws-${index}`, 'chats');
          await mkdir(chats, { recursive: true });
          await writeFile(join(chats, 'wt.json'), '{damaged');
        }
        await mkdir(executions);
        await writeFile(join(executions, 'run-1.json'), '{"status":"running"}');

        const workflows = await scanInterruptedWork([], executions);
        expect(workflows).toEqual({ ...EMPTY, pipelineIds: ['run-1'] });

        const chats = await scanInterruptedWork([workspaces], undefined);
        expect(chats.chatScopes).toHaveLength(5);
        expect(chats.errors).toHaveLength(5);
        expect(chats.pipelineIds).toEqual([]);

        const all = await scanInterruptedWork([workspaces], executions);
        expect(all.chatScopes).toHaveLength(5);
        expect(all.pipelineIds).toEqual(['run-1']);
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    });
  });
}
