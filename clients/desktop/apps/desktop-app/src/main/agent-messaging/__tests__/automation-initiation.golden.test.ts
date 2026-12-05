// CAN-4174 migration golden: the presentation hint an automation's send
// carries, from the shared project/bot port through the real send and
// creation orchestrations, and what the desktop's chat.initiated reaction
// does with it on the real desktop runtime. Replaced at their boundaries:
// bot and project discovery, the chat tabs read, the cowork guards, the
// sender request, the chat command dispatch and the Orchestrator send, which
// publishes the chat.initiated of an accepted initiated send as chat state
// does (pinned by the chat state golden).
//
// CAN-9023: the legacy `advisor-chat.*` adapter keeps a registered Work
// Entry while Bots is on and the Orchestrator's Primary is named; the
// Primary, its scope check and which Work Entry holds a chat are replaced at
// their boundaries for those tests only.
//
// #10559 adds the model of a first message into a reused blank Cowork tab.
// For those tests only, the project lookup, the task list, the Cowork
// scaffold and the preferences reads are replaced at their boundaries, and
// the chat service mock offers the task's blank tab for reuse; every other
// test here reads through the modules as before.
import type {
  ChatStateChangedEvent,
  ChatStateCommandPort,
  ChatSendMessageRequest,
  ChatCommandEnvelope,
} from '@canopy/desktop-shared/types';
import type * as WorkspaceContext from '../../lib/workspace-context-service';
import type * as SenderContext from '../sender-context';
import type * as CoworkGuard from '../../lib/cowork-folder-guard';
import type * as CommandAdapter from '../../canopy-runtime/core-chat-command-adapter';
import type * as WorkEntries from '../../lib/cowork-work-entries';
import type * as MessageAdapter from '../../canopy-runtime/core-chat-message-command-adapter';
import type * as Paths from '../../lib/paths';
import type * as ChatTabsReader from '../../lib/chat-tabs-reader';
import type * as ResourceContext from '../../lib/resource-context';
import type * as Errors from '../../project-discovery/errors';
import type * as ChatProjectUtils from '../../lib/chat-project-utils';
import type * as PreferencesStore from '../../lib/preferences-store';
import type * as ChatsList from '../../project-discovery/chats-list';
import type * as OwnerPolicy from '../../project-discovery/owner-policy';
import type * as BotChatScope from '../../bots/bot-chat-scope';
import type * as PrimaryChat from '../../bots/primary-chat';
import type { AppAdvisorToolRuntimeSurfaces } from '../../app-advisor/runtime';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type {
  AutomationAction,
  ScheduledActivity,
  ScheduledActivityRun,
} from '@canopy/desktop-shared/types';

type Listener = (event: ChatStateChangedEvent) => void;
const mockListeners = new Set<Listener>();
const mockBotSends: ChatSendMessageRequest[] = [];
const mockCommands: ChatCommandEnvelope[] = [];
const mockTabs: {
  id: string;
  kind: 'chat';
  model?: string;
  defaultStampModel?: string;
  modelExplicitlyChosen?: boolean;
}[] = [];
// A blank Cowork tab a creation may reuse, and the default model as saved
// and as the runtime preferences hold it (#10559). Off, the modules below
// are the real ones.
const mockReuse: { on: boolean; savedLocal: boolean; runtimeLocal: boolean } = {
  on: false,
  savedLocal: false,
  runtimeLocal: false,
};

function mockDefaults(local: boolean): object {
  const byProvider = {
    claude: { model: 'opus[1m]', thinkingLevel: 'high' },
    codex: { model: 'gpt-6.1-sol', thinkingLevel: 'high' },
    ollama: local ? { model: 'ollama-codellama', thinkingLevel: 'off' } : null,
    aiCredits: null,
  };
  const provider = local ? 'ollama' : 'claude';
  return {
    defaultChatProvider: provider,
    defaultChatModelByProvider: byProvider,
    defaultWorktreeProvider: provider,
    defaultWorktreeModelByProvider: byProvider,
  };
}
const mockEntries: { id: string }[] = [];
// The scope each created chat tab was committed in (CAN-9023).
const mockTabScopes = new Map<string, string>();
// CAN-9023: the Orchestrator's named Primary with Bots on; null keeps the
// real Primary modules.
const mockPrimary: { chatId: string | null } = { chatId: null };
// The direct window calls and the sends of one run, in order.
const mockOrder: string[] = [];
// The sidebar group each new Work Entry was assigned to.
const mockGroups = new Map<string, string>();
// Set to refuse the next Orchestrator send, as the chat service would.
const mockRefusal: { next: Error | undefined } = { next: undefined };
let mockRevision = 0;

function mockPublishInitiated(
  scope: { projectId: string; worktreeId: string },
  chatId: string,
  userMessageId: string,
  initiated: { origin: unknown; presentation: string } | undefined,
): void {
  if (!initiated) return;
  mockRevision += 1;
  const event = {
    schemaVersion: 1,
    eventId: `event-${mockRevision}`,
    occurredAt: new Date().toISOString(),
    projectId: scope.projectId,
    worktreeId: scope.worktreeId,
    baseRevision: mockRevision - 1,
    revision: mockRevision,
    changes: [
      {
        type: 'chat.initiated',
        chatId,
        userMessageId,
        origin: initiated.origin,
        presentation: initiated.presentation,
        acceptedAt: new Date().toISOString(),
      },
    ],
  } as ChatStateChangedEvent;
  mockListeners.forEach((listener) => listener(event));
}

const mockPort: ChatStateCommandPort = {
  getState: jest.fn(),
  getTranscriptPage: jest.fn(),
  searchTranscript: jest.fn(),
  readToolOutput: jest.fn(),
  readVisual: jest.fn(),
  command: jest.fn(),
  getCommandReceipt: () => Promise.resolve(null),
  subscribe: (listener: Listener) => {
    mockListeners.add(listener);
    return () => {
      mockListeners.delete(listener);
    };
  },
};

// #7337 (CAN-5479 deferred item 2) refuses the native chat dispatch to a chat
// automation that converts to a workflow. These fixtures convert, but the
// native path they pin still serves the automations that stay native (D4
// sends, D11 agent settings, an Agent-route pin), so the gate is opened here.
jest.mock('../../automations/native-chat-dispatch', () => ({
  refusesNativeChatDispatch: (): boolean => false,
}));
jest.mock('../../ipc/chat-state', () => ({
  getChatStateCommandPort: (): ChatStateCommandPort => mockPort,
}));
// CAN-7375: when set, only these Bots are registered and access is refused.
const mockBotRegistry: { only?: ReadonlySet<string>; accessDenied: boolean } = {
  accessDenied: false,
};
jest.mock('../../project-discovery/bots/registry', () => {
  const { DiscoveryError } = jest.requireActual<typeof Errors>(
    '../../project-discovery/errors',
  );
  // The default Bot, as the registry contract reports it.
  const defaultBot = (
    botId: string,
  ): { botId: string; projectId: string; kind: 'default' } => {
    if (mockBotRegistry.only && !mockBotRegistry.only.has(botId))
      throw new DiscoveryError('unknown_bot', 'Bot was not found.');
    return { botId, projectId: 'app-advisor', kind: 'default' };
  };
  return {
    ensureBotRegistryLoaded: (): Promise<void> => Promise.resolve(),
    requireBot: defaultBot,
    requireBotWorkspace: defaultBot,
    requireBotWorkspaceReady: (botId: string): Promise<unknown> =>
      Promise.resolve(defaultBot(botId)),
  };
});
jest.mock('../../project-discovery/bots/target', () => ({
  // Access granted in the current account epoch, as the contract reports it.
  requireBotAccess: (caller: unknown): Promise<unknown> =>
    mockBotRegistry.accessDenied
      ? Promise.reject(
          new (jest.requireActual<typeof Errors>(
            '../../project-discovery/errors',
          ).DiscoveryError)(
            'advisor_access_disabled',
            'Orchestrator bot actions are off.',
          ),
        )
      : Promise.resolve({
          accountEpoch: jest
            .requireActual<
              typeof WorkspaceContext
            >('../../lib/workspace-context-service')
            .getWorkspaceContextService()
            .accountEpoch(),
          caller,
          owner: null,
          gate: { allowed: true },
        }),
  botAccessAgent: (): null => null,
  readBotEntries: (): Promise<{ id: string }[]> =>
    Promise.resolve([...mockEntries]),
}));
jest.mock('../../project-discovery/runtime-state', () => ({
  readTaskRuntimeSnapshot: (): Promise<unknown> =>
    Promise.resolve({ tabsFile: { tabs: [...mockTabs] }, runtime: {} }),
}));
jest.mock('../../project-discovery/owner-policy', () => {
  const actual = jest.requireActual<typeof OwnerPolicy>(
    '../../project-discovery/owner-policy',
  );
  return {
    ...actual,
    requireAuthorizedProject: (
      ...args: Parameters<typeof actual.requireAuthorizedProject>
    ): Promise<unknown> =>
      mockReuse.on
        ? Promise.resolve({
            projectId: args[0],
            type: 'cowork',
            readiness: 'ready',
          })
        : actual.requireAuthorizedProject(...args),
  };
});
jest.mock('../../project-discovery/chats-list', () => {
  const actual = jest.requireActual<typeof ChatsList>(
    '../../project-discovery/chats-list',
  );
  return {
    ...actual,
    listDiscoverableTaskIds: (
      ...args: Parameters<typeof actual.listDiscoverableTaskIds>
    ): Promise<string[]> =>
      mockReuse.on
        ? Promise.resolve(['entry-1'])
        : actual.listDiscoverableTaskIds(...args),
  };
});
jest.mock('../../lib/chat-project-utils', () => {
  const actual = jest.requireActual<typeof ChatProjectUtils>(
    '../../lib/chat-project-utils',
  );
  return {
    ...actual,
    ensureCoworkHomeScaffold: (
      ...args: Parameters<typeof actual.ensureCoworkHomeScaffold>
    ): ReturnType<typeof actual.ensureCoworkHomeScaffold> =>
      mockReuse.on
        ? Promise.resolve()
        : actual.ensureCoworkHomeScaffold(...args),
  };
});
jest.mock('../../lib/preferences-store', () => {
  const actual = jest.requireActual<typeof PreferencesStore>(
    '../../lib/preferences-store',
  );
  return {
    ...actual,
    readPreferencesFile: (): Promise<unknown> =>
      mockReuse.on
        ? Promise.resolve(mockDefaults(mockReuse.runtimeLocal))
        : actual.readPreferencesFile(),
    readPersistedPreferencesFile: (): Promise<unknown> =>
      mockReuse.on
        ? Promise.resolve(mockDefaults(mockReuse.savedLocal))
        : actual.readPersistedPreferencesFile(),
  };
});
jest.mock('../../project-discovery/chat-target', () => ({
  resolveAuthorizedChat: (address: {
    projectId: string;
    taskId: string;
    chatId: string;
  }): Promise<unknown> =>
    Promise.resolve({
      address,
      projectType: 'cowork',
      scope: {
        workspaceId: address.projectId,
        worktreeId: address.taskId,
        chatId: address.chatId,
      },
      tab: { id: address.chatId, kind: 'chat' },
    }),
}));
jest.mock('../../lib/cowork-folder-guard', () => ({
  ...jest.requireActual<typeof CoworkGuard>('../../lib/cowork-folder-guard'),
  assertCoworkChatRootPresent: (): Promise<void> => Promise.resolve(),
  assertCoworkWorkspaceRootPresent: (): Promise<void> => Promise.resolve(),
}));
jest.mock('../sender-context', () => ({
  ...jest.requireActual<typeof SenderContext>('../sender-context'),
  buildPipelineSenderRequest: (): Promise<object> => Promise.resolve({}),
  revalidateAgentSenderRequest: (): Promise<void> => Promise.resolve(),
}));
jest.mock('../../canopy-runtime/core-chat-command-adapter', () => ({
  ...jest.requireActual<typeof CommandAdapter>(
    '../../canopy-runtime/core-chat-command-adapter',
  ),
  createChatCommandDispatchOptions: (): object => ({}),
  dispatchTrustedChatCommand: (
    envelope: ChatCommandEnvelope,
    options: {
      executionOptions?: {
        onAgentSendAccepted?: (facts: object) => void;
      };
    },
  ): Promise<{ outcome: string; entityId?: string }> => {
    mockCommands.push(envelope);
    const { command } = envelope;
    if (command.type === 'chat.create_tab') {
      mockTabs.push({ id: command.tabId, kind: 'chat' });
      mockTabScopes.set(command.tabId, envelope.worktreeId);
      return Promise.resolve({ outcome: 'applied', entityId: command.tabId });
    }
    if (command.type === 'chat.send_message') {
      mockOrder.push(`send:${command.chatId}`);
      options.executionOptions?.onAgentSendAccepted?.({
        acceptedInputId: command.userMessageId,
        disposition: 'started',
        acceptedAt: new Date().toISOString(),
      });
      mockPublishInitiated(
        envelope,
        command.chatId,
        command.userMessageId,
        command.automationDispatch?.initiated,
      );
    }
    return Promise.resolve({ outcome: 'applied' });
  },
}));
jest.mock('../../canopy-runtime/core-chat-message-command-adapter', () => ({
  ...jest.requireActual<typeof MessageAdapter>(
    '../../canopy-runtime/core-chat-message-command-adapter',
  ),
  withLegacyChatMessageCommand: async (
    envelope: ChatCommandEnvelope,
    run: () => Promise<unknown>,
    _receipt: unknown,
    executionOptions: { onAgentSendAccepted: (facts: object) => void },
  ): Promise<void> => {
    await run();
    const { command } = envelope;
    if (command.type !== 'chat.send_message') return;
    executionOptions.onAgentSendAccepted({
      acceptedInputId: command.userMessageId,
      disposition: 'started',
      acceptedAt: new Date().toISOString(),
    });
  },
}));
// Only what the orchestrations read; the real module's import graph is the
// whole chat runtime.
jest.mock('../../services/chat-service', () => ({
  ExistingTabDispatchTargetNotFoundError: class extends Error {},
  assertTerminalChatAcceptsSettings: (): Promise<void> => Promise.resolve(),
  // Off except where a test offers the task's blank tab for reuse.
  isReusableEmptyChatTab: (): boolean => mockReuse.on,
  isInheritedAntigravityDraft: (): boolean => false,
  buildExistingTabDispatchOptions: (): Promise<object> => Promise.resolve({}),
  getRegisteredAppAdvisorSurfaces: (): undefined => undefined,
  sendWorktreeChatMessage: (
    request: ChatSendMessageRequest,
  ): Promise<{ ok: true }> => {
    const refusal = mockRefusal.next;
    mockRefusal.next = undefined;
    if (refusal) return Promise.reject(refusal);
    mockOrder.push(`send:${request.chatId}`);
    mockBotSends.push(request);
    mockPublishInitiated(
      request,
      request.chatId,
      request.userMessageId,
      request.automationDispatch?.initiated,
    );
    return Promise.resolve({ ok: true });
  },
}));
jest.mock('../../lib/cowork-work-entries', () => ({
  ...jest.requireActual<typeof WorkEntries>('../../lib/cowork-work-entries'),
  createWorkEntry: (
    _projectId: string,
    entry: { id: string; createdAt: string },
  ): Promise<{ entry: object; reusedExistingEmpty: false }> => {
    mockEntries.push({ id: entry.id });
    return Promise.resolve({ entry, reusedExistingEmpty: false });
  },
  removeUnstartedWorkEntry: (): Promise<void> => Promise.resolve(),
  removeWorkEntryRow: (): Promise<void> => Promise.resolve(),
  listWorkEntryIds: (): Promise<string[]> =>
    Promise.resolve(mockEntries.map((entry) => entry.id)),
  // Only registered Work Entries hold a chat, as the registry scan reads them.
  resolveWorkEntryForChat: (
    _projectId: string,
    chatId: string,
  ): Promise<{ entryId: string | null; archivedInEntryId: null }> => {
    const scope = mockTabScopes.get(chatId);
    return Promise.resolve({
      entryId:
        scope !== undefined && mockEntries.some((entry) => entry.id === scope)
          ? scope
          : null,
      archivedInEntryId: null,
    });
  },
}));
jest.mock('../../bots/bot-chat-scope', () => {
  const actual = jest.requireActual<typeof BotChatScope>(
    '../../bots/bot-chat-scope',
  );
  return {
    ...actual,
    readPersonSendPrimaryChatId: (
      ...args: Parameters<typeof actual.readPersonSendPrimaryChatId>
    ): Promise<string | null> =>
      mockPrimary.chatId !== null
        ? Promise.resolve(mockPrimary.chatId)
        : actual.readPersonSendPrimaryChatId(...args),
    assertBotChatScope: (
      ...args: Parameters<typeof actual.assertBotChatScope>
    ): ReturnType<typeof actual.assertBotChatScope> =>
      mockPrimary.chatId !== null
        ? Promise.resolve()
        : actual.assertBotChatScope(...args),
  };
});
jest.mock('../../bots/primary-chat', () => {
  const actual = jest.requireActual<typeof PrimaryChat>(
    '../../bots/primary-chat',
  );
  return {
    ...actual,
    isBotPrimaryScopeTask: (botId: string, taskId: string): boolean =>
      mockPrimary.chatId !== null
        ? taskId === 'home'
        : actual.isBotPrimaryScopeTask(botId, taskId),
  };
});
let mockDirectory = '';
jest.mock('../../lib/paths', () => ({
  ...jest.requireActual<typeof Paths>('../../lib/paths'),
  getAutomationsFilePath: (): string => join(mockDirectory, 'automations.json'),
}));
jest.mock('../../lib/chat-tabs-reader', () => ({
  ...jest.requireActual<typeof ChatTabsReader>('../../lib/chat-tabs-reader'),
  readChatTabsFile: (): Promise<unknown> =>
    Promise.resolve({ tabs: [...mockTabs] }),
}));
jest.mock('../../lib/resource-context', () => ({
  ...jest.requireActual<typeof ResourceContext>('../../lib/resource-context'),
  resourceContextEnabled: (): boolean => false,
}));
const mockWarn = jest.fn();
jest.mock('../../lib/main-process-logging', () => ({
  ...jest.requireActual<object>('../../lib/main-process-logging'),
  logMainProcessWarn: (...args: unknown[]): void => {
    mockWarn(...args);
  },
}));
// Only the call an automation run makes; the real service writes user data.
jest.mock('../../services/sidebar-item-groups-service', () => ({
  sidebarItemGroupsService: {
    assignItemToNamedGroup: (args: {
      itemId: string;
      name: string;
    }): Promise<void> => {
      mockOrder.push(`group:${args.itemId}`);
      mockGroups.set(args.itemId, args.name);
      return Promise.resolve();
    },
  },
}));
jest.setTimeout(30_000);

import { createDesktopRuntime } from '../../canopy-runtime/desktop-runtime';
import { startInitiatedPresentation } from '../../app-advisor/initiated-presentation';
import { registerInitiatedPresentation } from '../../app-advisor/initiated-presentation-registration';
import { assertUntrustedChatInput } from '../untrusted-input';
import { withAutomationInitiation } from '../automation-dispatch';
import { runPipelineProjectBotAction } from '../../agent-actions/desktop-project-bot-port';
import { dispatchAgentChatSend } from '../send-orchestration';
import { dispatchAgentChatCreation } from '../creation-orchestration';
import { dispatchAdvisorChatAction } from '../../app-advisor/advisor-chat-actions';

const automationCaller = {
  kind: 'pipeline' as const,
  source: {
    kind: 'automation' as const,
    automationId: 'automation-1',
    automationName: 'Morning summary',
    owner: { kind: 'personal' as const },
  },
};

const workflowCaller = {
  kind: 'pipeline' as const,
  source: {
    kind: 'step' as const,
    executionId: 'execution-1',
    pipelineId: 'pipeline-1',
    pipelineName: 'Summary',
    stepId: 'send',
    owner: { kind: 'personal' as const },
    automation: {
      automationId: 'automation-1',
      automationName: 'Morning summary',
    },
  },
};

const dispatch = (
  presentation: 'foreground' | 'background',
): {
  version: 1;
  automationName: string;
  presentation: 'foreground' | 'background';
  executionContext: string;
} => ({
  version: 1 as const,
  automationName: 'Morning summary',
  presentation,
  executionContext: 'personal',
});

// Any thrown Error, typed for the logged fields it matches.
const anError: unknown = expect.any(Error);
const anObject: unknown = expect.any(Object);

const settle = (): Promise<void> =>
  new Promise((resolve) => setImmediate(resolve));

async function withReaction(
  run: (ensure: jest.Mock) => Promise<void>,
): Promise<void> {
  const runtime = createDesktopRuntime({ getChatStatePort: () => mockPort });
  const ensure: jest.Mock = jest.fn(() =>
    Promise.resolve({ open: true, focused: true }),
  );
  const presentation = await startInitiatedPresentation({
    openChatEvents: (params) =>
      runtime.openStream('core.chat.events', params, {
        caller: {
          principalId: 'local-desktop-user',
          clientInstanceId: 'electron-main-initiated-presentation',
          authorityId: 'local-desktop',
          interfaceKind: 'test',
          grants: ['core.chat.read'],
        },
      }),
    surfaces: { ensureAppAdvisorWindow: ensure },
  });
  try {
    await run(ensure);
  } finally {
    presentation.stop();
    await runtime.shutdown();
  }
}

beforeEach(() => {
  mockOrder.length = 0;
  mockGroups.clear();
  mockRefusal.next = undefined;
  mockBotRegistry.only = undefined;
  mockBotRegistry.accessDenied = false;
  mockWarn.mockClear();
  mockBotSends.length = 0;
  mockCommands.length = 0;
  mockTabs.splice(0, mockTabs.length, { id: 'chat-1', kind: 'chat' });
  mockEntries.splice(0, mockEntries.length, { id: 'task-1' });
  mockTabScopes.clear();
  mockTabScopes.set('chat-1', 'task-1');
  mockPrimary.chatId = null;
  mockReuse.on = false;
  mockReuse.savedLocal = false;
  mockReuse.runtimeLocal = false;
});

describe("an automation's send and the Orchestrator window (CAN-4174)", () => {
  it.each(['foreground', 'background'] as const)(
    'a %s send to an existing Orchestrator chat is open: the window opens with no chat selected',
    (presentation) =>
      withReaction(async (ensure) => {
        await runPipelineProjectBotAction(
          {
            type: 'bots.send_message',
            botId: 'app_advisor',
            taskId: 'task-1',
            chatId: 'chat-1',
            text: 'Summarize my day',
          },
          automationCaller,
          { automationDispatch: dispatch(presentation) },
        );
        expect(mockBotSends).toHaveLength(1);
        expect(mockBotSends[0]?.automationDispatch?.initiated).toEqual({
          origin: { kind: 'automation', sourceId: 'automation-1' },
          presentation: 'open',
        });
        await settle();
        expect(ensure.mock.calls).toEqual([[undefined]]);
      }),
  );

  it.each([
    ['a new Work Entry', 'bots.create_task'],
    ['an existing Work Entry', 'bots.create_task_chat'],
  ] as const)(
    "an automation's quick prompt into %s is focus: the window opens on its new chat",
    (_name, type) =>
      withReaction(async (ensure) => {
        mockTabs.length = 0;
        if (type === 'bots.create_task') mockEntries.length = 0;
        const created = await runPipelineProjectBotAction(
          type === 'bots.create_task'
            ? {
                type,
                botId: 'app_advisor',
                title: 'Morning summary',
                initialMessage: 'Summarize my day',
              }
            : {
                type,
                botId: 'app_advisor',
                taskId: 'task-1',
                initialMessage: 'Summarize my day',
              },
          automationCaller,
          {
            ...(type === 'bots.create_task'
              ? { plannedTaskId: 'task-new' }
              : {}),
            // app_advisor_prompt always seeds its new chat (CAN-4174 capture).
            newChatSeed: { planMode: false },
            automationDispatch: dispatch('foreground'),
          },
        );
        const chatId =
          'address' in created ? created.address.chatId : undefined;
        expect(chatId).toEqual(expect.any(String));
        expect(mockBotSends).toHaveLength(1);
        expect(mockBotSends[0]?.automationDispatch?.initiated).toEqual({
          origin: { kind: 'automation', sourceId: 'automation-1' },
          presentation: 'focus',
        });
        await settle();
        expect(ensure.mock.calls).toEqual([[{ chatId }]]);
      }),
  );

  it("emits open only for an automation's send to an existing Orchestrator chat", () =>
    withReaction(async () => {
      const hints: Record<string, string | undefined> = {};
      const last = (): string | undefined => {
        const bot = mockBotSends.at(-1)?.automationDispatch?.initiated;
        const sent = mockCommands
          .filter((envelope) => envelope.command.type === 'chat.send_message')
          .at(-1)?.command;
        const project =
          sent?.type === 'chat.send_message'
            ? sent.automationDispatch?.initiated
            : undefined;
        mockBotSends.length = 0;
        mockCommands.length = 0;
        return (bot ?? project)?.presentation;
      };
      const send = {
        type: 'bots.send_message' as const,
        botId: 'app_advisor',
        taskId: 'task-1',
        chatId: 'chat-1',
        text: 'Summarize my day',
      };
      await runPipelineProjectBotAction(send, automationCaller, {
        automationDispatch: dispatch('background'),
      });
      hints['automation, existing Orchestrator chat'] = last();
      await runPipelineProjectBotAction(
        {
          type: 'bots.create_task_chat',
          botId: 'app_advisor',
          taskId: 'task-1',
          initialMessage: 'Summarize my day',
        },
        automationCaller,
        {
          newChatSeed: { planMode: false },
          automationDispatch: dispatch('foreground'),
        },
      );
      hints['app_advisor_prompt'] = last();
      for (const presentation of ['foreground', 'background'] as const) {
        await runPipelineProjectBotAction(send, workflowCaller, {
          automationDispatch: dispatch(presentation),
        });
        hints[`workflow step, ${presentation}`] = last();
        await runPipelineProjectBotAction(
          {
            type: 'projects.send_message',
            projectId: 'cowork-project',
            taskId: 'entry-1',
            chatId: 'chat-1',
            text: 'Summarize my day',
          },
          automationCaller,
          { automationDispatch: dispatch(presentation) },
        );
        hints[`project chat, ${presentation}`] = last();
      }
      expect(hints).toEqual({
        'automation, existing Orchestrator chat': 'open',
        app_advisor_prompt: 'focus',
        'workflow step, foreground': 'none',
        'workflow step, background': 'none',
        'project chat, foreground': 'focus',
        'project chat, background': 'none',
      });
    }));

  // The inference pin: only a seed recognised as a creation's selects a chat.
  it.each([
    ['no seed', undefined],
    ['a null seed', null],
    ['an empty seed', {}],
    ['a seed with no field set', { planMode: undefined, model: undefined }],
    [
      'a seed with a field no creation sets',
      { planMode: false, chatId: 'chat-2' },
    ],
    ['a seed that is not an object', 'seed'],
    ['a seed that is a list', [{ planMode: false }]],
  ])(
    "an automation's Orchestrator send with %s is open: the window opens and no chat is selected",
    (_name, seed) =>
      withReaction(async (ensure) => {
        await runPipelineProjectBotAction(
          {
            type: 'bots.send_message',
            botId: 'app_advisor',
            taskId: 'task-1',
            chatId: 'chat-1',
            text: 'Summarize my day',
          },
          automationCaller,
          {
            automationDispatch: dispatch('foreground'),
            fixedIds: { userMessageId: 'input-1', commandId: 'command-1' },
            composition: { inputMode: 'typed' },
            ...(seed === undefined
              ? {}
              : // A malformed seed is exactly what this pins against.
                { newChatSeed: seed as never }),
          },
        );
        expect(
          mockBotSends[0]?.automationDispatch?.initiated?.presentation,
        ).toBe('open');
        await settle();
        expect(ensure.mock.calls).toEqual([[undefined]]);
      }),
  );

  it("a workflow step's send to an Orchestrator chat is none: nothing opens", () =>
    withReaction(async (ensure) => {
      await runPipelineProjectBotAction(
        {
          type: 'bots.send_message',
          botId: 'app_advisor',
          taskId: 'task-1',
          chatId: 'chat-1',
          text: 'Summarize my day',
        },
        workflowCaller,
        { automationDispatch: dispatch('foreground') },
      );
      expect(mockBotSends[0]?.automationDispatch?.initiated).toEqual({
        origin: {
          kind: 'automation',
          sourceId: 'automation-1',
          occurrenceKey: 'execution-1',
        },
        presentation: 'none',
      });
      await settle();
      expect(ensure).not.toHaveBeenCalled();
    }));

  it("a presentation a caller puts on the dispatch block is never used: main derives it from the send's own path", () =>
    withReaction(async (ensure) => {
      await runPipelineProjectBotAction(
        {
          type: 'bots.send_message',
          botId: 'app_advisor',
          taskId: 'task-1',
          chatId: 'chat-1',
          text: 'Summarize my day',
        },
        workflowCaller,
        {
          automationDispatch: {
            ...dispatch('foreground'),
            initiated: {
              origin: { kind: 'automation', sourceId: 'someone-else' },
              presentation: 'focus',
            },
          },
        },
      );
      expect(mockBotSends[0]?.automationDispatch?.initiated).toEqual({
        origin: {
          kind: 'automation',
          sourceId: 'automation-1',
          occurrenceKey: 'execution-1',
        },
        presentation: 'none',
      });
      await settle();
      expect(ensure).not.toHaveBeenCalled();
    }));

  it('a dispatch block from a source with no automation keeps no presentation at all', () => {
    const block = withAutomationInitiation(
      {
        ...dispatch('foreground'),
        initiated: {
          origin: { kind: 'automation', sourceId: 'someone-else' },
          presentation: 'focus',
        },
      },
      {
        kind: 'step',
        executionId: 'execution-1',
        pipelineId: 'pipeline-1',
        pipelineName: 'Summary',
        stepId: 'send',
        owner: { kind: 'personal' },
      },
      'bot',
      true,
    );
    expect(block).not.toHaveProperty('initiated');
  });

  it('untrusted chat input naming an automation dispatch is refused before any send', () => {
    expect(() =>
      assertUntrustedChatInput({
        projectId: 'app-advisor',
        worktreeId: 'task-1',
        chatId: 'chat-1',
        text: 'Summarize my day',
        automationDispatch: {
          ...dispatch('foreground'),
          initiated: {
            origin: { kind: 'automation', sourceId: 'automation-1' },
            presentation: 'focus',
          },
        },
      }),
    ).toThrow(
      'Untrusted chat input cannot contain the "automationDispatch" field.',
    );
  });

  it.each([
    ['foreground', 'focus'],
    ['background', 'none'],
  ] as const)(
    'a %s send to a project chat is %s, and the Orchestrator window stays shut',
    (presentation, hint) =>
      withReaction(async (ensure) => {
        await runPipelineProjectBotAction(
          {
            type: 'projects.send_message',
            projectId: 'cowork-project',
            taskId: 'entry-1',
            chatId: 'chat-1',
            text: 'Summarize my day',
          },
          automationCaller,
          { automationDispatch: dispatch(presentation) },
        );
        const sent = mockCommands.find(
          (envelope) => envelope.command.type === 'chat.send_message',
        );
        expect(
          sent?.command.type === 'chat.send_message'
            ? sent.command.automationDispatch?.initiated?.presentation
            : undefined,
        ).toBe(hint);
        await settle();
        expect(ensure).not.toHaveBeenCalled();
      }),
  );
});

const NOW = '2026-11-17T12:00:00.000Z';
const ID = 'automation-1';

async function runAutomation(
  action: AutomationAction,
  direct: string[],
  window: { opening?: 'fails'; configured?: false } = {},
): Promise<ScheduledActivityRun> {
  const activity: ScheduledActivity = {
    version: 1,
    id: ID,
    name: 'Morning summary',
    enabled: false,
    schedule: { kind: 'cron', expression: '0 9 * * *', timezone: 'local' },
    action,
    createdAt: NOW,
    updatedAt: NOW,
    failureCount: 0,
  };
  await writeFile(
    join(mockDirectory, 'automations.json'),
    JSON.stringify({
      version: 1,
      updatedAt: NOW,
      activities: [activity],
      recentRuns: [],
    }),
  );
  const { AutomationsService } = await import('../../automations/service');
  const service = new AutomationsService();
  if (window.configured !== false)
    service.configure({
      getMainWindow: () => null,
      getAppAdvisorWindow: () => null,
      openAppAdvisorWindow: () =>
        Promise.resolve({ open: true, focused: true }),
      // The service's own window calls: only the native-path one is left.
      ensureAppAdvisorWindow: (request) => {
        direct.push(`window:${request?.chatId ?? 'any'}`);
        mockOrder.push(`direct:${request?.chatId ?? 'any'}`);
        if (window.opening === 'fails')
          return Promise.reject(new Error('no display'));
        return Promise.resolve({ open: true, focused: true });
      },
      sendAppAdvisorWindowCommand: () => undefined,
    });
  const started = await service.runNow({ id: ID });
  if (!started.ok) throw new Error(`Run now refused: ${started.error}`);
  const deadline = Date.now() + 20_000;
  for (;;) {
    const history = await service.listRuns({ activityId: ID });
    const run = 'runs' in history ? history.runs[0] : undefined;
    if (run && run.status !== 'running') return run;
    if (Date.now() > deadline) throw new Error('The run did not finish');
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

describe("an automation's own run, from the automations service (CAN-4174)", () => {
  beforeEach(async () => {
    mockDirectory = await mkdtemp(join(tmpdir(), 'automation-initiation-'));
  });
  afterEach(async () => {
    await rm(mockDirectory, { recursive: true, force: true });
  });

  it('app_advisor_prompt: the window opens on the new chat, from the reaction alone', () =>
    withReaction(async (ensure) => {
      mockTabs.length = 0;
      mockEntries.length = 0;
      const direct: string[] = [];
      const run = await runAutomation(
        { type: 'app_advisor_prompt', prompt: 'Summarize my day' },
        direct,
      );
      expect(run.status).toBe('success');
      const chatId = run.target?.chatId;
      expect(chatId).toEqual(expect.any(String));
      expect(mockBotSends[0]?.automationDispatch?.initiated?.presentation).toBe(
        'focus',
      );
      await settle();
      expect(direct).toEqual([]);
      expect(ensure.mock.calls).toEqual([[{ chatId }]]);
    }));

  it('worktree_session_prompt to an Orchestrator chat: the window opens with no chat selected, from the reaction alone', () =>
    withReaction(async (ensure) => {
      const direct: string[] = [];
      const run = await runAutomation(
        {
          type: 'worktree_session_prompt',
          workspaceId: 'app-advisor',
          worktreeId: 'task-1',
          chatId: 'chat-1',
          prompt: 'Summarize my day',
        },
        direct,
      );
      expect(run).toMatchObject({ status: 'success' });
      expect(mockBotSends[0]?.automationDispatch?.initiated?.presentation).toBe(
        'open',
      );
      await settle();
      expect(direct).toEqual([]);
      expect(ensure.mock.calls).toEqual([[undefined]]);
    }));
});

// The automations service's runs with the reaction registered as Electron
// main registers it. The capture of develop's direct calls (CAN-4174 PR 4's
// first commit) is the before; these are the after. Three named deviations:
// the window comes after the accepted send instead of before it; a window
// that fails no longer fails the run; and the chat is selected right after the
// commit, which can be before its Work Entry joins a sidebar group, with the
// same end state. The native path keeps its direct call.
describe("an automation's own run, with the reaction registered (CAN-4174)", () => {
  const session = (
    extra: Partial<
      Extract<AutomationAction, { type: 'worktree_session_prompt' }>
    > = {},
  ): AutomationAction => ({
    type: 'worktree_session_prompt',
    workspaceId: 'app-advisor',
    worktreeId: 'task-1',
    chatId: 'chat-1',
    prompt: 'Summarize my day',
    ...extra,
  });

  const reaction: { fails: boolean } = { fails: false };
  let runtime: ReturnType<typeof createDesktopRuntime>;
  let registration: ReturnType<typeof registerInitiatedPresentation>;
  beforeEach(async () => {
    reaction.fails = false;
    mockDirectory = await mkdtemp(join(tmpdir(), 'automation-initiation-'));
    runtime = createDesktopRuntime({ getChatStatePort: () => mockPort });
    registration = registerInitiatedPresentation({
      dispatcher: runtime,
      surfaces: {
        ensureAppAdvisorWindow: (request) => {
          mockOrder.push(`window:${request?.chatId ?? 'any'}`);
          return reaction.fails
            ? Promise.reject(new Error('no display'))
            : Promise.resolve({ open: true, focused: true });
        },
      },
    });
    await registration.ready;
  });
  afterEach(async () => {
    registration.stop();
    await runtime.shutdown();
    await rm(mockDirectory, { recursive: true, force: true });
  });

  it('app_advisor_prompt: the window opens on the chat after the send is accepted, and never before it (deviation 1)', async () => {
    mockTabs.length = 0;
    mockEntries.length = 0;
    const run = await runAutomation(
      { type: 'app_advisor_prompt', prompt: 'Summarize my day' },
      [],
    );
    await settle();
    expect(run.status).toBe('success');
    const chatId = run.target?.chatId;
    expect(mockOrder).toEqual([`send:${chatId}`, `window:${chatId}`]);
  });

  it('app_advisor_prompt into a sidebar group: the same end state as develop, the chat selected and its Work Entry in the group (deviation 3)', async () => {
    mockTabs.length = 0;
    mockEntries.length = 0;
    const run = await runAutomation(
      {
        type: 'app_advisor_prompt',
        prompt: 'Summarize my day',
        sidebarGroupName: 'Mornings',
      },
      [],
    );
    await settle();
    expect(run.status).toBe('success');
    const chatId = run.target?.chatId;
    const taskId = mockEntries[0]?.id;
    expect(mockGroups.get(taskId ?? '')).toBe('Mornings');
    expect([...mockOrder].sort()).toEqual(
      [`group:${taskId}`, `send:${chatId}`, `window:${chatId}`].sort(),
    );
    expect(mockOrder.indexOf(`window:${chatId}`)).toBeGreaterThan(
      mockOrder.indexOf(`send:${chatId}`),
    );
  });

  it('app_advisor_prompt: a window that fails is logged with the chat, and the accepted message and the run stay as they were (deviation 2)', async () => {
    mockTabs.length = 0;
    mockEntries.length = 0;
    // Every window opener fails: on develop the run failed before sending.
    reaction.fails = true;
    const run = await runAutomation(
      { type: 'app_advisor_prompt', prompt: 'Summarize my day' },
      [],
      { opening: 'fails' },
    );
    await settle();
    const chatId = run.target?.chatId;
    // The Orchestrator send that was accepted, once.
    expect(mockBotSends).toHaveLength(1);
    const userMessageId = mockBotSends[0]?.userMessageId;
    expect(userMessageId).toEqual(expect.any(String));
    expect(run).toMatchObject({
      status: 'success',
      result: { appAdvisorChatId: chatId, userMessageId },
      target: { chatId },
    });
    expect(run.error).toBeUndefined();
    expect(mockWarn).toHaveBeenCalledWith(
      'Opening the Orchestrator window for an automation failed',
      { presentation: 'focus', chatId, error: anError },
    );
  });

  it('worktree_session_prompt to an Orchestrator chat through the port: the window opens with no chat selected, after the send (deviation 1)', async () => {
    const run = await runAutomation(session(), []);
    await settle();
    expect(run.status).toBe('success');
    expect(mockOrder).toEqual(['send:chat-1', 'window:any']);
  });

  it('worktree_session_prompt to an Orchestrator chat through the port: a window that fails is logged, and the send and run stand (deviation 2)', async () => {
    reaction.fails = true;
    const run = await runAutomation(session(), [], { opening: 'fails' });
    await settle();
    expect(run.status).toBe('success');
    expect(mockBotSends).toHaveLength(1);
    expect(mockWarn).toHaveBeenCalledWith(
      'Opening the Orchestrator window for an automation failed',
      { presentation: 'open', chatId: 'chat-1', error: anError },
    );
  });

  it('worktree_session_prompt to an Orchestrator chat on the native path: unchanged, the direct call before the send, and nothing from the reaction', async () => {
    const run = await runAutomation(session({ purpose: 'scheduled_send' }), []);
    await settle();
    expect(run.status).toBe('success');
    expect(mockOrder).toEqual(['direct:any', 'send:chat-1']);
    expect(mockBotSends[0]?.automationDispatch?.initiated).toBeUndefined();
  });

  it('worktree_session_prompt on the native path: a direct window that fails still fails the run before any send, as on develop', async () => {
    const run = await runAutomation(
      session({ purpose: 'scheduled_send' }),
      [],
      {
        opening: 'fails',
      },
    );
    expect(run.status).toBe('failure');
    expect(mockOrder).toEqual(['direct:any']);
    expect(mockBotSends).toEqual([]);
  });
});

// CAN-4174 PR 5: the window outcome of every automation path, as captured on
// develop before the window became a reaction (PR 4's first commit, 957481f,
// and #9721), set against what the reaction path does now. A row is either
// equal on its end state or one of the three named deviations: D1, the window
// comes after the accepted send (so a refused send brings up none); D2, a
// window that fails no longer fails the run; D3, a created chat is selected
// right after the commit, which can be before its Work Entry joins a sidebar
// group. Any other difference fails.
describe('the window outcome of every automation path, develop against the reaction (CAN-4174 equivalence)', () => {
  interface Outcome {
    /** The window's end state: none, up with no chat selected, or on a chat. */
    window: 'none' | 'open' | 'chat';
    /** How many times a chat was selected. */
    selections: number;
    /** The run's status; absent for a send made straight through the port. */
    status?: 'success' | 'failure';
    /** Whether the message was accepted. */
    accepted: boolean;
    /** The sidebar group the run's new Work Entry joined, if any. */
    group?: string;
  }

  type Verdict =
    | { kind: 'equal' }
    | { kind: 'D1'; differs: (keyof Outcome)[] }
    | { kind: 'D2'; differs: (keyof Outcome)[] }
    | { kind: 'D3'; differs: (keyof Outcome)[] };

  interface Row {
    name: string;
    develop: Outcome;
    verdict: Verdict;
    /** The window calls that run and succeed; failing ones leave no window. */
    windowsFail?: boolean;
    /** The send must come before any window call on the reaction path. */
    windowAfterSend?: boolean;
    run: () => Promise<{ status?: 'success' | 'failure'; group?: string }>;
  }

  const reaction: { fails: boolean } = { fails: false };
  let runtime: ReturnType<typeof createDesktopRuntime>;
  let registration: ReturnType<typeof registerInitiatedPresentation>;
  beforeEach(async () => {
    reaction.fails = false;
    mockTabs.splice(0, mockTabs.length, { id: 'chat-1', kind: 'chat' });
    mockEntries.splice(0, mockEntries.length, { id: 'task-1' });
    mockDirectory = await mkdtemp(join(tmpdir(), 'automation-equivalence-'));
    runtime = createDesktopRuntime({ getChatStatePort: () => mockPort });
    registration = registerInitiatedPresentation({
      dispatcher: runtime,
      surfaces: {
        ensureAppAdvisorWindow: (request) => {
          mockOrder.push(`window:${request?.chatId ?? 'any'}`);
          return reaction.fails
            ? Promise.reject(new Error('no display'))
            : Promise.resolve({ open: true, focused: true });
        },
      },
    });
    await registration.ready;
  });
  afterEach(async () => {
    registration.stop();
    await runtime.shutdown();
    await rm(mockDirectory, { recursive: true, force: true });
  });

  const session = (
    extra: Partial<
      Extract<AutomationAction, { type: 'worktree_session_prompt' }>
    > = {},
  ): AutomationAction => ({
    type: 'worktree_session_prompt',
    workspaceId: 'app-advisor',
    worktreeId: 'task-1',
    chatId: 'chat-1',
    prompt: 'Summarize my day',
    ...extra,
  });

  const newEntry = (): void => {
    mockTabs.length = 0;
    mockEntries.length = 0;
  };

  const automationRun = async (
    action: AutomationAction,
    options: { opening?: 'fails'; configured?: false } = {},
  ): Promise<{ status: 'success' | 'failure'; group?: string }> => {
    const run = await runAutomation(action, [], options);
    const taskId = mockEntries[0]?.id;
    const group = taskId === undefined ? undefined : mockGroups.get(taskId);
    return {
      status: run.status === 'success' ? 'success' : 'failure',
      ...(group === undefined ? {} : { group }),
    };
  };

  const rows: Row[] = [
    {
      name: 'app_advisor_prompt in a new Work Entry',
      develop: {
        window: 'chat',
        selections: 1,
        status: 'success',
        accepted: true,
      },
      verdict: { kind: 'equal' },
      windowAfterSend: true,
      run: () => {
        newEntry();
        return automationRun({
          type: 'app_advisor_prompt',
          prompt: 'Summarize my day',
        });
      },
    },
    {
      name: 'app_advisor_prompt in an existing Work Entry',
      develop: {
        window: 'chat',
        selections: 1,
        status: 'success',
        accepted: true,
      },
      verdict: { kind: 'equal' },
      windowAfterSend: true,
      run: () =>
        automationRun({
          type: 'app_advisor_prompt',
          prompt: 'Summarize my day',
          workEntryId: 'task-1',
        }),
    },
    {
      name: 'app_advisor_prompt into a sidebar group',
      develop: {
        window: 'chat',
        selections: 1,
        status: 'success',
        accepted: true,
        group: 'Mornings',
      },
      verdict: { kind: 'D3', differs: [] },
      run: () => {
        newEntry();
        return automationRun({
          type: 'app_advisor_prompt',
          prompt: 'Summarize my day',
          sidebarGroupName: 'Mornings',
        });
      },
    },
    {
      name: 'app_advisor_prompt whose message is refused',
      develop: {
        window: 'open',
        selections: 0,
        status: 'failure',
        accepted: false,
      },
      verdict: { kind: 'D1', differs: ['window'] },
      run: () => {
        newEntry();
        mockRefusal.next = new Error('The Orchestrator refused this message.');
        return automationRun({
          type: 'app_advisor_prompt',
          prompt: 'Summarize my day',
        });
      },
    },
    {
      name: 'app_advisor_prompt whose window fails to open',
      develop: {
        window: 'none',
        selections: 0,
        status: 'failure',
        accepted: false,
      },
      verdict: { kind: 'D2', differs: ['status', 'accepted'] },
      windowsFail: true,
      run: () => {
        newEntry();
        reaction.fails = true;
        return automationRun(
          { type: 'app_advisor_prompt', prompt: 'Summarize my day' },
          { opening: 'fails' },
        );
      },
    },
    {
      name: 'worktree_session_prompt to an Orchestrator chat through the port',
      develop: {
        window: 'open',
        selections: 0,
        status: 'success',
        accepted: true,
      },
      verdict: { kind: 'equal' },
      windowAfterSend: true,
      run: () => automationRun(session()),
    },
    {
      name: 'worktree_session_prompt to an Orchestrator chat on the native path',
      develop: {
        window: 'open',
        selections: 0,
        status: 'success',
        accepted: true,
      },
      verdict: { kind: 'equal' },
      run: () => automationRun(session({ purpose: 'scheduled_send' })),
    },
    {
      name: "a workflow step's send to an Orchestrator chat",
      develop: { window: 'none', selections: 0, accepted: true },
      verdict: { kind: 'equal' },
      run: async () => {
        await runPipelineProjectBotAction(
          {
            type: 'bots.send_message',
            botId: 'app_advisor',
            taskId: 'task-1',
            chatId: 'chat-1',
            text: 'Summarize my day',
          },
          workflowCaller,
          { automationDispatch: dispatch('foreground') },
        );
        return {};
      },
    },
    {
      name: "an automation's foreground and background sends to a project chat",
      develop: { window: 'none', selections: 0, accepted: true },
      verdict: { kind: 'equal' },
      run: async () => {
        for (const presentation of ['foreground', 'background'] as const)
          await runPipelineProjectBotAction(
            {
              type: 'projects.send_message',
              projectId: 'cowork-project',
              taskId: 'entry-1',
              chatId: 'chat-1',
              text: 'Summarize my day',
            },
            automationCaller,
            { automationDispatch: dispatch(presentation) },
          );
        return {};
      },
    },
    {
      name: 'app_advisor_prompt when the service is not configured',
      develop: {
        window: 'none',
        selections: 0,
        status: 'failure',
        accepted: false,
      },
      verdict: { kind: 'equal' },
      run: () => {
        newEntry();
        return automationRun(
          { type: 'app_advisor_prompt', prompt: 'Summarize my day' },
          { configured: false },
        );
      },
    },
  ];

  const observe = (
    result: { status?: 'success' | 'failure'; group?: string },
    windowsFail: boolean,
  ): Outcome => {
    const calls = windowsFail
      ? []
      : mockOrder.filter(
          (entry) => entry.startsWith('window:') || entry.startsWith('direct:'),
        );
    const selections = calls.filter((entry) => !entry.endsWith(':any')).length;
    const accepted =
      mockBotSends.length > 0 ||
      mockCommands.some(
        (envelope) => envelope.command.type === 'chat.send_message',
      );
    return {
      window: selections > 0 ? 'chat' : calls.length > 0 ? 'open' : 'none',
      selections,
      ...(result.status === undefined ? {} : { status: result.status }),
      accepted,
      ...(result.group === undefined ? {} : { group: result.group }),
    };
  };

  it.each(rows.map((row) => [row.name, row] as const))(
    '%s: equal to develop or a named deviation',
    async (_name, row) => {
      const result = await row.run();
      await settle();
      const now = observe(result, row.windowsFail === true);
      const keys = new Set<keyof Outcome>([
        ...(Object.keys(row.develop) as (keyof Outcome)[]),
        ...(Object.keys(now) as (keyof Outcome)[]),
      ]);
      const differs = [...keys].filter((key) => row.develop[key] !== now[key]);
      expect({ verdict: row.verdict.kind, differs }).toEqual({
        verdict: row.verdict.kind,
        differs: row.verdict.kind === 'equal' ? [] : row.verdict.differs,
      });
      if (row.windowAfterSend) {
        const firstWindow = mockOrder.findIndex(
          (entry) => entry.startsWith('window:') || entry.startsWith('direct:'),
        );
        const firstSend = mockOrder.findIndex((entry) =>
          entry.startsWith('send:'),
        );
        expect(firstSend).toBeGreaterThanOrEqual(0);
        expect(firstWindow).toBeGreaterThan(firstSend);
      }
    },
  );
});

// CAN-7375: an explicit Bot send checks access before any target lookup and
// reports a Bot that is not registered as unknown_bot, whatever its ID looks
// like. Creation keeps its hidden not_found for an unknown Bot, as on develop.
describe('Bot refusals of explicit sends and creations, as on develop (CAN-7375)', () => {
  const malformed = 'bot_missing';
  const unregistered = 'bot_01hzzzzzzzzzzzzzzzzzzzzzzz';
  const refusal = (
    run: Promise<unknown>,
  ): Promise<{ code: unknown; message: unknown }> =>
    run.then(
      () => ({ code: 'accepted', message: '' }),
      (error: unknown) => ({
        code:
          error instanceof Error && 'code' in error ? error.code : 'untyped',
        message: error instanceof Error ? error.message : '',
      }),
    );
  const send = (botId: string): Promise<unknown> =>
    dispatchAgentChatSend(
      {
        type: 'bots.send_message',
        botId,
        taskId: 'task-1',
        chatId: 'chat-1',
        text: 'Summarize my day',
      },
      { caller: automationCaller },
    );
  const create = (botId: string): Promise<unknown> =>
    dispatchAgentChatCreation(
      {
        type: 'bots.create_task',
        botId,
        title: 'Morning summary',
        initialMessage: 'Summarize my day',
      },
      { caller: automationCaller },
    );

  beforeEach(() => {
    mockBotRegistry.only = new Set(['app_advisor']);
  });

  it.each([malformed, unregistered])(
    'a send to %s while Bot access is off is refused for access first',
    async (botId) => {
      mockBotRegistry.accessDenied = true;
      await expect(refusal(send(botId))).resolves.toEqual({
        code: 'advisor_access_disabled',
        message: 'The target chat is not available.',
      });
      expect(mockBotSends).toHaveLength(0);
    },
  );

  it.each([malformed, unregistered])(
    'a send to %s with Bot access on is a typed unknown Bot',
    async (botId) => {
      await expect(refusal(send(botId))).resolves.toEqual({
        code: 'unknown_bot',
        message: 'Bot was not found.',
      });
      expect(mockBotSends).toHaveLength(0);
    },
  );

  it.each([
    ['off', true],
    ['on', false],
  ] as const)(
    'a creation for a malformed Bot ID with Bot access %s keeps its hidden not_found',
    async (_access, accessDenied) => {
      mockBotRegistry.accessDenied = accessDenied;
      await expect(refusal(create(malformed))).resolves.toEqual({
        code: 'not_found',
        message: 'The target chat is not available.',
      });
      expect(mockCommands).toHaveLength(0);
    },
  );

  it('a creation for an unregistered Bot with Bot access on keeps its hidden not_found', async () => {
    await expect(refusal(create(unregistered))).resolves.toEqual({
      code: 'not_found',
      message: 'The target chat is not available.',
    });
    expect(mockCommands).toHaveLength(0);
  });
});

// CAN-9023: the Orchestrator's own Task opens beside its Primary only for
// the canonical `bots.create_task` action, whose receipt names its scope. The
// legacy `advisor-chat.*` actions promise `{ workEntryId, chatId }` naming a
// registered Work Entry, which their later sends and chats address, so they
// keep creating one while Bots is on and the Primary is named.
describe('the legacy advisor-chat actions beside a named Primary (CAN-9023)', () => {
  const source = {
    projectId: 'app-advisor',
    worktreeId: 'task-1',
    chatId: 'chat-1',
  };
  const surfaces = {} as AppAdvisorToolRuntimeSurfaces;
  // The `{ workEntryId, chatId }` the legacy actions return.
  const createdIds = (
    result: unknown,
  ): { workEntryId: string; chatId: string } => {
    const ids = result as { workEntryId?: unknown; chatId?: unknown } | null;
    if (typeof ids?.workEntryId !== 'string' || typeof ids.chatId !== 'string')
      throw new Error('No { workEntryId, chatId } result.');
    return { workEntryId: ids.workEntryId, chatId: ids.chatId };
  };

  beforeEach(() => {
    mockBotRegistry.only = new Set(['app_advisor']);
    mockPrimary.chatId = 'primary-chat';
  });

  it('create_entry returns a registered Work Entry, and send_message and create_chat on it succeed', () =>
    // Creation commits through the desktop runtime, as every chat here does.
    withReaction(async () => {
      const created = await dispatchAdvisorChatAction(
        {
          type: 'advisor-chat.create_entry',
          title: 'Plan the week',
          text: 'Plan the week',
        },
        source,
        surfaces,
      );
      expect(created).toEqual({ ok: true, result: anObject });
      const { workEntryId, chatId } = createdIds(created.result);
      expect(workEntryId).not.toBe('home');
      expect(mockEntries.map((entry) => entry.id)).toContain(workEntryId);
      expect(mockTabScopes.get(chatId)).toBe(workEntryId);

      await expect(
        dispatchAdvisorChatAction(
          { type: 'advisor-chat.send_message', chatId, text: 'And Friday?' },
          source,
          surfaces,
        ),
      ).resolves.toEqual({ ok: true, result: { workEntryId, chatId } });

      const another = await dispatchAdvisorChatAction(
        {
          type: 'advisor-chat.create_chat',
          workEntryId,
          text: 'A second look',
        },
        source,
        surfaces,
      );
      expect(another).toMatchObject({ ok: true, result: { workEntryId } });
      const anotherChatId = createdIds(another.result).chatId;
      expect(anotherChatId).not.toBe(chatId);
      expect(mockTabScopes.get(anotherChatId)).toBe(workEntryId);
      expect(
        mockCommands.some(
          (envelope) =>
            envelope.worktreeId === 'home' ||
            envelope.worktreeId === 'primary-chat',
        ),
      ).toBe(false);
    }));

  it("the canonical bots.create_task, with its opt-in, opens the Orchestrator's own Task beside the Primary", () =>
    withReaction(async () => {
      const receipt = await dispatchAgentChatCreation(
        {
          type: 'bots.create_task',
          botId: 'app_advisor',
          title: 'Own tab check',
          initialMessage: 'Say hi',
        },
        {
          caller: { kind: 'app_advisor', source },
          watcherDestination: source,
          ownTaskPrimaryTab: true,
        },
      );
      expect(receipt).toMatchObject({
        taskCreated: false,
        address: { taskId: 'home' },
      });
      expect(mockEntries.map((entry) => entry.id)).toEqual(['task-1']);
      expect(mockTabScopes.get(receipt.address.chatId)).toBe('home');
    }));
});

// Settings, Models (#10559): a send nobody sees that names no model never
// moves from a saved local (Ollama) default to a hosted model. A creation
// that sends a first message may reuse the task's blank tab, and the message
// then runs on the tab's model. A tab that only inherited the default may
// hold the hosted model the default fell back to while the local one could
// not run, so it is not reused: the new chat's default seed refuses instead.
// A model a person picked in the tab, and one the tab was created with, are
// their choice.
describe('a first message into a reusable blank Cowork tab, on a saved local default (#10559)', () => {
  const LOCAL = 'ollama-codellama';
  const HOSTED = 'opus[1m]';
  const handRunStep = {
    kind: 'pipeline' as const,
    source: {
      kind: 'step' as const,
      executionId: 'execution-1',
      pipelineId: 'pipeline-1',
      pipelineName: 'Summary',
      stepId: 'send',
      owner: { kind: 'personal' as const },
    },
  };
  // The send needs the desktop runtime the other cases here run on.
  const createWithMessage = async (
    caller: typeof handRunStep | typeof automationCaller = handRunStep,
  ): Promise<unknown> => {
    let outcome: unknown;
    await withReaction(async () => {
      outcome = await runPipelineProjectBotAction(
        {
          type: 'projects.create_task_chat',
          projectId: 'cowork-project',
          taskId: 'entry-1',
          initialMessage: 'Summarize my notes',
        },
        caller,
        {},
      );
    });
    return outcome;
  };
  const commands = (): string[] =>
    mockCommands.map(({ command }) =>
      command.type === 'chat.send_message'
        ? `${command.type}:${command.chatId}`
        : command.type,
    );
  const blankTab = (tab: {
    model?: string;
    defaultStampModel?: string;
    modelExplicitlyChosen?: boolean;
  }): void => {
    mockTabs.splice(0, mockTabs.length, { id: 'chat-1', kind: 'chat', ...tab });
  };
  const REFUSAL = {
    code: 'target_not_ready',
    message: 'No model is available for a new chat.',
  };

  beforeEach(() => {
    mockReuse.on = true;
    mockReuse.savedLocal = true;
  });

  it.each([
    ['a hand-run workflow step', handRunStep],
    ["an automation's run", automationCaller],
  ])(
    'is refused on a tab that inherited the hosted fallback, with nothing written (%s)',
    async (_name, caller) => {
      blankTab({ model: HOSTED, defaultStampModel: HOSTED });
      await expect(createWithMessage(caller)).rejects.toMatchObject(REFUSAL);
      expect(commands()).toEqual([]);
    },
  );

  it('is refused on an old tab that holds no model', async () => {
    blankTab({});
    await expect(createWithMessage()).rejects.toMatchObject(REFUSAL);
    expect(commands()).toEqual([]);
  });

  it('is sent into a tab on the local default', async () => {
    mockReuse.runtimeLocal = true;
    blankTab({ model: LOCAL, defaultStampModel: LOCAL });
    await createWithMessage();
    expect(commands()).toEqual(['chat.send_message:chat-1']);
  });

  it('is sent into a tab whose hosted model a person picked in its composer', async () => {
    blankTab({
      model: HOSTED,
      defaultStampModel: HOSTED,
      modelExplicitlyChosen: true,
    });
    await createWithMessage();
    expect(commands()).toEqual(['chat.send_message:chat-1']);
  });

  it('is sent into a tab created with a model of its own (no default stamp)', async () => {
    blankTab({ model: 'sonnet' });
    await createWithMessage();
    expect(commands()).toEqual(['chat.send_message:chat-1']);
  });

  it('is sent into an inherited hosted tab when the saved default is hosted', async () => {
    mockReuse.savedLocal = false;
    blankTab({ model: HOSTED, defaultStampModel: HOSTED });
    await createWithMessage();
    expect(commands()).toEqual(['chat.send_message:chat-1']);
  });

  it('a reuse without a first message is unchanged', async () => {
    blankTab({ model: HOSTED, defaultStampModel: HOSTED });
    await expect(
      runPipelineProjectBotAction(
        {
          type: 'projects.create_task_chat',
          projectId: 'cowork-project',
          taskId: 'entry-1',
        },
        handRunStep,
        {},
      ),
    ).resolves.toMatchObject({
      address: { chatId: 'chat-1' },
      chatCreated: false,
    });
    expect(commands()).toEqual([]);
  });
});
