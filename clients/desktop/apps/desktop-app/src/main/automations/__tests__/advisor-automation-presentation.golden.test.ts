// CAN-4174 capture golden: what an App Advisor automation run does with the
// App Advisor window today, pinned on unchanged code before CAN-4174 makes
// the window a reaction to the run instead of a step of it. The real
// automations service runs a native `app_advisor_prompt` from a temporary
// automations file, started as `automations:run-now` starts it, through
// the service's runNow. Only the shared bot port that creates the Work Entry and
// chat and accepts the message is replaced at its boundary, together with
// the App Advisor Work Entry list, so the order of the window calls and the
// send can be read from one event log.
//
// CAN-4174 PR 4 made the window a reaction to the accepted send
// (app-advisor/initiated-presentation.ts, pinned by its own goldens), so the
// service itself now opens no window: none before the send, none after it,
// and a refused send leaves the window alone. Everything else here is
// unchanged from the capture.
//
// CAN-7405 adds the model an Orchestrator automation that names none starts
// on with Labs › Bots on: the Default Bot model, through the same stored
// profile replacement as #10559.
//
// #10559 adds the model of a scheduled Cowork prompt that names none: the
// same real service runs a native `standalone_prompt`. For those tests only,
// the preferences file is replaced by the real normalization of a stored
// profile, and the lane resolution, the Cowork folder guard and the run's
// owner check are replaced at their boundaries; every other test here reads
// through the real modules.
import { access, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type {
  AutomationAction,
  PreferencesData,
  ScheduledActivity,
  ScheduledActivityRun,
} from '@canopy/desktop-shared/types';
import type * as Types from '@canopy/desktop-shared/types';
import type * as BotsGate from '../../bots/gate';
import type * as CatalogFacts from '@canopy/desktop-shared/node/preferences/catalog-model-facts';
import type * as NormalizationEnvironment from '@canopy/desktop-shared/node/preferences/normalization-environment';
import type * as NormalizePreferences from '@canopy/desktop-shared/node/preferences/normalize-preferences';
import type * as CoworkGuard from '../../lib/cowork-folder-guard';
import type * as WorkEntries from '../../lib/cowork-work-entries';
import type * as LaneResolver from '../../lib/default-model-lane-resolver';
import type * as Paths from '../../lib/paths';
import type * as PreferencesStore from '../../lib/preferences-store';
import type * as ResourceContext from '../../lib/resource-context';
import type * as BackgroundContext from '../../services/background-execution-context';
import type * as AutomationSend from '../automation-send';
import type * as NativeChatDispatch from '../native-chat-dispatch';
import type { AutomationsService } from '../service';

let mockDirectory = '';
const mockEvents: string[] = [];
const mockSends: { action: unknown; options: Record<string, unknown> }[] = [];
const mockPort: { refuse?: Error; workEntryIds: string[] } = {
  workEntryIds: [],
};
const mockWindow: { selectionFails: boolean } = { selectionFails: false };

// A scheduled Cowork prompt's model (#10559). Unset, every module below is
// the real one.
const mockModel: {
  /** The stored preferences, normalized as the preferences file is. */
  stored?: Record<string, unknown>;
  /** The local models Ollama can run right now. */
  ollama: string[];
  /** What the lane resolution answers, as the resolver would. */
  lane?: string;
  /** The scopes whose default lane was resolved. */
  laneCalls: string[];
} = { ollama: [], laneCalls: [] };

function mockPreferencesView(view: 'persisted' | 'runtime'): PreferencesData {
  const types = jest.requireActual<typeof Types>(
    '@canopy/desktop-shared/types',
  );
  types.initClaudeModels([
    { id: 'opus[1m]', label: 'Opus' },
    { id: 'sonnet', label: 'Sonnet' },
  ]);
  types.initCodexModels([{ id: 'gpt-6.1-sol', label: 'Codex default' }]);
  types.initOllamaModels(
    mockModel.ollama.map((id) => ({
      id,
      rawModelId: id.replace('ollama-', ''),
      label: id,
      show: { capabilities: ['completion', 'tools'] },
    })),
  );
  jest
    .requireActual<
      typeof NormalizationEnvironment
    >('@canopy/desktop-shared/node/preferences/normalization-environment')
    .installPreferencesNormalizationEnvironment(
      jest
        .requireActual<
          typeof CatalogFacts
        >('@canopy/desktop-shared/node/preferences/catalog-model-facts')
        .createCatalogPreferencesModelFacts({
          status: (model) =>
            types.resolveKnownModel(model) ? 'available' : 'unavailable',
          ollamaEnabled: () => true,
          shortcutPlatform: () => 'darwin',
        }),
    );
  return jest
    .requireActual<
      typeof NormalizePreferences
    >('@canopy/desktop-shared/node/preferences/normalize-preferences')
    .normalizePreferences(mockModel.stored, view);
}

jest.mock('../../lib/paths', () => ({
  ...jest.requireActual<typeof Paths>('../../lib/paths'),
  getAutomationsFilePath: (): string => join(mockDirectory, 'automations.json'),
  getChatProjectsFilePath: (): string =>
    join(mockDirectory, 'chat-projects.json'),
  getDataDir: (): string => mockDirectory,
}));
jest.mock('../../lib/preferences-store', () => {
  const actual = jest.requireActual<typeof PreferencesStore>(
    '../../lib/preferences-store',
  );
  return {
    ...actual,
    readPreferencesFile: (): Promise<PreferencesData> =>
      mockModel.stored === undefined
        ? actual.readPreferencesFile()
        : Promise.resolve(mockPreferencesView('runtime')),
    readPersistedPreferencesFile: (): Promise<PreferencesData> =>
      mockModel.stored === undefined
        ? actual.readPersistedPreferencesFile()
        : Promise.resolve(mockPreferencesView('persisted')),
  };
});
jest.mock('../../lib/default-model-lane-resolver', () => {
  const actual = jest.requireActual<typeof LaneResolver>(
    '../../lib/default-model-lane-resolver',
  );
  return {
    ...actual,
    resolveOptionalLaneAwareDefaultSelection: (
      ...args: Parameters<
        typeof actual.resolveOptionalLaneAwareDefaultSelection
      >
    ): ReturnType<typeof actual.resolveOptionalLaneAwareDefaultSelection> => {
      if (mockModel.stored === undefined)
        return actual.resolveOptionalLaneAwareDefaultSelection(...args);
      mockModel.laneCalls.push(args[1]);
      const selection =
        mockModel.lane === undefined
          ? undefined
          : { model: mockModel.lane, thinkingLevel: 'high' as const };
      return Promise.resolve({
        selection,
        requireModel: () => {
          if (!selection)
            throw new actual.NoDispatchableModelError('billing-lane');
          return selection;
        },
      });
    },
  };
});
jest.mock('../../lib/cowork-folder-guard', () => {
  const actual = jest.requireActual<typeof CoworkGuard>(
    '../../lib/cowork-folder-guard',
  );
  return {
    ...actual,
    assertCoworkWorkspaceRootPresent: (projectId: string): Promise<void> =>
      mockModel.stored === undefined
        ? actual.assertCoworkWorkspaceRootPresent(projectId)
        : Promise.resolve(),
  };
});
jest.mock('../../services/background-execution-context', () => {
  const actual = jest.requireActual<typeof BackgroundContext>(
    '../../services/background-execution-context',
  );
  return {
    ...actual,
    authorizeBackgroundExecution: (
      ...args: Parameters<typeof actual.authorizeBackgroundExecution>
    ): ReturnType<typeof actual.authorizeBackgroundExecution> =>
      mockModel.stored === undefined
        ? actual.authorizeBackgroundExecution(...args)
        : Promise.resolve({ allow: true }),
  };
});
jest.mock('../../lib/resource-context', () => ({
  ...jest.requireActual<typeof ResourceContext>('../../lib/resource-context'),
  resourceContextEnabled: (): boolean => false,
}));
jest.mock('../../lib/cowork-work-entries', () => ({
  ...jest.requireActual<typeof WorkEntries>('../../lib/cowork-work-entries'),
  listWorkEntryIds: (): Promise<string[]> =>
    Promise.resolve([...mockPort.workEntryIds]),
}));
jest.mock('../automation-send', () => ({
  ...jest.requireActual<typeof AutomationSend>('../automation-send'),
  dispatchAutomationCreation: (
    action: { type: string; taskId?: string },
    _caller: unknown,
    options: Record<string, unknown>,
  ): Promise<unknown> => {
    mockEvents.push(`send:${action.type}`);
    mockSends.push({ action, options });
    if (mockPort.refuse) return Promise.reject(mockPort.refuse);
    const taskId = action.taskId ?? 'task-new';
    const address = { botId: 'app_advisor', taskId, chatId: 'chat-new' };
    return Promise.resolve({
      address,
      taskCreated: action.taskId === undefined,
      chatCreated: true,
      input: {
        address,
        acceptedAt: new Date().toISOString(),
        watcherReceipts: [],
        disposition: 'started',
        messageId: 'message-accepted',
      },
    });
  },
}));
// #7337 (CAN-5479 deferred item 2) refuses the native chat dispatch to a chat
// automation that converts to a workflow. These fixtures convert, but the
// native path they pin still serves the automations that stay native (D4
// sends, D11 agent settings, an Agent-route pin), so the gate is open unless
// a test closes it.
const mockGate: { open: boolean } = { open: true };
// Labs › Bots (CAN-7405). Off, the real gate's answer in a test.
const mockBots: { on: boolean } = { on: false };
jest.mock('../../bots/gate', () => ({
  ...jest.requireActual<typeof BotsGate>('../../bots/gate'),
  isBotsExperimentEnabled: (): boolean => mockBots.on,
}));
jest.mock('../native-chat-dispatch', () => {
  const actual = jest.requireActual<typeof NativeChatDispatch>(
    '../native-chat-dispatch',
  );
  return {
    refusesNativeChatDispatch: (activity: ScheduledActivity): boolean =>
      !mockGate.open && actual.refusesNativeChatDispatch(activity),
  };
});
jest.setTimeout(30_000);

const NOW = '2026-11-16T12:00:00.000Z';
const ID = 'advisor-automation';

type AdvisorAction = Extract<AutomationAction, { type: 'app_advisor_prompt' }>;

function advisorActivity(
  overrides: Partial<AdvisorAction> = {},
): ScheduledActivity {
  return {
    version: 1,
    id: ID,
    name: 'Morning summary',
    enabled: false,
    schedule: { kind: 'cron', expression: '0 9 * * *', timezone: 'local' },
    action: {
      type: 'app_advisor_prompt',
      prompt: 'Summarize my day',
      ...overrides,
    },
    createdAt: NOW,
    updatedAt: NOW,
    failureCount: 0,
  };
}

async function seed(activity: ScheduledActivity): Promise<void> {
  await writeFile(
    join(mockDirectory, 'automations.json'),
    JSON.stringify({
      version: 1,
      updatedAt: NOW,
      activities: [activity],
      recentRuns: [],
    }),
  );
}

let service: AutomationsService;

function configure(): void {
  service.configure({
    getMainWindow: () => null,
    getAppAdvisorWindow: () => null,
    openAppAdvisorWindow: (request) => {
      mockEvents.push(`open:${request?.chatId ?? ''}`);
      return Promise.resolve({ open: true, focused: true });
    },
    ensureAppAdvisorWindow: (request) => {
      mockEvents.push(`window:${request?.chatId ?? 'any'}`);
      if (request?.chatId !== undefined && mockWindow.selectionFails)
        return Promise.reject(new Error('no display'));
      return Promise.resolve({ open: true, focused: true });
    },
    sendAppAdvisorWindowCommand: (command) => {
      mockEvents.push(`command:${command.type}`);
    },
  });
}

/** Run the automation now and return its run once it has ended. */
async function runToEnd(): Promise<ScheduledActivityRun> {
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

beforeEach(async () => {
  jest.resetModules();
  mockEvents.length = 0;
  mockSends.length = 0;
  delete mockPort.refuse;
  mockPort.workEntryIds = [];
  mockWindow.selectionFails = false;
  mockGate.open = true;
  mockBots.on = false;
  delete mockModel.stored;
  delete mockModel.lane;
  mockModel.ollama = [];
  mockModel.laneCalls.length = 0;
  mockDirectory = await mkdtemp(join(tmpdir(), 'advisor-automation-golden-'));
  const { AutomationsService: Service } = await import('../service');
  service = new Service();
});

afterEach(async () => {
  await rm(mockDirectory, { recursive: true, force: true });
});

describe('App Advisor automation runs and the App Advisor window (CAN-4174 capture)', () => {
  it('creates a Work Entry and chat and succeeds on acceptance, opening no window itself', async () => {
    await seed(advisorActivity());
    configure();

    const run = await runToEnd();

    expect(mockEvents).toEqual(['send:bots.create_task']);
    expect(run).toMatchObject({
      status: 'success',
      result: {
        appAdvisorChatId: 'chat-new',
        userMessageId: 'message-accepted',
      },
      target: { chatId: 'chat-new' },
    });
    expect(mockSends[0]).toMatchObject({
      action: {
        type: 'bots.create_task',
        botId: 'app_advisor',
        title: 'Morning summary',
        initialMessage: 'Summarize my day',
      },
      options: {
        actionType: 'app_advisor_prompt',
        automationDispatch: {
          automationName: 'Morning summary',
          presentation: 'foreground',
        },
      },
    });
  });

  it('refuses Run now of a chat automation that converts before any run exists, sending nothing and opening no window', async () => {
    mockGate.open = false;
    const marker = join(mockDirectory, 'if-command-ran');
    await seed({
      ...advisorActivity(),
      ifCommand: `node -e "require('fs').writeFileSync(process.argv[1], '')" ${JSON.stringify(marker)}`,
    });
    configure();

    const started = await service.runNow({ id: ID });

    expect(started).toEqual({
      ok: false,
      error:
        'This automation has to move to a workflow before it can run. Restart the app to move it, then run it again.',
    });
    expect(mockEvents).toEqual([]);
    // No run was recorded, so no occurrence is spent, and its If command
    // never ran.
    const stored: unknown = JSON.parse(
      await readFile(join(mockDirectory, 'automations.json'), 'utf8'),
    );
    expect(stored).toMatchObject({ recentRuns: [] });
    expect(stored).not.toHaveProperty('activities.0.lastScheduledFor');
    await expect(access(marker)).rejects.toThrow();
  });

  it('opens a new chat in an existing Work Entry the same way', async () => {
    mockPort.workEntryIds = ['entry-existing'];
    await seed(advisorActivity({ workEntryId: 'entry-existing' }));
    configure();

    const run = await runToEnd();

    expect(mockEvents).toEqual(['send:bots.create_task_chat']);
    expect(mockSends[0]).toMatchObject({
      action: {
        type: 'bots.create_task_chat',
        botId: 'app_advisor',
        taskId: 'entry-existing',
        initialMessage: 'Summarize my day',
      },
    });
    expect(run).toMatchObject({
      status: 'success',
      result: { appAdvisorChatId: 'chat-new' },
    });
  });

  it('refuses a Work Entry that is gone before the window or the send', async () => {
    await seed(advisorActivity({ workEntryId: 'entry-gone' }));
    configure();

    const run = await runToEnd();

    expect(mockEvents).toEqual([]);
    expect(run).toMatchObject({ status: 'failure' });
    expect(run.error).toContain('entry-gone');
  });

  it('fails the run when the message is not accepted, exactly as before, and opens no window', async () => {
    mockPort.refuse = new Error('The Orchestrator refused this message.');
    await seed(advisorActivity());
    configure();

    const run = await runToEnd();

    expect(mockEvents).toEqual(['send:bots.create_task']);
    expect(run).toMatchObject({ status: 'failure' });
    expect(run.result?.appAdvisorChatId).toBeUndefined();
    // The run record a refusal leaves, which CAN-4174 PR 4 must not change.
    expect({
      status: run.status,
      error: run.error,
      result: run.result,
      target: run.target,
    }).toEqual({
      status: 'failure',
      error: 'The Orchestrator refused this message.',
      result: undefined,
      target: undefined,
    });
  });

  it('keeps an accepted run successful whatever the window does, since the service no longer shows the chat', async () => {
    mockWindow.selectionFails = true;
    await seed(advisorActivity());
    configure();

    const run = await runToEnd();

    expect(mockEvents).toEqual(['send:bots.create_task']);
    expect(run).toMatchObject({
      status: 'success',
      result: { appAdvisorChatId: 'chat-new' },
    });
  });

  it('fails the run before any send when the service has no window surfaces', async () => {
    await seed(advisorActivity());

    const run = await runToEnd();

    expect(mockSends).toEqual([]);
    expect(run).toMatchObject({ status: 'failure' });
    expect(run.error).toContain('not configured');
  });
});

// Settings, Models (#10559): one default model for new chats, so a scheduled
// Cowork prompt that names no model takes the code default. Nobody sees its
// model before the prompt is sent. When the saved default is a local (Ollama)
// model that cannot run, the runtime preferences and the default lane fall
// back to a hosted model, which a new chat shows in its composer; the run is
// refused instead, as a billing dead end is.
describe('a scheduled Cowork prompt that names no model, on a saved local default (#10559)', () => {
  const COWORK_LOCAL = 'ollama-qwen3-coder';
  const CODE_LOCAL = 'ollama-codellama';
  const HOSTED = {
    claude: { model: 'opus[1m]', thinkingLevel: 'high' },
    codex: { model: 'gpt-6.1-sol', thinkingLevel: 'high' },
    aiCredits: null,
  };
  /** As an earlier release stored it: both defaults local, on two models. */
  const BOTH_LOCAL = {
    defaultChatProvider: 'ollama',
    defaultChatModelByProvider: {
      ...HOSTED,
      ollama: { model: COWORK_LOCAL, thinkingLevel: 'low' },
    },
    defaultWorktreeProvider: 'ollama',
    defaultWorktreeModelByProvider: {
      ...HOSTED,
      ollama: { model: CODE_LOCAL, thinkingLevel: 'off' },
    },
  };
  const REFUSAL =
    'No dispatchable model is available (local-model-unavailable).';

  async function runSchedule(model?: string): Promise<ScheduledActivityRun> {
    await seed({
      ...advisorActivity(),
      name: 'Nightly notes',
      action: {
        type: 'standalone_prompt',
        chatProjectId: 'cowork-project',
        prompt: 'Summarize my notes',
        ...(model === undefined ? {} : { model }),
      },
    });
    // The schedule's Cowork project, as the legacy index lists it.
    await writeFile(
      join(mockDirectory, 'chat-projects.json'),
      JSON.stringify({
        version: 1,
        projects: [{ id: 'cowork-project', name: 'Notes', createdAt: NOW }],
      }),
    );
    configure();
    return runToEnd();
  }

  const sentModels = (): unknown[] =>
    mockSends.map(({ options }) => {
      const { newChatSeed } = options;
      return typeof newChatSeed === 'object' &&
        newChatSeed !== null &&
        'model' in newChatSeed
        ? newChatSeed.model
        : undefined;
    });

  it('refuses the run when the code default cannot run while the Cowork model can: nothing is sent and no lane is resolved', async () => {
    mockModel.stored = BOTH_LOCAL;
    mockModel.ollama = [COWORK_LOCAL];
    // What the default lane would answer.
    mockModel.lane = 'opus[1m]';
    // Both local: the one default is the code default, saved as local. The
    // runtime view no longer holds it.
    expect(mockPreferencesView('persisted')).toMatchObject({
      defaultChatProvider: 'ollama',
      defaultChatModelByProvider: { ollama: { model: CODE_LOCAL } },
    });
    expect(mockPreferencesView('runtime').defaultChatProvider).toBe('claude');

    const run = await runSchedule();

    expect(run).toMatchObject({ status: 'failure', error: REFUSAL });
    expect(mockSends).toEqual([]);
    expect(mockModel.laneCalls).toEqual([]);
  });

  it('refuses it when the default lane moves past a local default the catalog still lists', async () => {
    mockModel.stored = BOTH_LOCAL;
    mockModel.ollama = [COWORK_LOCAL, CODE_LOCAL];
    // Ollama stopped: the lane answers the hosted model.
    mockModel.lane = 'opus[1m]';

    const run = await runSchedule();

    expect(run).toMatchObject({ status: 'failure', error: REFUSAL });
    expect(mockSends).toEqual([]);
    expect(mockModel.laneCalls).toEqual(['chat']);
  });

  it('sends on the local default when it can run', async () => {
    mockModel.stored = BOTH_LOCAL;
    mockModel.ollama = [COWORK_LOCAL, CODE_LOCAL];
    mockModel.lane = CODE_LOCAL;

    await runSchedule();

    expect(sentModels()).toEqual([CODE_LOCAL]);
  });

  it('leaves a schedule that names its model as it was: no default is consulted', async () => {
    mockModel.stored = BOTH_LOCAL;
    mockModel.ollama = [COWORK_LOCAL];

    await runSchedule('sonnet');

    expect(sentModels()).toEqual(['sonnet']);
    expect(mockModel.laneCalls).toEqual([]);
  });

  it('leaves a hosted saved default as it was', async () => {
    mockModel.stored = {
      ...BOTH_LOCAL,
      defaultChatProvider: 'claude',
      defaultWorktreeProvider: 'claude',
    };
    mockModel.lane = 'opus[1m]';

    await runSchedule();

    expect(sentModels()).toEqual(['opus[1m]']);
    expect(mockModel.laneCalls).toEqual(['chat']);
  });
});

describe('an Orchestrator automation that names no model, with Labs › Bots on (CAN-7405)', () => {
  // A seeded Default Bot model the person chose apart from the Orchestrator's.
  const STORED = {
    appAdvisorModel: 'opus[1m]',
    appAdvisorThinkingLevel: 'high',
    defaultBotProvider: 'claude',
    defaultBotModelByProvider: {
      claude: { model: 'sonnet', thinkingLevel: 'low' },
      codex: { model: 'gpt-6.1-sol', thinkingLevel: 'high' },
      aiCredits: null,
    },
  };

  async function sentSelection(model?: string): Promise<unknown> {
    mockModel.stored = STORED;
    await seed(advisorActivity(model === undefined ? {} : { model }));
    configure();
    expect(await runToEnd()).toMatchObject({ status: 'success' });
    return mockSends.map(({ options }) => options.newChatSeed);
  }

  it('starts the chat on the Default Bot model and thinking level', async () => {
    mockBots.on = true;
    expect(await sentSelection()).toMatchObject([
      { model: 'sonnet', modelConfig: { thinkingLevel: 'low' } },
    ]);
  });

  it('keeps the Orchestrator model with Bots off', async () => {
    expect(await sentSelection()).toMatchObject([
      { model: 'opus[1m]', modelConfig: { thinkingLevel: 'high' } },
    ]);
  });

  it('keeps a model the automation names', async () => {
    mockBots.on = true;
    expect(await sentSelection('opus[1m]')).toMatchObject([
      { model: 'opus[1m]', modelConfig: { thinkingLevel: 'high' } },
    ]);
  });
});
