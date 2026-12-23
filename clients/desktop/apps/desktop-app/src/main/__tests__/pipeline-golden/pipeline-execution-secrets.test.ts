import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { inspect } from 'node:util';
import type * as DesktopRouteMock from '../../pipelines/__tests__/fixtures/daemon-store-desktop-route-mock';
import log from 'electron-log/main.js';
import { brandEnvName } from '@canopy/execution-engine/brand/env';
import {
  IPC_CHANNELS,
  initClaudeModels,
  initCodexModels,
} from '@canopy/desktop-shared/types';
import { PIPELINE_CHANNELS } from '@canopy/desktop-shared/constants/ipc-channels';
import * as executionStore from '@canopy/execution-engine/node/pipelines/executor/execution-state';
import { useFakeSplitLockKeys } from '../split-lock-key-fixture';
import { createDefaultEnvironmentConfig } from '@canopy/desktop-shared/lib/user-environment';
import { parsePipelineText } from '@canopy/execution-engine/pipelines/parse-pipeline';
import type { ExecutionState } from '@canopy/execution-engine/types/pipeline';
import type { WorkerPipelineExecutionStartParams } from '@canopy/protocol/canopy-core';
import { executionSecretFingerprints } from '@canopy/core-runtime/node/execution-secrets';
import {
  forkGoldenUtilityProcess,
  invokeIpc,
  invokeIpcFromSender,
  registerGoldenIpcHandler,
  type GoldenIpcHandler,
} from './harness';
import {
  createPipelineGoldenWorld,
  GOLDEN_WORKSPACE_ID,
  GOLDEN_WORKTREE_ID,
  keepPipelineStartsInProcess,
  type GoldenWorld,
} from './world';
import { waitForExecution } from './executions';

const mockForkUtilityProcess = (): unknown => forkGoldenUtilityProcess();
jest.mock('../../ipc/register', () => ({
  registerIpcHandler: (channel: string, handler: GoldenIpcHandler): void =>
    registerGoldenIpcHandler(channel, handler),
}));
/** The Remote Control bridge window's sender id in `invokeIpcFromSender`. */
const REMOTE_CONTROL_SENDER = 2;
jest.mock('../../remote-control/host/bridge-window', () => ({
  ...jest.requireActual<typeof BridgeWindow>(
    '../../remote-control/host/bridge-window',
  ),
  resolveRemoteBridgeSender: (sender: { id: number }): string | null =>
    sender.id === 2 ? 'golden-controller' : null,
}));
jest.mock('../../lib/helper-process', () => ({
  forkHelperProcess: (): unknown => mockForkUtilityProcess(),
}));
jest.mock('../../lib/user-environment-store', () => ({
  readEnvironmentConfig: jest.fn(),
}));
jest.mock('../../lib/github-pat-env', () => ({
  readGitHubPatForExecution: jest.fn(),
}));
jest.mock('../../canopy-runtime/daemon-linear-token-route', () => ({
  readLinearCredentialPresenceOnDaemon: jest.fn(),
  readLinearTokenForExecutionOnDaemon: jest.fn(),
}));
// The daemon owns the definitions (CAN-7524): main's reads go out on its
// route, here to a daemon over the golden world's data root.
jest.mock('../../canopy-runtime/daemon-pipeline-definition-route', () =>
  jest
    .requireActual<
      typeof DesktopRouteMock
    >('../../pipelines/__tests__/fixtures/daemon-store-desktop-route-mock')
    .desktopRouteThroughDaemonStore(),
);
jest.mock('../../organization-capabilities/pipeline-gate', () => ({
  ...jest.requireActual<object>(
    '../../organization-capabilities/pipeline-gate',
  ),
  assertOrganizationPipelineAllowed: jest.fn(() => Promise.resolve()),
}));

import { readEnvironmentConfig } from '../../lib/user-environment-store';
import { readGitHubPatForExecution } from '../../lib/github-pat-env';
import {
  readLinearCredentialPresenceOnDaemon,
  readLinearTokenForExecutionOnDaemon,
} from '../../canopy-runtime/daemon-linear-token-route';
import { assertOrganizationPipelineAllowed } from '../../organization-capabilities/pipeline-gate';
import * as daemonRoute from '../../pipelines/daemon-pipeline-route';
import type * as PipelineHandlers from '../../pipelines/pipeline-handlers';
import type * as BridgeWindow from '../../remote-control/host/bridge-window';
import * as daemonRouteContext from '../../pipelines/daemon-pipeline-route-context';
import * as daemonAccess from '../../canopy-runtime/electron-daemon-access';
import * as splitLock from '../../services/split-lock-service';
import { markUnreachable } from '../../canopy-runtime/electron-daemon-connection';
import * as userEnvironmentRuntime from '../../lib/user-environment-runtime';
import {
  DAEMON_PIPELINE_CONTROL_REFUSED_MESSAGE,
  getDaemonPipelineExecutionHandle,
} from '../../pipelines/daemon-pipeline-execution';
import {
  createDesktopRuntime,
  type DesktopCanopyDispatcher,
} from '../../canopy-runtime/desktop-runtime';
import type { CoreOperationAdapter } from '../../canopy-runtime/core-operation-adapter';
import { createCoreOperationAdapter } from '../../../__tests__/local-core-operation-adapter';
import { createWorkerPipelineAdapter } from '../../canopy-runtime/worker-pipeline-adapter';
import { setDesktopCanopyRuntime } from '../../canopy-runtime/desktop-runtime-access';
import { resetDesktopExecutionSecretsForTests } from '../../execution-secrets/owner';
import * as host from '../../pipelines/pipeline-worker-host';
import * as daemonOwner from '../../canopy-runtime/electron-daemon-owner';
import type * as claudeTuiWorkers from '../../lib/claude-tui-workers';
import { getCoworkWorkspaceRootDir } from '../../lib/paths';
import {
  getWorkspaceType,
  listRegisteredWorkspaceIds,
  registerWorkspaceTypes,
} from '../../lib/workspace-registry';
import type { WorkspaceType } from '@canopy/protocol/workspace-type';
import * as nodeRuntime from '../../lib/node-runtime';
import * as pipelineOwner from '../../pipelines/daemon-pipeline-owner';
import * as definitionOwner from '../../pipelines/daemon-definition-owner-requests';
import * as modelOwner from '../../pipelines/daemon-pipeline-model-owner';
import type { PipelineOwnerRun } from '../../pipelines/pipeline-owner-requests';
import {
  classifyDaemonPipeline,
  type DaemonClassifiedPipeline,
  type DaemonPipelineClassification,
  type DaemonPipelineClassifierContext,
} from '@canopy/execution-engine/node/pipelines/daemon-eligibility';
import {
  classifyWithDesktopNodeRuntime,
  type DesktopNodeRuntime,
} from '../../pipelines/daemon-pipeline-classification';
import { DAEMON_WORKER_CONTROL_REFUSED_MESSAGE } from '../../pipelines/daemon-pipeline-worker-control';

jest.setTimeout(120_000);
const canaries = [
  'secret-canary-env-7f3a',
  'secret-canary-pat-91c2',
  'secret-canary-linear-cd44',
  'secret-canary-env-new-88f0',
];
let world: GoldenWorld;
let runtime: DesktopCanopyDispatcher;
let operations: CoreOperationAdapter;
let executionsDir: string;
let logs: unknown[][] = [];
const starts: WorkerPipelineExecutionStartParams[] = [];
let config = createDefaultEnvironmentConfig('2026-11-05T00:00:00.000Z');
let lastPaused: ExecutionState;

function compose(): void {
  operations = createCoreOperationAdapter({
    ledgerPath: (): string => join(world.root, 'ledger', 'operations.sqlite'),
  });
  const adapter = createWorkerPipelineAdapter();
  const start = adapter.instructions['worker.pipeline.execution.start'];
  adapter.instructions['worker.pipeline.execution.start'] = (
    params,
    context,
  ): ReturnType<typeof start> => {
    starts.push(params);
    return start(params, context);
  };
  runtime = createDesktopRuntime({
    operationAdapter: operations,
    workerPipelineAdapter: adapter,
  });
  setDesktopCanopyRuntime(runtime);
}

function scanDirectory(dir: string): void {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) scanDirectory(path);
    else {
      const bytes = readFileSync(path);
      for (const canary of canaries)
        expect(bytes.includes(Buffer.from(canary))).toBe(false);
    }
  }
}
function scan(): void {
  scanDirectory(join(world.root, 'ledger'));
  scanDirectory(executionsDir);
  for (const canary of canaries)
    expect(inspect(logs, { depth: null })).not.toContain(canary);
}
const linearName = brandEnvName('LINEAR_API_KEY');
function yaml(paused: boolean): string {
  return `pipeline:
  name: Secret fixture ${paused}
  on: dispatch
  jobs:
    run:
      steps:
        - id: before
          run: |
            printf '%s\\n' "$SECRET_KEY" "$${linearName}" "$GH_TOKEN" > "$OBSERVED"
            printf '%s\\n' "$SECRET_KEY" "$${linearName}" "$GH_TOKEN"
${
  paused
    ? `        - id: ask
          run: |
            echo 'CANOPY_INPUT_REQUEST={"title":"Approve","fields":[{"key":"approved","label":"Approved","type":"boolean","required":true}]}' >> "$CANOPY_OUTPUT"
            echo 'CANOPY_PAUSE=true' >> "$CANOPY_OUTPUT"
        - id: after
          run: |
            printf '%s\\n' "$SECRET_KEY" "$${linearName}" "$GH_TOKEN" > "$AFTER"
            printf '%s\\n' "$SECRET_KEY" "$${linearName}" "$GH_TOKEN"
`
    : ''
}`;
}
async function run(
  name: string,
  paused = false,
  source = yaml(paused),
): Promise<ExecutionState> {
  const pipelineId = await world.saveUserPipeline(source, name);
  const { startPipelineExecutionFromMain } =
    await import('../../pipelines/pipeline-handlers');
  const result = await startPipelineExecutionFromMain({
    pipeline: parsePipelineText(source),
    options: {
      pipelineId,
      cwd: world.worktreePath,
      scope: 'worktree',
      projectId: GOLDEN_WORKSPACE_ID,
      worktreeId: GOLDEN_WORKTREE_ID,
      target: {
        scope: 'worktree',
        workspace_id: GOLDEN_WORKSPACE_ID,
        worktree_id: GOLDEN_WORKTREE_ID,
        path: world.worktreePath,
        created: false,
      },
      env: {
        OBSERVED: join(world.root, `${name}.env`),
        AFTER: join(world.root, `${name}-after.env`),
      },
    },
    getWindow: () => null,
  });
  if (!result.success) throw new Error(result.error);
  const state = await waitForExecution(executionsDir, result.data.id, [
    paused ? 'paused' : 'success',
  ]);
  const { getActiveExecutionHandle } =
    await import('../../pipelines/pipeline-execution-registry');
  await getActiveExecutionHandle(state.id)?.waitForCompletion();
  return state;
}

beforeAll(async () => {
  world = await createPipelineGoldenWorld();
  const { mkdirSync } = await import('node:fs');
  mkdirSync(join(world.root, 'ledger'));
  logs = [];
  for (const name of ['debug', 'info', 'warn', 'error', 'log'] as const) {
    jest.spyOn(console, name).mockImplementation((...args: unknown[]): void => {
      logs.push(args);
    });
    jest.spyOn(log, name).mockImplementation((...args: unknown[]): void => {
      logs.push(args);
    });
  }
  const now = '2026-11-05T00:00:00.000Z';
  config = createDefaultEnvironmentConfig(now);
  config.environments.push({
    id: 'secrets',
    name: 'Secrets',
    parentId: null,
    isDefault: false,
    uiMode: 'key-value',
    createdAt: now,
    updatedAt: now,
    variables: [{ key: 'SECRET_KEY', value: canaries[0], secret: true }],
  });
  config.globalRuntimes.pipeline = 'secrets';
  jest
    .mocked(readEnvironmentConfig)
    .mockImplementation(() =>
      Promise.resolve({ data: config, encryptionAvailable: true }),
    );
  jest.mocked(readGitHubPatForExecution).mockReturnValue(canaries[1]);
  jest.mocked(readLinearCredentialPresenceOnDaemon).mockResolvedValue('stored');
  jest.mocked(readLinearTokenForExecutionOnDaemon).mockResolvedValue({
    status: 'ok',
    value: canaries[2],
  });
  compose();
  const { createElectronExecutionRuntime } =
    await import('../../pipelines/execution-runtime');
  executionsDir = createElectronExecutionRuntime().executionsDir;
});
afterAll(async () => {
  try {
    const { shutdownPipelineProcessHost } =
      await import('../../pipelines/process-host-runner');
    await shutdownPipelineProcessHost();
    await runtime.shutdown();
    scan();
  } finally {
    setDesktopCanopyRuntime(null);
    jest.restoreAllMocks();
    await world.dispose();
  }
});

beforeEach(keepPipelineStartsInProcess);

it('a pipeline step receives its secrets only through the redeemed launch', async () => {
  const staged = jest.spyOn(host, 'stagePipelineLaunch');
  const state = await run('start');
  expect(
    readFileSync(join(world.root, 'start.env'), 'utf8').trim().split('\n'),
  ).toEqual([canaries[0], canaries[2], canaries[1]]);
  expect(staged.mock.calls.at(-1)?.[1].options.secretEnv).toBeUndefined();
  const params = starts.at(-1);
  expect(params?.secrets).toHaveLength(3);
  const parent = (
    await operations.service.list({ kinds: ['core.pipeline.run'], limit: 100 })
  ).items.find((item) => item.scope.executionId === state.id);
  if (!parent) throw new Error('Missing pipeline operation');
  const [delegation] = await runtime.localWorker.listDelegations(
    parent.operationId,
  );
  expect(delegation?.secrets).toEqual(
    executionSecretFingerprints(params?.secrets),
  );
  scan();
});
describe('Split PR admission during replay', () => {
  useFakeSplitLockKeys();

  const target = {
    projectId: GOLDEN_WORKSPACE_ID,
    worktreeId: GOLDEN_WORKTREE_ID,
    mode: 'review',
  };
  const start = (): Promise<unknown> =>
    invokeIpc(IPC_CHANNELS.githubSplitWorkflowStart, target);
  const refusal = {
    name: 'SplitStartBlockedError',
    blocker: 'running-pipeline',
  };
  let splitStartSpy: jest.SpyInstance | undefined;
  let splitExitSpy: jest.SpyInstance | undefined;
  beforeAll(async () => {
    const splitWorkflowRoute =
      await import('../../lib/daemon-split-workflow-route');
    splitStartSpy = jest
      .spyOn(splitWorkflowRoute, 'startSplitWorkflowInDaemon')
      .mockResolvedValue({
        mode: 'review',
        locked: true,
        phase: 'ready',
        executing: false,
        runId: null,
        statusMessage: 'Waiting for your plan approval',
      });
    splitExitSpy = jest
      .spyOn(splitWorkflowRoute, 'exitSplitWorkflowInDaemon')
      .mockResolvedValue({
        exited: true,
        releasedLock: true,
        cancelledExecution: false,
        settledExecution: false,
      });
    const { registerGitHubHandlers } = await import('../../ipc/github');
    const poller = await import('../../lib/github-poller');
    const polling = jest
      .spyOn(poller, 'startPolling')
      .mockImplementation(() => {});
    registerGitHubHandlers(() => null, {
      dispatcher: runtime,
      resolveCaller: () => ({
        principalId: 'local-desktop-user',
        clientInstanceId: 'review',
        authorityId: 'local',
        interfaceKind: 'desktop',
        grants: [],
      }),
    });
    polling.mockRestore();
  });
  afterAll(() => {
    splitStartSpy?.mockRestore();
    splitExitSpy?.mockRestore();
  });

  it('explains service custody in stable reviewed commits and both Split PR handlers and unlocks the workflow', async () => {
    const { DaemonSelfCustodyHelperError } =
      await import('../../canopy-runtime/daemon-agent-custody');
    const { toIpcRejection } = await import('../../ipc/app-error-rejection');
    const policy = await import('../../ipc/app-error-policy');
    const planner = await import('../../lib/pr-split-planner');
    const routes = await import('../../lib/daemon-commit-messages-route');
    const candidates =
      await import('../../lib/commit-generation-model-candidates');
    const helper = await import('../../ollama/helper-invocation');
    const stable = jest
      .spyOn(policy, 'ipcShowsRawErrorDetail')
      .mockReturnValue(false);
    const models = jest
      .spyOn(candidates, 'resolveCommitGenerationModelCandidates')
      .mockResolvedValue({ model: 'haiku', fallbackModels: [] });
    const owner = jest
      .spyOn(helper, 'resolveHelperWorkOwner')
      .mockResolvedValue({ kind: 'personal' });
    const blocked = new DaemonSelfCustodyHelperError();
    const message = blocked.message;
    blocked.message = 'private diagnostic';
    const tickets = jest
      .spyOn(routes, 'withCommitMessageProxyTickets')
      .mockRejectedValueOnce(blocked)
      .mockRejectedValueOnce(new Error('private diagnostic'));
    const dispatch = jest.spyOn(routes, 'routeCommitMessagesToDaemon');
    const plan = jest.spyOn(planner, 'planPrSplit').mockRejectedValue(blocked);
    const request = {
      projectId: target.projectId,
      worktreeId: target.worktreeId,
    };
    const invokeStable = async (channel: string): Promise<unknown> => {
      try {
        return await invokeIpc(channel, request);
      } catch (error) {
        throw toIpcRejection(channel, error);
      }
    };
    try {
      const commit = IPC_CHANNELS.githubGenerateCommitMessages;
      await expect(invokeStable(commit)).rejects.toThrow(message);
      const unrelated: unknown = await invokeStable(commit).catch(
        (error: unknown) => error,
      );
      expect(String(unrelated)).not.toContain(message);
      expect(String(unrelated)).not.toContain('private diagnostic');
      expect(dispatch).not.toHaveBeenCalled();
      const refused = { status: 'refused', code: 'service_login', message };
      await expect(
        invokeStable(IPC_CHANNELS.githubSplitPrPlan),
      ).resolves.toEqual(refused);
      splitExitSpy?.mockClear();
      await expect(
        invokeStable(IPC_CHANNELS.githubSplitWorkflowStart),
      ).resolves.toEqual({ mode: 'plan', result: refused });
      expect(splitExitSpy).toHaveBeenCalledTimes(1);
      expect(splitLock.isSplitLocked(target.projectId, target.worktreeId)).toBe(
        false,
      );
    } finally {
      for (const spy of [stable, models, owner, tickets, dispatch, plan])
        spy.mockRestore();
    }
  });

  it('refuses Split PR after rerun returns but before persistStart installs running', async () => {
    const source = await run('split-pending');
    const { rerunPipelineExecutionFromMain } =
      await import('../../pipelines/pipeline-handlers');
    const id = 'split-pending-rerun';
    const writing = Promise.withResolvers<void>();
    const proceed = Promise.withResolvers<void>();
    const save = executionStore.saveExecutionStateIfUnchanged;
    const install = jest
      .spyOn(executionStore, 'saveExecutionStateIfUnchanged')
      .mockImplementation(async (...args) => {
        if (args[0].id === id && args[0].status === 'running') {
          writing.resolve();
          await proceed.promise;
        }
        return save(...args);
      });
    try {
      await expect(
        rerunPipelineExecutionFromMain({
          executionId: source.id,
          rerunExecutionId: id,
          getWindow: () => null,
        }),
      ).resolves.toMatchObject({
        success: true,
        data: { id, status: 'running' },
      });
      await writing.promise;
      await expect(
        executionStore.loadExecutionState(id, executionsDir),
      ).resolves.toMatchObject({ status: 'pending' });
      await expect(start()).rejects.toMatchObject(refusal);
      // The first scan can predate the replay. The locked rescan must back out.
      const listing = jest
        .spyOn(executionStore, 'listExecutionSummaries')
        .mockResolvedValueOnce([]);
      try {
        await expect(start()).rejects.toMatchObject(refusal);
        expect(listing).toHaveBeenCalledTimes(2);
        expect(
          splitLock.isSplitLocked(target.projectId, target.worktreeId),
        ).toBe(false);
      } finally {
        listing.mockRestore();
      }
    } finally {
      splitLock.releaseSplitLock(target.projectId, target.worktreeId);
      install.mockRestore();
      proceed.resolve();
      await waitForExecution(executionsDir, id, ['success']);
    }
  });
  it('blocks a pending daemon owner before reconnect but admits an abandoned pending record', async () => {
    const source = await run('split-orphan');
    const file = join(executionsDir, source.id + '.json');
    const original = readFileSync(file);
    const pending = {
      ...source,
      status: 'pending',
      completed_at: undefined,
      owner_start_identity: undefined,
    };
    const { clearSplitPrRuntimeProjection } =
      await import('../../services/split-pr-runtime-projection');
    try {
      writeFileSync(
        file,
        JSON.stringify({ ...pending, owner_pid: process.ppid }),
      );
      await expect(start()).rejects.toMatchObject(refusal);
      writeFileSync(file, JSON.stringify({ ...pending, owner_pid: undefined }));
      await expect(start()).resolves.toEqual({
        mode: 'review',
        result: { status: 'locked' },
      });
    } finally {
      splitLock.releaseSplitLock(target.projectId, target.worktreeId);
      clearSplitPrRuntimeProjection(target.projectId, target.worktreeId);
      writeFileSync(file, original);
    }
  });
  it('github:split-lock-state unions local-only split locks with daemon locks and degrades to the local mirror on daemon failure', async () => {
    const splitWorkflowRoute =
      await import('../../lib/daemon-split-workflow-route');
    const lockStateSpy = jest.spyOn(
      splitWorkflowRoute,
      'readSplitLockStateFromDaemon',
    );
    const localWorkspaceId = 'ws-temp-split-local';
    const localWorktreeId = 'wt-temp-split-local';
    await splitLock.acquireSplitLock(localWorkspaceId, localWorktreeId);
    try {
      lockStateSpy.mockResolvedValueOnce({
        locked: [
          {
            workspaceId: 'ws-daemon-only',
            worktreeId: 'wt-daemon-only',
            executing: true,
            runId: 'run-daemon-1',
            acquisitionId: 'acq-1',
            executionAcquisitionId: 'acq-2',
          },
        ],
        activeExecutions: [],
      });
      await expect(
        invokeIpc(IPC_CHANNELS.githubSplitLockState),
      ).resolves.toEqual({
        locked: [
          {
            workspaceId: 'ws-daemon-only',
            worktreeId: 'wt-daemon-only',
            executing: true,
          },
          {
            workspaceId: localWorkspaceId,
            worktreeId: localWorktreeId,
            executing: false,
          },
        ],
      });

      lockStateSpy.mockRejectedValueOnce(
        new Error('core-daemon is unreachable.'),
      );
      await expect(
        invokeIpc(IPC_CHANNELS.githubSplitLockState),
      ).resolves.toEqual({
        locked: [
          {
            workspaceId: localWorkspaceId,
            worktreeId: localWorktreeId,
            executing: false,
          },
        ],
      });
    } finally {
      lockStateSpy.mockRestore();
      splitLock.releaseSplitLock(localWorkspaceId, localWorktreeId);
    }
  });
});

it('a resume after a restart redeems a new lease and sees the current value', async () => {
  const state = await run('restart', true);
  await runtime.shutdown();
  resetDesktopExecutionSecretsForTests();
  config.environments
    .find((env) => env.id === 'secrets')
    ?.variables.splice(0, 1, {
      key: 'SECRET_KEY',
      value: canaries[3],
      secret: true,
    });
  compose();
  const { resumePipelineExecutionFromMain } =
    await import('../../pipelines/pipeline-resume-service');
  const pause = state.pending_pauses[0];
  if (!pause) throw new Error('Missing pause');
  await resumePipelineExecutionFromMain({
    executionId: state.id,
    initiationSource: 'user',
    getWindow: () => null,
    pauseResponses: [
      {
        checkpoint_id: pause.id,
        job_id: pause.job_id,
        step_id: pause.step_id,
        answers: { approved: true },
      },
    ],
  });
  await waitForExecution(executionsDir, state.id, ['success']);
  expect(
    readFileSync(join(world.root, 'restart-after.env'), 'utf8')
      .trim()
      .split('\n'),
  ).toEqual([canaries[3], canaries[2], canaries[1]]);
  lastPaused = await run('no-grant', true);
  scan();
});
it('a control with no staged lease is refused before the executor runs', async () => {
  const { buildPipelineSecretBindings } =
    await import('../../execution-secrets/bindings');
  const bindings = await buildPipelineSecretBindings({
    workspaceId: GOLDEN_WORKSPACE_ID,
  });
  const path = join(executionsDir, `${lastPaused.id}.json`);
  const before = readFileSync(path);
  const launch = jest.fn();
  const requestId = 'resume-no-grant';
  const staged = host.stagePipelineControl(requestId, launch);
  const result = await runtime.pipelineRuns.control({
    control: {
      operation: 'worker.pipeline.execution.resume',
      params: {
        requestId,
        executionId: lastPaused.id,
        initiationSource: 'user',
        secrets: bindings,
      },
    },
    origin: { kind: 'client', sourceId: 'fixture' },
    owner: { kind: 'principal', id: 'fixture' },
  });
  staged.take();
  expect(result.status).toBe('failed');
  if (result.status !== 'completed')
    expect(result.error?.code).toBe('worker.executionSecret.notGranted');
  expect(launch).not.toHaveBeenCalled();
  expect(readFileSync(path)).toEqual(before);
});
describe('a run the app sent to the daemon (CAN-9910 S3)', () => {
  // The resume path the `pipelines:resume` handler (PIPELINE_CHANNELS.RESUME)
  // takes, which sends worker.pipeline.execution.resume to the daemon.
  /** What the app records when the daemon accepts a start. */
  function markDaemonRun(executionId: string): void {
    mkdirSync(join(executionsDir, executionId, 'host'), { recursive: true });
    writeFileSync(
      join(executionsDir, executionId, 'host', 'daemon-run.json'),
      '{"version":1,"ownerBound":false,"modelSteps":false,"commitHooks":false}\n',
    );
  }
  function rewrite(
    executionId: string,
    change: Record<string, unknown>,
  ): Buffer {
    const file = join(executionsDir, `${executionId}.json`);
    const state: unknown = JSON.parse(readFileSync(file, 'utf8'));
    if (typeof state !== 'object' || state === null)
      throw new Error('Unreadable stored run');
    writeFileSync(file, JSON.stringify({ ...state, ...change }, null, 2));
    return readFileSync(file);
  }
  async function resume(
    state: ExecutionState,
    extra: { readonly cwd?: string } = {},
  ): Promise<unknown> {
    const { resumePipelineExecutionFromMain } =
      await import('../../pipelines/pipeline-resume-service');
    const pause = state.pending_pauses[0];
    if (!pause) throw new Error('Missing pause');
    return resumePipelineExecutionFromMain({
      executionId: state.id,
      initiationSource: 'user',
      getWindow: () => null,
      ...extra,
      pauseResponses: [
        {
          checkpoint_id: pause.id,
          job_id: pause.job_id,
          step_id: pause.step_id,
          answers: { approved: true },
        },
      ],
    });
  }
  let selected = true;
  let stagedRuntime:
    | jest.SpiedFunction<typeof nodeRuntime.getDesktopNodeRuntime>
    | undefined;
  const send = jest.fn<
    ReturnType<typeof daemonRoute.controlPipelineInDaemon>,
    Parameters<typeof daemonRoute.controlPipelineInDaemon>
  >();
  beforeEach(() => {
    selected = true;
    send.mockReset();
    // A build stages the desktop runtime the app runs Node steps with.
    stagedRuntime = jest
      .spyOn(nodeRuntime, 'getDesktopNodeRuntime')
      .mockResolvedValue({
        nodeProcess: { command: process.execPath },
        tsxCli: join(world.root, 'tsx-cli.mjs'),
      });
    jest
      .spyOn(daemonRouteContext, 'resolvePipelineDaemonRoute')
      .mockResolvedValue({
        ...daemonRoute,
        // The run itself starts in the app; only its controls are routed.
        selectDaemonPipeline: () => false,
        selectDaemonPipelineControl: () => selected,
        controlPipelineInDaemon: send,
      });
  });
  afterEach(() => {
    jest.mocked(daemonRouteContext.resolvePipelineDaemonRoute).mockRestore();
    stagedRuntime?.mockRestore();
  });

  it('is controlled in the daemon from its durable mark, with the secrets core redeemed for that control', async () => {
    const state = await run('daemon-resume', true);
    // Only the mark on disk says the daemon has it: no follower, no memory.
    markDaemonRun(state.id);
    send.mockResolvedValue({ outcome: 'updated', state });
    await resume(state);
    expect(send).toHaveBeenCalledTimes(1);
    const [control, carry, dir] = send.mock.calls[0] ?? [];
    const secretEnv = carry?.secretEnv;
    expect(dir).toBe(executionsDir);
    // The run's environment as the app's own resume builds it now.
    expect(carry?.env).toEqual(expect.any(Object));
    // An admitted resume starts the run: it is never held paused.
    expect(carry?.holdPaused).toBeUndefined();
    expect(control).toMatchObject({
      operation: 'worker.pipeline.execution.resume',
      params: { executionId: state.id },
    });
    // The control's own lease: the current values, never stored ones.
    expect(Object.values(secretEnv ?? {})).toEqual(
      expect.arrayContaining([canaries[2], canaries[1]]),
    );
    // The app did not run the run itself.
    expect(existsSync(join(world.root, 'daemon-resume-after.env'))).toBe(false);
  });

  it('takes over before dispatch when the commit model changes to Codex during a pause', async () => {
    const preferences = await import('../../lib/preferences-store');
    const original = await preferences.readPreferencesFile();
    const read = jest
      .spyOn(preferences, 'readPreferencesFile')
      .mockResolvedValue({ ...original, commitGenerationModel: 'haiku' });
    const bundled = process.env.CANOPY_BUNDLED_RESOURCES_DIR;
    process.env.CANOPY_BUNDLED_RESOURCES_DIR = join(
      process.cwd(),
      'packages/desktop-shared/resources',
    );
    try {
      // Classification walks even a skipped commit. Do not actually push.
      const state = await run(
        'commit-model',
        true,
        yaml(true) +
          `
        - id: commit
          if: failure()
          uses: builtin/git-commit-push
`,
      );
      markDaemonRun(state.id);
      const key = brandEnvName('PREF_COMMIT_GENERATION_MODEL');
      expect(state.env[key]).toBe('haiku');
      read.mockResolvedValue({ ...original, commitGenerationModel: 'gpt-5.4' });
      send.mockResolvedValue({ outcome: 'updated', state });
      await resume(state);
      expect(send).not.toHaveBeenCalled();
      const finished = await waitForExecution(executionsDir, state.id, [
        'success',
      ]);
      expect(finished.env[key]).toBe('gpt-5.4');
      expect(
        await daemonRoute.readDaemonRunMark(executionsDir, state.id),
      ).toBeNull();
    } finally {
      process.env.CANOPY_BUNDLED_RESOURCES_DIR = bundled;
      read.mockRestore();
    }
  });

  describe("a turned-off Claude worker's strict MCP (CAN-9909)", () => {
    // A plan or task event binds the model owner even for a shell-only run.
    function markOwnerRun(id: string): void {
      markDaemonRun(id);
      writeFileSync(
        join(executionsDir, id, 'host', 'daemon-run.json'),
        '{"version":1,"ownerBound":false,"modelSteps":true,"commitHooks":false,"desktopNodeRuntime":true}\n',
      );
    }

    async function withStrictMcp(body: () => Promise<void>): Promise<void> {
      const workers = await import('../../lib/claude-tui-workers');
      const strict = jest
        .spyOn(workers, 'isClaudePipelineWorkerTurnedOff')
        .mockReturnValue(true);
      try {
        await body();
        expect(strict).toHaveBeenCalled();
      } finally {
        strict.mockRestore();
      }
    }

    it('leaves a shell-only run in the daemon, as a fresh launch goes there', async () => {
      const state = await run('strict-mcp-shell', true);
      markOwnerRun(state.id);
      send.mockResolvedValue({ outcome: 'updated', state });
      await withStrictMcp(() => resume(state).then(() => undefined));
      expect(send).toHaveBeenCalledTimes(1);
      expect(
        await daemonRoute.readDaemonRunMark(executionsDir, state.id),
      ).not.toBeNull();
    });

    it.each([true, false])(
      'keeps a model-free TSX run marked (runtime available: %s)',
      async (available) => {
        const state = await run(
          'strict-mcp-tsx',
          true,
          yaml(true) +
            `
        - id: ts
          if: failure()
          shell: tsx
          run: console.log(1)
`,
        );
        markOwnerRun(state.id);
        send.mockResolvedValue({ outcome: 'updated', state });
        const lookup = jest
          .spyOn(nodeRuntime, 'getDesktopNodeRuntime')
          .mockResolvedValue({
            nodeProcess: { command: process.execPath },
            tsxCli: available ? join(world.root, 'tsx-cli.mjs') : '',
          });
        try {
          await withStrictMcp(async () => {
            if (available) await resume(state);
            else
              await expect(resume(state)).rejects.toThrow(
                DAEMON_WORKER_CONTROL_REFUSED_MESSAGE,
              );
          });
          expect(send).toHaveBeenCalledTimes(available ? 1 : 0);
          expect(lookup).toHaveBeenCalledTimes(1);
          expect(
            await daemonRoute.readDaemonRunMark(executionsDir, state.id),
          ).not.toBeNull();
        } finally {
          lookup.mockRestore();
        }
      },
    );

    it.each(['launch', 'resume'])(
      'keeps a Codex-only %s in the daemon',
      async (operation) => {
        const bundled = process.env.CANOPY_BUNDLED_RESOURCES_DIR;
        process.env.CANOPY_BUNDLED_RESOURCES_DIR = join(
          process.cwd(),
          'packages/desktop-shared/resources',
        );
        const owner = jest
          .spyOn(daemonOwner, 'isDaemonPipelineOwnerPossible')
          .mockReturnValue(true);
        const lookup = jest
          .spyOn(nodeRuntime, 'getDesktopNodeRuntime')
          .mockResolvedValue({
            nodeProcess: { command: process.execPath },
            tsxCli: join(world.root, 'tsx-cli.mjs'),
          });
        initCodexModels([{ id: 'gpt-5.5', label: 'GPT 5.5' }]);
        try {
          const source =
            yaml(true).replace(
              '  jobs:',
              `  model_aliases:
    - id: fixed
      name: Fixed
      defaults:
        base: gpt-5.5
  jobs:`,
            ) +
            `
        - id: agent
          if: failure()
          uses: builtin/agent-prompt
          with:
            prompt: hi
            model: gpt-5.5
        - id: alias
          if: failure()
          uses: builtin/agent-prompt
          with:
            prompt: hi
            model: fixed
`;
          if (operation === 'launch') {
            const { createElectronExecutionRuntime } =
              await import('../../pipelines/execution-runtime');
            const built = await daemonRoute.buildDaemonPipelineLaunch(
              parsePipelineText(source),
              {
                pipelineId: 'strict-codex',
                runtime: createElectronExecutionRuntime(),
                cwd: world.worktreePath,
                scope: 'worktree',
                projectId: GOLDEN_WORKSPACE_ID,
                worktreeId: GOLDEN_WORKTREE_ID,
                claudeWorkerStrictMcp: true,
              },
            );
            expect(
              built.ok ? built.launch.nativeModelSelections : built.reason,
            ).toEqual([
              expect.objectContaining({ harness: 'codex' }),
              expect.objectContaining({ harness: 'codex', aliasId: 'fixed' }),
            ]);
          } else {
            const state = await run('strict-codex', true, source);
            markOwnerRun(state.id);
            // The app saves the launch's catalog beside the mark on a start.
            await (
              await import('../../pipelines/daemon-pipeline-launch-catalog')
            ).recordDaemonLaunchCatalog(
              executionsDir,
              state.id,
              (
                await import('../../models/fresh-pin-harness')
              ).freshPinModelRegistrySnapshot('pipeline-launch'),
            );
            send.mockResolvedValue({ outcome: 'updated', state });
            await withStrictMcp(() => resume(state).then(() => undefined));
            expect(send).toHaveBeenCalledTimes(1);
            expect(
              await daemonRoute.readDaemonRunMark(executionsDir, state.id),
            ).not.toBeNull();
          }
        } finally {
          initCodexModels([]);
          owner.mockRestore();
          lookup.mockRestore();
          if (bundled === undefined)
            delete process.env.CANOPY_BUNDLED_RESOURCES_DIR;
          else process.env.CANOPY_BUNDLED_RESOURCES_DIR = bundled;
        }
      },
    );

    it('takes a run with model steps over before dispatch, as a fresh launch stays in the app', async () => {
      const bundled = process.env.CANOPY_BUNDLED_RESOURCES_DIR;
      process.env.CANOPY_BUNDLED_RESOURCES_DIR = join(
        process.cwd(),
        'packages/desktop-shared/resources',
      );
      const owner = jest
        .spyOn(daemonOwner, 'isDaemonPipelineOwnerPossible')
        .mockReturnValue(true);
      const lookup = jest
        .spyOn(nodeRuntime, 'getDesktopNodeRuntime')
        .mockResolvedValue({
          nodeProcess: { command: process.execPath },
          tsxCli: join(world.root, 'tsx-cli.mjs'),
        });
      try {
        // Classification walks even a skipped step. Do not call a model.
        const source =
          yaml(true) +
          `
        - id: agent
          if: failure()
          uses: builtin/agent-prompt
          with:
            prompt: hi
`;
        const { createElectronExecutionRuntime } =
          await import('../../pipelines/execution-runtime');
        const built = await daemonRoute.buildDaemonPipelineLaunch(
          parsePipelineText(source),
          {
            pipelineId: 'strict-mcp-model',
            runtime: createElectronExecutionRuntime(),
            cwd: world.worktreePath,
            scope: 'worktree',
            projectId: GOLDEN_WORKSPACE_ID,
            worktreeId: GOLDEN_WORKTREE_ID,
            claudeWorkerStrictMcp: true,
          },
        );
        expect(built).toEqual({ ok: false, reason: 'terminal_mode' });
        const state = await run('strict-mcp-model', true, source);
        markOwnerRun(state.id);
        send.mockResolvedValue({ outcome: 'updated', state });
        await withStrictMcp(async () => {
          await resume(state);
          expect(send).not.toHaveBeenCalled();
          await waitForExecution(executionsDir, state.id, ['success']);
        });
        expect(
          await daemonRoute.readDaemonRunMark(executionsDir, state.id),
        ).toBeNull();
      } finally {
        lookup.mockRestore();
        owner.mockRestore();
        if (bundled === undefined)
          delete process.env.CANOPY_BUNDLED_RESOURCES_DIR;
        else process.env.CANOPY_BUNDLED_RESOURCES_DIR = bundled;
      }
    });
  });

  it("takes one control at a time, so an overlapping one never touches the first one's run", async () => {
    const state = await run('daemon-overlap', true);
    markDaemonRun(state.id);
    let answer: (value: {
      outcome: 'updated';
      state: ExecutionState;
    }) => void = () => undefined;
    send.mockReturnValue(
      new Promise((resolve) => {
        answer = resolve;
      }),
    );
    const first = resume(state);
    for (let i = 0; i < 200 && send.mock.calls.length === 0; i += 1)
      await new Promise((resolve) => setTimeout(resolve, 25));
    expect(send).toHaveBeenCalledTimes(1);
    // Refused before it restores or releases any binding of the run.
    await expect(resume(state)).rejects.toThrow(
      'Another control of this workflow run is under way.',
    );
    expect(send).toHaveBeenCalledTimes(1);
    answer({ outcome: 'updated', state });
    await expect(first).resolves.toBeDefined();
  });

  it('takes its lock before anything is read, so a control that comes while another is under way never reaches the daemon', async () => {
    const state = await run('daemon-race', true);
    markDaemonRun(state.id);
    let answer: (value: {
      outcome: 'updated';
      state: ExecutionState;
    }) => void = () => undefined;
    send.mockReturnValue(
      new Promise((resolve) => {
        answer = resolve;
      }),
    );
    const first = resume(state);
    for (let i = 0; i < 200 && send.mock.calls.length === 0; i += 1)
      await new Promise((resolve) => setTimeout(resolve, 25));
    expect(send).toHaveBeenCalledTimes(1);
    // A later control of the run is refused at once: it reads no stored
    // state or mark it could act on once the first one's follower is in.
    const reads = jest.spyOn(host, 'readStoredPipelineExecution');
    const launch = jest.fn();
    const { controlPipelineThroughLocalWorker } =
      await import('../../pipelines/pipeline-worker-dispatch');
    await expect(
      controlPipelineThroughLocalWorker(
        {
          operation: 'worker.pipeline.matrixVariant.cancel',
          params: {
            requestId: 'race-late',
            executionId: state.id,
            jobId: 'run',
            variantJobId: 'run',
          },
        },
        launch,
        'client',
        [],
      ),
    ).rejects.toThrow('Another control of this workflow run is under way.');
    expect(reads).not.toHaveBeenCalled();
    expect(launch).not.toHaveBeenCalled();
    reads.mockRestore();
    expect(send).toHaveBeenCalledTimes(1);
    answer({ outcome: 'updated', state });
    await expect(first).resolves.toBeDefined();
  });

  it('keeps its daemon mark when a control the app takes over is refused', async () => {
    const state = await run('daemon-app-refused', true);
    markDaemonRun(state.id);
    rewrite(state.id, { pipeline_id: 'shared:server-1:remote-2' });
    jest
      .mocked(assertOrganizationPipelineAllowed)
      .mockRejectedValueOnce(
        new Error('Your organization turned this workflow off.'),
      );
    // A resume with its own folder stays in the app, whose checks refuse it.
    await expect(resume(state, { cwd: world.worktreePath })).rejects.toThrow(
      'Your organization turned this workflow off.',
    );
    expect(send).not.toHaveBeenCalled();
    expect(
      existsSync(join(executionsDir, state.id, 'host', 'daemon-run.json')),
    ).toBe(true);
  });

  it("is refused before it is sent when the app's own checks refuse it", async () => {
    const state = await run('daemon-revoked', true);
    markDaemonRun(state.id);
    // A shared organization pipeline its project has switched off since.
    const before = rewrite(state.id, {
      pipeline_id: 'shared:server-1:remote-1',
    });
    jest
      .mocked(assertOrganizationPipelineAllowed)
      .mockRejectedValueOnce(
        new Error('Your organization turned this workflow off.'),
      );
    await expect(resume(state)).rejects.toThrow(
      'Your organization turned this workflow off.',
    );
    expect(send).not.toHaveBeenCalled();
    expect(readFileSync(join(executionsDir, `${state.id}.json`))).toEqual(
      before,
    );
  });

  /** A run paused on each of its matrix variants, with `after` still to run. */
  async function matrixRun(
    name: string,
    targets: readonly string[],
    fail = false,
    extraSteps = '',
  ): Promise<ExecutionState> {
    const source = `pipeline:
  name: Matrix fixture ${name}
  on: dispatch
  jobs:
    check:
      strategy:
        matrix:
          target: [${targets.join(', ')}]
      steps:
        - id: hold
          run: ${fail ? "'exit 1'" : `echo 'CANOPY_PAUSE=true' >> "$CANOPY_OUTPUT"`}
    after:
      needs: [check]
      if: always()
      steps:
        - id: mark
          run: 'true'
${extraSteps}`;
    const pipelineId = await world.saveUserPipeline(source, name);
    const { startPipelineExecutionFromMain } =
      await import('../../pipelines/pipeline-handlers');
    const result = await startPipelineExecutionFromMain({
      pipeline: parsePipelineText(source),
      options: {
        pipelineId,
        cwd: world.worktreePath,
        scope: 'worktree',
        projectId: GOLDEN_WORKSPACE_ID,
        worktreeId: GOLDEN_WORKTREE_ID,
        target: {
          scope: 'worktree',
          workspace_id: GOLDEN_WORKSPACE_ID,
          worktree_id: GOLDEN_WORKTREE_ID,
          path: world.worktreePath,
          created: false,
        },
      },
      getWindow: () => null,
    });
    if (!result.success) throw new Error(result.error);
    const state = await waitForExecution(executionsDir, result.data.id, [
      fail ? 'failure' : 'paused',
    ]);
    const { getActiveExecutionHandle } =
      await import('../../pipelines/pipeline-execution-registry');
    await getActiveExecutionHandle(state.id)?.waitForCompletion();
    return state;
  }
  async function cancelVariant(
    state: ExecutionState,
    variantJobId: string,
  ): Promise<ExecutionState> {
    const { cancelMatrixVariantFromMain } =
      await import('../../pipelines/pipeline-handlers');
    return cancelMatrixVariantFromMain({
      request: { executionId: state.id, jobId: 'check', variantJobId },
      getWindow: () => null,
    });
  }
  /** Waits until the paused run's follower has settled and left. */
  async function waitForSettled(executionId: string): Promise<void> {
    for (
      let i = 0;
      i < 200 && getDaemonPipelineExecutionHandle(executionId);
      i += 1
    )
      await new Promise((resolve) => setTimeout(resolve, 25));
    expect(getDaemonPipelineExecutionHandle(executionId)).toBeUndefined();
  }
  async function atCapacity(): Promise<jest.SpyInstance> {
    const { getResourceMonitorService, ResourceGuardError } =
      await import('../../resource-monitor');
    return jest
      .spyOn(getResourceMonitorService(), 'reservePipelineExecutionStart')
      .mockImplementation(() => {
        throw new ResourceGuardError(
          'Too many workflows are running.',
          'limit',
        );
      });
  }

  it('records the last variant cancellation with its live daemon owner before switching commit models for the continuation', async () => {
    const preferences = await import('../../lib/preferences-store');
    const original = await preferences.readPreferencesFile();
    const read = jest
      .spyOn(preferences, 'readPreferencesFile')
      .mockResolvedValue({ ...original, commitGenerationModel: 'haiku' });
    const bundled = process.env.CANOPY_BUNDLED_RESOURCES_DIR;
    process.env.CANOPY_BUNDLED_RESOURCES_DIR = join(
      process.cwd(),
      'packages/desktop-shared/resources',
    );
    try {
      const state = await matrixRun(
        'daemon-cancel-model',
        ['only'],
        false,
        `        - id: commit
          if: failure()
          uses: builtin/git-commit-push
`,
      );
      const [only] = state.job_groups.check?.variant_job_ids ?? [];
      if (!only) throw new Error('Missing matrix variant');
      const key = brandEnvName('PREF_COMMIT_GENERATION_MODEL');
      expect(state.env[key]).toBe('haiku');
      markDaemonRun(state.id);
      rewrite(state.id, {
        owner_pid: process.ppid,
        owner_start_identity: undefined,
      });
      read.mockResolvedValue({ ...original, commitGenerationModel: 'gpt-5.4' });
      // Stand in for the live host at the transport boundary. Apply the
      // request to the stored run before acknowledging the held cancel.
      send.mockImplementation(async (control, carry, dir) => {
        if (control.operation !== 'worker.pipeline.matrixVariant.cancel')
          throw new Error('Unexpected daemon continuation');
        expect(carry).toEqual({ secretEnv: {}, holdPaused: true });
        const stored = await executionStore.loadExecutionState(state.id, dir);
        if (!stored) throw new Error('Missing paused run');
        expect(stored.owner_pid).toBe(process.ppid);
        const held = executionStore.prepareMatrixVariantCancellation(
          stored,
          control.params,
        );
        expect(held.status).toBe('pending');
        held.status = 'paused';
        await executionStore.saveExecutionState(held, dir);
        return { outcome: 'updated', state: held };
      });
      await cancelVariant(state, only);
      expect(send).toHaveBeenCalledTimes(1);
      const finished = await waitForExecution(executionsDir, state.id, [
        'success',
        'cancelled',
      ]);
      expect(finished.jobs[only]?.status).toBe('cancelled');
      expect(finished.jobs.after?.status).toBe('success');
      expect(finished.env[key]).toBe('gpt-5.4');
      expect(
        await daemonRoute.readDaemonRunMark(executionsDir, state.id),
      ).toBeNull();
    } finally {
      if (bundled === undefined)
        delete process.env.CANOPY_BUNDLED_RESOURCES_DIR;
      else process.env.CANOPY_BUNDLED_RESOURCES_DIR = bundled;
      read.mockRestore();
    }
  });

  it('never refuses a variant cancel for capacity: one that starts nothing takes no admission and is sent held', async () => {
    const state = await matrixRun('daemon-cancel-busy', ['alpha', 'beta']);
    markDaemonRun(state.id);
    const variants = state.job_groups.check?.variant_job_ids ?? [];
    expect(variants).toHaveLength(2);
    send.mockResolvedValue({ outcome: 'updated', state });
    const reserve = await atCapacity();
    let admissions = -1;
    try {
      // Another variant stays paused, so the cancel starts nothing.
      await expect(cancelVariant(state, variants[0] ?? '')).resolves.toEqual(
        state,
      );
      admissions = reserve.mock.calls.length;
    } finally {
      reserve.mockRestore();
    }
    expect(admissions).toBe(0);
    expect(send).toHaveBeenCalledTimes(1);
    const [control, carry] = send.mock.calls[0] ?? [];
    expect(control?.operation).toBe('worker.pipeline.matrixVariant.cancel');
    // Without admission the daemon may not start anything.
    expect(carry?.holdPaused).toBe(true);
  });

  it('records a variant cancel that would resume the run at capacity, held paused, and reports the refusal', async () => {
    const state = await matrixRun('daemon-cancel-last', ['only']);
    markDaemonRun(state.id);
    const [only] = state.job_groups.check?.variant_job_ids ?? [];
    send.mockResolvedValue({ outcome: 'updated', state });
    const reserve = await atCapacity();
    let admissions = -1;
    try {
      await expect(cancelVariant(state, only ?? '')).rejects.toThrow(
        'Too many workflows are running.',
      );
      admissions = reserve.mock.calls.length;
    } finally {
      reserve.mockRestore();
    }
    // Asked once, for the resume the cancel would start.
    expect(admissions).toBe(1);
    // The cancel still reached the daemon, held: recorded, the run paused.
    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0]?.[1].holdPaused).toBe(true);

    // Admitted, the same cancel may resume the run, under the worktree's
    // start reservation, which is released once the daemon answered.
    const { isWorkspaceTargetRuntimeStartReserved } =
      await import('../../lib/workspace-target-exclusion');
    let reserved = false;
    send.mockReset();
    send.mockImplementation(() => {
      reserved = isWorkspaceTargetRuntimeStartReserved(
        GOLDEN_WORKSPACE_ID,
        GOLDEN_WORKTREE_ID,
      );
      return Promise.resolve({ outcome: 'updated', state });
    });
    await cancelVariant(state, only ?? '');
    expect(send.mock.calls[0]?.[1].holdPaused).toBeUndefined();
    expect(reserved).toBe(true);
    expect(
      isWorkspaceTargetRuntimeStartReserved(
        GOLDEN_WORKSPACE_ID,
        GOLDEN_WORKTREE_ID,
      ),
    ).toBe(false);
  });

  it("records a variant cancel whose resume the app's own checks refuse, held and without secrets, as the app's own cancel does", async () => {
    const state = await matrixRun('daemon-cancel-refused', ['only']);
    markDaemonRun(state.id);
    const [only] = state.job_groups.check?.variant_job_ids ?? [];
    // A shared organization pipeline its project has switched off since.
    rewrite(state.id, { pipeline_id: 'shared:server-1:remote-1' });
    jest
      .mocked(assertOrganizationPipelineAllowed)
      .mockRejectedValueOnce(
        new Error('Your organization turned this workflow off.'),
      );
    send.mockResolvedValue({ outcome: 'updated', state });
    await expect(cancelVariant(state, only ?? '')).rejects.toThrow(
      'Your organization turned this workflow off.',
    );
    // The cancel itself still reached the daemon: recorded, the run paused,
    // and nothing redeemed for a resume the app refused.
    expect(send).toHaveBeenCalledTimes(1);
    const [control, carry] = send.mock.calls[0] ?? [];
    expect(control?.operation).toBe('worker.pipeline.matrixVariant.cancel');
    expect(carry?.holdPaused).toBe(true);
    expect(carry?.secretEnv).toEqual({});
    expect(carry?.env).toBeUndefined();
  });

  it('records a variant cancel, held and without secrets, when preparing the environment for its resume fails', async () => {
    const state = await matrixRun('daemon-cancel-env-fails', ['only']);
    markDaemonRun(state.id);
    const [only] = state.job_groups.check?.variant_job_ids ?? [];
    const resumeService =
      await import('../../pipelines/pipeline-resume-service');
    const env = jest
      .spyOn(resumeService, 'currentPipelineControlEnv')
      .mockRejectedValueOnce(new Error('The environment could not be read.'));
    send.mockResolvedValue({ outcome: 'updated', state });
    try {
      await expect(cancelVariant(state, only ?? '')).rejects.toThrow(
        'The environment could not be read.',
      );
      expect(env).toHaveBeenCalledTimes(1);
    } finally {
      env.mockRestore();
    }
    // Preparation failed before anything was sent: the cancel still reached
    // the daemon once, held, with no secrets and no environment.
    expect(send).toHaveBeenCalledTimes(1);
    const [control, carry] = send.mock.calls[0] ?? [];
    expect(control?.operation).toBe('worker.pipeline.matrixVariant.cancel');
    expect(carry?.holdPaused).toBe(true);
    expect(carry?.secretEnv).toEqual({});
    expect(carry?.env).toBeUndefined();
  });

  it('keeps the mark of a worker run whose variant cancel leaves it paused, when the daemon no longer holds it (CAN-9909)', async () => {
    const state = await matrixRun('daemon-cancel-keep-mark', ['one', 'two']);
    markDaemonRun(state.id);
    const [first] = state.job_groups.check?.variant_job_ids ?? [];
    // The daemon restarted since and lost the run.
    send.mockResolvedValue(null);
    await cancelVariant(state, first ?? '');
    // The other variant still blocks: the cancel went out held, unchecked.
    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0]?.[1]?.holdPaused).toBe(true);
    // The app recorded the cancel, but the run stays marked, so its next
    // control is checked before it goes on.
    expect(
      await daemonRoute.readDaemonRunMark(executionsDir, state.id),
    ).not.toBeNull();
  });

  it('keeps a worker run whose check refuses a variant cancel, even when the daemon no longer holds it (CAN-9909)', async () => {
    const state = await matrixRun('daemon-cancel-strict', ['only']);
    markDaemonRun(state.id);
    const [only] = state.job_groups.check?.variant_job_ids ?? [];
    const after = state.pipeline_snapshot.jobs.after;
    if (!after) throw new Error('Missing job');
    // The run goes on with a tsx step, and this desktop has no runtime.
    rewrite(state.id, {
      pipeline_snapshot: {
        ...state.pipeline_snapshot,
        jobs: {
          ...state.pipeline_snapshot.jobs,
          after: {
            ...after,
            steps: [
              ...after.steps,
              { id: 'tsx', run: 'console.log(1)', shell: 'tsx' },
            ],
          },
        },
      },
    });
    const missing = jest
      .spyOn(nodeRuntime, 'getDesktopNodeRuntime')
      .mockRejectedValue(new Error('Bundled Node/TSX runtime is unavailable'));
    // The daemon restarted since and lost the run.
    send.mockResolvedValue(null);
    const before = readFileSync(join(executionsDir, `${state.id}.json`));
    try {
      await expect(cancelVariant(state, only ?? '')).rejects.toThrow(
        DAEMON_WORKER_CONTROL_REFUSED_MESSAGE,
      );
    } finally {
      missing.mockRestore();
    }
    // Only the held cancel went out; the app took nothing over.
    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0]?.[1]?.holdPaused).toBe(true);
    expect(readFileSync(join(executionsDir, `${state.id}.json`))).toEqual(
      before,
    );
    expect(
      await daemonRoute.readDaemonRunMark(executionsDir, state.id),
    ).not.toBeNull();
  });

  it('keeps the mark of a checked variant cancel a gate stops when the daemon no longer holds it, until a Resume takes the run over (CAN-9909)', async () => {
    const state = await matrixRun('daemon-cancel-gated', ['only']);
    markDaemonRun(state.id);
    const [only] = state.job_groups.check?.variant_job_ids ?? [];
    // The check admits the run, then capacity stops its resume, and the
    // daemon restarted since and lost the run.
    send.mockResolvedValue(null);
    const reserve = await atCapacity();
    try {
      // The app's own Resume after the recorded cancel hits capacity too.
      await expect(cancelVariant(state, only ?? '')).rejects.toThrow(
        'Too many workflows are running.',
      );
    } finally {
      reserve.mockRestore();
    }
    // Saved paused, and still marked: its next control is checked.
    const saved = await waitForExecution(executionsDir, state.id, ['paused']);
    expect(saved.jobs[only ?? '']?.status).toBe('cancelled');
    expect(
      await daemonRoute.readDaemonRunMark(executionsDir, state.id),
    ).not.toBeNull();

    // Admitted, the cancel's Resume takes the run over and only then the
    // mark goes.
    const next = await matrixRun('daemon-cancel-takeover', ['only']);
    markDaemonRun(next.id);
    const [variant] = next.job_groups.check?.variant_job_ids ?? [];
    send.mockReset();
    send.mockResolvedValue(null);
    await cancelVariant(next, variant ?? '');
    await waitForExecution(executionsDir, next.id, ['success', 'cancelled']);
    expect(
      await daemonRoute.readDaemonRunMark(executionsDir, next.id),
    ).toBeNull();
  });

  it("holds the worktree's start reservation while a daemon retry or resume is sent, and refuses one at capacity", async () => {
    const state = await run('daemon-retry-reserved', true);
    markDaemonRun(state.id);
    const { isWorkspaceTargetRuntimeStartReserved } =
      await import('../../lib/workspace-target-exclusion');
    const seen: boolean[] = [];
    send.mockImplementation(() => {
      // What archive and Auto Delete check before they remove the worktree.
      seen.push(
        isWorkspaceTargetRuntimeStartReserved(
          GOLDEN_WORKSPACE_ID,
          GOLDEN_WORKTREE_ID,
        ),
      );
      return Promise.resolve({ outcome: 'updated', state });
    });
    const { retryPipelineExecutionFromMain } =
      await import('../../pipelines/pipeline-handlers');
    await expect(
      retryPipelineExecutionFromMain({
        executionId: state.id,
        getWindow: () => null,
      }),
    ).resolves.toMatchObject({ success: true });
    await resume(state);
    expect(seen).toEqual([true, true]);
    expect(
      isWorkspaceTargetRuntimeStartReserved(
        GOLDEN_WORKSPACE_ID,
        GOLDEN_WORKTREE_ID,
      ),
    ).toBe(false);
    // A control that starts work is refused at capacity before it is sent.
    const reserve = await atCapacity();
    try {
      await expect(resume(state)).rejects.toThrow(
        'Too many workflows are running.',
      );
    } finally {
      reserve.mockRestore();
    }
    expect(send).toHaveBeenCalledTimes(2);
  });

  it('adds no Workflow Advisor turn for a control that leaves the run paused, and brings a fresh Codex profile only to a run with model steps', async () => {
    const state = await matrixRun('daemon-advisor', ['alpha', 'beta']);
    const [variant] = state.job_groups.check?.variant_job_ids ?? [];
    const sent: unknown[] = [];
    const daemonClient = {
      signal: new AbortController().signal,
      instruction: jest.fn(
        (_operation: string, _params: unknown, options: unknown) => {
          sent.push(options);
          return Promise.resolve({
            outcome: 'updated',
            execution: { executionId: state.id },
          });
        },
      ),
    };
    const connections = jest
      .spyOn(daemonAccess, 'getElectronDaemonConnections')
      .mockReturnValue({
        get: () => Promise.resolve({ client: daemonClient }),
      } as unknown as ReturnType<
        typeof daemonAccess.getElectronDaemonConnections
      >);
    const files = jest
      .spyOn(daemonAccess, 'getElectronDaemonFilesContext')
      .mockResolvedValue({
        authorityId: 'golden-authority',
        canonicalDataRoot: world.root,
      });
    const { getPipelineAdvisorService } =
      await import('../../pipelines/pipeline-advisor');
    const watch = jest.spyOn(getPipelineAdvisorService(), 'watchExecution');
    // The profile as resolved at the control, after the secret was rotated.
    const profile = jest
      .spyOn(userEnvironmentRuntime, 'resolveCodexRuntimeEnvironmentProfile')
      .mockReturnValue({
        environment: { SECRET_KEY: 'rotated-at-control' },
        logicalWorkspaceEnvironmentId: 'pipeline:secrets',
      });
    const control = (
      requestId: string,
    ): ReturnType<typeof daemonRoute.controlPipelineInDaemon> =>
      daemonRoute.controlPipelineInDaemon(
        {
          operation: 'worker.pipeline.matrixVariant.cancel',
          params: {
            requestId,
            executionId: state.id,
            jobId: 'check',
            variantJobId: variant ?? '',
          },
        },
        { secretEnv: {}, env: {} },
        executionsDir,
      );
    const mark = join(executionsDir, state.id, 'host', 'daemon-run.json');
    try {
      mkdirSync(join(executionsDir, state.id, 'host'), { recursive: true });
      writeFileSync(mark, '{"version":1}\n');
      await expect(control('advisor-plain')).resolves.toMatchObject({
        outcome: 'updated',
      });
      // A run with no model steps is sent no Codex profile.
      expect(sent[0]).toMatchObject({
        execution: { pipelineControl: { secretEnv: {}, env: {} } },
      });
      expect(JSON.stringify(sent[0])).not.toContain('codexEnvironment');
      await waitForSettled(state.id);
      // A run with model steps gets the profile resolved now, with the
      // current secret value, never one kept from its launch.
      // The complete mark the app writes; a partial one is damaged.
      writeFileSync(
        mark,
        '{"version":1,"ownerBound":false,"modelSteps":true,"commitHooks":false}\n',
      );
      await control('advisor-model');
      expect(sent[1]).toMatchObject({
        execution: {
          pipelineControl: {
            codexEnvironment: {
              environment: { SECRET_KEY: 'rotated-at-control' },
              logicalWorkspaceEnvironmentId: 'pipeline:secrets',
            },
          },
        },
      });
      // Resolved for this control, for the run's own project.
      expect(profile).toHaveBeenCalledWith({
        runtime: 'pipeline',
        workspaceId: GOLDEN_WORKSPACE_ID,
      });
      await waitForSettled(state.id);
      // Neither control started the run again: Workflow Advisor runs no
      // extra final turn for a run that is still paused.
      expect(watch).not.toHaveBeenCalled();
    } finally {
      watch.mockRestore();
      profile.mockRestore();
      connections.mockRestore();
      files.mockRestore();
    }
  });

  it('resends a control whose reply was lost once the session reconnected, keyed and unchanged', async () => {
    const state = await matrixRun('daemon-resend', ['alpha', 'beta']);
    markDaemonRun(state.id);
    const [variant] = state.job_groups.check?.variant_job_ids ?? [];
    const sent: { client: string; args: unknown[] }[] = [];
    const dropped = new AbortController();
    const first = {
      signal: dropped.signal,
      instruction: jest.fn((...args: unknown[]) => {
        sent.push({ client: 'first', args });
        // The control reached the daemon; the connection dropped before
        // its reply came back.
        dropped.abort();
        return Promise.reject(new Error('The connection closed.'));
      }),
    };
    const second = {
      signal: new AbortController().signal,
      instruction: jest.fn((...args: unknown[]) => {
        sent.push({ client: 'second', args });
        return Promise.resolve({
          outcome: 'updated',
          execution: { executionId: state.id },
        });
      }),
    };
    // The cached session the connection service keeps while its lease
    // reconnects: its client getter refuses until the lease adopted the
    // replacement connection.
    type Connected = typeof first | typeof second;
    let current: Connected = first;
    let reconnecting = false;
    const registrations = new Map<
      string,
      (lease: unknown, client: unknown) => void
    >();
    const session = {
      signal: new AbortController().signal,
      get client(): Connected {
        if (reconnecting)
          throw markUnreachable(
            new Error('Down while the lease replaces it.'),
            'connection_lost',
          );
        return current;
      },
      lease: {
        get state(): string {
          return reconnecting ? 'reconnecting' : 'active';
        },
        register: (
          key: string,
          issue: (lease: unknown, client: unknown) => void,
        ): (() => void) => {
          registrations.set(key, issue);
          if (!reconnecting) issue({}, current);
          return () => registrations.delete(key);
        },
      },
    };
    dropped.signal.addEventListener('abort', () => {
      reconnecting = true;
      // The lease adopts a replacement connection a little later.
      setTimeout(() => {
        current = second;
        reconnecting = false;
        for (const issue of registrations.values()) issue({}, second);
      }, 50);
    });
    const connections = jest
      .spyOn(daemonAccess, 'getElectronDaemonConnections')
      .mockReturnValue({
        get: () => Promise.resolve(session),
      } as unknown as ReturnType<
        typeof daemonAccess.getElectronDaemonConnections
      >);
    const files = jest
      .spyOn(daemonAccess, 'getElectronDaemonFilesContext')
      .mockResolvedValue({
        authorityId: 'golden-authority',
        canonicalDataRoot: world.root,
      });
    try {
      await expect(
        daemonRoute.controlPipelineInDaemon(
          {
            operation: 'worker.pipeline.matrixVariant.cancel',
            params: {
              requestId: 'resend-after-drop',
              executionId: state.id,
              jobId: 'check',
              variantJobId: variant ?? '',
            },
          },
          { secretEnv: {}, env: {} },
          executionsDir,
        ),
      ).resolves.toMatchObject({ outcome: 'updated' });
      // Sent once on the dropped connection, then once more on the
      // reconnected one: the same request id, params and payload.
      expect(sent.map(({ client }) => client)).toEqual(['first', 'second']);
      expect(sent[1]?.args).toEqual(sent[0]?.args);
      expect(sent[1]?.args[2]).toMatchObject({
        metadata: { idempotencyKey: 'resend-after-drop' },
      });
      // The wait leaves no registration behind on the session's lease.
      expect(registrations.size).toBe(0);
      await waitForSettled(state.id);
    } finally {
      connections.mockRestore();
      files.mockRestore();
    }
  });

  it('refuses a resume while a Split PR holds its worktree, in the daemon and in the app', async () => {
    const state = await run('daemon-split-locked', true);
    markDaemonRun(state.id);
    const before = readFileSync(join(executionsDir, `${state.id}.json`));
    // A real split lock on the run's worktree, keyed by its IDs.
    const fakeKey = (workspaceId: string, worktreeId: string): string =>
      `split-lock-key:${workspaceId}\0${worktreeId}`;
    const restoreKeys = splitLock.setSplitLockKeyResolver({
      key: (workspaceId, worktreeId) =>
        Promise.resolve(fakeKey(workspaceId, worktreeId)),
      keySync: fakeKey,
    });
    await splitLock.acquireSplitLock(GOLDEN_WORKSPACE_ID, GOLDEN_WORKTREE_ID);
    send.mockResolvedValue({ outcome: 'updated', state });
    try {
      // The daemon's resume is refused before it is sent.
      await expect(resume(state)).rejects.toThrow(
        'resuming a workflow execution is unavailable',
      );
      expect(send).not.toHaveBeenCalled();
      // The app's own resume (one with its own folder) is refused the same
      // way, before the run goes on.
      await expect(resume(state, { cwd: world.worktreePath })).rejects.toThrow(
        'resuming a workflow execution is unavailable',
      );
      expect(send).not.toHaveBeenCalled();
      expect(
        existsSync(join(world.root, 'daemon-split-locked-after.env')),
      ).toBe(false);
      expect(readFileSync(join(executionsDir, `${state.id}.json`))).toEqual(
        before,
      );
    } finally {
      splitLock.releaseSplitLock(GOLDEN_WORKSPACE_ID, GOLDEN_WORKTREE_ID);
      restoreKeys();
    }
  });

  /** A real split-lock key resolver for the golden worktree, restored by the returned function. */
  function useSplitLockKeys(): () => void {
    const fakeKey = (workspaceId: string, worktreeId: string): string =>
      `split-lock-key:${workspaceId}\0${worktreeId}`;
    return splitLock.setSplitLockKeyResolver({
      key: (workspaceId, worktreeId) =>
        Promise.resolve(fakeKey(workspaceId, worktreeId)),
      keySync: fakeKey,
    });
  }
  /** A Split PR start's outcome: `locked`, or the refusal's message. */
  function splitOutcome(start: Promise<void>): Promise<string> {
    return start.then(
      () => 'locked',
      (error: unknown) =>
        error instanceof Error ? error.message : String(error),
    );
  }
  /**
   * What a Split PR start meets while a control holds the worktree: a fresh
   * start, refused by the first check, and one prepared before the hold was
   * taken, which only the lock's own second check, taken with the lock, can
   * refuse.
   */
  async function splitStartsDuring(
    prepared: splitLock.PreparedSplitLock,
  ): Promise<string[]> {
    return [
      await splitOutcome(
        splitLock.acquireSplitLock(GOLDEN_WORKSPACE_ID, GOLDEN_WORKTREE_ID),
      ),
      await splitOutcome(prepared.acquire()),
    ];
  }
  const HELD: unknown = expect.stringContaining('is resuming or retrying');

  it('keeps a Split PR from locking the worktree while a daemon retry or resume is sent', async () => {
    const state = await run('daemon-split-hold', true);
    markDaemonRun(state.id);
    const restoreKeys = useSplitLockKeys();
    const outcomes: string[] = [];
    let prepared: splitLock.PreparedSplitLock | undefined;
    send.mockImplementation(async () => {
      if (!prepared) throw new Error('No prepared split');
      outcomes.push(...(await splitStartsDuring(prepared)));
      return { outcome: 'updated', state };
    });
    try {
      const { retryPipelineExecutionFromMain } =
        await import('../../pipelines/pipeline-handlers');
      prepared = await splitLock.prepareSplitLock(
        GOLDEN_WORKSPACE_ID,
        GOLDEN_WORKTREE_ID,
      );
      await expect(
        retryPipelineExecutionFromMain({
          executionId: state.id,
          getWindow: () => null,
        }),
      ).resolves.toMatchObject({ success: true });
      prepared = await splitLock.prepareSplitLock(
        GOLDEN_WORKSPACE_ID,
        GOLDEN_WORKTREE_ID,
      );
      await resume(state);
      expect(outcomes).toEqual([HELD, HELD, HELD, HELD]);
      // Released once the daemon answered: a split start takes the lock.
      await expect(
        splitOutcome(
          splitLock.acquireSplitLock(GOLDEN_WORKSPACE_ID, GOLDEN_WORKTREE_ID),
        ),
      ).resolves.toBe('locked');
    } finally {
      splitLock.releaseSplitLock(GOLDEN_WORKSPACE_ID, GOLDEN_WORKTREE_ID);
      restoreKeys();
    }
  });

  it("keeps a Split PR from locking the worktree while the app's own retry or matrix job retry starts, a run stored without a scope included", async () => {
    const state = await matrixRun('app-split-hold', ['alpha'], true);
    // An older run stored without a scope is a worktree run all the same.
    rewrite(state.id, { scope: undefined });
    const restoreKeys = useSplitLockKeys();
    const outcomes: string[] = [];
    let prepared: splitLock.PreparedSplitLock | undefined;
    const during = async (): Promise<never> => {
      if (!prepared) throw new Error('No prepared split');
      outcomes.push(...(await splitStartsDuring(prepared)));
      // Nothing runs: the hold is what is under test.
      throw new Error('Stopped before the run went on.');
    };
    const retry = jest
      .spyOn(host.pipelineExecutorControls, 'retry')
      .mockImplementation(during);
    const retryMatrixJob = jest
      .spyOn(host.pipelineExecutorControls, 'retryMatrixJob')
      .mockImplementation(during);
    try {
      const { retryPipelineExecutionFromMain, retryMatrixJobFromMain } =
        await import('../../pipelines/pipeline-handlers');
      prepared = await splitLock.prepareSplitLock(
        GOLDEN_WORKSPACE_ID,
        GOLDEN_WORKTREE_ID,
      );
      await expect(
        retryPipelineExecutionFromMain({
          executionId: state.id,
          getWindow: () => null,
        }),
      ).resolves.toMatchObject({ success: false });
      prepared = await splitLock.prepareSplitLock(
        GOLDEN_WORKSPACE_ID,
        GOLDEN_WORKTREE_ID,
      );
      await expect(
        retryMatrixJobFromMain({
          request: { executionId: state.id, jobId: 'check', mode: 'failed' },
          getWindow: () => null,
        }),
      ).rejects.toThrow('Stopped before the run went on.');
      expect(retry).toHaveBeenCalledTimes(1);
      expect(retryMatrixJob).toHaveBeenCalledTimes(1);
      expect(send).not.toHaveBeenCalled();
      expect(outcomes).toEqual([HELD, HELD, HELD, HELD]);
      // Released on the way out, refused or not.
      await expect(
        splitOutcome(
          splitLock.acquireSplitLock(GOLDEN_WORKSPACE_ID, GOLDEN_WORKTREE_ID),
        ),
      ).resolves.toBe('locked');
    } finally {
      retry.mockRestore();
      retryMatrixJob.mockRestore();
      splitLock.releaseSplitLock(GOLDEN_WORKSPACE_ID, GOLDEN_WORKTREE_ID);
      restoreKeys();
    }
  });

  it('refuses a control of a run the daemon has while the daemon is latched, never taking it over (CAN-9910 P1-G8)', async () => {
    const state = await run('daemon-latched-control', true);
    markDaemonRun(state.id);
    const before = readFileSync(join(executionsDir, `${state.id}.json`));
    selected = false;
    await expect(resume(state)).rejects.toMatchObject({
      payload: {
        code: daemonRoute.PIPELINE_DAEMON_UNAVAILABLE_CODE,
        details: { reason: 'latched', effects: 'none' },
      },
    });
    const { registerExecutionHandlers } =
      await import('../../pipelines/pipeline-handlers');
    registerExecutionHandlers(() => null);
    await expect(
      invokeIpc(PIPELINE_CHANNELS.RERUN_EXECUTION, state.id),
    ).resolves.toMatchObject({
      success: false,
      error: 'The background service is unavailable. Try again.',
    });
    expect(send).not.toHaveBeenCalled();
    // Nothing ran in the app, and the run stays the daemon's.
    expect(
      existsSync(join(world.root, 'daemon-latched-control-after.env')),
    ).toBe(false);
    expect(readFileSync(join(executionsDir, `${state.id}.json`))).toEqual(
      before,
    );
    expect(
      await daemonRoute.readDaemonRunMark(executionsDir, state.id),
    ).not.toBeNull();
  });

  it('refuses a matrix retry while latched and sends it to the daemon after recovery', async () => {
    const state = await matrixRun('daemon-latched-matrix', ['alpha'], true);
    markDaemonRun(state.id);
    const { registerExecutionHandlers } =
      await import('../../pipelines/pipeline-handlers');
    registerExecutionHandlers(() => null);
    const request = { executionId: state.id, jobId: 'check', mode: 'failed' };
    const retry = (): Promise<unknown> =>
      invokeIpc(PIPELINE_CHANNELS.RETRY_MATRIX_JOB, request);
    selected = false;
    await expect(retry()).rejects.toMatchObject({
      payload: {
        code: daemonRoute.PIPELINE_DAEMON_UNAVAILABLE_CODE,
        details: { reason: 'latched', effects: 'none' },
      },
    });
    expect(send).not.toHaveBeenCalled();
    selected = true;
    send.mockResolvedValue({ outcome: 'started', state });
    await expect(retry()).resolves.toEqual(state);
    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0]?.[0]).toMatchObject({
      operation: 'worker.pipeline.matrixJob.retry',
      params: request,
    });
  });

  async function rerun(
    state: ExecutionState,
    extra: Partial<
      Parameters<typeof PipelineHandlers.rerunPipelineExecutionFromMain>[0]
    > = {},
  ): ReturnType<typeof PipelineHandlers.rerunPipelineExecutionFromMain> {
    const { rerunPipelineExecutionFromMain } =
      await import('../../pipelines/pipeline-handlers');
    return rerunPipelineExecutionFromMain({
      executionId: state.id,
      rerunExecutionId: `${state.id}-over`,
      getWindow: () => null,
      ...extra,
    });
  }

  async function settleRerun(executionId: string): Promise<void> {
    const { getActiveExecutionHandle, hasActiveExecution } =
      await import('../../pipelines/pipeline-execution-registry');
    await getActiveExecutionHandle(executionId)?.waitForCompletion();
    expect(hasActiveExecution(executionId)).toBe(false);
  }

  it('starts a run the daemon has over in the daemon, as a run of its own (CAN-9910 P1-G8)', async () => {
    const state = await run('daemon-rerun');
    markDaemonRun(state.id);
    rmSync(join(world.root, 'daemon-rerun.env'), { force: true });
    send.mockResolvedValue({
      outcome: 'started',
      state: { ...state, id: `${state.id}-over` },
    });
    const result = await rerun(state, { initiationSource: 'automation' });
    expect(result).toMatchObject({
      success: true,
      data: { id: `${state.id}-over` },
    });
    expect(send).toHaveBeenCalledTimes(1);
    const [control, carry] = send.mock.calls[0] ?? [];
    expect(control).toMatchObject({
      operation: 'worker.pipeline.execution.retry',
      params: {
        executionId: state.id,
        mode: 'from_start',
        newExecutionId: `${state.id}-over`,
        initiationSource: 'automation',
      },
    });
    expect(carry?.env).toEqual(expect.any(Object));
    expect(carry?.holdPaused).toBeUndefined();
    // The app ran nothing, and the run it started over stays the daemon's.
    expect(existsSync(join(world.root, 'daemon-rerun.env'))).toBe(false);
    expect(existsSync(join(executionsDir, `${state.id}-over.json`))).toBe(
      false,
    );
    expect(
      await daemonRoute.readDaemonRunMark(executionsDir, state.id),
    ).not.toBeNull();
  });

  it("starts over in the app only where a start can't go to the daemon, and never takes its source over (CAN-9910 P1-G8)", async () => {
    const state = await run('daemon-rerun-app');
    markDaemonRun(state.id);
    // The daemon no longer holds the run.
    send.mockResolvedValue(null);
    const fallback = await rerun(state);
    if (!fallback.success) throw new Error(fallback.error);
    expect(send).toHaveBeenCalledTimes(1);
    await waitForExecution(executionsDir, `${state.id}-over`, ['success']);
    // The stored record reads success before the handle settles, and only
    // the settle frees the source for another start over.
    await settleRerun(`${state.id}-over`);
    expect(
      await daemonRoute.readDaemonRunMark(executionsDir, state.id),
    ).not.toBeNull();
    // A Remote Control start over keeps its event forwarding in the app.
    send.mockClear();
    const remote = await rerun(state, {
      rerunExecutionId: `${state.id}-remote`,
      initiationSource: 'portal',
    });
    if (!remote.success) throw new Error(remote.error);
    expect(send).not.toHaveBeenCalled();
    await waitForExecution(executionsDir, `${state.id}-remote`, ['success']);
    await settleRerun(`${state.id}-remote`);
  });

  it('is refused while another live process still executes it, after an app restart too', async () => {
    const state = await run('daemon-live', true);
    markDaemonRun(state.id);
    const original = readFileSync(join(executionsDir, `${state.id}.json`));
    // The stored run as the daemon's host leaves it while it runs.
    const before = rewrite(state.id, {
      status: 'running',
      owner_pid: process.ppid,
    });
    try {
      await expect(resume(state)).rejects.toThrow(
        DAEMON_PIPELINE_CONTROL_REFUSED_MESSAGE,
      );
      // Without the daemon route the app still takes no control of it.
      selected = false;
      await expect(resume(state)).rejects.toThrow(
        DAEMON_PIPELINE_CONTROL_REFUSED_MESSAGE,
      );
      expect(send).not.toHaveBeenCalled();
      expect(readFileSync(join(executionsDir, `${state.id}.json`))).toEqual(
        before,
      );
    } finally {
      writeFileSync(join(executionsDir, `${state.id}.json`), original);
    }
  });
});

describe('every local start goes to the daemon (CAN-9910 P1)', () => {
  const inDaemon = jest.fn<
    ReturnType<typeof daemonRoute.startPipelineInDaemon>,
    Parameters<typeof daemonRoute.startPipelineInDaemon>
  >();
  let latched: jest.SpyInstance<boolean, []>;
  beforeEach(async () => {
    // Earlier cases leave main's health latched; each case sets its own.
    const { getElectronDaemonHealth } =
      await import('../../canopy-runtime/electron-daemon-health');
    latched = jest
      .spyOn(getElectronDaemonHealth(), 'isLatched')
      .mockReturnValue(false);
    inDaemon.mockReset();
    // The daemon answers as one that cannot be reached once a session is asked for.
    inDaemon.mockRejectedValue(
      daemonRoute.daemonPipelineUnavailable('unreachable'),
    );
    jest
      .spyOn(daemonRouteContext, 'resolvePipelineDaemonRoute')
      .mockResolvedValue({
        ...daemonRoute,
        buildDaemonPipelineLaunch: () =>
          Promise.resolve({
            ok: true,
            launch: {
              pipelineLaunch: {} as never,
              processEnvironment: {},
            },
          }),
        startPipelineInDaemon: inDaemon,
      });
  });
  afterEach(async () => {
    latched.mockRestore();
    await keepPipelineStartsInProcess();
  });
  async function startAs(
    name: string,
    extra: Partial<
      Parameters<
        typeof PipelineHandlers.startPipelineExecutionFromMain
      >[0]['options']
    >,
    source = yaml(false),
  ): ReturnType<typeof PipelineHandlers.startPipelineExecutionFromMain> {
    const pipelineId = await world.saveUserPipeline(source, name);
    const { startPipelineExecutionFromMain } =
      await import('../../pipelines/pipeline-handlers');
    return startPipelineExecutionFromMain({
      pipeline: parsePipelineText(source),
      options: {
        pipelineId,
        cwd: world.worktreePath,
        scope: 'worktree',
        projectId: GOLDEN_WORKSPACE_ID,
        worktreeId: GOLDEN_WORKTREE_ID,
        target: {
          scope: 'worktree',
          workspace_id: GOLDEN_WORKSPACE_ID,
          worktree_id: GOLDEN_WORKTREE_ID,
          path: world.worktreePath,
          created: false,
        },
        env: { OBSERVED: join(world.root, `${name}.env`) },
        ...extra,
      },
      getWindow: () => null,
    });
  }

  it('sends an authorized child through the real launch builder and fails closed on daemon loss', async () => {
    const { childPipelineAuthorization } =
      await import('@canopy/execution-engine/node/pipelines/executor/child-pipeline-resolver');
    const action = join(world.root, 'resources', 'actions', 'run-pipeline');
    mkdirSync(action, { recursive: true });
    writeFileSync(
      join(action, 'action.yml'),
      readFileSync(
        join(
          __dirname,
          '../../../../../../packages/desktop-shared/resources/actions/run-pipeline/action.yml',
        ),
      ),
    );
    const child = yaml(false);
    const authorization = childPipelineAuthorization(
      { cwd: world.worktreePath, pipelineYaml: child },
      { pipeline: parsePipelineText(child), pipelineId: 'inline-pipeline' },
    );
    const source = JSON.stringify({
      name: 'With child',
      on: 'dispatch',
      jobs: {
        run: {
          steps: [
            {
              id: 'invoke',
              uses: 'builtin/run-pipeline',
              with: { pipeline_yaml: child },
            },
          ],
        },
      },
    });
    jest
      .mocked(daemonRouteContext.resolvePipelineDaemonRoute)
      .mockResolvedValue({
        ...daemonRoute,
        startPipelineInDaemon: inDaemon,
      });
    const extra = {
      initiationSource: 'automation' as const,
      childPipelineAuthorizations: [authorization],
    };
    const result = await startAs('g3-child', extra, source);
    expect(inDaemon).toHaveBeenCalledTimes(1);
    expect(
      inDaemon.mock.calls[0]?.[0].launch.pipelineLaunch
        .childPipelineAuthorizations,
    ).toEqual([authorization]);
    expect(result.success).toBe(false);
    if (!result.success)
      expect(result.error).toContain('The background service is unavailable.');
    expect(existsSync(join(world.root, 'g3-child.env'))).toBe(false);
    latched.mockReturnValue(true);
    const before = starts.length;
    const latchedResult = await startAs('g3-latched', extra, source);
    expect(latchedResult.success).toBe(false);
    if (!latchedResult.success)
      expect(latchedResult.error).toContain(
        'The background service is unavailable.',
      );
    expect(starts).toHaveLength(before);
    expect(inDaemon).toHaveBeenCalledTimes(1);
  });

  it("admits a composite's input-named model as the daemon host does, never keeping it in process (CAN-6316 G4, P1-G8)", async () => {
    const bundled = process.env.CANOPY_BUNDLED_RESOURCES_DIR;
    process.env.CANOPY_BUNDLED_RESOURCES_DIR = join(
      process.cwd(),
      'packages/desktop-shared/resources',
    );
    const owner = jest
      .spyOn(daemonOwner, 'isDaemonPipelineOwnerPossible')
      .mockReturnValue(true);
    // The composite's node step takes the staged runtime a build stages.
    const staged = jest
      .spyOn(nodeRuntime, 'getDesktopNodeRuntime')
      .mockResolvedValue({
        nodeProcess: { command: process.execPath },
        tsxCli: join(world.root, 'tsx-cli.mjs'),
      });
    // The app's catalog names the model, as it does once models load.
    initClaudeModels([{ id: 'sonnet', label: 'Sonnet' }]);
    try {
      const { createElectronExecutionRuntime } =
        await import('../../pipelines/execution-runtime');
      const built = await daemonRoute.buildDaemonPipelineLaunch(
        parsePipelineText(
          JSON.stringify({
            name: 'Composite model',
            on: 'dispatch',
            jobs: {
              run: {
                steps: [
                  {
                    id: 'assess',
                    uses: 'builtin/complexity-assessor',
                    with: { model: 'sonnet' },
                  },
                ],
              },
            },
          }),
        ),
        {
          pipelineId: 'composite-model',
          runtime: createElectronExecutionRuntime(),
          cwd: world.worktreePath,
          scope: 'worktree',
          projectId: GOLDEN_WORKSPACE_ID,
          worktreeId: GOLDEN_WORKTREE_ID,
        },
      );
      expect(built.ok ? null : built.reason).toBeNull();
      expect(built).toMatchObject({
        ok: true,
        launch: { pipelineLaunch: { ownerBound: true } },
      });
      if (built.ok)
        expect(built.launch.nativeModelSelections).toEqual([
          expect.objectContaining({
            harness: 'claude',
            model: 'sonnet',
            action: 'agent-prompt',
          }),
        ]);
    } finally {
      initClaudeModels([]);
      staged.mockRestore();
      owner.mockRestore();
      if (bundled === undefined)
        delete process.env.CANOPY_BUNDLED_RESOURCES_DIR;
      else process.env.CANOPY_BUNDLED_RESOURCES_DIR = bundled;
    }
  });

  it.each([
    ['an agent tool', 'p1-agent', {}],
    ['an automation', 'p1-automation', { initiationSource: 'automation' }],
    ['a hook', 'p1-hook', { initiationSource: 'hook' }],
    ['App Advisor', 'p1-advisor', { initiationSource: 'app_advisor' }],
  ] as const)(
    "sends %s's start to the daemon and refuses it, unrun, when the daemon cannot be reached",
    async (_caller, name, extra) => {
      const result = await startAs(name, extra);
      expect(result.success).toBe(false);
      if (!result.success)
        expect(result.error).toContain(
          'The background service is unavailable.',
        );
      expect(inDaemon).toHaveBeenCalledTimes(1);
      expect(inDaemon.mock.calls[0]?.[0].params.initiationSource).toBe(
        'initiationSource' in extra ? extra.initiationSource : 'unknown',
      );
      // Nothing ran in process instead (Ruling 17:00 option b).
      expect(existsSync(join(world.root, `${name}.env`))).toBe(false);
    },
  );

  it("sends a window's pipelines:execute to worker.pipeline.execution.start in the daemon, and keeps the Remote Control bridge's in process", async () => {
    const { registerExecutionHandlers } =
      await import('../../pipelines/pipeline-handlers');
    registerExecutionHandlers(() => null);
    const source = yaml(false);
    const request = async (name: string): Promise<unknown[]> => [
      parsePipelineText(source),
      {
        pipelineId: await world.saveUserPipeline(source, name),
        cwd: world.worktreePath,
        scope: 'worktree',
        target: {
          scope: 'worktree',
          workspace_id: GOLDEN_WORKSPACE_ID,
          worktree_id: GOLDEN_WORKTREE_ID,
          path: world.worktreePath,
          created: false,
        },
        env: { OBSERVED: join(world.root, `${name}.env`) },
      },
    ];
    const before = starts.length;
    const local = await invokeIpc(
      PIPELINE_CHANNELS.EXECUTE,
      ...(await request('p1-ipc-window')),
    );
    expect(local).toMatchObject({ success: false });
    expect(inDaemon).toHaveBeenCalledTimes(1);
    expect(starts).toHaveLength(before + 1);
    expect(existsSync(join(world.root, 'p1-ipc-window.env'))).toBe(false);
    const bridged = await invokeIpcFromSender(
      REMOTE_CONTROL_SENDER,
      PIPELINE_CHANNELS.EXECUTE,
      ...(await request('p1-ipc-bridge')),
    );
    expect(bridged).toMatchObject({ success: true });
    const { data } = bridged as { data: ExecutionState };
    await waitForExecution(executionsDir, data.id, ['success']);
    expect(inDaemon).toHaveBeenCalledTimes(1);
    expect(starts).toHaveLength(before + 2);
    // Its step ran here, in the app's executor.
    expect(existsSync(join(world.root, 'p1-ipc-bridge.env'))).toBe(true);
  });

  describe('host launch admission (CAN-9910 P1-G6)', () => {
    beforeEach(() => {
      // Exercise the real builder and grant lifecycle up to the daemon send.
      jest
        .mocked(daemonRouteContext.resolvePipelineDaemonRoute)
        .mockResolvedValue({
          ...daemonRoute,
          startPipelineInDaemon: inDaemon,
        });
    });

    async function dispatch(
      name: string,
      value: unknown,
      over = 0,
    ): Promise<unknown> {
      const { createElectronExecutionRuntime } =
        await import('../../pipelines/execution-runtime');
      const { startPipelineThroughLocalWorker } =
        await import('../../pipelines/pipeline-worker-dispatch');
      const env: Record<string, string> = {
        OBSERVED: join(world.root, name + '.env'),
      };
      const inputs: Record<string, string> = {
        text: 'a'.repeat(65_536 + over),
      };
      // Runtime caller data can include scalars despite the static string type.
      Object.assign(env, { VALUE: value, ZERO: 0, OMIT: undefined });
      Object.assign(inputs, { enabled: false });
      const pipeline = parsePipelineText(yaml(false));
      pipeline.on = {
        dispatch: {
          inputs: { text: { type: 'string' }, enabled: { type: 'boolean' } },
        },
      };
      return startPipelineThroughLocalWorker(pipeline, {
        pipelineId: name,
        executionId: name,
        executionContext: 'personal',
        cwd: world.worktreePath,
        scope: 'worktree',
        projectId: GOLDEN_WORKSPACE_ID,
        worktreeId: GOLDEN_WORKTREE_ID,
        env,
        inputs,
        secretBindings: [],
        runtime: createElectronExecutionRuntime(),
      });
    }

    it.each([0, 1])(
      'sends scalar values and inputs at the old width plus %i, without a local retry',
      async (over) => {
        const name = 'g6-width-' + over;
        await expect(dispatch(name, false, over)).rejects.toMatchObject({
          payload: { code: daemonRoute.PIPELINE_DAEMON_UNAVAILABLE_CODE },
        });
        expect(inDaemon).toHaveBeenCalledTimes(1);
        const launch = inDaemon.mock.calls[0][0].launch.pipelineLaunch;
        expect(launch.env).toMatchObject({ VALUE: 'false', ZERO: '0' });
        expect(launch.env).not.toHaveProperty('OMIT');
        expect(launch.inputs).toEqual({
          text: 'a'.repeat(65_536 + over),
          enabled: 'false',
        });
        expect(existsSync(join(world.root, name + '.env'))).toBe(false);
      },
    );

    it.each([
      ['object', { nested: canaries[0] }],
      ['infinite', Infinity],
      ['nul', 'bad\0value'],
      ['excessive', 'a'.repeat(1024 * 1024 + 1)],
    ] as const)(
      'refuses %s environment data before staging a run',
      async (label, value) => {
        const name = 'g6-' + label;
        const before = starts.length;
        await expect(dispatch(name, value)).rejects.toMatchObject({
          payload: {
            kind: 'invalid_argument',
            code: 'worker.pipeline.launchRefused',
            retry: { kind: 'never' },
          },
        });
        expect(starts).toHaveLength(before);
        expect(inDaemon).not.toHaveBeenCalled();
        expect(existsSync(join(world.root, name + '.env'))).toBe(false);
      },
    );
  });

  it.each([
    'environment',
    'host_actions',
    'owner_unavailable',
    'owner_lost_before_admission',
    // CAN-10760: refused on the first send, or only once it was sent again.
    'service_login',
    'service_login_on_resend',
  ] as const)(
    'refuses %s without executing the staged launch in main (CAN-9910 G9)',
    async (gate) => {
      const executor =
        await import('@canopy/execution-engine/node/pipelines/executor/pipeline-executor');
      const owner = await import('../../pipelines/daemon-pipeline-owner');
      const { CanopyClientError } = await import('@canopy/core-client');
      const {
        pipelineOwnerUnavailableError,
        pipelineServiceLoginRefusedError,
      } = await import('@canopy/core-runtime/node/pipeline');
      const { markUnreachable } =
        await import('../../canopy-runtime/electron-daemon-connection');
      const { hasDaemonCommitHooksPending } =
        await import('../../pipelines/daemon-pipeline-commit-hooks');
      const lost = gate === 'owner_lost_before_admission';
      const resent = gate === 'service_login_on_resend';
      const login = resent || gate === 'service_login';
      const local = jest
        .spyOn(executor, 'executePipeline')
        .mockRejectedValue(new Error('Unexpected in-process launch'));
      const settle = jest
        .spyOn(owner, 'ensureDaemonPipelineOwnerSettlement')
        .mockResolvedValue(undefined);
      if (gate === 'owner_unavailable')
        settle.mockRejectedValue(new Error('Subscription closed'));
      const send = jest
        .fn()
        .mockRejectedValue(
          new CanopyClientError(
            (login
              ? pipelineServiceLoginRefusedError()
              : pipelineOwnerUnavailableError()
            ).payload,
          ),
        );
      if (resent)
        send.mockRejectedValueOnce(
          markUnreachable(
            new Error('The connection dropped.'),
            'connection_lost',
          ),
        );
      const { signal } = new AbortController();
      const client = { instruction: send, signal };
      const session = {
        signal,
        client,
        lease: {
          register: (
            _name: string,
            live: (lease: unknown, connected: typeof client) => void,
          ): (() => void) => {
            live(null, client);
            return () => undefined;
          },
        },
      };
      const files = jest
        .spyOn(daemonAccess, 'getElectronDaemonFilesContext')
        .mockResolvedValue({
          authorityId: 'golden-authority',
          canonicalDataRoot: world.root,
        });
      const connections = jest
        .spyOn(daemonAccess, 'getElectronDaemonConnections')
        .mockReturnValue({
          get: () => Promise.resolve(session),
        } as unknown as ReturnType<
          typeof daemonAccess.getElectronDaemonConnections
        >);
      try {
        // Exercise the real dispatch gates after core has redeemed the bindings.
        inDaemon.mockImplementation(({ params, options, secrets }) =>
          daemonRoute.startPipelineInDaemon({
            params,
            // A runtime copy has no registered host actions.
            options:
              gate === 'host_actions'
                ? { ...options, runtime: { ...options.runtime } }
                : options,
            secrets:
              gate === 'environment'
                ? { env: { SECRET_KEY: 'invalid\0value' } }
                : secrets,
            launch: {
              processEnvironment: {},
              pipelineLaunch: {
                cwd: options.cwd,
                bundledActionsDir: options.runtime.bundledActionsDir,
                env: {},
                ownerBound: true,
                precommitHooks: 'owner',
                pipeline: {
                  jobs: {
                    run: { steps: [{ uses: 'builtin/git-commit-push' }] },
                  },
                },
              },
            },
          }),
        );
        const name = `g9-${gate}`;
        const result = await startAs(name, {});
        expect(inDaemon).toHaveBeenCalledTimes(1);
        expect(local.mock.calls.length).toBe(0);
        expect(result.success).toBe(false);
        expect(existsSync(join(world.root, `${name}.env`))).toBe(false);
        expect(send).toHaveBeenCalledTimes(resent ? 2 : lost || login ? 1 : 0);
        const executionId = inDaemon.mock.calls[0][0].params.executionId;
        expect(
          await hasDaemonCommitHooksPending(executionsDir, executionId),
          // The first send may have run, so only startup may clear its mark.
        ).toBe(resent);
        const run = (
          await operations.service.list({
            kinds: ['core.pipeline.run'],
            limit: 500,
          })
        ).items.find((item) => item.scope.executionId === executionId);
        expect(run?.status).toBe('failed');
        await expect(inDaemon.mock.results[0].value).rejects.toMatchObject({
          name: 'CanopyOperationError',
          payload:
            gate === 'environment'
              ? {
                  kind: 'invalid_argument',
                  code: 'worker.pipeline.launchRefused',
                  retry: { kind: 'never' },
                }
              : gate === 'service_login'
                ? pipelineServiceLoginRefusedError().payload
                : resent
                  ? { code: 'worker.pipeline.startFailed' }
                  : {
                      kind: 'unavailable',
                      code: 'worker.pipeline.daemonUnavailable',
                      retry: { kind: 'same_request' },
                      details: {
                        reason: lost ? 'owner_unavailable' : gate,
                        effects: 'none',
                      },
                    },
        });
      } finally {
        connections.mockRestore();
        files.mockRestore();
        settle.mockRestore();
        local.mockRestore();
      }
    },
  );

  it('refuses a start while the daemon is latched before core records it, never running it in process', async () => {
    latched.mockReturnValue(true);
    const runRecords = async (): Promise<number> =>
      (
        await operations.service.list({
          kinds: ['core.pipeline.run'],
          limit: 500,
        })
      ).items.length;
    const recordedBefore = await runRecords();
    const before = starts.length;
    const result = await startAs('p1-latched', {
      initiationSource: 'automation',
    });
    expect(result.success).toBe(false);
    if (!result.success)
      expect(result.error).toContain('The background service is unavailable.');
    expect(inDaemon).not.toHaveBeenCalled();
    expect(starts).toHaveLength(before);
    // Core recorded no run: the refusal came before admission's record.
    expect(await runRecords()).toBe(recordedBefore);
    expect(existsSync(join(world.root, 'p1-latched.env'))).toBe(false);
    expect(
      daemonRoute.daemonPipelineUnavailable('latched').payload,
    ).toMatchObject({
      kind: 'unavailable',
      code: daemonRoute.PIPELINE_DAEMON_UNAVAILABLE_CODE,
      retry: { kind: 'same_request' },
      details: { reason: 'latched', effects: 'none' },
    });
  });

  it('keeps Remote Control starts in process, a named CAN-8398 residual', async () => {
    const portal = await startAs('p1-portal', { initiationSource: 'portal' });
    if (!portal.success) throw new Error(portal.error);
    await waitForExecution(executionsDir, portal.data.id, ['success']);
    const bridged = await daemonRouteContext.withDaemonPipelineRoute(
      { remoteControl: true },
      () => startAs('p1-bridge', {}),
    );
    if (!bridged.success) throw new Error(bridged.error);
    await waitForExecution(executionsDir, bridged.data.id, ['success']);
    expect(inDaemon).not.toHaveBeenCalled();
    expect(existsSync(join(world.root, 'p1-portal.env'))).toBe(true);
    expect(existsSync(join(world.root, 'p1-bridge.env'))).toBe(true);
  });

  it.each([
    ['posix', '/outside/worktree'],
    ['win32', 'D:\\outside\\worktree'],
  ])(
    'refuses an unreachable daemon for an out-of-root %s launch without executing locally (CAN-9910 G7)',
    async (platform, repoPath) => {
      // Use the real launch builder, dispatch and session failure path. Supply
      // both path dialects independently of the OS running the golden.
      inDaemon.mockImplementation(daemonRoute.startPipelineInDaemon);
      const files = jest
        .spyOn(daemonAccess, 'getElectronDaemonFilesContext')
        .mockRejectedValue(
          markUnreachable(new Error('offline'), 'connection_lost'),
        );
      jest
        .mocked(daemonRouteContext.resolvePipelineDaemonRoute)
        .mockResolvedValue({
          ...daemonRoute,
          startPipelineInDaemon: inDaemon,
          buildDaemonPipelineLaunch: (pipeline, options) =>
            daemonRoute.buildDaemonPipelineLaunch(pipeline, {
              ...options,
              repoPath,
            }),
        });
      const name = 'g7-unavailable-' + platform;
      try {
        const result = await startAs(name, {});
        expect(inDaemon).toHaveBeenCalledTimes(1);
        expect(inDaemon.mock.calls[0]?.[0].launch.pipelineLaunch.repoPath).toBe(
          repoPath,
        );
        expect(files).toHaveBeenCalled();
        expect(result.success).toBe(false);
        if (!result.success)
          expect(result.error).toContain(
            'The background service is unavailable.',
          );
        expect(existsSync(join(world.root, name + '.env'))).toBe(false);
      } finally {
        files.mockRestore();
      }
    },
  );

  describe('plan and task trigger payloads (CAN-9910 P1-G2)', () => {
    type TriggerExtra = Partial<
      Parameters<
        typeof PipelineHandlers.startPipelineExecutionFromMain
      >[0]['options']
    >;
    const TRIGGER_SOURCE = `pipeline:
  name: Trigger fixture
  on:
    dispatch: {}
    plan_ready: {}
    task_ready: {}
  jobs:
    run:
      steps:
        - id: mark
          run: echo ran > "$OBSERVED"
`;
    const routed = jest.fn<
      ReturnType<typeof daemonRoute.startPipelineInDaemon>,
      Parameters<typeof daemonRoute.startPipelineInDaemon>
    >((args) => daemonRoute.startPipelineInDaemon(args));
    const ownerRuns: PipelineOwnerRun[] = [];
    let restore: (() => void)[] = [];
    beforeEach(() => {
      routed.mockClear();
      ownerRuns.length = 0;
      // The real launch build and route; only the owner and the connection are stubbed.
      const spies = [
        jest
          .spyOn(daemonRouteContext, 'resolvePipelineDaemonRoute')
          .mockResolvedValue({ ...daemonRoute, startPipelineInDaemon: routed }),
        jest
          .spyOn(daemonOwner, 'isDaemonPipelineOwnerPossible')
          .mockReturnValue(true),
        jest
          .spyOn(pipelineOwner, 'ensureDaemonPipelineOwnerSettlement')
          .mockResolvedValue(undefined),
        jest
          .spyOn(definitionOwner, 'registerDaemonDefinitionOwnerRequests')
          .mockImplementation(() => undefined),
        jest
          .spyOn(modelOwner, 'attachDaemonPipelineOwnerRun')
          .mockImplementation((run) => {
            ownerRuns.push(run);
            return (): Promise<void> => Promise.resolve();
          }),
        jest
          .spyOn(daemonAccess, 'getElectronDaemonConnections')
          .mockReturnValue({
            get: () =>
              Promise.reject(
                markUnreachable(
                  new Error('golden: no daemon'),
                  'connection_lost',
                ),
              ),
          } as unknown as ReturnType<
            typeof daemonAccess.getElectronDaemonConnections
          >),
        jest
          .spyOn(daemonAccess, 'getElectronDaemonFilesContext')
          .mockResolvedValue({
            authorityId: 'golden-authority',
            canonicalDataRoot: world.root,
          }),
      ];
      restore = spies.map((spy) => (): void => spy.mockRestore());
    });
    afterEach(() => {
      for (const undo of restore) undo();
      restore = [];
    });
    async function startTriggered(
      name: string,
      extra: Partial<
        Parameters<
          typeof PipelineHandlers.startPipelineExecutionFromMain
        >[0]['options']
      >,
    ): ReturnType<typeof PipelineHandlers.startPipelineExecutionFromMain> {
      const pipelineId = await world.saveUserPipeline(TRIGGER_SOURCE, name);
      const { startPipelineExecutionFromMain } =
        await import('../../pipelines/pipeline-handlers');
      return startPipelineExecutionFromMain({
        pipeline: parsePipelineText(TRIGGER_SOURCE),
        options: {
          pipelineId,
          cwd: world.worktreePath,
          scope: 'worktree',
          projectId: GOLDEN_WORKSPACE_ID,
          worktreeId: GOLDEN_WORKTREE_ID,
          target: {
            scope: 'worktree',
            workspace_id: GOLDEN_WORKSPACE_ID,
            worktree_id: GOLDEN_WORKTREE_ID,
            path: world.worktreePath,
            created: false,
          },
          env: { OBSERVED: join(world.root, `${name}.env`) },
          ...extra,
        },
        getWindow: () => null,
      });
    }
    function triggerFile(name: string, text: string): string {
      const file = join(world.root, name);
      writeFileSync(file, text);
      return file;
    }

    it.each([
      [
        "the renderer's plan_ready (plan text, tracked plan id)",
        'g2-plan-text',
        (): TriggerExtra => ({
          planId: 'plan-g2-text',
          eventName: 'plan_ready' as const,
          eventData: { plan_ready: { plan_text: '# Plan\n\nShip it.\n' } },
        }),
        {
          name: 'plan_ready',
          planText: '# Plan\n\nShip it.\n',
          planId: 'plan-g2-text',
        },
      ],
      [
        "App Advisor's plan_ready (tracked plan file)",
        'g2-plan-path',
        (): TriggerExtra => ({
          initiationSource: 'app_advisor' as const,
          eventName: 'plan_ready' as const,
          eventData: {
            plan_ready: {
              plan_path: triggerFile('g2-plan.md', '# Advisor plan\n'),
              planId: 'plan-g2-path',
            },
          },
        }),
        {
          name: 'plan_ready',
          planText: '# Advisor plan\n',
          planId: 'plan-g2-path',
        },
      ],
      [
        "the renderer's task_ready (task text)",
        'g2-task-text',
        (): TriggerExtra => ({
          eventName: 'task_ready' as const,
          eventData: { task_ready: { task_text: 'Fix the flaky test.' } },
        }),
        { name: 'task_ready', taskText: 'Fix the flaky test.' },
      ],
      [
        "an agent tool's task_ready (task file)",
        'g2-task-path',
        (): TriggerExtra => ({
          eventName: 'task_ready' as const,
          eventData: {
            task_ready: {
              task_path: triggerFile('g2-task.md', 'Task from a file.\n'),
            },
          },
        }),
        { name: 'task_ready', taskText: 'Task from a file.\n' },
      ],
    ] as const)(
      "sends %s to the daemon with its payload intact, and refuses it, unrun, when the daemon can't be reached",
      async (_caller, name, extra, event) => {
        const result = await startTriggered(name, extra());
        expect(result.success).toBe(false);
        if (!result.success)
          expect(result.error).toContain(
            'The background service is unavailable.',
          );
        expect(routed).toHaveBeenCalledTimes(1);
        const { launch, params } = routed.mock.calls[0][0];
        expect(launch.pipelineLaunch.event).toEqual(event);
        // Its plan writes reach the owner, so the run is owner-bound.
        expect(launch.pipelineLaunch.ownerBound).toBe(true);
        expect(ownerRuns).toHaveLength(1);
        expect(ownerRuns[0]?.executionId).toBe(params.executionId);
        expect(ownerRuns[0]?.scope().planId).toBe(
          'planId' in event ? event.planId : undefined,
        );
        // Nothing ran in process instead.
        expect(existsSync(join(world.root, `${name}.env`))).toBe(false);
      },
    );

    it('keeps the triggers the launch cannot carry on their named residual', async () => {
      const pipeline = parsePipelineText(TRIGGER_SOURCE);
      const base = {
        cwd: world.worktreePath,
        scope: 'worktree' as const,
        projectId: GOLDEN_WORKSPACE_ID,
        worktreeId: GOLDEN_WORKTREE_ID,
        runtime: { bundledActionsDir: world.root },
      };
      const reasonOf = async (
        extra: Record<string, unknown>,
      ): Promise<string | undefined> => {
        const built = await daemonRoute.buildDaemonPipelineLaunch(pipeline, {
          ...base,
          ...extra,
        } as unknown as Parameters<
          typeof daemonRoute.buildDaemonPipelineLaunch
        >[1]);
        return built.ok ? undefined : built.reason;
      };
      const planFile = triggerFile('g2-untracked.md', '# Untracked\n');
      for (const extra of [
        // A plan file with no tracked plan: in process, the run edits that file.
        {
          eventName: 'plan_ready',
          eventData: { plan_ready: { plan_path: planFile } },
        },
        // A task run that names its own plan file.
        {
          eventName: 'task_ready',
          eventData: { task_ready: { task_text: 'x', plan_path: planFile } },
        },
        // Two different plans.
        {
          planId: 'a',
          eventName: 'plan_ready',
          eventData: { plan_ready: { plan_text: 'x', planId: 'b' } },
        },
        // A plan id on a dispatch start, and an empty plan.
        { planId: 'a' },
        { eventName: 'plan_ready', eventData: { plan_ready: {} } },
        { eventName: 'workflow' },
      ])
        expect(await reasonOf(extra)).toBe('trigger');
      // Without a daemon owner, nothing receives the run's plan writes.
      jest
        .spyOn(daemonOwner, 'isDaemonPipelineOwnerPossible')
        .mockReturnValue(false);
      expect(
        await reasonOf({
          eventName: 'task_ready',
          eventData: { task_ready: { task_text: 'x' } },
        }),
      ).toBe('trigger');
    });
  });

  it('selects the daemon on every daemon platform, win32 included, for every local caller', () => {
    for (const platform of ['darwin', 'linux', 'win32'] as const) {
      expect(
        daemonRoute.daemonPipelineRouteExclusion({
          platform,
          context: undefined,
          daemonLatched: false,
        }),
      ).toBeNull();
      expect(
        daemonRoute.daemonPipelineRouteExclusion({
          platform,
          context: { remoteControl: true },
          daemonLatched: false,
        }),
      ).toBe('remote_control');
      expect(
        daemonRoute.daemonPipelineRouteExclusion({
          platform,
          context: undefined,
          daemonLatched: true,
        }),
      ).toBe('latched');
    }
  });
});

describe('global and cowork runs go to the daemon (CAN-9910 P1-G1)', () => {
  const COWORK_ID = 'golden-cowork-g1';
  const inDaemon = jest.fn<
    ReturnType<typeof daemonRoute.startPipelineInDaemon>,
    Parameters<typeof daemonRoute.startPipelineInDaemon>
  >();
  const ineligible = jest.fn<void, [string]>();
  let latched: jest.SpyInstance<boolean, []>;
  let restoreTypes: Map<string, WorkspaceType>;
  let restoreIndex: string;
  beforeEach(async () => {
    const { getElectronDaemonHealth } =
      await import('../../canopy-runtime/electron-daemon-health');
    latched = jest
      .spyOn(getElectronDaemonHealth(), 'isLatched')
      .mockReturnValue(false);
    inDaemon.mockReset();
    ineligible.mockReset();
    inDaemon.mockRejectedValue(
      daemonRoute.daemonPipelineUnavailable('unreachable'),
    );
    // The real launch is built; only the send is the daemon's.
    jest
      .spyOn(daemonRouteContext, 'resolvePipelineDaemonRoute')
      .mockResolvedValue({
        ...daemonRoute,
        noteDaemonPipelineIneligible: ineligible,
        startPipelineInDaemon: inDaemon,
      });
    restoreTypes = new Map(
      listRegisteredWorkspaceIds().map((id) => [
        id,
        getWorkspaceType(id) as WorkspaceType,
      ]),
    );
    // A real cowork workspace beside the golden project.
    const index = join(world.dataDir, 'workspaces', 'index.json');
    restoreIndex = readFileSync(index, 'utf8');
    const parsed = JSON.parse(restoreIndex) as {
      workspaces: Record<string, unknown>[];
    };
    parsed.workspaces.push({
      id: COWORK_ID,
      name: 'Cowork',
      type: 'cowork',
      color: '#38BDF8',
      collapsed: false,
      order: 1,
    });
    writeFileSync(index, JSON.stringify(parsed));
    const coworkDir = join(world.dataDir, 'workspaces', COWORK_ID);
    mkdirSync(coworkDir, { recursive: true });
    writeFileSync(
      join(coworkDir, 'workspace.json'),
      JSON.stringify({ version: 1, type: 'cowork', repos: [] }),
    );
    registerWorkspaceTypes(
      new Map([...restoreTypes, [COWORK_ID, 'cowork' as const]]),
    );
    mkdirSync(getCoworkWorkspaceRootDir(COWORK_ID), { recursive: true });
  });
  afterEach(async () => {
    writeFileSync(
      join(world.dataDir, 'workspaces', 'index.json'),
      restoreIndex,
    );
    registerWorkspaceTypes(restoreTypes);
    latched.mockRestore();
    await keepPipelineStartsInProcess();
  });
  type StartOptions = Parameters<
    typeof PipelineHandlers.startPipelineExecutionFromMain
  >[0]['options'];
  async function startAs(
    name: string,
    location: Partial<StartOptions>,
  ): ReturnType<typeof PipelineHandlers.startPipelineExecutionFromMain> {
    // A workflow runs global only when it says so.
    const source = yaml(false).replace(
      '  on: dispatch\n',
      `  on: dispatch\n  scope: [${location.scope ?? 'directory'}]\n`,
    );
    const pipelineId = await world.saveUserPipeline(source, name);
    const { startPipelineExecutionFromMain } =
      await import('../../pipelines/pipeline-handlers');
    const options: StartOptions = {
      pipelineId,
      initiationSource: 'automation',
      env: { OBSERVED: join(world.root, `${name}.env`) },
      ...location,
    };
    return startPipelineExecutionFromMain({
      pipeline: parsePipelineText(source),
      options,
      getWindow: () => null,
    });
  }

  function coworkLocation(): Partial<StartOptions> {
    const cwd = getCoworkWorkspaceRootDir(COWORK_ID);
    return {
      cwd,
      projectId: COWORK_ID,
      worktreeId: 'home',
      scope: 'directory',
      target: { scope: 'directory', path: cwd },
    };
  }

  it.each([
    [
      'a global run',
      'g1-global',
      (): Partial<StartOptions> => ({
        scope: 'global',
        target: { scope: 'global' },
      }),
      'global',
      (): string => world.dataDir,
    ],
    [
      'a cowork directory run, its workspace and worktree carried',
      'g1-cowork',
      coworkLocation,
      'directory',
      (): string => getCoworkWorkspaceRootDir(COWORK_ID),
    ],
  ] as const)(
    'sends %s to the daemon and refuses it, unrun, when the daemon cannot be reached',
    async (_run, name, location, runScope, cwd) => {
      const result = await startAs(name, location());
      expect(result.success).toBe(false);
      if (!result.success)
        expect(result.error).toContain(
          'The background service is unavailable.',
        );
      expect(ineligible).not.toHaveBeenCalled();
      expect(inDaemon).toHaveBeenCalledTimes(1);
      const [{ params, launch }] = inDaemon.mock.calls[0] ?? [];
      expect(params?.runScope).toBe(runScope);
      // Core's run record keeps the start's own workspace and worktree.
      expect(params?.workspaceId).toBe(
        runScope === 'global' ? null : COWORK_ID,
      );
      expect(params?.worktreeId).toBe(runScope === 'global' ? null : 'home');
      expect(launch?.pipelineLaunch.cwd).toBe(cwd());
      // Nothing ran in process instead.
      expect(existsSync(join(world.root, `${name}.env`))).toBe(false);
    },
  );

  it('refuses a global run while the daemon is latched, never running it in process', async () => {
    latched.mockReturnValue(true);
    const result = await startAs('g1-global-latched', {
      scope: 'global',
      target: { scope: 'global' },
    });
    expect(result.success).toBe(false);
    expect(inDaemon).not.toHaveBeenCalled();
    expect(existsSync(join(world.root, 'g1-global-latched.env'))).toBe(false);
  });

  it('keeps a project-root directory run in process, the parked G1b residual', async () => {
    const result = await startAs('g1-project-root', {
      cwd: world.worktreePath,
      projectId: GOLDEN_WORKSPACE_ID,
      scope: 'directory',
      target: { scope: 'directory', path: world.worktreePath },
    });
    if (!result.success) throw new Error(result.error);
    await waitForExecution(executionsDir, result.data.id, ['success']);
    expect(ineligible).toHaveBeenCalledWith('scope');
    expect(inDaemon).not.toHaveBeenCalled();
    expect(existsSync(join(world.root, 'g1-project-root.env'))).toBe(true);
  });
});

describe('a control of a run the daemon took as a worker (CAN-9909)', () => {
  /** The layout getDesktopNodeRuntime returns for a development build. */
  function desktopRuntimeFor(
    os: 'darwin' | 'win32',
    arch: 'arm64' | 'x64',
  ): Awaited<ReturnType<typeof nodeRuntime.getDesktopNodeRuntime>> {
    const directory = join(
      process.cwd(),
      '.cache',
      'desktop-node',
      `${os}-${arch}`,
    );
    return {
      nodeProcess: {
        command: join(directory, os === 'win32' ? 'node.exe' : 'node'),
      },
      tsxCli: join(directory, 'node_modules', 'tsx', 'dist', 'cli.mjs'),
    };
  }
  const bash = { id: 'case-bash', run: 'echo ok', shell: 'bash' };
  const tsx = { id: 'case-tsx', run: 'console.log(1)', shell: 'tsx' };
  const model = {
    id: 'case-model',
    uses: 'builtin/agent-prompt',
    with: { prompt: 'hi' },
  };
  const send = jest.fn<
    ReturnType<typeof daemonRoute.controlPipelineInDaemon>,
    Parameters<typeof daemonRoute.controlPipelineInDaemon>
  >();
  let bundled: string | undefined;
  beforeEach(() => {
    send.mockReset();
    bundled = process.env.CANOPY_BUNDLED_RESOURCES_DIR;
    process.env.CANOPY_BUNDLED_RESOURCES_DIR = join(
      process.cwd(),
      'packages/desktop-shared/resources',
    );
    jest
      .spyOn(daemonRouteContext, 'resolvePipelineDaemonRoute')
      .mockResolvedValue({
        ...daemonRoute,
        selectDaemonPipeline: () => false,
        selectDaemonPipelineControl: () => true,
        controlPipelineInDaemon: send,
      });
  });
  afterEach(() => {
    jest.mocked(daemonRouteContext.resolvePipelineDaemonRoute).mockRestore();
    if (bundled === undefined) delete process.env.CANOPY_BUNDLED_RESOURCES_DIR;
    else process.env.CANOPY_BUNDLED_RESOURCES_DIR = bundled;
  });

  describe.each([
    ['darwin', 'arm64'],
    ['win32', 'x64'],
  ] as const)('with a %s-%s desktop runtime', (os, arch) => {
    const desktopRuntime = desktopRuntimeFor(os, arch);
    let paused: ExecutionState | undefined;
    let getRuntime: jest.SpiedFunction<
      typeof nodeRuntime.getDesktopNodeRuntime
    >;
    beforeEach(() => {
      getRuntime = jest
        .spyOn(nodeRuntime, 'getDesktopNodeRuntime')
        .mockResolvedValue(desktopRuntime);
    });
    afterEach(() => getRuntime.mockRestore());

    /**
     * Resumes the paused run as a worker-mode daemon run (a mark that binds
     * no owner) whose stored definition goes on with `steps`, through the
     * real classifier; only the daemon and the app's own launch are faked.
     */
    async function control(
      steps: readonly Record<string, unknown>[],
      defaults?: Record<string, unknown>,
      // A worker launch that carried the desktop Node/TSX runtime.
      markText = '{"version":1,"ownerBound":false,"modelSteps":false,"commitHooks":false,"desktopNodeRuntime":true}\n',
      extra: {
        /** A Remote Control resume, which stays in the app. */
        readonly appOnly?: boolean;
        readonly replayAt?: { readonly repoPath?: string };
        /** Fields of the stored run to replace. */
        readonly stored?: Record<string, unknown>;
        /** The daemon restarted since and lost the run. */
        readonly daemonLost?: boolean;
        /** A failed-only retry instead of a resume. */
        readonly failedOnlyRetry?: boolean;
      } = {},
    ): Promise<{
      readonly settled: Promise<unknown>;
      readonly launch: jest.Mock;
      readonly executionId: string;
    }> {
      paused ??= await run(`worker-strict-${os}`, true);
      const state = paused;
      const file = join(executionsDir, `${state.id}.json`);
      const stored: unknown = JSON.parse(readFileSync(file, 'utf8'));
      if (typeof stored !== 'object' || stored === null)
        throw new Error('Unreadable stored run');
      const [before, ask] = state.pipeline_snapshot.jobs.run?.steps ?? [];
      writeFileSync(
        file,
        JSON.stringify({
          ...stored,
          pipeline_snapshot: {
            ...state.pipeline_snapshot,
            jobs: {
              run: {
                ...state.pipeline_snapshot.jobs.run,
                steps: [before, ask, ...steps],
                ...(defaults && { defaults }),
              },
            },
          },
          // Each control starts from the run's own location.
          scope: state.scope,
          project_id: state.project_id,
          worktree_id: state.worktree_id,
          repo_path: state.repo_path,
          cwd: state.cwd,
          execution_checkout_root: state.execution_checkout_root,
          target: state.target,
          child_pipeline_authorizations: state.child_pipeline_authorizations,
          shared_pipeline_source: state.shared_pipeline_source,
          ...extra.stored,
        }),
      );
      mkdirSync(join(executionsDir, state.id, 'host'), { recursive: true });
      writeFileSync(
        join(executionsDir, state.id, 'host', 'daemon-run.json'),
        markText,
      );
      send.mockResolvedValue(
        extra.daemonLost ? null : { outcome: 'updated', state },
      );
      const launch = jest.fn(() =>
        Promise.resolve({ outcome: 'updated' as const, state }),
      );
      const { controlPipelineThroughLocalWorker } =
        await import('../../pipelines/pipeline-worker-dispatch');
      const requestId = `worker-strict-${os}-${Math.random()}`;
      const settled = controlPipelineThroughLocalWorker(
        extra.failedOnlyRetry
          ? {
              operation: 'worker.pipeline.execution.retry',
              params: { requestId, executionId: state.id, mode: 'failed_only' },
            }
          : {
              operation: 'worker.pipeline.execution.resume',
              params: {
                requestId,
                executionId: state.id,
                initiationSource: 'user',
              },
            },
        launch,
        'client',
        [],
        extra.appOnly ?? false,
        extra.replayAt,
      );
      return { settled, launch, executionId: state.id };
    }

    it.each([
      ['bash only', [bash], undefined, 0],
      ['a direct tsx step', [bash, tsx], undefined, 1],
      [
        'an inherited tsx shell',
        [{ id: 'case-inherited', run: 'console.log(1)' }],
        { run: { shell: 'tsx' } },
        1,
      ],
    ])(
      'keeps %s in the daemon',
      async (_label, steps, defaults, runtimeCalls) => {
        const { settled, launch, executionId } = await control(steps, defaults);
        await expect(settled).resolves.toMatchObject({ outcome: 'updated' });
        expect(send).toHaveBeenCalledTimes(1);
        expect(send.mock.calls[0]?.[1]?.holdPaused).toBeUndefined();
        expect(launch).not.toHaveBeenCalled();
        // A tsx step goes through the one retry with the desktop runtime.
        expect(getRuntime).toHaveBeenCalledTimes(runtimeCalls);
        expect(
          await daemonRoute.readDaemonRunMark(executionsDir, executionId),
        ).not.toBeNull();
      },
    );

    it.each([
      // The app runs the Node model action with the desktop runtime, so it
      // is looked up once; a tsx step's retry lookup is that one.
      ['a model step', [model], 1],
      ['a model step then shell', [model, bash], 1],
      ['shell then a model step', [bash, model], 1],
      ['a model step then tsx', [model, tsx], 1],
      ['tsx then a model step', [tsx, model], 1],
    ])('takes %s over in the app', async (_label, steps, runtimeCalls) => {
      const { settled, launch, executionId } = await control(steps);
      await expect(settled).resolves.toMatchObject({ outcome: 'updated' });
      expect(send).not.toHaveBeenCalled();
      expect(launch).toHaveBeenCalledTimes(1);
      expect(getRuntime).toHaveBeenCalledTimes(runtimeCalls);
      // The app's control went through, so the run is the app's now.
      expect(
        await daemonRoute.readDaemonRunMark(executionsDir, executionId),
      ).toBeNull();
    });

    it.each([
      [
        'an unresolved action',
        { id: 'case-x', uses: 'builtin/no-such-action' },
      ],
      ['a dynamic action', { id: 'case-x', uses: '${{ inputs.action }}' }],
    ])(
      'refuses %s, failing closed with its mark kept',
      async (_label, step) => {
        // Never hidden behind a model step, in either order.
        for (const steps of [
          [step],
          [tsx, step],
          [step, model],
          [model, step],
        ]) {
          send.mockClear();
          const { settled, launch, executionId } = await control(steps);
          await expect(settled).rejects.toThrow(
            DAEMON_WORKER_CONTROL_REFUSED_MESSAGE,
          );
          expect(send).not.toHaveBeenCalled();
          expect(launch).not.toHaveBeenCalled();
          expect(
            await daemonRoute.readDaemonRunMark(executionsDir, executionId),
          ).not.toBeNull();
        }
      },
    );

    /** A project composite action whose model step comes first. */
    async function modelComposite(
      name: string,
      later: Record<string, unknown>,
    ): Promise<Record<string, unknown>> {
      const { createElectronExecutionRuntime } =
        await import('../../pipelines/execution-runtime');
      const dir = join(
        createElectronExecutionRuntime().getProjectActionsDir(
          paused?.repo_path ?? world.worktreePath,
        ),
        `${name}-${os}`,
      );
      mkdirSync(dir, { recursive: true });
      writeFileSync(
        join(dir, 'action.yml'),
        JSON.stringify({
          name: 'Model composite',
          description: 'A model step, then another step.',
          runs: {
            using: 'composite',
            steps: [
              {
                id: 'model',
                uses: 'builtin/agent-prompt',
                with: { prompt: 'hi' },
              },
              { id: 'later', ...later },
            ],
          },
        }),
      );
      return { id: 'case-composite', uses: `project/${name}-${os}` };
    }

    it.each([
      ['an unresolved action', { uses: 'builtin/no-such-action' }],
      ['a dynamic action', { uses: '${{ inputs.action }}' }],
    ])(
      'refuses %s behind a model step inside a composite, mark kept',
      async (_label, later) => {
        paused ??= await run(`worker-strict-${os}`, true);
        const step = await modelComposite('strict-composite', later);
        const { settled, launch, executionId } = await control([step]);
        await expect(settled).rejects.toThrow(
          DAEMON_WORKER_CONTROL_REFUSED_MESSAGE,
        );
        expect(send).not.toHaveBeenCalled();
        expect(launch).not.toHaveBeenCalled();
        expect(
          await daemonRoute.readDaemonRunMark(executionsDir, executionId),
        ).not.toBeNull();
      },
    );

    it('checks a tsx step behind a model step inside a composite', async () => {
      paused ??= await run(`worker-strict-${os}`, true);
      const step = await modelComposite('strict-composite-tsx', {
        run: 'console.log(1)',
        shell: 'tsx',
      });
      // With the desktop runtime the composite is a model step: the app.
      const admitted = await control([step]);
      await expect(admitted.settled).resolves.toMatchObject({
        outcome: 'updated',
      });
      expect(admitted.launch).toHaveBeenCalledTimes(1);
      expect(getRuntime).toHaveBeenCalledTimes(1);
      // Without it the control refuses, the mark kept.
      getRuntime.mockRejectedValue(
        new Error('Bundled Node/TSX runtime is unavailable'),
      );
      const refused = await control([step]);
      await expect(refused.settled).rejects.toThrow(
        DAEMON_WORKER_CONTROL_REFUSED_MESSAGE,
      );
      expect(send).not.toHaveBeenCalled();
      expect(refused.launch).not.toHaveBeenCalled();
      expect(
        await daemonRoute.readDaemonRunMark(executionsDir, refused.executionId),
      ).not.toBeNull();
    });

    it('refuses a dynamic action an agent hint marks as a model step', async () => {
      const { settled, launch } = await control([
        {
          id: 'case-hinted',
          uses: '${{ inputs.action }}',
          log_format_hint: 'agent',
        },
      ]);
      await expect(settled).rejects.toThrow(
        DAEMON_WORKER_CONTROL_REFUSED_MESSAGE,
      );
      expect(send).not.toHaveBeenCalled();
      expect(launch).not.toHaveBeenCalled();
    });

    /** A project action whose manifest marks it a model step and runs tsx. */
    async function hintedTsxAction(): Promise<Record<string, unknown>> {
      const { createElectronExecutionRuntime } =
        await import('../../pipelines/execution-runtime');
      const dir = join(
        createElectronExecutionRuntime().getProjectActionsDir(
          paused?.repo_path ?? world.worktreePath,
        ),
        `hinted-tsx-${os}`,
      );
      mkdirSync(dir, { recursive: true });
      writeFileSync(
        join(dir, 'action.yml'),
        JSON.stringify({
          name: 'Hinted tsx',
          description: 'A tsx action marked as a model step.',
          log_format_hint: 'agent',
          runs: { using: 'tsx', main: 'index.ts' },
        }),
      );
      return { id: 'case-hinted-manifest', uses: `project/hinted-tsx-${os}` };
    }

    it('checks the tsx runtime of a step an agent hint marks as a model step', async () => {
      paused ??= await run(`worker-strict-${os}`, true);
      const hintedAction = {
        id: 'case-hinted-ts',
        uses: 'builtin/hello-world-ts',
        log_format_hint: 'agent',
      };
      const cases = [
        [hintedAction],
        [await hintedTsxAction()],
        // Behind a model step inside a composite.
        [await modelComposite('strict-composite-hinted-ts', hintedAction)],
      ];
      for (const steps of cases) {
        // With the desktop runtime it is a model step: the app takes it.
        getRuntime.mockClear();
        getRuntime.mockResolvedValue(desktopRuntime);
        const admitted = await control(steps);
        await expect(admitted.settled).resolves.toMatchObject({
          outcome: 'updated',
        });
        expect(admitted.launch).toHaveBeenCalledTimes(1);
        expect(getRuntime).toHaveBeenCalledTimes(1);
        // Without it the control refuses, the mark kept.
        getRuntime.mockRejectedValue(
          new Error('Bundled Node/TSX runtime is unavailable'),
        );
        const refused = await control(steps);
        await expect(refused.settled).rejects.toThrow(
          DAEMON_WORKER_CONTROL_REFUSED_MESSAGE,
        );
        expect(send).not.toHaveBeenCalled();
        expect(refused.launch).not.toHaveBeenCalled();
        expect(
          await daemonRoute.readDaemonRunMark(
            executionsDir,
            refused.executionId,
          ),
        ).not.toBeNull();
      }
    });

    it('refuses a model step the app would run without the desktop Node runtime, mark kept', async () => {
      getRuntime.mockRejectedValue(
        new Error('Bundled Node/TSX runtime is unavailable'),
      );
      const { settled, launch, executionId } = await control([model]);
      await expect(settled).rejects.toThrow(
        DAEMON_WORKER_CONTROL_REFUSED_MESSAGE,
      );
      expect(send).not.toHaveBeenCalled();
      expect(launch).not.toHaveBeenCalled();
      expect(
        await daemonRoute.readDaemonRunMark(executionsDir, executionId),
      ).not.toBeNull();
    });

    it.each([
      [
        'a host step',
        {
          id: 'case-hinted-host',
          uses: 'builtin/move-to-group',
          with: { group: 'Strict' },
          log_format_hint: 'agent',
        },
      ],
      ['an unknown shell', { id: 'case-fish', run: 'echo ok', shell: 'fish' }],
    ])(
      'refuses %s an agent hint or a shell would hide, mark kept',
      async (_label, step) => {
        const { settled, launch, executionId } = await control([step]);
        await expect(settled).rejects.toThrow(
          DAEMON_WORKER_CONTROL_REFUSED_MESSAGE,
        );
        expect(send).not.toHaveBeenCalled();
        expect(launch).not.toHaveBeenCalled();
        expect(
          await daemonRoute.readDaemonRunMark(executionsDir, executionId),
        ).not.toBeNull();
      },
    );

    /** A project action named `name` in `repo`, running python. */
    async function pythonAction(repo: string, name: string): Promise<void> {
      const { createElectronExecutionRuntime } =
        await import('../../pipelines/execution-runtime');
      const dir = join(
        createElectronExecutionRuntime().getProjectActionsDir(repo),
        name,
      );
      mkdirSync(dir, { recursive: true });
      writeFileSync(
        join(dir, 'action.yml'),
        JSON.stringify({
          name: 'Python',
          description: 'A python action.',
          runs: { using: 'python', main: 'main.py' },
        }),
      );
    }

    it("checks the actions where the app's replay finds them, after the checkout moved", async () => {
      paused ??= await run(`worker-strict-${os}`, true);
      // The retained checkout still holds the action; the current one does not.
      const retained = join(world.root, `retained-${os}`);
      mkdirSync(retained, { recursive: true });
      await pythonAction(retained, `moved-${os}`);
      const { settled, launch, executionId } = await control(
        [{ id: 'case-moved', uses: `project/moved-${os}` }],
        undefined,
        undefined,
        {
          stored: {
            repo_path: retained,
            cwd: retained,
            execution_checkout_root: retained,
            target: { ...paused.target, path: retained },
          },
        },
      );
      await expect(settled).rejects.toThrow(
        DAEMON_WORKER_CONTROL_REFUSED_MESSAGE,
      );
      expect(send).not.toHaveBeenCalled();
      expect(launch).not.toHaveBeenCalled();
      expect(
        await daemonRoute.readDaemonRunMark(executionsDir, executionId),
      ).not.toBeNull();
    });

    it("hands a run whose checkout moved to the app, where it was checked, never to the daemon's retained one", async () => {
      paused ??= await run(`worker-strict-${os}`, true);
      const retained = join(world.root, `retained-both-${os}`);
      mkdirSync(retained, { recursive: true });
      await pythonAction(retained, `both-${os}`);
      await pythonAction(paused.repo_path ?? world.worktreePath, `both-${os}`);
      const { settled, launch, executionId } = await control(
        [{ id: 'case-both', uses: `project/both-${os}` }],
        undefined,
        undefined,
        {
          stored: {
            repo_path: retained,
            cwd: retained,
            execution_checkout_root: retained,
            target: { ...paused.target, path: retained },
          },
        },
      );
      await expect(settled).resolves.toMatchObject({ outcome: 'updated' });
      expect(send).not.toHaveBeenCalled();
      expect(launch).toHaveBeenCalledTimes(1);
      expect(
        await daemonRoute.readDaemonRunMark(executionsDir, executionId),
      ).toBeNull();
    });

    it('keeps a run in the daemon when its launch kept a symlinked spelling of the same checkout', async () => {
      paused ??= await run(`worker-strict-${os}`, true);
      // As macOS /var and /private/var: two spellings of one checkout.
      const current = paused.repo_path ?? world.worktreePath;
      const linked = join(world.root, `linked-${os}`);
      if (!existsSync(linked)) symlinkSync(current, linked, 'junction');
      const { settled, launch, executionId } = await control(
        [bash],
        undefined,
        undefined,
        {
          stored: {
            repo_path: linked,
            cwd: linked,
            execution_checkout_root: linked,
            target: { ...paused.target, path: linked },
          },
        },
      );
      await expect(settled).resolves.toMatchObject({ outcome: 'updated' });
      expect(send).toHaveBeenCalledTimes(1);
      expect(launch).not.toHaveBeenCalled();
      expect(
        await daemonRoute.readDaemonRunMark(executionsDir, executionId),
      ).not.toBeNull();
    });

    /** The typed refusal a strict control settled with, mark kept. */
    async function expectUncheckedRefusal(
      settled: Promise<unknown>,
      launch: jest.Mock,
      executionId: string,
    ): Promise<unknown> {
      const strict =
        await import('../../pipelines/daemon-pipeline-worker-control');
      const error: unknown = await settled.then(
        () => undefined,
        (reason: unknown) => reason,
      );
      expect(error).toBeInstanceOf(strict.DaemonWorkerControlRefusedError);
      expect(error).toMatchObject({ reason: 'unchecked_step' });
      expect(send).not.toHaveBeenCalled();
      expect(launch).not.toHaveBeenCalled();
      expect(
        await daemonRoute.readDaemonRunMark(executionsDir, executionId),
      ).not.toBeNull();
      return Reflect.get(Object(error), 'refusalCause');
    }

    it.each([
      ['a resume', false],
      ['a Remote Control resume', true],
    ])(
      'refuses %s of a directory run whose folder was deleted in place, typed, with the lookup error kept',
      async (_label, appOnly) => {
        paused ??= await run(`worker-strict-${os}`, true);
        const gone = join(world.root, `deleted-in-place-${os}`);
        const { settled, launch, executionId } = await control(
          [bash],
          undefined,
          undefined,
          {
            appOnly,
            stored: {
              scope: 'directory',
              target: { scope: 'directory', path: gone },
              cwd: gone,
              repo_path: gone,
              execution_checkout_root: gone,
            },
          },
        );
        const cause = await expectUncheckedRefusal(
          settled,
          launch,
          executionId,
        );
        expect(cause).toMatchObject({ code: 'ENOENT' });
      },
    );

    it.each([
      ['repository alone is gone', 'repo_path', 'missing'],
      ['checkout root alone is gone', 'execution_checkout_root', 'missing'],
      ['repository is a file', 'repo_path', 'file'],
    ] as const)(
      'refuses a directory run whose %s, typed',
      async (_label, field, kind) => {
        paused ??= await run(`worker-strict-${os}`, true);
        const here = join(world.root, `in-place-${os}`);
        mkdirSync(here, { recursive: true });
        const bad = join(world.root, `in-place-${field}-${kind}-${os}`);
        if (kind === 'file') writeFileSync(bad, 'not a folder');
        const { settled, launch, executionId } = await control(
          [bash],
          undefined,
          undefined,
          {
            stored: {
              scope: 'directory',
              target: { scope: 'directory', path: here },
              cwd: here,
              repo_path: here,
              execution_checkout_root: here,
              [field]: bad,
            },
          },
        );
        const cause = await expectUncheckedRefusal(
          settled,
          launch,
          executionId,
        );
        if (kind === 'file')
          expect(String(Reflect.get(Object(cause), 'message'))).toContain(
            'Not a folder',
          );
        else expect(cause).toMatchObject({ code: 'ENOENT' });
      },
    );

    it('checks a Remote Control resume of a run with its own working folder in the repository its replay uses', async () => {
      paused ??= await run(`worker-strict-${os}`, true);
      // Only the run's working folder holds the action; the replay resolves
      // actions in the worktree's checkout, which does not.
      const folder = join(world.root, `own-cwd-${os}`);
      mkdirSync(folder, { recursive: true });
      await pythonAction(folder, `cwd-only-${os}`);
      const { settled, launch, executionId } = await control(
        [{ id: 'case-cwd', uses: `project/cwd-only-${os}` }],
        undefined,
        undefined,
        {
          appOnly: true,
          stored: { repo_path: undefined, cwd: folder },
        },
      );
      await expect(settled).rejects.toThrow(
        DAEMON_WORKER_CONTROL_REFUSED_MESSAGE,
      );
      expect(launch).not.toHaveBeenCalled();
      expect(
        await daemonRoute.readDaemonRunMark(executionsDir, executionId),
      ).not.toBeNull();
    });

    it('refuses any run with child workflows, with a typed reason, mark kept', async () => {
      const base = (paused ??= await run(`worker-strict-${os}`, true));
      const strict =
        await import('../../pipelines/daemon-pipeline-worker-control');
      const expectChildRefusal = async (
        settled: Promise<unknown>,
        launch: jest.Mock,
        executionId: string,
      ): Promise<void> => {
        const error: unknown = await settled.then(
          () => undefined,
          (reason: unknown) => reason,
        );
        expect(error).toBeInstanceOf(strict.DaemonWorkerControlRefusedError);
        expect(error).toMatchObject({
          reason: 'child_workflows',
          message: strict.DAEMON_WORKER_CONTROL_CHILD_WORKFLOWS_MESSAGE,
        });
        expect(send).not.toHaveBeenCalled();
        expect(launch).not.toHaveBeenCalled();
        expect(
          await daemonRoute.readDaemonRunMark(executionsDir, executionId),
        ).not.toBeNull();
      };
      // Authorizations the run stored, on the daemon route and in the app.
      const authorizations = [
        {
          request: 'child',
          identity: 'user:child',
          contentHash: `sha256:${'0'.repeat(64)}`,
        },
      ];
      for (const appOnly of [false, true]) {
        const stored = await control([bash], undefined, undefined, {
          appOnly,
          stored: { child_pipeline_authorizations: authorizations },
        });
        await expectChildRefusal(
          stored.settled,
          stored.launch,
          stored.executionId,
        );
      }
      // A child step anywhere in the walk: direct, or inside an action
      // behind a model step.
      const job = base.pipeline_snapshot.jobs.run;
      if (!job) throw new Error('Missing job');
      const { createElectronExecutionRuntime } =
        await import('../../pipelines/execution-runtime');
      const child = {
        ...job.steps[0],
        id: 'case-child',
        run: undefined,
        uses: 'builtin/run-pipeline',
        with: { pipeline: 'child' },
      };
      const nested = await modelComposite('strict-composite-child', {
        uses: 'builtin/run-pipeline',
        with: { pipeline: 'child' },
      });
      for (const later of [
        [child],
        [{ ...child, id: 'case-nested', uses: String(nested.uses) }],
      ]) {
        const error: unknown = await strict
          .daemonWorkerControlTarget(
            {
              ...base,
              pipeline_snapshot: {
                ...base.pipeline_snapshot,
                jobs: { run: { ...job, steps: [...job.steps, ...later] } },
              },
            },
            createElectronExecutionRuntime(),
            {
              mode: 'worker',
              mark: {
                ownerBound: false,
                modelSteps: false,
                commitHooks: false,
                desktopNodeRuntime: true,
              },
            },
          )
          .then(
            () => undefined,
            (reason: unknown) => reason,
          );
        expect(error).toMatchObject({ reason: 'child_workflows' });
      }
    });

    it('checks a Remote Control resume that stays in the app before it takes the run over, in its own folder', async () => {
      paused ??= await run(`worker-strict-${os}`, true);
      const refused = await control(
        [{ id: 'case-x', uses: 'builtin/no-such-action' }],
        undefined,
        undefined,
        { appOnly: true },
      );
      await expect(refused.settled).rejects.toThrow(
        DAEMON_WORKER_CONTROL_REFUSED_MESSAGE,
      );
      expect(refused.launch).not.toHaveBeenCalled();
      expect(
        await daemonRoute.readDaemonRunMark(executionsDir, refused.executionId),
      ).not.toBeNull();
      // The resume's own folder lacks an action the run's checkout holds.
      await pythonAction(paused.repo_path ?? world.worktreePath, `own-${os}`);
      const elsewhere = join(world.root, `own-folder-${os}`);
      mkdirSync(elsewhere, { recursive: true });
      const own = await control(
        [{ id: 'case-own', uses: `project/own-${os}` }],
        undefined,
        undefined,
        { appOnly: true, replayAt: { repoPath: elsewhere } },
      );
      await expect(own.settled).rejects.toThrow(
        DAEMON_WORKER_CONTROL_REFUSED_MESSAGE,
      );
      expect(own.launch).not.toHaveBeenCalled();
      // Checked and admitted, the app takes it over.
      const admitted = await control([bash], undefined, undefined, {
        appOnly: true,
      });
      await expect(admitted.settled).resolves.toMatchObject({
        outcome: 'updated',
      });
      expect(send).not.toHaveBeenCalled();
      expect(admitted.launch).toHaveBeenCalledTimes(1);
      expect(
        await daemonRoute.readDaemonRunMark(
          executionsDir,
          admitted.executionId,
        ),
      ).toBeNull();
    });

    const noRuntimeMark =
      '{"version":1,"ownerBound":false,"modelSteps":false,"commitHooks":false}\n';
    const nodeAction = { id: 'case-node', uses: 'builtin/hello-world-js' };

    it.each([
      ['a tsx step', [tsx]],
      ['a Node action', [nodeAction]],
    ])(
      'takes %s over in the app when its launch carried no desktop runtime',
      async (_label, steps) => {
        const { settled, launch, executionId } = await control(
          steps,
          undefined,
          noRuntimeMark,
        );
        await expect(settled).resolves.toMatchObject({ outcome: 'updated' });
        expect(send).not.toHaveBeenCalled();
        expect(launch).toHaveBeenCalledTimes(1);
        expect(getRuntime).toHaveBeenCalledTimes(1);
        expect(
          await daemonRoute.readDaemonRunMark(executionsDir, executionId),
        ).toBeNull();
      },
    );

    it('keeps a Node action in the daemon when its launch carried the desktop runtime', async () => {
      const { settled, launch } = await control([nodeAction]);
      await expect(settled).resolves.toMatchObject({ outcome: 'updated' });
      expect(send).toHaveBeenCalledTimes(1);
      expect(launch).not.toHaveBeenCalled();
      expect(getRuntime).toHaveBeenCalledTimes(1);
    });

    it('refuses a Node action without the desktop runtime even when the daemon lost the run, mark kept', async () => {
      getRuntime.mockRejectedValue(
        new Error('Bundled Node/TSX runtime is unavailable'),
      );
      const { settled, launch, executionId } = await control(
        [nodeAction],
        undefined,
        undefined,
        { daemonLost: true },
      );
      await expect(settled).rejects.toThrow(
        DAEMON_WORKER_CONTROL_REFUSED_MESSAGE,
      );
      expect(launch).not.toHaveBeenCalled();
      expect(
        await daemonRoute.readDaemonRunMark(executionsDir, executionId),
      ).not.toBeNull();
    });

    it.each([
      ['nothing to run', { id: 'case-empty' }],
      ['an empty run', { id: 'case-empty-run', run: '' }],
      [
        'both run and uses',
        { ...bash, id: 'case-both', uses: 'builtin/notify' },
      ],
      [
        'a log hint on a run step',
        { ...tsx, id: 'case-hinted-run', log_format_hint: 'agent' },
      ],
    ])(
      'refuses a step with %s, as the executor would, mark kept',
      async (_label, step) => {
        const { settled, launch, executionId } = await control([step]);
        await expect(settled).rejects.toThrow(
          DAEMON_WORKER_CONTROL_REFUSED_MESSAGE,
        );
        expect(send).not.toHaveBeenCalled();
        expect(launch).not.toHaveBeenCalled();
        expect(
          await daemonRoute.readDaemonRunMark(executionsDir, executionId),
        ).not.toBeNull();
      },
    );

    it('refuses a composite whose later step has an empty run, behind a model step', async () => {
      paused ??= await run(`worker-strict-${os}`, true);
      const step = await modelComposite('strict-composite-empty-run', {
        run: '',
      });
      const { settled, launch, executionId } = await control([step]);
      await expect(settled).rejects.toThrow(
        DAEMON_WORKER_CONTROL_REFUSED_MESSAGE,
      );
      expect(send).not.toHaveBeenCalled();
      expect(launch).not.toHaveBeenCalled();
      expect(
        await daemonRoute.readDaemonRunMark(executionsDir, executionId),
      ).not.toBeNull();
    });

    /** A project composite action named `name` running `steps`. */
    async function projectComposite(
      name: string,
      steps: readonly Record<string, unknown>[],
    ): Promise<Record<string, unknown>> {
      const { createElectronExecutionRuntime } =
        await import('../../pipelines/execution-runtime');
      const dir = join(
        createElectronExecutionRuntime().getProjectActionsDir(
          paused?.repo_path ?? world.worktreePath,
        ),
        `${name}-${os}`,
      );
      mkdirSync(dir, { recursive: true });
      writeFileSync(
        join(dir, 'action.yml'),
        JSON.stringify({
          name: 'Composite',
          description: 'Composite steps.',
          runs: { using: 'composite', steps },
        }),
      );
      return { id: `case-${name}`, uses: `project/${name}-${os}` };
    }

    /** The control's refusal, which must be the typed strict refusal. */
    async function strictRefusal(
      settled: Promise<unknown>,
    ): Promise<{ readonly reason: unknown; readonly refusalCause: unknown }> {
      const strict =
        await import('../../pipelines/daemon-pipeline-worker-control');
      const error: unknown = await settled.then(
        () => undefined,
        (reason: unknown) => reason,
      );
      if (!(error instanceof strict.DaemonWorkerControlRefusedError))
        throw new Error(
          `Expected a typed strict refusal, got ${String(error)}`,
        );
      return error;
    }

    it('refuses a failed-only retry of a shared workflow, which reloads its definition, with its own typed reason', async () => {
      paused ??= await run(`worker-strict-${os}`, true);
      const strict =
        await import('../../pipelines/daemon-pipeline-worker-control');
      const shared = {
        type: 'shared',
        serverId: 'server-1',
        serverName: 'Cloud',
        remoteId: 'remote-1',
        cachedPipelinePath: join(world.root, `shared-${os}.yaml`),
        fetchedAt: new Date(0).toISOString(),
      };
      for (const appOnly of [false, true]) {
        const { settled, launch, executionId } = await control(
          [bash],
          undefined,
          undefined,
          {
            appOnly,
            failedOnlyRetry: true,
            stored: { shared_pipeline_source: shared },
          },
        );
        const refusal = await strictRefusal(settled);
        expect(refusal.reason).toBe('shared_workflow_retry');
        await expect(settled).rejects.toThrow(
          strict.DAEMON_WORKER_CONTROL_SHARED_RETRY_MESSAGE,
        );
        expect(send).not.toHaveBeenCalled();
        expect(launch).not.toHaveBeenCalled();
        expect(
          await daemonRoute.readDaemonRunMark(executionsDir, executionId),
        ).not.toBeNull();
      }
    });

    describe('a mark strict only through a displaced terminal mode (CAN-9909)', () => {
      // A plan or task event bound the model owner of this run.
      const OWNER_MARK =
        '{"version":1,"ownerBound":false,"modelSteps":true,"commitHooks":false,"desktopNodeRuntime":true}\n';
      const codex = {
        id: 'case-codex',
        uses: 'builtin/agent-prompt',
        with: { prompt: 'hi', model: 'gpt-5.5' },
      };
      let displaced: jest.SpiedFunction<
        typeof claudeTuiWorkers.isClaudePipelineWorkerTurnedOff
      >;
      let owner: jest.SpiedFunction<
        typeof daemonOwner.isDaemonPipelineOwnerPossible
      >;
      beforeEach(async () => {
        const workers = await import('../../lib/claude-tui-workers');
        displaced = jest
          .spyOn(workers, 'isClaudePipelineWorkerTurnedOff')
          .mockReturnValue(true);
        owner = jest
          .spyOn(daemonOwner, 'isDaemonPipelineOwnerPossible')
          .mockReturnValue(true);
        initCodexModels([{ id: 'gpt-5.5', label: 'GPT 5.5' }]);
        // The launch saved the catalog the daemon replays: gpt-5.5 is Codex.
        await saveLaunchCatalog();
      });
      /** `current`: the catalog the app has now; null: none saved. */
      async function saveLaunchCatalog(
        catalog:
          | Readonly<Record<string, string | undefined>>
          | 'current'
          | null = 'current',
      ): Promise<void> {
        const base = (paused ??= await run(`worker-strict-${os}`, true));
        const saved =
          catalog === 'current'
            ? (
                await import('../../models/fresh-pin-harness')
              ).freshPinModelRegistrySnapshot('pipeline-launch')
            : (catalog ?? undefined);
        await (
          await import('../../pipelines/daemon-pipeline-launch-catalog')
        ).recordDaemonLaunchCatalog(executionsDir, base.id, saved);
      }
      afterEach(() => {
        initCodexModels([]);
        owner.mockRestore();
        displaced.mockRestore();
      });

      async function expectApp(
        controlled: Awaited<ReturnType<typeof control>>,
      ): Promise<void> {
        await expect(controlled.settled).resolves.toMatchObject({
          outcome: 'updated',
        });
        expect(send).not.toHaveBeenCalled();
        expect(controlled.launch).toHaveBeenCalledTimes(1);
        expect(displaced).toHaveBeenCalled();
      }

      it('keeps a Codex run with authorized child workflows in the daemon', async () => {
        const { settled, launch } = await control(
          [bash, codex],
          undefined,
          OWNER_MARK,
          {
            stored: {
              child_pipeline_authorizations: [
                {
                  request: 'child',
                  identity: 'user:child',
                  contentHash: `sha256:${'0'.repeat(64)}`,
                },
              ],
            },
          },
        );
        await expect(settled).resolves.toMatchObject({ outcome: 'updated' });
        expect(send).toHaveBeenCalledTimes(1);
        expect(launch).not.toHaveBeenCalled();
      });

      it("takes a failed-only retry of a shared workflow over in the app, as it reloads that workflow's definition", async () => {
        await expectApp(
          await control([bash, codex], undefined, OWNER_MARK, {
            failedOnlyRetry: true,
            stored: {
              shared_pipeline_source: {
                type: 'shared',
                serverId: 'server-1',
                serverName: 'Cloud',
                remoteId: 'remote-1',
                cachedPipelinePath: join(world.root, `shared-${os}.yaml`),
                fetchedAt: new Date(0).toISOString(),
              },
            },
          }),
        );
      });

      /** The real check of the stored run with `later` steps, under this mark. */
      async function target(
        later: readonly Record<string, unknown>[],
        stored: Partial<ExecutionState> = {},
      ): Promise<unknown> {
        const base = (paused ??= await run(`worker-strict-${os}`, true));
        const job = base.pipeline_snapshot.jobs.run;
        if (!job) throw new Error('Missing job');
        const strict =
          await import('../../pipelines/daemon-pipeline-worker-control');
        const { createElectronExecutionRuntime } =
          await import('../../pipelines/execution-runtime');
        return strict
          .daemonWorkerControlTarget(
            {
              ...base,
              pipeline_snapshot: {
                ...base.pipeline_snapshot,
                jobs: {
                  run: {
                    ...job,
                    steps: [...job.steps, ...later],
                  } as typeof job,
                },
              },
              ...stored,
            },
            createElectronExecutionRuntime(),
            {
              mode: 'worker',
              mark: {
                ownerBound: false,
                modelSteps: true,
                commitHooks: false,
                desktopNodeRuntime: true,
              },
            },
          )
          .catch((reason: unknown) => reason);
      }

      it('(4) classifies agent steps against the catalog the launch saved, never only the current one', async () => {
        const { freshPinModelRegistrySnapshot } =
          await import('../../models/fresh-pin-harness');
        // A launch before gpt-5.5 was a Codex model: the daemon replays that
        // catalog, where it isn't Codex, so the app takes the run over even
        // though the current catalog says Codex.
        initCodexModels([]);
        const launched = freshPinModelRegistrySnapshot('pipeline-launch');
        initCodexModels([{ id: 'gpt-5.5', label: 'GPT 5.5' }]);
        await saveLaunchCatalog(launched);
        await expect(target([codex])).resolves.toBe('app');
        // No saved catalog proves nothing either.
        await saveLaunchCatalog(null);
        await expect(target([codex])).resolves.toBe('app');
        // The launch's own Codex catalog keeps the daemon route.
        await saveLaunchCatalog();
        await expect(target([codex])).resolves.toBe('daemon');
      });

      it('takes a Codex run with a child workflow step over in the app', async () => {
        const child = {
          id: 'case-child',
          uses: 'builtin/run-pipeline',
          with: { pipeline: 'child' },
        };
        await expect(target([codex, child])).resolves.toBe('app');
        await expect(target([child, codex])).resolves.toBe('app');
        // The same walk without the child keeps the daemon route.
        await expect(target([codex])).resolves.toBe('daemon');
      });

      it.each([
        ['claude', 'claude'],
        ['legacy', undefined],
      ])(
        'takes a Codex run with a saved %s recovery checkpoint over in the app',
        async (_label, harness) => {
          const base = (paused ??= await run(`worker-strict-${os}`, true));
          const job = base.jobs.run;
          if (!job) throw new Error('Missing job');
          const checkpoint = (
            saved: string | undefined,
          ): Partial<ExecutionState> => ({
            jobs: {
              ...base.jobs,
              run: {
                ...job,
                steps: {
                  ...job.steps,
                  'case-codex': {
                    status: 'paused',
                    outputs: {},
                    agent_recovery: {
                      version: saved ? 2 : 1,
                      reason_id: 'usage_limit',
                      action: 'agent-prompt',
                      provider: 'claude',
                      ...(saved && { harness: saved as 'claude' }),
                      step_id: 'case-codex',
                      session_id: 'session-1',
                      had_agent_activity: true,
                      strategy: 'continue_session',
                      recovery_count: 0,
                      paused_at: new Date(0).toISOString(),
                      failure_message: 'Usage limit',
                    },
                  } as (typeof job.steps)[string],
                },
              },
            },
          });
          await expect(target([codex], checkpoint(harness))).resolves.toBe(
            'app',
          );
          // A Codex checkpoint agrees with the current mapping.
          await expect(target([codex], checkpoint('codex'))).resolves.toBe(
            'daemon',
          );
        },
      );
    });

    it("trims a nested step's log hint as the executor does, and refuses one it would reject", async () => {
      paused ??= await run(`worker-strict-${os}`, true);
      // A Node action the hint marks as a model step: the app takes it.
      const hinted = await projectComposite('hint-padded', [
        {
          id: 'hinted',
          uses: 'builtin/hello-world-js',
          log_format_hint: ' agent ',
        },
      ]);
      const app = await control([hinted]);
      await expect(app.settled).resolves.toMatchObject({ outcome: 'updated' });
      expect(send).not.toHaveBeenCalled();
      expect(app.launch).toHaveBeenCalledTimes(1);
      const unsupported = await projectComposite('hint-unsupported', [
        {
          id: 'hinted',
          uses: 'builtin/hello-world-js',
          log_format_hint: 'nope',
        },
      ]);
      const refused = await control([unsupported]);
      expect((await strictRefusal(refused.settled)).reason).toBe(
        'unchecked_step',
      );
      expect(send).not.toHaveBeenCalled();
      expect(refused.launch).not.toHaveBeenCalled();
    });

    it('answers child_workflows even when an earlier step refuses for something else', async () => {
      const base = (paused ??= await run(`worker-strict-${os}`, true));
      // Inside an action, through the control itself.
      const composite = await projectComposite('unresolved-then-child', [
        { id: 'x', uses: 'builtin/no-such-action' },
        {
          id: 'child',
          uses: 'builtin/run-pipeline',
          with: { pipeline: 'child' },
        },
      ]);
      const { settled, launch, executionId } = await control([composite]);
      expect((await strictRefusal(settled)).reason).toBe('child_workflows');
      expect(send).not.toHaveBeenCalled();
      expect(launch).not.toHaveBeenCalled();
      expect(
        await daemonRoute.readDaemonRunMark(executionsDir, executionId),
      ).not.toBeNull();
      // Top-level steps, where the app's replay authorization would refuse
      // a direct child first: the strict check alone.
      const job = base.pipeline_snapshot.jobs.run;
      const [template] = job?.steps ?? [];
      if (!job || !template) throw new Error('Missing job');
      const strict =
        await import('../../pipelines/daemon-pipeline-worker-control');
      const { createElectronExecutionRuntime } =
        await import('../../pipelines/execution-runtime');
      const unresolved = {
        ...template,
        id: 'case-x',
        run: undefined,
        uses: 'builtin/no-such-action',
      };
      const childStep = {
        ...unresolved,
        id: 'case-child',
        uses: 'builtin/run-pipeline',
        with: { pipeline: 'child' },
      };
      const direct = await strictRefusal(
        strict.daemonWorkerControlTarget(
          {
            ...base,
            pipeline_snapshot: {
              ...base.pipeline_snapshot,
              jobs: {
                run: { ...job, steps: [...job.steps, unresolved, childStep] },
              },
            },
          },
          createElectronExecutionRuntime(),
          {
            mode: 'worker',
            mark: { ownerBound: false, modelSteps: false, commitHooks: false },
          },
        ),
      );
      expect(direct.reason).toBe('child_workflows');
    });

    it('refuses with the typed unchecked_step reason when the runtime or the checkout cannot be resolved', async () => {
      const base = (paused ??= await run(`worker-strict-${os}`, true));
      getRuntime.mockRejectedValue(
        new Error('Bundled Node/TSX runtime is unavailable'),
      );
      const missing = await strictRefusal((await control([tsx])).settled);
      expect(missing.reason).toBe('unchecked_step');
      expect(missing.refusalCause).toEqual(
        new Error('Bundled Node/TSX runtime is unavailable'),
      );
      getRuntime.mockResolvedValue(desktopRuntime);
      // A worktree the app can no longer resolve.
      const strict =
        await import('../../pipelines/daemon-pipeline-worker-control');
      const { createElectronExecutionRuntime } =
        await import('../../pipelines/execution-runtime');
      if (base.target?.scope !== 'worktree')
        throw new Error('Worktree run expected');
      const unresolved = await strictRefusal(
        strict.daemonWorkerControlTarget(
          {
            ...base,
            worktree_id: 'no-such-worktree',
            target: { ...base.target, worktree_id: 'no-such-worktree' },
          },
          createElectronExecutionRuntime(),
          {
            mode: 'worker',
            mark: { ownerBound: false, modelSteps: false, commitHooks: false },
          },
        ),
      );
      expect(unresolved.reason).toBe('unchecked_step');
      expect(unresolved.refusalCause).toBeInstanceOf(Error);
    });

    const hostOnly =
      '{"version":1,"ownerBound":true,"modelSteps":false,"commitHooks":false}\n';
    const hostStep = {
      id: 'case-host',
      uses: 'builtin/move-to-group',
      with: { group: 'Strict' },
    };

    it('keeps a host-only run with its host step in the daemon', async () => {
      const { settled, launch } = await control(
        [bash, hostStep],
        undefined,
        hostOnly,
      );
      await expect(settled).resolves.toMatchObject({ outcome: 'updated' });
      expect(send).toHaveBeenCalledTimes(1);
      expect(launch).not.toHaveBeenCalled();
    });

    it('checks a host-only run strictly: a model step goes to the app, anything else refuses', async () => {
      const app = await control([hostStep, model], undefined, hostOnly);
      await expect(app.settled).resolves.toMatchObject({ outcome: 'updated' });
      expect(send).not.toHaveBeenCalled();
      expect(app.launch).toHaveBeenCalledTimes(1);
      for (const later of [
        { id: 'case-x', uses: 'builtin/no-such-action' },
        { id: 'case-x', uses: '${{ inputs.action }}' },
      ]) {
        const refused = await control([hostStep, later], undefined, hostOnly);
        await expect(refused.settled).rejects.toThrow(
          DAEMON_WORKER_CONTROL_REFUSED_MESSAGE,
        );
        expect(send).not.toHaveBeenCalled();
        expect(refused.launch).not.toHaveBeenCalled();
        expect(
          await daemonRoute.readDaemonRunMark(
            executionsDir,
            refused.executionId,
          ),
        ).not.toBeNull();
      }
    });

    it.each([
      ['a truncated mark', '{"version":1,"ownerBound":tr'],
      ['a mark missing its flags', '{"version":1,"ownerBound":true}\n'],
      [
        'a mark with keys it never writes',
        '{"version":1,"ownerBound":false,"modelSteps":true,"commitHooks":false,"damaged":true}\n',
      ],
      [
        'a mark of another version',
        '{"version":2,"ownerBound":true,"modelSteps":false,"commitHooks":false}\n',
      ],
    ])(
      "treats %s as damaged: still the daemon's, never trusting its owner flags",
      async (_label, markText) => {
        for (const steps of [
          [{ id: 'case-x', uses: 'builtin/no-such-action' }],
          // A host step a trusted owner flag would admit.
          [hostStep],
        ]) {
          const { settled, launch, executionId } = await control(
            steps,
            undefined,
            markText,
          );
          await expect(settled).rejects.toThrow(
            DAEMON_WORKER_CONTROL_REFUSED_MESSAGE,
          );
          expect(send).not.toHaveBeenCalled();
          expect(launch).not.toHaveBeenCalled();
          expect(
            await daemonRoute.readDaemonRunMark(executionsDir, executionId),
          ).toEqual(
            expect.objectContaining({ damaged: true, ownerBound: false }),
          );
        }
      },
    );

    it('refuses a tsx step when the desktop runtime is missing, never stripping the mark', async () => {
      getRuntime.mockRejectedValue(
        new Error('Bundled Node/TSX runtime is unavailable'),
      );
      // Not even behind a model step that alone would go to the app.
      for (const steps of [[tsx], [model, tsx]]) {
        send.mockClear();
        const { settled, launch, executionId } = await control(steps);
        await expect(settled).rejects.toThrow(
          DAEMON_WORKER_CONTROL_REFUSED_MESSAGE,
        );
        expect(send).not.toHaveBeenCalled();
        expect(launch).not.toHaveBeenCalled();
        expect(
          await daemonRoute.readDaemonRunMark(executionsDir, executionId),
        ).not.toBeNull();
      }
    });
  });
});

it('no secret value reaches the ledger, run records or logs', () => {
  scan();
  const outputFiles = readdirSync(executionsDir, { recursive: true }).filter(
    (file): file is string => typeof file === 'string' && file.endsWith('.log'),
  );
  expect(outputFiles.length).toBeGreaterThan(0);
  expect(
    outputFiles.some((file) =>
      readFileSync(join(executionsDir, file), 'utf8').includes('***'),
    ),
  ).toBe(true);
});

// Last: the checkpoint closes local admission for the rest of this file.
it('fails the quit checkpoint once one budget passes without a daemon owner reply, keyed so a late reply is harmless', async () => {
  const budgetMs = 10_000;
  let answer: ((value: unknown) => void) | undefined;
  const instruction = jest.fn<Promise<unknown>, unknown[]>(
    () =>
      // The daemon still joins a slow admission before pausing: no reply.
      new Promise((resolve) => {
        answer = resolve;
      }),
  );
  const ownerClient = jest
    .spyOn(daemonOwner, 'getDaemonPipelineOwnerClient')
    .mockResolvedValue({ instruction } as unknown as Awaited<
      ReturnType<typeof daemonOwner.getDaemonPipelineOwnerClient>
    >);
  const { checkpointPipelinesThroughLocalWorker } =
    await import('../../pipelines/pipeline-worker-dispatch');
  const flush = async (): Promise<void> => {
    for (let turn = 0; turn < 50; turn += 1) {
      await jest.advanceTimersByTimeAsync(0);
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
  };
  jest.useFakeTimers({
    doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask'],
  });
  try {
    let outcome: 'pending' | 'completed' | 'failed' = 'pending';
    void checkpointPipelinesThroughLocalWorker().then(
      () => {
        outcome = 'completed';
      },
      () => {
        outcome = 'failed';
      },
    );
    for (let turn = 0; turn < 20 && instruction.mock.calls.length === 0; turn++)
      await flush();
    expect(instruction).toHaveBeenCalledTimes(1);
    const sentAt = Date.now();
    await jest.advanceTimersByTimeAsync(budgetMs - 1);
    await flush();
    expect(outcome).toBe('pending');
    await jest.advanceTimersByTimeAsync(1);
    await flush();
    // Quit goes on and records no clean-quit window.
    expect(outcome).toBe('failed');
    const [name, params, options] = instruction.mock.calls[0] ?? [];
    expect(name).toBe('worker.pipeline.recovery.checkpoint');
    const { requestId } = params as { requestId: string };
    // One deadline for the whole call, sent with its idempotency key.
    expect(options).toEqual({
      metadata: {
        idempotencyKey: requestId,
        deadlineAt: new Date(sentAt + budgetMs).toISOString(),
      },
    });
    answer?.({ checkpointedCount: 1 });
    await flush();
    expect(outcome).toBe('failed');
    expect(instruction).toHaveBeenCalledTimes(1);
  } finally {
    jest.useRealTimers();
    ownerClient.mockRestore();
  }
});

describe('the daemon classification retries tsx once with the desktop runtime (CAN-9909)', () => {
  type Job = DaemonClassifiedPipeline['jobs'][string];
  type ClassifierRuntime = DaemonPipelineClassifierContext['runtime'];
  interface Walk {
    readonly runtime: ClassifierRuntime;
    readonly classification: DaemonPipelineClassification;
  }
  interface Classified {
    readonly walks: readonly Walk[];
    readonly requiresNodeRuntime: boolean;
    readonly result: {
      readonly classification: DaemonPipelineClassification;
      readonly desktopNodeRuntime?: DesktopNodeRuntime;
    };
    /** The first walk answered without a lookup, so its caller kept its turn. */
    readonly synchronous: boolean;
  }

  const baseRuntime: ClassifierRuntime = {
    bundledActionsDir: join(
      process.cwd(),
      'packages/desktop-shared/resources/actions',
    ),
    getProjectActionsDir: (repo: string): string =>
      join(repo, '.canopy', 'actions'),
  };
  const bash: Job['steps'][number] = { run: 'echo ok', shell: 'bash' };
  const directTsx: Job['steps'][number] = {
    run: 'console.log(1)',
    shell: 'tsx',
  };
  const tsxAction: Job['steps'][number] = { uses: 'builtin/hello-world-ts' };
  const model: Job['steps'][number] = {
    uses: 'builtin/agent-prompt',
    with: { prompt: 'hi' },
  };
  let staged: jest.SpyInstance<
    ReturnType<typeof nodeRuntime.getDesktopNodeRuntime>,
    []
  >;
  let desktopRuntime: Awaited<
    ReturnType<typeof nodeRuntime.getDesktopNodeRuntime>
  >;

  beforeEach(() => {
    desktopRuntime = {
      nodeProcess: { command: process.execPath },
      tsxCli: join(world.root, 'tsx-cli.mjs'),
    };
    // The staged runtime a build stages, as the composite case above takes it.
    staged = jest
      .spyOn(nodeRuntime, 'getDesktopNodeRuntime')
      .mockResolvedValue({
        nodeProcess: { command: process.execPath },
        tsxCli: join(world.root, 'tsx-cli.mjs'),
      });
  });
  afterEach(() => {
    staged.mockRestore();
  });

  function pipelineOf(
    steps: Job['steps'],
    defaults?: Job['defaults'],
  ): DaemonClassifiedPipeline {
    return { jobs: { main: { steps, ...(defaults && { defaults }) } } };
  }

  /** The route's classify closure, with the options of a launch this app does not own. */
  async function classify(
    pipeline: DaemonClassifiedPipeline,
  ): Promise<Classified> {
    const walks: Walk[] = [];
    let requiresNodeRuntime = false;
    const firstWalk = classifyWithDesktopNodeRuntime(
      () => baseRuntime,
      (runtime) => {
        const classification = classifyDaemonPipeline(
          pipeline,
          {
            runtime,
            repoPath: join(world.root, 'no-project'),
            onNodeRuntimeRequired: (): void => {
              requiresNodeRuntime = true;
            },
          },
          {
            hostSteps: 'refuse',
            modelSteps: 'refuse',
            commitHooks: 'refuse',
            compositeModels: 'refuse',
            childPipelines: 'refuse',
          },
        );
        walks.push({ runtime, classification });
        return classification;
      },
    );
    if (!('lookup' in firstWalk))
      return {
        walks,
        requiresNodeRuntime,
        result: firstWalk,
        synchronous: true,
      };
    const desktopNodeRuntime = await firstWalk.lookup;
    const classification = firstWalk.complete(desktopNodeRuntime);
    return {
      walks,
      requiresNodeRuntime,
      result: { classification, desktopNodeRuntime },
      synchronous: false,
    };
  }

  it('keeps a bash-only run on the daemon without resolving a runtime', async () => {
    const { result, walks, requiresNodeRuntime, synchronous } = await classify(
      pipelineOf([bash]),
    );
    expect(synchronous).toBe(true);
    expect(result.classification).toMatchObject({ eligible: true });
    expect(result.desktopNodeRuntime).toBeUndefined();
    expect(walks).toHaveLength(1);
    expect(staged).not.toHaveBeenCalled();
    expect(requiresNodeRuntime).toBe(false);
  });

  it.each([
    [
      'a direct tsx step',
      (): DaemonClassifiedPipeline => pipelineOf([bash, directTsx]),
    ],
    [
      'an inherited tsx shell',
      (): DaemonClassifiedPipeline =>
        pipelineOf([{ run: 'console.log(1)' }], { run: { shell: 'tsx' } }),
    ],
    [
      'a tsx action',
      (): DaemonClassifiedPipeline => pipelineOf([tsxAction, bash]),
    ],
  ])(
    'keeps %s on the daemon through one full retry with the desktop runtime',
    async (_label, pipeline) => {
      const { result, walks, requiresNodeRuntime } = await classify(pipeline());
      expect(walks.map((walk) => walk.classification)).toEqual([
        expect.objectContaining({ eligible: false, reason: 'tsx_runtime' }),
        expect.objectContaining({ eligible: true }),
      ]);
      expect(walks[0]?.runtime).toBe(baseRuntime);
      expect(walks[1]?.runtime).toEqual({ ...baseRuntime, ...desktopRuntime });
      expect(staged).toHaveBeenCalledTimes(1);
      expect(result).toEqual({
        classification: walks[1]?.classification,
        desktopNodeRuntime: desktopRuntime,
      });
      expect(requiresNodeRuntime).toBe(true);
    },
  );

  it.each([
    ['a model step', (): Job['steps'] => [model], 0],
    ['a model step then shell', (): Job['steps'] => [model, bash], 0],
    ['shell then a model step', (): Job['steps'] => [bash, model], 1],
    ['a model step then tsx', (): Job['steps'] => [model, directTsx], 0],
  ])(
    'keeps %s in the app without a retry',
    async (_label, steps, stepIndex) => {
      const { result, walks, synchronous } = await classify(
        pipelineOf(steps()),
      );
      expect(synchronous).toBe(true);
      expect(result.classification).toEqual({
        eligible: false,
        reason: 'model_step',
        jobId: 'main',
        stepIndex,
        uses: 'builtin/agent-prompt',
      });
      expect(result.desktopNodeRuntime).toBeUndefined();
      expect(walks).toHaveLength(1);
      expect(staged).not.toHaveBeenCalled();
    },
  );

  it('keeps tsx then a model step in the app after one full retry', async () => {
    const { result, walks } = await classify(pipelineOf([directTsx, model]));
    expect(walks.map((walk) => walk.classification)).toEqual([
      expect.objectContaining({ reason: 'tsx_runtime', stepIndex: 0 }),
      expect.objectContaining({ reason: 'model_step', stepIndex: 1 }),
    ]);
    expect(staged).toHaveBeenCalledTimes(1);
    expect(result).toEqual({
      classification: walks[1]?.classification,
      desktopNodeRuntime: desktopRuntime,
    });
  });

  it.each([
    ['an unresolved action', 'builtin/no-such-action', 'unresolved_action'],
    ['a dynamic action', '${{ inputs.action }}', 'dynamic_action'],
  ])('refuses %s, retrying only for tsx', async (_label, uses, reason) => {
    const first = await classify(pipelineOf([{ uses }, directTsx]));
    expect(first.walks).toHaveLength(1);
    expect(first.result).toEqual({
      classification: {
        eligible: false,
        reason,
        jobId: 'main',
        stepIndex: 0,
        uses,
      },
    });
    expect(staged).not.toHaveBeenCalled();
    // After tsx, the full rewalk still refuses it.
    const after = await classify(pipelineOf([directTsx, { uses }]));
    expect(after.walks).toHaveLength(2);
    expect(after.result.classification).toMatchObject({
      eligible: false,
      reason,
      stepIndex: 1,
    });
    expect(staged).toHaveBeenCalledTimes(1);
  });

  it('checks what an agent hint marks only when asked to look past model steps', () => {
    const bundledActions = {
      ...baseRuntime,
      bundledActionsDir: join(
        process.cwd(),
        'packages/desktop-shared/resources/actions',
      ),
    };
    const hinted = (step: Job['steps'][number]): DaemonClassifiedPipeline =>
      pipelineOf([{ ...step, log_format_hint: 'agent' }]);
    const walk = (
      pipeline: DaemonClassifiedPipeline,
      pastModelSteps?: 'check',
    ): DaemonPipelineClassification =>
      classifyDaemonPipeline(
        pipeline,
        { runtime: bundledActions, repoPath: join(world.root, 'no-project') },
        {
          hostSteps: 'refuse',
          modelSteps: 'refuse',
          commitHooks: 'refuse',
          compositeModels: 'refuse',
          childPipelines: 'refuse',
          ...(pastModelSteps && { pastModelSteps }),
        },
      );
    for (const [step, reason] of [
      [{ uses: 'builtin/run-pipeline' }, 'child_pipeline'],
      [{ uses: 'builtin/move-to-group' }, 'host_step'],
      [{ uses: 'builtin/hello-world-ts' }, 'tsx_runtime'],
      // The executor refuses a log hint on a run step.
      [{ run: 'console.log(1)', shell: 'tsx' }, 'unknown_runtime'],
    ] as const) {
      // The default walk answers at the model step, as fresh launches do.
      expect(walk(hinted(step))).toMatchObject({ reason: 'model_step' });
      expect(walk(hinted(step), 'check')).toMatchObject({ reason });
    }
  });

  it('fails closed when the desktop runtime cannot be resolved', async () => {
    staged.mockRejectedValue(
      new Error('Bundled Node/TSX runtime is unavailable'),
    );
    await expect(classify(pipelineOf([directTsx]))).rejects.toThrow(
      'Bundled Node/TSX runtime is unavailable',
    );
  });

  it('retries only once, refusing tsx when the resolved runtime has no tsx CLI', async () => {
    staged.mockResolvedValueOnce({
      nodeProcess: { command: process.execPath },
      tsxCli: '',
    });
    const { result, walks } = await classify(pipelineOf([directTsx]));
    expect(walks.map((walk) => walk.classification)).toEqual([
      expect.objectContaining({ reason: 'tsx_runtime' }),
      expect.objectContaining({ reason: 'tsx_runtime' }),
    ]);
    expect(staged).toHaveBeenCalledTimes(1);
    expect(result.classification).toMatchObject({
      eligible: false,
      reason: 'tsx_runtime',
    });
  });

  it("launches a tsx step through the route with the retry's desktop runtime", async () => {
    const owner = jest
      .spyOn(daemonOwner, 'isDaemonPipelineOwnerPossible')
      .mockReturnValue(false);
    try {
      const { createElectronExecutionRuntime } =
        await import('../../pipelines/execution-runtime');
      const built = await daemonRoute.buildDaemonPipelineLaunch(
        parsePipelineText(
          JSON.stringify({
            name: 'Tsx step',
            on: 'dispatch',
            jobs: {
              run: {
                steps: [{ id: 'ts', run: 'console.log(1)', shell: 'tsx' }],
              },
            },
          }),
        ),
        {
          pipelineId: 'tsx-step',
          runtime: createElectronExecutionRuntime(),
          cwd: world.worktreePath,
          scope: 'worktree',
          projectId: GOLDEN_WORKSPACE_ID,
          worktreeId: GOLDEN_WORKTREE_ID,
        },
      );
      expect(built.ok ? null : built.reason).toBeNull();
      expect(built).toMatchObject({
        ok: true,
        launch: {
          pipelineLaunch: {
            nodeProcess: desktopRuntime.nodeProcess,
            tsxRuntime: desktopRuntime.tsxCli,
          },
        },
      });
      expect(staged).toHaveBeenCalledTimes(1);
    } finally {
      owner.mockRestore();
    }
  });

  it('leaves a fresh launch it cannot own with a model composite in the app, never looking up a runtime for a later tsx step', async () => {
    staged.mockRejectedValue(
      new Error('Bundled Node/TSX runtime is unavailable'),
    );
    const owner = jest
      .spyOn(daemonOwner, 'isDaemonPipelineOwnerPossible')
      .mockReturnValue(false);
    const bundled = process.env.CANOPY_BUNDLED_RESOURCES_DIR;
    process.env.CANOPY_BUNDLED_RESOURCES_DIR = join(
      process.cwd(),
      'packages/desktop-shared/resources',
    );
    try {
      const { createElectronExecutionRuntime } =
        await import('../../pipelines/execution-runtime');
      const actionsDir = join(world.root, 'fresh-launch-actions');
      mkdirSync(join(actionsDir, 'model-then-tsx'), { recursive: true });
      writeFileSync(
        join(actionsDir, 'model-then-tsx', 'action.yml'),
        JSON.stringify({
          name: 'Model then tsx',
          description: 'A model step, then a tsx step.',
          runs: {
            using: 'composite',
            steps: [
              {
                id: 'model',
                uses: 'builtin/agent-prompt',
                with: { prompt: 'hi' },
              },
              { id: 'ts', run: 'console.log(1)', shell: 'tsx' },
            ],
          },
        }),
      );
      const built = await daemonRoute.buildDaemonPipelineLaunch(
        parsePipelineText(
          JSON.stringify({
            name: 'Fresh model composite',
            on: 'dispatch',
            jobs: {
              run: { steps: [{ id: 'c', uses: 'project/model-then-tsx' }] },
            },
          }),
        ),
        {
          pipelineId: 'fresh-model-composite',
          runtime: {
            ...createElectronExecutionRuntime(),
            getProjectActionsDirCandidates: (): string[] => [actionsDir],
          },
          cwd: world.worktreePath,
          scope: 'worktree',
          projectId: GOLDEN_WORKSPACE_ID,
          worktreeId: GOLDEN_WORKTREE_ID,
        },
      );
      expect(built).toEqual({ ok: false, reason: 'model_step' });
      expect(staged).not.toHaveBeenCalled();
    } finally {
      if (bundled === undefined)
        delete process.env.CANOPY_BUNDLED_RESOURCES_DIR;
      else process.env.CANOPY_BUNDLED_RESOURCES_DIR = bundled;
      owner.mockRestore();
    }
  });

  it.each([
    [
      'without a retry',
      (): Job['steps'] => [bash, { uses: 'project/probe' }],
      0,
    ],
    [
      'after the tsx retry',
      (): Job['steps'] => [directTsx, { uses: 'project/probe' }],
      1,
    ],
  ])(
    'builds the launch in the classification turn %s, before a queued microtask runs',
    async (_label, steps, lookups) => {
      const owner = jest
        .spyOn(daemonOwner, 'isDaemonPipelineOwnerPossible')
        .mockReturnValue(false);
      try {
        const { createElectronExecutionRuntime } =
          await import('../../pipelines/execution-runtime');
        const actionsDir = join(world.root, 'classification-actions');
        mkdirSync(join(actionsDir, 'probe'), { recursive: true });
        writeFileSync(
          join(actionsDir, 'probe', 'action.yml'),
          'name: Probe\ndescription: Probe\nruns:\n  using: python\n  main: probe.py\n',
        );
        const moved = join(world.worktreePath, 'moved');
        const options: Parameters<
          typeof daemonRoute.buildDaemonPipelineLaunch
        >[1] = {
          pipelineId: 'classification-turn',
          runtime: {
            ...createElectronExecutionRuntime(),
            // The walk that resolves the probe queues a change to the launch's cwd.
            getProjectActionsDirCandidates: (): string[] => {
              queueMicrotask((): void => {
                options.cwd = moved;
              });
              return [actionsDir];
            },
          },
          cwd: world.worktreePath,
          scope: 'worktree',
          projectId: GOLDEN_WORKSPACE_ID,
          worktreeId: GOLDEN_WORKTREE_ID,
        };
        const built = await daemonRoute.buildDaemonPipelineLaunch(
          parsePipelineText(
            JSON.stringify({
              name: 'Classification turn',
              on: 'dispatch',
              jobs: { run: { steps: steps() } },
            }),
          ),
          options,
        );
        expect(options.cwd).toBe(moved);
        expect(built.ok ? null : built.reason).toBeNull();
        expect(built).toMatchObject({
          ok: true,
          launch: { pipelineLaunch: { cwd: world.worktreePath } },
        });
        expect(staged).toHaveBeenCalledTimes(lookups);
      } finally {
        owner.mockRestore();
      }
    },
  );
});
