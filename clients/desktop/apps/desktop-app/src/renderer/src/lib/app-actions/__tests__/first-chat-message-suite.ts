import {
  ClaudeTerminalLaunchError,
  type SidebarItem,
} from '@canopy/desktop-shared/types';
import { CLIENT_FEATURE_FLAGS } from '@canopy/protocol/feature-flags';
import { dispatchAppAction } from '@/lib/app-actions/dispatcher';
import type { ChatTab } from '@/stores/chat/types';
import { useChatStore } from '@/stores/chatStore';
import {
  type ClaudeTerminalClientState,
  useClaudeTerminalStore,
} from '@/stores/claudeTerminalStore';
import { useFeatureFlagsStore } from '@/stores/featureFlagsStore';
import { useProjectsStore } from '@/stores/projectsStore';
import { useWorkspaceContextStore } from '@/stores/workspaceContextStore';

const SCOPE = { projectId: 'project-first-message', worktreeId: 'tree-1' };
const KEY = `${SCOPE.projectId}/${SCOPE.worktreeId}`;
const LINKED = {
  workspaceId: SCOPE.projectId,
  worktreeId: SCOPE.worktreeId,
};
const CHAT = 'chat-first-message';
const PROMPT = 'Review this repository';
const REFUSAL = 'Close a terminal and try again';

const AUTO_CHAT: ChatTab = {
  id: CHAT,
  title: 'New chat',
  providerType: 'claude',
  interfaceMode: 'auto',
  executionHarness: 'claude',
  executionHarnessExplicitlyChosen: true,
  modelExplicitlyChosen: true,
  messages: [],
  status: 'idle',
  error: null,
  createdAt: '2026-12-25T00:00:00.000Z',
  queuedMessages: [],
  planMode: false,
  proposalMode: 'optional',
  thinkingLevel: 'high',
  modelConfig: { thinkingLevel: 'high', speed: 'standard', fastMode: false },
  fastModeExplicit: false,
};

const PROJECT = {
  type: 'single-repo',
  id: SCOPE.projectId,
  name: 'App',
  color: '#000000',
  repoPath: '/repos/app',
  worktrees: [],
  collapsed: false,
  order: 0,
} as unknown as SidebarItem;

const ISSUE = {
  code: 'configure-scripts',
  title: 'Add a setup script',
  message: 'No setup script.',
  fixPrompt: PROMPT,
};

const sent: unknown[] = [];
let onSend = (): void => undefined;

function bridge(name = ''): object {
  return new Proxy(() => undefined, {
    get: (_target, key): unknown =>
      key === 'then' ? undefined : bridge(String(key)),
    apply: (_target, _self, [first]: unknown[]): unknown => {
      if (name === 'sendMessage') {
        sent.push(first);
        onSend();
      }
      if (name === 'generateHandoffSummary')
        return Promise.resolve({ summary: PROMPT });
      if (name === 'loadPreferences') return Promise.resolve({});
      if (name === 'getWorkspaceReadiness')
        return Promise.resolve({ issues: [ISSUE] });
      if (name === 'getRepoSlug')
        return Promise.resolve({ owner: 'acme', repo: 'app' });
      return /^(on[A-Z]|subscribe)/.test(name)
        ? (): void => undefined
        : new Promise(() => undefined);
    },
  });
}

export function registerFirstChatMessageSuite(): void {
  describe('the first prompt of a chat an agent creates, when its Claude terminal is refused (CAN-9913)', () => {
    const before = {
      chats: useChatStore.getState(),
      terminals: useClaudeTerminalStore.getState(),
      flags: useFeatureFlagsStore.getState(),
      projects: useProjectsStore.getState(),
      context: useWorkspaceContextStore.getState(),
    };
    let api: PropertyDescriptor | undefined;
    let interfaceMode: 'auto' | 'canopy' | 'claude-code';
    let launch: () => Promise<ClaudeTerminalClientState>;

    const queued = (): { text: string; reason?: string }[] =>
      (useChatStore.getState().worktreeChats[KEY]?.tabs ?? []).flatMap((tab) =>
        tab.queuedMessages.map(({ text, reason }) => ({ text, reason })),
      );
    const run = async (action: object): Promise<unknown> => {
      const answer = await dispatchAppAction({
        requestId: `first-message-${Math.random()}`,
        source: 'assistant',
        action,
      });
      await new Promise((resolve) => {
        setTimeout(resolve, 0);
      });
      return answer;
    };

    const refuse = (): Promise<ClaudeTerminalClientState> =>
      Promise.reject(new ClaudeTerminalLaunchError('terminal_limit', REFUSAL));
    const opened = (
      lastLaunchConsumedInitialPrompt: boolean,
    ): (() => Promise<ClaudeTerminalClientState>) => {
      return () =>
        Promise.resolve({
          ...SCOPE,
          chatId: CHAT,
          turnState: 'idle',
          launchStatus: 'ready',
          lastLaunchConsumedInitialPrompt,
        });
    };

    beforeEach(() => {
      interfaceMode = 'auto';
      launch = refuse;
      api = Object.getOwnPropertyDescriptor(window, 'api');
      Object.defineProperty(window, 'api', {
        configurable: true,
        value: bridge(),
      });
      useWorkspaceContextStore.setState({ identityGeneration: 0 });
      useFeatureFlagsStore.setState({
        isEnabled: (key) =>
          key === CLIENT_FEATURE_FLAGS.canopyDesktopClaudeTuiChats.key,
      });
      useProjectsStore.setState({
        projects: [PROJECT],
        hasHydratedProjects: true,
        createWorktree: () => Promise.resolve({ id: SCOPE.worktreeId }),
        enqueuePendingTaskBranchNaming: () => undefined,
      });
      useChatStore.setState({
        selectedWorktree: null,
        worktreeChats: {},
        selectWorktree: () => undefined,
        hydrateChatScopeRevisioned: () => Promise.resolve('installed'),
        createTab: () =>
          useChatStore.setState({
            worktreeChats: {
              [KEY]: {
                tabs: [{ ...AUTO_CHAT, interfaceMode }],
                activeTabId: CHAT,
              },
            },
          }),
        ensureClaudeTerminal: () => launch(),
      });
    });

    afterEach(() => {
      if (api) Object.defineProperty(window, 'api', api);
      else Reflect.deleteProperty(window, 'api');
      useChatStore.setState(before.chats, true);
      useClaudeTerminalStore.setState(before.terminals, true);
      useFeatureFlagsStore.setState(before.flags, true);
      useProjectsStore.setState(before.projects, true);
      useWorkspaceContextStore.setState(before.context, true);
    });

    it('stays in the queue with the reason when the worktree came from a link', async () => {
      await expect(
        run({
          type: 'worktree.create_from_link',
          url: 'https://github.com/acme/app',
          prompt: PROMPT,
        }),
      ).resolves.toMatchObject({ ok: true, result: { chatId: CHAT } });
      expect(queued()).toEqual([{ text: PROMPT, reason: REFUSAL }]);
    });

    it('tells the agent that a link prompt waits in the queue, and why once it is known', async () => {
      const create = {
        type: 'worktree.create_from_link',
        url: 'https://github.com/acme/app',
        prompt: PROMPT,
      };
      const message: unknown = expect.stringContaining("hasn't started");
      await expect(run(create)).resolves.toMatchObject({
        ok: true,
        result: {
          ...LINKED,
          chatId: CHAT,
          waiting: { reason: REFUSAL, message },
        },
      });

      const now = Date.now;
      let spent = 0;
      const clock = jest
        .spyOn(Date, 'now')
        .mockImplementation(() => now() + spent);
      try {
        launch = (): Promise<ClaudeTerminalClientState> => {
          spent = 30_000;
          return new Promise(() => undefined);
        };
        await expect(run(create)).resolves.toMatchObject({
          ok: true,
          result: { ...LINKED, chatId: CHAT, waiting: { message } },
        });
        expect(queued()).toEqual([{ text: PROMPT }]);
      } finally {
        clock.mockRestore();
      }

      launch = opened(true);
      const started = await run(create);
      expect(started).toMatchObject({
        ok: true,
        result: { ...LINKED, chatId: CHAT },
      });
      expect(started).not.toHaveProperty('result.waiting');
      expect(queued()).toEqual([]);
    });

    it.each([
      ['is refused', refuse],
      ['was already opened by the chat itself', opened(false)],
    ] as const)(
      "goes back to the agent with the chat to send it to when a link chat's terminal %s in claude-code mode",
      async (_label, answer) => {
        interfaceMode = 'claude-code';
        const create = {
          type: 'worktree.create_from_link',
          url: 'https://github.com/acme/app',
          prompt: PROMPT,
        };
        launch = answer;
        await expect(run(create)).resolves.toMatchObject({
          ok: false,
          result: { ...LINKED, chatId: CHAT },
          error: {
            message: expect.stringContaining(
              'projects.send_message',
            ) as unknown,
          },
        });
        launch = opened(true);
        await expect(run(create)).resolves.toMatchObject({
          ok: true,
          result: { ...LINKED, chatId: CHAT },
        });
      },
    );

    it('goes back to the agent with the reason when it opened the chat itself', async () => {
      await expect(
        run({
          type: 'worktree-chat.open_tab',
          ...SCOPE,
          initialMessage: PROMPT,
        }),
      ).resolves.toMatchObject({ ok: false, error: { message: REFUSAL } });
      expect(queued()).toEqual([]);
    });

    it.each([
      [
        'a link',
        {
          type: 'worktree.create_from_link',
          url: 'https://github.com/acme/app',
          prompt: PROMPT,
        },
      ],
      [
        'a new tab',
        { type: 'worktree-chat.open_tab', ...SCOPE, initialMessage: PROMPT },
      ],
      [
        'a readiness fix',
        {
          type: 'workspace.start_readiness_fix',
          workspaceId: SCOPE.projectId,
          issueCode: ISSUE.code,
        },
      ],
      [
        'a chat whose session expired',
        {
          type: 'worktree-chat.run_chat_action',
          ...SCOPE,
          chatId: CHAT,
          action: 'hand_off',
        },
      ],
    ])(
      'never says a person wrote what an agent sends from %s',
      async (_from, action) => {
        interfaceMode = 'canopy';
        useChatStore.setState({
          fetchApprovalDefault: () => Promise.resolve('ask'),
          loadAllWorktreeTabs: () => Promise.resolve(),
          switchTab: () => undefined,
        });
        if (action.type === 'worktree-chat.run_chat_action')
          useChatStore.setState({
            selectedWorktree: SCOPE,
            worktreeChats: {
              [KEY]: {
                tabs: [
                  {
                    ...AUTO_CHAT,
                    interfaceMode,
                    readOnly: true,
                    staleSessionDetected: { droppedMessageText: '' },
                  },
                ],
                activeTabId: CHAT,
              },
            },
          });
        sent.length = 0;
        const arrived = new Promise<void>((resolve) => {
          onSend = resolve;
        });
        void run(action);
        await arrived;
        expect(sent).toEqual([
          expect.objectContaining({
            text: expect.stringContaining(PROMPT) as unknown,
          }),
        ]);
        expect(sent[0]).not.toHaveProperty('writtenByPerson');
      },
    );

    it.each([
      ['a person', { writtenByPerson: true }, true],
      ['nobody is known', {}, undefined],
    ] as const)(
      'tells the app that %s wrote a message',
      async (_who, options, expected) => {
        interfaceMode = 'canopy';
        useChatStore.setState({
          fetchApprovalDefault: () => Promise.resolve('ask'),
          loadAllWorktreeTabs: () => Promise.resolve(),
        });
        useChatStore.getState().createTab(SCOPE);
        sent.length = 0;
        const arrived = new Promise<void>((resolve) => {
          onSend = resolve;
        });
        void useChatStore
          .getState()
          .sendMessage(
            PROMPT,
            undefined,
            { ...SCOPE, chatId: CHAT },
            undefined,
            options,
          );
        await arrived;
        expect(sent).toEqual([expect.objectContaining({ text: PROMPT })]);
        expect(Reflect.get(Object(sent[0]), 'writtenByPerson')).toBe(expected);
      },
    );
  });
}
