import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BrowserWindow, type WebContents } from 'electron';
import {
  APP_ADVISOR_BOT_ID,
  APP_ADVISOR_PROJECT_ID,
  isBotId,
  projectIdForBotId,
  type BotId,
} from '@canopy/protocol/chat-targets';
import {
  READ_BOT_CHAT_MEMORY_JSON_SCHEMA,
  SAVE_BOT_CHAT_MEMORY_JSON_SCHEMA,
} from '@canopy/agent-actions';
import { APP_ADVISOR_TOOL_REGISTRY } from '@canopy/desktop-shared/lib/app-advisor-tools';
import type { LocalMemoryScopeRequest } from '@canopy/desktop-shared/types';
import { isPathInside } from '@canopy/execution-engine/node/lib/path-safety';
import type { LocalMemoryPolicy } from '../../memory/local/policy';
import type { DesktopCanopyDispatcher } from '../../canopy-runtime/desktop-runtime';
import type * as AgentCoreOperationsModule from '../../canopy-tools/agent-core-operations';

let mockRuntime: DesktopCanopyDispatcher | null = null;
let mockPolicy: LocalMemoryPolicy = { kind: 'unscoped' };

jest.mock('../../lib/preferences-store', () => ({
  ...jest.requireActual<object>('../../lib/preferences-store'),
  readPreferencesFile: (): Promise<object> =>
    Promise.resolve({ localMemoryEnabled: true }),
}));
jest.mock('../../canopy-tools/active-agent-core-operations', () => {
  const { agentCoreOperations } = jest.requireActual<
    typeof AgentCoreOperationsModule
  >('../../canopy-tools/agent-core-operations');
  return {
    activeAgentCoreOperations: (
      family: Parameters<typeof agentCoreOperations>[0],
    ): ReturnType<typeof agentCoreOperations> =>
      agentCoreOperations(family, () => {
        if (mockRuntime === null) throw new Error('No runtime');
        return mockRuntime;
      }),
  };
});
jest.mock('../../memory/local/policy', () => ({
  ...jest.requireActual<object>('../../memory/local/policy'),
  resolveLocalMemoryPolicy: (): Promise<LocalMemoryPolicy> =>
    Promise.resolve(mockPolicy),
}));

import { buildAppAdvisorDynamicToolSpecs } from '../../app-advisor/codex-dynamic-tools';
import { listCanopyRouteTools } from '../../mcp/canopy-route-tools';
import { canopyRouteFixtures } from '../../mcp/__tests__/helpers/canopy-route-fixtures';
import { createCoreOperationAdapter } from '../../canopy-runtime/core-operation-adapter';
import type {
  BotMemoryTurn,
  CoreMemoryHost,
} from '../../canopy-runtime/core-memory-adapter';
import { createDesktopRuntime } from '../../canopy-runtime/desktop-runtime';
import { localMemoryStore } from '../../memory/local/memory-store';
import { prepareBotMemoryContext } from '../../memory/local/prepare';
import { renderBotMemoryRecall } from '../../memory/local/render';
import {
  BOT_MEMORY_REDACTED,
  isMemoryToolName,
  redactBotMemory,
} from '../../memory/local/bot-memory-remote';
import {
  BOT_MEMORY_OFF_PROMPT,
  BOT_MEMORY_PROMPT,
  botMemoryPromptFor,
} from '../memory-prompt';
import { getBotChatMemorySessionsFilePath } from '../../lib/paths';
import * as appSessions from '../memory-session';
import { runBotChatMemoryTool } from '../memory-tools';
import { isOwnAppWindowMainFrame } from '../local-person-sender';
import { hostRendererInView } from '../../lib/renderer-surface';

/**
 * Electron main's in-memory record of Bot chat sessions and turn origins.
 * Each test, and each simulated app restart, loads a fresh copy of the
 * module, as a new main process does.
 */
let sessions: typeof appSessions = appSessions;
async function restart(): Promise<void> {
  await jest.isolateModulesAsync(async () => {
    sessions = await import('../memory-session');
  });
}

const rawCustomBotId = `bot_${'7'.repeat(26)}`;
if (!isBotId(rawCustomBotId)) throw new Error('Invalid test Bot ID');
const CUSTOM_BOT_ID: BotId = rawCustomBotId;
const CUSTOM_PROJECT = projectIdForBotId(CUSTOM_BOT_ID);
const MEMORY_TOOL_KEYS = [
  'save_memory',
  'search_memory',
  'read_memory',
] as const;

interface Saves {
  scope: LocalMemoryScopeRequest;
  text: string;
}

/**
 * A memory host whose policy and Bot follow the test, and whose turn-origin
 * answer is the chat service's real one.
 */
function host(state: {
  policy: () => LocalMemoryPolicy;
  saves: Saves[];
  turns?: (turn: BotMemoryTurn) => boolean;
  beforeSave?: () => Promise<void>;
}): CoreMemoryHost {
  let saved = 0;
  return {
    enabled: () => Promise.resolve(true),
    policy: () => Promise.resolve(state.policy()),
    store: {
      saveNote: async (scope, note) => {
        await state.beforeSave?.();
        state.saves.push({ scope, text: note.text });
        saved += 1;
        return `inbox/note-${saved}.md`;
      },
      search: () =>
        Promise.resolve([
          { scope: 'bot', fileKey: 'topics/work.md', snippet: 'standup' },
        ]),
      readFile: (_scope, fileKey) =>
        Promise.resolve(fileKey === 'MEMORY.md' ? '# Bot memory' : undefined),
      recordUsage: () => Promise.resolve(),
      seedUsage: () => Promise.resolve(),
    },
    changed: () => undefined,
    isLocalPersonBotTurn: (turn) =>
      Promise.resolve(
        state.turns?.(turn) ?? sessions.isLocalPersonBotMemoryTurn(turn),
      ),
  };
}

let root: string;
const runtimes: DesktopCanopyDispatcher[] = [];
function useRuntime(memoryHost: CoreMemoryHost): DesktopCanopyDispatcher {
  const runtime = createDesktopRuntime({
    operationAdapter: createCoreOperationAdapter({
      ledgerPath: () => join(root, `ledger-${runtimes.length}.sqlite`),
    }),
    memoryHost,
    shutdownTimeoutMs: 25,
  });
  runtimes.push(runtime);
  mockRuntime = runtime;
  return runtime;
}

/** A Bot chat whose person typed `messageId` in this computer's window. */
function localTurn(
  projectId: string,
  chatId: string,
  messageId: string,
  session: {
    startsNewSession: boolean;
    experimentOn?: boolean;
    executionHarness?: string;
  },
): ReturnType<typeof sessions.captureBotChatMemorySession> {
  sessions.markLocalPersonBotMessage({
    projectId,
    chatId,
    userMessageId: messageId,
  });
  sessions.recordBotChatTurnOrigin({
    projectId,
    chatId,
    localPersonTurn: sessions.isLocalPersonBotMessage({
      chatId,
      userMessageId: messageId,
    }),
  });
  return sessions.captureBotChatMemorySession({
    projectId,
    chatId,
    startsNewSession: session.startsNewSession,
    experimentOn: session.experimentOn ?? true,
    memoryOn: true,
    executionHarness:
      'executionHarness' in session ? session.executionHarness : 'claude',
  });
}

const call = (
  projectId: string,
  chatId: string,
  invocationId?: string,
): Parameters<typeof runBotChatMemoryTool>[2] => ({
  projectId,
  worktreeId: projectId,
  chatId,
  provider: 'claude',
  ...(invocationId === undefined ? {} : { invocationId }),
});

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), 'bot-chat-memory-'));
  // Stored Bot chat sessions live in the worker's isolated data directory.
  rmSync(getBotChatMemorySessionsFilePath(), { force: true });
  await restart();
  mockPolicy = { kind: 'unscoped' };
});
afterEach(async () => {
  await Promise.all(runtimes.splice(0).map((runtime) => runtime.shutdown()));
  mockRuntime = null;
  jest.restoreAllMocks();
  expect(isPathInside(tmpdir(), root)).toBe(true);
  rmSync(root, { recursive: true, force: true });
});

describe('Bot chats get their memory (CAN-8236)', () => {
  it('offers SaveMemory, SearchMemory and ReadMemory only to a session that started with them, and leaves every other tool list unchanged', () => {
    const codexName = (key: (typeof MEMORY_TOOL_KEYS)[number]): string =>
      APP_ADVISOR_TOOL_REGISTRY[key].codexToolName;
    const names = (specs: readonly object[]): string[] =>
      specs.map((spec) => String(Reflect.get(spec, 'name')));
    const without = buildAppAdvisorDynamicToolSpecs({ includeLedger: true });
    const withMemory = buildAppAdvisorDynamicToolSpecs({
      includeLedger: true,
      includeMemory: true,
    });
    expect(names(without)).not.toEqual(
      expect.arrayContaining([codexName('save_memory')]),
    );
    expect(buildAppAdvisorDynamicToolSpecs({ includeLedger: true })).toEqual(
      without,
    );
    expect(names(withMemory)).toEqual([
      ...names(without),
      ...MEMORY_TOOL_KEYS.map(codexName),
    ]);
    const saveSpec = withMemory.find(
      (spec) => Reflect.get(spec, 'name') === codexName('save_memory'),
    );
    expect(Reflect.get(saveSpec ?? {}, 'inputSchema')).toEqual(
      SAVE_BOT_CHAT_MEMORY_JSON_SCHEMA,
    );

    const advisor = canopyRouteFixtures().find(
      (route) => route.sessionKey === 'k-advisor-claude',
    );
    if (!advisor) throw new Error('Missing App Advisor route fixture');
    const plain = listCanopyRouteTools(advisor, false).map((tool) => tool.name);
    expect(plain.some((name) => isMemoryToolName(name))).toBe(false);
    const memoryRoute = {
      ...advisor,
      appAdvisorMemoryTools: { provider: 'claude' },
    };
    const listed = listCanopyRouteTools(memoryRoute, false);
    const added = listed.filter((tool) => !plain.includes(tool.name));
    // The MCP server lists bare names; Claude adds the server namespace.
    expect(added.map((tool) => tool.name)).toEqual([
      'SaveMemory',
      'SearchMemory',
      'ReadMemory',
    ]);
    expect(added.map((tool) => tool.inputSchema)[2]).toEqual(
      READ_BOT_CHAT_MEMORY_JSON_SCHEMA,
    );
  });

  it('keeps a session’s start-time tools and prompt: Bots off at start stays off, Bots on later needs a new session, and a session never stored has nothing after a restart', async () => {
    const chat = 'chat-start';
    // Not a Bot's chat: never anything.
    expect(
      sessions.captureBotChatMemorySession({
        projectId: 'ws',
        chatId: chat,
        startsNewSession: true,
        experimentOn: true,
        memoryOn: true,
        executionHarness: 'claude',
      }),
    ).toEqual({ tools: false, memoryOn: false });
    // Started with the experiment off: no tools, no memory paragraph.
    const off = localTurn(APP_ADVISOR_PROJECT_ID, chat, 'm1', {
      startsNewSession: true,
      experimentOn: false,
    });
    expect(off).toEqual({ tools: false, memoryOn: false });
    expect(botMemoryPromptFor(off)).toBeNull();
    // Turning the experiment on does not change the running session.
    expect(
      localTurn(APP_ADVISOR_PROJECT_ID, chat, 'm2', {
        startsNewSession: false,
      }),
    ).toEqual({ tools: false, memoryOn: false });
    // A new session picks it up and keeps it while the experiment goes off.
    const on = localTurn(APP_ADVISOR_PROJECT_ID, chat, 'm3', {
      startsNewSession: true,
    });
    expect(on).toEqual({ tools: true, memoryOn: true });
    expect(botMemoryPromptFor(on)).toBe(BOT_MEMORY_PROMPT);
    expect(botMemoryPromptFor({ tools: true, memoryOn: false })).toBe(
      BOT_MEMORY_OFF_PROMPT,
    );
    expect(
      localTurn(APP_ADVISOR_PROJECT_ID, chat, 'm4', {
        startsNewSession: false,
        experimentOn: false,
      }),
    ).toEqual({ tools: true, memoryOn: true });
    expect(
      sessions.botChatSessionHasMemoryTools({
        projectId: APP_ADVISOR_PROJECT_ID,
        chatId: chat,
      }),
    ).toBe(true);
    // The session never reported its provider session ID, so nothing was
    // stored: after a restart it has no record, no tools and no paragraph.
    await restart();
    expect(
      localTurn(APP_ADVISOR_PROJECT_ID, chat, 'm5', {
        startsNewSession: false,
      }),
    ).toEqual({ tools: false, memoryOn: false });
    expect(
      sessions.botChatSessionHasMemoryTools({
        projectId: APP_ADVISOR_PROJECT_ID,
        chatId: chat,
      }),
    ).toBe(false);
  });

  it('admits Bot memory only on a turn the person typed in this computer’s window, and refuses every other caller', async () => {
    mockPolicy = { kind: 'bot', botId: CUSTOM_BOT_ID };
    const saves: Saves[] = [];
    useRuntime(host({ policy: () => mockPolicy, saves }));
    const chat = 'chat-origin';
    localTurn(CUSTOM_PROJECT, chat, 'local-1', { startsNewSession: true });
    await expect(
      runBotChatMemoryTool(
        'save_memory',
        { scope: 'bot', text: 'Standup is at 10.' },
        call(CUSTOM_PROJECT, chat, 'c1'),
      ),
    ).resolves.toEqual({
      text: 'Saved bot memory to inbox/note-1.md',
    });

    const refusedFor = async (label: string): Promise<void> => {
      const results = await Promise.all([
        runBotChatMemoryTool(
          'save_memory',
          { scope: 'bot', text: label },
          call(CUSTOM_PROJECT, chat, label),
        ),
        runBotChatMemoryTool(
          'search_memory',
          { query: 'standup' },
          call(CUSTOM_PROJECT, chat),
        ),
        runBotChatMemoryTool(
          'read_memory',
          { scope: 'bot', file: 'MEMORY.md' },
          call(CUSTOM_PROJECT, chat),
        ),
      ]);
      for (const result of results)
        expect({ label, isError: result.isError }).toEqual({
          label,
          isError: true,
        });
    };
    // Remote viewer, Portal, bridge, agent send, automation, hook, watcher
    // and delegate dispatches carry no local mark.
    for (const caller of [
      'remote',
      'portal',
      'agent-send',
      'automation',
      'hook',
      'watcher',
      'delegate',
    ]) {
      sessions.recordBotChatTurnOrigin({
        projectId: CUSTOM_PROJECT,
        chatId: chat,
        localPersonTurn: sessions.isLocalPersonBotMessage({
          chatId: chat,
          userMessageId: `${caller}-1`,
        }),
      });
      await refusedFor(caller);
    }
    // Another chat of the same Bot, without its own record.
    await expect(
      runBotChatMemoryTool(
        'search_memory',
        { query: 'standup' },
        call(CUSTOM_PROJECT, 'chat-other'),
      ),
    ).resolves.toMatchObject({ isError: true });
    // A failed turn-origin answer is refused.
    runtimes.splice(0).forEach((runtime) => void runtime.shutdown());
    useRuntime(
      host({
        policy: () => mockPolicy,
        saves,
        turns: () => {
          throw new Error('origin lookup failed');
        },
      }),
    );
    localTurn(CUSTOM_PROJECT, chat, 'local-2', { startsNewSession: false });
    await refusedFor('origin-failed');
    expect(saves).toEqual([
      {
        scope: { scope: 'bot', botId: CUSTOM_BOT_ID },
        text: 'Standup is at 10.',
      },
    ]);
  });

  it('marks a message typed in the Orchestrator’s own view as the person’s, and no other sender (agent click-through 9ed6a72a)', () => {
    // Electron test doubles; each page gets its own main frame.
    const page = (): {
      window: BrowserWindow;
      contents: WebContents;
      subFrame: object;
    } => {
      const window = new BrowserWindow({});
      Object.defineProperty(window.webContents, 'mainFrame', { value: {} });
      return { window, contents: window.webContents, subFrame: {} };
    };
    const main = page();
    const shell = page();
    const view = page();
    const other = page();
    const ownWindows = [main.window, shell.window];
    const from = (
      sender: WebContents,
      senderFrame: object | null = sender.mainFrame,
    ): { sender: WebContents; senderFrame: object | null } => ({
      sender,
      senderFrame,
    });

    // The Orchestrator page lives in a view its window hosts.
    const stopHosting = hostRendererInView(shell.contents, () => view.contents);
    try {
      expect(isOwnAppWindowMainFrame(from(main.contents), ownWindows)).toBe(
        true,
      );
      expect(isOwnAppWindowMainFrame(from(view.contents), ownWindows)).toBe(
        true,
      );
      // Never a subframe, a frameless send, another page, the shell page
      // behind the view, a closed window or no window.
      expect(
        isOwnAppWindowMainFrame(from(view.contents, view.subFrame), ownWindows),
      ).toBe(false);
      expect(
        isOwnAppWindowMainFrame(from(view.contents, null), ownWindows),
      ).toBe(false);
      expect(isOwnAppWindowMainFrame(from(other.contents), ownWindows)).toBe(
        false,
      );
      expect(isOwnAppWindowMainFrame(from(shell.contents), ownWindows)).toBe(
        false,
      );
      expect(
        isOwnAppWindowMainFrame(from(view.contents), [
          main.window,
          { isDestroyed: (): boolean => true, webContents: shell.contents },
        ]),
      ).toBe(false);
      expect(
        isOwnAppWindowMainFrame(from(view.contents), [main.window, null]),
      ).toBe(false);
      expect(
        isOwnAppWindowMainFrame(
          {
            sender: view.contents,
            get senderFrame(): object | null {
              throw new Error('frame disposed');
            },
          },
          ownWindows,
        ),
      ).toBe(false);
    } finally {
      stopHosting();
    }
  });

  it('handles a deleted Bot, Bots off mid-turn (option A), a retry after a refusal, concurrent saves, a restart and an unknown save outcome', async () => {
    const saves: Saves[] = [];
    let release: () => void = () => undefined;
    let gate: Promise<void> | null = null;
    useRuntime(
      host({
        policy: () => mockPolicy,
        saves,
        beforeSave: () => gate ?? Promise.resolve(),
      }),
    );
    const chat = 'chat-cases';
    const save = (
      text: string,
      invocationId: string,
      projectId = APP_ADVISOR_PROJECT_ID,
    ): ReturnType<typeof runBotChatMemoryTool> =>
      runBotChatMemoryTool(
        'save_memory',
        { scope: 'bot', text },
        call(projectId, chat, invocationId),
      );
    const defaultBot = { kind: 'bot', botId: APP_ADVISOR_BOT_ID } as const;

    // Bots off mid-turn (option A): the session keeps its tools, the next
    // call gets the typed "memory is off" answer and writes nothing.
    mockPolicy = defaultBot;
    localTurn(APP_ADVISOR_PROJECT_ID, chat, 'm1', { startsNewSession: true });
    mockPolicy = { kind: 'unscoped' };
    const off = await save('A', 'k-a');
    expect(off).toEqual({
      text: 'Memory is off for this Bot. Do not call SaveMemory, SearchMemory or ReadMemory.',
      isError: true,
    });
    expect(
      sessions.botChatSessionHasMemoryTools({
        projectId: APP_ADVISOR_PROJECT_ID,
        chatId: chat,
      }),
    ).toBe(true);
    // Same-key retry after the refusal, with Bots on again: it saves once.
    mockPolicy = defaultBot;
    await expect(save('A', 'k-a')).resolves.toEqual({
      text: 'Saved bot memory to inbox/note-1.md',
    });
    // An unknown outcome retried with the same key returns the first answer.
    await expect(save('A', 'k-a')).resolves.toEqual({
      text: 'Saved bot memory to inbox/note-1.md',
    });
    // Concurrent saves each land once.
    gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const pending = [save('B', 'k-b'), save('C', 'k-c')];
    release();
    gate = null;
    const results = await Promise.all(pending);
    expect(results.map((result) => result.isError)).toEqual([
      undefined,
      undefined,
    ]);
    expect(saves.map((entry) => entry.text).sort()).toEqual(['A', 'B', 'C']);

    // A custom Bot deleted mid-turn: memory unavailable, nothing written.
    mockPolicy = { kind: 'bot', botId: CUSTOM_BOT_ID };
    localTurn(CUSTOM_PROJECT, chat, 'm2', { startsNewSession: true });
    mockPolicy = { kind: 'blocked', workspaceId: CUSTOM_PROJECT };
    await expect(save('D', 'k-d', CUSTOM_PROJECT)).resolves.toMatchObject({
      isError: true,
    });
    expect(saves.map((entry) => entry.text).sort()).toEqual(['A', 'B', 'C']);

    // Restart with a resumed session: no record, so a Bot policy refuses.
    await restart();
    mockPolicy = defaultBot;
    localTurn(APP_ADVISOR_PROJECT_ID, chat, 'm3', { startsNewSession: false });
    await expect(save('E', 'k-e')).resolves.toMatchObject({ isError: true });
    expect(saves).toHaveLength(3);
  });

  it('gives Bot memory only on a harness that registers the memory tools, and drops it when a live session’s harness changes (review f311f27b)', async () => {
    mockPolicy = { kind: 'bot', botId: CUSTOM_BOT_ID };
    const saves: Saves[] = [];
    useRuntime(host({ policy: () => mockPolicy, saves }));
    /** The paragraph, the block, the tools and a save, as one chat sees them. */
    const memoryOf = async (
      chat: string,
      session: ReturnType<typeof sessions.captureBotChatMemorySession>,
      label: string,
    ): Promise<Record<string, boolean>> => {
      const save = await runBotChatMemoryTool(
        'save_memory',
        { scope: 'bot', text: label },
        call(CUSTOM_PROJECT, chat, label),
      );
      return {
        paragraph: botMemoryPromptFor(session) !== null,
        block: sessions.botChatTurnGetsMemoryBlock({
          projectId: CUSTOM_PROJECT,
          chatId: chat,
        }),
        tools:
          session.tools &&
          sessions.botChatSessionHasMemoryTools({
            projectId: CUSTOM_PROJECT,
            chatId: chat,
          }),
        saved: save.isError !== true,
      };
    };
    const ON = { paragraph: true, block: true, tools: true, saved: true };
    const NONE = { paragraph: false, block: false, tools: false, saved: false };

    const byHarness: Record<string, Record<string, boolean>> = {};
    for (const harness of [
      'claude',
      'codex',
      'copilot',
      'opencode',
      'cursor',
      'antigravity',
      undefined,
    ]) {
      const label = harness ?? 'unknown';
      const chat = `chat-harness-${label}`;
      const session = localTurn(CUSTOM_PROJECT, chat, `${label}-1`, {
        startsNewSession: true,
        executionHarness: harness,
      });
      byHarness[label] = await memoryOf(chat, session, `new on ${label}`);
    }
    expect(byHarness).toEqual({
      claude: ON,
      codex: ON,
      copilot: NONE,
      opencode: NONE,
      cursor: NONE,
      antigravity: NONE,
      unknown: NONE,
    });

    // A live session whose dispatch arrives on another harness loses its
    // memory for the rest of that session, even back on the first harness.
    const switched: Record<string, Record<string, boolean>> = {};
    for (const [from, to] of [
      ['claude', 'copilot'],
      ['codex', 'opencode'],
      ['claude', 'codex'],
    ] as const) {
      const chat = `chat-switch-${from}-${to}`;
      localTurn(CUSTOM_PROJECT, chat, `${from}-1`, {
        startsNewSession: true,
        executionHarness: from,
      });
      const moved = localTurn(CUSTOM_PROJECT, chat, `${to}-1`, {
        startsNewSession: false,
        executionHarness: to,
      });
      switched[`${from} to ${to}`] = await memoryOf(
        chat,
        moved,
        `${from} to ${to}`,
      );
      const back = localTurn(CUSTOM_PROJECT, chat, `${from}-2`, {
        startsNewSession: false,
        executionHarness: from,
      });
      switched[`${from} to ${to}, back`] = await memoryOf(
        chat,
        back,
        `${from} to ${to}, back`,
      );
    }
    expect(switched).toEqual({
      'claude to copilot': NONE,
      'claude to copilot, back': NONE,
      'codex to opencode': NONE,
      'codex to opencode, back': NONE,
      'claude to codex': NONE,
      'claude to codex, back': NONE,
    });
    // A new session on a harness with the tools gets them again.
    const fresh = localTurn(
      CUSTOM_PROJECT,
      'chat-switch-claude-copilot',
      'c-3',
      {
        startsNewSession: true,
        executionHarness: 'claude',
      },
    );
    expect(
      await memoryOf('chat-switch-claude-copilot', fresh, 'fresh on claude'),
    ).toEqual(ON);
    expect(saves.map((save) => save.text)).toEqual([
      'new on claude',
      'new on codex',
      'fresh on claude',
    ]);
  });

  it('keeps a stored Bot chat session’s memory after an app restart, only for the same session, harness and Bot, while Bots is on (R7-D02)', async () => {
    mockPolicy = { kind: 'bot', botId: CUSTOM_BOT_ID };
    const saves: Saves[] = [];
    useRuntime(host({ policy: () => mockPolicy, saves }));
    /** One dispatch as the chat service prepares it. */
    const dispatch = async (
      chat: string,
      messageId: string,
      session: {
        startsNewSession: boolean;
        sdkSessionId?: string;
        experimentOn?: boolean;
        executionHarness?: string;
        local?: boolean;
      },
    ): Promise<Record<string, boolean>> => {
      if (session.local !== false)
        sessions.markLocalPersonBotMessage({
          projectId: CUSTOM_PROJECT,
          chatId: chat,
          userMessageId: messageId,
        });
      sessions.recordBotChatTurnOrigin({
        projectId: CUSTOM_PROJECT,
        chatId: chat,
        localPersonTurn: sessions.isLocalPersonBotMessage({
          chatId: chat,
          userMessageId: messageId,
        }),
      });
      const captured = await sessions.prepareBotChatMemorySession({
        projectId: CUSTOM_PROJECT,
        chatId: chat,
        startsNewSession: session.startsNewSession,
        sdkSessionId: session.sdkSessionId,
        experimentOn: session.experimentOn ?? true,
        memoryOn: true,
        executionHarness: session.executionHarness ?? 'claude',
      });
      const block =
        captured.tools &&
        sessions.botChatTurnGetsMemoryBlock({
          projectId: CUSTOM_PROJECT,
          chatId: chat,
        });
      const save = await runBotChatMemoryTool(
        'save_memory',
        { scope: 'bot', text: `${chat} ${messageId}` },
        call(CUSTOM_PROJECT, chat, `${chat}-${messageId}`),
      );
      sessions.endBotChatTurn({ projectId: CUSTOM_PROJECT, chatId: chat });
      return {
        paragraph: botMemoryPromptFor(captured) !== null,
        block,
        tools:
          captured.tools &&
          sessions.botChatSessionHasMemoryTools({
            projectId: CUSTOM_PROJECT,
            chatId: chat,
          }),
        saved: save.isError !== true,
      };
    };
    /** Starts a session with memory and stores it under `sessionId`. */
    const started = async (
      chat: string,
      sessionId: string,
      executionHarness = 'claude',
    ): Promise<Record<string, boolean>> => {
      const first = await dispatch(chat, 'm1', {
        startsNewSession: true,
        executionHarness,
      });
      await sessions.bindBotChatMemorySession({
        projectId: CUSTOM_PROJECT,
        chatId: chat,
        providerSessionId: sessionId,
      });
      return first;
    };
    /** Whether the person's next local turn gets the memory block. */
    const blockAfterRestart = async (
      chat: string,
      sdkSessionId: string,
    ): Promise<boolean> => {
      sessions.markLocalPersonBotMessage({
        projectId: CUSTOM_PROJECT,
        chatId: chat,
        userMessageId: 'block',
      });
      sessions.recordBotChatTurnOrigin({
        projectId: CUSTOM_PROJECT,
        chatId: chat,
        localPersonTurn: true,
      });
      const captured = await sessions.prepareBotChatMemorySession({
        projectId: CUSTOM_PROJECT,
        chatId: chat,
        startsNewSession: false,
        sdkSessionId,
        experimentOn: true,
        memoryOn: true,
        executionHarness: 'claude',
      });
      const block = sessions.botChatTurnGetsMemoryBlock({
        projectId: CUSTOM_PROJECT,
        chatId: chat,
      });
      sessions.endBotChatTurn({ projectId: CUSTOM_PROJECT, chatId: chat });
      return captured.tools && block;
    };
    const ON = { paragraph: true, block: true, tools: true, saved: true };
    const NONE = { paragraph: false, block: false, tools: false, saved: false };
    /** Tools and paragraph stay; this turn gets no block and no save. */
    const NOT_THE_PERSON = {
      paragraph: true,
      block: false,
      tools: true,
      saved: false,
    };

    const before: Record<string, Record<string, boolean>> = {
      same: await started('chat-same', 's-same'),
      codex: await started('chat-codex', 's-codex', 'codex'),
      flagOff: await started('chat-flag-off', 's-flag'),
      harness: await started('chat-harness', 's-harness'),
      mismatch: await started('chat-mismatch', 's-old'),
      remote: await started('chat-remote', 's-remote'),
      liveSwitch: await started('chat-live-switch', 's-switch'),
      replaced: await started('chat-replaced', 's-replaced'),
    };
    expect(Object.values(before)).toEqual(Array(8).fill(ON));
    // In this process: a harness switch turns the session off for its life,
    // and a new provider session replaces the stored one.
    expect(
      await dispatch('chat-live-switch', 'm2', {
        startsNewSession: false,
        sdkSessionId: 's-switch',
        executionHarness: 'copilot',
      }),
    ).toEqual(NONE);
    expect(
      await dispatch('chat-replaced', 'm2', {
        startsNewSession: true,
        experimentOn: false,
      }),
    ).toEqual(NONE);
    // A chat outside a Bot's chat project gets nothing.
    expect(
      await sessions.prepareBotChatMemorySession({
        projectId: 'ws',
        chatId: 'chat-same',
        startsNewSession: false,
        sdkSessionId: 's-same',
        experimentOn: true,
        memoryOn: true,
        executionHarness: 'claude',
      }),
    ).toEqual({ tools: false, memoryOn: false });

    await restart();
    const after: Record<string, Record<string, boolean>> = {
      same: await dispatch('chat-same', 'm3', {
        startsNewSession: false,
        sdkSessionId: 's-same',
      }),
      codex: await dispatch('chat-codex', 'm3', {
        startsNewSession: false,
        sdkSessionId: 's-codex',
        executionHarness: 'codex',
      }),
      flagOff: await dispatch('chat-flag-off', 'm3', {
        startsNewSession: false,
        sdkSessionId: 's-flag',
        experimentOn: false,
      }),
      harness: await dispatch('chat-harness', 'm3', {
        startsNewSession: false,
        sdkSessionId: 's-harness',
        executionHarness: 'codex',
      }),
      mismatch: await dispatch('chat-mismatch', 'm3', {
        startsNewSession: false,
        sdkSessionId: 's-other',
      }),
      remote: await dispatch('chat-remote', 'm3', {
        startsNewSession: false,
        sdkSessionId: 's-remote',
        local: false,
      }),
      liveSwitch: await dispatch('chat-live-switch', 'm3', {
        startsNewSession: false,
        sdkSessionId: 's-switch',
      }),
      replaced: await dispatch('chat-replaced', 'm3', {
        startsNewSession: false,
        sdkSessionId: 's-replaced',
      }),
    };
    expect(after).toEqual({
      same: ON,
      codex: ON,
      flagOff: NONE,
      harness: NONE,
      mismatch: NONE,
      remote: NOT_THE_PERSON,
      liveSwitch: NONE,
      replaced: NONE,
    });
    // The restored session keeps its memory on later turns, the person’s
    // next local turn after a non-local one gets it again, and every
    // refused session stays off for its life, even back on its start state.
    expect(await blockAfterRestart('chat-same', 's-same')).toBe(true);
    expect(await blockAfterRestart('chat-remote', 's-remote')).toBe(true);
    expect(await blockAfterRestart('chat-flag-off', 's-flag')).toBe(false);
    expect(await blockAfterRestart('chat-harness', 's-harness')).toBe(false);
    expect(await blockAfterRestart('chat-mismatch', 's-old')).toBe(false);

    // A second restart: refused records were removed, the restored ones kept.
    await restart();
    expect({
      same: await blockAfterRestart('chat-same', 's-same'),
      flagOff: await blockAfterRestart('chat-flag-off', 's-flag'),
      harness: await blockAfterRestart('chat-harness', 's-harness'),
      mismatch: await blockAfterRestart('chat-mismatch', 's-old'),
      liveSwitch: await blockAfterRestart('chat-live-switch', 's-switch'),
    }).toEqual({
      same: true,
      flagOff: false,
      harness: false,
      mismatch: false,
      liveSwitch: false,
    });
    const stored: unknown = JSON.parse(
      readFileSync(getBotChatMemorySessionsFilePath(), 'utf8'),
    );
    // Only the restored sessions remain, each with what it started with:
    // no memory, prompt or message text.
    expect(stored).toEqual({
      version: 1,
      sessions: [
        {
          chatId: 'chat-same',
          projectId: CUSTOM_PROJECT,
          providerSessionId: 's-same',
          memoryOn: true,
          executionHarness: 'claude',
        },
        {
          chatId: 'chat-codex',
          projectId: CUSTOM_PROJECT,
          providerSessionId: 's-codex',
          memoryOn: true,
          executionHarness: 'codex',
        },
        {
          chatId: 'chat-remote',
          projectId: CUSTOM_PROJECT,
          providerSessionId: 's-remote',
          memoryOn: true,
          executionHarness: 'claude',
        },
      ],
    });
  });

  it('puts the Bot’s memory first in a 16 KiB block, within two thirds when user memory is present', () => {
    const big = (word: string): string =>
      Array.from({ length: 4000 }, (_, i) => `${word} ${i}`).join('\n');
    const bytes = (text: string): number => Buffer.byteLength(text, 'utf8');
    const both = renderBotMemoryRecall({
      botIndex: { text: big('bot-line'), truncated: false },
      botNotes: ['Bot note one.'],
      userIndex: { text: big('user-line'), truncated: false },
      userNotes: ['User note one.'],
    });
    if (!both) throw new Error('No block');
    expect(bytes(both.block)).toBeLessThanOrEqual(16 * 1024);
    expect(both.block.startsWith('<local_memory>')).toBe(true);
    expect(both.block.indexOf('bot-line 0')).toBeLessThan(
      both.block.indexOf('user-line 0'),
    );
    expect(both.block).toContain('user-line 0');
    expect(
      bytes(both.botIndex) +
        both.includedBotNoteTexts.reduce((sum, note) => sum + bytes(note), 0),
    ).toBeLessThanOrEqual(Math.floor((16 * 1024 * 2) / 3));

    const botOnly = renderBotMemoryRecall({
      botIndex: { text: big('bot-line'), truncated: false },
      botNotes: [],
      userIndex: { text: '', truncated: false },
      userNotes: [],
    });
    if (!botOnly) throw new Error('No block');
    expect(bytes(botOnly.block)).toBeLessThanOrEqual(16 * 1024);
    expect(bytes(botOnly.botIndex)).toBeGreaterThan(
      Math.floor((16 * 1024 * 2) / 3),
    );
    expect(
      renderBotMemoryRecall({
        botIndex: { text: '', truncated: false },
        botNotes: [],
        userIndex: { text: '', truncated: false },
        userNotes: [],
      }),
    ).toBeUndefined();
  });

  it('injects the block only under a Bot policy, never a user-only block, and none when a read fails', async () => {
    jest.spyOn(localMemoryStore, 'readIndex').mockImplementation((scope) =>
      Promise.resolve({
        text: scope.scope === 'bot' ? '- Standup at 10' : '- Use pnpm',
        truncated: false,
      }),
    );
    jest.spyOn(localMemoryStore, 'readRecentNotes').mockResolvedValue([]);
    jest.spyOn(localMemoryStore, 'recordUsageSoon').mockReturnValue();
    const options = {
      userText: 'When is the standup?',
      projectId: APP_ADVISOR_PROJECT_ID,
      worktreeId: APP_ADVISOR_PROJECT_ID,
    };
    mockPolicy = { kind: 'bot', botId: APP_ADVISOR_BOT_ID };
    const block = await prepareBotMemoryContext(options);
    expect(block?.renderedBlock).toContain('- Standup at 10');
    expect(block?.renderedBlock.indexOf('Standup')).toBeLessThan(
      block?.renderedBlock.indexOf('pnpm') ?? -1,
    );
    for (const policy of [
      { kind: 'unscoped' },
      { kind: 'blocked', workspaceId: APP_ADVISOR_PROJECT_ID },
    ] as const) {
      mockPolicy = policy;
      await expect(prepareBotMemoryContext(options)).resolves.toBeNull();
    }
    mockPolicy = { kind: 'bot', botId: APP_ADVISOR_BOT_ID };
    jest
      .spyOn(localMemoryStore, 'readIndex')
      .mockRejectedValue(new Error('Bot deleted'));
    await expect(prepareBotMemoryContext(options)).resolves.toBeNull();
  });

  it('keeps a Bot memory call through the new tools on this computer for a remote viewer (02b)', () => {
    for (const name of MEMORY_TOOL_KEYS.flatMap((key) => [
      APP_ADVISOR_TOOL_REGISTRY[key].claudeToolName,
      APP_ADVISOR_TOOL_REGISTRY[key].codexToolName,
    ]))
      expect({ name, memory: isMemoryToolName(name) }).toEqual({
        name,
        memory: true,
      });
    const id = 'toolu_bot_memory_1';
    const projected = JSON.stringify(
      redactBotMemory([
        {
          type: 'tool_use',
          id,
          name: APP_ADVISOR_TOOL_REGISTRY.save_memory.claudeToolName,
          input: { scope: 'bot', text: 'The office door code is private' },
        },
        {
          type: 'tool_result',
          tool_use_id: id,
          content: 'Saved bot memory to inbox/private-note.md',
        },
      ]),
    );
    expect(projected).not.toContain('office door code');
    expect(projected).not.toContain('private-note');
    expect(projected).toContain(BOT_MEMORY_REDACTED);
  });

  describe('admission follows the input being answered (review a7149cc9)', () => {
    /** Each memory tool once; true when every call was refused. */
    const allRefused = async (
      chatId: string,
      label: string,
    ): Promise<boolean> => {
      const results = await Promise.all([
        runBotChatMemoryTool(
          'save_memory',
          { scope: 'bot', text: label },
          call(CUSTOM_PROJECT, chatId, label),
        ),
        runBotChatMemoryTool(
          'search_memory',
          { query: 'standup' },
          call(CUSTOM_PROJECT, chatId),
        ),
        runBotChatMemoryTool(
          'read_memory',
          { scope: 'bot', file: 'MEMORY.md' },
          call(CUSTOM_PROJECT, chatId),
        ),
      ]);
      return results.every((result) => result.isError === true);
    };
    /** A turn the person typed in this computer's window, dispatched. */
    const localDispatch = (chatId: string, messageId: string): void => {
      sessions.markLocalPersonBotMessage({
        projectId: CUSTOM_PROJECT,
        chatId,
        userMessageId: messageId,
      });
      sessions.recordBotChatDispatchOrigin({
        projectId: CUSTOM_PROJECT,
        chatId,
        userMessageId: messageId,
      });
    };
    const startSession = (chatId: string, tools = true): void => {
      sessions.captureBotChatMemorySession({
        projectId: CUSTOM_PROJECT,
        chatId,
        startsNewSession: true,
        experimentOn: tools,
        memoryOn: true,
        executionHarness: 'claude',
      });
    };
    /** Inputs that are not the person's, as the chat input ledger steers them. */
    const nonLocalSteers = (
      chatId: string,
    ): [string, Omit<appSessions.BotChatInput, 'projectId' | 'chatId'>][] => [
      ['portal', { userMessageId: 'portal-1', origin: 'portal' }],
      [
        'portal, marked',
        { userMessageId: `${chatId}-typed-portal`, origin: 'portal' },
      ],
      ['paired viewer', { userMessageId: 'viewer-1', origin: 'desktop' }],
      [
        'watcher',
        { userMessageId: 'watcher-1', watcherFired: { kind: 'Wakeup' } },
      ],
      [
        'automation',
        {
          userMessageId: `${chatId}-typed-automation`,
          automationName: 'Daily',
          initiationSource: 'automation',
        },
      ],
      [
        'answer',
        { userMessageId: `${chatId}-typed-answer`, asyncQuestionId: 'q-1' },
      ],
      [
        'delegate',
        {
          userMessageId: `${chatId}-typed-delegate`,
          managedDelegationDeliveryId: 'd-1',
        },
      ],
      [
        'agent send',
        { userMessageId: `${chatId}-typed-agent`, agentSent: { from: 'x' } },
      ],
    ];

    it('withdraws Bot memory from a local turn once a Portal, paired-viewer, watcher, automation, answer, delegate or agent input is steered into it', async () => {
      mockPolicy = { kind: 'bot', botId: CUSTOM_BOT_ID };
      const saves: Saves[] = [];
      useRuntime(host({ policy: () => mockPolicy, saves }));
      const outcomes: Record<string, boolean> = {};
      for (const [index, [label, input]] of nonLocalSteers(
        'chat-steer',
      ).entries()) {
        const chat = `chat-steer-${index}`;
        // A local mark does not make a Portal, automation, answer, delegate
        // or agent input the person's.
        for (const marked of [
          'typed-portal',
          'typed-automation',
          'typed-answer',
          'typed-delegate',
          'typed-agent',
        ])
          sessions.markLocalPersonBotMessage({
            projectId: CUSTOM_PROJECT,
            chatId: chat,
            userMessageId: `chat-steer-${marked}`,
          });
        startSession(chat);
        localDispatch(chat, `local-${index}`);
        sessions.recordBotChatSteeredInput({
          projectId: CUSTOM_PROJECT,
          chatId: chat,
          ...input,
        });
        outcomes[label] = await allRefused(chat, label);
        // A later steer the person typed does not give it back.
        sessions.markLocalPersonBotMessage({
          projectId: CUSTOM_PROJECT,
          chatId: chat,
          userMessageId: `typed-after-${index}`,
        });
        sessions.recordBotChatSteeredInput({
          projectId: CUSTOM_PROJECT,
          chatId: chat,
          userMessageId: `typed-after-${index}`,
          origin: 'desktop',
        });
        outcomes[`${label}, then typed`] = await allRefused(
          chat,
          `${label}-after`,
        );
      }
      expect(outcomes).toEqual(
        Object.fromEntries(
          nonLocalSteers('chat-steer').flatMap(([label]) => [
            [label, true],
            [`${label}, then typed`, true],
          ]),
        ),
      );
      expect(saves).toEqual([]);

      // A steer the person typed keeps the local turn's memory.
      startSession('chat-steer-local');
      localDispatch('chat-steer-local', 'local-a');
      sessions.markLocalPersonBotMessage({
        projectId: CUSTOM_PROJECT,
        chatId: 'chat-steer-local',
        userMessageId: 'local-b',
      });
      sessions.recordBotChatSteeredInput({
        projectId: CUSTOM_PROJECT,
        chatId: 'chat-steer-local',
        userMessageId: 'local-b',
        origin: 'desktop',
      });
      await expect(
        runBotChatMemoryTool(
          'save_memory',
          { scope: 'bot', text: 'Standup is at 10.' },
          call(CUSTOM_PROJECT, 'chat-steer-local', 'kept'),
        ),
      ).resolves.toEqual({ text: 'Saved bot memory to inbox/note-1.md' });
    });

    it('ends a turn’s admission with the turn, so a later non-local dispatch in the same session is refused', async () => {
      mockPolicy = { kind: 'bot', botId: CUSTOM_BOT_ID };
      const saves: Saves[] = [];
      useRuntime(host({ policy: () => mockPolicy, saves }));
      const chat = 'chat-turn-end';
      startSession(chat);
      localDispatch(chat, 'local-1');
      sessions.endBotChatTurn({ projectId: CUSTOM_PROJECT, chatId: chat });
      const afterEnd = await allRefused(chat, 'after-end');
      for (const [label, input] of nonLocalSteers(chat))
        sessions.recordBotChatDispatchOrigin({
          projectId: CUSTOM_PROJECT,
          chatId: chat,
          ...input,
          userMessageId: `${label}-dispatch`,
        });
      const laterNonLocal = await allRefused(chat, 'later');
      localDispatch(chat, 'local-2');
      const nextLocal = await allRefused(chat, 'next-local');
      expect({ afterEnd, laterNonLocal, nextLocal }).toEqual({
        afterEnd: true,
        laterNonLocal: true,
        nextLocal: false,
      });
    });

    it('builds the memory block only on a local-person turn of a session with the tools', () => {
      const chat = 'chat-block';
      const gets = (): boolean =>
        sessions.botChatTurnGetsMemoryBlock({
          projectId: CUSTOM_PROJECT,
          chatId: chat,
        });
      const seen: Record<string, boolean> = {};
      startSession(chat);
      localDispatch(chat, 'local-1');
      seen['local dispatch'] = gets();
      for (const [label, input] of nonLocalSteers(chat)) {
        sessions.recordBotChatDispatchOrigin({
          projectId: CUSTOM_PROJECT,
          chatId: chat,
          ...input,
        });
        seen[`${label} dispatch`] = gets();
      }
      localDispatch(chat, 'local-2');
      sessions.recordBotChatSteeredInput({
        projectId: CUSTOM_PROJECT,
        chatId: chat,
        userMessageId: 'viewer-2',
        origin: 'desktop',
      });
      // The next prompt in the same turn (a deferred-tools reload) gets none.
      seen['after a non-local steer'] = gets();
      localDispatch(chat, 'local-3');
      sessions.endBotChatTurn({ projectId: CUSTOM_PROJECT, chatId: chat });
      seen['after the turn ended'] = gets();
      startSession('chat-block-off', false);
      localDispatch('chat-block-off', 'local-4');
      seen['session without the tools'] = sessions.botChatTurnGetsMemoryBlock({
        projectId: CUSTOM_PROJECT,
        chatId: 'chat-block-off',
      });
      expect(seen).toEqual({
        'local dispatch': true,
        ...Object.fromEntries(
          nonLocalSteers(chat).map(([label]) => [`${label} dispatch`, false]),
        ),
        'after a non-local steer': false,
        'after the turn ended': false,
        'session without the tools': false,
      });
    });

    it('fails closed when a dispatch’s origin is unknown', async () => {
      mockPolicy = { kind: 'bot', botId: CUSTOM_BOT_ID };
      const saves: Saves[] = [];
      useRuntime(host({ policy: () => mockPolicy, saves }));
      const chat = 'chat-unknown';
      startSession(chat);
      sessions.markLocalPersonBotMessage({
        projectId: CUSTOM_PROJECT,
        chatId: chat,
        userMessageId: 'typed-1',
      });
      const refused: Record<string, boolean> = {};
      for (const [label, input] of [
        ['no local mark', { userMessageId: 'unmarked-1' }],
        [
          'unknown source',
          { userMessageId: 'typed-1', initiationSource: 'unknown' },
        ],
        ['unknown origin', { userMessageId: 'typed-1', origin: 'remote' }],
      ] as const) {
        sessions.recordBotChatDispatchOrigin({
          projectId: CUSTOM_PROJECT,
          chatId: chat,
          ...input,
        });
        refused[label] = await allRefused(chat, label);
        refused[`${label} block`] = !sessions.botChatTurnGetsMemoryBlock({
          projectId: CUSTOM_PROJECT,
          chatId: chat,
        });
      }
      expect(refused).toEqual({
        'no local mark': true,
        'no local mark block': true,
        'unknown source': true,
        'unknown source block': true,
        'unknown origin': true,
        'unknown origin block': true,
      });
      expect(saves).toEqual([]);
    });
  });
});
