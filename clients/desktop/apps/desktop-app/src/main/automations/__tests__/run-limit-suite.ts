import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { flushDirectory } from '@canopy/core-platform/directory-flush';
import { scheduleWaitLabel } from '@canopy/desktop-shared/lib/automation-memory-hold';
import {
  AutomationScheduler,
  type AutomationExecuteAnswer,
} from '@canopy/core-runtime/node/automation/scheduler';
import { AutomationStore } from '@canopy/core-runtime/node/automation/module';
import type {
  AutomationAction,
  ScheduledActivity,
  ScheduledActivityRun,
} from '@canopy/desktop-shared/types';
import type { ExecutionHandle } from '@canopy/execution-engine/node/pipelines/executor';
import { parsePipelineText } from '@canopy/execution-engine/pipelines/parse-pipeline';
import type {
  ExecutionState,
  Pipeline,
} from '@canopy/execution-engine/types/pipeline';
import {
  GOLDEN_WORKSPACE_ID,
  GOLDEN_WORKTREE_ID,
  type GoldenWorld,
} from '../../__tests__/pipeline-golden/world';
import * as botResume from '../../bots/bot-usage-auto-resume';
import { getExecutionAccounting } from '../../execution-accounting';
import * as storeRoute from '../../lib/daemon-automation-store-route';
import { getDataDir } from '../../lib/paths';
import {
  getPerformanceLimits,
  updatePerformanceLimits,
} from '../../lib/performance-limits';
import { registerWorkspaceTypes } from '../../lib/workspace-registry';
import * as registry from '../../pipelines/pipeline-execution-registry';
import { startPipelineExecutionFromMain } from '../../pipelines/pipeline-handlers';
import * as dispatch from '../../pipelines/pipeline-worker-dispatch';
import { saveOwnedChatPipeline } from '../chat-automation-conversion';
import { updateAutomationFromForm } from '../chat-automation-save';
import * as schedules from '../service';

const LIMIT = 5;
const CHAT = 'golden-run-limit-chat';
const COWORK = 'golden-run-limit-cowork';
const HOUR = 60 * 60_000;
const NEVER_TICKS = HOUR;
const FAST_TICKS = 25;
const REFUSED = /already running 5 workflow executions/;
const WORKFLOW_YAML = [
  'pipeline:',
  '  name: Golden run limit',
  '  scope: global',
  '  on: dispatch',
  '  jobs:',
  '    run:',
  '      steps:',
  '        - run: echo limited',
  '',
].join('\n');

interface Start {
  readonly scheduleId: string | undefined;
  readonly jobs: string;
}

interface HeldRun {
  readonly scheduleId?: string | undefined;
  readonly handle: ExecutionHandle;
  readonly end: () => void;
}

const ago = (hours: number): string =>
  new Date(Date.now() - hours * HOUR).toISOString();

const pause = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

async function until(
  what: string,
  done: () => Promise<boolean> | boolean,
): Promise<void> {
  const deadline = Date.now() + 8_000;
  while (!(await done())) {
    if (Date.now() > deadline) throw new Error(`Still waiting: ${what}`);
    await pause(20);
  }
}

function heldRun(id: string, pipeline: Pipeline, scheduleId?: string): HeldRun {
  const state = {
    version: 10,
    id,
    status: 'running',
    jobs: {},
    pipeline_id: 'golden-run-limit',
    pipeline_snapshot: pipeline,
    started_at: new Date().toISOString(),
    cwd: '',
    env: {},
    inputs: {},
    job_definitions: {},
    job_groups: {},
    pending_pauses: [],
    status_reasons: [],
  } as unknown as ExecutionState;
  let end = (): void => undefined;
  const ended = new Promise<ExecutionState>((resolve) => {
    end = (): void => resolve(state);
  });
  return {
    scheduleId,
    handle: {
      id,
      getState: () => state,
      waitForCompletion: () => ended,
      cancel: () => {
        end();
        return ended;
      },
    },
    end: () => end(),
  };
}

export function registerRunLimitSuite(
  goldenWorld: () => GoldenWorld,
  setBotsExperiment: (on: boolean | undefined) => void,
): void {
  describe('the most workflow runs at once', () => {
    const pipeline = parsePipelineText(WORKFLOW_YAML);
    const starts: Start[] = [];
    const running: HeldRun[] = [];
    const made: string[] = [];
    const initialLimits = getPerformanceLimits();
    let service: schedules.AutomationsService;
    let pass: storeRoute.AutomationDuePass | null = null;
    let presenceChanged = (): void => undefined;
    let scheduler: AutomationScheduler | undefined;
    let counter = 0;
    let mostAtOnce = 0;
    let byHand: string | undefined;

    const setLimit = (maxActivePipelineExecutions: number | null): void =>
      updatePerformanceLimits({
        ...initialLimits,
        maxActivePipelineExecutions,
      });
    const taken = (): number => {
      const { active, pending } =
        getExecutionAccounting().familyStatus().pipeline;
      return active + pending;
    };
    const occupy = (count: number): void => {
      for (let index = 0; index < count; index += 1) {
        const run = heldRun(`golden-taken-${(counter += 1)}`, pipeline);
        registry.reserveExecution(run.handle.id);
        registry.trackExecution(run.handle);
        running.push(run);
      }
    };
    const endOne = (): void => running.shift()?.end();
    const finishRunOf = async (id: string): Promise<void> => {
      const run = running.find(({ scheduleId }) => scheduleId === id);
      if (!run) throw new Error(`Schedule ${id} has no run.`);
      running.splice(running.indexOf(run), 1);
      run.end();
      await service.settleWorkflowRun(run.handle.id, {
        ...run.handle.getState(),
        status: 'success',
        completed_at: new Date().toISOString(),
      });
      expect((await runsOf(id)).map(({ status }) => status)).toEqual([
        'success',
      ]);
    };
    const endAll = (): void => {
      for (const run of running.splice(0)) run.end();
    };
    const startByHand = async (
      executionId?: string,
      executionReservationClaimed = false,
    ): ReturnType<typeof startPipelineExecutionFromMain> => {
      byHand ??= await goldenWorld().saveUserPipeline(
        WORKFLOW_YAML,
        'run-limit-by-hand',
      );
      return startPipelineExecutionFromMain({
        pipeline,
        getWindow: () => null,
        executionReservationClaimed,
        options: {
          pipelineId: byHand,
          scope: 'global',
          initiationSource: 'user',
          executionContext: 'personal',
          ...(executionId === undefined ? {} : { executionId }),
        },
      });
    };

    const openApp = async (): Promise<void> => {
      service = new schedules.AutomationsService();
      service.configure({
        getMainWindow: () => null,
        ensureAppAdvisorWindow: () =>
          Promise.reject(new Error('No window in this golden.')),
        sendAppAdvisorWindowCommand: () => undefined,
      });
      await service.start();
    };
    const startCoreDaemon = (tickMs: number): void => {
      scheduler = new AutomationScheduler(
        new AutomationStore(
          getDataDir(),
          flushDirectory,
          process.platform === 'win32',
        ),
        {
          presence: (): 'attached' | 'detached' =>
            pass ? 'attached' : 'detached',
          onPresenceChange: (listener): (() => void) => {
            presenceChanged = listener;
            return (): void => {
              presenceChanged = (): void => undefined;
            };
          },
          execute: (request): Promise<AutomationExecuteAnswer> =>
            pass
              ? pass(request)
              : Promise.reject(new Error('The app is closed.')),
        },
        { tickMs },
      );
      scheduler.start();
    };
    const stopCoreDaemon = (): void => {
      scheduler?.stop();
      scheduler = undefined;
    };

    const stored = async (id: string): Promise<ScheduledActivity> => {
      const file = await service['ensureFile']();
      const activity = file.activities.find((entry) => entry.id === id);
      if (!activity) throw new Error(`Schedule ${id} is gone.`);
      return activity;
    };
    const runsOf = async (id: string): Promise<ScheduledActivityRun[]> =>
      (await service.list()).recentRuns.filter(
        ({ activityId }) => activityId === id,
      );
    const save = async (
      id: string,
      change: (activity: ScheduledActivity) => void,
    ): Promise<void> => {
      const file = await service['ensureFile']();
      change(await stored(id));
      await service['persistAndNotify'](file);
    };
    const create = async (
      action: AutomationAction,
      ifCommand?: string,
    ): Promise<string> => {
      const created = await service.create({
        name: 'Golden run limit schedule',
        schedule: { kind: 'cron', expression: '0 9 1 1 *', timezone: 'local' },
        action,
        enabled: false,
        executionContext: 'personal',
        ...(ifCommand === undefined ? {} : { ifCommand }),
      });
      if (!created.ok || !created.activity)
        throw new Error(`Not created: ${JSON.stringify(created)}`);
      made.push(created.activity.id);
      return created.activity.id;
    };
    const due = (id: string, at: string, repeats = false): Promise<void> =>
      save(id, (activity) => {
        if (!repeats)
          activity.schedule = {
            kind: 'one_time',
            runAt: at,
            timezone: 'local',
          };
        activity.enabled = true;
        activity.nextRunAt = at;
        activity.executionContext = 'personal';
        delete activity.targetRequirement;
      });
    const workflow = async (
      at: string,
      options: { repeats?: boolean; ifCommand?: string } = {},
    ): Promise<string> => {
      const id = await create(
        {
          type: 'worktree_pipeline',
          target: { kind: 'global' },
          pipelineId: await goldenWorld().saveUserPipeline(
            WORKFLOW_YAML,
            `run-limit-${(counter += 1)}`,
          ),
          pipelineSource: 'user',
          inputs: {},
        },
        options.ifCommand,
      );
      await due(id, at, options.repeats);
      return id;
    };
    const newChat = (prompt: string): AutomationAction => ({
      type: 'worktree_prompt',
      workspaceId: GOLDEN_WORKSPACE_ID,
      prompt,
    });
    const inChat = (
      workspaceId = GOLDEN_WORKSPACE_ID,
      worktreeId = GOLDEN_WORKTREE_ID,
    ): AutomationAction => ({
      type: 'worktree_session_prompt',
      workspaceId,
      worktreeId,
      chatId: CHAT,
      prompt: 'Look again',
      inputMode: 'typed',
    });
    const message = async (at: string, action = inChat()): Promise<string> => {
      const id = await create(newChat('Look again'));
      await save(id, (activity) => {
        activity.action = action;
        activity.executionContext = 'personal';
      });
      const converted = await service.replaceWithOwnedPipeline(id, (fresh) =>
        saveOwnedChatPipeline(fresh),
      );
      if (!converted.ok)
        throw new Error(`Not converted: ${JSON.stringify(converted)}`);
      await due(id, at);
      return id;
    };

    const startsOf = (id: string): number =>
      starts.filter(({ scheduleId }) => scheduleId === id).length;
    const checked = async (): Promise<void> => {
      const { activities } = await service['ensureFile']();
      await until('a finished check', async () => {
        const answer = await pass?.({
          activityIds: activities.map(({ id }) => id),
          revision: service['storeRevision'] ?? null,
        });
        return answer?.status === 'done';
      });
      await pause(200);
      await until('every start', () => service['liveRuns'].size === 0);
    };
    const expectWaiting = async (id: string): Promise<void> => {
      await checked();
      const activity = await stored(id);
      const { enabled, nextRunAt, failureCount } = activity;
      expect({
        label: scheduleWaitLabel(activity),
        starts: startsOf(id),
        runs: (await runsOf(id)).map(({ status, error }) => [status, error]),
        enabled,
        due: nextRunAt !== undefined && Date.parse(nextRunAt) <= Date.now(),
        failureCount,
      }).toEqual({
        label: 'Waiting for other workflows to finish',
        starts: 0,
        runs: [],
        enabled: true,
        due: true,
        failureCount: 0,
      });
    };
    const expectRunOnce = async (id: string): Promise<void> => {
      await until('the start', () => startsOf(id) > 0);
      await checked();
      await checked();
      expect(startsOf(id)).toBe(1);
      expect(await runsOf(id)).toHaveLength(1);
      expect((await runsOf(id))[0]?.status).not.toBe('failure');
    };
    const expectSentOnce = async (id: string): Promise<void> => {
      await checked();
      await checked();
      expect(startsOf(id)).toBe(1);
    };
    const expectNeverRun = async (id: string): Promise<void> => {
      await checked();
      await checked();
      expect(startsOf(id)).toBe(0);
    };

    beforeAll(() => {
      const root = join(goldenWorld().dataDir, 'workspaces');
      const index = join(root, 'index.json');
      const read = JSON.parse(readFileSync(index, 'utf8')) as {
        workspaces: object[];
      };
      read.workspaces.push({
        id: COWORK,
        name: 'Golden cowork',
        type: 'cowork',
        color: '#38BDF8',
        collapsed: false,
        order: 1,
      });
      writeFileSync(index, JSON.stringify(read));
      mkdirSync(join(root, COWORK), { recursive: true });
      writeFileSync(
        join(root, COWORK, 'workspace.json'),
        JSON.stringify({ version: 1, type: 'cowork', repos: [] }),
      );
    });

    beforeEach(async () => {
      registerWorkspaceTypes(
        new Map([
          [GOLDEN_WORKSPACE_ID, 'single-repo'],
          [COWORK, 'cowork'],
        ]),
      );
      starts.length = 0;
      mostAtOnce = 0;
      setLimit(LIMIT);
      jest
        .spyOn(storeRoute, 'serveAutomationDuePasses')
        .mockImplementation((next) => {
          pass = next;
          presenceChanged();
        });
      jest
        .spyOn(schedules, 'getAutomationsService')
        .mockImplementation(() => service);
      jest
        .spyOn(botResume, 'reconcileBotUsageAutoResume')
        .mockResolvedValue(false);
      jest
        .spyOn(dispatch, 'startPipelineThroughLocalWorker')
        .mockImplementation((started, { executionId, initiator }) => {
          const scheduleId =
            initiator?.kind === 'automation'
              ? initiator.automationId
              : undefined;
          starts.push({
            scheduleId,
            jobs: JSON.stringify(started.jobs),
          });
          const run = heldRun(executionId, started, scheduleId);
          running.push(run);
          mostAtOnce = Math.max(mostAtOnce, running.length);
          return Promise.resolve(run.handle);
        });
      await openApp();
    });

    afterEach(async () => {
      stopCoreDaemon();
      setLimit(null);
      endAll();
      await pause(50);
      endAll();
      for (const id of made.splice(0)) {
        const file = await service['ensureFile']();
        file.recentRuns = file.recentRuns.filter(
          ({ activityId }) => activityId !== id,
        );
        await service['persistAndNotify'](file);
        await service.delete({ id });
      }
      await service.dispose();
      setBotsExperiment(undefined);
      updatePerformanceLimits(initialLimits);
      jest.restoreAllMocks();
      schedules.getAutomationsService()['discardLiveState']();
    });

    it('starts a fifth workflow by hand while four run, and refuses a sixth', async () => {
      occupy(LIMIT - 1);
      expect(await startByHand()).not.toHaveProperty('error');
      expect(taken()).toBe(LIMIT);
      expect(await startByHand()).toMatchObject({
        success: false,
        error: expect.stringMatching(REFUSED) as unknown,
        errorCode: 'workflow_limit',
      });
      expect(taken()).toBe(LIMIT);
    });

    it('runs five of seven schedules due together, then the other two as places free, in due order', async () => {
      const ids: string[] = [];
      for (const hours of [1, 7, 3, 5, 2, 6, 4])
        ids[7 - hours] = await workflow(ago(hours), {
          repeats: hours % 2 === 0,
        });
      startCoreDaemon(NEVER_TICKS);
      await until('five starts', () => starts.length >= LIMIT);
      await checked();
      const scheduled = (): (string | undefined)[] =>
        starts.map(({ scheduleId }) => scheduleId);
      expect(scheduled().sort()).toEqual(ids.slice(0, LIMIT).sort());
      const [sixth = '', seventh = ''] = ids.slice(LIMIT);
      await expectWaiting(sixth);
      await expectWaiting(seventh);
      endOne();
      await until('the sixth', () => startsOf(sixth) === 1);
      await expectWaiting(seventh);
      endOne();
      for (const id of ids) await expectRunOnce(id);
      expect(mostAtOnce).toBe(LIMIT);
      expect(taken()).toBe(LIMIT);
    });

    it.each(['not reserved', 'already reserved'])(
      'runs exactly five of seven workflows started at the same moment, %s',
      async (kind) => {
        const claimed = kind === 'already reserved';
        const ids = Array.from(
          { length: 7 },
          () => `golden-together-${(counter += 1)}`,
        );
        if (claimed) ids.forEach((id) => registry.reserveExecution(id));
        const results = await Promise.all(
          ids.map((id) => startByHand(id, claimed)),
        );
        for (const id of ids) registry.releaseExecutionReservation(id);
        expect(
          results.map((result) => (result.success ? '' : result.errorCode)),
        ).toEqual([
          ...Array<string>(LIMIT).fill(''),
          ...Array<string>(2).fill('workflow_limit'),
        ]);
        expect(mostAtOnce).toBe(LIMIT);
        expect(taken()).toBe(LIMIT);
      },
    );

    it('takes one place while a start is under way, by hand or by a schedule', async () => {
      const seen: number[] = [];
      const start = jest
        .mocked(dispatch.startPipelineThroughLocalWorker)
        .getMockImplementation();
      jest
        .mocked(dispatch.startPipelineThroughLocalWorker)
        .mockImplementation(async (...args) => {
          seen.push(taken());
          if (!start) throw new Error('No start.');
          return start(...args);
        });
      expect(await startByHand()).toMatchObject({ success: true });
      const id = await workflow(ago(1));
      startCoreDaemon(NEVER_TICKS);
      await expectRunOnce(id);
      expect(seen).toEqual([1, 2]);
      expect(taken()).toBe(2);
    });

    it('sends a one-time message due at a full limit once, and keeps its schedule on until then', async () => {
      occupy(LIMIT);
      const id = await message(ago(1));
      startCoreDaemon(FAST_TICKS);
      await expectWaiting(id);
      endOne();
      await expectRunOnce(id);
      expect(starts[0]?.jobs).toContain('Look again');
      expect(await stored(id)).toMatchObject({ enabled: false });
      expect(scheduleWaitLabel(await stored(id))).toBeUndefined();
      expect(await stored(id)).not.toHaveProperty('workflowLimitWait');
    });

    it('runs an overdue schedule once when Run now is pressed before the first check after a restart', async () => {
      for (const repeats of [false, true]) {
        const id = await workflow(ago(1), { repeats });
        await service.dispose();
        await openApp();
        expect(await service.runNow({ id })).toMatchObject({ ok: true });
        await expectRunOnce(id);
      }
    });

    it('refuses Run now before the first check after a restart at a full limit, and keeps the schedule due', async () => {
      const id = await message(ago(1));
      await service.dispose();
      await openApp();
      occupy(LIMIT);
      expect(await service.runNow({ id })).toEqual({
        ok: false,
        error: expect.stringMatching(REFUSED) as unknown,
      });
      await expectWaiting(id);
      endOne();
      await expectRunOnce(id);
    });

    it('starts a waiting schedule when the person raises the limit', async () => {
      occupy(LIMIT);
      const id = await workflow(ago(1));
      startCoreDaemon(NEVER_TICKS);
      await expectWaiting(id);
      setLimit(LIMIT + 1);
      await expectRunOnce(id);
    });

    it.each(['turned off', 'deleted'])(
      'never runs a schedule %s while it waits',
      async (what) => {
        occupy(LIMIT);
        const id = await message(ago(1));
        startCoreDaemon(FAST_TICKS);
        await expectWaiting(id);
        if (what === 'deleted') {
          expect(await service.delete({ id })).toMatchObject({ ok: true });
          made.splice(made.indexOf(id), 1);
        } else
          expect(await service.update({ id, enabled: false })).toMatchObject({
            ok: true,
          });
        endAll();
        await expectNeverRun(id);
      },
    );

    it('sends the words a waiting message was changed to', async () => {
      occupy(LIMIT);
      const id = await message(ago(1), newChat('Look again'));
      startCoreDaemon(NEVER_TICKS);
      await expectWaiting(id);
      expect(
        await updateAutomationFromForm(
          { id, action: newChat('Look at the tests') },
          service,
        ),
      ).not.toHaveProperty('error');
      await expectWaiting(id);
      endAll();
      await expectRunOnce(id);
      expect(starts[0]?.jobs).toContain('Look at the tests');
      expect(starts[0]?.jobs).not.toContain('Look again');
    });

    it.each(['core-daemon restarts', 'the app quits and opens again'])(
      'runs a waiting schedule once after %s',
      async (what) => {
        occupy(LIMIT);
        const sent = await message(ago(2));
        const repeats = await workflow(ago(1), { repeats: true });
        startCoreDaemon(FAST_TICKS);
        await expectWaiting(sent);
        await expectWaiting(repeats);
        if (what === 'core-daemon restarts') {
          stopCoreDaemon();
          startCoreDaemon(FAST_TICKS);
        } else {
          await service.dispose();
          expect(pass).toBeNull();
          endAll();
          await pause(200);
          expect(starts).toEqual([]);
          occupy(LIMIT);
          await openApp();
        }
        await expectWaiting(sent);
        await expectWaiting(repeats);
        endAll();
        await expectRunOnce(sent);
        await expectRunOnce(repeats);
      },
    );

    it.each(['starts badly', 'is skipped by its condition'])(
      'gives the place of a schedule that %s to the one waiting next',
      async (what) => {
        occupy(LIMIT - 1);
        const skipped = what === 'is skipped by its condition';
        const first = await workflow(
          ago(2),
          skipped ? { ifCommand: 'exit 1' } : {},
        );
        const next = await workflow(ago(1));
        if (!skipped)
          jest
            .mocked(dispatch.startPipelineThroughLocalWorker)
            .mockRejectedValueOnce(new Error('The worker did not start.'));
        startCoreDaemon(NEVER_TICKS);
        await expectRunOnce(next);
        expect((await runsOf(first)).map(({ status }) => status)).toEqual([
          skipped ? 'skipped' : 'failure',
        ]);
        expect(startsOf(first)).toBe(0);
        expect(taken()).toBe(LIMIT);
      },
    );

    it('refuses Run now for a waiting schedule at a full limit, and still runs it once', async () => {
      occupy(LIMIT);
      const id = await message(ago(1));
      startCoreDaemon(FAST_TICKS);
      await expectWaiting(id);
      expect(await service.runNow({ id })).toEqual({
        ok: false,
        error: expect.stringMatching(REFUSED) as unknown,
      });
      await expectWaiting(id);
      endOne();
      await expectRunOnce(id);
    });

    it('sends a waiting message once when Run now takes the free place first', async () => {
      occupy(LIMIT);
      const id = await message(ago(1));
      startCoreDaemon(NEVER_TICKS);
      await expectWaiting(id);
      endOne();
      const pressed = service.runNow({ id });
      await Promise.all([pressed, checked()]);
      await expectRunOnce(id);
    });

    it.each(['before a place is free', 'after the message was sent'])(
      'sends a waiting message once when Run now is pressed %s',
      async (when) => {
        occupy(LIMIT);
        const id = await message(ago(1));
        startCoreDaemon(NEVER_TICKS);
        await expectWaiting(id);
        const pressed =
          when === 'before a place is free'
            ? service.runNow({ id })
            : undefined;
        endAll();
        if (!pressed)
          await until('the started run', async () =>
            (await runsOf(id)).some(
              ({ result }) => result?.pipelineExecutionId !== undefined,
            ),
          );
        await Promise.all([pressed ?? service.runNow({ id }), checked()]);
        await until('the start', () => startsOf(id) > 0);
        await expectSentOnce(id);
      },
    );

    it('refuses Run now while a one-time message is being sent, and sends it again once that has ended', async () => {
      const id = await message(ago(1));
      startCoreDaemon(NEVER_TICKS);
      await expectRunOnce(id);
      expect(await service.runNow({ id })).toEqual({
        ok: false,
        error: 'Activity is already running.',
      });
      await finishRunOf(id);
      expect(await service.runNow({ id })).toMatchObject({ ok: true });
      expect(startsOf(id)).toBe(2);
    });

    it.each(['has finished', 'is still going'])(
      'sends a due message once when Run now comes before any check and its run %s at the next one',
      async (then) => {
        const id = await message(ago(1));
        expect(await service.runNow({ id })).toMatchObject({ ok: true });
        expect(startsOf(id)).toBe(1);
        if (then === 'has finished') await finishRunOf(id);
        startCoreDaemon(NEVER_TICKS);
        await expectSentOnce(id);
      },
    );

    it('keeps the next run of a repeating schedule when Run now is pressed before it is due', async () => {
      const id = await workflow(ago(-1), { repeats: true });
      const { nextRunAt } = await stored(id);
      expect(await service.runNow({ id })).toMatchObject({ ok: true });
      startCoreDaemon(NEVER_TICKS);
      await checked();
      expect(startsOf(id)).toBe(1);
      expect(await stored(id)).toMatchObject({ enabled: true, nextRunAt });
      await due(id, ago(1), true);
      await checked();
      await checked();
      expect(startsOf(id)).toBe(2);
      expect((await stored(id)).enabled).toBe(true);
    });

    it('still sends a due message once when Run now finds no place before any check', async () => {
      occupy(LIMIT);
      const id = await message(ago(1));
      await service.runNow({ id });
      expect(startsOf(id)).toBe(0);
      startCoreDaemon(NEVER_TICKS);
      await checked();
      endAll();
      await expectSentOnce(id);
    });
  });
}
