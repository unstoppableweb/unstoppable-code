import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { inspect } from 'node:util';
import log from 'electron-log/main.js';
import { brandEnvName } from '@canopy/execution-engine/brand/env';
import { IPC_CHANNELS } from '@canopy/desktop-shared/types';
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
  registerGoldenIpcHandler,
  type GoldenIpcHandler,
} from './harness';
import {
  createPipelineGoldenWorld,
  GOLDEN_WORKSPACE_ID,
  GOLDEN_WORKTREE_ID,
  type GoldenWorld,
} from './world';
import { waitForExecution } from './executions';

const mockForkUtilityProcess = (): unknown => forkGoldenUtilityProcess();
jest.mock('../../ipc/register', () => ({
  registerIpcHandler: (channel: string, handler: GoldenIpcHandler): void =>
    registerGoldenIpcHandler(channel, handler),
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
jest.mock('../../lib/linear-auth', () => ({ resolveLinearToken: jest.fn() }));
jest.mock('../../organization-capabilities/pipeline-gate', () => ({
  ...jest.requireActual<object>(
    '../../organization-capabilities/pipeline-gate',
  ),
  assertOrganizationPipelineAllowed: jest.fn(() => Promise.resolve()),
}));

import { readEnvironmentConfig } from '../../lib/user-environment-store';
import { readGitHubPatForExecution } from '../../lib/github-pat-env';
import { resolveLinearToken } from '../../lib/linear-auth';
import { assertOrganizationPipelineAllowed } from '../../organization-capabilities/pipeline-gate';
import * as daemonRoute from '../../pipelines/daemon-pipeline-route';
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
  jest.mocked(resolveLinearToken).mockResolvedValue(canaries[2]);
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
  beforeAll(async () => {
    const { registerGitHubHandlers } = await import('../../ipc/github');
    const poller = await import('../../lib/github-poller');
    const polling = jest
      .spyOn(poller, 'startPolling')
      .mockImplementation(() => {});
    registerGitHubHandlers(() => null, {
      dispatcher: runtime,
      resolveCaller: () => {
        throw new Error('Review needs no caller');
      },
    });
    polling.mockRestore();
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
      '{"version":1}\n',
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
  const send = jest.fn<
    ReturnType<typeof daemonRoute.controlPipelineInDaemon>,
    Parameters<typeof daemonRoute.controlPipelineInDaemon>
  >();
  beforeEach(() => {
    selected = true;
    send.mockReset();
    jest
      .spyOn(daemonRouteContext, 'resolvePipelineDaemonRoute')
      .mockResolvedValue({
        ...daemonRoute,
        selectDaemonPipelineControl: () => selected,
        controlPipelineInDaemon: send,
      });
  });
  afterEach(() => {
    jest.mocked(daemonRouteContext.resolvePipelineDaemonRoute).mockRestore();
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
      writeFileSync(mark, '{"version":1,"modelSteps":true}\n');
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
      // The app's own resume is refused the same way, before the run goes on.
      selected = false;
      await expect(resume(state)).rejects.toThrow(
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
