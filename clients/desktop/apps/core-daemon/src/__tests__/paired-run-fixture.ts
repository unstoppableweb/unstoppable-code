import { existsSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import {
  createPlatformEndpointServices,
  hostPlatformOperatingSystem,
  hostPlatformServices,
} from '@canopy/core-platform';
import {
  createRemoteControlHostState,
  createRemoteControlHostStore,
  generateRemoteControlHostKey,
  type RemoteControlHostState,
} from '@canopy/core-runtime/node/remote-control-host';
import { brandEnvName } from '@canopy/execution-engine/brand/env';
import {
  listExecutionSummaries,
  loadExecutionState,
} from '@canopy/execution-engine/node/pipelines/executor/execution-state';
import { executePipeline } from '@canopy/execution-engine/node/pipelines/executor/pipeline-executor';
import type {
  ExecutionHandle,
  ExecutionRuntime,
} from '@canopy/execution-engine/node/pipelines/executor/types';
import { savedPairedDeviceProjects } from '@canopy/execution-engine/node/pipelines/paired-device-projects';
import { parsePipelineText } from '@canopy/execution-engine/pipelines/parse-pipeline';
import type {
  ExecutionState,
  PipelineExecutionInitiator,
} from '@canopy/execution-engine/types/pipeline';
import type { CoreRemoteControlHostDevice } from '@canopy/protocol/canopy-core';

export type StepFields = Readonly<Record<string, unknown>>;

const AT = '2026-12-28T09:00:00.000Z';
const ACTIONS = resolve(
  __dirname,
  '../../../..',
  'packages/desktop-shared/resources/actions',
);

export function pairedDevice(
  ...workspaceIds: string[]
): CoreRemoteControlHostDevice {
  const { identity } = generateRemoteControlHostKey();
  return { ...identity, label: null, pairedAt: AT, workspaceIds };
}

export const bySchedule: PipelineExecutionInitiator = {
  kind: 'automation',
  automationId: 'schedule-1',
};

export const byDevice = ({
  deviceId,
}: CoreRemoteControlHostDevice): PipelineExecutionInitiator => ({
  ...bySchedule,
  pairedDeviceId: deviceId,
});

export async function until(
  done: () => boolean | Promise<boolean>,
  what: string,
): Promise<void> {
  const deadline = Date.now() + 20_000;
  while (!(await done())) {
    if (Date.now() > deadline) throw new Error(`Timed out: ${what}.`);
    await new Promise((settled) => setTimeout(settled, 25));
  }
}

export function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

export interface PairedRunWorld {
  readonly executionsDir: string;
  readonly state: RemoteControlHostState;
  readonly runtime: (bundledActionsDir?: string) => ExecutionRuntime;
  readonly pair: (
    ...devices: readonly CoreRemoteControlHostDevice[]
  ) => Promise<void>;
  readonly turnOff: (
    ...devices: readonly CoreRemoteControlHostDevice[]
  ) => Promise<void>;
  readonly scriptStep: (name: string) => StepFields;
  readonly startAgent: (
    name: string,
    initiator: PipelineExecutionInitiator,
    projectId: string,
  ) => Promise<string>;
  readonly start: (
    name: string,
    initiator: PipelineExecutionInitiator,
    projectId: string | undefined,
    steps?: readonly StepFields[],
  ) => Promise<string>;
  readonly pidOf: (name: string) => Promise<number>;
  readonly stateOf: (executionId: string) => Promise<ExecutionState>;
  readonly ended: (executionId: string) => Promise<ExecutionState>;
  readonly childOf: (executionId: string) => Promise<string>;
  readonly end: () => Promise<void>;
}

export function createPairedRunWorld(root: string): PairedRunWorld {
  const executionsDir = join(root, 'pipeline-executions');
  const DATA_DIR = brandEnvName('DATA_DIR');
  const ownDataDir = process.env[DATA_DIR];
  process.env[DATA_DIR] = root;
  const os = hostPlatformOperatingSystem();
  const { secureFiles } = hostPlatformServices(
    createPlatformEndpointServices(os),
  );
  const host = generateRemoteControlHostKey().identity;
  const unused = (): Promise<never> => Promise.reject(new Error('Not used.'));
  const state = createRemoteControlHostState({
    store: createRemoteControlHostStore({ dataRoot: root, secureFiles, os }),
    key: {
      presence: unused,
      create: unused,
      checkPair: unused,
      withSessionKey: unused,
    },
  });
  const save = (
    enabled: boolean,
    devices: readonly CoreRemoteControlHostDevice[],
  ): Promise<void> =>
    state.store.write({
      version: 1,
      enabled,
      host: { ...host, createdAt: AT },
      devices: [...devices],
    });
  const handles: ExecutionHandle[] = [];
  const pidFile = (name: string): string => join(root, `${name}.pid`);

  const runtime = (bundledActionsDir = ACTIONS): ExecutionRuntime => ({
    isModelBlockedByOrgPolicy: () => Promise.resolve(false),
    isOrgModelPolicyActive: () => Promise.resolve(false),
    executionsDir,
    tempRootDir: join(root, 'temp'),
    bundledActionsDir,
    getProjectActionsDir: (repoPath) => join(repoPath, 'actions'),
    getProjectPipelinesDir: (repoPath) => join(repoPath, 'pipelines'),
    pairedDeviceProjects: savedPairedDeviceProjects(root),
    resolvePipelineTarget: ({ requested }) => {
      if (requested.scope !== 'worktree')
        throw new Error(`Unexpected ${requested.scope}`);
      const { workspace_id: projectId, worktree } = requested;
      return Promise.resolve({
        cwd: root,
        scope: 'worktree',
        target: {
          scope: 'worktree',
          workspace_id: projectId,
          worktree_id: worktree.id,
          path: root,
          created: false,
        },
        projectId,
        worktreeId: worktree.id,
        repoPath: root,
      });
    },
  });

  const run = async (
    name: string,
    initiator: PipelineExecutionInitiator,
    projectId: string | undefined,
    steps: readonly StepFields[],
    given: ExecutionRuntime,
  ): Promise<string> => {
    const handle = await executePipeline(
      parsePipelineText(
        JSON.stringify({ name, on: 'dispatch', jobs: { main: { steps } } }),
      ),
      {
        cwd: root,
        pipelineId: name,
        scope: 'directory',
        target: { scope: 'directory', path: root },
        runtime: given,
        initiationSource: 'automation',
        initiator,
        ...(projectId !== undefined && { projectId }),
      },
    );
    handles.push(handle);
    return handle.id;
  };

  const scriptStep = (name: string): StepFields => ({
    id: 'work',
    run: `echo $$ > '${pidFile(name)}'; exec sleep 600`,
  });

  const stateOf = async (executionId: string): Promise<ExecutionState> => {
    const saved = await loadExecutionState(executionId, executionsDir);
    if (!saved) throw new Error(`No saved run ${executionId}`);
    return saved;
  };

  return {
    executionsDir,
    state,
    runtime,
    pair: (...devices) => save(true, devices),
    turnOff: (...devices) => save(false, devices),
    scriptStep,
    start: (name, initiator, projectId, steps = [scriptStep(name)]) =>
      run(name, initiator, projectId, steps, runtime()),
    startAgent: async (name, initiator, projectId) => {
      const bundled = join(root, 'agent-actions');
      const action = join(bundled, 'agent-prompt');
      const input = { required: false, default: '' };
      await mkdir(action, { recursive: true });
      await writeFile(
        join(action, 'action.yml'),
        JSON.stringify({
          name: 'Agent',
          log_format_hint: 'agent',
          inputs: { prompt: input, prompt_file: input, session_id: input },
          runs: { using: 'node', main: 'agent.js' },
        }),
      );
      await writeFile(
        join(action, 'agent.js'),
        [
          `require('node:fs').writeFileSync(${JSON.stringify(pidFile(name))}, String(process.pid));`,
          'setInterval(() => undefined, 1000);',
        ].join('\n'),
      );
      return run(
        name,
        initiator,
        projectId,
        [{ id: 'work', uses: 'builtin/agent-prompt', with: { prompt: 'Go' } }],
        runtime(bundled),
      );
    },
    pidOf: async (name) => {
      const file = pidFile(name);
      const read = async (): Promise<number> =>
        existsSync(file) ? Number(await readFile(file, 'utf8')) : 0;
      await until(async () => (await read()) > 0, `the start of ${name}`);
      return read();
    },
    stateOf,
    ended: async (executionId) => {
      await until(
        async () =>
          ['success', 'failure', 'cancelled'].includes(
            (await stateOf(executionId)).status,
          ),
        `the end of ${executionId}`,
      );
      return stateOf(executionId);
    },
    childOf: async (executionId) => {
      const child = (await listExecutionSummaries(executionsDir)).find(
        ({ parent_execution_id: parent }) => parent === executionId,
      );
      if (!child) throw new Error(`No child of ${executionId}`);
      return child.id;
    },
    end: async () => {
      await Promise.all(
        handles.map((handle) => handle.cancel().catch(() => undefined)),
      );
      if (ownDataDir === undefined) delete process.env[DATA_DIR];
      else process.env[DATA_DIR] = ownDataDir;
    },
  };
}
