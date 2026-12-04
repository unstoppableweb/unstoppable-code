/** @jest-environment jsdom */
/**
 * CAN-8640: a Bot's reply in a chat the person is not looking at raises one
 * alert, titled with that Bot. Main sends every Bot event to both windows, so
 * each test plays the same events into a main window and a Bot window
 * renderer, each its own module graph, as in the app.
 *
 * - Exactly one window raises it: the main window while the Bot floats or
 *   docks there, or while the Bot's own window is closed; the Bot window
 *   while it is open on its own, or once the main window is down.
 * - Focusing the Bot window marks read the chats of the custom Bot it shows,
 *   as it does the Orchestrator's, so the next reply alerts again instead of
 *   counting as already unread. A chat of that Bot that loads, or a Bot the
 *   window switches to, while the window is focused is read as well.
 * - A reply while the focused Bot window shows its Bot raises none.
 */
import type { Root } from 'react-dom/client';
import type { BotsSnapshot } from '@canopy/app-core';
import type {
  AppAdvisorWindowLayout,
  AppAdvisorWindowState,
} from '@canopy/desktop-shared/types';
import {
  APP_ADVISOR_PROJECT_ID,
  projectIdForBotId,
  type BotId,
} from '@canopy/protocol/chat-targets';
import { BOTS_EXPERIMENT_ID } from '@canopy/protocol/experiments';
import { createBotIdentityDirectory } from '@canopy/ui-shared';
import type * as ChatStoreModule from '@/stores/chatStore';
import type * as NavigationStoreModule from '@/stores/navigationStore';
import type * as AppAdvisorStoreModule from '@/stores/appAdvisorStore';
import type * as StandaloneChatStoreModule from '@/stores/standaloneChatStore';
import type * as CurrentUiStateStoreModule from '@/stores/currentUiStateStore';
import type * as ShownBotReadModule from '@/lib/bots/shown-bot-read';
import type * as ReactModule from 'react';
import type * as ReactDomClientModule from 'react-dom/client';
import type * as GithubStoreModule from '@/stores/githubStore';
import type * as OsNotificationsModule from '@/lib/osNotifications';
import type * as LabsExperimentsStoreModule from '@/stores/labsExperimentsStore';
import type * as BotWriteAdmissionModule from '@/stores/chat/bot-write-admission';
import type * as BotChatNamesModule from '@/stores/chat/bot-chat-names';
import type * as EventTransformsModule from '@/stores/chat/event-transforms';

const BOT_ID: BotId = 'bot_01m8s1g2qf0nex3ns0tne8ac24';
const BOT = projectIdForBotId(BOT_ID);
const ORCHESTRATOR = APP_ADVISOR_PROJECT_ID;
const ENTRY = 'entry-1';
const CHAT = '894fc9eb-0000-4000-8000-000000000001';
const NOW = '2026-12-01T16:00:00.000Z';

const releaseLead = {
  botId: BOT_ID,
  kind: 'custom',
  name: 'Release Lead',
  description: null,
  glyph: { kind: 'default' },
  pins: [],
  showInSidebar: true,
  pinnedToTop: false,
  primaryChatId: CHAT,
  primaryRevision: 1,
  createdAt: NOW,
  updatedAt: NOW,
  revision: 1,
  deletedAt: null,
} as const;

interface Renderer {
  readonly surface: 'main' | 'bot';
  readonly chat: (typeof ChatStoreModule)['useChatStore'];
  readonly navigation: (typeof NavigationStoreModule)['useNavigationStore'];
  readonly appAdvisor: (typeof AppAdvisorStoreModule)['useAppAdvisorStore'];
  readonly standalone: (typeof StandaloneChatStoreModule)['useStandaloneChatStore'];
  readonly uiState: (typeof CurrentUiStateStoreModule)['useCurrentUiStateStore'];
  readonly shownBotRead: typeof ShownBotReadModule;
  readonly toasts: jest.Mock;
  /** This window's React, which its hooks run on. */
  readonly react: typeof ReactModule;
  readonly reactDom: typeof ReactDomClientModule;
  /** The canonical chat commands this window sent. */
  readonly commands: jest.Mock;
  /** Back to this renderer's starting chat state, with no alerts raised. */
  readonly reset: () => void;
}

interface WindowView {
  readonly open?: boolean;
  readonly focused?: boolean;
  readonly layout: AppAdvisorWindowLayout;
  readonly mainWindowOpen?: boolean;
}

/** Loads one renderer's stores, as `main.tsx` does for its `surface`. */
function loadRenderer(surface: 'main' | 'bot'): Renderer {
  let loaded: Renderer | null = null;
  window.history.replaceState(
    {},
    '',
    surface === 'bot' ? '/?surface=app-advisor' : '/',
  );
  jest.isolateModules(() => {
    const { useChatStore } =
      jest.requireActual<typeof ChatStoreModule>('@/stores/chatStore');
    const { useNavigationStore } = jest.requireActual<
      typeof NavigationStoreModule
    >('@/stores/navigationStore');
    const { useAppAdvisorStore } = jest.requireActual<
      typeof AppAdvisorStoreModule
    >('@/stores/appAdvisorStore');
    const { useStandaloneChatStore } = jest.requireActual<
      typeof StandaloneChatStoreModule
    >('@/stores/standaloneChatStore');
    const { useCurrentUiStateStore } = jest.requireActual<
      typeof CurrentUiStateStoreModule
    >('@/stores/currentUiStateStore');
    const shownBotRead = jest.requireActual<typeof ShownBotReadModule>(
      '@/lib/bots/shown-bot-read',
    );
    const { useGitHubStore } = jest.requireActual<typeof GithubStoreModule>(
      '@/stores/githubStore',
    );
    const { refreshInAppNotificationPrefs } = jest.requireActual<
      typeof OsNotificationsModule
    >('@/lib/osNotifications');
    const { useLabsExperimentsStore } = jest.requireActual<
      typeof LabsExperimentsStoreModule
    >('@/stores/labsExperimentsStore');
    const { applyBotWriteAdmission } = jest.requireActual<
      typeof BotWriteAdmissionModule
    >('@/stores/chat/bot-write-admission');
    const { setWindowBotIdentityDirectory } = jest.requireActual<
      typeof BotChatNamesModule
    >('@/stores/chat/bot-chat-names');
    const { createAppAdvisorMirrorTab } = jest.requireActual<
      typeof EventTransformsModule
    >('@/stores/chat/event-transforms');

    useLabsExperimentsStore.setState({
      hydrated: true,
      snapshot: {
        generation: 1,
        revision: 1,
        scope: 'local',
        ready: true,
        choicesReady: true,
        earlyAccessEnabled: true,
        updatedAt: NOW,
        experiments: [{ id: BOTS_EXPERIMENT_ID, enabled: true, pages: [] }],
      } as never,
    });
    refreshInAppNotificationPrefs({
      enabled: true,
      categories: { chat: true },
    } as never);
    setWindowBotIdentityDirectory(createBotIdentityDirectory([releaseLead]));
    const react = jest.requireActual<typeof ReactModule>('react');
    const reactDom =
      jest.requireActual<typeof ReactDomClientModule>('react-dom/client');
    const toasts = jest.fn();
    useGitHubStore.setState({ addToast: toasts } as never);
    const commands = jest.fn();
    if (surface === 'bot') {
      // The Bot window owns its Bots' chat writes: it admits the custom Bot.
      applyBotWriteAdmission({
        status: 'ready',
        bots: [releaseLead],
      } as unknown as BotsSnapshot);
    }
    const reset = (): void => {
      toasts.mockReset();
      commands.mockReset();
      commands.mockResolvedValue({ status: 'applied' });
      // The Bot window has both Bots' chats loaded and shows Release Lead;
      // the main window loads neither and mirrors their events.
      useChatStore.setState({
        worktreeChats:
          surface === 'bot'
            ? {
                [`${BOT}/${ENTRY}`]: {
                  activeTabId: CHAT,
                  tabs: [createAppAdvisorMirrorTab(CHAT)],
                },
                [`${ORCHESTRATOR}/${ENTRY}`]: {
                  activeTabId: CHAT,
                  tabs: [createAppAdvisorMirrorTab(CHAT)],
                },
              }
            : {},
        // The Bot window reads its Bots' chats from the canonical store, so
        // their read state changes only by command (chat.mark_read), never
        // by a new turn.
        chatStateSync:
          surface === 'bot'
            ? {
                [`${BOT}/${ENTRY}`]: { phase: 'live', revision: 1 },
                [`${ORCHESTRATOR}/${ENTRY}`]: { phase: 'live', revision: 1 },
              }
            : {},
        dispatchChatCommand: commands,
        unreadWorktreeKeys: new Set(),
      } as never);
      useStandaloneChatStore.setState({
        scopedWorkspaceId: surface === 'bot' ? BOT : null,
      });
      // The Bot window reports the custom Bot it shows to the main window
      // (`appAdvisor.window`), which reads a reply of that Bot as in view
      // (CAN-8950).
      useCurrentUiStateStore
        .getState()
        .updateSlice(
          'appAdvisor.window',
          surface === 'main' ? { botId: BOT_ID } : null,
        );
    };
    loaded = {
      reset,
      surface,
      chat: useChatStore,
      navigation: useNavigationStore,
      appAdvisor: useAppAdvisorStore,
      standalone: useStandaloneChatStore,
      uiState: useCurrentUiStateStore,
      shownBotRead,
      toasts,
      react,
      reactDom,
      commands,
    };
  });
  window.history.replaceState({}, '', '/');
  if (loaded === null) throw new Error('renderer did not load');
  return loaded;
}

let main: Renderer;
let botWindow: Renderer;
let root: Root | null = null;
let container: HTMLDivElement | null = null;

beforeAll(() => {
  (
    globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
  ).IS_REACT_ACT_ENVIRONMENT = true;
  // One module graph per window for the whole file, as each loads the app.
  main = loadRenderer('main');
  botWindow = loadRenderer('bot');
});

beforeEach(() => {
  jest.useFakeTimers();
  // Diff-stat refreshes after a turn reach no main process here.
  jest.spyOn(console, 'error').mockImplementation(() => undefined);
  main.reset();
  botWindow.reset();
});

afterEach(() => {
  botWindow.react.act(() => {
    root?.unmount();
  });
  container?.remove();
  root = null;
  container = null;
  jest.clearAllTimers();
  jest.useRealTimers();
  jest.restoreAllMocks();
});

/** Main reports the Bot window's state to both windows. */
function windowState(view: WindowView): void {
  const state: AppAdvisorWindowState = {
    open: view.open ?? true,
    focused: view.focused ?? false,
    layout: view.layout,
    mainWindowOpen: view.mainWindowOpen ?? true,
  };
  for (const renderer of [main, botWindow]) {
    renderer.react.act(() => {
      renderer.appAdvisor.getState().syncWindowState(state);
    });
  }
}

/** One Claude turn of `projectId`'s chat, sent to both windows. */
function reply(projectId: string): void {
  const events: Record<string, unknown>[] = [
    { type: 'canopy_user_prompt', text: 'Reply with the single word: ready' },
    {
      type: 'assistant',
      message: { content: [{ type: 'text', text: 'ready' }] },
    },
    { type: 'result', subtype: 'success', is_error: false, result: 'ready' },
  ];
  for (const data of events) {
    for (const renderer of [main, botWindow]) {
      renderer.react.act(() => {
        renderer.chat.getState().handleChatEvent({
          projectId,
          worktreeId: ENTRY,
          chatId: CHAT,
          data,
        });
      });
    }
  }
  // Claude replies alert once the chat stays stopped and unread for 3 s.
  botWindow.react.act(() => {
    jest.advanceTimersByTime(5_000);
  });
}

/** The alerts each window raised so far, as `window: title | message`. */
function alerts(): string[] {
  return [main, botWindow].flatMap((renderer) =>
    renderer.toasts.mock.calls.map((call: unknown[]) => {
      const meta = call[3] as { title?: string; workspaceName?: string };
      return `${renderer.surface}: ${meta.title ?? meta.workspaceName ?? ''} | ${String(call[0])}`;
    }),
  );
}

/** The Bot window shows `projectId`'s Bot and reports it to the main window. */
function showBot(projectId: string): void {
  botWindow.react.act(() => {
    botWindow.standalone.setState({ scopedWorkspaceId: projectId });
  });
  main.react.act(() => {
    main.uiState
      .getState()
      .updateSlice(
        'appAdvisor.window',
        projectId === BOT ? { botId: BOT_ID } : null,
      );
  });
}

function botWindowUnread(projectId: string): boolean | undefined {
  return botWindow.chat
    .getState()
    .worktreeChats[`${projectId}/${ENTRY}`]?.tabs.find((tab) => tab.id === CHAT)
    ?.unread;
}

describe('a custom Bot in its own window', () => {
  it('raises one alert per unseen reply, in the Bot window, titled with the Bot', () => {
    windowState({ layout: 'full' });
    reply(BOT);
    expect(alerts()).toEqual([
      expect.stringMatching(/^bot: Release Lead \| .*Release Lead/),
    ]);

    // The person reads it in the Bot window, then leaves it again.
    windowState({ layout: 'full', focused: true });
    expect(botWindowUnread(BOT)).toBe(false);
    expect(botWindow.commands).toHaveBeenCalledWith(
      { projectId: BOT, worktreeId: ENTRY },
      { type: 'chat.mark_read', chatId: CHAT },
      undefined,
    );
    windowState({ layout: 'full', focused: false });
    reply(BOT);
    expect(alerts()).toHaveLength(2);
    expect(alerts()[1]).toMatch(/^bot: Release Lead \| .*Release Lead/);
  });

  it('raises none while the Bot window is focused', () => {
    windowState({ layout: 'full', focused: true });
    reply(BOT);
    expect(alerts()).toEqual([]);
  });

  it('leaves the alert to the main window while the Bot window is closed', () => {
    windowState({ layout: 'full', open: false });
    reply(BOT);
    expect(alerts()).toEqual([
      expect.stringMatching(/^main: Release Lead \| Release Lead: /),
    ]);
  });
});

describe('a custom Bot docked in the main window', () => {
  it('raises one alert per unseen reply, in the main window, titled with the Bot', () => {
    windowState({ layout: 'docked' });
    reply(BOT);
    windowState({ layout: 'docked', focused: true });
    windowState({ layout: 'docked', focused: false });
    reply(BOT);
    expect(alerts()).toEqual([
      expect.stringMatching(/^main: Release Lead \| Release Lead: /),
      expect.stringMatching(/^main: Release Lead \| Release Lead: /),
    ]);
  });

  it('raises none while the docked page is focused', () => {
    windowState({ layout: 'docked', focused: true });
    reply(BOT);
    expect(alerts()).toEqual([]);
  });

  it('leaves the alert to the Bot window once the main window is down', () => {
    windowState({ layout: 'docked', mainWindowOpen: false });
    reply(BOT);
    expect(alerts()).toEqual([
      expect.stringMatching(/^bot: Release Lead \| .*Release Lead/),
    ]);
  });
});

describe('the Bot window marks the shown Bot read while focused', () => {
  function mountShownBotRead(): void {
    const { useShownBotReadWhileFocused } = botWindow.shownBotRead;
    function Probe(): null {
      useShownBotReadWhileFocused();
      return null;
    }
    container = document.createElement('div');
    document.body.appendChild(container);
    const { react, reactDom } = botWindow;
    root = reactDom.createRoot(container);
    react.act(() => {
      root?.render(react.createElement(Probe));
    });
  }

  it('reads a chat of the shown Bot that loads while the window is focused', () => {
    mountShownBotRead();
    windowState({ layout: 'full' });
    reply(BOT);
    expect(botWindowUnread(BOT)).toBe(true);
    // Focus arrives while Release Lead's chats are not loaded yet.
    const loaded = botWindow.chat.getState().worktreeChats;
    botWindow.react.act(() => {
      botWindow.chat.setState({
        worktreeChats: Object.fromEntries(
          Object.entries(loaded).filter(([key]) => !key.startsWith(`${BOT}/`)),
        ),
      });
    });
    windowState({ layout: 'full', focused: true });
    botWindow.react.act(() => {
      botWindow.chat.setState({
        worktreeChats: {
          ...botWindow.chat.getState().worktreeChats,
          [`${BOT}/${ENTRY}`]: loaded[`${BOT}/${ENTRY}`],
        },
      });
    });
    expect(botWindowUnread(BOT)).toBe(false);
  });

  it('reads the Bot the focused window switches to', () => {
    mountShownBotRead();
    showBot(ORCHESTRATOR);
    windowState({ layout: 'full' });
    reply(BOT);
    windowState({ layout: 'full', focused: true });
    expect(botWindowUnread(BOT)).toBe(true);
    showBot(BOT);
    expect(botWindowUnread(BOT)).toBe(false);
  });
});

describe("the Orchestrator's alerts", () => {
  it('stay one per unseen reply in the main window while it docks there', () => {
    windowState({ layout: 'docked' });
    reply(ORCHESTRATOR);
    windowState({ layout: 'docked', focused: true });
    windowState({ layout: 'docked', focused: false });
    reply(ORCHESTRATOR);
    expect(alerts()).toEqual([
      expect.stringMatching(/^main: Orchestrator \| Orchestrator: /),
      expect.stringMatching(/^main: Orchestrator \| Orchestrator: /),
    ]);
  });

  it('come from its own window alone while it is open on its own', () => {
    windowState({ layout: 'full' });
    reply(ORCHESTRATOR);
    expect(alerts()).toEqual([
      expect.stringMatching(/^bot: Orchestrator \| .*Orchestrator/),
    ]);
  });
});
