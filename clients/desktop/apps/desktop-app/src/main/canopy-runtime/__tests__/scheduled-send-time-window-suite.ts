import { JSDOM } from 'jsdom';
import type {
  ChatCommandRequest,
  ChatStateSnapshot,
  PersistedChatTab,
} from '@canopy/desktop-shared/types';
import type { ChatTab } from '../../../renderer/src/stores/chat/types';
import type * as ChatStoreModule from '../../../renderer/src/stores/chatStore';

export const TARGET = {
  projectId: 'window-project',
  worktreeId: 'window-worktree',
};
export const KEY = `${TARGET.projectId}/${TARGET.worktreeId}`;
const AT = '2026-12-22T00:00:00.000Z';
export const CHAT_TAB: PersistedChatTab = {
  id: 'chat-tab',
  title: 'Chat',
  createdAt: AT,
  messages: [],
  providerType: 'codex',
  model: 'gpt-5.3-codex',
};
const CHAT = { ...TARGET, chatId: CHAT_TAB.id };
const RUN_AT = '2099-01-01T09:00:00.000Z';
const planned = (runAt = RUN_AT): PersistedChatTab => ({
  ...CHAT_TAB,
  scheduledSendDraft: { runAt },
});

export async function waitFor(done: () => boolean): Promise<void> {
  const deadline = Date.now() + 5_000;
  while (!done()) {
    if (Date.now() > deadline) throw new Error('Timed out waiting.');
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

export async function withWindow(
  getState: () => Promise<ChatStateSnapshot>,
  run: () => Promise<void>,
): Promise<void> {
  const dom = new JSDOM('<!doctype html><html><body></body></html>', {
    url: 'http://localhost/',
  });
  const added: string[] = [];
  for (const key of Object.getOwnPropertyNames(dom.window)) {
    if (key in globalThis) continue;
    Object.defineProperty(globalThis, key, {
      configurable: true,
      writable: true,
      value: Reflect.get(dom.window, key),
    });
    added.push(key);
  }
  const quiet: unknown = new Proxy(
    (): Promise<undefined> => Promise.resolve(undefined),
    { get: (): unknown => quiet },
  );
  const orQuiet = (known: object): object =>
    new Proxy(known, {
      get: (target, name): unknown => Reflect.get(target, name) ?? quiet,
    });
  Reflect.set(
    globalThis.window,
    'api',
    orQuiet({
      chat: orQuiet({ getState }),
      loadCanopyCloudAccount: () => Promise.resolve({ hasApiKey: false }),
    }),
  );
  try {
    await run();
  } finally {
    for (const key of added) Reflect.deleteProperty(globalThis, key);
    dom.window.close();
  }
}

type Store = (typeof ChatStoreModule)['useChatStore'];

export interface OpenTabs {
  readonly useChatStore: Store;
  readonly sent: ChatCommandRequest[];
  readonly phase: () => string | undefined;
  readonly tab: (id: string) => ChatTab | undefined;
  readonly reread: (
    revision: number,
    ...tabs: PersistedChatTab[]
  ) => Promise<void>;
  readonly failReread: () => Promise<void>;
}

export async function withOpenTabs(
  tabs: PersistedChatTab[],
  answer: () => Promise<object>,
  run: (open: OpenTabs) => Promise<void>,
  read = (store: Store): Promise<unknown> =>
    store
      .getState()
      .hydrateChatScopeRevisioned(TARGET.projectId, TARGET.worktreeId),
): Promise<void> {
  const { useChatStore } =
    await import('../../../renderer/src/stores/chatStore');
  const { clearWorktreeHydrationState } =
    await import('../../../renderer/src/stores/chat/hydration');
  clearWorktreeHydrationState(KEY);
  const before = useChatStore.getState();
  const { projectId, worktreeId } = TARGET;
  const snapshotAt = (
    revision: number,
    shown: PersistedChatTab[],
  ): ChatStateSnapshot => ({
    schemaVersion: 1,
    ...TARGET,
    revision,
    tabsFile: {
      version: 1,
      revision,
      activeTabId: shown[0]?.id ?? '',
      tabs: shown,
    },
    archives: [],
    runtimeByChatId: {},
    queue: [],
  });
  let snapshot = (): Promise<ChatStateSnapshot> =>
    Promise.resolve(snapshotAt(5, tabs));
  const phase = (): string | undefined =>
    useChatStore.getState().chatStateSync[KEY]?.phase;
  const refresh = async (next: typeof snapshot): Promise<void> => {
    snapshot = next;
    const store = useChatStore.getState();
    if (phase() === 'refresh_error')
      store.retryChatStateRefresh(projectId, worktreeId);
    else store.refreshChatScopeRevisioned(projectId, worktreeId);
    await waitFor(() => phase() !== 'refreshing');
  };
  const sent: ChatCommandRequest[] = [];
  await withWindow(
    () => snapshot(),
    async () => {
      const api: unknown = Reflect.get(globalThis.window, 'api');
      Reflect.set(
        Object(Reflect.get(Object(api), 'chat')),
        'command',
        async (request: ChatCommandRequest): Promise<object> => {
          sent.push(request);
          return {
            commandId: request.commandId,
            revision: 8,
            ...(await answer()),
          };
        },
      );
      try {
        useChatStore.setState({
          ensureModelDefaultsLoaded: () =>
            Promise.resolve(before.modelDefaults),
        });
        await read(useChatStore);
        await run({
          useChatStore,
          sent,
          phase,
          tab: (id) =>
            useChatStore
              .getState()
              .worktreeChats[KEY]?.tabs.find((each) => each.id === id),
          reread: (revision, ...shown) =>
            refresh(() => Promise.resolve(snapshotAt(revision, shown))),
          failReread: () =>
            refresh(() => Promise.reject(new Error('unreadable'))),
        });
      } finally {
        before.releaseChatScopeRevisioned(projectId, worktreeId);
        useChatStore.setState(before, true);
      }
    },
  );
}

export function registerScheduledSendTimeWindowSuite(): void {
  it('a window keeps a planned send time through a failed read, and never brings back one that was cleared (CAN-9908)', async () => {
    await withOpenTabs(
      [planned()],
      () => Promise.resolve({ outcome: 'applied' }),
      async ({ useChatStore, sent, phase, tab, reread, failReread }) => {
        const shown = (): string | undefined =>
          tab(CHAT_TAB.id)?.scheduledSendDraft?.runAt;
        expect(shown()).toBe(RUN_AT);
        await failReread();
        expect(phase()).toBe('refresh_error');
        expect(shown()).toBe(RUN_AT);
        await reread(6, planned());
        expect(phase()).toBe('live');
        await useChatStore.getState().setScheduledSendDraft(null, CHAT);
        expect(sent.at(-1)?.command).toMatchObject({
          type: 'chat.set_scheduled_send_draft',
          draft: null,
        });
        await reread(7, planned());
        expect(shown()).toBeUndefined();
        const later = '2099-01-03T09:00:00.000Z';
        await reread(9, planned(later));
        expect(shown()).toBe(later);
      },
    );
  }, 120_000);
}
