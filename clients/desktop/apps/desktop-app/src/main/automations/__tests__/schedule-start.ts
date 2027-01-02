import type {
  ApprovalMode,
  AutomationAction,
  ScheduledActivity,
} from '@canopy/desktop-shared/types';
import { DEFAULT_PREFERENCES } from '@canopy/desktop-shared/node/preferences/defaults';
import type { PipelineAgentAuthor } from '@canopy/execution-engine/types/pipeline';
import {
  projectIdForCustomBotId,
  type BotId,
} from '@canopy/protocol/chat-targets';
import * as projectPort from '../../agent-actions/desktop-project-bot-port';
import * as overrides from '../../agent-messaging/turn-override';
import * as models from '../../agents/agent-default-model';
import * as chatWork from '../../canopy-runtime/daemon-chat-work';
import * as prompts from '../../lib/configured-prompt-resolution';
import * as store from '../../lib/daemon-automation-store-route';
import * as preferences from '../../lib/preferences-store';
import * as projectOwner from '../../lib/project-owner';
import * as plugins from '../../plugins/global-plugin-overlay';
import * as pipelines from '../../pipelines/pipeline-handlers';
import * as installs from '../../pipelines/pipeline-install-intents';
import * as background from '../../services/background-execution-context';
import * as chats from '../../services/chat-service';
import { whenRollbackDisabledLoaded } from '../schedule-fail-closed-hold';
import { notePersonCreated } from '../schedule-person-author';
import * as serviceModule from '../service';

const AT = '2026-12-26T09:00:00.000Z';
const SCHEDULE_ID = 'schedule-1';

export type Maker =
  | 'a person'
  | 'a person on 1.36.1'
  | 'a person on 1.36.1, changed by an agent'
  | 'an agent'
  | 'a Bot'
  | 'a Bot on an older version'
  | 'a Bot, changed by an agent'
  | 'nobody on record';
export type Starter =
  | 'on time'
  | 'by a person'
  | 'by an agent'
  | 'by a Bot'
  | 'by an agent with no record';

const authorIn = (projectId: string, bots: readonly BotId[]): unknown => ({
  chat: { projectId, worktreeId: 'author-task', chatId: 'author-chat' },
  recordedAt: AT,
  botModeOrigins: bots,
  starterRecorded: true,
});

function madeBy(
  maker: Maker,
  action: AutomationAction,
  bot: BotId,
): ScheduledActivity {
  const schedule: ScheduledActivity = {
    version: 1,
    id: SCHEDULE_ID,
    name: 'Morning report',
    enabled: true,
    executionContext: 'personal',
    schedule: { kind: 'one_time', runAt: AT, timezone: 'local' },
    action,
    targetRequirement: { contexts: ['app_advisor'] },
    createdAt: AT,
    updatedAt: AT,
    failureCount: 0,
  };
  switch (maker) {
    case 'a person':
      notePersonCreated(schedule, { personEditor: true });
      return schedule;
    case 'a person on 1.36.1':
    case 'a person on 1.36.1, changed by an agent':
      return {
        ...schedule,
        workflowProvenance: {
          events: [
            {
              change: 'created',
              actor: { kind: 'person' },
              via: 'desktop',
              at: AT,
            },
            {
              change: 'schedule_changed',
              actor: { kind: 'system', reason: 'conversion' },
              via: 'desktop',
              at: AT,
            },
            ...(maker === 'a person on 1.36.1, changed by an agent'
              ? [
                  {
                    change: 'schedule_changed' as const,
                    actor: {
                      kind: 'agent' as const,
                      chat: {
                        projectId: 'author-project',
                        worktreeId: 'author-task',
                        chatId: 'author-chat',
                      },
                    },
                    via: 'agent_tool' as const,
                    at: AT,
                  },
                ]
              : []),
          ],
        },
      };
    case 'an agent':
      return {
        ...schedule,
        agentAuthor: authorIn('author-project', []) as PipelineAgentAuthor,
      };
    case 'a Bot':
    case 'a Bot, changed by an agent':
      return {
        ...schedule,
        agentAuthor: authorIn(projectIdForCustomBotId(bot), [
          bot,
        ]) as PipelineAgentAuthor,
      };
    case 'a Bot on an older version':
      return {
        ...schedule,
        agentAuthor: {
          chat: {
            projectId: projectIdForCustomBotId(bot),
            worktreeId: 'author-task',
            chatId: 'author-chat',
          },
          recordedAt: AT,
        },
      };
    case 'nobody on record':
      return schedule;
  }
}

type Dispatched = Parameters<typeof projectPort.runPipelineProjectBotAction>;

type WorkflowStart = Parameters<
  typeof pipelines.startPipelineExecutionFromMain
>[0]['options'];

export interface StartedSchedule {
  readonly workflow?: WorkflowStart;
  readonly appRestarts: () => void;
  readonly sends?: {
    readonly caller: Dispatched[1];
    readonly options: NonNullable<Dispatched[2]>;
  };
  readonly timesFired: number;
  readonly remove: () => void;
  readonly change: () => void;
}

export async function startSchedule({
  maker,
  start,
  action,
  bot,
  chat,
  projectDefault,
  pipeline = {},
  whileItSends,
  checksChatAgent,
}: {
  readonly whileItSends?: () => Promise<void>;
  readonly checksChatAgent?: true;
  readonly pipeline?: object;
  readonly maker: Maker;
  readonly start: Starter;
  readonly action: AutomationAction;
  readonly bot: BotId;
  readonly chat: Awaited<
    ReturnType<typeof chats.buildExistingTabDispatchOptions>
  >;
  readonly projectDefault: ApprovalMode | 'unreadable';
}): Promise<StartedSchedule> {
  jest.spyOn(store, 'readAutomationState').mockResolvedValue({
    state: {
      version: 1,
      updatedAt: AT,
      activities: [JSON.parse(JSON.stringify(madeBy(maker, action, bot)))],
      recentRuns: [],
    },
    revision: 'revision-1',
  } as never);
  await whenRollbackDisabledLoaded();
  const service = new serviceModule.AutomationsService();
  service.configure({ getMainWindow: () => null } as never);
  jest.spyOn(serviceModule, 'getAutomationsService').mockReturnValue(service);
  const file = await service['readFileFromDisk']();
  const [schedule] = file.activities;
  if (!schedule) throw new Error('The schedule was not read.');
  const internal = service as unknown as Record<string, () => Promise<unknown>>;
  for (const [name, answer] of [
    ['ensureFile', file],
    ['assertTargetCompatibility', undefined],
    ['authorizePromptPlugins', undefined],
    ['authorizeBackgroundRun', undefined],
    ['refuseRetiredChatSchedule', undefined],
    ['persistAndNotify', undefined],
    ['automationPipelinePackage', undefined],
    ['projectWorkflowRevision', undefined],
    ['resolvePipelineSelection', { pipeline }],
    [
      'resolveExistingWorktreeTarget',
      action.type === 'worktree_prompt' ? action.existingWorktreeId : undefined,
    ],
  ] as const)
    jest.spyOn(internal, name).mockResolvedValue(answer);
  const ends: { readonly status: string; readonly error?: string }[] = [];
  jest
    .spyOn(internal, 'completeRun')
    .mockImplementation((...args: unknown[]) => {
      ends.push(args[2] as (typeof ends)[number]);
      return Promise.resolve(file.recentRuns[0]);
    });
  jest
    .spyOn(background, 'backgroundExecutionContextEnabled')
    .mockReturnValue(true);
  jest.spyOn(chatWork, 'readDaemonBusyChats').mockResolvedValue(() => false);
  let workflow: WorkflowStart | undefined;
  jest.spyOn(internal, 'markRunAwaitingWorkflow').mockImplementation(() => {
    ends.push({ status: 'success' });
    return Promise.resolve(file.recentRuns[0]);
  });
  jest
    .spyOn(installs, 'pipelineDefinitionRecoveryRefusal')
    .mockResolvedValue(null);
  jest
    .spyOn(pipelines, 'startPipelineExecutionFromMain')
    .mockImplementation(({ options }) => {
      workflow = options;
      return Promise.resolve({
        success: true,
        data: { id: options.executionId },
      } as never);
    });
  let sends: StartedSchedule['sends'];
  jest
    .spyOn(projectPort, 'runPipelineProjectBotAction')
    .mockImplementation(async (_action, caller, options = {}) => {
      sends = { caller, options };
      await whileItSends?.();
      return {
        address: { chatId: 'chat' },
        taskCreated: false,
        input: { messageId: 'message', disposition: 'started' },
      } as never;
    });
  jest.spyOn(chats, 'buildExistingTabDispatchOptions').mockResolvedValue(chat);
  jest
    .spyOn(chats, 'assertTerminalChatAcceptsSettings')
    .mockResolvedValue(undefined);
  const picked = 'approvalMode' in action ? action.approvalMode : undefined;
  if (!checksChatAgent)
    jest.spyOn(overrides, 'resolveChatTurnOverride').mockResolvedValue({
      version: 1,
      ...(picked && { approvalMode: picked }),
    });
  jest
    .spyOn(overrides, 'resolveAutomationApprovalMode')
    .mockImplementation((_project, named) =>
      projectDefault === 'unreadable'
        ? Promise.reject(new Error('The settings cannot be read.'))
        : Promise.resolve(named ?? projectDefault),
    );
  jest
    .spyOn(overrides, 'resolveAutomationPromptPlugins')
    .mockResolvedValue(undefined);
  jest
    .spyOn(prompts, 'resolveConfiguredPrompt')
    .mockImplementation(({ prompt }) => Promise.resolve({ prompt }));
  jest
    .spyOn(plugins, 'resolveBackgroundChatPluginSelections')
    .mockResolvedValue(undefined);
  jest
    .spyOn(projectOwner, 'resolveProjectSavedOwner')
    .mockResolvedValue({ kind: 'personal' });
  jest
    .spyOn(preferences, 'readPreferencesFile')
    .mockResolvedValue(DEFAULT_PREFERENCES);
  jest.spyOn(models, 'assertAgentModelAdmission').mockResolvedValue(undefined);
  if (maker === 'a Bot, changed by an agent') {
    jest.spyOn(internal, 'writeFile').mockResolvedValue(undefined);
    const changed = await service.update(
      { id: SCHEDULE_ID, name: 'Evening report' },
      undefined,
      undefined,
      { agentAuthor: authorIn('author-project', []) as PipelineAgentAuthor },
    );
    if (!changed.ok) throw new Error(changed.error);
  }
  if (start === 'on time') {
    await service['runDueCheck']();
    for (let tries = 0; ends.length === 0 && tries < 2_000; tries += 1)
      await new Promise((resolve) => setTimeout(resolve, 10));
    await service['runDueCheck']();
  } else {
    const run = service['createRun'](schedule, AT, 'manual');
    file.recentRuns.push(run);
    jest.spyOn(internal, 'enqueueMutation').mockResolvedValue({
      ok: true,
      activityId: SCHEDULE_ID,
      runId: run.id,
      enabledIntentRevision: 0,
      releaseTarget: () => undefined,
    });
    const answer = await service.runNow(
      { id: SCHEDULE_ID },
      undefined,
      undefined,
      start === 'by a person'
        ? undefined
        : {
            agent: true,
            ...(start !== 'by an agent with no record' && {
              botModeOrigins: start === 'by a Bot' ? [bot] : [],
              starterRecorded: true,
            }),
          },
    );
    if (!answer.ok) throw new Error(answer.error);
  }
  const [end] = ends;
  if (end?.status !== 'success')
    throw new Error(end?.error ?? 'The schedule did not run.');
  return {
    ...(sends && { sends }),
    ...(workflow && { workflow }),
    appRestarts: () => {
      const next = new serviceModule.AutomationsService();
      jest
        .spyOn(
          next as unknown as { ensureFile: () => Promise<typeof file> },
          'ensureFile',
        )
        .mockResolvedValue(file);
      jest.spyOn(serviceModule, 'getAutomationsService').mockReturnValue(next);
    },
    timesFired: ends.length,
    change: () => {
      const later = {
        ...schedule,
        name: 'Evening report',
        action: { ...action, inputs: { day: 'today' } },
      } as ScheduledActivity;
      notePersonCreated(later, { personEditor: true });
      file.activities = [later];
    },
    remove: () => {
      file.activities = [];
      file.recentRuns = [];
    },
  };
}
