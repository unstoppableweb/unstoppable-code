import { mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import {
  PAIRED_SCHEDULE_PROJECT_MESSAGE,
  PAIRED_SCHEDULE_UNREADABLE_MESSAGE,
} from '@canopy/protocol/automations/schedule-manage';
import {
  pipelineControlFailedError,
  pipelinePairedDeviceRefusedError,
} from '@canopy/core-runtime/node/pipeline';
import { brandEnvName } from '@canopy/execution-engine/brand/env';
import {
  executePipeline,
  resumePipeline,
  retryPipelineExecution,
} from '@canopy/execution-engine/node/pipelines/executor';
import { pairedSessionRefusal } from '@canopy/execution-engine/node/pipelines/executor/paired-run-session';
import { PairedRunRefusedError } from '@canopy/execution-engine/node/pipelines/executor/paired-run-continue';
import { savedPairedDeviceProjects } from '@canopy/execution-engine/node/pipelines/paired-device-projects';
import { inputsToEnv } from '@canopy/execution-engine/node/pipelines/executor/execution-context';
import type { ExecutionRuntime } from '@canopy/execution-engine/node/pipelines/executor/types';
import { parsePipelineText } from '@canopy/execution-engine/pipelines/parse-pipeline';
import type {
  ExecutionState,
  PipelineExecutionInitiator,
} from '@canopy/execution-engine/types/pipeline';
import { APP_ADVISOR_BOT_ID } from '@canopy/protocol/chat-targets';
import * as paths from '../../lib/paths';
import * as projectOwner from '../../lib/project-owner';
import { resolveHostBot } from '../../pipelines/host-task-resolution';
import {
  assertPipelineHostTargetOwner,
  assertRunPipelineTargetOwner,
} from '../../pipelines/pipeline-owner-policy';
import { isPairedRunRefusal } from '../paired-schedule-limit';
import { PHONE, savePairedDevice } from './scheduled-run-through-service';

const ACTIONS = resolve(
  __dirname,
  '../../../../../..',
  'packages/desktop-shared/resources/actions',
);
const [INPUT_VARIABLE] = Object.keys(inputsToEnv({ where: '' }));
const FROM_APP: PipelineExecutionInitiator = {
  kind: 'automation',
  automationId: 'schedule-1',
};
const FROM_PHONE: PipelineExecutionInitiator = {
  ...FROM_APP,
  pairedDeviceId: PHONE.deviceId,
};

type Fields = Readonly<Record<string, unknown>>;

export function registerPairedScheduleLimitSuite(): void {
  const posix = process.platform === 'win32' ? describe.skip : describe;
  posix("the projects a paired device's scheduled run may use", () => {
    const DATA_DIR = brandEnvName('DATA_DIR');
    let ownDataDir: string | undefined;
    let root: string;
    let made: string[];

    beforeEach(async () => {
      root = await savePairedDevice(['ws-approved']);
      ownDataDir = process.env[DATA_DIR];
      process.env[DATA_DIR] = root;
      jest.spyOn(paths, 'getDataDir').mockReturnValue(root);
      jest
        .spyOn(projectOwner, 'decideSameOwnerAccess')
        .mockResolvedValue({ kind: 'allowed' });
      made = [];
      await mkdir(join(root, 'pipeline-executions'));
    });
    afterEach(async () => {
      jest.restoreAllMocks();
      if (ownDataDir === undefined) delete process.env[DATA_DIR];
      else process.env[DATA_DIR] = ownDataDir;
      await rm(root, { recursive: true, force: true });
    });

    const runtime = (): ExecutionRuntime => ({
      isModelBlockedByOrgPolicy: () => Promise.resolve(false),
      isOrgModelPolicyActive: () => Promise.resolve(false),
      executionsDir: join(root, 'pipeline-executions'),
      tempRootDir: join(root, 'temp'),
      bundledActionsDir: ACTIONS,
      getProjectActionsDir: (repoPath) => join(repoPath, 'actions'),
      getProjectPipelinesDir: (repoPath) => join(repoPath, 'pipelines'),
      pairedDeviceProjects: savedPairedDeviceProjects(root),
      pipelineOwnership: {
        authorizeTarget: assertRunPipelineTargetOwner,
        readAgentAuthor: () => undefined,
      },
      resolvePipelineTarget: ({ requested }) => {
        if (requested.scope !== 'worktree')
          throw new Error(`Unexpected ${requested.scope}`);
        const { workspace_id: projectId, worktree } = requested;
        made.push(projectId);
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
      pipelineHostActions: {
        run: async (request, caller) => {
          if (request.action !== 'create-worktree')
            throw new Error(`Unexpected ${request.action}`);
          const { projectId } = request.inputs;
          await assertPipelineHostTargetOwner(caller, {
            kind: 'project',
            projectId,
            workspaceType: 'single-repo',
          });
          made.push(projectId);
          return { status: 'success', outputs: {} };
        },
      },
    });
    const createIn = (project: string): Fields => ({
      id: 'make',
      uses: 'builtin/create-worktree',
      with: { project_id: project },
    });
    const invoke = (pipeline: string, env?: Fields): Fields => ({
      id: 'invoke',
      uses: 'builtin/run-pipeline',
      ...(env && { env }),
      with: { pipeline },
    });
    const flow = (
      steps: readonly Fields[],
      extra: Fields = {},
      job: Fields = {},
    ): Fields => ({
      name: 'Flow',
      on: { dispatch: { inputs: { where: { type: 'string' } } } },
      jobs: { main: { ...job, steps } },
      ...extra,
    });
    const save = (name: string, content: Fields): Promise<void> =>
      writeFile(join(root, name), JSON.stringify(content));
    const run = async (
      parent: Fields,
      where: string,
      initiator: PipelineExecutionInitiator = FROM_PHONE,
    ): Promise<ExecutionState> => {
      const handle = await executePipeline(
        parsePipelineText(JSON.stringify(parent)),
        {
          cwd: root,
          pipelineId: 'parent',
          scope: 'directory',
          target: { scope: 'directory', path: root },
          inputs: { where },
          initiationSource: 'automation',
          initiator,
          runtime: runtime(),
        },
      );
      return handle.waitForCompletion();
    };
    const savedText = async (): Promise<string> => {
      const { executionsDir } = runtime();
      const files = (await readdir(executionsDir)).filter((name) =>
        name.endsWith('.json'),
      );
      return (
        await Promise.all(
          files.map((name) => readFile(join(executionsDir, name), 'utf8')),
        )
      ).join('\n');
    };

    const WHERE = '${{ inputs.where }}';
    const FROM_INPUT = `\${{ env.${INPUT_VARIABLE} }}`;
    const FROM_P = flow([createIn('${{ env.P }}')]);
    interface ChildCase {
      readonly from: string;
      readonly parent: (where: string) => Fields;
      readonly child: Fields;
      readonly grandchild?: Fields;
    }
    const CASES: readonly ChildCase[] = [
      {
        from: 'a step variable',
        parent: () => flow([invoke('child.json', { P: WHERE })]),
        child: FROM_P,
      },
      {
        from: 'a job variable',
        parent: () => flow([invoke('child.json')], {}, { env: { P: WHERE } }),
        child: FROM_P,
      },
      {
        from: 'a workflow variable',
        parent: (where) => flow([invoke('child.json')], { env: { P: where } }),
        child: FROM_P,
      },
      {
        from: 'an input',
        parent: () => flow([invoke('child.json')]),
        child: flow([createIn(FROM_INPUT)]),
      },
      {
        from: 'an input, for the task it runs in',
        parent: () => flow([invoke('child.json')]),
        child: flow([
          {
            ...invoke('grandchild.json'),
            target: {
              scope: 'worktree',
              workspace_id: FROM_INPUT,
              worktree: { id: 'task' },
            },
          },
        ]),
        grandchild: flow([{ id: 'list', run: 'ls' }]),
      },
      {
        from: 'a step variable, two levels down',
        parent: () => flow([invoke('child.json', { P: WHERE })]),
        child: flow([invoke('grandchild.json')]),
        grandchild: FROM_P,
      },
    ];

    it.each(CASES)(
      'checks the project a child workflow gets from $from',
      async ({ parent, child, grandchild }) => {
        await save('child.json', child);
        if (grandchild) await save('grandchild.json', grandchild);
        const used = async (
          where: string,
          initiator?: PipelineExecutionInitiator,
        ): Promise<{ status: string; projects: string[] }> => {
          made = [];
          const { status } = await run(parent(where), where, initiator);
          return { status, projects: [...new Set(made)] };
        };
        expect(await used('ws-private')).toEqual({
          status: 'failure',
          projects: [],
        });
        expect(await savedText()).toContain(PAIRED_SCHEDULE_PROJECT_MESSAGE);
        expect(await used('ws-approved')).toEqual({
          status: 'success',
          projects: ['ws-approved'],
        });
        expect(await used('ws-private', FROM_APP)).toEqual({
          status: 'success',
          projects: ['ws-private'],
        });
      },
      60_000,
    );

    it('resumes only an agent session that the run started', async () => {
      await save(
        'child.json',
        flow([
          {
            id: 'again',
            uses: 'builtin/agent-resume',
            with: { session_id: FROM_INPUT, prompt: 'hi' },
          },
        ]),
      );
      const parent = await run(flow([invoke('child.json')]), 'other-session');
      expect(parent.status).toBe('failure');
      expect(await savedText()).toContain(PAIRED_SCHEDULE_UNREADABLE_MESSAGE);

      const { id } = await run(flow([{ id: 'ask', run: 'ls' }]), '');
      const { executionsDir } = runtime();
      const file = join(executionsDir, `${id}.json`);
      const state = JSON.parse(await readFile(file, 'utf8')) as ExecutionState;
      const step = state.job_definitions.main?.steps[0];
      const result = state.jobs.main?.steps.ask;
      if (!step || !result) throw new Error('The run saved no step.');
      delete step.run;
      step.uses = 'builtin/agent-prompt';
      result.outputs = { session_id: 'own-session' };
      await writeFile(file, JSON.stringify(state));
      const refusal = (
        sessionId: string,
        initiator = FROM_PHONE,
      ): Promise<string | null> =>
        pairedSessionRefusal(
          { executionId: id, initiator, runtime: runtime() },
          sessionId,
        );
      expect(await refusal('own-session')).toBeNull();
      expect(await refusal('other-session')).toBe(
        PAIRED_SCHEDULE_UNREADABLE_MESSAGE,
      );
      expect(await refusal('other-session', FROM_APP)).toBeNull();
    }, 60_000);

    it('checks it again after a resume and a retry', async () => {
      await save(
        'child.json',
        flow([
          {
            id: 'hold',
            run: `printf '%s=true\\n' '${brandEnvName('PAUSE')}' >> "$PIPELINE_OUTPUT"`,
          },
          createIn('${{ env.P }}'),
        ]),
      );
      const paused = await run(
        flow([invoke('child.json', { P: WHERE })]),
        'ws-private',
      );
      expect(paused.status).toBe('paused');
      const options = {
        cwd: root,
        runtime: runtime(),
        initiator: { kind: 'user' as const },
      };
      const resumed = await (
        await resumePipeline(paused.id, options)
      ).waitForCompletion();
      expect(resumed.status).toBe('failure');
      const retried = await (
        await retryPipelineExecution(paused.id, options)
      ).waitForCompletion();
      expect(retried.initiator).toEqual(FROM_PHONE);
      expect(made).toEqual([]);
      expect(await savedText()).toContain(PAIRED_SCHEDULE_PROJECT_MESSAGE);
    }, 60_000);

    it('knows a refused run from another failure, here or from core-daemon', () => {
      const message = PAIRED_SCHEDULE_PROJECT_MESSAGE;
      const answered = pipelinePairedDeviceRefusedError(message);
      expect(answered.message).toBe(message);
      expect(isPairedRunRefusal(answered)).toBe(true);
      expect(isPairedRunRefusal(new PairedRunRefusedError(message))).toBe(true);
      expect(
        isPairedRunRefusal(pipelineControlFailedError(new Error(message))),
      ).toBe(false);
      expect(isPairedRunRefusal(new Error(message))).toBe(false);
    });

    it('checks the task a child workflow runs in, and any Bot', async () => {
      const target = {
        scope: 'worktree',
        workspace_id: 'ws-private',
        worktree_id: 'task',
      } as const;
      const at = (
        workspaceId: string,
        initiator?: PipelineExecutionInitiator,
      ): Promise<void> =>
        assertRunPipelineTargetOwner({
          executionContext: 'personal',
          initiator,
          target: { ...target, workspace_id: workspaceId },
        });
      await expect(at('ws-private', FROM_PHONE)).rejects.toThrow(
        PAIRED_SCHEDULE_PROJECT_MESSAGE,
      );
      await expect(at('ws-approved', FROM_PHONE)).resolves.toBeUndefined();
      await expect(at('ws-private')).resolves.toBeUndefined();
      await expect(
        resolveHostBot(APP_ADVISOR_BOT_ID, {
          executionId: 'run',
          jobId: 'job',
          stepId: 'step',
          attempt: 1,
          iteration: 0,
          idempotencyKey: 'key',
          initiator: FROM_PHONE,
        }),
      ).rejects.toThrow(PAIRED_SCHEDULE_PROJECT_MESSAGE);
    });
  });
}
