/**
 * CAN-9910 migration golden: desktop IPC handlers for the three worktree
 * pipeline reads (`pipelines:get-worktree-execution`,
 * `pipelines:list-worktree-executions`, `pipelines:list-for-worktree`) dispatch
 * through the desktop Canopy runtime (`core.pipeline.execution.read`) onto
 * core-daemon while preserving same-key projection queue serialization, real
 * step tails, chat-turn projection, run-update notifications, execution list
 * limits/truncation (default 20 / max 100), strict checkout confinement,
 * resource-context authorization BEFORE shadowing, `rereadMatchesDiscovery`
 * revision checks, automation ownership (`ownedByAutomation`), shared cloud
 * rows, typed `not_found` / scope-miss handling without fallback, and
 * side-effect-free compatibility fallbacks when unserved or partial.
 */
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import type * as ExecutionStateModule from '@canopy/execution-engine/node/pipelines/executor/execution-state';
import type * as PipelineIpcChannels from '@canopy/desktop-shared/constants/ipc-channels';
import type * as PipelineIpcRuntime from '@canopy/core-runtime';
import type * as PipelinesService from '../../services/pipelines-service';
import type * as RemoteControlError from '../../services/remote-control-service-error';
import type * as CoreRuntimePipeline from '@canopy/core-runtime/node/pipeline';
import type { RemoteControlPipelineRun } from '@canopy/desktop-shared/types';
import type { CanopyCallerDescriptor } from '@canopy/protocol/canopy-core';

type IpcHandler = (_event: unknown, ...args: unknown[]) => Promise<unknown>;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function yamlDoc(name: string, trigger = 'dispatch'): string {
  return [
    'pipeline:',
    `  name: ${name}`,
    `  on: ${trigger}`,
    '  jobs:',
    '    j1:',
    '      steps:',
    '        - id: s1',
    '          run: echo ok',
    '',
  ].join('\n');
}

function expectPipelineRun(value: unknown): {
  runId: string;
  chatTurns?: ReadonlyArray<{ chatId: string; turnIndex: number }>;
  stepOutputTails: string[];
} {
  expect(isRecord(value)).toBe(true);
  if (!isRecord(value) || typeof value.runId !== 'string') {
    throw new Error('Expected RemoteControlPipelineRun');
  }
  const rawTurns = Array.isArray(value.chatTurns) ? value.chatTurns : undefined;
  const chatTurns = rawTurns
    ? rawTurns
        .filter((turn): turn is Record<string, unknown> => isRecord(turn))
        .flatMap((turn) =>
          typeof turn.chatId === 'string' && typeof turn.turnIndex === 'number'
            ? [{ chatId: turn.chatId, turnIndex: turn.turnIndex }]
            : [],
        )
    : undefined;
  const stepOutputTails: string[] = [];
  if (Array.isArray(value.jobs)) {
    for (const job of value.jobs) {
      if (!isRecord(job) || !Array.isArray(job.steps)) continue;
      for (const step of job.steps) {
        if (isRecord(step) && typeof step.outputTail === 'string') {
          stepOutputTails.push(step.outputTail);
        }
      }
    }
  }
  return {
    runId: value.runId,
    ...(chatTurns ? { chatTurns } : {}),
    stepOutputTails,
  };
}

function expectExecutionListResult(value: unknown): {
  runs: ReadonlyArray<{
    runId: string;
    chatTurns?: ReadonlyArray<{ chatId: string; turnIndex: number }>;
  }>;
  truncated?: boolean;
} {
  if (!isRecord(value) || !Array.isArray(value.runs)) {
    throw new Error('Expected RemoteControlPipelineExecutionListResult');
  }
  return {
    runs: value.runs.map(expectPipelineRun),
    ...(typeof value.truncated === 'boolean'
      ? { truncated: value.truncated }
      : {}),
  };
}

function expectPipelineListResult(value: unknown): {
  pipelines: ReadonlyArray<{
    pipelineId: string;
    name: string;
    origin?: string;
    ownedByAutomation?: boolean;
    revision?: string;
    shareRemoteId?: string;
  }>;
  truncated?: boolean;
} {
  if (!isRecord(value) || !Array.isArray(value.pipelines)) {
    throw new Error('Expected pipeline list result');
  }
  return {
    pipelines: value.pipelines.map((entry) => {
      if (
        !isRecord(entry) ||
        typeof entry.pipelineId !== 'string' ||
        typeof entry.name !== 'string'
      ) {
        throw new Error('Expected RemoteControlPipelineSummary');
      }
      return {
        pipelineId: entry.pipelineId,
        name: entry.name,
        ...(typeof entry.origin === 'string' ? { origin: entry.origin } : {}),
        ...(typeof entry.ownedByAutomation === 'boolean'
          ? { ownedByAutomation: entry.ownedByAutomation }
          : {}),
        ...(typeof entry.revision === 'string'
          ? { revision: entry.revision }
          : {}),
        ...(typeof entry.shareRemoteId === 'string'
          ? { shareRemoteId: entry.shareRemoteId }
          : {}),
      };
    }),
    ...(typeof value.truncated === 'boolean'
      ? { truncated: value.truncated }
      : {}),
  };
}

function sampleExecutionState(overrides: {
  id: string;
  projectId: string;
  worktreeId: string;
  startedAt: string;
  stepLogFile?: string;
}): Record<string, unknown> {
  return {
    version: 10,
    id: overrides.id,
    pipeline_id: 'wf-1',
    project_id: overrides.projectId,
    worktree_id: overrides.worktreeId,
    status: 'success',
    started_at: overrides.startedAt,
    completed_at: overrides.startedAt,
    cwd: '/tmp/worktree',
    pipeline_snapshot: {
      name: 'Sample Workflow',
      on: 'dispatch',
      jobs: {
        build: {
          name: 'Build',
          needs: [],
          steps: [{ id: 's1', name: 'Build', run: 'echo ok' }],
        },
      },
    },
    jobs: {
      build: {
        status: 'success',
        steps: {
          s1: {
            status: 'success',
            outputs: {},
            ...(overrides.stepLogFile
              ? { log_file: overrides.stepLogFile }
              : {}),
          },
        },
      },
    },
    job_definitions: {
      build: {
        logical_job_id: 'build',
        name: 'Build',
        needs: [],
        steps: [{ id: 's1', name: 'Build', run: 'echo ok' }],
      },
    },
    job_groups: {
      build: {
        kind: 'single',
        status: 'success',
        variant_job_ids: ['build'],
      },
    },
    pending_pauses: [],
  };
}

export function registerPipelineWorktreeReadsDesktopSuite(): void {
  describe('CAN-9910 desktop worktree pipeline read routes', () => {
    const mockHandlers = new Map<string, IpcHandler>();
    const requireHandler = (channel: string): IpcHandler => {
      const registered = mockHandlers.get(channel);
      if (!registered) {
        throw new Error(`IPC handler not registered: ${channel}`);
      }
      return registered;
    };
    const mockDispatcherQuery = jest.fn<
      Promise<unknown>,
      [string, unknown, { caller?: CanopyCallerDescriptor }?]
    >();
    const mockLoadExecutionState = jest.fn();
    const mockListExecutionsAction = jest.fn();
    const mockChatTurnsFor = jest.fn();
    const mockReadAllSidebarItems = jest.fn();
    const mockAutomationsList = jest.fn();
    const mockReadPipelineLocalMetadata = jest.fn();
    const mockListSharedPipelines = jest.fn();
    const mockLoadCloudAccount = jest.fn();
    const mockDiscoverProjectPipelines = jest.fn();
    const mockReadProjectPipelinesWithinBounds = jest.fn();
    const mockGetFileBrowserRoots = jest.fn();
    const mockFilterStoredPipelineContexts = jest.fn();
    const mockFilterProjectPipelineContexts = jest.fn();
    let mockResourceContextEnabled = false;
    let mockExecutionsDir = '';
    let mockDataDir = '';
    let mockWorktreeDir = '';
    let tempDir = '';

    let PIPELINE_CHANNELS: typeof PipelineIpcChannels.PIPELINE_CHANNELS;
    let CanopyOperationError: typeof PipelineIpcRuntime.CanopyOperationError;
    let corePipelineExecutionSourceUnavailableError: typeof CoreRuntimePipeline.corePipelineExecutionSourceUnavailableError;
    let RemoteControlServiceError: typeof RemoteControlError.RemoteControlServiceError;
    let subscribePipelineRunUpdates: typeof PipelinesService.subscribePipelineRunUpdates;
    let clearSharedPipelineListCache: typeof PipelinesService.clearSharedPipelineListCache;
    let listPipelinesForWorktreeReadOnlyFallback: typeof PipelinesService.listPipelinesForWorktreeReadOnlyFallback;

    const mockedModules = [
      '../../ipc/register',
      '../../canopy-runtime/desktop-runtime-access',
      '@canopy/execution-engine/node/pipelines/executor/execution-state',
      '../../canopy-tools/worktree-actions',
      '../../services/pipeline-run-chat-links',
      '../../lib/sidebar-items',
      '../../lib/paths',
      '../../automations/service',
      '../../pipelines/pipeline-local-metadata-store',
      '../../pipelines/canopy-server-client',
      '../../lib/canopy-cloud-account-store',
      '../../pipelines/resource-lanes',
      '../../pipelines/pipeline-install-context',
      '../../pipelines/project-pipeline-discovery',
      '../../pipelines/execution-runtime',
      '../../lib/file-browser-roots',
    ] as const;

    beforeAll(async () => {
      jest.resetModules();
      jest.doMock('../../ipc/register', () => ({
        registerIpcHandler: (channel: string, handler: IpcHandler): void => {
          mockHandlers.set(channel, handler);
        },
      }));
      jest.doMock('../../canopy-runtime/desktop-runtime-access', () => ({
        getDesktopCanopyRuntime: (): {
          query: (
            name: string,
            params: unknown,
            options?: { caller?: CanopyCallerDescriptor },
          ) => Promise<unknown>;
        } => ({
          query: (
            name: string,
            params: unknown,
            options?: { caller?: CanopyCallerDescriptor },
          ): Promise<unknown> =>
            Promise.resolve(mockDispatcherQuery(name, params, options)),
        }),
      }));
      jest.doMock(
        '@canopy/execution-engine/node/pipelines/executor/execution-state',
        () => {
          const actual = jest.requireActual<typeof ExecutionStateModule>(
            '@canopy/execution-engine/node/pipelines/executor/execution-state',
          );
          return {
            ...actual,
            loadExecutionState: (...args: unknown[]): unknown =>
              mockLoadExecutionState(...args),
          };
        },
      );
      jest.doMock('../../canopy-tools/worktree-actions', () => ({
        listExecutions: (...args: unknown[]): unknown =>
          mockListExecutionsAction(...args),
        resumeExecution: jest.fn(),
      }));
      jest.doMock('../../services/pipeline-run-chat-links', () => ({
        getPipelineRunChatLinks: (): {
          chatTurnsFor: (...args: unknown[]) => unknown;
        } => ({
          chatTurnsFor: (...args: unknown[]): unknown =>
            mockChatTurnsFor(...args),
        }),
      }));
      jest.doMock('../../lib/sidebar-items', () => ({
        readAllSidebarItems: (...args: unknown[]): unknown =>
          mockReadAllSidebarItems(...args),
      }));
      jest.doMock('../../lib/paths', () => ({
        ...jest.requireActual<object>('../../lib/paths'),
        getDataDir: (): string => mockDataDir,
        getWorktreeDir: (): string => mockWorktreeDir,
        getWorkspaceWorktreeRootRepoDir: (): string => mockWorktreeDir,
      }));
      jest.doMock('../../pipelines/execution-runtime', () => ({
        ...jest.requireActual<object>('../../pipelines/execution-runtime'),
        createElectronExecutionRuntime: (): { executionsDir: string } => ({
          executionsDir: mockExecutionsDir,
        }),
      }));
      jest.doMock('../../automations/service', () => ({
        getAutomationsService: (): {
          list: (...args: unknown[]) => unknown;
        } => ({
          list: (...args: unknown[]): unknown => mockAutomationsList(...args),
        }),
      }));
      jest.doMock('../../pipelines/pipeline-local-metadata-store', () => ({
        readPipelineLocalMetadata: (...args: unknown[]): unknown =>
          mockReadPipelineLocalMetadata(...args),
        readUserPipelineMetadataEntries: (
          ids: readonly string[],
        ): Promise<ReadonlyMap<string, unknown>> =>
          Promise.resolve(
            new Map(
              ids.map((value) => [
                value,
                mockReadPipelineLocalMetadata({
                  type: 'stored',
                  source: 'user',
                  value,
                }),
              ]),
            ),
          ),
        getPipelineLocalMetadataEntry: jest.fn(() => undefined),
        isPipelineLocalMetadataReadable: (): boolean => true,
        pipelineMarkerRefusalMessage: (reason: string): string => reason,
        recordUserPipelineOwner: jest.fn(),
        clearUserPipelinePersonAuthored: jest.fn(),
        personTakeoverHolds: jest.fn(() => undefined),
        deleteUserPipelineLocalMetadata: jest.fn(),
        pipelineLocalMetadataCodec: {
          decode: (raw: unknown): unknown => raw,
          encode: (raw: unknown): unknown => raw,
        },
      }));
      jest.doMock('../../pipelines/canopy-server-client', () => ({
        getSharedPipeline: jest.fn(),
        listSharedPipelines: (...args: unknown[]): unknown =>
          mockListSharedPipelines(...args),
      }));
      jest.doMock('../../lib/canopy-cloud-account-store', () => ({
        loadCanopyCloudAccountPublicState: (...args: unknown[]): unknown =>
          mockLoadCloudAccount(...args),
        subscribeCanopyCloudAccountChanges: jest.fn(
          (): (() => void) => (): void => undefined,
        ),
      }));
      jest.doMock('../../pipelines/resource-lanes', () => ({
        ...jest.requireActual<object>('../../pipelines/resource-lanes'),
        pipelineResourceContextEnabled: (): boolean =>
          mockResourceContextEnabled,
      }));
      jest.doMock('../../pipelines/pipeline-install-context', () => ({
        ...jest.requireActual<object>(
          '../../pipelines/pipeline-install-context',
        ),
        filterStoredPipelineContexts: (...args: unknown[]): unknown =>
          mockFilterStoredPipelineContexts(...args),
        filterProjectPipelineContexts: (...args: unknown[]): unknown =>
          mockFilterProjectPipelineContexts(...args),
      }));
      jest.doMock('../../pipelines/project-pipeline-discovery', () => ({
        ...jest.requireActual<object>(
          '../../pipelines/project-pipeline-discovery',
        ),
        discoverProjectPipelines: (...args: unknown[]): unknown =>
          mockDiscoverProjectPipelines(...args),
        readProjectPipelinesWithinBounds: (...args: unknown[]): unknown =>
          mockReadProjectPipelinesWithinBounds(...args),
      }));

      jest.doMock('../../lib/file-browser-roots', () => ({
        getFileBrowserRoots: (...args: unknown[]): unknown =>
          mockGetFileBrowserRoots(...args),
      }));

      // The host golden mocks electron-daemon-owner by spreading the real
      // module, which reaches daemon-provider-auth-route and back to the
      // owner. Loading the route first lets the owner finish initializing
      // before the mock factory spreads it (otherwise a TDZ getter throws).
      await import('../../auth/daemon-provider-auth-route');

      ({ PIPELINE_CHANNELS } =
        await import('@canopy/desktop-shared/constants/ipc-channels'));
      ({ CanopyOperationError } = await import('@canopy/core-runtime'));
      ({ corePipelineExecutionSourceUnavailableError } =
        await import('@canopy/core-runtime/node/pipeline'));
      ({ RemoteControlServiceError } =
        await import('../../services/remote-control-service-error'));
      ({
        subscribePipelineRunUpdates,
        clearSharedPipelineListCache,
        listPipelinesForWorktreeReadOnlyFallback,
      } = await import('../../services/pipelines-service'));
      const { registerExecutionHandlers } =
        await import('../../pipelines/pipeline-handlers');
      registerExecutionHandlers(() => null);
    });

    afterAll(() => {
      for (const id of mockedModules) {
        jest.dontMock(id);
      }
      jest.resetModules();
    });

    beforeEach(async () => {
      tempDir = await mkdtemp(path.join(tmpdir(), 'can9910-wt-reads-desktop-'));
      mockDataDir = path.join(tempDir, 'data');
      mockExecutionsDir = path.join(mockDataDir, 'pipeline-executions');
      mockWorktreeDir = path.join(tempDir, 'worktree');
      await mkdir(mockExecutionsDir, { recursive: true });
      await mkdir(path.join(mockWorktreeDir, '.canopy', 'pipelines'), {
        recursive: true,
      });

      mockResourceContextEnabled = false;
      mockDispatcherQuery.mockReset();
      mockLoadExecutionState.mockReset();
      mockListExecutionsAction.mockReset();
      mockChatTurnsFor.mockReset().mockResolvedValue([]);
      mockReadAllSidebarItems.mockReset();
      mockAutomationsList
        .mockReset()
        .mockResolvedValue({ activities: [], recentRuns: [] });
      mockReadPipelineLocalMetadata.mockReset().mockReturnValue({});
      mockListSharedPipelines.mockReset().mockResolvedValue({ data: [] });
      mockLoadCloudAccount.mockReset().mockResolvedValue({
        hasApiKey: true,
        account: { id: 'acct-1' },
      });
      mockDiscoverProjectPipelines.mockReset();
      mockReadProjectPipelinesWithinBounds
        .mockReset()
        .mockResolvedValue({ pipelines: [], truncated: false });
      mockGetFileBrowserRoots.mockReset().mockImplementation(() =>
        Promise.resolve({
          roots: [
            {
              repoId: 'proj-1',
              repoName: 'proj-1',
              absolutePath: mockWorktreeDir,
              rootKind: 'git-repo',
              gitAware: true,
              excludedDescendantRoots: [],
            },
          ],
        }),
      );
      mockFilterStoredPipelineContexts
        .mockReset()
        .mockImplementation((rows: unknown[]) => Promise.resolve(rows));
      mockFilterProjectPipelineContexts
        .mockReset()
        .mockImplementation((rows: unknown[]) => Promise.resolve(rows));
      clearSharedPipelineListCache();
    });

    afterEach(async () => {
      await rm(tempDir, { recursive: true, force: true });
    });

    it('pipelines:get-worktree-execution dispatches through core inside the keyed projection queue, projects real step tails + chatTurns, maps typed not_found without disk fallback, and falls back when unserved', async () => {
      const handler = requireHandler(PIPELINE_CHANNELS.GET_WORKTREE_EXECUTION);

      // Seed a real step log file inside mockExecutionsDir to exercise step-tail reading.
      const stepLogDir = path.join(mockExecutionsDir, 'exec-1', 'logs');
      await mkdir(stepLogDir, { recursive: true });
      const stepLogFile = path.join(stepLogDir, 'build-s1.log');
      await writeFile(stepLogFile, 'step line 1\nstep line 2\n', 'utf8');

      const state = sampleExecutionState({
        id: 'exec-1',
        projectId: 'proj-1',
        worktreeId: 'wt-1',
        startedAt: '2026-05-01T10:00:00.000Z',
        stepLogFile,
      });

      // Same-key concurrency barrier: call 1 blocks inside the dispatcher query;
      // call 2 on the same executionId must wait for call 1 to finish before
      // invoking the dispatcher (proving execution stays inside the queue).
      let releaseFirst!: () => void;
      const firstEntered = new Promise<void>((resolveEnter) => {
        mockDispatcherQuery.mockImplementationOnce(async () => {
          resolveEnter();
          await new Promise<void>((resolveRelease) => {
            releaseFirst = resolveRelease;
          });
          return { execution: state };
        });
      });
      mockDispatcherQuery.mockResolvedValueOnce({ execution: state });

      mockChatTurnsFor.mockResolvedValue([{ chatId: 'chat-1', turnIndex: 0 }]);

      const updates: RemoteControlPipelineRun[] = [];
      const unsubscribe = subscribePipelineRunUpdates((run) => {
        updates.push(run);
      });

      try {
        const firstPromise = handler(
          {},
          { projectId: 'proj-1', worktreeId: 'wt-1', executionId: 'exec-1' },
        );
        await firstEntered;

        const secondPromise = handler(
          {},
          { projectId: 'proj-1', worktreeId: 'wt-1', executionId: 'exec-1' },
        );
        // Yield microtasks: second call MUST still be queued behind first call.
        await Promise.resolve();
        await Promise.resolve();
        expect(mockDispatcherQuery).toHaveBeenCalledTimes(1);

        releaseFirst();
        const [firstResult, secondResult] = await Promise.all([
          firstPromise,
          secondPromise,
        ]);

        expect(mockDispatcherQuery).toHaveBeenCalledTimes(2);
        const firstCall = mockDispatcherQuery.mock.calls[0];
        expect(firstCall?.[0]).toBe('core.pipeline.worktree.execution.get');
        expect(firstCall?.[1]).toEqual({
          projectId: 'proj-1',
          worktreeId: 'wt-1',
          executionId: 'exec-1',
        });
        expect(firstCall?.[2]?.caller?.interfaceKind).toBe('desktop');
        expect(firstCall?.[2]?.caller?.grants).toEqual([
          'core.pipeline.execution.read',
        ]);
        expect(mockLoadExecutionState).not.toHaveBeenCalled();

        const run = expectPipelineRun(firstResult);
        expect(expectPipelineRun(secondResult).runId).toBe('exec-1');
        expect(run.runId).toBe('exec-1');
        expect(run.chatTurns).toHaveLength(1);
        expect(run.chatTurns?.[0]?.chatId).toBe('chat-1');
        expect(
          run.stepOutputTails.some((tail) => tail.includes('step line 2')),
        ).toBe(true);
        expect(updates.length).toBeGreaterThanOrEqual(1);
      } finally {
        unsubscribe();
      }

      // Daemon typed not_found maps to RemoteControlServiceError('not_found')
      // with NO local disk fallback.
      mockDispatcherQuery.mockRejectedValueOnce(
        new CanopyOperationError({
          kind: 'not_found',
          code: 'core.pipeline.executionNotFound',
          message: 'Workflow execution not found.',
          retry: { kind: 'never' },
        }),
      );
      let caught: unknown;
      try {
        await handler(
          {},
          { projectId: 'proj-1', worktreeId: 'wt-1', executionId: 'exec-miss' },
        );
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(RemoteControlServiceError);
      if (caught instanceof RemoteControlServiceError) {
        expect(caught.code).toBe('not_found');
      }
      expect(mockLoadExecutionState).not.toHaveBeenCalled();

      // Unserved (`core.pipeline.sourceUnavailable`) falls back to loadExecutionState.
      mockDispatcherQuery.mockRejectedValueOnce(
        corePipelineExecutionSourceUnavailableError(),
      );
      mockLoadExecutionState.mockResolvedValueOnce(
        sampleExecutionState({
          id: 'exec-fallback',
          projectId: 'proj-1',
          worktreeId: 'wt-1',
          startedAt: '2026-05-01T10:01:00.000Z',
        }),
      );
      const fallbackResult = await handler(
        {},
        {
          projectId: 'proj-1',
          worktreeId: 'wt-1',
          executionId: 'exec-fallback',
        },
      );
      expect(expectPipelineRun(fallbackResult).runId).toBe('exec-fallback');
      expect(mockLoadExecutionState).toHaveBeenCalledTimes(1);
    });

    it('pipelines:list-worktree-executions dispatches through core with 20/100 limit clamps, projects chatTurns + truncated, and falls back when unserved', async () => {
      const handler = requireHandler(
        PIPELINE_CHANNELS.LIST_WORKTREE_EXECUTIONS,
      );

      mockDispatcherQuery.mockResolvedValueOnce({
        executions: [
          sampleExecutionState({
            id: 'exec-new',
            projectId: 'proj-1',
            worktreeId: 'wt-1',
            startedAt: '2026-05-01T11:00:00.000Z',
          }),
        ],
        totalMatches: 5,
        truncated: true,
      });
      mockChatTurnsFor.mockResolvedValueOnce([
        { chatId: 'chat-9', turnIndex: 0 },
      ]);

      const served = expectExecutionListResult(
        await handler(
          {},
          { projectId: 'proj-1', worktreeId: 'wt-1', limit: 999 },
        ),
      );

      const listCall = mockDispatcherQuery.mock.calls[0];
      expect(listCall?.[0]).toBe('core.pipeline.worktree.execution.list');
      expect(listCall?.[1]).toEqual({
        projectId: 'proj-1',
        worktreeId: 'wt-1',
        limit: 100,
      });
      expect(listCall?.[2]?.caller?.grants).toEqual([
        'core.pipeline.execution.read',
      ]);
      expect(served.runs).toHaveLength(1);
      expect(served.runs[0]?.runId).toBe('exec-new');
      expect(served.runs[0]?.chatTurns?.[0]?.chatId).toBe('chat-9');
      expect(served.truncated).toBe(true);
      expect(mockListExecutionsAction).not.toHaveBeenCalled();

      // Default limit is 20 when omitted or non-positive; unserved falls back.
      mockDispatcherQuery.mockRejectedValueOnce(
        corePipelineExecutionSourceUnavailableError(),
      );
      mockReadAllSidebarItems.mockResolvedValueOnce({ items: [] });
      mockListExecutionsAction.mockResolvedValueOnce({
        ok: true,
        result: { executions: [], totalMatches: 0 },
      });
      const fallback = expectExecutionListResult(
        await handler({}, { projectId: 'proj-1', worktreeId: 'wt-1' }),
      );
      const secondCall = mockDispatcherQuery.mock.calls[1];
      expect(secondCall?.[0]).toBe('core.pipeline.worktree.execution.list');
      expect(secondCall?.[1]).toEqual({
        projectId: 'proj-1',
        worktreeId: 'wt-1',
        limit: 20,
      });
      expect(fallback.runs).toEqual([]);
      expect(mockListExecutionsAction).toHaveBeenCalledTimes(1);
    });

    it('pipelines:list-for-worktree enforces confinement, resource-context shadowing, rereadMatchesDiscovery, scope-miss non-fallback, and side-effect-free fallback', async () => {
      const handler = requireHandler(PIPELINE_CHANNELS.LIST_FOR_WORKTREE);

      // Unknown project returns empty BEFORE calling dispatcher.
      mockReadAllSidebarItems.mockResolvedValueOnce({ items: [] });
      const unknown = expectPipelineListResult(
        await handler({}, { projectId: 'unknown-proj', worktreeId: 'wt-1' }),
      );
      expect(unknown.pipelines).toEqual([]);
      expect(mockDispatcherQuery).not.toHaveBeenCalled();

      // Seed real project pipeline files in mockWorktreeDir so realpath checks run.
      const projDir = path.join(mockWorktreeDir, '.canopy', 'pipelines');
      const allowedProjFile = path.join(projDir, 'allowed.yml');
      const blockedProjFile = path.join(projDir, 'blocked.yml');
      const localOnlyProjFile = path.join(projDir, 'local-only.yml');
      const outsideFile = path.join(tempDir, 'outside.yml');
      const escapedLink = path.join(projDir, 'escaped.yml');
      await writeFile(
        allowedProjFile,
        yamlDoc('Allowed Project', 'plan_ready'),
        'utf8',
      );
      await writeFile(
        blockedProjFile,
        yamlDoc('Blocked Project', 'dispatch'),
        'utf8',
      );
      await writeFile(
        localOnlyProjFile,
        yamlDoc('Local Only Project', 'workflow'),
        'utf8',
      );
      await writeFile(outsideFile, yamlDoc('Outside', 'dispatch'), 'utf8');
      await symlink(outsideFile, escapedLink);

      const sidebarSingleRepo = {
        items: [
          {
            id: 'proj-1',
            type: 'single-repo',
            name: 'Repo',
            worktrees: [{ uuid: 'wt-1', setupPhase: 'ready' }],
          },
        ],
      };

      // Enable resource contexts: reject `project--blocked.yml` so its shadowed
      // stored copy survives; authorize `project--local-only.yml` so it shadows
      // stored `project--local-only.yml` and stays hidden from Portal.
      mockResourceContextEnabled = true;
      mockReadAllSidebarItems.mockResolvedValue(sidebarSingleRepo);
      mockFilterProjectPipelineContexts.mockImplementation(
        (rows: Array<{ id: string }>) =>
          Promise.resolve(
            rows.filter((row) => row.id !== 'project--blocked.yml'),
          ),
      );
      mockAutomationsList.mockResolvedValue({
        activities: [
          {
            id: 'auto-1',
            action: {
              type: 'worktree_pipeline',
              pipelineSource: 'user',
              pipelineId: 'user-owned',
            },
          },
        ],
        recentRuns: [],
      });
      mockReadPipelineLocalMetadata.mockImplementation((locator: unknown) =>
        isRecord(locator) && locator.value === 'user-owned'
          ? { ownerAutomationId: 'auto-1' }
          : {},
      );
      mockListSharedPipelines.mockResolvedValue({
        data: [
          {
            id: 'rem-allowed',
            name: 'Allowed Project (author duplicate)',
            createdBy: { id: 'acct-1', name: 'Me' },
            triggerTypes: ['plan_ready'],
            scopes: ['directory'],
          },
          {
            id: 'rem-teammate',
            name: 'Teammate Shared',
            createdBy: { id: 'acct-2', name: 'Teammate' },
            triggerTypes: ['plan_ready'],
            scopes: ['directory'],
          },
        ],
      });

      const validStoredDoc = yamlDoc('Authoritative Owned', 'plan_ready');
      const driftedStoredDoc = yamlDoc('Drifted YAML Name', 'dispatch');

      mockDispatcherQuery.mockResolvedValueOnce({
        worktreeId: 'wt-1',
        complete: true,
        pipelines: [
          {
            pipelineId: 'user-owned',
            name: 'Authoritative Owned',
            description: 'Owned',
            icon: '',
            filename: 'user-owned.yml',
            source: 'user',
            readonly: false,
            createdAt: '2026-04-01T00:00:00.000Z',
            updatedAt: '2026-04-01T00:00:00.000Z',
            triggerTypes: ['plan_ready'],
            stepCount: 1,
            scopes: ['directory'],
            ownedByAutomation: true,
            content: {},
            document: validStoredDoc,
          },
          {
            pipelineId: 'user-drifted',
            name: 'Index Name Before Drift',
            description: '',
            icon: '',
            filename: 'user-drifted.yml',
            source: 'user',
            readonly: false,
            createdAt: '2026-04-02T00:00:00.000Z',
            updatedAt: '2026-04-02T00:00:00.000Z',
            triggerTypes: ['dispatch'],
            stepCount: 1,
            scopes: ['directory'],
            content: {},
            document: driftedStoredDoc,
          },
          {
            // Malformed jobs payload must be skipped individually without throwing.
            pipelineId: 'user-malformed',
            name: 'Malformed',
            description: '',
            icon: '',
            filename: 'malformed.yml',
            source: 'user',
            readonly: false,
            createdAt: '2026-04-02T00:00:00.000Z',
            updatedAt: '2026-04-02T00:00:00.000Z',
            triggerTypes: ['dispatch'],
            content: {},
            document:
              'pipeline:\n  name: Malformed\n  on: dispatch\n  jobs: not-an-object\n',
          },
          {
            pipelineId: 'project--allowed.yml',
            name: 'Allowed Project',
            description: '',
            icon: '',
            filename: 'allowed.yml',
            source: 'project',
            readonly: true,
            createdAt: '2026-04-03T00:00:00.000Z',
            updatedAt: '2026-04-03T00:00:00.000Z',
            triggerTypes: ['plan_ready'],
            stepCount: 1,
            scopes: ['directory'],
            relativeFilePath: 'allowed.yml',
            checkoutRelativePath: '.canopy/pipelines/allowed.yml',
            remote: {
              accountId: 'acct-1',
              remoteId: 'rem-allowed',
              shareScope: 'organization',
            },
            content: {},
            document: yamlDoc('Allowed Project', 'plan_ready'),
          },
          {
            pipelineId: 'project--blocked.yml',
            name: 'Blocked Project',
            description: '',
            icon: '',
            filename: 'blocked.yml',
            source: 'project',
            readonly: true,
            createdAt: '2026-04-03T00:00:00.000Z',
            updatedAt: '2026-04-03T00:00:00.000Z',
            triggerTypes: ['dispatch'],
            stepCount: 1,
            scopes: ['directory'],
            relativeFilePath: 'blocked.yml',
            checkoutRelativePath: '.canopy/pipelines/blocked.yml',
            content: {},
            document: yamlDoc('Blocked Project', 'dispatch'),
          },
          {
            // Escaped symlink path must be dropped BEFORE context filtering.
            pipelineId: 'project--escaped.yml',
            name: 'Escaped',
            description: '',
            icon: '',
            filename: 'escaped.yml',
            source: 'project',
            readonly: true,
            createdAt: '2026-04-03T00:00:00.000Z',
            updatedAt: '2026-04-03T00:00:00.000Z',
            triggerTypes: ['dispatch'],
            stepCount: 1,
            scopes: ['directory'],
            relativeFilePath: 'escaped.yml',
            checkoutRelativePath: '.canopy/pipelines/escaped.yml',
            content: {},
            document: yamlDoc('Escaped', 'dispatch'),
          },
        ],
        shadowedStoredPipelines: [
          {
            pipelineId: 'project--blocked.yml',
            name: 'Stored Fallback For Blocked Project',
            description: '',
            icon: '',
            filename: 'stored-blocked.yml',
            source: 'user',
            readonly: false,
            createdAt: '2026-04-01T00:00:00.000Z',
            updatedAt: '2026-04-01T00:00:00.000Z',
            triggerTypes: ['dispatch'],
            stepCount: 1,
            scopes: ['directory'],
            content: {},
            document: yamlDoc(
              'Stored Fallback For Blocked Project',
              'dispatch',
            ),
          },
          {
            pipelineId: 'project--local-only.yml',
            name: 'Stored Shadowed By Local Only',
            description: '',
            icon: '',
            filename: 'stored-local-only.yml',
            source: 'user',
            readonly: false,
            createdAt: '2026-04-01T00:00:00.000Z',
            updatedAt: '2026-04-01T00:00:00.000Z',
            triggerTypes: ['dispatch'],
            stepCount: 1,
            scopes: ['directory'],
            content: {},
            document: yamlDoc('Stored Shadowed By Local Only', 'dispatch'),
          },
        ],
        localOnlyProjectPipelines: [
          {
            pipelineId: 'project--local-only.yml',
            checkoutRelativePath: '.canopy/pipelines/local-only.yml',
          },
        ],
      });

      const served = expectPipelineListResult(
        await handler({}, { projectId: 'proj-1', worktreeId: 'wt-1' }),
      );

      const ids = served.pipelines.map((p) => p.pipelineId);
      expect(ids).toEqual([
        'user-owned',
        'user-drifted',
        'project--blocked.yml',
        'project--allowed.yml',
        'shared:canopy-cloud:rem-teammate',
      ]);
      // Owned stored row keeps revision + ownedByAutomation.
      const ownedSummary = served.pipelines.find(
        (p) => p.pipelineId === 'user-owned',
      );
      expect(ownedSummary?.ownedByAutomation).toBe(true);
      expect(ownedSummary?.revision).toBeDefined();
      // Drifted stored row withholds revision via rereadMatchesDiscovery!
      const driftedSummary = served.pipelines.find(
        (p) => p.pipelineId === 'user-drifted',
      );
      expect(driftedSummary?.revision).toBeUndefined();
      // Rejected project row let the eligible stored row survive!
      const survivedStored = served.pipelines.find(
        (p) => p.pipelineId === 'project--blocked.yml',
      );
      expect(survivedStored?.origin).toBe('user');
      expect(survivedStored?.name).toBe('Stored Fallback For Blocked Project');
      // Escaped symlink was dropped before reaching filterProjectPipelineContexts.
      expect(ids).not.toContain('project--escaped.yml');
      // Authorized local-only project row shadowed stored copy and stayed hidden.
      expect(ids).not.toContain('project--local-only.yml');
      // Author share link deduped rem-allowed while keeping teammate's share.
      const allowedSummary = served.pipelines.find(
        (p) => p.pipelineId === 'project--allowed.yml',
      );
      expect(allowedSummary?.shareRemoteId).toBe('rem-allowed');
      expect(mockDiscoverProjectPipelines).not.toHaveBeenCalled();

      // Authoritative scope miss (`complete: true, worktreeId: null`) returns
      // empty WITHOUT calling any fallback!
      mockDispatcherQuery.mockResolvedValueOnce({
        worktreeId: null,
        complete: true,
        pipelines: [],
      });
      const scopeMiss = expectPipelineListResult(
        await handler({}, { projectId: 'proj-1', worktreeId: 'wt-1' }),
      );
      expect(scopeMiss.pipelines).toEqual([]);
      expect(mockReadProjectPipelinesWithinBounds).not.toHaveBeenCalled();
      expect(mockDiscoverProjectPipelines).not.toHaveBeenCalled();

      // Mismatched worktreeId with `complete: true` also returns empty with no fallback.
      mockDispatcherQuery.mockResolvedValueOnce({
        worktreeId: 'wt-other',
        complete: true,
        pipelines: [],
      });
      const mismatch = expectPipelineListResult(
        await handler({}, { projectId: 'proj-1', worktreeId: 'wt-1' }),
      );
      expect(mismatch.pipelines).toEqual([]);
      expect(mockReadProjectPipelinesWithinBounds).not.toHaveBeenCalled();

      // Legacy/partial response (`complete` absent) or unserved uses the
      // side-effect-free `readProjectPipelinesWithinBounds` fallback and NEVER
      // invokes write-granted `discoverProjectPipelines`.
      mockDispatcherQuery.mockResolvedValueOnce({
        worktreeId: 'wt-1',
        pipelines: [],
      });
      await handler({}, { projectId: 'proj-1', worktreeId: 'wt-1' });
      expect(mockReadProjectPipelinesWithinBounds).toHaveBeenCalledTimes(1);
      expect(mockDiscoverProjectPipelines).not.toHaveBeenCalled();
    });

    it('pipelines:list-for-worktree keeps a partial daemon scan instead of rescanning the checkout, and reports partial discovery as truncated', async () => {
      const handler = requireHandler(PIPELINE_CHANNELS.LIST_FOR_WORKTREE);
      mockReadAllSidebarItems.mockResolvedValue({
        items: [
          {
            id: 'proj-1',
            type: 'single-repo',
            name: 'Repo',
            worktrees: [{ uuid: 'wt-1', setupPhase: 'ready' }],
          },
        ],
      });
      // A file main could read in the checkout: the daemon refused this
      // checkout's scan, so main must not list it from its own scan.
      await writeFile(
        path.join(mockWorktreeDir, '.canopy', 'pipelines', 'refused.yml'),
        yamlDoc('Refused By Daemon', 'dispatch'),
        'utf8',
      );
      const storedRow = {
        pipelineId: 'user-kept',
        name: 'Kept Stored',
        description: '',
        icon: '',
        filename: 'user-kept.yml',
        source: 'user',
        readonly: false,
        createdAt: '2026-04-01T00:00:00.000Z',
        updatedAt: '2026-04-01T00:00:00.000Z',
        triggerTypes: ['plan_ready'],
        stepCount: 1,
        scopes: ['directory'],
        content: {},
        document: yamlDoc('Kept Stored', 'plan_ready'),
      };

      mockDispatcherQuery.mockResolvedValueOnce({
        worktreeId: 'wt-1',
        complete: false,
        projectDiscoveryPartial: true,
        pipelines: [storedRow],
      });
      const partial = expectPipelineListResult(
        await handler({}, { projectId: 'proj-1', worktreeId: 'wt-1' }),
      );
      expect(partial.pipelines.map((p) => p.pipelineId)).toEqual(['user-kept']);
      expect(partial.truncated).toBe(true);
      expect(mockReadProjectPipelinesWithinBounds).not.toHaveBeenCalled();
      expect(mockDiscoverProjectPipelines).not.toHaveBeenCalled();

      // A partial answer for another worktree lists nothing and still does
      // not rescan.
      mockDispatcherQuery.mockResolvedValueOnce({
        worktreeId: 'wt-other',
        complete: false,
        projectDiscoveryPartial: true,
        pipelines: [storedRow],
      });
      const mismatch = expectPipelineListResult(
        await handler({}, { projectId: 'proj-1', worktreeId: 'wt-1' }),
      );
      expect(mismatch).toEqual({ pipelines: [], truncated: true });
      expect(mockReadProjectPipelinesWithinBounds).not.toHaveBeenCalled();

      // Unserved: the compatibility reader reports a failed or cut scan as
      // truncated, and a complete one without the flag.
      mockDispatcherQuery.mockRejectedValueOnce(
        corePipelineExecutionSourceUnavailableError(),
      );
      mockReadProjectPipelinesWithinBounds.mockRejectedValueOnce(
        Object.assign(new Error('scan failed'), { code: 'EACCES' }),
      );
      const failed = expectPipelineListResult(
        await handler({}, { projectId: 'proj-1', worktreeId: 'wt-1' }),
      );
      expect(failed.truncated).toBe(true);

      mockDispatcherQuery.mockRejectedValueOnce(
        corePipelineExecutionSourceUnavailableError(),
      );
      mockReadProjectPipelinesWithinBounds.mockResolvedValueOnce({
        pipelines: [],
        truncated: true,
      });
      const cut = expectPipelineListResult(
        await handler({}, { projectId: 'proj-1', worktreeId: 'wt-1' }),
      );
      expect(cut.truncated).toBe(true);

      mockDispatcherQuery.mockRejectedValueOnce(
        corePipelineExecutionSourceUnavailableError(),
      );
      const whole = expectPipelineListResult(
        await handler({}, { projectId: 'proj-1', worktreeId: 'wt-1' }),
      );
      expect(whole.truncated).toBeUndefined();
      expect(mockReadProjectPipelinesWithinBounds).toHaveBeenCalledTimes(3);
      expect(mockDiscoverProjectPipelines).not.toHaveBeenCalled();
    });

    it('compatibility reader applies the daemon checkout-root validation, excluded descendant roots, and a time budget before scanning', async () => {
      mockReadAllSidebarItems.mockResolvedValue({
        items: [
          {
            id: 'proj-1',
            type: 'single-repo',
            name: 'Repo',
            worktrees: [{ uuid: 'wt-1', setupPhase: 'ready' }],
          },
        ],
      });
      const target = {
        workspaceLocalId: 'proj-1',
        worktreeLocalId: 'wt-1',
        cwd: mockWorktreeDir,
      };

      // Workspace root with child repos: the scan excludes the descendant
      // roots and carries an abort signal.
      const childRepos = path.join(mockWorktreeDir, 'repos');
      mockGetFileBrowserRoots.mockResolvedValueOnce({
        roots: [
          {
            repoId: 'workspace-root',
            repoName: 'Workspace',
            absolutePath: mockWorktreeDir,
            rootKind: 'workspace-root',
            gitAware: false,
            excludedDescendantRoots: [childRepos],
          },
          {
            repoId: 'repo-a',
            repoName: 'A',
            absolutePath: path.join(childRepos, 'a'),
            rootKind: 'git-repo',
            gitAware: true,
            excludedDescendantRoots: [],
          },
        ],
      });
      const scoped = await listPipelinesForWorktreeReadOnlyFallback(target);
      expect(scoped.truncated).toBeUndefined();
      expect(mockReadProjectPipelinesWithinBounds).toHaveBeenCalledTimes(1);
      const scanCall = mockReadProjectPipelinesWithinBounds.mock.calls[0] as
        | unknown[]
        | undefined;
      const scanOptions = scanCall?.[3] as
        | { excludedDescendantRoots?: string[]; signal?: AbortSignal }
        | undefined;
      expect(scanOptions?.excludedDescendantRoots).toEqual([childRepos]);
      expect(scanOptions?.signal).toBeInstanceOf(AbortSignal);

      // A checkout that is itself a symlink fails the root validation and
      // is never scanned; the list is reported partial.
      const realCheckout = path.join(tempDir, 'real-checkout');
      await mkdir(realCheckout, { recursive: true });
      const linkedCheckout = path.join(tempDir, 'linked-checkout');
      await symlink(realCheckout, linkedCheckout);
      mockGetFileBrowserRoots.mockResolvedValueOnce({
        roots: [
          {
            repoId: 'proj-1',
            repoName: 'proj-1',
            absolutePath: linkedCheckout,
            rootKind: 'git-repo',
            gitAware: true,
            excludedDescendantRoots: [],
          },
        ],
      });
      const linked = await listPipelinesForWorktreeReadOnlyFallback({
        ...target,
        cwd: linkedCheckout,
      });
      expect(linked.truncated).toBe(true);
      expect(mockReadProjectPipelinesWithinBounds).toHaveBeenCalledTimes(1);

      // A list target that is not the worktree's resolved root is refused.
      mockGetFileBrowserRoots.mockResolvedValueOnce({
        roots: [
          {
            repoId: 'proj-1',
            repoName: 'proj-1',
            absolutePath: realCheckout,
            rootKind: 'git-repo',
            gitAware: true,
            excludedDescendantRoots: [],
          },
        ],
      });
      const mismatched = await listPipelinesForWorktreeReadOnlyFallback(target);
      expect(mismatched.truncated).toBe(true);
      expect(mockReadProjectPipelinesWithinBounds).toHaveBeenCalledTimes(1);

      // Roots that cannot be resolved refuse the scan too.
      mockGetFileBrowserRoots.mockRejectedValueOnce(new Error('no roots'));
      const unresolved = await listPipelinesForWorktreeReadOnlyFallback(target);
      expect(unresolved.truncated).toBe(true);
      expect(mockReadProjectPipelinesWithinBounds).toHaveBeenCalledTimes(1);

      // A scan that outlives its budget is aborted and reported truncated.
      mockReadProjectPipelinesWithinBounds.mockImplementationOnce(
        (...args: unknown[]) => {
          const options = args[3] as { signal?: AbortSignal } | undefined;
          return new Promise((_resolve, reject) => {
            options?.signal?.addEventListener('abort', () =>
              reject(new Error('scan aborted by its budget')),
            );
          });
        },
      );
      const timedOut = await listPipelinesForWorktreeReadOnlyFallback(target, {
        budgetMs: 10,
      });
      expect(timedOut.truncated).toBe(true);
      expect(mockReadProjectPipelinesWithinBounds).toHaveBeenCalledTimes(2);

      // The budget also covers the per-file rereads: a scan that answers
      // only once the budget is spent leaves its rows unread and reported.
      const lateFile = path.join(
        mockWorktreeDir,
        '.canopy',
        'pipelines',
        'late.yml',
      );
      await writeFile(lateFile, yamlDoc('Late Workflow', 'dispatch'), 'utf8');
      mockReadProjectPipelinesWithinBounds.mockImplementationOnce(
        (...args: unknown[]) => {
          const options = args[3] as { signal?: AbortSignal } | undefined;
          return new Promise((resolve) => {
            options?.signal?.addEventListener('abort', () =>
              resolve({
                pipelines: [
                  {
                    id: 'project--late.yml',
                    name: 'Late Workflow',
                    description: '',
                    icon: '',
                    filename: 'late.yml',
                    source: 'project',
                    readonly: true,
                    createdAt: '2026-04-01T00:00:00.000Z',
                    updatedAt: '2026-04-01T00:00:00.000Z',
                    triggerTypes: ['dispatch'],
                    stepCount: 1,
                    scopes: ['directory'],
                    filePath: lateFile,
                  },
                ],
                truncated: false,
              }),
            );
          });
        },
      );
      const lateRead = await listPipelinesForWorktreeReadOnlyFallback(target, {
        budgetMs: 10,
      });
      expect(lateRead.truncated).toBe(true);
      // Listed from discovery's row, but its definition was never reread:
      // a read past the budget carries no inputs (as a failed read does).
      const lateRow = lateRead.pipelines.find(
        (p) => p.pipelineId === 'project--late.yml',
      );
      expect(lateRow).toBeDefined();
      expect(lateRow?.hasRequiredInputs).toBeUndefined();
      expect(mockReadProjectPipelinesWithinBounds).toHaveBeenCalledTimes(3);
      expect(mockDiscoverProjectPipelines).not.toHaveBeenCalled();
    });
  });
}
