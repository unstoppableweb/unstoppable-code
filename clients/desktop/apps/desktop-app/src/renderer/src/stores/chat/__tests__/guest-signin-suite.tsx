import { act, type JSX } from 'react';
import { createRoot } from 'react-dom/client';
import { CanopyClientProvider } from '@canopy/app-state/CanopyClientProvider';
import { PLAN_EXIT_APPROVAL_MESSAGE } from '@canopy/desktop-shared/plan-review';
import { qualifyId } from '@canopy/protocol/authority-qualified-id';
import { CLIENT_FEATURE_FLAGS } from '@canopy/protocol/feature-flags';
import { ipcCanopyClient } from '@/client/ipc-canopy-client';
import { ChatInput } from '@/components/chat/ChatInput';
import {
  dispatchWorkspaceComments,
  type WorkspaceCommentDispatchResult,
} from '@/components/chat/submitWorkspaceComments';
import { toActiveComposerView } from '@/components/chat/types';
import { moveKeptDraftIntoNewTask } from '@/components/home/homeDraftPersistence';
import * as modelCheck from '@/components/home/homeModelPreflight';
import { dispatchHomeSend } from '@/components/home/homeSend';
import { installStoppedSends, returnRefusedText } from '@/lib/chatDraftInbox';
import { invalidateAiCreditsUsageCache } from '@/hooks/useAiCreditsUsage';
import { registerWorkspaceIds } from '@/lib/cowork-registry';
import * as panelLayouts from '@/lib/panels/persistence-bridge';
import { stageDraftAttachments } from '@/lib/draftAttachmentStaging';
import * as hydration from '@/stores/chat/hydration';
import {
  holdDisplacedReturn,
  holdLeavingSend,
  holdSentDraft,
  keepSentFiles,
  usePendingReturns,
} from '@/stores/chat/local-refusal';
import { createEmptyTab } from '@/stores/chat/tab-utils';
import type { ChatTab } from '@/stores/chat/types';
import { useChatStore } from '@/stores/chatStore';
import { useFeatureFlagsStore } from '@/stores/featureFlagsStore';
import { useGitHubStore } from '@/stores/githubStore';
import { useHomeComposerStore } from '@/stores/homeComposerStore';
import { useNavigationStore } from '@/stores/navigationStore';
import { useProjectsStore } from '@/stores/projectsStore';
import {
  resolvePromptOwner,
  useWorkspaceContextStore,
} from '@/stores/workspaceContextStore';

const PROJECT = 'project-9908';
const CHAT = 'chat-a';
const TEXT = 'Read the plan';
const NEWER = 'Something newer';
const FILE = { filename: 'plan.pdf', absolutePath: '/tmp/plan.pdf' };
const PRIVATE = 'canopy:private-chat-draft:v1:';
const REFUSED = {
  code: 'workflow_chat_send_refused',
  message: 'This worktree is still being created.',
} as const;

interface Scope {
  readonly projectId: string;
  readonly worktreeId: string;
}

interface Sent {
  readonly text: string;
  readonly attachmentPaths?: string[];
}

const subscribes = (name: string | symbol): boolean =>
  /^(?:on|watch)[A-Z]/.test(String(name));
const noStop = (): (() => void) => () => undefined;
const noAnswer = (): Promise<never> => new Promise(() => undefined);

function group(methods: Record<string, unknown>): object {
  return new Proxy(methods, {
    get: (own, name): unknown =>
      name === 'then'
        ? undefined
        : (Reflect.get(own, name) ?? (subscribes(name) ? noStop : noAnswer)),
  });
}

function bridge(groups: Record<string, unknown>): object {
  return new Proxy(groups, {
    get: (own, name): unknown =>
      Reflect.get(own, name) ??
      new Proxy(subscribes(name) ? noStop : noAnswer, {
        get: (_call, method): unknown =>
          subscribes(method) ? noStop : noAnswer,
      }),
  });
}

const flush = async (turns = 30): Promise<void> => {
  for (let turn = 0; turn < turns; turn += 1)
    await new Promise((resolve) => setTimeout(resolve, 0));
};

const store = (): ReturnType<typeof useChatStore.getState> =>
  useChatStore.getState();
const keyOf = ({ projectId, worktreeId }: Scope): string =>
  `${projectId}/${worktreeId}`;
const times = (where: string, what: string): number =>
  where.split(what).length - 1;

function becomes(messageOwner: string): void {
  useWorkspaceContextStore.setState((state) => ({
    identityGeneration: (state.identityGeneration ?? 0) + 1,
    accountEpoch: state.accountEpoch + 1,
    messageOwner,
    messageOwnerEnrichedFrom: undefined,
  }));
}

const copiesOf = (text: string): string[] =>
  Object.keys(window.localStorage)
    .filter((key) => key.startsWith(PRIVATE))
    .map((key) => window.localStorage.getItem(key) ?? '')
    .filter((raw) => raw.includes(text));
const ownersOf = (text: string): string[] =>
  copiesOf(text).map((raw) => /"owner":"([^"]*)"/.exec(raw)?.[1] ?? '');
const draftJson = (): string => JSON.stringify(store().getTabDraft(CHAT) ?? []);

export function registerGuestSignInSuite(): void {
  describe('a guest’s text at a sign-in (CAN-9908)', () => {
    const before = {
      chats: useChatStore.getState(),
      context: useWorkspaceContextStore.getState(),
      flags: useFeatureFlagsStore.getState(),
      github: useGitHubStore.getState(),
      home: useHomeComposerStore.getState(),
      navigation: useNavigationStore.getState(),
      projects: useProjectsStore.getState(),
    };
    const globals = new Map<string, PropertyDescriptor | undefined>();
    const provide = (key: string, value: unknown): void => {
      globals.set(key, Object.getOwnPropertyDescriptor(window, key));
      Object.defineProperty(window, key, {
        configurable: true,
        writable: true,
        value,
      });
    };
    let chat: Record<string, unknown>;
    let items: Record<string, unknown>;
    let groups: Record<string, unknown>;
    let stopReturns: () => void;
    let scopes = 0;

    function openScope(fields: Partial<ChatTab> = {}): Scope {
      scopes += 1;
      const scope = { projectId: PROJECT, worktreeId: `worktree-${scopes}` };
      const tab: ChatTab = {
        ...createEmptyTab(),
        id: CHAT,
        title: 'Chat',
        approvalMode: 'ask',
        ...fields,
      };
      useChatStore.setState({
        worktreeChats: { [keyOf(scope)]: { tabs: [tab], activeTabId: CHAT } },
        chatStateSync: { [keyOf(scope)]: { phase: 'live', revision: 1 } },
      });
      hydration.hydratedKeys.add(keyOf(scope));
      return scope;
    }

    function patchTab(scope: Scope, fields: Partial<ChatTab>): void {
      useChatStore.setState((state) => {
        const own = state.worktreeChats[keyOf(scope)];
        if (!own) throw new Error('The scope is gone.');
        return {
          worktreeChats: {
            ...state.worktreeChats,
            [keyOf(scope)]: {
              ...own,
              tabs: own.tabs.map((tab) => ({ ...tab, ...fields })),
            },
          },
        };
      });
    }

    const signIn = async (account: string): Promise<void> => {
      await act(async () => {
        becomes(`account:${account}`);
        await flush();
      });
    };

    beforeEach(() => {
      chat = {
        command: ({ commandId }: { commandId: string }): Promise<unknown> =>
          Promise.resolve({ commandId, outcome: 'applied', revision: 2 }),
        flushScope: (): Promise<void> => Promise.resolve(),
      };
      items = {
        discardDraftAttachments: (): Promise<unknown> =>
          Promise.resolve({ failed: [] }),
        rollbackPromotedAttachments: (): Promise<unknown> =>
          Promise.resolve({ removed: [] }),
      };
      groups = {
        chat: group(chat),
        workspaceItems: group(items),
        approvals: group({
          getResolvedDefault: () => Promise.resolve('ask'),
        }),
        remoteControl: group({ getContext: () => ({ mode: 'local' }) }),
        loadPreferences: (): Promise<never> =>
          Promise.reject(new Error('No preferences.')),
        loadCanopyCloudAccount: (): Promise<unknown> =>
          Promise.resolve({ read: 'ok', hasApiKey: false }),
        experiments: {},
      };
      provide('api', bridge(groups));
      for (const key of ['plugins', 'skillSuggestions'])
        provide(key, group({}));
      provide('canopyClientTransport', {
        invoke: noAnswer,
        send: () => undefined,
        on: noStop,
      });
      provide('matchMedia', () => ({
        matches: false,
        addEventListener: (): void => undefined,
        removeEventListener: (): void => undefined,
      }));
      provide(
        'IntersectionObserver',
        class {
          observe(): void {}
          unobserve(): void {}
          disconnect(): void {}
        },
      );
      jest
        .spyOn(HTMLCanvasElement.prototype, 'getContext')
        .mockReturnValue(null);
      useWorkspaceContextStore.setState({
        hydrated: true,
        identityGeneration: 1,
      });
      becomes('guest:one');
      stopReturns = installStoppedSends();
    });

    afterEach(async () => {
      await act(() => flush());
      invalidateAiCreditsUsageCache();
      stopReturns();
      jest.restoreAllMocks();
      store().clearTabDraft(CHAT);
      usePendingReturns.setState({ entries: [] });
      for (const key of Object.keys(window.localStorage))
        if (key.startsWith(PRIVATE)) window.localStorage.removeItem(key);
      registerWorkspaceIds({ cowork: [], code: [] });
      useHomeComposerStore.setState(before.home, true);
      useNavigationStore.setState(before.navigation, true);
      useProjectsStore.setState(before.projects, true);
      useFeatureFlagsStore.setState(before.flags, true);
      useGitHubStore.setState(before.github, true);
      useChatStore.setState(before.chats, true);
      useWorkspaceContextStore.setState(
        ({ accountEpoch }) => ({ ...before.context, accountEpoch }),
        true,
      );
      hydration.hydratedKeys.clear();
      for (const [key, own] of globals)
        if (own) Object.defineProperty(window, key, own);
        else Reflect.deleteProperty(window, key);
      globals.clear();
    });

    describe('an answer to a question', () => {
      const ANSWERS = [{ question: 'Which plan?', selectedOptions: [TEXT] }];

      function ask(scope: Scope): PromiseWithResolvers<unknown> {
        useChatStore.setState({
          pendingQuestions: {
            q: {
              ...scope,
              chatId: CHAT,
              requestId: 'q',
              questions: [{ question: 'Which plan?', options: [TEXT] }],
            },
          },
        });
        const reply = Promise.withResolvers<unknown>();
        chat.answerMcpQuestion = (): Promise<unknown> => reply.promise;
        return reply;
      }

      it.each([
        ['its card is gone', true, 'none'],
        ['its card is still shown', false, 'none'],
        ['Stop was pressed on a paired phone', true, 'none'],
        ['Stop was pressed here and its card is gone', true, 'during'],
        ['Stop was pressed here and its card is still shown', false, 'during'],
        ['a Stop here is already over', false, 'over'],
        ['Stop was pressed just before it', false, 'before'],
      ] as const)(
        'is a draft, is not sent and has no card when main says it is late and %s',
        async (_when, gone, stop) => {
          const scope = openScope();
          const reply = ask(scope);
          const sendMessage = jest.fn(() => Promise.resolve());
          const addToast = jest.fn();
          useChatStore.setState({ sendMessage });
          useGitHubStore.setState({ addToast });
          if (stop === 'before')
            patchTab(scope, { cancelRequestedByUser: true });
          const answering = store().answerMcpQuestionAndWait('q', ANSWERS);
          await flush();
          if (stop === 'during' || stop === 'over')
            patchTab(scope, { cancelRequestedByUser: true });
          if (stop === 'over')
            patchTab(scope, { cancelRequestedByUser: undefined });
          if (gone) store().expireMcpQuestion('q');
          reply.resolve({ accepted: false });
          await answering;
          expect({
            asked: sendMessage.mock.calls.length,
            drafts: times(draftJson(), TEXT),
            card: store().pendingQuestions.q !== undefined,
            notices: addToast.mock.calls.length,
          }).toEqual({ asked: 0, drafts: 1, card: false, notices: 1 });
        },
      );

      it('is not sent again when main took it before the wait was over', async () => {
        const reply = ask(openScope());
        const sendMessage = jest.fn(() => Promise.resolve());
        useChatStore.setState({ sendMessage });
        const answering = store().answerMcpQuestionAndWait('q', ANSWERS);
        await flush();
        store().expireMcpQuestion('q');
        reply.resolve({ accepted: true });
        await answering;
        expect(sendMessage).not.toHaveBeenCalled();
        expect(draftJson()).not.toContain(TEXT);
      });

      it('is a draft when the guest signs in before main says it is late', async () => {
        const reply = ask(openScope());
        const answering = store().answerMcpQuestionAndWait('q', ANSWERS);
        await flush();
        await signIn('late-answer');
        reply.resolve({ accepted: false });
        await answering;
        await flush();
        expect(ownersOf(TEXT)).toEqual(['account:late-answer']);
      });
    });

    it('an approved plan’s message that waits for the chat’s default model is a draft when the guest signs in', async () => {
      const scope = openScope({
        pendingPlanExit: { plan: TEXT, source: 'claude' },
        pendingPlanExitRequestId: 'plan',
      });
      const sendMessage = jest.fn(noAnswer);
      chat.sendMessage = sendMessage;
      const gate = Promise.withResolvers<void>();
      const defaults = jest.fn(() => gate.promise);
      useChatStore.setState({ syncActiveEmptyTabToDefaults: defaults });
      await store().approvePlanExit('plan', { ...scope, chatId: CHAT });
      await flush();
      expect(defaults).toHaveBeenCalled();
      await signIn('plan');
      gate.resolve();
      await flush();
      expect(sendMessage).not.toHaveBeenCalled();
      expect(ownersOf(PLAN_EXIT_APPROVAL_MESSAGE)).toEqual(['account:plan']);
    });

    it.each([
      ['a chat on this computer', PROJECT, 1],
      ['a cloud chat', qualifyId({ kind: 'web-core' }, 'cloud-project'), 0],
    ])(
      'the saved copy of a returned message sent again names its file only where a mention can be sent: %s',
      (_where, projectId, named) => {
        openScope();
        const returned = crypto.randomUUID();
        returnRefusedText(
          CHAT,
          TEXT,
          useWorkspaceContextStore.getState().accountEpoch,
          undefined,
          undefined,
          returned,
        );
        holdSentDraft(CHAT, returned, store().getTabDraft(CHAT) ?? []);
        keepSentFiles(returned, [FILE.absolutePath], projectId);
        const [copy, ...more] = copiesOf(TEXT);
        expect(more).toEqual([]);
        expect(times(copy ?? '', FILE.absolutePath)).toBe(named);
      },
    );

    it('a text that was on its way comes back only while its chat is open', async () => {
      const scope = openScope();
      const owner = useWorkspaceContextStore.getState().accountEpoch;
      const releases = [
        { chatId: CHAT, text: TEXT },
        { chatId: 'closed', text: NEWER },
      ].map((send) =>
        holdLeavingSend({
          ...scope,
          ...send,
          owner,
          userMessageId: crypto.randomUUID(),
        }),
      );
      await signIn('closed-chat');
      for (const release of releases) release();
      expect(ownersOf(TEXT)).toEqual(['account:closed-chat']);
      expect(ownersOf(NEWER)).toEqual([]);
    });

    describe('in the message box', () => {
      interface Box {
        readonly sent: Sent[];
        readonly calls: PromiseWithResolvers<unknown>[];
        readonly type: (text: string) => Promise<void>;
        readonly attach: (file: typeof FILE) => void;
        readonly send: () => Promise<void>;
        readonly close: () => Promise<void>;
        readonly text: () => string;
      }

      async function withBox(
        run: (box: Box, scope: Scope) => Promise<void>,
      ): Promise<void> {
        const scope = openScope();
        const sent: Sent[] = [];
        const calls: PromiseWithResolvers<unknown>[] = [];
        chat.sendMessage = (request: Sent): Promise<unknown> => {
          const call = Promise.withResolvers<unknown>();
          sent.push(request);
          calls.push(call);
          return call.promise;
        };
        const host = document.body.appendChild(document.createElement('div'));
        const root = createRoot(host);
        const View = (): JSX.Element => {
          const tab = useChatStore((state) =>
            state.worktreeChats[keyOf(scope)]?.tabs.find(
              ({ id }) => id === CHAT,
            ),
          );
          return (
            <ChatInput
              tab={tab ? toActiveComposerView(tab) : null}
              targetOverride={{ ...scope, chatId: CHAT }}
              nativeSessionComposer
              userMessageHistory={[]}
            />
          );
        };
        const settle = (work: () => void): Promise<void> =>
          act(async () => {
            work();
            await flush();
          });
        let open = true;
        const close = async (): Promise<void> => {
          if (!open) return;
          open = false;
          await settle(() => root.unmount());
        };
        try {
          await settle(() =>
            root.render(
              <CanopyClientProvider client={ipcCanopyClient}>
                <View />
              </CanopyClientProvider>,
            ),
          );
          await run(
            {
              sent,
              calls,
              close,
              text: () =>
                host.querySelector('[data-chat-textarea]')?.textContent ?? '',
              type: (text) =>
                settle(() => {
                  document.dispatchEvent(
                    new CustomEvent('canopy:insert-chat-text', {
                      detail: { text, targetTabId: CHAT },
                    }),
                  );
                }),
              attach: (file) =>
                act(() =>
                  store().addPendingAttachments([file], {
                    ...scope,
                    chatId: CHAT,
                  }),
                ),
              send: () =>
                settle(() => {
                  const button = host.querySelector<HTMLButtonElement>(
                    'button[aria-label="Send message"]',
                  );
                  if (!button) throw new Error('No Send button');
                  button.click();
                }),
            },
            scope,
          );
        } finally {
          await act(async () => {
            for (const call of calls)
              call.resolve({ disposition: 'already_accepted' });
            await flush();
          });
          await close();
          host.remove();
        }
      }

      it('a message refused before it was saved is back in the box', async () => {
        await withBox(async ({ calls, type, send, text }) => {
          await type(TEXT);
          await send();
          expect(text()).not.toContain(TEXT);
          await act(async () => {
            calls[0]?.resolve({ refusedSend: REFUSED });
            await flush();
          });
          expect(times(text(), TEXT)).toBe(1);
        });
      });

      it('a message that waits behind another one is kept when its text was replaced', async () => {
        await withBox(async ({ sent, type, send, close }) => {
          await type('First');
          await send();
          await type(TEXT);
          await send();
          await close();
          store().saveTabDraft(CHAT, [
            { type: 'paragraph', children: [{ text: NEWER }] },
          ]);
          await signIn('replaced');
          expect(sent.map(({ text }) => text)).toEqual(['First']);
          expect(ownersOf(TEXT)).toEqual(['account:replaced']);
          expect(times(draftJson(), NEWER)).toBe(1);
        });
      });

      it('a short message that waits is kept when newer text only contains it', async () => {
        await withBox(async ({ sent, type, send, close }) => {
          await type('First');
          await send();
          await type('ok');
          await send();
          await close();
          store().saveTabDraft(CHAT, [
            { type: 'paragraph', children: [{ text: 'look at this' }] },
          ]);
          await signIn('short');
          expect(sent.map(({ text }) => text)).toEqual(['First']);
          expect(ownersOf('"ok"')).toEqual(['account:short']);
        });
      });

      it('a message that waits behind another one is not doubled while its text is still there', async () => {
        await withBox(async ({ sent, type, send }) => {
          await type('First');
          await send();
          await type(TEXT);
          await send();
          await signIn('still-there');
          expect(sent.map(({ text }) => text)).toEqual(['First']);
          expect(copiesOf(TEXT)).toEqual([]);
          expect(times(draftJson(), TEXT)).toBe(1);
        });
      });

      it('a message that waits behind another one is not doubled when its text waits behind a recalled one', async () => {
        await withBox(async ({ sent, type, send, close }) => {
          await type('First');
          await send();
          await type(TEXT);
          await send();
          await close();
          holdDisplacedReturn(CHAT, store().getTabDraft(CHAT) ?? []);
          store().saveTabDraft(CHAT, [
            { type: 'paragraph', children: [{ text: NEWER }] },
          ]);
          await signIn('behind');
          expect(sent.map(({ text }) => text)).toEqual(['First']);
          expect(ownersOf(TEXT)).toEqual(['account:behind']);
        });
      });

      it('a returned message sent again with a file keeps the file when its answer is lost', async () => {
        await withBox(async ({ sent, calls, attach, send }) => {
          act(() => {
            returnRefusedText(
              CHAT,
              TEXT,
              useWorkspaceContextStore.getState().accountEpoch,
              undefined,
              undefined,
              crypto.randomUUID(),
            );
          });
          attach(FILE);
          await send();
          expect(sent).toMatchObject([
            { text: TEXT, attachmentPaths: [FILE.absolutePath] },
          ]);
          await act(async () => {
            calls[0]?.reject(new Error('Lost reply'));
            await flush();
          });
          await signIn('file-kept');
          expect(copiesOf(TEXT)).toHaveLength(1);
          expect(copiesOf(TEXT).join()).toContain(FILE.absolutePath);
        });
      });

      it('says so when a file that was still being copied does not come back', async () => {
        await withBox(async ({ sent, type, attach, send }, scope) => {
          const addToast = jest.fn();
          useGitHubStore.setState({ addToast });
          const staged = { ...FILE, absolutePath: '/private/9908/plan.pdf' };
          const copying = Promise.withResolvers<unknown>();
          groups.importWorktreeAttachments = (): Promise<unknown> =>
            Promise.resolve({ attachments: [staged] });
          const importing = jest.fn(() => copying.promise);
          items.importAttachments = importing;
          await stageDraftAttachments(
            { ...scope, chatId: CHAT },
            [FILE.absolutePath],
            undefined,
          );
          await type(TEXT);
          attach(staged);
          await send();
          expect(importing).toHaveBeenCalledTimes(1);
          await signIn('file-lost');
          await act(async () => {
            copying.resolve({
              attachments: [{ ...FILE, sizeBytes: 4, createdAt: 1 }],
            });
            await flush();
          });
          expect(sent).toEqual([]);
          expect(ownersOf(TEXT)).toEqual(['account:file-lost']);
          expect(addToast.mock.calls.map(([text]: unknown[]) => text)).toEqual([
            "Files didn't come back with your message. Attach them again before you send.",
          ]);
        });
      });
    });

    it('the first message from New task is back there when it was refused before it was saved', async () => {
      const scope = openScope();
      const sendMessage = jest.fn(() =>
        Promise.resolve({ refusedSend: REFUSED }),
      );
      chat.sendMessage = sendMessage;
      jest
        .spyOn(modelCheck, 'preflightHomeModel')
        .mockResolvedValue({ ok: true });
      registerWorkspaceIds({ cowork: [], code: [PROJECT] });
      useNavigationStore.setState({ navigate: () => undefined });
      const created = {
        uuid: scope.worktreeId,
        id: scope.worktreeId,
        setupPhase: 'git-pending' as const,
      };
      useProjectsStore.setState({
        hasHydratedProjects: true,
        createWorktree: (_project, options) => {
          options?.onRegistered?.(created as never);
          return Promise.resolve(created as never);
        },
      });
      const loaded = (): Promise<void> => Promise.resolve();
      jest
        .spyOn(panelLayouts, 'ensureWorktreePanelLayout')
        .mockImplementation(loaded);
      useChatStore.setState({
        loadTabsForTarget: loaded,
        ensureWorktreeHasChatTab: loaded,
        loadAllWorktreeTabs: loaded,
        setModelAndWait: () => Promise.resolve(true),
        setThinkingLevel: loaded,
      });
      useHomeComposerStore.getState().reset();
      useHomeComposerStore.setState({
        loadBranchTargets: () => Promise.resolve(),
        workspaceId: scope.projectId,
        branchTarget: { kind: 'new-worktree' },
        model: 'claude-sonnet-4-5',
        text: TEXT,
        attachments: [],
        fileReferences: [],
      });
      await act(async () => {
        await dispatchHomeSend();
        await flush();
      });
      expect(sendMessage).toHaveBeenCalledTimes(1);
      expect(useHomeComposerStore.getState().text).toBe(TEXT);
    });

    describe('a scheduled New task', () => {
      const RUN_AT = '2099-01-01T09:00:00.000Z';

      async function signInWhileScheduling(
        account: string,
        meanwhile: () => void,
      ): Promise<void> {
        const scope = openScope();
        const reached = Promise.withResolvers<void>();
        const gate = Promise.withResolvers<void>();
        jest
          .spyOn(modelCheck, 'preflightHomeModel')
          .mockImplementation(async () => {
            reached.resolve();
            await gate.promise;
            return { ok: true };
          });
        registerWorkspaceIds({ cowork: [], code: [PROJECT] });
        useNavigationStore.setState({ navigate: () => undefined });
        useProjectsStore.setState({ hasHydratedProjects: true });
        useHomeComposerStore.getState().reset();
        useHomeComposerStore.setState({
          loadBranchTargets: () => Promise.resolve(),
          workspaceId: scope.projectId,
          branchTarget: { kind: 'new-worktree' },
          model: 'claude-sonnet-4-5',
          text: TEXT,
          attachments: [],
          fileReferences: [],
          scheduledSendDraft: { runAt: RUN_AT },
        });
        const sending = dispatchHomeSend();
        await reached.promise;
        becomes(`account:${account}`);
        await flush();
        meanwhile();
        gate.resolve();
        await sending;
        await flush();
      }

      it('comes back with its date', async () => {
        await signInWhileScheduling('scheduled', () => undefined);
        const { text, scheduledSendDraft } = useHomeComposerStore.getState();
        expect({ text, scheduledSendDraft }).toEqual({
          text: TEXT,
          scheduledSendDraft: { runAt: RUN_AT },
        });
      });

      it('that waits beside a newer one gets its date back with its text', async () => {
        await signInWhileScheduling('scheduled-beside', () =>
          useHomeComposerStore.setState({ workspaceId: PROJECT, text: NEWER }),
        );
        const home = useHomeComposerStore.getState();
        expect(home.scheduledSendDraft).toBeNull();
        const [kept] = home.keptDrafts;
        if (!kept) throw new Error('Nothing was kept');
        useHomeComposerStore.setState({ text: '' });
        expect(moveKeptDraftIntoNewTask(kept.id)).toBe(true);
        expect(useHomeComposerStore.getState()).toMatchObject({
          text: TEXT,
          scheduledSendDraft: { runAt: RUN_AT },
        });
      });
    });

    describe('an early prompt to the Orchestrator', () => {
      const update = (
        reason: 'account-change' | 'organizations',
        identityGeneration: number,
        guestGeneration?: number,
      ): void =>
        useWorkspaceContextStore.getState().applyBroadcast({
          context: { kind: 'personal' },
          organizations: [],
          revision: identityGeneration,
          identityGeneration,
          messageOwner: `account:early-${identityGeneration}`,
          ...(guestGeneration !== undefined && { guestGeneration }),
          reason,
        });

      async function ownerAfter(
        change: () => void,
      ): Promise<number | null | undefined> {
        const read = Promise.withResolvers<unknown>();
        groups.workspaceContext = group({ get: () => read.promise });
        useWorkspaceContextStore.setState({
          identityGeneration: null,
          messageOwner: undefined,
          displayedOwner: undefined,
          mainAccountEpoch: null,
        });
        const { accountEpoch } = useWorkspaceContextStore.getState();
        const owner = resolvePromptOwner(accountEpoch);
        change();
        read.reject(new Error('Too late'));
        return owner;
      }

      it('is kept when main sends a second update after the sign-in', async () => {
        expect(
          await ownerAfter(() => {
            update('account-change', 4, 3);
            update('organizations', 4, 3);
          }),
        ).toBe(3);
      });

      it('is dropped when the account changed twice', async () => {
        expect(
          await ownerAfter(() => {
            update('account-change', 4, 3);
            update('account-change', 5);
            update('organizations', 5);
          }),
        ).toBeNull();
      });
    });

    describe('comments on a workspace (L2-TEXT-33)', () => {
      const said = (answer: WorkspaceCommentDispatchResult): string =>
        answer.ok ? 'sent' : `not sent, ${answer.reason}`;
      const submit = (scope: Scope): Promise<WorkspaceCommentDispatchResult> =>
        dispatchWorkspaceComments(
          scope,
          TEXT,
          { kind: 'file-comment-instructions', text: 'See the comments' },
          { chatId: CHAT },
        );

      it.each([
        ['idle', 'account:c1', { disposition: 'dispatched' }, 'sent'],
        ['busy', 'account:c2', { disposition: 'dispatched' }, 'sent'],
        ['idle', 'account:c3', { ownerChanged: true }, 'not sent, rejected'],
        ['idle', 'account:c4', undefined, 'not sent, rejected'],
        [
          'idle',
          'guest:two',
          { disposition: 'dispatched' },
          'not sent, owner-changed',
        ],
      ] as const)(
        'to an %s chat when the guest becomes %s and main says %j: %s',
        async (chatIs, next, reply, list) => {
          const scope = openScope(
            chatIs === 'busy' ? { status: 'streaming' } : {},
          );
          const asked = Promise.withResolvers<void>();
          const answer = Promise.withResolvers<unknown>();
          chat.sendMessage = (): Promise<unknown> => {
            asked.resolve();
            return answer.promise;
          };
          const submitted = submit(scope);
          await asked.promise;
          becomes(next);
          await flush();
          if (reply) answer.resolve(reply);
          else answer.reject(new Error('Lost reply'));
          expect(said(await submitted)).toBe(list);
          await flush();
          expect(copiesOf(TEXT)).toEqual([]);
          expect(draftJson()).not.toContain(TEXT);
        },
      );

      it.each([
        ['guest:one', ['account:first', 'account:second']],
        ['account:one', ['account:two']],
        ['account:one', ['signed-out']],
        ['guest:one', ['signed-out']],
      ])(
        'of %s are never marked as sent after the account became %j',
        async (owner, nexts) => {
          becomes(owner);
          const scope = openScope();
          const asked = Promise.withResolvers<void>();
          const answer = Promise.withResolvers<unknown>();
          chat.sendMessage = (): Promise<unknown> => {
            asked.resolve();
            return answer.promise;
          };
          const submitted = submit(scope);
          await asked.promise;
          for (const next of nexts) becomes(next);
          await flush();
          answer.resolve({ disposition: 'dispatched' });
          expect(said(await submitted)).toBe('not sent, owner-changed');
          await flush();
          expect(copiesOf(TEXT)).toEqual([]);
          expect(draftJson()).not.toContain(TEXT);
        },
      );

      it('to a chat that is still being created stay in their list when the guest signs in', async () => {
        const scope = openScope({ pendingInitialCreation: true });
        const sendMessage = jest.fn(noAnswer);
        chat.sendMessage = sendMessage;
        const gate = Promise.withResolvers<boolean>();
        const creation = jest
          .spyOn(hydration, 'pendingEagerChatCreation')
          .mockReturnValue(gate.promise);
        const submitted = submit(scope);
        await flush();
        expect(creation).toHaveBeenCalled();
        becomes('account:creating');
        await flush();
        gate.resolve(true);
        expect(said(await submitted)).toBe('not sent, rejected');
        await flush();
        expect(sendMessage).not.toHaveBeenCalled();
        expect(copiesOf(TEXT)).toEqual([]);
      });

      const showTerminals = (): void =>
        useFeatureFlagsStore.setState({
          isEnabled: (key) =>
            key === CLIENT_FEATURE_FLAGS.canopyDesktopClaudeTuiChats.key ||
            before.flags.isEnabled(key),
        });

      it.each([
        [
          'guest:one',
          'account:ready',
          'is made ready',
          0,
          'not sent, rejected',
        ],
        [
          'account:one',
          'account:two',
          'is made ready',
          0,
          'not sent, owner-changed',
        ],
        ['guest:one', 'account:typed', 'takes them', 1, 'sent'],
        ['guest:one', 'account:fails', 'fails', 0, 'not sent, rejected'],
      ] as const)(
        'of %s, who becomes %s while an open terminal %s, are typed %i times: %s',
        async (owner, next, waits, typed, list) => {
          becomes(owner);
          const scope = openScope({
            interfaceMode: 'claude-code',
            model: 'claude-sonnet-4-5',
            providerType: 'claude',
            claudeTerminal: { terminalId: 'terminal-a', turnState: 'idle' },
          });
          const reached = Promise.withResolvers<void>();
          const gate = Promise.withResolvers<void>();
          let texts = 0;
          groups.claudeTerminal = group({
            getState: () =>
              Promise.resolve({
                terminalId: 'terminal-a',
                turnState: 'idle',
                readyForInput: true,
              }),
          });
          groups.terminal = group({
            write: async ({ data }: { data: string }) => {
              const text = data.includes(TEXT);
              if (text === (waits !== 'is made ready')) {
                reached.resolve();
                await gate.promise;
              }
              if (text && waits === 'fails') throw new Error('No terminal');
              if (text) texts += 1;
              return 'written';
            },
          });
          showTerminals();
          const submitted = submit(scope);
          await reached.promise;
          becomes(next);
          await flush();
          gate.resolve();
          expect(said(await submitted)).toBe(list);
          await new Promise((resolve) => setTimeout(resolve, 900));
          expect(texts).toBe(typed);
          expect(copiesOf(TEXT)).toEqual([]);
          expect(draftJson()).not.toContain(TEXT);
        },
      );

      it.each([
        ['starts with them', true, 'sent'],
        ['fails to start', false, 'not sent, rejected'],
      ])(
        'when the guest signs in while a Claude Code terminal %s',
        async (_what, starts, list) => {
          const scope = openScope({
            interfaceMode: 'claude-code',
            model: 'claude-sonnet-4-5',
            providerType: 'claude',
          });
          const launching = Promise.withResolvers<void>();
          const gate = Promise.withResolvers<void>();
          const prompts: string[] = [];
          groups.claudeTerminal = group({
            getState: () => Promise.resolve(undefined),
            launch: async ({ initialPrompt }: { initialPrompt?: string }) => {
              launching.resolve();
              await gate.promise;
              if (!starts) throw new Error('No terminal');
              prompts.push(initialPrompt ?? '');
              return {
                terminalId: 'terminal-a',
                sessionKey: 'session-a',
                state: {
                  terminalId: 'terminal-a',
                  turnState: 'idle',
                  readyForInput: true,
                },
                initialPromptSubmitted: true,
              };
            },
          });
          showTerminals();
          const submitted = submit(scope);
          await launching.promise;
          becomes(`account:terminal-${String(starts)}`);
          await flush();
          gate.resolve();
          expect(said(await submitted)).toBe(list);
          await flush();
          expect(times(prompts.join(), TEXT)).toBe(starts ? 1 : 0);
          expect(copiesOf(TEXT)).toEqual([]);
          expect(draftJson()).not.toContain(TEXT);
        },
      );
    });
  });
}
