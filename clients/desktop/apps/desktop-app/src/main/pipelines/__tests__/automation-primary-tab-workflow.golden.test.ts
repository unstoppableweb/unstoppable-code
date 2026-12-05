// CAN-9022 golden: an Orchestrator chat automation stored as a workflow
// posts each run to its own tab beside the Orchestrator's Primary chat while
// Bots are on. The real `create-bot-entry` and `send-agent-message` host
// steps run; the automation's tab rule (`primaryTab`), the remembered tab,
// task resolution and the shared project/bot port are replaced at their
// boundaries.
// - The entry step creates no Task and hands the send step the Primary scope.
// - A first run opens a new tab there (never the empty-tab reuse a Task's
//   starter takes) and remembers it before the message is sent.
// - A later run sends to the remembered open tab and opens nothing.
// - A resumed attempt keeps its journaled tab, whatever the rule says now.
// - A run the rule does not route (Bots off, an agent's run, another
//   workflow) creates its Task and the Primary scope is never asked for.
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type {
  PipelineHostActionCaller,
  PipelineHostActionControls,
} from '@canopy/execution-engine/node/pipelines/executor/types';
import type { ResolvedSendAgentMessageInputs } from '@canopy/execution-engine/pipelines/host-send-agent-message';
import type * as ChatTabsReader from '../../lib/chat-tabs-reader';
import type * as TaskResolution from '../host-task-resolution';
import type { AutomationPrimaryTab } from '../../automations/automation-primary-tab';

/** Each `resolveTask` call's task and whether it asked for the Primary scope. */
const mockResolved: { taskId: string; primaryScope: boolean }[] = [];

jest.mock('../host-task-resolution', () => ({
  ...jest.requireActual<typeof TaskResolution>('../host-task-resolution'),
  resolveTask: (
    target: { kind: string; botId?: string; taskId: string },
    _caller: unknown,
    _resolveBot: unknown,
    primaryScope = false,
  ): Promise<unknown> => {
    mockResolved.push({ taskId: target.taskId, primaryScope });
    return Promise.resolve({
      target: { kind: 'bot', botId: target.botId, taskId: target.taskId },
    });
  },
}));
// The automation's open tab beside the Primary.
jest.mock('../../lib/chat-tabs-reader', () => ({
  ...jest.requireActual<typeof ChatTabsReader>('../../lib/chat-tabs-reader'),
  readChatTabsFile: (): Promise<unknown> =>
    Promise.resolve({ tabs: [{ id: AUTOMATION_TAB, kind: 'chat' }] }),
}));
jest.setTimeout(30_000);

const HOME = 'home';
const AUTOMATION_TAB = '0b7c1e52-4f3a-4d6e-9a8b-1c2d3e4f5a6b';

interface Dispatch {
  action: Record<string, unknown>;
  options: Record<string, unknown>;
}

let artifactsDir: string;
let dispatches: Dispatch[];
let remembered: { automationId: string | undefined; chatId: string }[];
/** What the dispatch does after it resolves the chat: answer, or lose the reply. */
let replyLost: boolean;

function caller(key = 'send-1'): PipelineHostActionCaller {
  return {
    executionId: 'execution-1',
    pipelineId: 'automation-workflow',
    jobId: 'main',
    stepId: 'send',
    attempt: 0,
    iteration: 0,
    idempotencyKey: key,
    executionContext: 'personal',
    initiationSource: 'automation',
    initiator: {
      kind: 'automation',
      automationId: 'morning-summary',
      automationName: 'Morning summary',
    },
  };
}

function controls(): PipelineHostActionControls {
  return {
    deadlineAt: Date.now() + 60_000,
    artifactsDir,
    registerTimeoutFinalizer: (): void => undefined,
  };
}

function receipt(chatId: string): Record<string, unknown> {
  return {
    address: { botId: 'app_advisor', taskId: HOME, chatId },
    acceptedAt: new Date().toISOString(),
    watcherReceipts: [],
    disposition: 'started',
    messageId: 'message-accepted',
  };
}

/** The shared port: creates the chat with fixed IDs, or sends to a chat. */
async function dispatch(
  action: Record<string, unknown>,
  _caller: unknown,
  options: Record<string, unknown> = {},
): Promise<unknown> {
  dispatches.push({ action, options: { ...options } });
  if (action['type'] === 'bots.send_message')
    return { ok: true, result: receipt(String(action['chatId'])) };
  const fixedIds = options['fixedIds'] as { tabId: string };
  const onChatResolved = options['onChatResolved'] as (resolved: {
    chatId: string;
    created: boolean;
  }) => Promise<void>;
  await onChatResolved({ chatId: fixedIds.tabId, created: true });
  if (replyLost) throw new Error('The reply was lost.');
  return {
    ok: true,
    result: {
      address: {
        botId: 'app_advisor',
        taskId: action['taskId'],
        chatId: fixedIds.tabId,
      },
      taskCreated: false,
      chatCreated: true,
      input: receipt(fixedIds.tabId),
    },
  };
}

/** The fixed tab ID a creation dispatch carried. */
function tabIdOf(dispatched: Dispatch | undefined): string {
  const fixedIds = dispatched?.options['fixedIds'];
  if (
    typeof fixedIds !== 'object' ||
    fixedIds === null ||
    !('tabId' in fixedIds) ||
    typeof fixedIds.tabId !== 'string'
  )
    throw new Error('The creation carried no fixed tab ID.');
  return fixedIds.tabId;
}

function inputs(): ResolvedSendAgentMessageInputs {
  return {
    target: { kind: 'bot', botId: 'app_advisor', taskId: HOME },
    text: 'Summarize my day',
    mode: 'queue',
    settings: {},
    replaceEmptyChat: true,
  };
}

async function send(
  tab: AutomationPrimaryTab | null,
  key?: string,
): Promise<unknown> {
  const { runSendAgentMessageHostAction } =
    await import('../host-send-agent-message');
  return runSendAgentMessageHostAction(
    inputs(),
    caller(key),
    {
      assertTargetOwner: (): Promise<void> => Promise.resolve(),
      dispatch: dispatch as never,
      primaryTab: () => Promise.resolve(tab),
      rememberPrimaryTab: (hostCaller, chatId) => {
        remembered.push({
          automationId:
            hostCaller.initiator?.kind === 'automation'
              ? hostCaller.initiator.automationId
              : undefined,
          chatId,
        });
        return Promise.resolve();
      },
    },
    new AbortController().signal,
    controls(),
  );
}

beforeEach(async () => {
  jest.resetModules();
  mockResolved.length = 0;
  dispatches = [];
  remembered = [];
  replyLost = false;
  artifactsDir = await mkdtemp(join(tmpdir(), 'automation-primary-tab-'));
});

afterEach(async () => {
  await rm(artifactsDir, { recursive: true, force: true });
});

describe("An Orchestrator automation's workflow posts to its own Primary tab (CAN-9022)", () => {
  it('the entry step creates no Task while the run routes to the Primary scope, and creates one otherwise', async () => {
    const { runCreateBotEntryHostAction } =
      await import('../host-create-entry');
    const port = jest.fn(() => {
      throw new Error('No Task is created.');
    });
    const routed = await runCreateBotEntryHostAction(
      { botId: 'app_advisor' },
      caller(),
      {
        assertTargetOwner: (): Promise<void> => Promise.resolve(),
        projectBotPortFor: port as never,
        primaryTab: () => Promise.resolve({ kind: 'create' }),
      },
      new AbortController().signal,
      controls(),
    );
    expect(routed).toMatchObject({
      status: 'success',
      outputs: {
        bot_id: 'app_advisor',
        task_id: HOME,
        task_created: 'false',
        chat_created: 'false',
      },
    });
    expect(port).not.toHaveBeenCalled();

    // Not routed (Bots off, an agent's run): the step goes on to its Task.
    const unrouted = await runCreateBotEntryHostAction(
      { botId: 'app_advisor' },
      caller('entry-2'),
      {
        assertTargetOwner: (): Promise<void> => Promise.resolve(),
        projectBotPortFor: port as never,
        primaryTab: () => Promise.resolve(null),
      },
      new AbortController().signal,
      controls(),
    ).catch((error: unknown) => error);
    expect(port).toHaveBeenCalled();
    expect(unrouted).not.toMatchObject({ outputs: { task_id: HOME } });
  });

  it('a first run opens a new tab in the Primary scope and remembers it before it sends', async () => {
    const result = await send({ kind: 'create' });

    expect(mockResolved).toEqual([{ taskId: HOME, primaryScope: true }]);
    expect(dispatches).toHaveLength(1);
    const [created] = dispatches;
    expect(created?.action).toMatchObject({
      type: 'bots.create_task_chat',
      botId: 'app_advisor',
      taskId: HOME,
    });
    expect(created?.options['primaryScopeTab']).toBe(true);
    // A Task's blank starter is never taken over in the Primary scope.
    expect(created?.options['reuseStarterChat']).toBeUndefined();
    const tabId = tabIdOf(created);
    expect(remembered).toEqual([
      { automationId: 'morning-summary', chatId: tabId },
    ]);
    expect(result).toMatchObject({
      status: 'success',
      outputs: { task_id: HOME, chat_id: tabId, state: 'sent' },
    });
  });

  it('a later run sends to the open tab it remembered and opens nothing', async () => {
    const result = await send({ kind: 'reuse', chatId: AUTOMATION_TAB });

    expect(dispatches).toHaveLength(1);
    expect(dispatches[0]?.action).toMatchObject({
      type: 'bots.send_message',
      botId: 'app_advisor',
      taskId: HOME,
      chatId: AUTOMATION_TAB,
    });
    expect(remembered).toEqual([]);
    expect(result).toMatchObject({
      status: 'success',
      outputs: { task_id: HOME, chat_id: AUTOMATION_TAB },
    });
  });

  it('a resumed attempt keeps the tab it opened, even when the rule now answers differently', async () => {
    replyLost = true;
    const first = await send({ kind: 'create' }, 'send-resumed').catch(
      (error: unknown) => error,
    );
    expect(first).toBeDefined();
    const tabId = tabIdOf(dispatches[0]);
    expect(remembered.map((entry) => entry.chatId)).toEqual([tabId]);

    replyLost = false;
    const resumed = await send(
      { kind: 'reuse', chatId: AUTOMATION_TAB },
      'send-resumed',
    );
    // Never the other chat: the journaled tab, under the same IDs.
    for (const { action, options } of dispatches.slice(1)) {
      expect(action['chatId']).not.toBe(AUTOMATION_TAB);
      if (action['type'] === 'bots.create_task_chat')
        expect(options['fixedIds']).toEqual(dispatches[0]?.options['fixedIds']);
      else expect(action['chatId']).toBe(tabId);
    }
    expect(resumed).toMatchObject({ outputs: { chat_id: tabId } });
  });

  it('a run the rule does not route keeps refusing the Primary scope as a Task', async () => {
    await send(null).catch((error: unknown) => error);
    expect(mockResolved).toEqual([{ taskId: HOME, primaryScope: false }]);
    for (const { options } of dispatches)
      expect(options['primaryScopeTab']).toBeUndefined();
    expect(remembered).toEqual([]);
  });
});
