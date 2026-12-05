/** @jest-environment jsdom */
/**
 * CAN-7405: the first new Bot starts the Bot renderer with its `select_bot`.
 * Main sends that held command when the renderer reports ready. The renderer
 * must not show the default Bot meanwhile: that would create the
 * Orchestrator's first entry and chat although the person opened the new Bot.
 * A renderer started with no selection still shows the default Bot, which
 * creates its first entry. Later commands run on the Bot they are for:
 * opening settings and focusing the composer keep the Bot the renderer
 * shows, and a command for the default Bot's chats shows that Bot first
 * (CAN-7405 QA fix 2). A `select_bot` that names one of a custom Bot's chats
 * or Tasks selects it on that Bot (CAN-8614).
 */
import {
  APP_ADVISOR_PROJECT_ID,
  projectIdForBotId,
  type BotId,
} from '@canopy/protocol/chat-targets';
import { BOTS_EXPERIMENT_ID } from '@canopy/protocol/experiments';

const BOT_ID: BotId = 'bot_01m8pq4vhpajk3kbdp2p8bwj38';
const BOT_PROJECT_ID = projectIdForBotId(BOT_ID);
const NOW = '2026-11-30T22:08:18.000Z';

const record = {
  botId: BOT_ID,
  kind: 'custom',
  name: 'Project triage',
  description: null,
  glyph: { kind: 'default' },
  pins: [],
  showInSidebar: true,
  pinnedToTop: false,
  primaryChatId: '227d4fba-2c74-4173-ad20-5e968510ba57',
  primaryRevision: 1,
  createdAt: NOW,
  updatedAt: NOW,
  revision: 1,
  deletedAt: null,
};

function labsSnapshot(botsOn: boolean): object {
  return {
    generation: 1,
    revision: 1,
    scope: 'local',
    ready: true,
    choicesReady: true,
    earlyAccessEnabled: true,
    updatedAt: NOW,
    experiments: [{ id: BOTS_EXPERIMENT_ID, enabled: botsOn }],
  };
}

/**
 * Any preload method the start path reaches beyond the ones named here
 * answers with an empty object: those reads are not what this test checks.
 */
function callableBridge(overrides: Record<string, unknown>): unknown {
  return new Proxy(() => undefined, {
    get(_target, property): unknown {
      if (typeof property !== 'string' || property === 'then') return undefined;
      if (property in overrides) return overrides[property];
      return callableBridge({});
    },
    apply(): Promise<object> {
      return Promise.resolve({});
    },
  });
}

interface MainSide {
  readonly createdEntryProjects: string[];
  deliverLabs: (botsOn: boolean) => void;
  /** Sends one more window command, as main does for a later open request. */
  send: (command: object) => void;
}

/**
 * Main for a Bot window that has not started: it holds `selection` and sends
 * it when the renderer reports ready, before answering that call. Main's
 * Labs snapshot is held until the test delivers it.
 */
function installMain(selection: object | null): MainSide {
  const createdEntryProjects: string[] = [];
  let deliver: (snapshot: object) => void = () => undefined;
  const labs = new Promise<object>((resolve) => {
    deliver = resolve;
  });
  let listener: ((command: object) => void) | null = null;
  let entryCount = 0;
  Object.defineProperty(window, 'api', {
    configurable: true,
    value: callableBridge({
      experiments: callableBridge({
        getSnapshot: (): Promise<object> => labs,
        onSnapshotChanged: (): (() => void) => () => undefined,
      }),
      appAdvisor: callableBridge({
        onWindowCommand: (callback: (command: object) => void) => {
          listener = callback;
          return (): void => {
            listener = null;
          };
        },
        markWindowRendererReady: (): Promise<object> => {
          if (selection !== null) listener?.(selection);
          return Promise.resolve({ open: true, focused: true });
        },
        settingsLoad: (): Promise<object> => Promise.resolve({}),
      }),
      workEntries: callableBridge({
        list: (): Promise<object> => Promise.resolve({ entries: [] }),
        create: (request: { projectId: string }): Promise<object> => {
          createdEntryProjects.push(request.projectId);
          entryCount += 1;
          return Promise.resolve({
            entry: {
              id: `00000000-0000-4000-8000-00000000000${entryCount}`,
              projectId: request.projectId,
              title: 'New Chat',
              createdAt: NOW,
              updatedAt: NOW,
            },
          });
        },
      }),
    }),
  });
  Object.defineProperty(window, 'canopyCore', {
    configurable: true,
    value: {
      invoke: (): Promise<object> =>
        Promise.resolve({ ok: true, value: { bots: [record] } }),
    },
  });
  return {
    createdEntryProjects,
    deliverLabs: (botsOn) => deliver(labsSnapshot(botsOn)),
    send: (command) => listener?.(command),
  };
}

async function settle(): Promise<void> {
  for (let turn = 0; turn < 50; turn += 1) {
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
}

interface Renderer {
  scope: () => string | null;
  /** Each command the window handled, with the Bot it showed meanwhile. */
  readonly handled: { type: string; scope: string | null }[];
}

async function startRenderer(): Promise<Renderer> {
  jest.resetModules();
  const [{ startBotRendererCommands }, { createDesktopBotsClient }, store] =
    await Promise.all([
      import('../botRendererStart'),
      import('@/lib/bots/desktop-bots-client'),
      import('@/stores/standaloneChatStore'),
    ]);
  const scope = (): string | null =>
    store.useStandaloneChatStore.getState().scopedWorkspaceId;
  const handled: Renderer['handled'] = [];
  startBotRendererCommands((command) => {
    handled.push({ type: command.type, scope: scope() });
    return Promise.resolve();
  }, createDesktopBotsClient());
  return { scope, handled };
}

// The first startRenderer() in a process evaluates the Bot renderer, the
// desktop Bots client, and the standalone chat store. That cold evaluation
// is several seconds and went past Jest's 5 s default on a busy CI shard.
// Later calls in the same process are about a second, and any test here can
// be the cold one, so the budget is the file's rather than one test's.
jest.setTimeout(15_000);

describe('the Bot renderer started by the first new Bot (CAN-7405)', () => {
  beforeEach(() => {
    jest.spyOn(console, 'error').mockImplementation(() => undefined);
    jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('opens the new Bot and creates nothing for the Orchestrator', async () => {
    const main = installMain({ type: 'select_bot', botId: BOT_ID });
    const renderer = await startRenderer();
    await settle();
    main.deliverLabs(true);
    await settle();
    expect(renderer.scope()).toBe(BOT_PROJECT_ID);
    expect(main.createdEntryProjects).toEqual([]);
  });

  it('shows the Orchestrator with its first entry when nothing selected a Bot', async () => {
    const main = installMain(null);
    const renderer = await startRenderer();
    main.deliverLabs(true);
    await settle();
    expect(renderer.scope()).toBe(APP_ADVISOR_PROJECT_ID);
    expect(main.createdEntryProjects).toEqual([APP_ADVISOR_PROJECT_ID]);
  });

  it('opens settings, focuses the composer and archives an Orchestrator chat on the Bot it shows, and shows the Orchestrator for its entries', async () => {
    const main = installMain({ type: 'select_bot', botId: BOT_ID });
    const renderer = await startRenderer();
    main.deliverLabs(true);
    await settle();
    expect(renderer.scope()).toBe(BOT_PROJECT_ID);
    // Settings naming no Bot, and settings naming the shown Bot.
    main.send({ type: 'open_settings' });
    main.send({ type: 'open_settings', botId: BOT_ID });
    main.send({ type: 'focus_composer' });
    // Archiving an Orchestrator chat from the main sidebar names its own
    // project and leaves the Bot shown (CAN-9018).
    main.send({ type: 'archive_entry', entryId: 'entry-1' });
    await settle();
    expect(renderer.handled).toEqual([
      { type: 'open_settings', scope: BOT_PROJECT_ID },
      { type: 'open_settings', scope: BOT_PROJECT_ID },
      { type: 'focus_composer', scope: BOT_PROJECT_ID },
      { type: 'archive_entry', scope: BOT_PROJECT_ID },
    ]);
    expect(main.createdEntryProjects).toEqual([]);
    // A new chat is the Orchestrator's: it shows the Orchestrator first.
    main.send({ type: 'new_entry' });
    await settle();
    expect(renderer.handled.at(-1)).toEqual({
      type: 'new_entry',
      scope: APP_ADVISOR_PROJECT_ID,
    });
  });

  it('opens a custom Bot on the chat or Task its select_bot names, on that Bot (CAN-8614)', async () => {
    const main = installMain({
      type: 'select_bot',
      botId: BOT_ID,
      select: {
        type: 'select_chat',
        chatId: '894fc9eb-6a3c-4b8e-9f0e-6c1f0e8b2a11',
      },
    });
    const renderer = await startRenderer();
    main.deliverLabs(true);
    await settle();
    expect(renderer.scope()).toBe(BOT_PROJECT_ID);
    // The chat is selected on the custom Bot, not on the Orchestrator.
    expect(renderer.handled).toEqual([
      { type: 'select_chat', scope: BOT_PROJECT_ID },
    ]);
    main.send({
      type: 'select_bot',
      botId: BOT_ID,
      select: {
        type: 'select_entry',
        entryId: '5d2f7c1e-3b4a-4c9d-8e6f-1a2b3c4d5e6f',
      },
    });
    await settle();
    expect(renderer.handled.at(-1)).toEqual({
      type: 'select_entry',
      scope: BOT_PROJECT_ID,
    });
    expect(main.createdEntryProjects).toEqual([]);
  });

  it('shows the Orchestrator when Bots is off (fail closed)', async () => {
    const main = installMain({ type: 'select_bot', botId: BOT_ID });
    const renderer = await startRenderer();
    await settle();
    main.deliverLabs(false);
    await settle();
    expect(renderer.scope()).toBe(APP_ADVISOR_PROJECT_ID);
    expect(main.createdEntryProjects).toEqual([APP_ADVISOR_PROJECT_ID]);
  });
});
