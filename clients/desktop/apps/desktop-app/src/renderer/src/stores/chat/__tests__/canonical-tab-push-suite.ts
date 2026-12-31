import {
  projectChatStateChanges,
  projectPortableChatEvent,
} from '@canopy/core-runtime/node/chat/state/services/chat-event-projection';
import type {
  ChatCommandRequest,
  ChatCreateTabCommand,
  ChatStateChange,
  ChatStateChangedEvent,
  PersistedChatTab,
} from '@canopy/desktop-shared/types';
import { initCodexModels } from '@canopy/desktop-shared/types';
import {
  CORE_CHAT_EVENT_UNREAD_TAB_FIELDS_KEY,
  CORE_STREAM_DEFINITIONS,
  withCoreChatEventUnreadTabFields,
} from '@canopy/protocol/canopy-core';
import {
  KEY,
  TARGET as OPEN,
  withOpenTabs,
} from '../../../../../main/canopy-runtime/__tests__/scheduled-send-time-window-suite';
import { daemonLegacyChatEvent } from '../../../../../main/canopy-runtime/daemon-chat-view';
import { applyCanonicalChanges } from '../canonical-changes';
import {
  qualifyChatStateChangedEvent,
  qualifyPairedId,
  qualifyPersistedTab,
} from '../paired-computer/translate';
import { fromPersistedTab } from '../persisted-tabs';
import type { ChatTab } from '../types';
import type * as StandaloneChatStoreModule from '../../standaloneChatStore';

const TARGET = { projectId: 'project-1', worktreeId: 'worktree-1' };
const AT = '2026-12-01T00:00:00.000Z';
const CHAT_TAB: PersistedChatTab = {
  id: 'chat-tab',
  title: 'Chat',
  createdAt: AT,
  messages: [],
  providerType: 'codex',
  model: 'gpt-5.3-codex',
};

function daemonPush(tab: PersistedChatTab): ChatStateChangedEvent {
  const event = {
    ...TARGET,
    schemaVersion: 1,
    eventId: 'event-1',
    occurredAt: AT,
    baseRevision: 5,
    revision: 6,
    changes: projectChatStateChanges([{ type: 'tab.created', tab }], {
      now: 1_700_000_000,
    }),
  } as unknown as ChatStateChangedEvent;
  const portable = CORE_STREAM_DEFINITIONS['core.chat.events'].item.parse(
    projectPortableChatEvent(event, false),
  );
  return daemonLegacyChatEvent(
    withCoreChatEventUnreadTabFields(
      event,
      portable,
    ) as unknown as ChatStateChangedEvent,
  );
}

export function registerCanonicalTabPushSuite(): void {
  describe('a daemon tab push in an open window (CAN-9913)', () => {
    const SETTINGS = {
      ...CHAT_TAB,
      providerType: 'claude',
      model: 'claude-opus-5',
      customTitle: 'Renamed',
      readOnly: true,
      executionHarness: 'opencode',
      turnEnds: { 'turn-1': { outcome: 'completed', endedAt: 1 } },
      selectedRepoId: 'repo-child',
      deferredToolsAllowed: false,
      sdkSessionId: 'sdk-session-77',
    } as unknown as PersistedChatTab;
    const afterPush = (
      shown: ChatTab,
      event: ChatStateChangedEvent,
      scope = TARGET,
    ): ChatTab | undefined =>
      applyCanonicalChanges(
        {
          chatState: { activeTabId: shown.id, tabs: [shown] },
          archives: [],
          runtimeByChatId: {},
          pendingQuestions: {},
        },
        event.changes,
        scope,
      ).chatState.tabs[0];

    it('keeps the settings a push leaves out, and drops those it clears', () => {
      const shown = fromPersistedTab(SETTINGS);
      expect(afterPush(shown, daemonPush(SETTINGS))).toMatchObject({
        selectedRepoId: 'repo-child',
        deferredToolsAllowed: false,
        sdkSessionId: 'sdk-session-77',
        customTitle: 'Renamed',
      });
      const { customTitle: _title, ...cleared } = SETTINGS;
      void _title;
      const after = afterPush(shown, daemonPush(cleared));
      expect(after?.customTitle).toBeUndefined();
      expect(after?.selectedRepoId).toBe('repo-child');
      const moved = afterPush(
        shown,
        daemonPush({ ...SETTINGS, providerType: 'codex' }),
      );
      expect(moved?.sdkSessionId).toBeUndefined();
    });

    it('takes from a paired computer only the fields a paired window may hold', () => {
      const device = 'Mb8kQz3Vh2xN0pRt5LwY7a';
      const scope = {
        projectId: qualifyPairedId(device, TARGET.projectId),
        worktreeId: qualifyPairedId(device, TARGET.worktreeId),
      };
      const shown = fromPersistedTab(qualifyPersistedTab(device, SETTINGS));
      const push = daemonPush(SETTINGS);
      const receive = (event: ChatStateChangedEvent): ChatTab | undefined =>
        afterPush(shown, qualifyChatStateChangedEvent(device, event), scope);
      const after = receive(push);
      expect(after).toMatchObject({
        readOnly: true,
        turnEnds: SETTINGS.turnEnds,
      });
      expect(after?.sdkSessionId).toBeUndefined();
      const wrong = receive({
        ...push,
        changes: push.changes.map((change) => ({
          ...change,
          [CORE_CHAT_EVENT_UNREAD_TAB_FIELDS_KEY]: [
            'sdkSessionId',
            '__proto__',
            'no-such-field',
            7,
          ],
        })),
      });
      expect(wrong?.sdkSessionId).toBeUndefined();
      expect(wrong?.turnEnds).toBeUndefined();
      expect(wrong?.readOnly).toBe(true);
    });
  });

  describe('what one chat event costs an open window (CAN-9913)', () => {
    const OTHER_TAB: PersistedChatTab = { ...CHAT_TAB, id: 'other-tab' };
    const answer = (): Promise<object> =>
      Promise.resolve({ outcome: 'applied' });
    const pushed = (
      revision: number,
      change: ChatStateChange,
    ): ChatStateChangedEvent => ({
      ...OPEN,
      schemaVersion: 1,
      eventId: `event-${String(revision)}`,
      occurredAt: AT,
      baseRevision: revision - 1,
      revision,
      changes: [change],
    });
    const text = (revision: number): ChatStateChangedEvent =>
      pushed(revision, {
        type: 'message.upserted',
        chatId: CHAT_TAB.id,
        message: {
          id: `reply-${String(revision)}`,
          role: 'assistant',
          timestamp: revision,
          blocks: [{ type: 'text', text: 'Hello' }],
        },
      });

    it('shows a status change and hidden text at once, and text on the next frame, each as one update', async () => {
      const { chatStoreRenderView } = await import('../../chatStore');
      const { applyChatStateChangedForRender } =
        await import('../render-cadence');
      await withOpenTabs([CHAT_TAB], answer, ({ useChatStore }) => {
        const updates = (
          event: ChatStateChangedEvent,
          hidden = false,
        ): { atOnce: number; shown: unknown[] } => {
          const shown: unknown[] = [];
          const frames: (() => void)[] = [];
          const stop = chatStoreRenderView.subscribe((state) => {
            const tab = state.worktreeChats[KEY]?.tabs[0];
            shown.push({
              status: tab?.status,
              messages: tab?.messages.length,
              revision: state.chatStateSync[KEY]?.revision,
            });
          });
          const state = useChatStore.getState();
          applyChatStateChangedForRender(event, {
            apply: state.handleChatStateChanged,
            runtimeByChatId: state.runtimeByChatId,
            delegationStreamHints: state.delegationStreamHints,
            view: chatStoreRenderView,
            scheduler: {
              requestFrame: (run) => frames.push(run),
              cancelFrame: () => undefined,
              setTimer: () => 0,
              clearTimer: () => undefined,
              isHidden: () => hidden,
            },
          });
          const atOnce = shown.length;
          for (const run of frames) run();
          stop();
          return { atOnce, shown };
        };
        const started = pushed(6, {
          type: 'runtime.patched',
          chatId: CHAT_TAB.id,
          runtime: { status: 'streaming', queuedMessageIds: [] },
        });
        expect(updates(started)).toEqual({
          atOnce: 1,
          shown: [{ status: 'streaming', messages: 0, revision: 6 }],
        });
        expect(updates(text(7))).toEqual({
          atOnce: 0,
          shown: [{ status: 'streaming', messages: 1, revision: 7 }],
        });
        expect(updates(text(8), true)).toEqual({
          atOnce: 1,
          shown: [{ status: 'streaming', messages: 2, revision: 8 }],
        });
        return Promise.resolve();
      });
    }, 120_000);

    it.each([
      ['answered', false],
      ['not answered', true],
    ])(
      'keeps the order chats were opened in when one is saved before the list is read again, its save %s (CAN-9907)',
      async (_what, answerLost) => {
        const { appendNewTab } = await import('../tab-lifecycle');
        const ids = ['opened-1', 'opened-2', 'opened-3'];
        const saved: string[] = [];
        let accepts = ['opened-3'];
        let last = (): ChatCommandRequest | undefined => undefined;
        const answerCreate = (): Promise<object> => {
          const command = last()?.command;
          if (command?.type !== 'chat.create_tab')
            return Promise.resolve({ outcome: 'applied', revision: 20 });
          if (!accepts.includes(command.tabId))
            return Promise.reject(new Error('the connection was lost'));
          const again = saved.includes(command.tabId);
          if (!again) saved.push(command.tabId);
          if (answerLost && saved.length === 1 && !again)
            return Promise.reject(new Error('the connection was lost'));
          return Promise.resolve({
            outcome: again ? 'already_applied' : 'applied',
            revision: 5 + saved.length,
          });
        };
        await withOpenTabs(
          [CHAT_TAB],
          answerCreate,
          async ({ useChatStore, sent, failReread, reread }) => {
            last = (): ChatCommandRequest | undefined => sent.at(-1);
            const listed = (): PersistedChatTab[] => [
              CHAT_TAB,
              ...saved.map((id) => ({ ...CHAT_TAB, id })),
            ];
            const until = async (done: () => boolean): Promise<void> => {
              for (let tries = 0; !done(); tries += 1) {
                if (tries > 400) throw new Error('Timed out waiting.');
                await new Promise((resolve) => setTimeout(resolve, 5));
              }
            };
            const creates = (): number =>
              sent.filter(({ command }) => command.type === 'chat.create_tab')
                .length;
            await failReread();
            for (const id of ids)
              appendNewTab(
                { ...OPEN, id, restored: true },
                useChatStore.setState,
                useChatStore.getState,
              );
            await reread(5, CHAT_TAB);
            await until(() => creates() === 3 && saved.length === 1);
            await failReread();
            accepts = ids;
            await reread(6, ...listed());
            await until(() => saved.length === 3);
            await reread(8, ...listed());
            await until(() =>
              sent.some(({ command }) => command.type === 'chat.reorder_tabs'),
            );
            await new Promise((resolve) => setTimeout(resolve, 100));
            expect(saved[0]).toBe('opened-3');
            expect(
              sent.flatMap(({ command }) =>
                command.type === 'chat.reorder_tabs' ? [command.tabIds] : [],
              ),
            ).toEqual([[CHAT_TAB.id, ...ids]]);
          },
        );
      },
      120_000,
    );

    it('saves chats opened during an outage one at a time, in the order they were opened, even when the last is asked for first (CAN-9907)', async () => {
      const { appendNewTab } = await import('../tab-lifecycle');
      const { pendingTabCreation } = await import('../pending-tab-creation');
      const ids = ['opened-1', 'opened-2', 'opened-3'];
      let release = (): void => undefined;
      const held = new Promise<void>((resolve) => {
        release = resolve;
      });
      let revision = 5;
      const answerWhenReleased = async (): Promise<object> => {
        await held;
        revision += 1;
        return { outcome: 'applied', revision };
      };
      await withOpenTabs(
        [CHAT_TAB],
        answerWhenReleased,
        async ({ useChatStore, sent, phase, failReread, reread }) => {
          const created = (): string[] =>
            sent.flatMap(({ command }) =>
              command.type === 'chat.create_tab' ? [command.tabId] : [],
            );
          const until = async (count: number): Promise<void> => {
            for (let tries = 0; created().length < count; tries += 1) {
              if (tries > 400) throw new Error('Timed out waiting.');
              await new Promise((resolve) => setTimeout(resolve, 5));
            }
          };
          await failReread();
          const stop = useChatStore.subscribe(() => {
            if (phase() === 'live')
              void pendingTabCreation(
                OPEN.projectId,
                OPEN.worktreeId,
                'opened-3',
              );
          });
          for (const [index, id] of ids.entries())
            appendNewTab(
              { ...OPEN, id, restored: true, restoredAfter: ids[index - 1] },
              useChatStore.setState,
              useChatStore.getState,
            );
          await reread(5, CHAT_TAB);
          await until(1);
          await new Promise((resolve) => setTimeout(resolve, 100));
          expect(created()).toEqual(['opened-1']);
          release();
          await until(3);
          stop();
          expect(created()).toEqual(ids);
        },
      );
    }, 120_000);

    interface HomeHost {
      readonly saves: string[];
      readonly messages: object[];
      chats: Record<string, unknown>[];
      firstRun: ChatTab['modelConfig'] | undefined;
      shown: string[] | undefined;
    }

    const withHomeHost = async (
      options: {
        readonly chats?: readonly string[];
        readonly unseen?: string;
        readonly typedIn?: string;
        readonly opens?: boolean;
        readonly hasTask?: boolean;
      },
      act: (stores: {
        standalone: ReturnType<
          (typeof StandaloneChatStoreModule)['useStandaloneChatStore']['getState']
        >;
        host: HomeHost;
      }) => Promise<void>,
    ): Promise<HomeHost> => {
      const entry = {
        id: OPEN.worktreeId,
        title: 'New Chat',
        createdAt: AT,
        chatCount: 0,
      };
      const host: HomeHost = {
        saves: [],
        messages: [],
        chats: (options.chats ?? []).map((id) => ({ ...CHAT_TAB, id })),
        firstRun: undefined,
        shown: undefined,
      };
      const has = (id: unknown): boolean =>
        host.chats.some((chat) => chat.id === id);
      const patch = (id: string, change: Record<string, unknown>): void => {
        host.chats = host.chats.map((chat) =>
          chat.id === id ? { ...chat, ...change } : chat,
        );
      };
      const add = (create: ChatCreateTabCommand): void => {
        const { type: _type, starter: _starter, tabId, ...settings } = create;
        void _type;
        void _starter;
        host.chats = [
          ...host.chats,
          { id: tabId, createdAt: AT, messages: [], ...settings },
        ];
      };
      let revision = 5;
      let last = (): ChatCommandRequest | undefined => undefined;
      const saveCommand = (): Promise<object> => {
        const command = last()?.command;
        if (command?.type === 'chat.create_tab') {
          if (has(command.tabId))
            return Promise.resolve({
              outcome: 'already_applied',
              entityId: command.tabId,
              revision,
            });
          host.saves.push(
            `create ${command.starter ? 'starter' : command.tabId}`,
          );
          add(command);
        }
        if (command?.type === 'chat.close_tab') {
          const { replacementTab, tabId } = command;
          const replaces = replacementTab && host.chats.length === 1;
          host.saves.push(
            replaces
              ? `replace ${tabId} with ${replacementTab.tabId}`
              : `delete ${tabId}`,
          );
          host.chats = host.chats.filter(({ id }) => id !== tabId);
          if (replaces) add(replacementTab);
        }
        revision += 1;
        return Promise.resolve({ outcome: 'applied', revision });
      };
      await withOpenTabs(
        [],
        saveCommand,
        async ({ useChatStore, sent }) => {
          last = (): ChatCommandRequest | undefined => sent.at(-1);
          const { useStandaloneChatStore } =
            await import('../../standaloneChatStore');
          const before = useStandaloneChatStore.getState();
          const put = (owner: unknown, name: string, value: unknown): void => {
            Reflect.set(Object(owner), name, value);
          };
          const api: unknown = Reflect.get(globalThis.window, 'api');
          const chat: unknown = Reflect.get(Object(api), 'chat');
          const approvals: unknown = Reflect.get(Object(api), 'approvals');
          put(chat, 'getState', () => {
            const tabs =
              host.saves.length === 0
                ? host.chats.filter(({ id }) => id !== options.unseen)
                : host.chats;
            return Promise.resolve({
              schemaVersion: 1,
              ...OPEN,
              revision,
              tabsFile: {
                version: 1,
                revision,
                activeTabId: tabs.at(-1)?.id ?? '',
                tabs,
              },
              archives: [],
              runtimeByChatId: {},
              queue: [],
            });
          });
          put(
            chat,
            'toggleCodexFastMode',
            ({ chatId, speed }: { chatId: string; speed: string }) => {
              const saved: unknown = host.chats.find(
                ({ id }) => id === chatId,
              )?.modelConfig;
              patch(chatId, { modelConfig: { ...Object(saved), speed } });
              return Promise.resolve();
            },
          );
          put(
            api,
            'approvals',
            new Proxy(
              {
                setMode: ({
                  chatId,
                  mode,
                }: {
                  chatId: string;
                  mode: string;
                }): Promise<void> => {
                  patch(chatId, { approvalMode: mode });
                  return Promise.resolve();
                },
              },
              {
                get: (known, name): unknown =>
                  Reflect.get(known, name) ?? approvals,
              },
            ),
          );
          put(api, 'chatProject', {
            list: () =>
              Promise.resolve({
                projects: [
                  { id: OPEN.projectId, name: 'Notes', createdAt: AT },
                ],
              }),
          });
          put(api, 'workEntries', {
            list: () =>
              Promise.resolve({
                entries: options.hasTask === false ? [] : [entry],
              }),
            create: () =>
              options.opens === false
                ? Promise.reject(new Error('The task was not opened.'))
                : Promise.resolve({ entry, reusedExistingEmpty: true }),
          });
          useChatStore.setState({
            selectedWorktree: null,
            ...(options.typedIn && {
              composerTextPresent: { [options.typedIn]: true },
            }),
            sendMessage: (text, _references, target, _mode, sending) => {
              host.firstRun = useChatStore
                .getState()
                .worktreeChats[KEY]?.tabs.find(
                  ({ id }) => id === target?.chatId,
                )?.modelConfig;
              host.messages.push({
                text,
                chatId: target?.chatId,
                attachmentPaths: sending?.attachmentPaths,
              });
              return Promise.resolve();
            },
          });
          useStandaloneChatStore.setState({
            scopedWorkspaceId: null,
            initialized: false,
            activeChatProjectId: OPEN.projectId,
            activeWorkEntryId: null,
            workEntries: [],
          });
          try {
            await act({ standalone: useStandaloneChatStore.getState(), host });
            for (let tries = 0; host.saves.length === 0; tries += 1) {
              if (tries > 400) throw new Error('Timed out waiting.');
              await new Promise((resolve) => setTimeout(resolve, 5));
            }
            host.shown = useChatStore
              .getState()
              .worktreeChats[KEY]?.tabs.map(({ id }) => id);
          } finally {
            useStandaloneChatStore.setState(before, true);
          }
        },
        () => Promise.resolve(),
      );
      return host;
    };
    const FROM_HOME = {
      chatProjectId: OPEN.projectId,
      message: 'Summarise the notes.',
      chatId: 'home-chat',
    };
    const SENT = [{ text: FROM_HOME.message, chatId: 'home-chat' }];

    it.each([
      ['saves one chat in a task that has none, the one it started', true],
      ['leaves one empty chat to type in when it could not go on', false],
    ])(
      'a Send from Home %s (CAN-9905)',
      async (_what, goesOn) => {
        const { saves, messages, shown, chats } = await withHomeHost(
          { opens: goesOn },
          async ({ standalone }) => {
            const sending =
              standalone.createStandaloneChatWithMessage(FROM_HOME);
            if (goesOn) await expect(sending).resolves.toBe('home-chat');
            else
              await expect(sending).rejects.toThrow('The task was not opened.');
          },
        );
        expect({ saves, messages, shown }).toEqual({
          saves: [goesOn ? 'create home-chat' : 'create starter'],
          messages: goesOn ? SENT : [],
          shown: chats.map(({ id }) => id),
        });
      },
      120_000,
    );

    it.each([
      [
        'takes its place in one save',
        {},
        ['replace starter with home-chat'],
        ['home-chat'],
      ],
      [
        'still gets its own chat when another window has just added one',
        { chats: ['starter', 'other'], unseen: 'other' },
        ['delete starter', 'create home-chat'],
        ['other', 'home-chat'],
      ],
      [
        'leaves it alone when text was typed in it',
        { typedIn: 'starter' },
        ['create home-chat'],
        ['starter', 'home-chat'],
      ],
    ])(
      'a Send from Home into a task with an empty chat %s (CAN-9905)',
      async (_what, options, saves, chats) => {
        const host = await withHomeHost(
          { chats: ['starter'], ...options },
          async ({ standalone }) => {
            await standalone.createStandaloneChatWithMessage(FROM_HOME);
          },
        );
        expect({
          saves: host.saves,
          chats: host.chats.map(({ id }) => id),
          messages: host.messages,
        }).toEqual({ saves, chats, messages: SENT });
      },
      120_000,
    );

    it.each([
      ['no chat', []],
      ['an empty chat', ['starter']],
    ])(
      'a Send from Home into a task with %s brings its text, picture, model and settings (CAN-9905)',
      async (_what, chats) => {
        const pluginSelections = {
          collectionIds: ['notes'],
          skillRefs: [],
          pluginRefs: [],
        };
        initCodexModels([{ id: 'gpt-5.3-codex', label: 'Codex' }]);
        const host = await withHomeHost({ chats }, async ({ standalone }) => {
          await standalone.createStandaloneChatWithMessage({
            ...FROM_HOME,
            config: {
              model: 'gpt-5.3-codex',
              modelExplicitlyChosen: true,
              thinkingLevel: 'medium',
              speed: 'fast',
              planMode: true,
              approvalMode: 'auto',
              pluginSelections,
              attachments: [
                { filename: 'plan.png', absolutePath: '/pictures/plan.png' },
              ],
            },
          });
        }).finally(() => initCodexModels([]));
        expect(host.messages).toEqual([
          { ...SENT[0], attachmentPaths: ['/pictures/plan.png'] },
        ]);
        expect(host.firstRun).toMatchObject({
          thinkingLevel: 'medium',
          speed: 'fast',
        });
        expect(host.chats).toMatchObject([
          {
            id: 'home-chat',
            model: 'gpt-5.3-codex',
            modelConfig: { thinkingLevel: 'medium', speed: 'fast' },
            planMode: true,
            approvalMode: 'auto',
            pluginSelections,
          },
        ]);
      },
      120_000,
    );

    it('a new Cowork project that was opened without sending has one empty chat to type in (CAN-9905)', async () => {
      const host = await withHomeHost(
        { hasTask: false },
        async ({ standalone }) => {
          await standalone.initialize();
        },
      );
      expect({ saves: host.saves, messages: host.messages }).toEqual({
        saves: ['create starter'],
        messages: [],
      });
      expect(host.shown).toEqual(host.chats.map(({ id }) => id));
    }, 120_000);

    it('checks no chat against its turn when only the revision moves, and checks again when the list goes stale and comes back', async () => {
      const { installRuntimeDivergenceDetector } =
        await import('../runtime-divergence');
      await withOpenTabs([CHAT_TAB, OTHER_TAB], answer, ({ useChatStore }) => {
        const stop = installRuntimeDivergenceDetector();
        try {
          let reads = 0;
          useChatStore.setState(({ worktreeChats }) => ({
            worktreeChats: {
              ...worktreeChats,
              [KEY]: {
                ...worktreeChats[KEY],
                tabs: worktreeChats[KEY].tabs.map(
                  (tab) =>
                    new Proxy(tab, {
                      get: (target, field): unknown => {
                        reads += 1;
                        return Reflect.get(target, field);
                      },
                    }),
                ),
              },
            },
          }));
          const readsFor = (
            phase: 'live' | 'refreshing',
            revision: number,
          ): number => {
            reads = 0;
            useChatStore.setState(({ chatStateSync }) => ({
              chatStateSync: { ...chatStateSync, [KEY]: { phase, revision } },
            }));
            return reads;
          };
          expect(readsFor('live', 6)).toBe(0);
          expect(readsFor('refreshing', 6)).toBeGreaterThan(0);
          expect(readsFor('live', 6)).toBeGreaterThan(0);
          expect(readsFor('live', 7)).toBe(0);
        } finally {
          stop();
        }
        return Promise.resolve();
      });
    }, 120_000);
  });
}
