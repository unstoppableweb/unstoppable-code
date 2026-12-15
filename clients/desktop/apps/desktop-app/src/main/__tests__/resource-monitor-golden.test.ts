import type * as NodeOs from 'node:os';
import type * as CorePlatform from '@canopy/core-platform';
import type * as AgentSessionModule from '@canopy/core-runtime/node/agent/session';
import type { ProcessTableOperations } from '@canopy/core-platform';
import type { CoreExecutionStatus } from '@canopy/protocol/canopy-core';

const getAppMetricsMock = jest.fn();
const execFileMock = jest.fn<
  void,
  [string, string[], unknown, ExecFileCallback]
>();
const recordAppDiagnosticMock = jest.fn();
const getChatTurnConcurrencySnapshotMock = jest.fn();
const mockOsTotalmem = jest.fn((): number => 64 * 1024 * 1024 * 1024);
const mockOsCpus = jest.fn((): NodeOs.CpuInfo[] => cpus(1));
const mockLinuxOperations: Partial<ProcessTableOperations> = {};

jest.mock('@canopy/core-platform', () => {
  const actual: typeof CorePlatform = jest.requireActual(
    '@canopy/core-platform',
  );
  return {
    ...actual,
    createProcessTableReader: (
      platform: Parameters<typeof actual.createProcessTableReader>[0],
    ): ReturnType<typeof actual.createProcessTableReader> =>
      actual.createProcessTableReader(
        platform,
        platform === 'linux' ? mockLinuxOperations : undefined,
      ),
  };
});

function cpus(count: number): NodeOs.CpuInfo[] {
  return Array.from({ length: count }, () => ({
    model: 'test',
    speed: 0,
    times: { user: 0, nice: 0, sys: 0, idle: 0, irq: 0 },
  }));
}

const mockIpcHandlers = new Map<string, (...args: unknown[]) => unknown>();

jest.mock('electron', () => ({
  app: {
    get getAppMetrics(): typeof getAppMetricsMock {
      return getAppMetricsMock;
    },
  },
  ipcMain: {
    handle: (
      channel: string,
      handler: (...args: unknown[]) => unknown,
    ): void => {
      mockIpcHandlers.set(channel, handler);
    },
    removeHandler: (channel: string): void => {
      mockIpcHandlers.delete(channel);
    },
  },
}));

jest.mock('node:child_process', () => ({
  get execFile(): typeof execFileMock {
    return execFileMock;
  },
}));

jest.mock('node:os', () => {
  const actual: typeof NodeOs = jest.requireActual('node:os');
  return {
    ...actual,
    get totalmem(): typeof mockOsTotalmem {
      return mockOsTotalmem;
    },
    get cpus(): typeof mockOsCpus {
      return mockOsCpus;
    },
  };
});

jest.mock('../observability', () => ({
  getObservabilityService: (): {
    recordAppDiagnostic: typeof recordAppDiagnosticMock;
  } => ({ recordAppDiagnostic: recordAppDiagnosticMock }),
}));

jest.mock('@canopy/core-runtime/node/agent/session', () => ({
  ...jest.requireActual<typeof AgentSessionModule>(
    '@canopy/core-runtime/node/agent/session',
  ),
  get getChatTurnConcurrencySnapshot(): typeof getChatTurnConcurrencySnapshotMock {
    return getChatTurnConcurrencySnapshotMock;
  },
}));

jest.mock('../codex/runtime-service', () => ({
  getCodexRuntimeService: (): unknown => ({
    admin: (): unknown => ({
      getResourceSnapshots: (): unknown[] => [],
      suspendIdleWorkersForMemoryPressure: (): number => 0,
    }),
  }),
}));

const mockDaemon: {
  status: CoreExecutionStatus | null;
  listeners: Set<(status: CoreExecutionStatus | null) => void>;
} = { status: null, listeners: new Set() };

jest.mock('../canopy-runtime/daemon-execution-status', () => ({
  getDaemonExecutionStatus: (): unknown => ({
    current: (): CoreExecutionStatus | null => mockDaemon.status,
    subscribe: (
      listener: (status: CoreExecutionStatus | null) => void,
    ): (() => void) => {
      mockDaemon.listeners.add(listener);
      return (): void => {
        mockDaemon.listeners.delete(listener);
      };
    },
    reattach: (): void => undefined,
  }),
}));

jest.mock('@canopy/desktop-instrumentation/electron/main', () => ({
  failDesktopOperation: jest.fn(),
  startDesktopOperation: jest.fn(),
  succeedDesktopOperation: jest.fn(),
}));

import { canopyPermissionDeniedError } from '@canopy/core-runtime';
import type { CanopyCallerDescriptor } from '@canopy/protocol/canopy-core';
import { IPC_CHANNELS } from '@canopy/desktop-shared/types';
import type { DesktopCanopyDispatcher } from '../canopy-runtime/desktop-runtime';
import {
  readResourceMonitorSnapshotThroughCore,
  type ExecutionStatusDispatcher,
} from '../canopy-runtime/resource-monitor-dispatch';
import { registerResourceMonitorHandlers } from '../ipc/resource-monitor';
import {
  disposeResourceMonitorService,
  getResourceMonitorService,
} from '../resource-monitor';
import type { ResourceMonitorService } from '../resource-monitor/service';
import { resetPerformanceLimitsForTests } from '../lib/performance-limits';

type ExecFileCallback = (error: Error | null, stdout: string) => void;

const APP = process.pid;

function setPlatform(value: NodeJS.Platform): () => void {
  const descriptor = Object.getOwnPropertyDescriptor(process, 'platform');
  Object.defineProperty(process, 'platform', { configurable: true, value });
  return (): void => {
    if (descriptor) Object.defineProperty(process, 'platform', descriptor);
  };
}

function processTables(outputs: readonly string[]): void {
  let index = 0;
  execFileMock.mockImplementation(
    (
      _file: string,
      _args: string[],
      _options: unknown,
      cb: ExecFileCallback,
    ) => {
      const output = outputs[Math.min(index, outputs.length - 1)] ?? '';
      index += 1;
      cb(null, output);
    },
  );
}

function normalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(normalize);
  if (typeof value !== 'object' || value === null) return value;
  return Object.fromEntries(
    Object.entries(value).map(([key, entry]) => {
      if (key === 'sampledAt' || key === 'startedAt') return [key, '<time>'];
      if (entry === APP) return [key, '<app>'];
      if (typeof entry === 'string' && entry.includes(String(APP)))
        return [key, entry.replace(String(APP), '<app>')];
      return [key, normalize(entry)];
    }),
  );
}

function registerExecutionWork(service: ResourceMonitorService): void {
  service.registerWorkItem({
    id: 'pipeline-execution:exec-1',
    groupId: 'pipelines',
    kind: 'pipeline-execution',
    label: 'Release',
    startedAt: '2026-10-28T00:00:00.000Z',
    metadata: {
      type: 'pipeline',
      pipeline: { executionId: 'exec-1', pipelineName: 'Release' },
    },
  });
  service.registerProcess({
    id: 'pipeline-step:exec-1:build',
    groupId: 'pipelines',
    kind: 'pipeline-step',
    label: 'build / compile',
    pid: 200,
    processGroupId: 200,
    startedAt: '2026-10-28T00:00:01.000Z',
    metadata: {
      type: 'pipeline',
      pipeline: { executionId: 'exec-1', jobId: 'build', stepId: 'compile' },
    },
  });
  service.registerProcess({
    id: 'script:test',
    groupId: 'scripts',
    kind: 'script',
    label: 'test',
    pid: 300,
    startedAt: '2026-10-28T00:00:02.000Z',
    metadata: { type: 'generic' },
  });
  service.registerProcess({
    id: 'terminal:one',
    groupId: 'terminal',
    kind: 'terminal',
    label: 'zsh',
    pid: 400,
    startedAt: '2026-10-28T00:00:03.000Z',
  });
}

const desktopCaller: CanopyCallerDescriptor = {
  principalId: 'local-desktop-user',
  clientInstanceId: 'electron-web-contents:1',
  authorityId: 'local-desktop',
  interfaceKind: 'desktop',
  grants: [],
};

describe('execution status projections (CAN-8161)', () => {
  let restorePlatform: () => void = () => undefined;
  let dispatcher: DesktopCanopyDispatcher;

  beforeAll(async () => {
    const { createDesktopRuntime } =
      await import('../canopy-runtime/desktop-runtime');
    dispatcher = createDesktopRuntime({ shutdownTimeoutMs: 25 });
  });

  afterAll(async () => {
    await dispatcher.shutdown();
  });

  beforeEach(() => {
    jest.clearAllMocks();
    resetPerformanceLimitsForTests();
    getChatTurnConcurrencySnapshotMock.mockReturnValue({
      activeTurns: 0,
      pendingMessages: 0,
    });
    restorePlatform = setPlatform('darwin');
    processTables([
      `${APP} 1 ${APP} 1.0 262144 /Applications/Canopy.app --secret\n` +
        `200 ${APP} 200 4.0 10240 /usr/bin/node build.js --token x\n` +
        `201 200 200 2.0 20480 /bin/sh -c compile\n` +
        `300 ${APP} 300 3.0 4096 /usr/local/bin/pnpm test\n` +
        `400 ${APP} 400 0.5 2048 /bin/zsh -l\n`,
    ]);
    getAppMetricsMock.mockReturnValue([
      {
        pid: APP,
        type: 'Browser',
        cpu: { percentCPUUsage: 5 },
        memory: { workingSetSize: 262144 },
      },
    ]);
    registerExecutionWork(getResourceMonitorService());
  });

  afterEach(() => {
    jest.restoreAllMocks();
    disposeResourceMonitorService();
    mockIpcHandlers.clear();
    mockDaemon.status = null;
    mockDaemon.listeners.clear();
    resetPerformanceLimitsForTests();
    restorePlatform();
  });

  it('answers resource-monitor:get-snapshot through core.execution.status.get', async () => {
    const snapshot = await readResourceMonitorSnapshotThroughCore(
      dispatcher,
      desktopCaller,
    );

    expect(normalize(snapshot)).toMatchSnapshot();
  });

  it('projects nothing when the dispatch refuses', async () => {
    const snapshotFor = jest.spyOn(getResourceMonitorService(), 'snapshotFor');
    const refusing: ExecutionStatusDispatcher = {
      query: () =>
        Promise.reject(canopyPermissionDeniedError('Refused for the test.')),
    };

    await expect(
      readResourceMonitorSnapshotThroughCore(refusing, desktopCaller),
    ).rejects.toThrow('Refused for the test.');
    expect(snapshotFor).not.toHaveBeenCalled();
  });

  it('refuses an untrusted sender before it dispatches or projects', async () => {
    const snapshotFor = jest.spyOn(getResourceMonitorService(), 'snapshotFor');
    const query = jest.fn();
    registerResourceMonitorHandlers({ query }, () => {
      throw canopyPermissionDeniedError('Untrusted desktop IPC sender.');
    });
    const handler = mockIpcHandlers.get(
      IPC_CHANNELS.resourceMonitorGetSnapshot,
    );

    await expect(handler?.({ sender: {} })).rejects.toThrow(
      'Untrusted desktop IPC sender.',
    );
    expect(query).not.toHaveBeenCalled();
    expect(snapshotFor).not.toHaveBeenCalled();
  });

  it('projects main accounting when another host answers the status read', async () => {
    const answered = await dispatcher.query(
      'core.execution.status.get',
      {},
      { caller: { ...desktopCaller, grants: ['core.execution.read'] } },
    );
    const local = normalize(
      await readResourceMonitorSnapshotThroughCore(dispatcher, desktopCaller),
    );
    jest.spyOn(dispatcher, 'query').mockResolvedValueOnce(answered);

    const snapshot = await readResourceMonitorSnapshotThroughCore(
      dispatcher,
      desktopCaller,
    );

    expect(normalize(snapshot)).toEqual(local);
  });
});
