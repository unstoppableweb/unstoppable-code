import { isClaudeWorkerAccountEnvKey } from '@canopy/core-runtime/node/agent/claude-worker-launch/env';
import {
  IPC_CHANNELS,
  PIPELINE_EDITOR_PROJECT_ID,
} from '@canopy/desktop-shared/types';
import type { StructuredHelperDispatchOptions } from '../../integration/structured-helper-dispatch';
import type * as WorkersStore from '../../../renderer/src/stores/workersStore';
import { endMock } from './end-mock';

const LOCAL = 1;
const PAIRED = 2;
const LIST = 'core.agent.claudeWorker.list';
const CANCEL = 'core.agent.claudeWorker.cancel';
const RETRY = 'core.agent.claudeWorker.retry';
const STAGE = 'core.agent.claudeWorker.stage';
const RUN = 'worker.agent.claudeWorker.run';
const RESULT = 'worker.agent.claudeWorker.result';

const worker = (
  workerId: string,
  projectId: string,
  worktreeId: string,
): Record<string, unknown> => ({
  workerId,
  workerRunId: `run-${workerId}`,
  kind: 'worktree_summary',
  label: workerId,
  status: 'running',
  startedAt: 1,
  projectId,
  worktreeId,
  canRetry: true,
});
const OWN = worker(
  'worker-own',
  PIPELINE_EDITOR_PROJECT_ID,
  'wf-0f8a3c1e-5b2d-4e6f-9a7b-1c2d3e4f5a6b',
);
const SHOP = worker('worker-shop', 'shop', 'release');

interface Call {
  readonly operation: string;
  readonly params: Record<string, unknown>;
}

interface Desktop {
  up: boolean;
  anotherBuild: boolean;
  profile: Record<string, string>;
  results: Record<string, unknown>[];
  readonly calls: Call[];
  readonly inMain: jest.Mock;
  readonly invoke: (
    channel: string,
    sender: number,
    ...args: unknown[]
  ) => Promise<unknown>;
  readonly runHelper: (
    options: Partial<StructuredHelperDispatchOptions<{ ok: boolean }>>,
  ) => Promise<unknown>;
}

async function withDesktop(
  test: (desktop: Desktop) => Promise<void>,
): Promise<void> {
  const handlers = new Map<
    string,
    (event: object, ...args: unknown[]) => unknown
  >();
  const calls: Call[] = [];
  const inMain = jest.fn(() => Promise.resolve({ value: null, usage: {} }));
  const quits: (() => void)[] = [];
  let runs = 0;
  const answer = (operation: string): unknown => {
    switch (operation) {
      case LIST:
        return { workers: [OWN, SHOP] };
      case CANCEL:
        return {
          workerId: 'worker-shop',
          workerRunId: 'run-worker-shop',
          cancelled: true,
          status: 'cancelled',
        };
      case RETRY:
        return {
          workerId: 'worker-shop',
          workerRunId: 'run-worker-shop',
          previousWorkerId: 'worker-shop',
          previousWorkerRunId: 'run-worker-shop',
          worker: SHOP,
        };
      case STAGE:
        runs += 1;
        return { workerRunId: `run-${runs}` };
      case RUN:
        return { workerRunId: `run-${runs}`, workerId: `worker-${runs}` };
      case RESULT:
        return {
          workerRunId: `run-${runs}`,
          workerId: `worker-${runs}`,
          ...desktop.results.shift(),
        };
      default:
        throw new Error(`Unexpected ${operation}.`);
    }
  };
  const send = (
    operation: string,
    params: Record<string, unknown>,
  ): Promise<unknown> => {
    calls.push({ operation, params });
    return Promise.resolve(answer(operation));
  };
  const bindings: Record<string, () => object> = {
    '../../ipc/register': () => ({
      registerIpcHandler: handlers.set.bind(handlers),
    }),
    '../../lib/window-send': () => ({ sendToWindow: () => undefined }),
    '../../remote-control/host/bridge-window': () => ({
      isRemoteBridgeSender: ({ id }: { id: number }): boolean => id === PAIRED,
    }),
    '../electron-daemon-owner': () => ({
      isDaemonOwnerUnavailable: () => false,
      onDaemonOwnerQuit: (quit: () => void) => quits.push(quit),
      ensureDaemonAgentOwnerSettlement: () => Promise.resolve(),
      getDaemonPipelineOwnerClient: () =>
        desktop.up
          ? Promise.resolve({
              query: send,
              instruction: send,
              openStream: () => Promise.resolve({ close: () => undefined }),
            })
          : Promise.reject(new Error('Service down')),
    }),
    '../electron-daemon-access': () => ({
      isAdmittedAnotherBuildDaemon: () => desktop.anotherBuild,
    }),
    '../../lib/preferences-store': () => ({
      readPreferencesFile: () =>
        Promise.resolve({ canopyBackgroundProcessesMode: 'terminal' }),
    }),
    '../../feature-flags': () => ({
      getFeatureFlagService: () => ({ isEnabled: () => true }),
    }),
    '../../helper-runs/helper-claude-profile': () => ({
      helperProfileEnvironment: () => ({
        profileEnvironment: desktop.profile,
      }),
    }),
    '../../integration/displaced-claude-launch-gate': () => ({}),
    '../../integration/codex-report-only': () => ({}),
    '../../codex/runtime-service': () => ({}),
    '../../agents/claude-process-host-runner': () => ({}),
    '../../lib/user-environment-runtime': () => ({}),
    '@canopy/desktop-shared/lib/structured-helper-query': () => ({
      ...jest.requireActual<object>(
        '@canopy/desktop-shared/lib/structured-helper-query',
      ),
      runClaudeStructuredHelperQuery: inMain,
    }),
  };
  const accountEnv = Object.entries(process.env).filter(
    ([name]) =>
      isClaudeWorkerAccountEnvKey(name) || /^(ANTHROPIC|CLAUDE)_/i.test(name),
  );
  for (const [name] of accountEnv) delete process.env[name];
  let runHelper: Desktop['runHelper'] = () =>
    Promise.reject(new Error('The helper did not load.'));
  const desktop: Desktop = {
    up: true,
    anotherBuild: false,
    profile: {},
    results: [],
    calls,
    inMain,
    invoke: async (channel, sender, ...args) =>
      await handlers.get(channel)?.({ sender: { id: sender } }, ...args),
    runHelper: (options) => runHelper(options),
  };
  jest.resetModules();
  try {
    await jest.isolateModulesAsync(async () => {
      for (const [path, factory] of Object.entries(bindings))
        jest.doMock(path, factory);
      const { registerWorkerHandlers } = await import('../../ipc/workers');
      registerWorkerHandlers({
        getMainWindow: () => null,
        getAppAdvisorWindow: () => null,
      });
      const { runStructuredHelper } =
        await import('../../integration/structured-helper-dispatch');
      const { runInHelperWorker } =
        await import('@canopy/desktop-shared/node/lib/helper-worker-context');
      runHelper = (options): Promise<unknown> =>
        runInHelperWorker(
          { helperRunId: 'helper-1', kind: 'worktree_summary' },
          () =>
            runStructuredHelper({
              kind: 'worktree_summary',
              label: 'Worktree Summary',
              provider: 'claude',
              executionHarness: 'claude',
              repoPath: '/repo',
              model: 'haiku',
              maxTurns: 1,
              systemPrompt: 'system',
              userMessage: 'Summarize the task.',
              schema: { type: 'object' },
              isResult: (value): value is { ok: boolean } =>
                typeof value === 'object' && value !== null && 'ok' in value,
              settingSources: [],
              permission: { tools: [] },
              localMemoryEnabled: false,
              ...options,
            }),
        );
    });
    await test(desktop);
  } finally {
    for (const quit of quits) quit();
    for (const path of Object.keys(bindings)) endMock(path);
    for (const [name, value] of accountEnv) process.env[name] = value;
  }
}

const sentTo = (desktop: Desktop, operation: string): unknown[] =>
  desktop.calls
    .filter((call) => call.operation === operation)
    .map((call) => call.params);

async function withWindowStore(
  list: jest.Mock,
  test: (
    store: typeof WorkersStore.useWorkersStore,
    started: (event: unknown) => void,
  ) => Promise<void>,
): Promise<void> {
  const saved = Object.getOwnPropertyDescriptor(globalThis, 'window');
  let started: (event: unknown) => void = () => undefined;
  const ignore = () => (): void => undefined;
  Object.defineProperty(globalThis, 'window', {
    configurable: true,
    value: {
      api: {
        workers: {
          list,
          onStarted: (listener: typeof started) => {
            started = listener;
            return (): void => undefined;
          },
          onUpdated: ignore,
          onExited: ignore,
        },
      },
    },
  });
  jest.useFakeTimers();
  try {
    let store: typeof WorkersStore.useWorkersStore | undefined;
    await jest.isolateModulesAsync(async () => {
      store = (await import('../../../renderer/src/stores/workersStore'))
        .useWorkersStore;
    });
    if (!store) throw new Error('The store did not load.');
    await test(store, (event) => started(event));
  } finally {
    jest.clearAllTimers();
    jest.useRealTimers();
    if (saved) Object.defineProperty(globalThis, 'window', saved);
    else Reflect.deleteProperty(globalThis, 'window');
  }
}

export function registerDaemonWorkersListSuite(): void {
  describe('background workers come from the background service only (CAN-9905)', () => {
    it('lists, cancels and retries them there, and keeps a workflow assistant from a paired device', async () => {
      await withDesktop(async (desktop) => {
        await expect(
          desktop.invoke(IPC_CHANNELS.workersList, LOCAL),
        ).resolves.toEqual([
          expect.objectContaining({ workerId: 'worker-own' }),
          expect.objectContaining({ workerId: 'worker-shop' }),
        ]);
        await expect(
          desktop.invoke(IPC_CHANNELS.workersList, PAIRED),
        ).resolves.toEqual([
          expect.objectContaining({ workerId: 'worker-shop' }),
        ]);
        for (const [channel, operation, extra] of [
          [IPC_CHANNELS.workerCancel, CANCEL, {}],
          [IPC_CHANNELS.workerRetry, RETRY, { inPlace: true }],
        ] as const) {
          await expect(
            desktop.invoke(channel, PAIRED, 'worker-own'),
          ).rejects.toThrow("isn't available");
          expect(sentTo(desktop, operation)).toEqual([]);
          await desktop.invoke(channel, PAIRED, 'worker-shop');
          await desktop.invoke(channel, LOCAL, 'worker-own');
          expect(sentTo(desktop, operation)).toEqual([
            { workerId: 'worker-shop', ...extra },
            { workerId: 'worker-own', ...extra },
          ]);
        }
      });
    }, 60_000);

    it('says it is unavailable while the service is down, and lets no paired device past the check', async () => {
      await withDesktop(async (desktop) => {
        desktop.up = false;
        const unavailable = {
          payload: {
            kind: 'unavailable',
            code: 'core.agent.claudeWorker.unavailable',
          },
        };
        for (const sender of [LOCAL, PAIRED]) {
          await expect(
            desktop.invoke(IPC_CHANNELS.workersList, sender),
          ).rejects.toMatchObject(unavailable);
          for (const channel of [
            IPC_CHANNELS.workerCancel,
            IPC_CHANNELS.workerRetry,
          ])
            await expect(
              desktop.invoke(channel, sender, 'worker-shop'),
            ).rejects.toMatchObject(unavailable);
        }
        expect(desktop.calls).toEqual([]);
        desktop.up = true;
        await expect(
          desktop.invoke(IPC_CHANNELS.workersList, LOCAL),
        ).resolves.toHaveLength(2);
      });
    }, 60_000);

    it('runs a helper again there after a passing provider error, from its first prompt', async () => {
      await withDesktop(async (desktop) => {
        const overloaded = {
          type: 'result',
          subtype: 'error',
          is_error: true,
          error: { type: 'overloaded_error', message: 'Overloaded' },
        };
        desktop.results = [
          {
            status: 'failure',
            reason: 'failed',
            finalText: 'API Error: 529 Overloaded',
            transcriptJsonl: JSON.stringify(overloaded),
            usage: {},
          },
          {
            status: 'success',
            value: { ok: true },
            finalText: '',
            transcriptJsonl: '',
            usage: {},
          },
        ];
        const realSetTimeout = globalThis.setTimeout;
        const timers = jest
          .spyOn(globalThis, 'setTimeout')
          .mockImplementation((run: () => void, ms?: number) =>
            realSetTimeout(run, Math.min(ms ?? 0, 5)),
          );
        try {
          await expect(desktop.runHelper({})).resolves.toMatchObject({
            value: { ok: true },
          });
        } finally {
          timers.mockRestore();
        }
        const staged = sentTo(desktop, STAGE);
        expect(staged).toHaveLength(2);
        expect(staged[0]).toMatchObject({ prompt: 'Summarize the task.' });
        expect(staged[1]).toEqual(staged[0]);
        expect(desktop.inMain).not.toHaveBeenCalled();
      });
    }, 60_000);

    const NETWORK = [
      ['HTTPS_PROXY', 'http://proxy.test:8080'],
      ['no_proxy', 'internal.test'],
      ['NODE_EXTRA_CA_CERTS', '/certs/company.pem'],
      ['SSL_CERT_FILE', '/certs/bundle.pem'],
    ] as const;
    const withVariable = async (
      name: string,
      value: string,
      run: () => Promise<void>,
    ): Promise<void> => {
      process.env[name] = value;
      try {
        await run();
      } finally {
        delete process.env[name];
      }
    };
    const DONE = {
      status: 'success',
      value: { ok: true },
      finalText: '',
      transcriptJsonl: '',
      usage: {},
    };

    it.each(NETWORK)(
      'runs a helper in the service while %s is set in the shell',
      async (name, value) => {
        await withDesktop(async (desktop) => {
          desktop.results = [DONE];
          await withVariable(name, value, async () => {
            await expect(desktop.runHelper({})).resolves.toMatchObject({
              value: { ok: true },
            });
          });
          expect(sentTo(desktop, STAGE)).toHaveLength(1);
          expect(JSON.stringify(desktop.calls)).not.toContain(value);
          expect(desktop.inMain).not.toHaveBeenCalled();
        });
      },
      60_000,
    );

    it('runs a helper in the service when only the app adds a proxy bypass list', async () => {
      await withDesktop(async (desktop) => {
        const { getEnhancedEnv } =
          await import('@canopy/execution-engine/pipelines/config-paths');
        const { NO_PROXY = '', no_proxy } = getEnhancedEnv({
          includeCanopySecrets: false,
          environment: false,
        });
        expect(NO_PROXY).toContain('127.0.0.1');
        desktop.profile = {
          NO_PROXY,
          ...(no_proxy === undefined ? {} : { no_proxy }),
        };
        for (const anotherBuild of [false, true]) {
          desktop.anotherBuild = anotherBuild;
          desktop.results = [DONE];
          await expect(desktop.runHelper({})).resolves.toMatchObject({
            value: { ok: true },
          });
        }
        expect(sentTo(desktop, STAGE)).toHaveLength(2);
        expect(desktop.inMain).not.toHaveBeenCalled();
      });
    }, 60_000);

    it('keeps a helper in the app while its project sets a proxy the shell does not', async () => {
      await withDesktop(async (desktop) => {
        desktop.profile = { HTTPS_PROXY: 'http://project.test:8080' };
        await desktop.runHelper({});
        await withVariable(
          'HTTPS_PROXY',
          'http://proxy.test:8080',
          async () => {
            await desktop.runHelper({});
          },
        );
        expect(desktop.inMain).toHaveBeenCalledTimes(2);
        expect(desktop.calls).toEqual([]);
      });
    }, 60_000);

    it('sends no helper to a service of another build while a proxy is set', async () => {
      await withDesktop(async (desktop) => {
        desktop.anotherBuild = true;
        await withVariable(
          'HTTPS_PROXY',
          'http://proxy.test:8080',
          async () => {
            await expect(desktop.runHelper({})).rejects.toThrow(
              'proxy or certificate settings',
            );
          },
        );
        expect(sentTo(desktop, STAGE)).toEqual([]);
        expect(sentTo(desktop, RUN)).toEqual([]);
        expect(JSON.stringify(desktop.calls)).not.toContain('proxy.test');
        expect(desktop.inMain).not.toHaveBeenCalled();
        desktop.results = [DONE];
        await expect(desktop.runHelper({})).resolves.toMatchObject({
          value: { ok: true },
        });
      });
    }, 60_000);

    it('starts no worker for a helper the service cannot take', async () => {
      await withDesktop(async (desktop) => {
        for (const options of [
          { settingSources: ['user' as const] },
          { permission: { tools: ['Read'] } },
          { claudeEnvOverride: { CLAUDE_CONFIG_DIR: '/other' } },
        ])
          await desktop.runHelper(options);
        expect(desktop.inMain).toHaveBeenCalledTimes(3);
        for (const [options] of desktop.inMain.mock.calls as unknown[][])
          expect(options).toMatchObject({
            admitDisplacedLaunch: expect.any(Function) as unknown,
          });
        expect(desktop.calls).toEqual([]);
      });
    }, 60_000);

    it('tells the window the list is unavailable, keeps what arrives, and asks again', async () => {
      const card = (workerId: string): object => ({
        workerId,
        status: 'running',
      });
      const list = jest
        .fn()
        .mockRejectedValueOnce(new Error('Service down'))
        .mockResolvedValueOnce([card('listed')])
        .mockRejectedValueOnce(new Error('Service down'));
      await withWindowStore(list, async (store, started) => {
        const shown = (): object => ({
          unavailable: store.getState().unavailable,
          workers: [...store.getState().workers.keys()],
        });
        await store.getState().initialize();
        expect(shown()).toEqual({ unavailable: true, workers: [] });
        started({ worker: card('pushed') });
        expect(shown()).toEqual({ unavailable: true, workers: ['pushed'] });
        await jest.advanceTimersByTimeAsync(2_000);
        expect(shown()).toEqual({ unavailable: false, workers: ['listed'] });
        await jest.advanceTimersByTimeAsync(60_000);
        expect(list).toHaveBeenCalledTimes(2);
        await store.getState().initialize();
        expect(shown()).toEqual({ unavailable: true, workers: ['listed'] });
      });
    });
  });
}
