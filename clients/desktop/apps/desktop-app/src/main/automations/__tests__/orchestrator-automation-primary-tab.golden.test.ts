/**
 * CAN-9022 golden: with Bots on, an Orchestrator chat automation with no
 * chosen task posts each run to one tab of its own beside the Orchestrator's
 * Primary chat. Over a disposable data directory with the real Bot registry
 * and chat state:
 * - The first run opens a tab; a later run reuses it while it is open; a
 *   closed, archived or read-only tab is replaced by a new one.
 * - Two automations never share a tab, and a tab another record also names
 *   (a copied record) is reused by neither; a person's tab is never named.
 * - A UI-made automation is stored as its converted workflow: the record
 *   has no `ownedPipeline` (a renderer projection), and the pipeline's owner
 *   marker names it. Its workflow routes by that marker; an unowned or
 *   another automation's workflow, a chosen task, another Bot, a bundled
 *   install, Bots off and a Primary that does not exist yet keep today's
 *   behavior.
 * - Only an automation's own run may create a chat in the Primary scope; a
 *   person's agent, an agent's automation and a plain workflow are refused
 *   before anything is read or written.
 * - A run's Go to chat opens the automation's tab, live or archived, in the
 *   Primary scope while Bots are on.
 * - Through the real automations service, a direct run remembers its new
 *   tab when the creation commits it, before the send: a run whose send is
 *   refused is followed by a run that reuses that tab, not a second tab.
 */
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type {
  AutomationAction,
  ScheduledActivity,
  ScheduledActivityRun,
} from '@canopy/desktop-shared/types';
import type * as AutomationSend from '../automation-send';
import type * as TurnOverride from '../../agent-messaging/turn-override';

const gate = { enabled: false };

jest.mock('electron', () => ({
  app: { isPackaged: false },
  BrowserWindow: { getAllWindows: (): [] => [] },
  ipcMain: { on: jest.fn(), removeHandler: jest.fn(), handle: jest.fn() },
}));
jest.mock('../../bots/gate', (): object => ({
  isBotsExperimentEnabled: (): boolean => gate.enabled,
}));
// The direct (unconverted) run path still serves native automations; open it.
jest.mock('../native-chat-dispatch', (): object => ({
  refusesNativeChatDispatch: (): boolean => false,
}));
// A reuse run's settings for an existing tab are not what this golden pins;
// its stand-in tab has no stored model to resolve them against.
jest.mock('../../agent-messaging/turn-override', (): object => ({
  ...jest.requireActual<typeof TurnOverride>(
    '../../agent-messaging/turn-override',
  ),
  resolveChatTurnOverride: (): Promise<object> => Promise.resolve({}),
}));
// The direct run's boundary to the shared port: a creation commits its tab in
// the Primary scope and hands it to `onChatResolved` before the message is
// sent, as creation-orchestration does; `refuseSend` then refuses the send.
const port: {
  refuseSend: boolean;
  createdTabId: string;
  creations: string[];
  sends: { chatId?: string }[];
} = { refuseSend: false, createdTabId: '', creations: [], sends: [] };
jest.mock('../automation-send', (): object => {
  const actual =
    jest.requireActual<typeof AutomationSend>('../automation-send');
  return {
    ...actual,
    dispatchAutomationCreation: async (
      action: { type: string; taskId?: string },
      _caller: unknown,
      options: {
        onChatResolved?: (chat: {
          chatId: string;
          created: boolean;
        }) => Promise<void>;
      },
    ): Promise<unknown> => {
      port.creations.push(action.taskId ?? '');
      const chatId = port.createdTabId;
      await addPrimaryScopeTabs([{ id: chatId }]);
      await options.onChatResolved?.({ chatId, created: true });
      if (port.refuseSend)
        throw new Error(actual.AUTOMATION_SEND_REFUSED_MESSAGE);
      const address = { botId: 'app_advisor', taskId: action.taskId, chatId };
      return {
        address,
        taskCreated: false,
        chatCreated: true,
        input: {
          address,
          acceptedAt: new Date().toISOString(),
          watcherReceipts: [],
          disposition: 'started',
          messageId: 'message-accepted',
        },
      };
    },
    dispatchAutomationAction: (action: {
      chatId?: string;
    }): Promise<object> => {
      port.sends.push({ chatId: action.chatId });
      return Promise.resolve({});
    },
  };
});

import {
  APP_ADVISOR_BOT_ID,
  APP_ADVISOR_PROJECT_ID,
  BOT_PRIMARY_SCOPE_ID,
  type BotId,
} from '@canopy/protocol/chat-targets';
import { resetResolvedCanopyDataDirForTests } from '@canopy/desktop-shared/canopy-paths';
import { createPersistedChatTab } from '@canopy/desktop-shared/persisted-chat-state';
import { captureLocalBotEffectAdmission } from '../../bots/bot-effect-admission';
import { ensureBotPrimaryReady } from '../../bots/primary-provisioning';
import { resolveBotWindowChat } from '../../bots/bot-window-target';
import { getChatStateService } from '../../services/chat-state-service';
import { readChatTabsFile } from '../../lib/chat-tabs-reader';
import { resolveAutomationPrimaryTab } from '../automation-primary-tab';
import { setUserPipelineOwnerAutomation } from '../../pipelines/pipeline-local-metadata-store';

const PERSON_TAB = '1a2b3c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d';
const TAB_A = '2b3c4d5e-6f7a-4b8c-9d0e-1f2a3b4c5d6e';
const TAB_B = '3c4d5e6f-7a8b-4c9d-8e0f-2a3b4c5d6e7f';
const HOME = {
  projectId: APP_ADVISOR_PROJECT_ID,
  worktreeId: BOT_PRIMARY_SCOPE_ID,
};

let root = '';
let previousDataDir: string | undefined;

jest.setTimeout(60_000);

beforeEach(async () => {
  previousDataDir = process.env.CANOPY_DATA_DIR;
  root = await mkdtemp(join(tmpdir(), 'orchestrator-automation-tab-'));
  const dataDir = join(root, 'data');
  process.env.CANOPY_DATA_DIR = dataDir;
  await mkdir(join(dataDir, 'app-workspaces', APP_ADVISOR_PROJECT_ID), {
    recursive: true,
  });
  resetResolvedCanopyDataDirForTests();
  gate.enabled = false;
});

afterEach(async () => {
  if (previousDataDir === undefined) delete process.env.CANOPY_DATA_DIR;
  else process.env.CANOPY_DATA_DIR = previousDataDir;
  resetResolvedCanopyDataDirForTests();
  await rm(root, { recursive: true, force: true });
});

function activity(
  id: string,
  fields: {
    primaryTabChatId?: string;
    workEntryId?: string;
    botId?: BotId;
    /**
     * Stored as its converted workflow, as the app stores a UI-made
     * automation (CAN-4551): a user-pipeline action with the conversion's
     * inputs, and no `ownedPipeline` (a renderer projection). The pipeline's
     * owner marker is written separately, by `ownWorkflow`.
     */
    pipelineId?: string;
    bundledPipelineLocalId?: string;
  } = {},
): ScheduledActivity {
  const action: AutomationAction =
    fields.pipelineId !== undefined
      ? {
          type: 'worktree_pipeline',
          target: { kind: 'global' },
          pipelineId: fields.pipelineId,
          pipelineSource: 'user',
          inputs: {
            bot_id: fields.botId ?? APP_ADVISOR_BOT_ID,
            ...(fields.workEntryId !== undefined
              ? { task_id: fields.workEntryId }
              : {}),
          },
        }
      : {
          type: 'app_advisor_prompt',
          prompt: 'Summarize my day',
          ...(fields.workEntryId !== undefined
            ? { workEntryId: fields.workEntryId }
            : {}),
          ...(fields.botId !== undefined ? { botId: fields.botId } : {}),
        };
  return {
    version: 1,
    id,
    name: id,
    enabled: true,
    schedule: { kind: 'cron', expression: '0 9 * * *', timezone: 'local' },
    action,
    failureCount: 0,
    ...(fields.bundledPipelineLocalId !== undefined
      ? {
          installedFrom: {
            remoteId: 'share-1',
            contentHash: 'hash-1',
            installedAt: '2026-12-01T00:00:00.000Z',
            bundledPipelineLocalId: fields.bundledPipelineLocalId,
          },
        }
      : {}),
    ...(fields.primaryTabChatId !== undefined
      ? { primaryTabChatId: fields.primaryTabChatId }
      : {}),
    createdAt: '2026-12-01T00:00:00.000Z',
    updatedAt: '2026-12-01T00:00:00.000Z',
  };
}

/** Writes the pipeline's owner marker, as converting an automation does. */
function ownWorkflow(pipelineId: string, automationId: string): void {
  setUserPipelineOwnerAutomation(pipelineId, automationId);
}

/** Bots on, the Orchestrator's Primary named, and these tabs beside it. */
async function primaryWithTabs(
  tabs: { id: string; readOnly?: true }[],
): Promise<void> {
  gate.enabled = true;
  await ensureBotPrimaryReady(
    APP_ADVISOR_BOT_ID,
    captureLocalBotEffectAdmission(APP_ADVISOR_BOT_ID),
  );
  await addPrimaryScopeTabs(tabs);
}

async function addPrimaryScopeTabs(
  tabs: { id: string; readOnly?: true }[],
): Promise<void> {
  const current = await readChatTabsFile(
    APP_ADVISOR_PROJECT_ID,
    BOT_PRIMARY_SCOPE_ID,
  );
  await getChatStateService().replaceCompatibilityTabs(
    HOME,
    {
      version: 1,
      tabs: [
        ...current.tabs,
        ...tabs.map((tab) => ({
          ...createPersistedChatTab({
            id: tab.id,
            createdAt: '2026-12-01T00:00:00.000Z',
          }),
          ...(tab.readOnly ? { readOnly: true } : {}),
        })),
      ],
      activeTabId: current.activeTabId ?? null,
    },
    { changedTabIds: tabs.map((tab) => tab.id) },
  );
}

describe("An Orchestrator automation's runs go to its own tab beside the Primary (CAN-9022)", () => {
  it('the first run opens a tab, a later run reuses it, and a closed tab is replaced', async () => {
    // Bots on, but no Primary yet (the module remembers one once named, so
    // this runs first): today's task.
    gate.enabled = true;
    await expect(
      resolveAutomationPrimaryTab([activity('a')], 'a'),
    ).resolves.toBeNull();

    await primaryWithTabs([{ id: PERSON_TAB }, { id: TAB_A }]);

    // First run: nothing remembered, so a new tab, never the person's tab.
    await expect(
      resolveAutomationPrimaryTab([activity('a')], 'a'),
    ).resolves.toEqual({ kind: 'create' });
    // Later runs: the remembered tab while it is open.
    await expect(
      resolveAutomationPrimaryTab(
        [activity('a', { primaryTabChatId: TAB_A })],
        'a',
      ),
    ).resolves.toEqual({ kind: 'reuse', chatId: TAB_A });
    // A tab that is gone from the Primary scope (closed or archived) is
    // replaced; the Primary itself is never an automation's tab.
    await expect(
      resolveAutomationPrimaryTab(
        [activity('a', { primaryTabChatId: TAB_B })],
        'a',
      ),
    ).resolves.toEqual({ kind: 'create' });
    const { tabs } = await readChatTabsFile(
      APP_ADVISOR_PROJECT_ID,
      BOT_PRIMARY_SCOPE_ID,
    );
    const primaryId = tabs.find((tab) => tab.role === 'primary')?.id;
    expect(primaryId).toBeDefined();
    await expect(
      resolveAutomationPrimaryTab(
        [activity('a', { primaryTabChatId: primaryId })],
        'a',
      ),
    ).resolves.toEqual({ kind: 'create' });
  });

  it('a read-only tab is replaced, and two automations never share a tab', async () => {
    await primaryWithTabs([{ id: TAB_A }, { id: TAB_B, readOnly: true }]);
    await expect(
      resolveAutomationPrimaryTab(
        [activity('b', { primaryTabChatId: TAB_B })],
        'b',
      ),
    ).resolves.toEqual({ kind: 'create' });

    // Two automations, two tabs: each reuses only its own.
    const separate = [
      activity('a', { primaryTabChatId: TAB_A }),
      activity('b'),
    ];
    await expect(resolveAutomationPrimaryTab(separate, 'a')).resolves.toEqual({
      kind: 'reuse',
      chatId: TAB_A,
    });
    await expect(resolveAutomationPrimaryTab(separate, 'b')).resolves.toEqual({
      kind: 'create',
    });
    // A copied record names the same tab: neither posts into the other's.
    const copied = [
      activity('a', { primaryTabChatId: TAB_A }),
      activity('a-copy', { primaryTabChatId: TAB_A }),
    ];
    await expect(resolveAutomationPrimaryTab(copied, 'a')).resolves.toEqual({
      kind: 'create',
    });
    await expect(
      resolveAutomationPrimaryTab(copied, 'a-copy'),
    ).resolves.toEqual({ kind: 'create' });
  });

  it('a chosen task, another Bot and Bots off keep their behavior', async () => {
    await primaryWithTabs([{ id: TAB_A }]);
    await expect(
      resolveAutomationPrimaryTab(
        [activity('a', { workEntryId: 'entry-1' })],
        'a',
      ),
    ).resolves.toBeNull();
    await expect(
      resolveAutomationPrimaryTab(
        [activity('a', { botId: 'bot_01m8s1g2qf0nex3ns0tne8ac24' })],
        'a',
      ),
    ).resolves.toBeNull();
    await expect(
      resolveAutomationPrimaryTab([activity('a')], 'missing'),
    ).resolves.toBeNull();

    // Bots off: nothing changes, the remembered tab included.
    gate.enabled = false;
    await expect(
      resolveAutomationPrimaryTab(
        [activity('a', { primaryTabChatId: TAB_A })],
        'a',
      ),
    ).resolves.toBeNull();
  });

  it("a UI-made automation, stored as its own converted workflow, routes by the workflow's owner marker", async () => {
    await primaryWithTabs([{ id: TAB_A }]);
    // As the app stores it: the converted workflow's action and inputs on the
    // activity, and the owner marker in the pipeline's local metadata.
    ownWorkflow('workflow-a', 'a');
    const owned = [activity('a', { pipelineId: 'workflow-a' })];
    await expect(
      resolveAutomationPrimaryTab(owned, 'a', 'workflow-a'),
    ).resolves.toEqual({ kind: 'create' });
    await expect(
      resolveAutomationPrimaryTab(
        [activity('a', { pipelineId: 'workflow-a', primaryTabChatId: TAB_A })],
        'a',
        'workflow-a',
      ),
    ).resolves.toEqual({ kind: 'reuse', chatId: TAB_A });
    // Only a run of the automation's own workflow.
    await expect(
      resolveAutomationPrimaryTab(owned, 'a', 'another-workflow'),
    ).resolves.toBeNull();
    // A workflow with no owner marker, or one another automation owns.
    await expect(
      resolveAutomationPrimaryTab(
        [activity('b', { pipelineId: 'workflow-b' })],
        'b',
        'workflow-b',
      ),
    ).resolves.toBeNull();
    ownWorkflow('workflow-c', 'someone-else');
    await expect(
      resolveAutomationPrimaryTab(
        [activity('c', { pipelineId: 'workflow-c' })],
        'c',
        'workflow-c',
      ),
    ).resolves.toBeNull();
    // A chosen task, another Bot, or a workflow an install bundled keep
    // their targets.
    ownWorkflow('workflow-d', 'd');
    await expect(
      resolveAutomationPrimaryTab(
        [activity('d', { pipelineId: 'workflow-d', workEntryId: 'entry-1' })],
        'd',
        'workflow-d',
      ),
    ).resolves.toBeNull();
    ownWorkflow('workflow-e', 'e');
    await expect(
      resolveAutomationPrimaryTab(
        [
          activity('e', {
            pipelineId: 'workflow-e',
            botId: 'bot_01m8s1g2qf0nex3ns0tne8ac24',
          }),
        ],
        'e',
        'workflow-e',
      ),
    ).resolves.toBeNull();
    ownWorkflow('workflow-f', 'f');
    await expect(
      resolveAutomationPrimaryTab(
        [
          activity('f', {
            pipelineId: 'workflow-f',
            bundledPipelineLocalId: 'workflow-f',
          }),
        ],
        'f',
        'workflow-f',
      ),
    ).resolves.toBeNull();
  });

  it('only an automation run creates a chat in the Primary scope', async () => {
    const { dispatchAgentChatCreation } =
      await import('../../agent-messaging/creation-orchestration');
    const owner = { kind: 'personal' } as const;
    const action = {
      type: 'bots.create_task_chat',
      botId: APP_ADVISOR_BOT_ID,
      taskId: BOT_PRIMARY_SCOPE_ID,
      initialMessage: 'Summarize my day',
    } as const;
    const step = {
      executionId: 'execution-1',
      pipelineId: 'workflow',
      stepId: 'send',
      pipelineName: 'Workflow',
      owner,
    };
    const agent = {
      kind: 'chat',
      projectId: APP_ADVISOR_PROJECT_ID,
      worktreeId: 'entry-1',
      chatId: 'chat-agent',
    };
    for (const source of [
      // A workflow no automation started.
      step,
      // An automation an agent made: its run keeps creating Tasks (D11).
      {
        ...step,
        automation: { automationId: 'a', automationName: 'A' },
        agentOrigin: agent,
      },
    ])
      await expect(
        dispatchAgentChatCreation(action, {
          caller: { kind: 'pipeline', source } as never,
          primaryScopeTab: true,
        }),
      ).rejects.toMatchObject({
        code: 'unsupported_action',
        message: 'Only an automation run creates a chat in the Primary scope.',
      });
    await expect(
      dispatchAgentChatCreation(action, {
        caller: { kind: 'app_advisor', source: agent } as never,
        primaryScopeTab: true,
      }),
    ).rejects.toMatchObject({ code: 'unsupported_action' });
  });

  it("a run's Go to chat opens the automation's tab in the Primary scope only while Bots are on", async () => {
    const deps = (
      bots: boolean,
    ): Parameters<typeof resolveBotWindowChat>[2] => ({
      resolveWorkEntryForChat: () =>
        Promise.resolve({ entryId: null, archivedInEntryId: null }),
      readLiveChatIds: (_projectId, scopeId) =>
        Promise.resolve(scopeId === BOT_PRIMARY_SCOPE_ID ? [TAB_A] : []),
      readArchivedChatIds: (_projectId, scopeId) =>
        Promise.resolve(scopeId === BOT_PRIMARY_SCOPE_ID ? [TAB_B] : []),
      orchestratorPrimaryScope: () => bots,
    });
    await expect(
      resolveBotWindowChat(APP_ADVISOR_PROJECT_ID, TAB_A, deps(true)),
    ).resolves.toEqual({ archived: false });
    await expect(
      resolveBotWindowChat(APP_ADVISOR_PROJECT_ID, TAB_B, deps(true)),
    ).resolves.toEqual({ archived: true });
    await expect(
      resolveBotWindowChat(APP_ADVISOR_PROJECT_ID, TAB_A, deps(false)),
    ).rejects.toThrow(`Unknown App Advisor chat ${TAB_A}.`);
  });

  it('a direct run remembers its new tab before the send, so a failed send leaves no second tab', async () => {
    await primaryWithTabs([{ id: PERSON_TAB }]);
    await writeFile(
      join(root, 'data', 'automations.json'),
      JSON.stringify({
        version: 1,
        updatedAt: '2026-12-01T00:00:00.000Z',
        activities: [activity('a')],
        recentRuns: [],
      }),
    );
    port.refuseSend = true;
    port.createdTabId = TAB_A;
    port.creations.length = 0;
    port.sends.length = 0;
    const { AutomationsService } = await import('../service');
    const service = new AutomationsService();
    service.configure({
      getMainWindow: () => null,
      getAppAdvisorWindow: () => null,
      openAppAdvisorWindow: () =>
        Promise.resolve({ open: true, focused: true }),
      ensureAppAdvisorWindow: () =>
        Promise.resolve({ open: true, focused: true }),
      sendAppAdvisorWindowCommand: () => undefined,
    });
    const runToEnd = async (count: number): Promise<ScheduledActivityRun> => {
      const started = await service.runNow({ id: 'a' });
      if (!started.ok) throw new Error(`Run now refused: ${started.error}`);
      const deadline = Date.now() + 20_000;
      for (;;) {
        const history = await service.listRuns({ activityId: 'a' });
        const runs = 'runs' in history ? history.runs : [];
        const run = runs[0];
        if (runs.length === count && run && run.status !== 'running')
          return run;
        if (Date.now() > deadline) throw new Error('The run did not finish');
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
    };

    // First run: the tab is created in the Primary scope, then the send is
    // refused. The run fails, but the tab is already the automation's.
    const first = await runToEnd(1);
    expect(first.status).toBe('failure');
    expect(port.creations).toEqual([BOT_PRIMARY_SCOPE_ID]);
    const afterFailure = await service.list();
    expect(
      afterFailure.activities.find((entry) => entry.id === 'a')
        ?.primaryTabChatId,
    ).toBe(TAB_A);

    // Next run: the same open tab, no second creation.
    port.refuseSend = false;
    const second = await runToEnd(2);
    expect(second.status).toBe('success');
    expect(port.creations).toEqual([BOT_PRIMARY_SCOPE_ID]);
    expect(port.sends).toEqual([{ chatId: TAB_A }]);
    service.stop();
  });
});
