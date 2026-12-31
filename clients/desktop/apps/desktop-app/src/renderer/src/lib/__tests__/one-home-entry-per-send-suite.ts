import {
  IpcAppErrorRejection,
  restoreIpcRejection,
} from '@canopy/desktop-shared/ipc/app-error-rejection';
import type {
  ChatSendRefusal,
  CoworkWorkEntryMeta,
} from '@canopy/desktop-shared/types';
import { createAppError } from '@canopy/protocol/app-errors';
import { firstSendRecovery } from '@/components/home/firstSendRecovery';
import * as homeModelPreflight from '@/components/home/homeModelPreflight';
import { dispatchHomeSend } from '@/components/home/homeSend';
import {
  dispatchEditedSchedule,
  sendEditedSchedule,
} from '@/lib/sendEditedSchedule';
import { registerWorkspaceIds } from '@/lib/cowork-registry';
import { usePendingReturns } from '@/stores/chat/local-refusal';
import { useChatStore } from '@/stores/chatStore';
import { useHomeComposerStore } from '@/stores/homeComposerStore';
import { useNavigationStore } from '@/stores/navigationStore';
import { useProjectsStore } from '@/stores/projectsStore';
import { useStandaloneChatStore } from '@/stores/standaloneChatStore';
import { useWorkspaceContextStore } from '@/stores/workspaceContextStore';

const HOME = 'cowork-default';
const OTHER = 'cowork-other-project';

interface Host {
  entries: Record<string, CoworkWorkEntryMeta[]>;
  created: number;
  refuseCreate: boolean;
  refuseSend: boolean;
  listFailsOnceSent: boolean;
}

export function registerOneHomeEntryPerSendSuite(): void {
  describe('a Send from Home while the main process never reuses an empty task (CAN-9907)', () => {
    const before = {
      chats: useChatStore.getState(),
      standalone: useStandaloneChatStore.getState(),
    };
    const host: Host = {
      entries: {},
      created: 0,
      refuseCreate: false,
      refuseSend: false,
      listFailsOnceSent: false,
    };
    let sent: { task: string; text: string }[] = [];
    let api: PropertyDescriptor | undefined;

    const home = (): ReturnType<typeof useStandaloneChatStore.getState> =>
      useStandaloneChatStore.getState();
    const send = (message: string, chatProjectId = HOME): Promise<string> =>
      home().createStandaloneChatWithMessage({ chatProjectId, message });
    const tasks = (projectId = HOME): string[] =>
      (host.entries[projectId] ?? []).map(({ id }) => id).sort();
    const outcome = (projectId = HOME): object => ({
      tasks: tasks(projectId),
      sent,
      shown: home().activeWorkEntryId,
      selected: useChatStore.getState().selectedWorktree?.worktreeId,
    });

    beforeEach(() => {
      Object.assign(host, {
        entries: {},
        created: 0,
        refuseCreate: false,
        refuseSend: false,
        listFailsOnceSent: false,
      });
      sent = [];
      api = Object.getOwnPropertyDescriptor(window, 'api');
      Object.defineProperty(window, 'api', {
        configurable: true,
        value: {
          savePreferences: () => Promise.resolve(),
          standaloneChat: { init: () => Promise.resolve() },
          sidebarItemGroups: { list: () => Promise.resolve([]) },
          chatProject: {
            list: () =>
              Promise.resolve({
                projects: [HOME, OTHER].map((id) => ({
                  id,
                  name: id,
                  createdAt: '2026-12-25T00:00:00.000Z',
                })),
              }),
          },
          workEntries: {
            list: ({ projectId }: { projectId: string }) =>
              host.listFailsOnceSent && sent.length > 0
                ? Promise.reject(new Error('The tasks were not listed.'))
                : Promise.resolve({
                    entries: [...(host.entries[projectId] ?? [])],
                  }),
            create: ({ projectId }: { projectId: string }) => {
              if (host.refuseCreate)
                return Promise.reject(new Error('The task was not created.'));
              host.created += 1;
              const entry: CoworkWorkEntryMeta = {
                id: `task-${String(host.created)}`,
                title: 'New Chat',
                createdAt: '2026-12-25T00:00:00.000Z',
                chatCount: 0,
              };
              host.entries[projectId] = [
                entry,
                ...(host.entries[projectId] ?? []),
              ];
              return Promise.resolve({ entry, reusedExistingEmpty: false });
            },
          },
        },
      });
      useStandaloneChatStore.setState({
        scopedWorkspaceId: null,
        initialized: false,
        chatProjects: [],
        chatProjectsLoaded: false,
        activeChatProjectId: HOME,
        activeWorkEntryId: null,
        loadingWorkEntryId: null,
        workEntries: [],
        sidebarEntriesByProject: {},
      });
      useChatStore.setState({
        selectedWorktree: null,
        worktreeChats: {},
        ensureModelDefaultsLoaded: () => Promise.resolve(null),
        setWorktreeDefaultPlugins: () => undefined,
        selectWorktree: (projectId, worktreeId) =>
          useChatStore.setState({
            selectedWorktree: { projectId, worktreeId },
          }),
        loadTabs: () => Promise.resolve(),
        syncActiveEmptyTabToDefaults: () => Promise.resolve(),
        ensureWorktreeHasChatTab: () => Promise.resolve(),
        createTab: () => undefined,
        closeTab: () => undefined,
        sendMessage: (text, _references, target) => {
          if (host.refuseSend)
            return Promise.reject(new Error('The message was not sent.'));
          sent.push({ task: target?.worktreeId ?? '', text });
          return Promise.resolve();
        },
      });
    });

    afterEach(() => {
      if (api) Object.defineProperty(window, 'api', api);
      else Reflect.deleteProperty(window, 'api');
      useChatStore.setState(before.chats, true);
      useStandaloneChatStore.setState(before.standalone, true);
    });

    it('makes one task when Home has none, sends the message there and shows it', async () => {
      await send('First message');
      expect(outcome()).toEqual({
        tasks: ['task-1'],
        sent: [{ task: 'task-1', text: 'First message' }],
        shown: 'task-1',
        selected: 'task-1',
      });
    });

    it('makes one task in another project that has none', async () => {
      host.entries[HOME] = [
        {
          id: 'home-task',
          title: 'Saved',
          createdAt: '2026-12-24T00:00:00.000Z',
          chatCount: 1,
        },
      ];
      await home().initialize();
      await send('For the other project', OTHER);
      expect(outcome(OTHER)).toEqual({
        tasks: ['task-1'],
        sent: [{ task: 'task-1', text: 'For the other project' }],
        shown: 'task-1',
        selected: 'task-1',
      });
      expect(tasks()).toEqual(['home-task']);
    });

    it('gives two Sends pressed together a task each', async () => {
      await Promise.all([send('One'), send('Two')]);
      expect(tasks()).toEqual(['task-1', 'task-2']);
      expect(sent.map(({ text }) => text).sort()).toEqual(['One', 'Two']);
      expect(sent.map(({ task }) => task).sort()).toEqual(tasks());
    });

    it('keeps its one task open when the message is refused', async () => {
      host.refuseSend = true;
      await expect(send('Refused')).rejects.toThrow(
        'The message was not sent.',
      );
      expect(outcome()).toEqual({
        tasks: ['task-1'],
        sent: [],
        shown: 'task-1',
        selected: 'task-1',
      });
    });

    it.each(['Home', 'quick prompt'])(
      'counts a %s message as sent when only the task list fails afterwards',
      async (from) => {
        host.listFailsOnceSent = true;
        await expect(
          from === 'Home'
            ? send('Taken')
            : home().createWorkEntryChatWithMessage({
                chatId: 'taken-chat',
                message: 'Taken',
              }),
        ).resolves.toEqual(expect.any(String));
        expect(sent).toEqual([{ task: 'task-1', text: 'Taken' }]);
      },
    );

    it.each([
      ['opens the chat when no newer message was started', null, ['chat'], ''],
      [
        'opens the chat and clears the text when an edit was undone before the chat was made',
        'undone',
        ['chat'],
        '',
      ],
      [
        'stays on New task when a newer message was started before the chat was made',
        'before',
        [],
        'Newer',
      ],
      [
        'stays on New task when a newer message was started after the chat was made',
        'after',
        [],
        'Newer',
      ],
    ] as const)('%s', async (_name, started, opened, left) => {
      const composer = useHomeComposerStore.getState();
      const { navigate } = useNavigationStore.getState();
      const pages: string[] = [];
      const { projects } = useProjectsStore.getState();
      const type = (text: string): void => {
        useHomeComposerStore.getState().setDraft({ text, fileReferences: [] });
      };
      const startNewer = (when: 'before' | 'after'): void => {
        if (started === when) type('Newer');
        if (started === 'undone' && when === 'before') {
          type('Newer');
          type('First');
        }
      };
      const preflight = jest
        .spyOn(homeModelPreflight, 'preflightHomeModel')
        .mockResolvedValue({ ok: true });
      try {
        useNavigationStore.setState({
          navigate: (page) => {
            pages.push(page);
          },
        });
        useStandaloneChatStore.setState({
          createStandaloneChatWithMessage: ({ onChatCreated }) => {
            startNewer('before');
            onChatCreated?.({
              projectId: HOME,
              worktreeId: 'task-1',
              chatId: 'chat-1',
            });
            startNewer('after');
            return Promise.resolve('chat-1');
          },
        });
        registerWorkspaceIds({ cowork: [HOME], code: [] });
        composer.reset();
        useHomeComposerStore.setState({
          loadBranchTargets: () => Promise.resolve(),
          workspaceId: HOME,
          model: 'claude-sonnet-4-5',
          text: 'First',
          attachments: [],
          fileReferences: [],
        });
        await expect(dispatchHomeSend()).resolves.toBe(true);
        expect(pages).toEqual(opened);
        expect(useHomeComposerStore.getState().text).toBe(left);
      } finally {
        preflight.mockRestore();
        useNavigationStore.setState({ navigate });
        useHomeComposerStore.setState(composer, true);
        useProjectsStore.setState({ projects: [...projects] });
      }
    });

    it('hands the text, picture, model and settings chosen in New task to the chat it starts (CAN-9905)', async () => {
      const composer = useHomeComposerStore.getState();
      const { navigate } = useNavigationStore.getState();
      const chosen = {
        model: 'gpt-6.1-sol',
        thinkingLevel: 'medium',
        speed: 'fast',
        approvalMode: 'auto',
        attachments: [
          { filename: 'plan.png', absolutePath: '/pictures/plan.png' },
        ],
        pluginSelections: {
          collectionIds: ['notes'],
          skillRefs: [],
          pluginRefs: [],
        },
      } as const;
      const given: object[] = [];
      const preflight = jest
        .spyOn(homeModelPreflight, 'preflightHomeModel')
        .mockResolvedValue({ ok: true });
      try {
        useNavigationStore.setState({ navigate: () => undefined });
        useStandaloneChatStore.setState({
          createStandaloneChatWithMessage: (request) => {
            given.push(request);
            return Promise.resolve('chat-1');
          },
        });
        registerWorkspaceIds({ cowork: [HOME], code: [] });
        composer.reset();
        useHomeComposerStore.setState({
          loadBranchTargets: () => Promise.resolve(),
          workspaceId: HOME,
          text: 'First',
          fileReferences: [],
          ...chosen,
          attachments: [...chosen.attachments],
          pluginSelections: {
            collectionIds: ['notes'],
            skillRefs: [],
            pluginRefs: [],
          },
        });
        await expect(dispatchHomeSend()).resolves.toBe(true);
        expect(given).toMatchObject([
          { chatProjectId: HOME, message: 'First', config: chosen },
        ]);
      } finally {
        preflight.mockRestore();
        useNavigationStore.setState({ navigate });
        useHomeComposerStore.setState(composer, true);
      }
    });

    it('leaves no task when none could be made, and the next Send makes one', async () => {
      host.refuseCreate = true;
      await expect(send('Again')).rejects.toThrow('The task was not created.');
      expect({ tasks: tasks(), sent }).toEqual({ tasks: [], sent: [] });
      host.refuseCreate = false;
      await send('Again');
      expect(outcome()).toEqual({
        tasks: ['task-1'],
        sent: [{ task: 'task-1', text: 'Again' }],
        shown: 'task-1',
        selected: 'task-1',
      });
    });

    it('keeps the text and picture and says the folder is not answering when its task could not be made (CAN-9905)', async () => {
      const title =
        "The project folder isn't answering, so the task wasn't created.";
      const attachments = [
        { filename: 'plan.png', absolutePath: '/pictures/plan.png' },
      ];
      const composer = useHomeComposerStore.getState();
      const preflight = jest
        .spyOn(homeModelPreflight, 'preflightHomeModel')
        .mockResolvedValue({ ok: true });
      await home().initialize();
      const create = jest
        .spyOn(window.api.workEntries, 'create')
        .mockImplementation(() =>
          Promise.reject(
            new Error(
              `Error invoking remote method 'work-entries:create': ${String(
                new IpcAppErrorRejection(
                  `Error: ${title}`,
                  {
                    ...createAppError('external.service_unavailable'),
                    copy: { title },
                  },
                  undefined,
                ),
              )}`,
            ),
          ).catch(restoreIpcRejection),
        );
      try {
        registerWorkspaceIds({ cowork: [HOME], code: [] });
        composer.reset();
        useHomeComposerStore.setState({
          loadBranchTargets: () => Promise.resolve(),
          workspaceId: HOME,
          model: 'claude-sonnet-4-5',
          text: 'First',
          attachments: [...attachments],
          fileReferences: [],
        });
        await expect(dispatchHomeSend()).resolves.toBe(false);
        expect(useHomeComposerStore.getState()).toMatchObject({
          text: 'First',
          attachments,
          isSending: false,
          sendError: { error: { copy: { title } } },
          sendErrorMissingFolder: null,
        });
        expect(create).toHaveBeenCalledTimes(1);
        expect(sent).toEqual([]);
      } finally {
        preflight.mockRestore();
        create.mockRestore();
        useHomeComposerStore.setState(composer, true);
      }
    });

    it('leaves a task alone that was open before the Send', async () => {
      await home().initialize();
      expect(outcome()).toEqual({
        tasks: ['task-1'],
        sent: [],
        shown: 'task-1',
        selected: 'task-1',
      });
      await send('Its own task');
      expect(outcome()).toEqual({
        tasks: ['task-1', 'task-2'],
        sent: [{ task: 'task-2', text: 'Its own task' }],
        shown: 'task-2',
        selected: 'task-2',
      });
    });

    it('still makes a new task for New Chat', async () => {
      await home().initialize();
      await home().createWorkEntry();
      expect(outcome()).toEqual({
        tasks: ['task-1', 'task-2'],
        sent: [],
        shown: 'task-2',
        selected: 'task-2',
      });
    });

    describe.each([
      ['after it was saved', true],
      ['before it was saved', false],
    ])('a message core-daemon refused %s', (_when, saved) => {
      const TEXT = 'Keep this text';
      const REFUSAL: ChatSendRefusal = {
        code: 'background_service_unavailable',
        message: "Couldn't verify who owned this work.",
        ...(saved && { saved }),
      };
      const closeTab = jest.fn();

      beforeEach(() => {
        closeTab.mockClear();
        useChatStore.setState({
          closeTab,
          sendMessage: (_text, _references, _target, _mode, options) => {
            options?.onDispatchRejected?.(REFUSAL);
            return Promise.reject(new Error(REFUSAL.message));
          },
        });
      });

      afterEach(() => {
        usePendingReturns.setState({ entries: [] });
        window.localStorage.clear();
      });

      it(`${saved ? 'keeps' : 'closes'} the chat it started from Home`, async () => {
        const keptInChat = jest.fn();
        const sending = home().createStandaloneChatWithMessage({
          chatProjectId: HOME,
          message: TEXT,
          chatId: 'home-chat',
          homeSubmission: {
            userMessageId: 'home-message',
            submittedAt: 1,
            onSending: () => undefined,
            onOwnerChanged: () => undefined,
            onDispatchUncertain: keptInChat,
          },
        });
        if (saved) await expect(sending).resolves.toBe('home-chat');
        else await expect(sending).rejects.toThrow(REFUSAL.message);
        expect(keptInChat).toHaveBeenCalledTimes(saved ? 1 : 0);
        expect(closeTab).toHaveBeenCalledTimes(saved ? 0 : 1);
      });

      it(`${saved ? 'does not give' : 'gives'} a quick prompt's text back`, async () => {
        const chatId = `quick-prompt-${saved ? 'saved' : 'unsaved'}`;
        await expect(
          home().createWorkEntryChatWithMessage({
            chatId,
            message: TEXT,
            sendOptions: {
              localAccountEpoch:
                useWorkspaceContextStore.getState().accountEpoch,
              userMessageId: `${chatId}-message`,
            },
          }),
        ).resolves.toBe(chatId);
        const returned = JSON.stringify([
          usePendingReturns.getState().entries,
          useChatStore.getState().getTabDraft(chatId) ?? [],
        ]);
        expect(returned.includes(TEXT)).toBe(!saved);
        expect(closeTab).not.toHaveBeenCalled();
      });

      it(`${saved ? 'leaves' : 'turns'} its edited schedule ${saved ? 'off' : 'on again'}`, async () => {
        const turned: boolean[] = [];
        const keepEdit = jest.fn();
        const warn = jest.fn();
        await sendEditedSchedule(
          undefined,
          'before',
          (enabled) => {
            turned.push(enabled);
            return Promise.resolve({
              ok: true,
              activity: { enabled, updatedAt: 'after' },
            });
          },
          () =>
            dispatchEditedSchedule(
              (options) => {
                options.onDispatchRejected?.(REFUSAL);
                return Promise.resolve();
              },
              keepEdit,
              warn,
            ),
          warn,
        );
        expect(turned).toEqual(saved ? [false] : [false, true]);
        expect(keepEdit).toHaveBeenCalledTimes(saved ? 0 : 1);
        expect(warn).not.toHaveBeenCalled();
      });

      it(`${saved ? 'does not put' : 'puts'} the text back in Home's message box`, () => {
        const restore = jest.fn(() => true);
        const keepInChat = jest.fn();
        const recovery = firstSendRecovery(restore, keepInChat, () => true);
        recovery.onDispatchRejected?.(REFUSAL);
        expect(restore.mock.calls).toEqual(saved ? [] : [[REFUSAL.message]]);
        expect(keepInChat).toHaveBeenCalledTimes(saved ? 1 : 0);
      });
    });
  });
}
