import { act, type JSX } from 'react';
import { createRoot } from 'react-dom/client';
import { isInsertChatTextDetail } from '@canopy/app-core';
import { CanopyClientProvider } from '@canopy/app-state/CanopyClientProvider';
import { COPILOT_VAULT_REFUSALS } from '@canopy/desktop-shared/lib/copilot-vault-refusals';
import type { AgentProviderAuthStatus } from '@canopy/desktop-shared/types';
import type {
  AuthDependencyFailure,
  CodexAccountModelAccessFailure,
} from '@canopy/protocol/auth-recovery';
import { BOTS_EXPERIMENT_ID } from '@canopy/protocol/experiments';
import { AI_CREDITS_PROXY_ERROR_MARKER } from '@canopy/protocol/llm-gateway';
import { BotRecordSchema } from '@canopy/protocol/canopy-core/core';
import {
  BOT_PRIMARY_SCOPE_ID,
  projectIdForBotId,
  STANDALONE_CHAT_PROJECT_ID,
} from '@canopy/protocol/chat-targets';
import { PanelWorktreeContext } from '@canopy/ui-app/panel-contexts';
import type * as IpcCanopyClientModule from '@/client/ipc-canopy-client';
import type * as BotStartModule from '@/components/app-advisor/botRendererStart';
import type * as ChatInputModule from '@/components/chat/ChatInput';
import type * as UnsavedModule from '@/components/chat/UnsavedQueuedEdits';
import type * as ViewTypesModule from '@/components/chat/types';
import type * as DraftInboxModule from '@/lib/chatDraftInbox';
import type * as SendsWaitingModule from '@/lib/chatSendsWaiting';
import type * as DraftStorageModule from '@/lib/chatDraftStorage';
import type * as PrimaryModule from '@/lib/bots/orchestrator-primary';
import type * as VoiceTargetModule from '@/lib/voice/insert-into-slate';
import type * as HydrationModule from '@/stores/chat/hydration';
import type * as LocalRefusalModule from '@/stores/chat/local-refusal';
import type * as TabUtilsModule from '@/stores/chat/tab-utils';
import type * as QueueModule from '@/stores/chat/slices/queue';
import type * as SendBindingModule from '@/stores/chat/web-core/send-binding';
import type * as SendOrderModule from '@/stores/chat/web-core/send-order';
import type * as SendRefusalModule from '@/stores/chat/web-core/send-refusal';
import type * as WebCoreBackendModule from '@/stores/chat/web-core/web-core-chat-backend';
import type * as RunningTurnSendModule from '@/stores/chat/running-turn-send';
import type { ChatTab, QueuedChatMessage } from '@/stores/chat/types';
import type * as AutomationsModule from '@/stores/automationsStore';
import type * as ChatStoreModule from '@/stores/chatStore';
import type * as FeatureFlagsModule from '@/stores/featureFlagsStore';
import type * as GitHubModule from '@/stores/githubStore';
import type * as StandaloneModule from '@/stores/standaloneChatStore';
import type * as WorkspaceContextModule from '@/stores/workspaceContextStore';

type ChatState = ReturnType<typeof ChatStoreModule.useChatStore.getState>;
type SendOptions = Parameters<ChatState['sendMessage']>[4];
type ComposerEditor = Parameters<
  typeof VoiceTargetModule.createSlateVoiceTarget
>[0];

interface Scope {
  readonly projectId: string;
  readonly worktreeId: string;
}

interface Box {
  show(chatId: string | undefined): Promise<void>;
  type(chatId: string, text: string): Promise<void>;
  send(): Promise<void>;
  recall(): Promise<void>;
  giveUp(): Promise<void>;
  deleteAll(): Promise<void>;
  text(): string;
  offersStop(): boolean;
  waitingNotice(): string | undefined;
  pressSendNow(presses?: number): void;
}

const EARLIER = 'Read the plan';
const FIRST = 'the first one';
const NEWER = 'Something newer';
const FILE = { filename: 'plan.pdf', absolutePath: '/tmp/plan.pdf' };
const QUEUED: QueuedChatMessage = {
  text: 'already queued',
  hostQueueEntryId: 'queued-row',
};
const CLOUD: Scope = {
  projectId: 'web-core:11111111-1111-4111-8111-111111111111',
  worktreeId: 'web-core:22222222-2222-4222-8222-222222222222',
};
const COMPUTER = `computer-${'d'.repeat(22)}`;
const PAIRED: Scope = {
  projectId: `${COMPUTER}:project-there`,
  worktreeId: `${COMPUTER}:worktree-there`,
};
const TASK: Scope = {
  projectId: STANDALONE_CHAT_PROJECT_ID,
  worktreeId: 'task-of-a-chats-project',
};
const OTHER_BOT_ID = 'bot_01hzzzzzzzzzzzzzzzzzzzzzz0';
const PROJECT_COPIES: ReadonlyMap<string, Scope> = new Map([
  ['original', { projectId: 'project-first', worktreeId: 'entry-first' }],
  ['copy', { projectId: 'project-copy', worktreeId: 'entry-copy' }],
  ['original entry', { projectId: 'project-first', worktreeId: 'entry-both' }],
  ['copied entry', { projectId: 'project-copy', worktreeId: 'entry-both' }],
  [
    'first Bot',
    {
      projectId: projectIdForBotId('bot_01hzzzzzzzzzzzzzzzzzzzzzzz'),
      worktreeId: 'entry-first-bot',
    },
  ],
  [
    'other Bot',
    {
      projectId: projectIdForBotId(OTHER_BOT_ID),
      worktreeId: 'entry-other-bot',
    },
  ],
]);
const BOT = BotRecordSchema.parse({
  botId: 'bot_01hzzzzzzzzzzzzzzzzzzzzzzz',
  kind: 'custom',
  name: 'Helper',
  description: null,
  glyph: { kind: 'default' },
  pins: [],
  showInSidebar: true,
  pinnedToTop: false,
  primaryChatId: 'bot-primary-chat',
  primaryRevision: 1,
  createdAt: '2026-11-01T00:00:00.000Z',
  updatedAt: '2026-11-01T00:00:00.000Z',
  revision: 1,
  deletedAt: null,
});
const LIMIT = 120_000;
const LATE_MS = 10_000;
const WAITING = 'Waiting for your earlier message to be sent';

const noStop = (): (() => void) => () => undefined;
const noAnswer = (): Promise<never> => new Promise(() => undefined);
const subscribes = (name: string | symbol): boolean =>
  /^(?:on|watch)[A-Z]/.test(String(name));
const unanswered = new Proxy(
  {},
  {
    get: (_group, name): unknown =>
      name === 'then' ? undefined : subscribes(name) ? noStop : noAnswer,
  },
);

function preload(): object {
  const answered: Record<string, unknown> = {
    remoteControl: new Proxy(
      { getContext: () => ({ mode: 'local' }) },
      {
        get: (own, name): unknown =>
          Reflect.get(own, name) ?? Reflect.get(unanswered, name),
      },
    ),
    loadPreferences: (): Promise<never> =>
      Promise.reject(new Error('No preferences here.')),
    savePreferences: (): Promise<void> => Promise.resolve(),
    experiments: {},
  };
  return new Proxy(answered, {
    get: (own, name): unknown =>
      Reflect.get(own, name) ??
      new Proxy(subscribes(name) ? noStop : noAnswer, {
        get: (_call, method): unknown => Reflect.get(unanswered, method),
      }),
  });
}

async function flush(turns = 30): Promise<void> {
  for (let turn = 0; turn < turns; turn += 1)
    await new Promise((resolve) => setTimeout(resolve, 0));
}

function shortenTheWait(): void {
  const later = globalThis.setTimeout;
  jest
    .spyOn(globalThis, 'setTimeout')
    .mockImplementation((work, delay, ...rest) =>
      later(work, delay === LATE_MS ? 0 : delay, ...rest),
    );
}

const settle = (work: () => void): Promise<void> =>
  act(async () => {
    work();
    await flush();
  });

export function registerMessageBoxSendsSuite(): void {
  describe('the message box neither loses nor repeats a message (CAN-9908)', () => {
    let chats: typeof ChatStoreModule;
    let composer: typeof ChatInputModule;
    let unsaved: typeof UnsavedModule;
    let views: typeof ViewTypesModule;
    let inbox: typeof DraftInboxModule;
    let storage: typeof DraftStorageModule;
    let voiceTarget: typeof VoiceTargetModule;
    let hydration: typeof HydrationModule;
    let refusal: typeof LocalRefusalModule;
    let tabUtils: typeof TabUtilsModule;
    let clients: typeof IpcCanopyClientModule;
    let queue: typeof QueueModule;
    let primaries: typeof PrimaryModule;
    let botStart: typeof BotStartModule;
    let toasts: typeof GitHubModule.useGitHubStore;
    let sendOrder: typeof SendOrderModule;
    let sendBinding: typeof SendBindingModule;
    let sendRefusal: typeof SendRefusalModule;
    let webCoreBackend: typeof WebCoreBackendModule;
    let sendsWaiting: typeof SendsWaitingModule;
    let runningTurnSend: typeof RunningTurnSendModule;
    let automations: typeof AutomationsModule.useAutomationsStore;
    let flags: typeof FeatureFlagsModule.useFeatureFlagsStore;
    let standalone: typeof StandaloneModule.useStandaloneChatStore;
    let account: typeof WorkspaceContextModule.useWorkspaceContextStore;
    let chatsBefore: ChatState;
    let accountBefore: ReturnType<typeof account.getState>;
    let count = 0;
    let epoch = 0;
    const undo: (() => void)[] = [];

    const provide = (owner: object, key: string, value: unknown): void => {
      const before = Object.getOwnPropertyDescriptor(owner, key);
      Object.defineProperty(owner, key, {
        configurable: true,
        writable: true,
        value,
      });
      undo.push(() => {
        if (before) Object.defineProperty(owner, key, before);
        else Reflect.deleteProperty(owner, key);
      });
    };
    const store = (): ChatState => chats.useChatStore.getState();
    const keyOf = (scope: Scope): string =>
      `${scope.projectId}/${scope.worktreeId}`;

    beforeAll(async () => {
      class NoObserver {
        observe(): void {}
        unobserve(): void {}
        disconnect(): void {}
      }
      provide(window, 'api', preload());
      for (const group of ['plugins', 'skillShareNudge', 'skillSuggestions'])
        provide(window, group, unanswered);
      provide(window, 'canopyClientTransport', {
        invoke: noAnswer,
        send: (): void => undefined,
        on: noStop,
      });
      provide(window, 'IntersectionObserver', NoObserver);
      provide(window, 'matchMedia', () => ({
        matches: false,
        addEventListener: (): void => undefined,
        removeEventListener: (): void => undefined,
      }));
      provide(HTMLCanvasElement.prototype, 'getContext', () => null);
      chats = await import('@/stores/chatStore');
      hydration = await import('@/stores/chat/hydration');
      refusal = await import('@/stores/chat/local-refusal');
      tabUtils = await import('@/stores/chat/tab-utils');
      account = (await import('@/stores/workspaceContextStore'))
        .useWorkspaceContextStore;
      flags = (await import('@/stores/featureFlagsStore')).useFeatureFlagsStore;
      standalone = (await import('@/stores/standaloneChatStore'))
        .useStandaloneChatStore;
      automations = (await import('@/stores/automationsStore'))
        .useAutomationsStore;
      sendOrder = await import('@/stores/chat/web-core/send-order');
      sendBinding = await import('@/stores/chat/web-core/send-binding');
      sendRefusal = await import('@/stores/chat/web-core/send-refusal');
      webCoreBackend =
        await import('@/stores/chat/web-core/web-core-chat-backend');
      sendsWaiting = await import('@/lib/chatSendsWaiting');
      runningTurnSend = await import('@/stores/chat/running-turn-send');
      inbox = await import('@/lib/chatDraftInbox');
      storage = await import('@/lib/chatDraftStorage');
      voiceTarget = await import('@/lib/voice/insert-into-slate');
      views = await import('@/components/chat/types');
      unsaved = await import('@/components/chat/UnsavedQueuedEdits');
      queue = await import('@/stores/chat/slices/queue');
      primaries = await import('@/lib/bots/orchestrator-primary');
      botStart = await import('@/components/app-advisor/botRendererStart');
      toasts = (await import('@/stores/githubStore')).useGitHubStore;
      composer = await import('@/components/chat/ChatInput');
      clients = await import('@/client/ipc-canopy-client');
    }, LIMIT);

    afterAll(() => {
      for (const back of undo.splice(0).reverse()) back();
    });

    beforeEach(() => {
      chatsBefore = store();
      accountBefore = account.getState();
      epoch += 10;
      account.setState({
        accountEpoch: epoch,
        identityGeneration: 0,
        messageOwner: 'signed-out',
      });
    });

    afterEach(() => {
      jest.restoreAllMocks();
      refusal.usePendingReturns.setState({ entries: [] });
      storage.flushPendingChatDraftWrites();
      sendOrder.resetCloudSendOrder();
      chats.useChatStore.setState(chatsBefore, true);
      account.setState(accountBefore, true);
      window.localStorage.clear();
    });

    const changeAccount = (): void =>
      account.setState((state) => ({
        identityGeneration: (state.identityGeneration ?? 0) + 1,
        accountEpoch: state.accountEpoch + 1,
        messageOwner: 'account:next',
        messageOwnerEnrichedFrom: undefined,
      }));

    function openChats(
      projectId: string,
      worktreeId: string,
      fields: Partial<ChatTab> = {},
    ): { scope: Scope; ids: [string, string] } {
      count += 1;
      const ids: [string, string] = [`box-${count}-a`, `box-${count}-b`];
      const scope = { projectId, worktreeId };
      const key = keyOf(scope);
      const tabs = ids.map((id, index): ChatTab => ({
        ...tabUtils.createEmptyTab(),
        id,
        title: id,
        ...(index === 0 ? fields : {}),
      }));
      chats.useChatStore.setState((state) => ({
        worktreeChats: {
          ...state.worktreeChats,
          [key]: { tabs, activeTabId: ids[0] },
        },
        chatStateSync: {
          ...state.chatStateSync,
          [key]: { phase: 'live', revision: 1 },
        },
      }));
      hydration.hydratedKeys.add(key);
      return { scope, ids };
    }

    async function withBox(
      scope: Scope,
      run: (box: Box) => Promise<void>,
      client = clients.ipcCanopyClient,
    ): Promise<void> {
      const capture = jest.spyOn(voiceTarget, 'createSlateVoiceTarget');
      const host = document.body.appendChild(document.createElement('div'));
      const root = createRoot(host);
      const View = ({ id }: { id: string }): JSX.Element => {
        const tab = chats.useChatStore((state) =>
          state.worktreeChats[keyOf(scope)]?.tabs.find(
            (each) => each.id === id,
          ),
        );
        return (
          <composer.ChatInput
            tab={tab ? views.toActiveComposerView(tab) : null}
            targetOverride={{ ...scope, chatId: id }}
            nativeSessionComposer
            userMessageHistory={[EARLIER]}
          />
        );
      };
      const waiting = (): Element | null =>
        host.querySelector('[data-testid="chat-input-earlier-send-waiting"]');
      const inEditor = (
        work: (editor: ComposerEditor) => void,
      ): Promise<void> =>
        settle(() => {
          const editor = capture.mock.calls.at(-1)?.[0];
          if (!editor) throw new Error('No Slate editor');
          work(editor);
        });
      const press = (key: 'ArrowUp' | 'ArrowDown'): Promise<void> =>
        settle(() => {
          const editable = host.querySelector('[data-chat-textarea]');
          if (!editable) throw new Error('No message box');
          Object.defineProperty(editable, 'isContentEditable', {
            configurable: true,
            value: editable.getAttribute('contenteditable') === 'true',
          });
          try {
            const ignored = editable.dispatchEvent(
              new KeyboardEvent('keydown', {
                key,
                bubbles: true,
                cancelable: true,
              }),
            );
            if (ignored) throw new Error(`The message box did not take ${key}`);
          } finally {
            Reflect.deleteProperty(editable, 'isContentEditable');
          }
        });
      try {
        await run({
          show: (chatId) =>
            settle(() =>
              root.render(
                chatId === undefined ? null : (
                  <CanopyClientProvider client={client}>
                    <View id={chatId} />
                  </CanopyClientProvider>
                ),
              ),
            ),
          type: (chatId, text) =>
            settle(() => {
              document.dispatchEvent(
                new CustomEvent('canopy:insert-chat-text', {
                  detail: { text, targetTabId: chatId },
                }),
              );
            }),
          send: () =>
            settle(() => {
              const button = host.querySelector<HTMLButtonElement>(
                'button[aria-label="Send message"]',
              );
              if (!button) throw new Error('No Send button');
              button.click();
            }),
          recall: async () => {
            await inEditor((editor) => editor.select(editor.start([])));
            await press('ArrowUp');
          },
          giveUp: () => press('ArrowDown'),
          deleteAll: () =>
            inEditor((editor) => {
              editor.select(editor.range([]));
              editor.deleteFragment();
            }),
          text: () => {
            const typed = host
              .querySelector('[data-chat-textarea]')
              ?.cloneNode(true);
            if (!(typed instanceof Element)) return '';
            for (const filler of Array.from(
              typed.querySelectorAll(
                '[data-slate-placeholder], [data-slate-zero-width]',
              ),
            ))
              filler.remove();
            return (typed.textContent ?? '').replace(/\uFEFF/g, '');
          },
          offersStop: () =>
            host.querySelector('[data-testid="chat-stop-generation"]') !== null,
          waitingNotice: () => waiting()?.textContent ?? undefined,
          pressSendNow: (presses = 1) => {
            const button = Array.from(
              waiting()?.querySelectorAll('button') ?? [],
            ).find((each) => each.textContent?.includes('Send now'));
            if (!button) throw new Error('No Send now button');
            for (let press = 0; press < presses; press += 1) button.click();
          },
        });
      } finally {
        await settle(() => root.unmount());
        host.remove();
        capture.mockRestore();
      }
    }

    it('sends one effort level after refreshing an empty tab with a retained model setting', async () => {
      const model = 'claude-sonnet-4-6';
      const {
        scope,
        ids: [chatId],
      } = openChats('project-box', 'worktree-local', {
        model,
        defaultStampModel: model,
        providerType: 'claude',
        thinkingLevel: 'high',
        modelConfig: {
          thinkingLevel: 'high',
          speed: 'standard',
          fastMode: false,
        },
      });
      const byProvider = {
        claude: { model, thinkingLevel: 'medium' },
        codex: { model: 'gpt-6.1-sol', thinkingLevel: 'high' },
        ollama: null,
      } satisfies NonNullable<
        ChatState['modelDefaults']
      >['chatModelByProvider'];
      const defaults = {
        chatProvider: 'claude',
        worktreeProvider: 'claude',
        chatModelByProvider: byProvider,
        worktreeModelByProvider: byProvider,
      } satisfies ChatState['modelDefaults'];
      chats.useChatStore.setState({
        ensureModelDefaultsLoaded: () => Promise.resolve(defaults),
      });
      await store().syncActiveEmptyTabToDefaults({ ...scope, chatId });
      expect(store().worktreeChats[keyOf(scope)].tabs[0]).toMatchObject({
        thinkingLevel: 'high',
        modelConfig: { thinkingLevel: 'high' },
      });
    });

    it.each([
      ['Bot', 'before'],
      ['Bot', 'after'],
      ['ordinary chat', 'before'],
    ])(
      'can send again after Codex login when the %s opens %s the 401 (CAN-9909)',
      async (kind, when) => {
        const { fromPersistedTab } =
          await import('@/stores/chat/persisted-tabs');
        const { invalidateCodexAuthStatusCache } =
          await import('@/hooks/useCodexAuthStatus');
        const { invalidateClaudeAuthStatusCache } =
          await import('@/hooks/useClaudeAuthStatus');
        const { invalidateAiCreditsAvailabilityCache } =
          await import('@/hooks/useAiCreditsAvailability');
        const { invalidateAiCreditsUsageCache } =
          await import('@/hooks/useAiCreditsUsage');
        const bot = kind === 'Bot';
        const scope = bot
          ? {
              projectId: projectIdForBotId(BOT.botId),
              worktreeId: BOT_PRIMARY_SCOPE_ID,
            }
          : { projectId: 'project-box', worktreeId: 'worktree-local' };
        const route = {
          model: 'gpt-6.1-sol',
          providerType: 'codex',
          executionHarness: 'codex',
        } satisfies Partial<ChatTab>;
        const byProvider = {
          claude: { model: 'claude-sonnet-4-6', thinkingLevel: 'high' },
          codex: { model: route.model, thinkingLevel: 'high' },
          ollama: null,
        } satisfies NonNullable<
          ChatState['modelDefaults']
        >['chatModelByProvider'];
        const defaults = {
          chatProvider: 'claude',
          worktreeProvider: 'claude',
          chatModelByProvider: byProvider,
          worktreeModelByProvider: byProvider,
          appAdvisorModel: route.model,
        } satisfies ChatState['modelDefaults'];
        const {
          ids: [chatId],
        } = openChats(scope.projectId, scope.worktreeId);
        const first = fromPersistedTab({
          ...route,
          id: chatId,
          title: kind,
          approvalMode: 'ask',
          ...(bot && { role: 'primary' }),
          createdAt: BOT.createdAt,
          messages: [
            {
              id: 'm-first',
              role: 'user',
              timestamp: 1,
              blocks: [{ type: 'text', text: FIRST }],
            },
          ],
        });
        let signedIn = false;
        const sent = jest.fn(() =>
          Promise.resolve({ disposition: 'dispatched' }),
        );
        const api = preload();
        const original = window.api;
        const auth = (
          authenticated: boolean,
        ): Promise<AgentProviderAuthStatus> =>
          Promise.resolve({
            authenticated,
            detail: null,
            error: null,
            accountLabel: null,
          });
        Object.assign(api, {
          accountProxy: false,
          loadPreferences: () =>
            Promise.resolve({ aiCreditsRoutingMode: 'off' }),
          loadCanopyCloudAiCredits: () => Promise.resolve(null),
          getCodexAuthStatus: () => auth(signedIn),
          getClaudeAuthStatus: () => auth(false),
          loadNativeAiCreditsAvailability: () =>
            Promise.resolve({
              personalEligible: false,
              orgSpendable: false,
            }),
          chat: new Proxy(
            { sendMessage: sent },
            {
              get: (target, name): unknown =>
                Reflect.get(target, name) ?? Reflect.get(unanswered, name),
            },
          ),
        });
        const reset = (): void => {
          invalidateClaudeAuthStatusCache();
          invalidateCodexAuthStatusCache();
          invalidateAiCreditsAvailabilityCache();
          invalidateAiCreditsUsageCache();
        };
        Reflect.set(window, 'api', api);
        try {
          reset();
          const key = keyOf(scope);
          const showTab = (tab: ChatTab): void =>
            chats.useChatStore.setState((state) => ({
              worktreeChats: {
                ...state.worktreeChats,
                [key]: { tabs: [tab], activeTabId: chatId },
              },
            }));
          showTab(first);
          chats.useChatStore.setState({
            selectedWorktree: scope,
            modelDefaults: defaults,
            ensureModelDefaultsLoaded: () => Promise.resolve(defaults),
          });
          await withBox(scope, async (box) => {
            if (when === 'before') await box.show(chatId);
            await settle(() =>
              showTab({
                ...store().worktreeChats[key].tabs[0],
                status: 'error',
                error: '401 Unauthorized',
              }),
            );
            if (when === 'after') await box.show(chatId);
            const tab = store().worktreeChats[key].tabs[0];
            expect(views.toActiveComposerView(tab)).toMatchObject({
              model: route.model,
              lockedHarness: 'codex',
              lockedProvider: 'codex',
            });
            expect(document.body.textContent).toContain('Choose provider');
            expect(sent).not.toHaveBeenCalled();
            signedIn = true;
            await settle(invalidateCodexAuthStatusCache);
            expect(document.body.textContent).not.toContain('Choose provider');
            await box.type(chatId, NEWER);
            await box.send();
            expect(sent).toHaveBeenCalledTimes(1);
            expect(sent).toHaveBeenCalledWith(
              expect.objectContaining({
                ...scope,
                ...route,
                chatId,
                text: NEWER,
                billing: {
                  from: 'composer',
                  displayed: 'subscription',
                  choice: { kind: 'default' },
                },
              }),
            );
          });
        } finally {
          Reflect.set(window, 'api', original);
          reset();
        }
      },
      LIMIT,
    );

    interface OpenChat {
      readonly box: Box;
      readonly chat: string;
      readonly otherChat: string;
      readonly scope: Scope;
      readonly sends: string[];
      readonly files: (readonly string[] | undefined)[];
      readonly options: SendOptions[];
      readonly posted: string[];
      readonly answerFirst: (onAnswer?: () => void) => Promise<void>;
      readonly hold: (text: string) => () => Promise<void>;
      readonly showRuntime: (
        status: 'starting' | 'streaming' | 'cancelled',
        messageId: string | undefined,
      ) => void;
      readonly attach: () => Promise<void>;
      readonly attached: () => unknown;
      readonly saved: () => string;
    }

    type FirstEnd = 'accepted' | 'stopped' | 'fails';

    async function withChat(
      kind: 'cloud' | 'local',
      run: (open: OpenChat) => Promise<void>,
      first: FirstEnd = 'accepted',
    ): Promise<void> {
      const { scope, ids } =
        kind === 'cloud'
          ? openChats(
              'web-core:11111111-1111-4111-8111-111111111111',
              'web-core:22222222-2222-4222-8222-222222222222',
            )
          : openChats('project-box', 'worktree-local');
      const target = { ...scope, chatId: ids[0] };
      const answer = Promise.withResolvers<void>();
      const held = new Map<string, PromiseWithResolvers<void>>();
      const sends: string[] = [];
      const files: (readonly string[] | undefined)[] = [];
      const sentOptions: SendOptions[] = [];
      const posted: string[] = [];
      const sendMessage: ChatState['sendMessage'] = async (
        text,
        _references,
        _target,
        _mode,
        options,
      ) => {
        const index = sends.push(text);
        files.push(options?.attachmentPaths);
        sentOptions.push(options);
        const press = sendOrder.pressCloudSend(target);
        try {
          if (index === 1) await answer.promise;
          await held.get(text)?.promise;
          if (kind === 'cloud') await sendOrder.whenCloudSendMayPost(press);
          posted.push(text);
        } finally {
          sendOrder.settleCloudSend(press);
        }
        if (index === 1 && first === 'fails') throw new Error('Lost reply');
        if (index === 1 && first === 'stopped')
          options?.onPreDispatchRejected?.();
        else options?.onDispatchAccepted?.();
      };
      chats.useChatStore.setState({ sendMessage });
      try {
        await withBox(scope, async (box) => {
          await box.show(ids[0]);
          await run({
            box,
            chat: ids[0],
            otherChat: ids[1],
            scope,
            sends,
            files,
            options: sentOptions,
            posted,
            answerFirst: (onAnswer) =>
              settle(() => {
                answer.resolve();
                onAnswer?.();
              }),
            hold: (text) => {
              const waits = Promise.withResolvers<void>();
              held.set(text, waits);
              return (): Promise<void> => settle(() => waits.resolve());
            },
            showRuntime: (status, messageId) => {
              if (messageId === undefined) throw new Error('No message id');
              chats.useChatStore.setState((state) => {
                const open = state.worktreeChats[keyOf(scope)];
                if (!open) throw new Error('No open chats');
                return {
                  runtimeByChatId: {
                    ...state.runtimeByChatId,
                    [ids[0]]: {
                      status,
                      activeTurn: { userMessageId: messageId, startedAt: 1 },
                      queuedMessageIds: [],
                    },
                  },
                  worktreeChats: {
                    ...state.worktreeChats,
                    [keyOf(scope)]: {
                      ...open,
                      tabs: open.tabs.map((tab) =>
                        tab.id === ids[0]
                          ? {
                              ...tab,
                              status:
                                status === 'cancelled' ? 'idle' : 'streaming',
                            }
                          : tab,
                      ),
                    },
                  },
                };
              });
            },
            attach: () =>
              settle(() => store().addPendingAttachments([FILE], target)),
            attached: () =>
              store().worktreeChats[keyOf(scope)]?.tabs[0]
                ?.pendingAttachments ?? [],
            saved: () => {
              storage.flushPendingChatDraftWrites();
              return (
                window.localStorage.getItem(`canopy:chat-draft:v1:${ids[0]}`) ??
                ''
              );
            },
          });
        });
      } finally {
        answer.resolve();
        for (const waits of held.values()) waits.resolve();
        await flush();
      }
    }

    const withCloudChat = (
      run: (open: OpenChat) => Promise<void>,
      first?: FirstEnd,
    ): Promise<void> => withChat('cloud', run, first);

    it(
      'does not bring a sent follow-up back with Down',
      () =>
        withCloudChat(async ({ box, chat, sends, answerFirst, saved }) => {
          await box.type(chat, FIRST);
          await box.send();
          await box.type(chat, NEWER);
          await box.send();
          expect(sends).toEqual([FIRST]);
          await box.recall();
          expect(box.text()).toBe(EARLIER);
          await answerFirst();
          expect(sends).toEqual([FIRST, NEWER]);
          await box.giveUp();
          expect(box.text()).toBe('');
          expect(saved()).toBe('');
        }),
      LIMIT,
    );

    it(
      'keeps a message the window stops beside what was typed since',
      () =>
        withCloudChat(async ({ box, chat, sends, answerFirst }) => {
          await box.type(chat, NEWER);
          await box.send();
          expect(sends).toEqual([NEWER]);
          await box.type(chat, 'typed since');
          expect(box.text()).toBe('typed since');
          await answerFirst();
          expect(box.text()).toContain('typed since');
          expect(box.text().split(NEWER)).toHaveLength(2);
        }, 'stopped'),
      LIMIT,
    );

    it(
      'brings the saved draft back when the recalled message in front of it is deleted',
      async () => {
        const { scope, ids } = openChats('project-box', 'worktree-recall');
        await withBox(scope, async (box) => {
          await box.show(ids[0]);
          await box.type(ids[0], NEWER);
          await box.recall();
          expect(box.text()).toBe(EARLIER);
          await box.deleteAll();
          expect(box.text()).toBe(NEWER);
        });
      },
      LIMIT,
    );

    it(
      'gives back the file of an unsaved edit that holds only spaces (L2-TEXT-11)',
      async () => {
        const { scope, ids } = openChats('project-box', 'worktree-spaces');
        const edit = {
          worktreeKey: keyOf(scope),
          chatId: ids[0],
          id: 'unsaved-spaces',
          localAccountEpoch: account.getState().accountEpoch,
          text: '   ',
          attachments: [FILE],
        };
        await withBox(scope, async (box) => {
          await box.show(ids[0]);
          const panel = document.createElement('div');
          const root = createRoot(panel);
          try {
            await settle(() => {
              store().keepUnsavedQueuedEdit(edit);
              root.render(
                <unsaved.UnsavedQueuedEdits
                  worktreeTarget={scope}
                  chatId={ids[0]}
                />,
              );
            });
            const restore = panel.querySelector<HTMLButtonElement>(
              '[data-testid="queued-message-unsaved-edit-restore"]',
            );
            if (!restore) throw new Error('No Restore button');
            await settle(() => restore.click());
            expect(
              store().worktreeChats[keyOf(scope)]?.tabs[0]?.pendingAttachments,
            ).toEqual([FILE]);
            expect(store().unsavedQueuedEdits).not.toContain(edit);
            expect(panel.textContent).not.toContain("Couldn't restore");
            expect(box.text()).toBe('');
          } finally {
            await settle(() => root.unmount());
          }
        });
      },
      LIMIT,
    );

    describe('an unsaved queued edit in a chat that is not on this computer (L2-TEXT-18)', () => {
      const editing: Partial<ChatTab> = {
        queuedMessages: [QUEUED],
        editingQueuedMessageIndex: 0,
      };
      const leaveQueue = (scope: Scope): Promise<void> =>
        settle(() =>
          chats.useChatStore.setState((state) => {
            const open = state.worktreeChats[keyOf(scope)];
            if (!open) throw new Error('No open chats');
            return {
              worktreeChats: {
                ...state.worktreeChats,
                [keyOf(scope)]: {
                  ...open,
                  tabs: open.tabs.map((tab) => ({
                    ...tab,
                    queuedMessages: [],
                    editingQueuedMessageIndex: undefined,
                  })),
                },
              },
            };
          }),
        );

      async function withCard(
        scope: Scope,
        chatId: string,
        run: (restore: () => HTMLButtonElement | null) => Promise<void>,
      ): Promise<void> {
        const panel = document.createElement('div');
        const root = createRoot(panel);
        try {
          await settle(() =>
            root.render(
              <unsaved.UnsavedQueuedEdits
                worktreeTarget={scope}
                chatId={chatId}
              />,
            ),
          );
          await run(() =>
            panel.querySelector<HTMLButtonElement>(
              '[data-testid="queued-message-unsaved-edit-restore"]',
            ),
          );
        } finally {
          await settle(() => root.unmount());
        }
      }

      it.each([
        ['while its row still waits', 'changed here'],
        ['after its row was sent', 'changed here'],
        ['with only a file added', QUEUED.text],
      ])(
        'keeps its file and gives it back with Restore in a cloud chat, left %s',
        async (when, text) => {
          const { scope, ids } = openChats(
            CLOUD.projectId,
            CLOUD.worktreeId,
            editing,
          );
          const openedIn = queue.findQueuedEditScope(store(), QUEUED);
          if (!openedIn) throw new Error('No open editor');
          const leave = (): void =>
            store().keepQueuedEditIfRowLeft(openedIn, QUEUED, text, [], [FILE]);
          if (when === 'while its row still waits') leave();
          await leaveQueue(scope);
          if (when !== 'while its row still waits') leave();
          await withBox(scope, async (box) => {
            await box.show(ids[0]);
            await withCard(scope, ids[0], async (restore) => {
              const button = restore();
              if (!button) throw new Error('No Restore button');
              await settle(() => button.click());
              expect(
                store().worktreeChats[keyOf(scope)]?.tabs[0]
                  ?.pendingAttachments,
              ).toEqual([FILE]);
              expect(box.text()).toBe(text);
              expect(restore()).toBeNull();
            });
          });
        },
        LIMIT,
      );

      it(
        'keeps a file another computer refuses with its edit, and gives back only files that are here',
        async () => {
          const { scope, ids } = openChats(
            PAIRED.projectId,
            PAIRED.worktreeId,
            editing,
          );
          const target = { ...scope, chatId: ids[0] };
          const there = { filename: '', absolutePath: '' };
          await settle(() =>
            store().saveEditedQueuedMessage(
              0,
              'changed here',
              undefined,
              [there.absolutePath, FILE.absolutePath],
              undefined,
              'typed',
              undefined,
              target,
              QUEUED,
            ),
          );
          await leaveQueue(scope);
          const taken: unknown[] = [];
          const take = (event: Event): void => {
            if (!(event instanceof CustomEvent)) return;
            const detail: unknown = event.detail;
            if (!isInsertChatTextDetail(detail) || !detail.markHandled)
              throw new Error('Expected a restorable chat insertion');
            taken.push(detail.text);
            detail.markHandled();
          };
          document.addEventListener('canopy:insert-chat-text', take);
          try {
            await withCard(scope, ids[0], async (restore) => {
              const button = restore();
              if (!button) throw new Error('No Restore button');
              await settle(() => button.click());
              expect(taken).toEqual(['changed here']);
              expect(
                store().worktreeChats[keyOf(scope)]?.tabs[0]
                  ?.pendingAttachments,
              ).toEqual([FILE]);
              expect(restore()).toBeNull();
            });
          } finally {
            document.removeEventListener('canopy:insert-chat-text', take);
          }
        },
        LIMIT,
      );

      it(
        'is not shown to the next account',
        async () => {
          const { scope, ids } = openChats(
            CLOUD.projectId,
            CLOUD.worktreeId,
            editing,
          );
          const openedIn = queue.findQueuedEditScope(store(), QUEUED);
          if (!openedIn) throw new Error('No open editor');
          await leaveQueue(scope);
          store().keepQueuedEditIfRowLeft(openedIn, QUEUED, 'mine', [], [FILE]);
          await withCard(scope, ids[0], async (restore) => {
            expect(restore()).not.toBeNull();
            await settle(() => changeAccount());
            expect(restore()).toBeNull();
          });
          const before = store().unsavedQueuedEdits;
          store().keepQueuedEditIfRowLeft(openedIn, QUEUED, 'late', [], [FILE]);
          expect(store().unsavedQueuedEdits).toBe(before);
        },
        LIMIT,
      );
    });

    describe('a quick prompt whose Primary chat does not load (L2-TEXT-7)', () => {
      const scope: Scope = {
        projectId: projectIdForBotId(BOT.botId),
        worktreeId: BOT_PRIMARY_SCOPE_ID,
      };
      const showPrimary = (primary: string): Promise<void> =>
        settle(() =>
          chats.useChatStore.setState((state) => ({
            worktreeChats: {
              ...state.worktreeChats,
              [keyOf(scope)]: {
                tabs: [
                  {
                    ...tabUtils.createEmptyTab(),
                    id: primary,
                    role: 'primary',
                  },
                ],
                activeTabId: primary,
              },
            },
          })),
        );
      async function withPrompt(
        listed: boolean,
        selectWorkEntry: () => Promise<boolean>,
        run: (open: {
          readonly prompt: Promise<string>;
          readonly primary: string;
          readonly told: jest.Mock<void, [string, ...unknown[]]>;
          readonly sendMessage: jest.Mock;
          readonly inPrimary: () => string;
        }) => Promise<void>,
      ): Promise<void> {
        count += 1;
        const primary = `bot-primary-${count}`;
        const page = standalone.getState();
        const toastsBefore = toasts.getState();
        const told = jest.fn<void, [string, ...unknown[]]>();
        const sendMessage = jest.fn();
        primaries.installOrchestratorPrimaryReads({
          listBots: () =>
            Promise.resolve(
              listed
                ? {
                    status: 'ready',
                    bots: [{ ...BOT, primaryChatId: primary }],
                    writable: true,
                  }
                : { status: 'unavailable' },
            ),
          readChatTabIds: () => Promise.resolve([]),
        });
        chats.useChatStore.setState({ sendMessage });
        toasts.setState({ addToast: told });
        standalone.setState({
          activeChatProjectId: scope.projectId,
          selectWorkEntry,
        });
        try {
          await run({
            primary,
            told,
            sendMessage,
            inPrimary: () => JSON.stringify(store().getTabDraft(primary) ?? []),
            prompt: standalone.getState().createWorkEntryChatWithMessage({
              entryId: scope.worktreeId,
              chatId: 'quick-prompt',
              message: NEWER,
              sendOptions: {
                localAccountEpoch: account.getState().accountEpoch,
                userMessageId: `quick-prompt-${count}`,
              },
            }),
          });
        } finally {
          primaries.installOrchestratorPrimaryReads(null);
          standalone.setState(page, true);
          toasts.setState(toastsBefore, true);
        }
      }

      it.each([
        [
          'its tabs fail',
          (): Promise<boolean> => Promise.reject(new Error('No tabs')),
        ],
        ['no tabs come', (): Promise<boolean> => Promise.resolve(true)],
      ])(
        'waits in Primary as a draft, and the person is told, when %s',
        (_why, select) =>
          withPrompt(true, select, async (open) => {
            await expect(open.prompt).resolves.toBe(open.primary);
            expect(open.inPrimary()).toContain(NEWER);
            expect(open.told).toHaveBeenCalledTimes(1);
            expect(open.told.mock.calls[0]?.[0]).toContain(
              "waiting in the Primary chat's message box",
            );
            expect(open.sendMessage).not.toHaveBeenCalled();
          }),
        LIMIT,
      );

      it.each(['the same account', 'the next account'])(
        'waits for Primary to load when its chat is not known, for %s',
        (who) =>
          withPrompt(
            false,
            () => Promise.resolve(false),
            async ({ prompt, primary, told, sendMessage, inPrimary }) => {
              await prompt;
              expect(told.mock.calls[0]?.[0]).toContain('when that chat loads');
              expect(inPrimary()).not.toContain(NEWER);
              const same = who === 'the same account';
              if (!same) await settle(() => changeAccount());
              await showPrimary(primary);
              expect(inPrimary().includes(NEWER)).toBe(same);
              expect(sendMessage).not.toHaveBeenCalled();
            },
          ),
        LIMIT,
      );

      it(
        'is still handled when the Bot window fails to open its chats',
        async () => {
          const page = standalone.getState();
          const handled = jest.fn(() => Promise.resolve());
          const listeners: ((command: object) => void)[] = [];
          Object.defineProperty(window.api, 'appAdvisor', {
            configurable: true,
            value: {
              onWindowCommand: (
                listener: (command: object) => void,
              ): (() => void) => {
                listeners.push(listener);
                return () => undefined;
              },
              markWindowRendererReady: noAnswer,
            },
          });
          standalone.setState({
            initializeScoped: () => Promise.reject(new Error('No chats')),
          });
          const stop = botStart.startBotRendererCommands(handled, undefined);
          try {
            const command = {
              type: 'send_quick_prompt',
              text: NEWER,
              entryId: scope.worktreeId,
              removeEntryOnFailure: false,
              replaceActiveEmpty: false,
            };
            for (const receive of listeners) {
              receive({ type: 'focus_composer' });
              receive(command);
            }
            await flush();
            expect(handled.mock.calls).toEqual([[command]]);
          } finally {
            stop();
            Reflect.deleteProperty(window.api, 'appAdvisor');
            standalone.setState(page, true);
          }
        },
        LIMIT,
      );
    });

    it(
      "shows the default for Bots on the model button of a Bot's chat saved with no model",
      async () => {
        const { scope, ids } = openChats(
          projectIdForBotId(BOT.botId),
          BOT_PRIMARY_SCOPE_ID,
          { role: 'primary', model: undefined },
        );
        const elsewhere = {
          claude: { model: 'claude-haiku-5.5', thinkingLevel: 'high' },
          codex: { model: 'gpt-6-luna', thinkingLevel: 'high' },
          ollama: null,
        } as const;
        chats.useChatStore.setState({
          modelDefaults: {
            chatProvider: 'codex',
            chatModelByProvider: elsewhere,
            worktreeProvider: 'codex',
            worktreeModelByProvider: elsewhere,
            appAdvisorModel: 'claude-haiku-5.5',
          },
        });
        await withBox(scope, async (box) => {
          await box.show(ids[0]);
          expect(
            document
              .querySelector('[data-testid="model-button"]')
              ?.getAttribute('data-model'),
          ).toBe('claude-haiku-5.5');
        });
      },
      LIMIT,
    );

    it("starts a Bot's chat that moves to another agent on the level saved for that agent", async () => {
      const { resolveTabDefaults, botStartStandIn } =
        await import('@/stores/chat/defaults');
      const { useLabsExperimentsStore } =
        await import('@/stores/labsExperimentsStore');
      const lanes = await import('@/stores/billingLaneRuntime');
      const labs = useLabsExperimentsStore.getState();
      const logins = lanes.getRendererBillingLaneAvailability();
      const byProvider = {
        claude: { model: 'claude-sonnet-4-6', thinkingLevel: 'low' },
        codex: { model: 'gpt-6.1-sol', thinkingLevel: 'high' },
        ollama: null,
      } satisfies NonNullable<
        ChatState['modelDefaults']
      >['chatModelByProvider'];
      const defaults = {
        chatProvider: 'claude',
        worktreeProvider: 'claude',
        chatModelByProvider: byProvider,
        worktreeModelByProvider: byProvider,
        appAdvisorModel: 'claude-sonnet-4-6',
        defaultBotProvider: 'claude',
        defaultBotModelByProvider: {
          ...byProvider,
          codex: { model: 'gpt-6.1-sol', thinkingLevel: 'medium' },
        },
      } satisfies ChatState['modelDefaults'];
      const projectId = projectIdForBotId(BOT.botId);
      try {
        useLabsExperimentsStore.setState({
          snapshot: {
            ready: true,
            experiments: [{ id: BOTS_EXPERIMENT_ID, enabled: true }],
          } as never,
        });
        lanes.setRendererBillingLaneAvailability({
          claudeNativeAuth: false,
          codexNativeAuth: true,
          creditsEligible: false,
        });
        expect(resolveTabDefaults(projectId, defaults)).toMatchObject({
          model: 'gpt-6.1-sol',
          thinkingLevel: 'medium',
          modelConfig: { thinkingLevel: 'medium' },
        });
        expect(botStartStandIn(projectId, defaults)).toMatchObject({
          startThinkingLevel: 'medium',
        });
      } finally {
        lanes.setRendererBillingLaneAvailability(logins);
        useLabsExperimentsStore.setState(labs, true);
      }
    });

    it.each(['stays signed in', 'was a guest and signs in'])(
      'keeps a quick prompt as a draft when Primary does not load and the person %s',
      async (who) => {
        const { scope, ids } = openChats('app-advisor', BOT_PRIMARY_SCOPE_ID, {
          role: 'primary',
        });
        const guest = who !== 'stays signed in';
        if (guest) account.setState({ messageOwner: 'guest:one' });
        const stopWatching = inbox.installStoppedSends();
        const page = standalone.getState();
        const sendMessage = jest.fn();
        chats.useChatStore.setState({ sendMessage });
        standalone.setState({
          activeChatProjectId: scope.projectId,
          selectWorkEntry: () => {
            if (guest)
              account.setState((state) => ({
                identityGeneration: (state.identityGeneration ?? 0) + 1,
                accountEpoch: state.accountEpoch + 1,
                messageOwner: 'account:one',
                messageOwnerEnrichedFrom: undefined,
              }));
            return Promise.resolve(false);
          },
        });
        try {
          const prompt = standalone.getState().createWorkEntryChatWithMessage({
            entryId: scope.worktreeId,
            chatId: 'quick-prompt',
            message: NEWER,
            sendOptions: {
              localAccountEpoch: account.getState().accountEpoch,
              userMessageId: 'quick-prompt-message',
            },
          });
          await expect(prompt).resolves.toBe(ids[0]);
          expect(JSON.stringify(store().getTabDraft(ids[0]))).toContain(NEWER);
          expect(sendMessage).not.toHaveBeenCalled();
        } finally {
          stopWatching();
          standalone.setState(page, true);
        }
      },
      LIMIT,
    );

    it(
      'sends a waiting follow-up once when its chat was left and opened again (L2-TEXT-16)',
      () =>
        withCloudChat(async ({ box, chat, sends, answerFirst, saved }) => {
          await box.type(chat, FIRST);
          await box.send();
          await box.type(chat, NEWER);
          await box.send();
          expect(sends).toEqual([FIRST]);
          await box.show(undefined);
          await box.show(chat);
          expect(box.text()).toBe(NEWER);
          await box.send();
          await answerFirst();
          expect(sends).toEqual([FIRST, NEWER]);
          expect(box.text()).toBe('');
          expect(saved()).toBe('');
        }),
      LIMIT,
    );

    it(
      'keeps the order of two messages when the chat was left in between (L2-TEXT-17)',
      () =>
        withCloudChat(async ({ box, chat, sends, answerFirst, saved }) => {
          await box.type(chat, FIRST);
          await box.send();
          await box.show(undefined);
          await box.show(chat);
          expect(box.text()).toBe('');
          await box.type(chat, NEWER);
          await box.send();
          expect(sends).toEqual([FIRST]);
          await answerFirst();
          expect(sends).toEqual([FIRST, NEWER]);
          expect(box.text()).toBe('');
          expect(saved()).toBe('');
        }),
      LIMIT,
    );

    it(
      'sends words added to a waiting follow-up in the opened chat as a message after it (L2-TEXT-17)',
      () =>
        withCloudChat(async ({ box, chat, sends, answerFirst }) => {
          await box.type(chat, FIRST);
          await box.send();
          await box.type(chat, NEWER);
          await box.send();
          await box.show(undefined);
          await box.show(chat);
          await box.type(chat, 'and more');
          await box.send();
          expect(sends).toEqual([FIRST]);
          await answerFirst();
          expect(sends).toHaveLength(3);
          expect(sends[1]).toBe(NEWER);
          expect(sends[2]).toContain('and more');
          expect(box.text()).toBe('');
        }),
      LIMIT,
    );

    describe('a message waits long for an earlier one', () => {
      const writeTwo = async ({ box, chat }: OpenChat): Promise<void> => {
        await box.type(chat, FIRST);
        await box.send();
        await box.type(chat, NEWER);
        await box.send();
      };

      it(
        'says so, also in the chat opened again, and Send now sends it once',
        () => {
          shortenTheWait();
          return withCloudChat(async (open) => {
            const { box, chat, sends, posted, answerFirst } = open;
            await writeTwo(open);
            expect(sends).toEqual([FIRST]);
            expect(box.waitingNotice()).toContain(WAITING);
            await box.show(undefined);
            await box.show(chat);
            expect(box.waitingNotice()).toContain(WAITING);
            await settle(() => box.pressSendNow(2));
            expect(sends).toEqual([FIRST, NEWER]);
            expect(posted).toEqual([NEWER]);
            expect(box.waitingNotice()).toBeUndefined();
            expect(box.text()).toBe('');
            await answerFirst();
            expect(sends).toEqual([FIRST, NEWER]);
            expect(posted).toEqual([NEWER, FIRST]);
          });
        },
        LIMIT,
      );

      it(
        'sends it once when the earlier one ends as Send now is pressed',
        () => {
          shortenTheWait();
          return withCloudChat(async (open) => {
            await writeTwo(open);
            await open.answerFirst(() => open.box.pressSendNow());
            expect(open.sends).toEqual([FIRST, NEWER]);
            expect(open.box.waitingNotice()).toBeUndefined();
          });
        },
        LIMIT,
      );

      it(
        'lets the notice go when the earlier one is sent',
        () => {
          shortenTheWait();
          return withCloudChat(async (open) => {
            await writeTwo(open);
            expect(open.box.waitingNotice()).toContain(WAITING);
            await open.answerFirst();
            expect(open.box.waitingNotice()).toBeUndefined();
            expect(open.sends).toEqual([FIRST, NEWER]);
          });
        },
        LIMIT,
      );

      it(
        'says nothing before ten seconds have passed',
        () =>
          withCloudChat(async (open) => {
            await writeTwo(open);
            expect(open.sends).toEqual([FIRST]);
            expect(open.box.waitingNotice()).toBeUndefined();
          }),
        LIMIT,
      );

      it(
        'brings the earlier one back when it fails after Send now',
        () => {
          shortenTheWait();
          return withCloudChat(async (open) => {
            await writeTwo(open);
            await settle(() => open.box.pressSendNow());
            await open.answerFirst();
            expect(open.sends).toEqual([FIRST, NEWER]);
            expect(open.box.text()).toBe(FIRST);
          }, 'stopped');
        },
        LIMIT,
      );

      it.each(['cloud', 'local'] as const)(
        'lets the notice go when the account changes (%s chat)',
        (kind) => {
          shortenTheWait();
          return withChat(kind, async (open) => {
            await writeTwo(open);
            expect(open.box.waitingNotice()).toContain(WAITING);
            await settle(() => changeAccount());
            expect(open.box.waitingNotice()).toBeUndefined();
          });
        },
        LIMIT,
      );
    });

    describe('a message waits for an earlier one that core-daemon already runs', () => {
      const LAST = 'the last one';
      const idOf = ({ options }: OpenChat, index = 0): string | undefined =>
        options[index]?.userMessageId;

      it(
        'sends it once while the earlier one still starts, and gives Stop back',
        () =>
          withChat('local', async (open) => {
            const { box, chat, sends, showRuntime, answerFirst } = open;
            await box.type(chat, FIRST);
            await box.send();
            await settle(() => showRuntime('starting', idOf(open)));
            expect(box.offersStop()).toBe(true);
            await box.type(chat, NEWER);
            expect(box.offersStop()).toBe(false);
            await box.send();
            expect(sends).toEqual([FIRST, NEWER]);
            expect(box.text()).toBe('');
            expect(box.offersStop()).toBe(true);
            await answerFirst();
            expect(sends).toEqual([FIRST, NEWER]);
            expect(box.text()).toBe('');
          }),
        LIMIT,
      );

      it(
        'sends all that wait once the earlier one starts, in order and each with its own file',
        () =>
          withChat('local', async (open) => {
            const { box, chat, sends, files, showRuntime, answerFirst } = open;
            await box.type(chat, FIRST);
            await box.send();
            await open.attach();
            await box.type(chat, NEWER);
            await box.send();
            await box.deleteAll();
            await box.type(chat, LAST);
            await box.send();
            expect(sends).toEqual([FIRST]);
            await settle(() => showRuntime('starting', idOf(open)));
            await settle(() => undefined);
            expect(sends).toEqual([FIRST, NEWER, LAST]);
            expect(files).toEqual([undefined, [FILE.absolutePath], undefined]);
            expect(box.text()).toBe('');
            await answerFirst();
            expect(sends).toEqual([FIRST, NEWER, LAST]);
          }),
        LIMIT,
      );

      it(
        'sends it when the earlier one already answers and "starting" was never seen',
        () =>
          withChat('local', async (open) => {
            const { box, chat, sends, showRuntime } = open;
            await box.type(chat, FIRST);
            await box.send();
            await settle(() => showRuntime('streaming', idOf(open)));
            await box.type(chat, NEWER);
            await box.send();
            expect(sends).toEqual([FIRST, NEWER]);
          }),
        LIMIT,
      );

      it.each(['starting', 'streaming'] as const)(
        'keeps it waiting while another message is the one that is %s',
        (status) =>
          withChat('local', async (open) => {
            const { box, chat, sends, showRuntime, answerFirst } = open;
            await box.type(chat, FIRST);
            await box.send();
            await settle(() => showRuntime(status, 'another-message'));
            await box.type(chat, NEWER);
            await box.send();
            expect(sends).toEqual([FIRST]);
            await answerFirst();
            expect(sends).toEqual([FIRST, NEWER]);
          }),
        LIMIT,
      );

      it(
        'keeps it waiting for a send of another chat that this box still makes',
        () =>
          withChat('local', async (open) => {
            const { box, chat, otherChat, sends, showRuntime } = open;
            const elsewhere = 'in the other chat';
            await box.type(chat, FIRST);
            await box.send();
            const first = idOf(open);
            await box.show(undefined);
            await box.show(otherChat);
            const answerElsewhere = open.hold(elsewhere);
            await box.type(otherChat, elsewhere);
            await box.send();
            expect(sends).toEqual([FIRST, elsewhere]);
            await box.show(chat);
            await settle(() => showRuntime('starting', first));
            await box.type(chat, NEWER);
            await box.send();
            expect(sends).toEqual([FIRST, elsewhere]);
            await answerElsewhere();
            expect(sends).toEqual([FIRST, elsewhere, NEWER]);
          }),
        LIMIT,
      );

      it(
        'keeps a cloud message waiting until the earlier one is sent',
        () =>
          withCloudChat(async (open) => {
            const { box, chat, sends, posted, showRuntime } = open;
            await box.type(chat, FIRST);
            await box.send();
            await settle(() => showRuntime('starting', idOf(open)));
            await box.type(chat, NEWER);
            await box.send();
            expect(sends).toEqual([FIRST]);
            await open.answerFirst();
            expect(posted).toEqual([FIRST, NEWER]);
          }),
        LIMIT,
      );

      it(
        'sends it once, after the earlier one, when Enter steers the running turn',
        () => {
          const steer = jest
            .spyOn(runningTurnSend, 'composerSteerIntent')
            .mockImplementation((state, { chatId }) => {
              const turn = state.runtimeByChatId[chatId]?.activeTurn;
              return turn
                ? {
                    sendWhileRunning: 'steer',
                    steerTurnId: turn.userMessageId,
                  }
                : undefined;
            });
          return withChat('local', async (open) => {
            const { box, chat, sends, options, showRuntime } = open;
            await box.type(chat, FIRST);
            await box.send();
            await settle(() => showRuntime('starting', idOf(open)));
            await box.type(chat, NEWER);
            await box.send();
            expect(steer).toHaveBeenCalled();
            expect(sends).toEqual([FIRST, NEWER]);
            expect(options[1]?.steerIntent).toEqual({
              sendWhileRunning: 'steer',
              steerTurnId: idOf(open),
            });
            await open.answerFirst();
            expect(sends).toEqual([FIRST, NEWER]);
          });
        },
        LIMIT,
      );

      it.each(['accepted', 'stopped', 'fails'] as const)(
        'sends it once when the earlier one starts and its send ends at the same moment: %s',
        (end) =>
          withChat(
            'local',
            async (open) => {
              const { box, chat, sends, showRuntime, answerFirst } = open;
              await box.type(chat, FIRST);
              await box.send();
              await box.type(chat, NEWER);
              await box.send();
              expect(sends).toEqual([FIRST]);
              await answerFirst(() => showRuntime('starting', idOf(open)));
              expect(sends).toEqual([FIRST, NEWER]);
              await settle(() => showRuntime('cancelled', idOf(open)));
              expect(sends).toEqual([FIRST, NEWER]);
            },
            end,
          ),
        LIMIT,
      );

      it(
        'sends it once when the earlier one is stopped before it starts',
        () =>
          withChat(
            'local',
            async (open) => {
              const { box, chat, sends, showRuntime, answerFirst } = open;
              await box.type(chat, FIRST);
              await box.send();
              await box.type(chat, NEWER);
              await box.send();
              await settle(() => showRuntime('cancelled', idOf(open)));
              expect(sends).toEqual([FIRST]);
              await answerFirst();
              expect(sends).toEqual([FIRST, NEWER]);
            },
            'stopped',
          ),
        LIMIT,
      );
    });

    describe('the guard and the wait end', () => {
      it.each(['stopped', 'fails'] as const)(
        'when the earlier send is %s, so the next goes out, and the same words again',
        (end) =>
          withCloudChat(async ({ box, chat, sends, answerFirst }) => {
            await box.type(chat, FIRST);
            await box.send();
            await box.type(chat, NEWER);
            await box.send();
            await answerFirst();
            expect(sends).toEqual([FIRST, NEWER]);
            await box.deleteAll();
            await box.type(chat, NEWER);
            await box.send();
            expect(sends).toEqual([FIRST, NEWER, NEWER]);
          }, end),
        LIMIT,
      );

      it(
        'for the same words typed again while they wait: that is another message',
        () =>
          withCloudChat(async ({ box, chat, sends, answerFirst }) => {
            await box.type(chat, FIRST);
            await box.send();
            await box.type(chat, NEWER);
            await box.send();
            await box.deleteAll();
            await box.type(chat, NEWER);
            await box.send();
            expect(sends).toEqual([FIRST]);
            await answerFirst();
            expect(sends).toEqual([FIRST, NEWER, NEWER]);
          }),
        LIMIT,
      );

      it(
        'when the chat was closed meanwhile',
        () =>
          withCloudChat(async ({ box, chat, scope, sends, answerFirst }) => {
            const key = keyOf(scope);
            await box.type(chat, FIRST);
            await box.send();
            const open = store().worktreeChats[key];
            if (!open) throw new Error('No open chats');
            await box.show(undefined);
            await settle(() =>
              chats.useChatStore.setState((state) => ({
                worktreeChats: {
                  ...state.worktreeChats,
                  [key]: { ...open, tabs: open.tabs.slice(1) },
                },
              })),
            );
            await answerFirst();
            await settle(() =>
              chats.useChatStore.setState((state) => ({
                worktreeChats: { ...state.worktreeChats, [key]: open },
              })),
            );
            await box.show(chat);
            await box.type(chat, NEWER);
            await box.send();
            expect(sends).toEqual([FIRST, NEWER]);
          }),
        LIMIT,
      );

      it(
        'when the account changes: what waited is not sent, and the next account does not wait',
        () =>
          withChat('local', async ({ box, chat, sends, answerFirst }) => {
            await box.type(chat, FIRST);
            await box.send();
            await box.type(chat, NEWER);
            await box.send();
            expect(sends).toEqual([FIRST]);
            await settle(() => changeAccount());
            await box.deleteAll();
            await box.type(chat, 'from the next account');
            await box.send();
            expect(sends).toEqual([FIRST, 'from the next account']);
            await answerFirst();
            expect(sends).toEqual([FIRST, 'from the next account']);
          }),
        LIMIT,
      );
    });

    it(
      'sends a recalled message once when the chat is opened again while it waits',
      () =>
        withCloudChat(async ({ box, chat, sends, answerFirst }) => {
          await box.type(chat, FIRST);
          await box.send();
          await box.recall();
          expect(box.text()).toBe(EARLIER);
          await box.send();
          await box.send();
          await box.show(undefined);
          await box.show(chat);
          expect(sends).toEqual([FIRST]);
          await answerFirst();
          expect(sends).toEqual([FIRST, EARLIER]);
          expect(box.text()).toBe('');
        }),
      LIMIT,
    );

    it(
      'sends files without text once when the chat is opened again while they wait',
      () =>
        withCloudChat(
          async ({
            box,
            chat,
            sends,
            files,
            answerFirst,
            attach,
            attached,
          }) => {
            await box.type(chat, FIRST);
            await box.send();
            await attach();
            await box.send();
            await box.show(undefined);
            await box.show(chat);
            expect(attached()).toEqual([]);
            expect(sends).toEqual([FIRST]);
            await answerFirst();
            expect(sends).toEqual([FIRST, '']);
            expect(files[1]).toEqual([FILE.absolutePath]);
            expect(attached()).toEqual([]);
          },
        ),
      LIMIT,
    );

    it.each(['with its text', 'alone'])(
      'gives a file the cloud refused back as an attachment, %s, beside what was typed since',
      (how) => {
        const text = how === 'alone' ? '' : NEWER;
        return withCloudChat(
          async ({
            box,
            chat,
            sends,
            files,
            answerFirst,
            attach,
            attached,
          }) => {
            await attach();
            if (text) await box.type(chat, text);
            await box.send();
            expect(sends).toEqual([text]);
            expect(files).toEqual([[FILE.absolutePath]]);
            expect(attached()).toEqual([]);
            await box.type(chat, 'typed since');
            await answerFirst();
            expect(
              JSON.stringify(store().getTabDraft(chat) ?? []),
            ).not.toContain('file-reference');
            expect(attached()).toEqual([FILE]);
            expect(box.text()).toContain('typed since');
            if (text) expect(box.text().split(text)).toHaveLength(2);
            await box.send();
            expect(sends).toHaveLength(2);
            expect(sends[1]).toContain('typed since');
            expect(files[1]).toEqual([FILE.absolutePath]);
          },
          'stopped',
        );
      },
      LIMIT,
    );

    it(
      'keeps text and a file added while a schedule is created (L2-TEXT-5)',
      () =>
        withChat('local', async ({ box, chat, scope, attach, attached }) => {
          const late = { filename: 'late.txt', absolutePath: '/tmp/late.txt' };
          const created = Promise.withResolvers<{ ok: true }>();
          const createActivity = jest.fn(() => created.promise);
          const before = automations.getState();
          automations.setState({ createActivity });
          try {
            await settle(() =>
              chats.useChatStore.setState((state) => {
                const open = state.worktreeChats[keyOf(scope)];
                if (!open) throw new Error('No open chats');
                return {
                  worktreeChats: {
                    ...state.worktreeChats,
                    [keyOf(scope)]: {
                      ...open,
                      tabs: open.tabs.map((tab) =>
                        tab.id === chat
                          ? {
                              ...tab,
                              scheduledSendDraft: {
                                runAt: new Date(
                                  Date.now() + 3_600_000,
                                ).toISOString(),
                              },
                            }
                          : tab,
                      ),
                    },
                  },
                };
              }),
            );
            await attach();
            await box.type(chat, NEWER);
            await box.send();
            expect(createActivity).toHaveBeenCalledTimes(1);
            await box.deleteAll();
            await box.type(chat, 'typed meanwhile');
            await settle(() =>
              store().addPendingAttachments([late], { ...scope, chatId: chat }),
            );
            await settle(() => created.resolve({ ok: true }));
            expect(box.text()).toBe('typed meanwhile');
            expect(attached()).toEqual([late]);
          } finally {
            created.resolve({ ok: true });
            await flush();
            automations.setState(before, true);
          }
        }),
      LIMIT,
    );

    describe('a cloud message that waits belongs to the account that pressed Send', () => {
      it.each(['the earlier one is sent', 'Send now is pressed'])(
        'is not sent for the next account, nor shown to it, when %s',
        (end) => {
          shortenTheWait();
          return withCloudChat(async (open) => {
            const { box, chat, sends, posted } = open;
            await box.type(chat, FIRST);
            await box.send();
            await open.attach();
            await box.type(chat, NEWER);
            await box.send();
            expect(box.waitingNotice()).toContain(WAITING);
            const [late] = sendsWaiting.useLateSends.getState().sends;
            if (!late) throw new Error('Nothing waits');
            const { addToast } = toasts.getState();
            const told = jest.fn<void, [string, ...unknown[]]>();
            toasts.setState({ addToast: told });
            await settle(() => changeAccount());
            toasts.setState({ addToast });
            expect(told.mock.calls.map(([text]) => text)).not.toContain(
              "Files didn't come back with your message. Attach them again before you send.",
            );
            if (end === 'Send now is pressed')
              await settle(() => late.sendNow());
            await open.answerFirst();
            expect(sends).toEqual([FIRST]);
            expect(posted).toEqual([FIRST]);
            expect(box.text()).toBe('');
            expect(box.waitingNotice()).toBeUndefined();
            expect(open.attached()).toEqual([]);
            expect(open.saved()).not.toContain(NEWER);
            expect(
              JSON.stringify(store().getTabDraft(chat) ?? []),
            ).not.toContain(NEWER);
            expect(refusal.usePendingReturns.getState().entries).toEqual([]);
            await box.show(undefined);
            await box.show(chat);
            expect(box.text()).toBe('');
          });
        },
        LIMIT,
      );

      it.each(['known', 'not known'])(
        'goes to the store with the account read at the press, when that is %s',
        (at) => {
          const read = jest.spyOn(sendBinding, 'pressedWebCorePrincipal');
          return withCloudChat(async (open) => {
            const { box, chat, options, answerFirst } = open;
            const pressedAs = account.getState().accountEpoch;
            await box.type(chat, FIRST);
            await box.send();
            read.mockReturnValue(at === 'known' ? 'person-one' : undefined);
            await box.type(chat, NEWER);
            await box.send();
            read.mockReturnValue('person-two');
            await answerFirst();
            expect(options).toHaveLength(2);
            expect(options[1]?.webCoreAccountEpoch).toBe(pressedAs);
            expect(options[1]?.webCorePrincipalId).toBe(
              at === 'known' ? 'person-one' : undefined,
            );
          });
        },
        LIMIT,
      );

      it(
        'is refused by the store when the account changed since the press',
        async () => {
          const { scope, ids } = openChats(
            'web-core:11111111-1111-4111-8111-111111111111',
            'web-core:22222222-2222-4222-8222-222222222222',
          );
          const pressedAs = account.getState().accountEpoch;
          const onOwnerChanged = jest.fn();
          changeAccount();
          await store().sendMessage(
            NEWER,
            undefined,
            { ...scope, chatId: ids[0] },
            undefined,
            { webCoreAccountEpoch: pressedAs, onOwnerChanged },
          );
          expect(onOwnerChanged).toHaveBeenCalledTimes(1);
          expect(JSON.stringify(store().worktreeChats)).not.toContain(NEWER);
        },
        LIMIT,
      );

      it(
        "is not posted when the account changes while it waits in the cloud chat's own order",
        async () => {
          const target = {
            projectId: 'web-core:11111111-1111-4111-8111-111111111111',
            worktreeId: 'web-core:22222222-2222-4222-8222-222222222222',
            chatId: 'web-core:33333333-3333-4333-8333-333333333333',
          };
          const asked: string[] = [];
          const core = webCoreBackend.createWebCoreChatBackendCore({
            invoker: () => ({
              request: (method): Promise<never> => {
                asked.push(method);
                return method === 'core.chat.message.send'
                  ? Promise.reject(new Error('It was posted'))
                  : new Promise(() => undefined);
              },
              openStream: (): Promise<never> => new Promise(() => undefined),
            }),
          });
          const earlier = sendOrder.pressCloudSend(target);
          const message = 'waits-in-order';
          sendOrder.attachCloudSendPress(
            message,
            sendOrder.pressCloudSend(target),
          );
          sendBinding.bindWebCoreSendAccount(
            message,
            account.getState().accountEpoch,
          );
          const refused = core
            .sendMessage({ ...target, userMessageId: message, text: NEWER })
            .then(
              () => undefined,
              (error: unknown) => error,
            );
          await flush();
          expect(asked).not.toContain('core.chat.message.send');
          changeAccount();
          sendOrder.settleCloudSend(earlier);
          expect(sendRefusal.isAccountChangedRefusal(await refused)).toBe(true);
          expect(asked).not.toContain('core.chat.message.send');
        },
        LIMIT,
      );
    });

    it(
      'can send the same draft again after setting up its send failed',
      () =>
        withCloudChat(async ({ box, chat, sends }) => {
          const { reservePendingRevertAttachment } = store();
          const seen: unknown[] = [];
          const onError = (event: ErrorEvent): void => {
            seen.push(event.error);
            event.preventDefault();
          };
          jest.spyOn(console, 'error').mockImplementation(() => undefined);
          window.addEventListener('error', onError);
          try {
            await box.type(chat, NEWER);
            const failure = new Error('No room');
            chats.useChatStore.setState({
              reservePendingRevertAttachment: () => {
                throw failure;
              },
            });
            await box.send();
            expect(seen).toEqual([failure]);
            expect(sends).toEqual([]);
            chats.useChatStore.setState({ reservePendingRevertAttachment });
            expect(box.text()).toBe(NEWER);
            await box.send();
            expect(sends).toEqual([NEWER]);
          } finally {
            window.removeEventListener('error', onError);
            chats.useChatStore.setState({ reservePendingRevertAttachment });
          }
        }),
      LIMIT,
    );

    it(
      'lets only the message Send now was pressed for pass, and what is written after it',
      () => {
        shortenTheWait();
        return withCloudChat(async (open) => {
          const { box, chat, scope, posted } = open;
          await box.type(chat, FIRST);
          await box.send();
          const queued = sendOrder.pressCloudSend({ ...scope, chatId: chat });
          const queuedPosted = sendOrder
            .whenCloudSendMayPost(queued)
            .then(() => {
              posted.push('already in line');
              sendOrder.settleCloudSend(queued);
            });
          await box.type(chat, NEWER);
          await box.send();
          await settle(() => box.pressSendNow());
          expect(posted).toEqual([NEWER]);
          await box.type(chat, 'the last one');
          await box.send();
          expect(posted).toEqual([NEWER, 'the last one']);
          await open.answerFirst();
          await queuedPosted;
          expect(posted).toEqual([
            NEWER,
            'the last one',
            FIRST,
            'already in line',
          ]);
        });
      },
      LIMIT,
    );

    it.each([
      ['Delete', 'deleteContentForward'],
      ['Backspace', 'deleteContentBackward'],
    ])(
      '%s clears the text that was just selected, even while the window is busy (CAN-9905)',
      async (_key, inputType) => {
        const undone = undo.length;
        provide(InputEvent.prototype, 'getTargetRanges', () => []);
        const host = document.body.appendChild(document.createElement('div'));
        try {
          await jest.isolateModulesAsync(async () => {
            const { act: settled, createElement } = await import('react');
            const { createRoot: mount } = await import('react-dom/client');
            const editors = await import('@canopy/ui-rich/editor');
            const editor = editors.createChatEditor();
            const root = mount(host);
            await settled(async () => {
              root.render(
                createElement(editors.SlateEditor, {
                  editor,
                  value: editors.buildEditorValueFromMessage(NEWER, []),
                  placeholder: 'Type here',
                  onChange: () => undefined,
                }),
              );
              await flush();
            });
            const editable = host.querySelector('[data-chat-textarea]');
            if (!editable) throw new Error('No message box');
            Object.defineProperty(editable, 'isContentEditable', {
              value: true,
            });
            await settled(async () => {
              editor.select(editor.end([]));
              await flush();
            });
            await settled(async () => {
              window.getSelection()?.selectAllChildren(editable);
              editable.dispatchEvent(
                new InputEvent('beforeinput', {
                  inputType,
                  bubbles: true,
                  cancelable: true,
                }),
              );
              await flush();
            });
            expect(editors.serializeEditorValue(editor.children).text).toBe('');
            await settled(async () => {
              root.unmount();
              await flush();
            });
          });
        } finally {
          host.remove();
          for (const back of undo.splice(undone).reverse()) back();
        }
      },
      LIMIT,
    );

    describe('a Copilot refusal', () => {
      const TAKE_OVER = 'take-over-background-service';
      const RESTART = 'restart-background-service';
      type Repair = typeof TAKE_OVER | typeof RESTART;
      const LABEL = {
        [TAKE_OVER]: 'Take over background service',
        [RESTART]: 'Restart background service',
      };
      const NOT_OURS = 'Copilot login expired. Reconnect Copilot in Settings.';
      const buttons = (label: string): HTMLButtonElement[] =>
        Array.from(document.querySelectorAll('button')).filter(
          (each) => each.textContent === label,
        );
      const confirmRepair = async (repair: Repair): Promise<void> => {
        const confirm = document.querySelector<HTMLButtonElement>(
          '[data-testid="copilot-service-repair-dialog"] [data-testid="confirm-dialog-confirm"]',
        );
        if (!confirm) throw new Error('No confirmation');
        expect(confirm.textContent).toContain(LABEL[repair]);
        await settle(() => confirm.click());
      };
      const repairClient = (
        repairs: object | undefined,
      ): typeof clients.ipcCanopyClient =>
        new Proxy(clients.ipcCanopyClient, {
          get: (own, name): unknown =>
            name === 'harnessSetup'
              ? {
                  copilot: {
                    status: () =>
                      Promise.resolve({ enabled: true, installed: true }),
                    repairs,
                  },
                }
              : Reflect.get(own, name),
        });

      async function placeIn(
        place: string,
        reason: string,
        repair: Repair | undefined,
      ): Promise<JSX.Element> {
        if (place === 'the transcript') {
          const { ChatBlockRenderer } =
            await import('@/components/chat/ChatBlockRenderer');
          const { ChatMarkdownFileTargetContext } =
            await import('@/components/chat/chat-markdown-file-target');
          const { scope, ids } = openChats(
            'project-box',
            `worktree-refusal-${count}`,
            {
              messages: [
                {
                  id: 'refused',
                  role: 'system',
                  blocks: [{ type: 'text', text: reason }],
                  timestamp: 1,
                },
              ],
            },
          );
          return (
            <ChatMarkdownFileTargetContext.Provider value={scope}>
              <ChatBlockRenderer
                block={{ type: 'text', text: reason }}
                isSystemMessage
                originChatTabId={ids[0]}
                originMessageId="refused"
              />
            </ChatMarkdownFileTargetContext.Provider>
          );
        }
        const { useObservabilityStore } =
          await import('@/stores/observabilityStore');
        const provider = {
          provider: 'copilot' as const,
          authState: 'error' as const,
          hasRemainingLimits: false,
          errorInfo: {
            kind: 'service' as const,
            message: reason,
            ...(repair ? { copilotRepair: repair } : {}),
          },
        };
        const usage = { updatedAt: '', providers: [provider] };
        const refreshed = (): Promise<void> => Promise.resolve();
        const details = (): Promise<typeof usage> => Promise.resolve(usage);
        useObservabilityStore.setState({
          initialized: true,
          usage,
          refreshProviderUsageDetails: details,
        });
        if (place === 'the usage page') {
          const { ProviderUsageCards } =
            await import('@/components/pages/usage/ProviderUsageCards');
          return (
            <ProviderUsageCards
              nowMs={0}
              usage={usage}
              refreshingProviders={new Set()}
              refreshProviderUsage={refreshed}
              refreshProviderUsageDetails={details}
            />
          );
        }
        const { CopilotAccountUsage } =
          await import('@/components/chat/CopilotAccountUsage');
        const { useCopilotUsageRepair } =
          await import('@/hooks/useCopilotUsageRepair');
        const ChatUsage = (): JSX.Element => {
          const shown = useCopilotUsageRepair(true);
          return (
            <>
              <CopilotAccountUsage repair={shown} />
              {shown.dialog}
            </>
          );
        };
        return <ChatUsage />;
      }

      async function withPlace(
        place: string,
        reason: string,
        repair: Repair | undefined,
        repairs: object | undefined,
        run: (host: HTMLElement) => Promise<void>,
      ): Promise<void> {
        const host = document.body.appendChild(document.createElement('div'));
        const root = createRoot(host);
        try {
          const shown = await placeIn(place, reason, repair);
          await settle(() =>
            root.render(
              <CanopyClientProvider client={repairClient(repairs)}>
                {shown}
              </CanopyClientProvider>,
            ),
          );
          await run(host);
        } finally {
          await settle(() => root.unmount());
          host.remove();
        }
      }

      const PLACES = ['the transcript', 'the usage page', "the chat's usage"];

      it.each(
        PLACES.flatMap((place) =>
          [TAKE_OVER, RESTART].map((repair): [string, Repair] => [
            place,
            repair === TAKE_OVER ? TAKE_OVER : RESTART,
          ]),
        ),
      )(
        'shows in %s with the button for %s, which repairs only once confirmed',
        async (place, repair) => {
          const run = jest.fn(() => Promise.resolve('done'));
          await withPlace(
            place,
            COPILOT_VAULT_REFUSALS[repair],
            repair,
            { check: () => Promise.resolve({ kind: 'confirm' }), run },
            async (host) => {
              expect(host.textContent).toContain(
                COPILOT_VAULT_REFUSALS[repair],
              );
              const [button] = buttons(LABEL[repair]);
              if (!button) throw new Error('No repair button');
              await settle(() => button.click());
              expect(run).not.toHaveBeenCalled();
              await confirmRepair(repair);
              expect(run.mock.calls).toEqual([[repair]]);
            },
          );
        },
        LIMIT,
      );

      it.each(PLACES)(
        'shows only its reason in %s where the repair cannot run, and no button for another failure',
        async (place) => {
          const none = (host: HTMLElement): void => {
            for (const label of Object.values(LABEL))
              expect(host.textContent).not.toContain(label);
          };
          await withPlace(
            place,
            COPILOT_VAULT_REFUSALS[TAKE_OVER],
            TAKE_OVER,
            undefined,
            (host) => {
              expect(host.textContent).toContain(
                COPILOT_VAULT_REFUSALS[TAKE_OVER],
              );
              none(host);
              return Promise.resolve();
            },
          );
          await withPlace(
            place,
            NOT_OURS,
            undefined,
            {
              check: () => Promise.resolve({ kind: 'confirm' }),
              run: noAnswer,
            },
            (host) => {
              none(host);
              return Promise.resolve();
            },
          );
        },
        LIMIT,
      );

      it(
        'keeps the unsent message in the box through the repair, and sends nothing by itself',
        async () => {
          const { scope, ids } = openChats(
            'project-box',
            `worktree-refused-${count}`,
          );
          const sendMessage = jest.fn(() => Promise.resolve());
          chats.useChatStore.setState({ sendMessage });
          await withBox(
            scope,
            async (box) => {
              await box.show(ids[0]);
              await box.type(ids[0], FIRST);
              await settle(() =>
                store().showSendRefusal(
                  { ...scope, chatId: ids[0] },
                  COPILOT_VAULT_REFUSALS[TAKE_OVER],
                ),
              );
              await settle(() => buttons(LABEL[TAKE_OVER])[0]?.click());
              await confirmRepair(TAKE_OVER);
              expect(box.text()).toBe(FIRST);
              expect(sendMessage).not.toHaveBeenCalled();
              expect(
                document.querySelector(
                  '[data-testid="chat-input-send-refused"]',
                ),
              ).toBeNull();
            },
            repairClient({
              check: () => Promise.resolve({ kind: 'confirm' }),
              run: () => Promise.resolve('done'),
            }),
          );
        },
        LIMIT,
      );
    });

    describe('a Mod fills the box', () => {
      async function withMod(
        run: (
          box: Box,
          chat: string,
          fill: () => Promise<unknown>,
        ) => Promise<void>,
      ): Promise<void> {
        const { scope, ids } = openChats(
          'project-box',
          `worktree-mod-${count}`,
        );
        const listeners = new Set<(event: unknown) => void>();
        const answers: unknown[] = [];
        const flagsBefore = flags.getState();
        flags.setState({
          snapshot: {
            ...flagsBefore.snapshot,
            values: {
              ...flagsBefore.snapshot.values,
              'canopy-desktop-claude-mod-admission': true,
              'canopy-desktop-claude-mod-surface': true,
            },
          },
        });
        const client = new Proxy(clients.ipcCanopyClient, {
          get: (own, name): unknown => {
            if (name === 'subscribe')
              return (
                topic: Parameters<typeof own.subscribe>[0],
                listener: (event: unknown) => void,
              ): unknown => {
                if (topic !== 'claudeMods.surface')
                  return own.subscribe(topic, listener);
                listeners.add(listener);
                return () => listeners.delete(listener);
              };
            if (name === 'command')
              return (...call: Parameters<typeof own.command>): unknown => {
                const [command, args] = call;
                if (command !== 'claudeMods.surfaceCommand')
                  return own.command(...call);
                if (!args || typeof args !== 'object')
                  throw new Error('Missing surface command');
                answers.push(Reflect.get(args, 'command'));
                return Promise.resolve();
              };
            return Reflect.get(own, name);
          },
        });
        const fill = async (): Promise<unknown> => {
          const onScreen = jest
            .spyOn(Element.prototype, 'getClientRects')
            .mockReturnValue(
              Object.assign([document.body.getBoundingClientRect()], {
                item: () => null,
              }),
            );
          await settle(() => {
            for (const listener of listeners)
              listener({
                ...scope,
                chatId: ids[0],
                push: {
                  kind: 'composer-request',
                  requestId: 'fill',
                  request: {
                    kind: 'fill',
                    text: 'from the Mod',
                    mode: 'replace',
                  },
                  expiresAt: Date.now() + 60_000,
                },
              });
          });
          onScreen.mockRestore();
          return answers.at(-1);
        };
        try {
          await withBox(
            scope,
            async (box) => {
              await box.show(ids[0]);
              await run(box, ids[0], fill);
            },
            client,
          );
        } finally {
          flags.setState(flagsBefore, true);
        }
      }

      it(
        'but not over a recalled message with a draft behind it',
        () =>
          withMod(async (box, chat, fill) => {
            await box.type(chat, NEWER);
            await box.recall();
            expect(await fill()).toMatchObject({
              kind: 'composer-answer',
              answer: { kind: 'fill', filled: false },
            });
            expect(box.text()).toBe(EARLIER);
            await box.giveUp();
            expect(box.text()).toBe(NEWER);
          }),
        LIMIT,
      );

      it(
        'also over a recalled message with nothing behind it (L2-TEXT-12)',
        () =>
          withMod(async (box, _chat, fill) => {
            await box.recall();
            expect(box.text()).toBe(EARLIER);
            expect(await fill()).toMatchObject({
              kind: 'composer-answer',
              answer: { kind: 'fill', filled: true },
            });
            expect(box.text()).toBe('from the Mod');
          }),
        LIMIT,
      );
    });

    describe('plan mode in New task (CAN-9905)', () => {
      const CODE = 'new-task-code';
      const COWORK = 'new-task-cowork';
      const ITEM = 'home-plan-mode-button';
      const COMMAND = 'home-composer-capability-plan';
      const CHIP = 'home-plan-mode-inline-button';

      interface NewTask {
        choose(projectId: string): Promise<void>;
        open(menu: 'add' | 'commands'): Promise<void>;
        click(testId: string): Promise<void>;
        pressShortcut(): Promise<boolean>;
        shows(testId: string): boolean;
        planMode(): boolean;
      }

      async function withNewTask(
        run: (task: NewTask) => Promise<void>,
      ): Promise<void> {
        const { HomeComposerControls } =
          await import('@/components/home/HomeComposerControls');
        const { useComposerMenu } = await import('@/hooks/useComposerMenu');
        const { buildComposerCommands } =
          await import('@/lib/composerCommands');
        const { requestComposerAction } =
          await import('@/lib/composerShortcutRequests');
        const { registerWorkspaceIds } = await import('@/lib/cowork-registry');
        const { useHomeComposerStore } =
          await import('@/stores/homeComposerStore');
        const { useProjectsStore } = await import('@/stores/projectsStore');
        const { createChatEditor, createEmptyValue } =
          await import('@canopy/ui-rich/editor');
        const homeBefore = useHomeComposerStore.getState();
        const { projects } = useProjectsStore.getState();
        const editor = createChatEditor();
        editor.children = createEmptyValue();
        const commands = buildComposerCommands([], { home: true });
        const host = document.body.appendChild(document.createElement('div'));
        const root = createRoot(host);
        const nothing = (): void => undefined;
        const find = (testId: string): HTMLElement | null =>
          document.querySelector<HTMLElement>(`[data-testid="${testId}"]`);
        const View = ({
          menu,
        }: {
          menu: 'add' | 'commands' | null;
        }): JSX.Element => {
          const controller = useComposerMenu(editor, {
            enabled: true,
            dollar: false,
            scopeKey: 'new-task',
            onChange: nothing,
          });
          return (
            <HomeComposerControls
              composerMenu={{
                ...controller,
                open: menu !== null,
                variant: menu ?? 'add',
              }}
              onAttachWorkflow={nothing}
              editor={editor}
              disabled={false}
              shortcutEnabled
              onSend={nothing}
              sendSpokenTurn={() => null}
              onEditorExternallyChanged={nothing}
              commands={commands}
              commandsRefreshing={false}
              isCodex={false}
              onSelectCommand={nothing}
              voiceDestinationKey="new-task"
            />
          );
        };
        const render = (menu: 'add' | 'commands' | null): Promise<void> =>
          settle(() =>
            root.render(
              <CanopyClientProvider client={clients.ipcCanopyClient}>
                <View menu={menu} />
              </CanopyClientProvider>,
            ),
          );
        try {
          registerWorkspaceIds({ cowork: [COWORK], code: [CODE] });
          homeBefore.reset();
          useHomeComposerStore.setState({
            loadBranchTargets: () => Promise.resolve(),
            loadDiscovery: () => Promise.resolve(),
          });
          await render(null);
          await run({
            choose: (projectId) =>
              settle(() =>
                useHomeComposerStore
                  .getState()
                  .selectWorkspace(projectId, { explicit: true }),
              ),
            open: (menu) => render(menu),
            click: (testId) =>
              settle(() => {
                const control = find(testId);
                if (!control) throw new Error(`No ${testId}`);
                control.click();
              }),
            pressShortcut: async () => {
              let taken = false;
              await settle(() => {
                taken = requestComposerAction({ scope: 'home' }, 'plan');
              });
              return taken;
            },
            shows: (testId) => find(testId) !== null,
            planMode: () => useHomeComposerStore.getState().planMode,
          });
        } finally {
          await settle(() => root.unmount());
          host.remove();
          useHomeComposerStore.setState(homeBefore, true);
          useProjectsStore.setState({ projects: [...projects] });
        }
      }

      it(
        'a code project turns it on and off from the menu, the chip and the shortcut',
        () =>
          withNewTask(async (task) => {
            await task.choose(CODE);
            await task.open('commands');
            expect(task.shows(COMMAND)).toBe(true);
            await task.open('add');
            expect(task.shows(CHIP)).toBe(false);
            await task.click(ITEM);
            expect(task.planMode()).toBe(true);
            await task.click(CHIP);
            expect(task.planMode()).toBe(false);
            expect(await task.pressShortcut()).toBe(true);
            expect(task.planMode()).toBe(true);
            expect(task.shows(CHIP)).toBe(true);
          }),
        LIMIT,
      );

      it(
        'a Cowork project shows no menu item, command or chip, and the shortcut does nothing',
        () =>
          withNewTask(async (task) => {
            await task.choose(COWORK);
            await task.open('commands');
            expect(task.shows('home-composer-capability-model')).toBe(true);
            expect(task.shows(COMMAND)).toBe(false);
            await task.open('add');
            expect(task.shows('home-schedule-button')).toBe(true);
            expect(task.shows(ITEM)).toBe(false);
            expect(await task.pressShortcut()).toBe(false);
            expect(task.planMode()).toBe(false);
            expect(task.shows(CHIP)).toBe(false);
          }),
        LIMIT,
      );

      it(
        'the choice made for a code project is hidden in Cowork and back afterwards',
        () =>
          withNewTask(async (task) => {
            await task.choose(CODE);
            await task.open('add');
            await task.click(ITEM);
            expect(task.shows(CHIP)).toBe(true);
            await task.choose(COWORK);
            expect(task.shows(CHIP)).toBe(false);
            expect(task.shows(ITEM)).toBe(false);
            expect(await task.pressShortcut()).toBe(false);
            await task.choose(CODE);
            expect(task.planMode()).toBe(true);
            expect(task.shows(CHIP)).toBe(true);
            expect(task.shows(ITEM)).toBe(true);
          }),
        LIMIT,
      );
    });

    describe('a button in a chat that two worktrees hold', () => {
      const CHAT = 'held-by-both';
      const EARLIER_PLACE = 'worktree-held-earlier';
      const LATER_PLACE = 'worktree-held-later';
      const NOT_HERE =
        "Couldn't find this chat here. Open the chat and try again.";
      interface FailureBlock {
        readonly type: 'text';
        readonly text: string;
        readonly authFailures?: AuthDependencyFailure[];
        readonly modelAccessFailure?: CodexAccountModelAccessFailure;
      }
      interface NoticeCase {
        readonly testId: string;
        readonly does: readonly string[];
        readonly block?: FailureBlock;
      }
      type NoticeName =
        | 'Try again'
        | 'Start new chat'
        | 'Resume'
        | 'Use another model'
        | 'Override';
      const proxyFailure = (error: object): FailureBlock => ({
        type: 'text',
        text: JSON.stringify({
          error: { ...error, canopy_proxy: AI_CREDITS_PROXY_ERROR_MARKER },
        }),
      });
      const NOTICES: Readonly<Record<NoticeName, NoticeCase>> = {
        'Try again': {
          testId: 'chat-canopy-proxy-error-retry',
          does: ['send'],
          block: proxyFailure({ code: 'upstream_unavailable' }),
        },
        'Start new chat': {
          testId: 'chat-canopy-proxy-error-new-chat',
          does: ['summary', 'create'],
          block: proxyFailure({
            code: 'invalid_request',
            reason: 'request_too_large',
          }),
        },
        Resume: {
          testId: 'auth-recovery-resume',
          does: ['send'],
          block: {
            type: 'text',
            text: 'The server needs a login.',
            authFailures: [
              {
                dependencyClass: 'mcp',
                dependencyId: 'mcp:notes',
                displayName: 'Notes',
                failureClass: 'expired',
                recovery: {
                  kind: 'mcp_oauth',
                  serverId: 'notes',
                  configId: 'notes',
                },
              },
            ],
          },
        },
        'Use another model': {
          testId: 'chat-codex-account-model-notice-use-fallback',
          does: ['model', 'send'],
          block: {
            type: 'text',
            text: 'The account has no access to the model.',
            modelAccessFailure: {
              kind: 'model_unsupported',
              model: 'gpt-6.3-sol',
              modelLabel: 'Sol 6.3',
              fallbackModel: 'gpt-6.1-sol',
              fallbackModelLabel: 'Sol 6.1',
            },
          },
        },
        Override: {
          testId: 'bot-decision-line-override',
          does: ['override', 'send'],
        },
      };
      const NOTICE_NAMES: readonly NoticeName[] = [
        'Try again',
        'Start new chat',
        'Resume',
        'Use another model',
        'Override',
      ];
      const ASKS_AGAIN: readonly NoticeName[] = [
        'Try again',
        'Start new chat',
        'Use another model',
      ];
      const PRESSES = [
        {
          where: 'the earlier of the two',
          open: [EARLIER_PLACE, LATER_PLACE],
          pressed: EARLIER_PLACE,
        },
        {
          where: 'the later of the two',
          open: [EARLIER_PLACE, LATER_PLACE],
          pressed: LATER_PLACE,
        },
        {
          where: 'the only one',
          open: [LATER_PLACE],
          pressed: LATER_PLACE,
        },
      ];
      let acts: string[] = [];
      let targets: (Scope | undefined)[] = [];
      let apiBefore: typeof window.api;

      const placeOf = (worktreeId: string): Scope =>
        PROJECT_COPIES.get(worktreeId) ??
        [PAIRED, TASK].find((place) => place.worktreeId === worktreeId) ?? {
          projectId: 'project-box',
          worktreeId,
        };
      const chatIn = (worktreeId: string): string =>
        worktreeId === PAIRED.worktreeId ? `${COMPUTER}:${CHAT}` : CHAT;
      const noted = (what: string, target: Scope | undefined): void => {
        acts.push(`${what} in ${target?.worktreeId ?? 'no worktree'}`);
        targets.push(target);
      };
      const holdChat = (
        worktreeId: string,
        failure?: FailureBlock,
        planMode = false,
        lastTurn: 'untimed' | 'failed' | 'ended' = 'untimed',
      ): void => {
        const key = keyOf(placeOf(worktreeId));
        const messages: ChatTab['messages'] = [
          {
            id: 'asked',
            role: 'user',
            timestamp: 1,
            blocks: [{ type: 'text', text: EARLIER }],
          },
        ];
        if (lastTurn === 'ended')
          messages.push({
            id: 'timer',
            role: 'system',
            timestamp: 1,
            blocks: [{ type: 'turn_timer', startedAt: 1, completedAt: 2 }],
          });
        if (failure)
          messages.push({
            id: 'failed',
            role: 'system',
            timestamp: 2,
            blocks: [failure],
          });
        chats.useChatStore.setState((state) => ({
          worktreeChats: {
            ...state.worktreeChats,
            [key]: {
              activeTabId: chatIn(worktreeId),
              tabs: [
                {
                  ...tabUtils.createEmptyTab(),
                  id: chatIn(worktreeId),
                  title: CHAT,
                  model: 'claude-sonnet-4-6',
                  providerType: 'claude',
                  planMode,
                  messages,
                  status: lastTurn === 'failed' ? 'error' : 'idle',
                },
              ],
            },
          },
          chatStateSync: {
            ...state.chatStateSync,
            [key]: { phase: 'live', revision: 1 },
          },
        }));
        hydration.hydratedKeys.add(key);
      };
      const leaveChat = (worktreeId: string): void => {
        const key = keyOf(placeOf(worktreeId));
        chats.useChatStore.setState((state) => ({
          worktreeChats: {
            ...state.worktreeChats,
            [key]: { ...state.worktreeChats[key], tabs: [] },
          },
        }));
      };

      async function withNotices(
        name: NoticeName,
        places: readonly string[],
        run: (
          button: (worktreeId: string) => HTMLButtonElement | null,
          host: HTMLElement,
        ) => Promise<void>,
        isPlaceKnown = true,
      ): Promise<void> {
        const { block, testId } = NOTICES[name];
        const { ActionFailureBanner } =
          await import('@/components/shared/ActionFailureBanner');
        const { BotDecisionToolLine } =
          await import('@/components/chat/BotDecisionToolLine');
        const { ChatBlockRenderer } =
          await import('@/components/chat/ChatBlockRenderer');
        const { ChatMarkdownFileTargetContext } =
          await import('@/components/chat/chat-markdown-file-target');
        const { chatFailurePlace } =
          await import('@/stores/actionFailureStore');
        const login = await import('@/hooks/useMcpAuthRecovery');
        jest.spyOn(login, 'useMcpAuthRecovery').mockReturnValue({
          status: 'connected',
          authorizationUrl: null,
          error: null,
          timedOut: false,
          start: () => undefined,
          reset: () => undefined,
        });
        const host = document.body.appendChild(document.createElement('div'));
        const root = createRoot(host);
        try {
          await settle(() =>
            root.render(
              <CanopyClientProvider client={clients.ipcCanopyClient}>
                {places.map((worktreeId) => (
                  <section key={worktreeId} data-place={worktreeId}>
                    <ActionFailureBanner
                      place={chatFailurePlace({
                        ...placeOf(worktreeId),
                        chatId: CHAT,
                      })}
                    />
                    <ChatMarkdownFileTargetContext.Provider
                      value={isPlaceKnown ? placeOf(worktreeId) : null}
                    >
                      {block ? (
                        <ChatBlockRenderer
                          block={block}
                          isSystemMessage
                          originChatTabId={CHAT}
                          originMessageId="failed"
                        />
                      ) : (
                        <BotDecisionToolLine
                          decision={{
                            what: 'Merge the pull request',
                            reason: 'The checks are green',
                            actionClass: 'merge',
                            undoable: true,
                          }}
                          toolUseId="decided"
                          chatId={CHAT}
                        />
                      )}
                    </ChatMarkdownFileTargetContext.Provider>
                  </section>
                ))}
              </CanopyClientProvider>,
            ),
          );
          await run(
            (worktreeId) =>
              host.querySelector<HTMLButtonElement>(
                `[data-place="${worktreeId}"] [data-testid="${testId}"]`,
              ),
            host,
          );
        } finally {
          await settle(() => root.unmount());
          host.remove();
        }
      }

      beforeEach(() => {
        acts = [];
        targets = [];
        apiBefore = window.api;
        const api = preload();
        Object.assign(api, {
          botProposals: {
            overrideDecision: (target: Scope): Promise<object> => {
              noted('override', target);
              return Promise.resolve({ status: 'recorded', kind: 'undo' });
            },
          },
          chat: new Proxy(
            {
              generateHandoffSummary: (target: Scope): Promise<object> => {
                noted('summary', target);
                return Promise.resolve({ summary: 'What was done so far' });
              },
            },
            {
              get: (own, name): unknown =>
                Reflect.get(own, name) ?? Reflect.get(unanswered, name),
            },
          ),
        });
        Reflect.set(window, 'api', api);
        chats.useChatStore.setState({
          sendMessage: (_text, _references, target) => {
            noted('send', target);
            return Promise.resolve();
          },
          setModelAndWait: (_model, target) => {
            noted('model', target);
            return Promise.resolve(true);
          },
          createTab: (target) => {
            noted('create', target);
            if (!target) return;
            const key = keyOf(target);
            chats.useChatStore.setState((state) => ({
              worktreeChats: {
                ...state.worktreeChats,
                [key]: { ...state.worktreeChats[key], activeTabId: 'started' },
              },
            }));
          },
          saveTabDraft: () => undefined,
          togglePlanMode: (target, onActivated) => {
            noted('plan', target);
            onActivated?.(true);
          },
        });
      });

      afterEach(async () => {
        const { useActionFailureStore } =
          await import('@/stores/actionFailureStore');
        useActionFailureStore.setState({ failures: {} });
        Reflect.set(window, 'api', apiBefore);
        for (const place of [
          placeOf(EARLIER_PLACE),
          placeOf(LATER_PLACE),
          PAIRED,
          TASK,
          ...PROJECT_COPIES.values(),
        ])
          hydration.clearWorktreeHydrationState(keyOf(place));
      });

      it.each(
        NOTICE_NAMES.flatMap((name) =>
          PRESSES.map((press) => ({ name, ...press })),
        ),
      )(
        '$name acts in the worktree in which it is pressed: $where',
        async ({ name, open, pressed }) => {
          const { block, does } = NOTICES[name];
          for (const worktreeId of open) holdChat(worktreeId, block);
          await withNotices(name, open, async (button) => {
            const found = button(pressed);
            if (!found) throw new Error(`No button for ${name}`);
            await settle(() => found.click());
            expect(acts).toEqual(does.map((what) => `${what} in ${pressed}`));
          });
        },
        LIMIT,
      );

      it.each(PRESSES)(
        'the Plan mode tip acts in the worktree in which it is pressed: $where',
        async ({ open, pressed }) => {
          for (const worktreeId of open)
            holdChat(worktreeId, undefined, worktreeId !== pressed);
          const tips = jest.spyOn(
            await import('@canopy/ui-app'),
            'usePlanModeSuggestion',
          );
          await withBox(placeOf(pressed), async (box) => {
            await box.show(CHAT);
            const tip = tips.mock.calls.at(-1)?.[0];
            if (!tip) throw new Error('No Plan mode tip');
            acts = [];
            await settle(() => void tip.onEnablePlanMode());
            expect(acts).toEqual([`plan in ${pressed}`]);
          });
        },
        LIMIT,
      );

      it.each(NOTICE_NAMES)(
        '%s does nothing where the worktree is not known',
        async (name) => {
          holdChat(EARLIER_PLACE, NOTICES[name].block);
          await withNotices(
            name,
            [EARLIER_PLACE],
            async (button, host) => {
              expect(host.textContent).not.toBe('');
              expect(button(EARLIER_PLACE)?.disabled ?? true).toBe(true);
              await settle(() => button(EARLIER_PLACE)?.click());
              expect(acts).toEqual([]);
            },
            false,
          );
        },
        LIMIT,
      );

      it.each(ASKS_AGAIN)(
        '%s says so and does nothing when the chat left its worktree at the press',
        async (name) => {
          const open = [EARLIER_PLACE, LATER_PLACE];
          for (const worktreeId of open)
            holdChat(worktreeId, NOTICES[name].block);
          await withNotices(name, open, async (button, host) => {
            const found = button(LATER_PLACE);
            if (!found) throw new Error(`No button for ${name}`);
            await settle(() => {
              leaveChat(LATER_PLACE);
              found.click();
            });
            expect(acts).toEqual([]);
            expect(host.textContent).toContain(NOT_HERE);
          });
        },
        LIMIT,
      );

      describe('a part that belongs to its transcript', () => {
        const FIRST_BOT = 'first Bot';
        const OTHER_BOT = 'other Bot';

        const holdMessages = (
          worktreeId: string,
          messages: ChatTab['messages'],
        ): void => {
          holdChat(worktreeId);
          const key = keyOf(placeOf(worktreeId));
          chats.useChatStore.setState((state) => ({
            worktreeChats: {
              ...state.worktreeChats,
              [key]: {
                ...state.worktreeChats[key],
                tabs: state.worktreeChats[key].tabs.map((tab) => ({
                  ...tab,
                  messages,
                })),
              },
            },
          }));
        };

        async function withBlock(
          worktreeId: string,
          block: ViewTypesModule.DisplayBlock,
          client: typeof clients.ipcCanopyClient,
          run: (host: HTMLElement) => Promise<void>,
        ): Promise<void> {
          const { ChatBlockRenderer } =
            await import('@/components/chat/ChatBlockRenderer');
          const { ChatMarkdownFileTargetContext } =
            await import('@/components/chat/chat-markdown-file-target');
          const host = document.body.appendChild(document.createElement('div'));
          const root = createRoot(host);
          try {
            await settle(() =>
              root.render(
                <CanopyClientProvider client={client}>
                  <ChatMarkdownFileTargetContext.Provider
                    value={placeOf(worktreeId)}
                  >
                    <ChatBlockRenderer
                      block={block}
                      isSystemMessage={block.type === 'text'}
                      originChatTabId={CHAT}
                      originMessageId="failed"
                    />
                  </ChatMarkdownFileTargetContext.Provider>
                </CanopyClientProvider>,
              ),
            );
            await run(host);
          } finally {
            try {
              await settle(() => root.unmount());
            } finally {
              host.remove();
            }
          }
        }

        it.each([
          { where: 'the later of two Bots', open: [FIRST_BOT, OTHER_BOT] },
          { where: 'the only Bot with the chat', open: [OTHER_BOT] },
        ])(
          "the line about a Bot's work opens the work and asks about the check-ins of $where",
          async ({ open }) => {
            const { brand } = await import('@/lib/brand');
            jest
              .spyOn(
                await import('@/stores/labsExperimentsStore'),
                'useLabsExperimentEnabled',
              )
              .mockImplementation((id) => id === BOTS_EXPERIMENT_ID);
            const toolName = `mcp__${brand.tools.namespace}_app_advisor__TrackWork`;
            const tracked = (itemId: string): string =>
              JSON.stringify({
                itemId,
                title: 'Merge the pull request',
                created: true,
                nextCheckAt: '2026-12-31T09:00:00.000Z',
                checkIns: { enabled: false, offerDismissed: false },
              });
            const calls = (...items: string[]): ChatTab['messages'] =>
              items.flatMap((itemId, index): ChatTab['messages'] => [
                {
                  id: `call-${itemId}`,
                  role: 'assistant',
                  timestamp: index,
                  blocks: [
                    {
                      type: 'tool_use',
                      toolUseId: itemId,
                      toolName,
                      input: '{}',
                    },
                    {
                      type: 'tool_result',
                      toolUseId: itemId,
                      toolName,
                      output: tracked(itemId),
                      isError: false,
                    },
                  ],
                },
              ]);
            for (const worktreeId of open)
              holdMessages(
                worktreeId,
                worktreeId === OTHER_BOT
                  ? calls('work')
                  : calls('work', 'newer-work'),
              );
            const opened: unknown[] = [];
            const asked = new Set<string>();
            const saved: unknown[] = [];
            Object.assign(window.api, {
              botWork: {
                openPanel: (request: unknown): Promise<void> => {
                  opened.push(request);
                  return Promise.resolve();
                },
              },
            });
            const bots = {
              subscribe: noStop,
              botWork: (botId: string): Promise<object> => {
                asked.add(botId);
                return Promise.resolve({
                  status: 'ok',
                  items: [],
                  checkIns: {
                    enabled: false,
                    offerDismissed: false,
                    activeHours: null,
                  },
                });
              },
              setBotCheckIns: (
                botId: string,
                change: unknown,
              ): Promise<boolean> => {
                saved.push([botId, change]);
                return Promise.resolve(true);
              },
            };
            const capabilities = {
              ...clients.ipcCanopyClient.capabilities,
              bots: true,
            };
            const client = new Proxy(clients.ipcCanopyClient, {
              get: (own, name): unknown =>
                Reflect.get({ bots, capabilities }, name) ??
                Reflect.get(own, name),
            });
            const flagsBefore = flags.getState();
            try {
              flags.setState({
                snapshot: {
                  ...flagsBefore.snapshot,
                  values: {
                    ...flagsBefore.snapshot.values,
                    'canopy-desktop-bot-work': true,
                  },
                },
              });
              await withBlock(
                OTHER_BOT,
                {
                  type: 'tool_use',
                  toolUseId: 'work',
                  toolName,
                  input: '{}',
                  result: { output: tracked('work'), isError: false },
                },
                client,
                async (host) => {
                  const press = (testId: string): Promise<void> => {
                    const found = host.querySelector<HTMLButtonElement>(
                      `[data-testid="${testId}"]`,
                    );
                    if (!found) throw new Error(`No ${testId}`);
                    return settle(() => found.click());
                  };
                  await press('bot-work-line-open');
                  expect(opened).toEqual([
                    {
                      botId: OTHER_BOT_ID,
                      itemId: 'work',
                      entryPoint: 'chat_line',
                      inPlace: false,
                    },
                  ]);
                  await press('bot-check-in-card-turn-on');
                  expect(saved).toEqual([
                    [OTHER_BOT_ID, { enabled: true, surface: 'chat_card' }],
                  ]);
                  expect(opened.slice(1)).toEqual([
                    {
                      botId: OTHER_BOT_ID,
                      itemId: null,
                      entryPoint: 'check_in_card',
                      inPlace: false,
                    },
                  ]);
                  expect([...asked]).toEqual([OTHER_BOT_ID]);
                },
              );
            } finally {
              flags.setState(flagsBefore, true);
            }
          },
          LIMIT,
        );

        it.each([
          { shows: 'shows', last: LATER_PLACE, buttons: 1 },
          { shows: 'does not show', last: EARLIER_PLACE, buttons: 0 },
        ])(
          'the repair button of a Copilot refusal $shows in the later copy when the refusal is the last message of $last',
          async ({ last, buttons }) => {
            const text = COPILOT_VAULT_REFUSALS['restart-background-service'];
            const refusal: ChatTab['messages'][number] = {
              id: 'failed',
              role: 'system',
              timestamp: 1,
              blocks: [{ type: 'text', text }],
            };
            const newer: ChatTab['messages'][number] = {
              id: 'newer',
              role: 'user',
              timestamp: 2,
              blocks: [{ type: 'text', text: NEWER }],
            };
            for (const worktreeId of [EARLIER_PLACE, LATER_PLACE])
              holdMessages(
                worktreeId,
                worktreeId === last ? [refusal] : [refusal, newer],
              );
            const harnessSetup = {
              copilot: {
                repairs: {
                  check: (): Promise<object> =>
                    Promise.resolve({ kind: 'confirm' }),
                  run: noAnswer,
                },
              },
            };
            const client = new Proxy(clients.ipcCanopyClient, {
              get: (own, name): unknown =>
                name === 'harnessSetup' ? harnessSetup : Reflect.get(own, name),
            });
            await withBlock(
              LATER_PLACE,
              { type: 'text', text },
              client,
              (host) => {
                expect(host.textContent).toContain(text);
                expect(
                  host.querySelectorAll(
                    '[data-testid="copilot-refusal-repair"]',
                  ),
                ).toHaveLength(buttons);
                return Promise.resolve();
              },
            );
          },
          LIMIT,
        );
      });

      describe('in the transcript that its pane draws', () => {
        beforeAll(() => provide(window, 'mcpServers', unanswered));

        const holdFailedChat = (
          worktreeId: string,
          name: NoticeName,
          lastTurn: 'failed' | 'ended' = 'failed',
        ): void => holdChat(worktreeId, NOTICES[name].block, false, lastTurn);
        const expectOnlyAct = (what: string, worktreeId: string): void => {
          expect(acts).toEqual([
            `${what} in ${placeOf(worktreeId).worktreeId}`,
          ]);
          expect(targets).toEqual([
            { ...placeOf(worktreeId), chatId: chatIn(worktreeId) },
          ]);
        };

        async function withPane(
          worktreeId: string,
          run: (host: HTMLElement) => Promise<void>,
          selected = worktreeId,
        ): Promise<void> {
          const { renderPanelContent } = await import('@/lib/panels/registry');
          const { mockTranscriptParts } =
            await import('./pinned-prompt-redraw-suite');
          const host = document.body.appendChild(document.createElement('div'));
          const root = createRoot(host);
          mockTranscriptParts.areReal = true;
          try {
            await settle(() => {
              chats.useChatStore.setState({
                selectedWorktree: placeOf(selected),
              });
              root.render(
                <CanopyClientProvider client={clients.ipcCanopyClient}>
                  <PanelWorktreeContext.Provider value={placeOf(worktreeId)}>
                    {renderPanelContent({
                      kind: 'chat',
                      panelId: 'panel-held-by-both',
                      instance: { chatTabId: chatIn(worktreeId) },
                      isActive: true,
                      isVisible: true,
                    })}
                  </PanelWorktreeContext.Provider>
                </CanopyClientProvider>,
              );
            });
            await run(host);
          } finally {
            try {
              await settle(() => root.unmount());
            } finally {
              mockTranscriptParts.areReal = false;
              host.remove();
            }
          }
        }

        async function press(
          name: NoticeName,
          host: HTMLElement,
        ): Promise<void> {
          const selector = `[data-testid="chat-message-list-content"] [data-testid="${NOTICES[name].testId}"]`;
          for (
            let turn = 0;
            turn < 20 && host.querySelector(selector) === null;
            turn += 1
          )
            await settle(() => undefined);
          const button = host.querySelector<HTMLButtonElement>(selector);
          if (!button)
            throw new Error(
              `No button for ${name} in: ${host.textContent ?? ''}`,
            );
          expect(button.disabled).toBe(false);
          await settle(() => button.click());
        }

        it.each<{
          where: string;
          open: string[];
          pane: string;
          selected: string;
          lastTurn?: 'ended';
        }>([
          {
            where: 'the only worktree',
            open: [LATER_PLACE],
            pane: LATER_PLACE,
            selected: LATER_PLACE,
          },
          {
            where: 'the later of two worktrees while the earlier is selected',
            open: [EARLIER_PLACE, LATER_PLACE],
            pane: LATER_PLACE,
            selected: EARLIER_PLACE,
          },
          {
            where: 'the later of two worktrees from a turn that has ended',
            open: [EARLIER_PLACE, LATER_PLACE],
            pane: LATER_PLACE,
            selected: EARLIER_PLACE,
            lastTurn: 'ended',
          },
          {
            where: 'a task of a Chats project while a worktree is selected',
            open: [TASK.worktreeId],
            pane: TASK.worktreeId,
            selected: EARLIER_PLACE,
          },
          {
            where: 'the copy in another project while the original is selected',
            open: ['original', 'copy'],
            pane: 'copy',
            selected: 'original',
          },
          {
            where: 'the copy in another project under the same worktree ID',
            open: ['original entry', 'copied entry'],
            pane: 'copied entry',
            selected: 'original entry',
          },
        ])(
          'Try again is not grey and sends in $where',
          async ({ open, pane, selected, lastTurn }) => {
            for (const worktreeId of open)
              holdFailedChat(worktreeId, 'Try again', lastTurn);
            await withPane(
              pane,
              async (host) => {
                await press('Try again', host);
                expectOnlyAct('send', pane);
                expect(
                  host.querySelectorAll('[data-chat-turn-group]'),
                ).toHaveLength(lastTurn === 'ended' ? 1 : 0);
              },
              selected,
            );
          },
          LIMIT,
        );

        it(
          'Try again is not grey and sends when the chats of the worktree come after its pane',
          async () => {
            await withPane(LATER_PLACE, async (host) => {
              expect(
                host.querySelector('[data-testid="panel-binding-loading"]'),
              ).not.toBeNull();
              await settle(() => holdFailedChat(LATER_PLACE, 'Try again'));
              await press('Try again', host);
              expectOnlyAct('send', LATER_PLACE);
            });
          },
          LIMIT,
        );

        it(
          'Use another model is not grey and changes the model in a chat of a paired computer',
          async () => {
            holdFailedChat(PAIRED.worktreeId, 'Use another model');
            await withPane(PAIRED.worktreeId, async (host) => {
              await press('Use another model', host);
              expectOnlyAct('model', PAIRED.worktreeId);
            });
          },
          LIMIT,
        );
      });
    });
  });
}
