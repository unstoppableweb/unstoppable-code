import type * as HostChat from '../main-hosted-host-chat';
import type { ChatSendMessageRequest } from '@canopy/desktop-shared/types';
import { APP_ADVISOR_PROJECT_ID } from '@canopy/protocol/chat-targets';
import { forgetDoMock } from '../../../__tests__/forgetDoMock';
import { registerUnsentNoticeSuite } from './unsent-notice-suite';
import type * as WatcherDeliveryModule from '../watcher-chat-delivery';

const DAY_MS = 24 * 60 * 60_000;
const TARGET = { projectId: 'project', worktreeId: 'tree', chatId: 'chat' };
const WATCHER = {
  ...TARGET,
  watcherId: 'watcher',
  deliveryId: 'delivery',
  text: 'The build is red',
  watcherFired: { kind: 'ci' },
};

const COWORK = 'cowork-default';

const mocked = new Set<string>();
function double(path: string, exports: object): void {
  mocked.add(path);
  jest.doMock(path, () => exports);
}
function forgetDoubles(): void {
  for (const path of Array.from(mocked)) forgetDoMock(jest, path);
  mocked.clear();
}

export interface Chat {
  route: () => Promise<unknown>;
  taken: string[];
  send: (request: ChatSendMessageRequest) => Promise<void>;
  sent: ChatSendMessageRequest[];
  cleared: unknown[];
  started: string[];
  needsMain: boolean;
  unsent: { claimed: boolean; stopped: boolean } | undefined;
  claimedBefore: boolean;
  tail: () => Promise<unknown>;
  tab: { interfaceMode?: string; providerType?: string };
  settings: () => Promise<unknown>;
  transcript: string[] | undefined;
}

async function withDelivery(
  run: (
    chat: Chat,
    delivery: typeof WatcherDeliveryModule,
  ) => Promise<void> | void,
): Promise<void> {
  const chat: Chat = {
    route: () => Promise.resolve({ kind: 'settings_unserved' }),
    taken: [],
    send: () => Promise.resolve(),
    sent: [],
    cleared: [],
    started: [],
    needsMain: true,
    unsent: undefined,
    claimedBefore: false,
    tail: () => Promise.resolve([]),
    tab: {},
    settings: () =>
      Promise.resolve({
        tab: chat.tab,
        options: {
          approvalMode: 'ask',
          ...(chat.tab.interfaceMode && {
            interfaceMode: chat.tab.interfaceMode,
          }),
        },
      }),
    transcript: [],
  };
  class ChatTurnBusyError extends Error {}
  double('../chat-state-construction-gate', {
    isChatStateConstructionAdmitted: (): boolean => false,
  });
  double('../../lib/claude-tui-chats', {
    ...jest.requireActual<object>('../../lib/claude-tui-chats'),
    getEffectiveClaudeChatInterfaceMode: (mode?: string): string =>
      mode ?? 'canopy',
  });
  double('../../project-discovery/runtime-state', {
    routeTaskChatSettingsRead: (): Promise<unknown> => chat.route(),
    readTaskWatcherChats: (): Promise<unknown> =>
      Promise.resolve([
        {
          chatId: TARGET.chatId,
          inputs: { rows: chat.taken.map((inputId) => ({ inputId })) },
          queuedInputs: [],
        },
      ]),
    TaskChatSettingsUnservedError: class extends Error {},
  });
  double('../../canopy-runtime/daemon-chat-provider-event-route', {
    isMainHostedForwardRoute: (): boolean => true,
    unsentPromptOf: (): unknown => chat.unsent,
    wasClaimedByEarlierRun: (): boolean => chat.claimedBefore,
  });
  double('../main-hosted-host-chat', {
    readHostSendChat: (): Promise<unknown> => chat.settings(),
    mainHostedChatHas: (_target: unknown, id: string): Promise<boolean> =>
      chat.transcript
        ? Promise.resolve(chat.transcript.includes(id))
        : Promise.reject(new Error('The transcript is away.')),
    readMainHostedChatTail: (): Promise<unknown> => chat.tail(),
  });
  double('../chat-queue-service', { ChatTurnBusyError });
  double('../../canopy-runtime/electron-daemon-main-hosted-client', {
    isRetryableForwardError: (error: unknown): boolean =>
      error instanceof Error && error.name === 'CanopyOutcomeUnknownError',
  });
  const take = async (request: ChatSendMessageRequest): Promise<void> => {
    await chat.send(request);
    chat.sent.push(request);
    chat.taken.push(request.userMessageId);
  };
  double('../chat-service', {
    queueWatcherChatMessage: take,
    dispatchLocalWorktreeChatMessage: async (
      request: ChatSendMessageRequest,
    ): Promise<void> => {
      chat.started.push(request.projectId);
      await take(request);
    },
  });
  double('../chat-needs-main', {
    watcherSendOf: (send: ChatSendMessageRequest): Promise<unknown> =>
      Promise.resolve({ send, needsMain: chat.needsMain }),
  });
  double('../../lib/workspace-registry', {
    ...jest.requireActual<object>('../../lib/workspace-registry'),
    isCoworkWorkspace: (id: string): boolean => id === COWORK,
  });
  double('../../app-advisor/hosted-bot-watcher', {
    readHostedBotChat: (): Promise<unknown> =>
      Promise.resolve({ approvalMode: 'ask' }),
    sendHostedBotWatcher: take,
  });
  double('../../app-advisor/hosted-bot-senders', { storedChoices: {} });
  double('../../lib/usage-limited-chats-registry', {
    clearUsageLimitedChat: (target: unknown): Promise<void> => {
      chat.cleared.push(target);
      return Promise.resolve();
    },
  });
  jest.resetModules();
  try {
    await jest.isolateModulesAsync(async () => {
      await run(chat, await import('../watcher-chat-delivery'));
    });
  } finally {
    forgetDoubles();
  }
}

const failureOf = (sent: Promise<unknown>): Promise<unknown> =>
  sent.then(
    () => undefined,
    (error: unknown) => error,
  );

export function registerMainSendHoldsSuite(): void {
  describe("CAN-9908: main's own sends into chats core-daemon owns", () => {
    it("keeps a watcher's message while the background service is down, and sends it once afterwards", async () => {
      await withDelivery(async (chat, delivery) => {
        const reason = 'the background service is down';
        chat.route = (): Promise<never> => Promise.reject(new Error(reason));
        const send = (): Promise<unknown> =>
          delivery.deliverWatcherMessageToChat(WATCHER);
        const kept = await failureOf(send());
        expect(kept).toMatchObject({
          name: 'WatcherRecipientNotReadyError',
          outcome: 'held',
        });
        expect((kept as Error).message).toContain(reason);
        expect(chat.sent).toEqual([]);

        chat.route = (): Promise<unknown> =>
          Promise.resolve({ kind: 'settings_unserved' });
        await expect(send()).resolves.toBe('submitted');
        await expect(send()).resolves.toBe('already_delivered');
        expect(chat.sent.map(({ userMessageId }) => userMessageId)).toEqual([
          'watcher-delivery',
        ]);
      });
    });

    it('fails a message its chat held for a day without sending it, also after a restart, and sends one nobody tried', async () => {
      await withDelivery(async (chat, delivery) => {
        const heldFor = (ms: number): Promise<unknown> =>
          delivery.deliverWatcherMessageToChat({
            ...WATCHER,
            deliveryId: `held-${String(ms)}`,
            heldSince: new Date(Date.now() - ms).toISOString(),
          });
        const ended = await failureOf(heldFor(DAY_MS));
        expect((ended as Error).message).toContain('for a day');
        expect(ended).not.toHaveProperty('outcome');
        expect(chat.sent).toEqual([]);
        await expect(heldFor(DAY_MS - 60_000)).resolves.toBe('submitted');
        await expect(
          delivery.deliverWatcherMessageToChat(WATCHER),
        ).resolves.toBe('submitted');
        expect(chat.sent).toHaveLength(2);
      });
    });

    it("keeps a chat's usage limit record when core-daemon only saved the message (CAN-9909)", async () => {
      await withDelivery(async (chat, delivery) => {
        await expect(
          delivery.deliverWatcherMessageToChat(WATCHER),
        ).resolves.toBe('submitted');
        expect(chat.sent).toHaveLength(1);
        expect(chat.cleared).toEqual([]);
      });
    });

    it("starts a Cowork chat's message at once instead of saving it, and leaves the usage limit record to the accepted turn (CAN-9909)", async () => {
      await withDelivery(async (chat, delivery) => {
        await expect(
          delivery.deliverWatcherMessageToChat({
            ...WATCHER,
            projectId: COWORK,
          }),
        ).resolves.toBe('submitted');
        await expect(
          delivery.deliverWatcherMessageToChat({
            ...WATCHER,
            deliveryId: 'saved',
          }),
        ).resolves.toBe('submitted');
        expect(chat.sent).toHaveLength(2);
        expect(chat.started).toEqual([COWORK]);
        expect(chat.cleared).toEqual([]);
      });
    });

    it('saves the message of a Cowork chat in core-daemon once core-daemon runs the chat, and starts nothing in the app (CAN-9909)', async () => {
      await withDelivery(async (chat, delivery) => {
        chat.needsMain = false;
        const send = (): Promise<unknown> =>
          delivery.deliverWatcherMessageToChat({
            ...WATCHER,
            projectId: COWORK,
          });
        await expect(send()).resolves.toBe('submitted');
        await expect(send()).resolves.toBe('already_delivered');
        expect(chat.sent).toHaveLength(1);
        expect(chat.started).toEqual([]);
      });
    });

    it("clears a Bot chat's usage limit record once its message was sent (CAN-9909)", async () => {
      await withDelivery(async (chat, delivery) => {
        const target = { ...TARGET, projectId: APP_ADVISOR_PROJECT_ID };
        await expect(
          delivery.deliverWatcherMessageToChat({ ...WATCHER, ...target }),
        ).resolves.toBe('submitted');
        expect(chat.sent).toHaveLength(1);
        expect(chat.cleared).toEqual([target]);
      });
    });

    it("keeps a message whose answer from core-daemon was lost, and doesn't send it again once the chat has it", async () => {
      await withDelivery(async (chat, delivery) => {
        const lost = Object.assign(new Error('No answer came.'), {
          name: 'CanopyOutcomeUnknownError',
        });
        chat.send = ({ userMessageId }): Promise<never> => {
          chat.taken.push(userMessageId);
          return Promise.reject(lost);
        };
        const send = (): Promise<unknown> =>
          delivery.deliverWatcherMessageToChat(WATCHER);
        await expect(failureOf(send())).resolves.toMatchObject({
          outcome: 'held',
        });
        await expect(send()).resolves.toBe('already_delivered');
        expect(chat.sent).toEqual([]);
      });
    });

    it.each([
      ['the chat already has it', ['watcher-delivery'], 'already_delivered'],
      ['the chat never got it', [], 'refused'],
    ])(
      'does not call a message lost when a second save is refused and %s',
      async (_why, transcript, outcome) => {
        await withDelivery(async (chat, delivery) => {
          chat.transcript = transcript;
          chat.send = (): Promise<never> =>
            Promise.reject(new Error('The key was used for another message.'));
          const sent = delivery.deliverWatcherMessageToChat(WATCHER).then(
            (answer) => answer,
            () => 'refused',
          );
          await expect(sent).resolves.toBe(outcome);
          expect(chat.sent).toEqual([]);
        });
      },
    );

    it('takes what a delegation notice and an automatic deletion report carry, and sends neither as the person', async () => {
      await withDelivery(async (chat, delivery) => {
        const facts: unknown[] = [];
        chat.send = async (request): Promise<void> => {
          const { mainHostedHostSend } =
            await import('../../canopy-runtime/daemon-host-chat-send');
          facts.push(mainHostedHostSend(request, 'watcher-delivery'));
        };
        await expect(
          delivery.deliverGeneratedWatcherMessageToChat({
            ...TARGET,
            userMessageId: 'batch',
            text: 'A delegate finished',
            hiddenContextText: 'Its result',
            watcherFired: { kind: 'Delegate' },
            delegationNoticeBatchId: 'batch',
          }),
        ).resolves.toBe('submitted');
        await expect(
          delivery.deliverWatcherMessageToChat({
            ...WATCHER,
            watcherFired: { kind: 'work-entry-auto-delete' },
          }),
        ).resolves.toBe('submitted');
        expect(facts).toMatchObject([
          { feature: 'watcher-delivery', watcherFired: { kind: 'Delegate' } },
          {
            feature: 'watcher-delivery',
            watcherFired: { kind: 'work-entry-auto-delete' },
          },
        ]);
      });
    });

    it.each(['claude-code', 'auto'])(
      "leaves a watcher's message to a terminal chat (%s) to the window that types it, also after a day",
      async (interfaceMode) => {
        await withDelivery(async (chat, delivery) => {
          chat.tab = { interfaceMode };
          chat.send = async (request): Promise<void> => {
            const { mainHostedHostSend } =
              await import('../../canopy-runtime/daemon-host-chat-send');
            mainHostedHostSend(request, 'watcher-delivery');
          };
          const send = (heldSince?: string): Promise<unknown> =>
            delivery.deliverWatcherMessageToChat({ ...WATCHER, heldSince });
          await expect(send()).resolves.toBe('terminal_presenter');
          const early = new Date(Date.now() - 2 * DAY_MS).toISOString();
          await expect(send(early)).resolves.toBe('terminal_presenter');
          expect(chat.sent).toEqual([]);
        });
      },
    );

    it('knows a terminal chat whose settings only a live session has, and holds any other', async () => {
      await withDelivery(async (chat, delivery) => {
        const read = jest.fn(() => Promise.resolve(chat.tab));
        double('../session-chat-scope-reads', {
          readSessionChatSettings: read,
        });
        chat.settings = (): Promise<never> =>
          Promise.reject(new Error('no live session'));
        const send = (): Promise<unknown> =>
          delivery.deliverWatcherMessageToChat(WATCHER);
        const kept = await failureOf(send());
        expect(kept).toMatchObject({ outcome: 'held' });
        expect((kept as Error).message).toContain('no live session');
        chat.tab = { interfaceMode: 'claude-code' };
        await expect(send()).resolves.toBe('terminal_presenter');
        expect(read).toHaveBeenLastCalledWith(
          TARGET.projectId,
          TARGET.worktreeId,
          TARGET.chatId,
        );
        expect(chat.sent).toEqual([]);
      });
    });

    it('does not have a message typed again that started the terminal before a restart', async () => {
      await withDelivery(async (chat, delivery) => {
        chat.tab = { interfaceMode: 'claude-code' };
        chat.transcript = ['watcher-delivery'];
        const outcome = await delivery.deliverWatcherMessageToChat(WATCHER);
        expect(outcome).toBe('already_delivered');
      });
    });

    it.each(['the chat list', 'its settings', 'its transcript'])(
      'keeps a message past the day limit while %s cannot be read yet, and has it typed once',
      async (read) => {
        await withDelivery(async (chat, delivery) => {
          chat.tab = { interfaceMode: 'claude-code' };
          const { route, settings } = chat;
          const away = (): Promise<never> =>
            Promise.reject(new Error('still starting'));
          double('../session-chat-scope-reads', {
            readSessionChatSettings: away,
          });
          if (read === 'the chat list') chat.route = away;
          else if (read === 'its settings') chat.settings = away;
          else chat.transcript = undefined;
          const heldSince = new Date(Date.now() - 2 * DAY_MS).toISOString();
          const send = (): Promise<unknown> =>
            delivery.deliverWatcherMessageToChat({ ...WATCHER, heldSince });
          const kept = await failureOf(send());
          expect(kept).toMatchObject({ outcome: 'held', heldSince });
          chat.route = route;
          chat.settings = settings;
          chat.transcript = [];
          await expect(send()).resolves.toBe('terminal_presenter');
          chat.transcript = ['watcher-delivery'];
          await expect(send()).resolves.toBe('already_delivered');
          expect(chat.sent).toEqual([]);
        });
      },
    );

    it('ends a message past the day limit after an hour of failed reads, and at once in a chat known not to be a terminal', async () => {
      await withDelivery(async (chat, delivery) => {
        const heldSince = new Date(Date.now() - 2 * DAY_MS).toISOString();
        const send = (deliveryId: string): Promise<unknown> =>
          failureOf(
            delivery.deliverWatcherMessageToChat({
              ...WATCHER,
              deliveryId,
              heldSince,
            }),
          );
        let tab: () => Promise<unknown> = () =>
          Promise.reject(new Error('offline'));
        double('../session-chat-scope-reads', {
          readSessionChatSettings: (): Promise<unknown> => tab(),
        });
        chat.settings = (): Promise<never> =>
          Promise.reject(new Error('no live session'));
        const start = Date.now();
        const clock = jest.spyOn(Date, 'now').mockReturnValue(start);
        try {
          expect(await send('unread')).toMatchObject({ outcome: 'held' });
          clock.mockReturnValue(start + 59 * 60_000);
          expect(await send('unread')).toMatchObject({ outcome: 'held' });
          clock.mockReturnValue(start + 61 * 60_000);
          const ended = await send('unread');
          expect((ended as Error).message).toContain('for a day');
          expect(ended).not.toHaveProperty('outcome');
          tab = (): Promise<unknown> => Promise.resolve({});
          const refused = await send('refused');
          expect((refused as Error).message).toContain('for a day');
          expect(refused).not.toHaveProperty('outcome');
        } finally {
          clock.mockRestore();
        }
        expect(chat.sent).toEqual([]);
      });
    });

    it('sends to a Codex chat that kept a terminal mode as to any other chat', async () => {
      await withDelivery(async (chat, delivery) => {
        chat.tab = { providerType: 'codex', interfaceMode: 'claude-code' };
        await expect(
          delivery.deliverWatcherMessageToChat(WATCHER),
        ).resolves.toBe('submitted');
        expect(chat.sent).toHaveLength(1);
      });
    });

    it('holds a message that would replace the session its background work runs in, until that work ends', async () => {
      let background = true;
      const asked = jest.fn(() =>
        Promise.resolve({
          kind: 'recycle',
          recreateReasons: [],
          changedOptions: ['model'],
        }),
      );
      const actual = jest.requireActual<object>('../../lib/turn-session-reuse');
      double('@canopy/core-runtime/node/agent/session', {
        ...jest.requireActual<object>(
          '@canopy/core-runtime/node/agent/session',
        ),
        chatHasNativeBackgroundWork: (): boolean => background,
      });
      double('../../lib/turn-session-reuse', {
        ...actual,
        decideTurnSessionReuse: asked,
        holdsForBackgroundWork: (
          _target: unknown,
          found: { kind: string },
        ): boolean => found.kind === 'recycle' && background,
      });
      double('../../lib/approval-mode-resolution', {
        resolvePersistedApprovalMode: (): Promise<string> =>
          Promise.resolve('ask'),
      });
      double('../chat-service', {
        ExistingTabDispatchTargetNotFoundError: class extends Error {},
        TARGET_CHAT_READONLY_MESSAGE: 'Target chat is readonly.',
        readExistingTabDispatch: (): Promise<unknown> =>
          Promise.resolve({ tab: {}, options: { model: 'saved-meanwhile' } }),
      });
      try {
        await jest.isolateModulesAsync(async () => {
          const { readHostSendChat } = await import('../main-hosted-host-chat');
          await expect(readHostSendChat(TARGET)).rejects.toMatchObject({
            payload: { details: { reason: 'host_send_unwired' } },
          });
          expect(asked).toHaveBeenCalledWith(
            expect.objectContaining({ ...TARGET, model: 'saved-meanwhile' }),
          );
          background = false;
          asked.mockClear();
          await expect(readHostSendChat(TARGET)).resolves.toMatchObject({
            options: { model: 'saved-meanwhile', approvalMode: 'ask' },
          });
          expect(asked).not.toHaveBeenCalled();
        });
      } finally {
        forgetDoubles();
      }
    });

    it('waits with a saved prompt until its settings are read again, and runs it once on them', async () => {
      const pluginSelections = {
        collectionIds: ['kept'],
        skillRefs: [],
        pluginRefs: [],
      };
      const stored = {
        status: 'read',
        stored: { pluginSelections, deferredToolsAllowed: false },
        answered: ['pluginSelections', 'deferredToolsAllowed'],
        unreadable: [],
      };
      const read = jest
        .fn()
        .mockResolvedValueOnce({ status: 'unread' })
        .mockResolvedValueOnce({
          ...stored,
          answered: ['deferredToolsAllowed'],
        })
        .mockResolvedValue(stored);
      await withDelivery(async (chat, delivery) => {
        double('../../canopy-runtime/daemon-chat-hosted-turn-settings', {
          readHostedTurnSettings: read,
        });
        double('../session-chat-scope-reads', {
          readSessionChatSettings: (): Promise<undefined> =>
            Promise.resolve(undefined),
        });
        const { readStoredFields } = jest.requireActual<typeof HostChat>(
          '../main-hosted-host-chat',
        );
        chat.settings = async (): Promise<unknown> => ({
          tab: chat.tab,
          options: (
            await readStoredFields(TARGET, [
              'pluginSelections',
              'deferredToolsAllowed',
            ])
          ).stored,
        });
        const send = (): Promise<unknown> =>
          delivery.deliverWatcherMessageToChat(WATCHER);
        await expect(send()).rejects.toMatchObject({ outcome: 'held' });
        await expect(send()).rejects.toMatchObject({ outcome: 'held' });
        expect(chat.sent).toEqual([]);
        await expect(send()).resolves.toBe('submitted');
        expect(read).toHaveBeenCalledTimes(3);
        expect(chat.sent).toEqual([
          expect.objectContaining({
            pluginSelections,
            deferredToolsAllowed: false,
          }),
        ]);
      });
    });

    it('says a saved prompt was not sent, and has an unsaved one kept, when its settings never come back', async () => {
      await withDelivery(async (chat, delivery) => {
        const { MainHostedPromptNotSentError } =
          await import('../../canopy-runtime/main-hosted-prompts');
        const { daemonHostSendUnwired } =
          await import('../../canopy-runtime/daemon-host-chat-send');
        const reason = 'Settings are unavailable';
        const send = (): Promise<unknown> =>
          delivery.deliverWatcherMessageToChat(WATCHER);
        chat.send = (): Promise<never> =>
          Promise.reject(new MainHostedPromptNotSentError(reason));
        await expect(send()).rejects.toMatchObject({
          name: 'MainHostedPromptNotSentError',
          outcome: 'not_sent',
        });
        chat.send = (): Promise<never> =>
          Promise.reject(daemonHostSendUnwired(reason));
        await expect(send()).rejects.toMatchObject({ outcome: 'held' });
        expect(chat.sent).toEqual([]);
      });
    });

    it('answers for the account that settled a share, and for no other', async () => {
      const signedIn = { id: 'account-1' as string | null };
      double('../../ipc/cloud-chats', {
        signedInAccountId: (): Promise<string | null> =>
          Promise.resolve(signedIn.id),
      });
      double('../../canopy-cloud/client', {
        resolveCanopyCloudCredentialContext: (): Promise<unknown> =>
          Promise.resolve({ baseUrl: 'https://example.com' }),
      });
      try {
        await jest.isolateModulesAsync(async () => {
          const { forSharedArtifactAccount } =
            await import('../../shared-artifacts/gate');
          const read = jest.fn(() => 'origin');
          const ask = (): Promise<string | null> =>
            forSharedArtifactAccount('account-1', read);
          await expect(ask()).resolves.toBe('origin');
          signedIn.id = 'account-2';
          await expect(ask()).resolves.toBeNull();
          signedIn.id = null;
          await expect(ask()).rejects.toBeInstanceOf(Error);
          expect(read).toHaveBeenCalledTimes(1);
        });
      } finally {
        forgetDoubles();
      }
    });

    it("asks again whose account it is and what is shared before each try of a share's outcome", async () => {
      const { createAgentShareRegistry, settleAgentShare } =
        await import('../../shared-artifacts/agent-shares');
      const shared = {
        id: 'artifact',
        public: { enabled: true },
        publicSharingAllowed: true,
        owner: { type: 'personal' },
      };
      const settle = async (
        artifacts: readonly unknown[],
        origins: ReadonlyArray<string | null>,
      ): Promise<string[]> => {
        const registry = createAgentShareRegistry();
        const id = registry.register({
          destination: TARGET,
          source: {} as never,
          title: 'Report',
        });
        const left = [...artifacts];
        const account = [...origins];
        const tried: string[] = [];
        await settleAgentShare(id, {
          registry,
          findBySource: () => Promise.resolve((left.shift() ?? null) as never),
          origin: () => Promise.resolve(account.shift() ?? null),
          deliver: ({ text }) => {
            tried.push(text);
            return tried.length === 1
              ? Promise.reject(
                  Object.assign(new Error('Busy.'), { outcome: 'held' }),
                )
              : Promise.resolve('submitted');
          },
          brand: { displayName: 'App', toolNamespace: 'app' },
          wait: () => Promise.resolve(),
        });
        await new Promise((resolve) => setTimeout(resolve, 0));
        return tried;
      };
      const origin = 'https://example.com';
      const [before, after] = await settle([shared, null], [origin, origin]);
      expect(after).toContain('Stopped sharing');
      expect(before).not.toBe(after);
      await expect(settle([shared, shared], [origin, null])).resolves.toEqual([
        before,
      ]);
    });
  });
  registerUnsentNoticeSuite(withDelivery);
}
