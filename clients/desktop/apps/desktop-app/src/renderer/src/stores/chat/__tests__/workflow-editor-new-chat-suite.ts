import type {
  ApprovalMode,
  ChatCommandRequest,
  ChatCommandResult,
  ChatStateSnapshot,
  PersistedChatTab,
} from '@canopy/desktop-shared/types';
import { PIPELINE_EDITOR_PROJECT_ID } from '@canopy/protocol/chat-targets';
import {
  waitFor,
  withWindow,
} from '../../../../../main/canopy-runtime/__tests__/scheduled-send-time-window-suite';
import type * as ChatStoreModule from '../../chatStore';

const AT = '2026-12-01T00:00:00.000Z';
const DRAFT = 'Add a review step';
const ELSEWHERE = 'Sent from another window';

type Step = 'first chat' | 'close' | 'new chat';
type Store = (typeof ChatStoreModule)['useChatStore'];

interface Editor {
  readonly useChatStore: Store;
  readonly target: { readonly projectId: string; readonly worktreeId: string };
  readonly chats: () => PersistedChatTab[];
  readonly asked: Step[];
  readonly answered: Step[];
  readonly hold: (step: Step) => () => void;
  readonly refuse: (step: Step, refused: boolean) => void;
  readonly failReads: (failing: boolean) => void;
  readonly holdReads: () => () => void;
  readonly log: string[];
  readonly retryRead: () => void;
  readonly open: (until: readonly Step[]) => Promise<void>;
  readonly openNewChat: () => void;
  readonly changeElsewhere: () => void;
  readonly reread: () => Promise<void>;
  readonly notice: () => string | undefined;
  readonly shown: () => {
    active: string | undefined;
    tabs: string[];
    draft: string | undefined;
  };
  readonly type: (text: string) => void;
}

let editors = 0;

async function withNewWorkflow(
  run: (editor: Editor) => Promise<void>,
): Promise<void> {
  const { useChatStore } = await import('../../chatStore');
  const { useNavigationStore } = await import('../../navigationStore');
  const { openPipelineAssistantChat } =
    await import('../../../components/pipeline/pipelineAssistantConversation');
  const { usePipelineAssistantScopeStore, workflowEditAssistantItemKey } =
    await import('../../../components/pipeline/pipelineAssistantScope');
  const { requestPipelineAssistantNewChat } =
    await import('../../../lib/pipelineAssistantEvents');
  const { workflowEditKey } =
    await import('../../../lib/workflows/edit-target');
  editors += 1;
  const target = {
    projectId: PIPELINE_EDITOR_PROJECT_ID,
    worktreeId: `wf-00000000-0000-4000-8000-${String(editors).padStart(12, '0')}`,
  };
  const key = `${target.projectId}/${target.worktreeId}`;
  const edit = {
    kind: 'pipeline' as const,
    pipelineId: 'new-workflow',
    draftKey: `draft-${String(editors)}`,
  };
  let revision = 0;
  let chats: PersistedChatTab[] = [];
  const asked: Step[] = [];
  const answered: Step[] = [];
  const held = new Map<Step, Promise<void>>();
  const refused = new Set<Step>();
  const log: string[] = [];
  let failing = false;
  let readable = Promise.resolve();

  const save = (request: ChatCommandRequest): ChatCommandResult => {
    const { command, commandId, expectedRevision } = request;
    const answer = (
      outcome: ChatCommandResult['outcome'],
    ): ChatCommandResult => ({ commandId, outcome, revision });
    const step = stepOf(request);
    if (
      (step && refused.has(step)) ||
      (expectedRevision !== undefined && expectedRevision !== revision)
    )
      return answer('conflict');
    if (command.type === 'chat.create_tab')
      chats = [
        ...chats,
        {
          id: command.tabId,
          title: command.title ?? 'New Chat',
          createdAt: AT,
          messages: [],
          ...(command.approvalMode && { approvalMode: command.approvalMode }),
        },
      ];
    if (command.type === 'chat.close_tab')
      chats = chats.filter(({ id }) => id !== command.tabId);
    revision += 1;
    return answer('applied');
  };
  const stepOf = ({ command }: ChatCommandRequest): Step | undefined => {
    if (command.type === 'chat.close_tab') return 'close';
    if (command.type !== 'chat.create_tab') return undefined;
    return revision === 0 ? 'first chat' : 'new chat';
  };
  const snapshot = async (): Promise<ChatStateSnapshot> => {
    await readable;
    log.push(failing ? 'read failed' : 'read');
    if (failing) throw new Error('unreadable');
    return {
      schemaVersion: 1,
      ...target,
      revision,
      tabsFile: {
        version: 1,
        revision,
        activeTabId: chats.at(-1)?.id ?? '',
        tabs: chats,
      },
      archives: [],
      runtimeByChatId: {},
      queue: [],
    };
  };
  const setMode = async ({
    chatId,
    mode,
  }: {
    chatId: string;
    mode: ApprovalMode;
  }): Promise<void> => {
    if (!chats.some(({ id }) => id === chatId))
      throw new Error('The chat is not saved.');
    await new Promise((resolve) => setTimeout(resolve, 100));
    chats = chats.map((chat) =>
      chat.id === chatId ? { ...chat, approvalMode: mode } : chat,
    );
    revision += 1;
    log.push(`mode ${mode}`);
  };

  const before = useChatStore.getState();
  const navigation = useNavigationStore.getState();
  const scope = usePipelineAssistantScopeStore.getState();
  const active = (): string | undefined =>
    useChatStore.getState().worktreeChats[key]?.activeTabId;

  const nodeCustomEvent = globalThis.CustomEvent;
  await withWindow(snapshot, async () => {
    Reflect.set(
      globalThis,
      'CustomEvent',
      Reflect.get(globalThis.window, 'CustomEvent'),
    );
    const api: unknown = Reflect.get(globalThis.window, 'api');
    Reflect.set(
      Object(Reflect.get(Object(api), 'chat')),
      'command',
      async (request: ChatCommandRequest): Promise<ChatCommandResult> => {
        const step = stepOf(request);
        if (step) {
          asked.push(step);
          await held.get(step);
        }
        const result = save(request);
        if (step) {
          answered.push(step);
          log.push(`${step} ${result.outcome}`);
        }
        return result;
      },
    );
    Reflect.set(Object(Reflect.get(Object(api), 'chat')), 'sendMessage', () => {
      log.push('message');
      return Promise.resolve();
    });
    const approvals: unknown = Reflect.get(Object(api), 'approvals');
    Reflect.set(
      Object(api),
      'approvals',
      new Proxy(
        {
          setMode,
          getResolvedDefault: (): Promise<ApprovalMode> =>
            Promise.resolve('full-access'),
        },
        {
          get: (known, name): unknown =>
            Reflect.get(known, name) ?? Reflect.get(Object(approvals), name),
        },
      ),
    );
    useChatStore.setState({
      ensureModelDefaultsLoaded: () => Promise.resolve(before.modelDefaults),
    });
    useNavigationStore.setState({ workflowEdit: edit });
    usePipelineAssistantScopeStore
      .getState()
      .setScope(target.worktreeId, workflowEditAssistantItemKey(edit));
    try {
      await run({
        useChatStore,
        target,
        chats: () => chats,
        asked,
        answered,
        hold: (step) => {
          let release = (): void => undefined;
          held.set(
            step,
            new Promise<void>((resolve) => {
              release = resolve;
            }),
          );
          return release;
        },
        refuse: (step, on) => {
          if (on) refused.add(step);
          else refused.delete(step);
        },
        failReads: (on) => {
          failing = on;
        },
        holdReads: () => {
          let release = (): void => undefined;
          readable = new Promise<void>((resolve) => {
            release = resolve;
          });
          return release;
        },
        log,
        retryRead: () =>
          useChatStore
            .getState()
            .retryChatStateRefresh(target.projectId, target.worktreeId),
        open: async (until) => {
          await useChatStore
            .getState()
            .loadTabsForTarget(target.projectId, target.worktreeId);
          await waitFor(() => until.includes('first chat'));
        },
        openNewChat: () => {
          requestPipelineAssistantNewChat(workflowEditKey(edit));
          openPipelineAssistantChat(true, target);
        },
        changeElsewhere: () => {
          revision += 1;
          const changed =
            chats.length > 0
              ? chats
              : [
                  {
                    id: 'chat-elsewhere',
                    title: 'New Chat',
                    createdAt: AT,
                    messages: [],
                  },
                ];
          chats = changed.map((chat) => ({
            ...chat,
            messages: [
              {
                id: 'message-elsewhere',
                role: 'user',
                timestamp: 1,
                blocks: [{ type: 'text', text: ELSEWHERE }],
              },
            ],
          }));
        },
        reread: async () => {
          useChatStore
            .getState()
            .refreshChatScopeRevisioned(target.projectId, target.worktreeId);
          await waitFor(
            () =>
              useChatStore.getState().chatStateSync[key]?.phase === 'live' &&
              useChatStore.getState().chatStateSync[key]?.revision === revision,
          );
        },
        notice: () => useChatStore.getState().chatStateNotices[key]?.kind,
        shown: () => {
          const state = useChatStore.getState();
          const id = active();
          const draft = id === undefined ? undefined : state.getTabDraft(id);
          return {
            active: id,
            tabs: (state.worktreeChats[key]?.tabs ?? []).map((tab) => tab.id),
            draft: draft === undefined ? undefined : JSON.stringify(draft),
          };
        },
        type: (text) => {
          const id = active();
          if (id === undefined) throw new Error('No chat is shown.');
          const state = useChatStore.getState();
          state.setComposerTextPresent(id, true);
          state.saveTabDraft(id, [{ type: 'paragraph', children: [{ text }] }]);
        },
      });
    } finally {
      Reflect.set(globalThis, 'CustomEvent', nodeCustomEvent);
      before.releaseChatScopeRevisioned(target.projectId, target.worktreeId);
      useChatStore.setState(before, true);
      useNavigationStore.setState(navigation, true);
      usePipelineAssistantScopeStore.setState(scope, true);
    }
  });
}

export function registerWorkflowEditorNewChatSuite(): void {
  describe('the chat of a new workflow', () => {
    it('opens without saying that the chat changed elsewhere', async () => {
      await withNewWorkflow(async (editor) => {
        await editor.open(editor.answered);
        const [first] = editor.chats();
        editor.openNewChat();
        await waitFor(
          () =>
            editor.notice() !== undefined ||
            editor.answered.includes('new chat'),
        );
        expect(editor.notice()).toBeUndefined();
        await editor.reread();
        const saved = editor.chats().map(({ id }) => id);
        expect(saved).toHaveLength(1);
        expect(saved).not.toContain(first.id);
        expect(editor.shown()).toMatchObject({
          active: saved[0],
          tabs: saved,
        });
      });
    }, 120_000);

    it.each<[string, string[], string | undefined]>([
      ['no notice when only the app itself', [], undefined],
      ['the notice when another window first', ['before'], 'conflict'],
      ['the notice when another window then', ['after'], 'conflict'],
    ])(
      'shows %s saved something after the first chat',
      async (_what, elsewhere, notice) => {
        await withNewWorkflow(async (editor) => {
          await editor.open(editor.answered);
          const [first] = editor.chats();
          if (elsewhere.includes('before')) editor.changeElsewhere();
          await editor.useChatStore
            .getState()
            .dispatchChatCommand(editor.target, {
              type: 'chat.patch_tab_settings',
              tabId: first.id,
              patch: { planMode: true },
            });
          if (elsewhere.includes('after')) editor.changeElsewhere();
          editor.openNewChat();
          await waitFor(
            () =>
              editor.notice() !== undefined ||
              editor.log.includes('new chat applied'),
          );
          expect(editor.notice()).toBe(notice);
          await editor.reread();
          const kept = editor.chats().some(({ id }) => id === first.id);
          expect(kept).toBe(notice !== undefined);
          expect(JSON.stringify(editor.chats()).includes(ELSEWHERE)).toBe(kept);
        });
      },
      120_000,
    );

    it.each<Step>(['first chat', 'close', 'new chat'])(
      'keeps text typed while the answer to the %s is slow',
      async (step) => {
        await withNewWorkflow(async (editor) => {
          const release = editor.hold(step);
          await editor.open(
            step === 'first chat' ? editor.asked : editor.answered,
          );
          editor.openNewChat();
          const typedIn = editor.shown().active;
          editor.type(DRAFT);
          release();
          await waitFor(
            () =>
              editor.notice() !== undefined ||
              editor.answered.includes('new chat'),
          );
          await editor.reread();
          expect(editor.shown()).toMatchObject({
            active: typedIn,
            tabs: [typedIn],
          });
          expect(editor.shown().draft).toContain(DRAFT);
          expect(editor.notice()).toBeUndefined();
        });
      },
      120_000,
    );

    it('says so and keeps the other change when another window did write to the first chat', async () => {
      await withNewWorkflow(async (editor) => {
        await editor.open(editor.answered);
        const [first] = editor.chats();
        editor.changeElsewhere();
        editor.openNewChat();
        await waitFor(() => editor.notice() !== undefined);
        expect(editor.notice()).toBe('conflict');
        await editor.reread();
        expect(JSON.stringify(editor.chats())).toContain(ELSEWHERE);
        expect(editor.shown().tabs).toContain(first.id);
      });
    }, 120_000);

    const refuseWhileTyping = async (
      editor: Editor,
      step: Step,
      beforeRefusal = (): void => undefined,
    ): Promise<string> => {
      const release = editor.hold(step);
      await editor.open(editor.answered);
      editor.openNewChat();
      const typedIn = editor.shown().active;
      if (typedIn === undefined) throw new Error('No chat is shown.');
      editor.type(DRAFT);
      await waitFor(() => editor.asked.includes(step));
      editor.changeElsewhere();
      beforeRefusal();
      release();
      return typedIn;
    };
    const savedCopies = (editor: Editor, id: string): number =>
      editor.chats().filter((chat) => chat.id === id).length;
    const expectKept = (editor: Editor, typedIn: string): void => {
      expect(editor.shown().active).toBe(typedIn);
      expect(editor.shown().draft).toContain(DRAFT);
      expect(editor.notice()).toBe('conflict');
      expect(JSON.stringify(editor.chats())).toContain(ELSEWHERE);
    };
    const settled = (): Promise<void> =>
      new Promise((resolve) => setTimeout(resolve, 200));

    it.each<Step>(['close', 'new chat'])(
      'saves the new chat with its text once when the %s is refused over a change in another window',
      async (step) => {
        await withNewWorkflow(async (editor) => {
          const typedIn = await refuseWhileTyping(editor, step);
          await waitFor(() => editor.log.includes(`${step} conflict`));
          await settled();
          await editor.reread();
          await settled();
          expectKept(editor, typedIn);
          expect(savedCopies(editor, typedIn)).toBe(1);
          expect(
            editor.log.filter((entry) => entry === 'new chat applied'),
          ).toHaveLength(1);
          const between = editor.log.slice(
            editor.log.indexOf(`${step} conflict`),
            editor.log.indexOf('new chat applied'),
          );
          expect(between).toContain('read');
        });
      },
      120_000,
    );

    it.each<Step>(['close', 'new chat'])(
      'keeps the new chat with its text and stops asking when a second refusal follows the refused %s',
      async (step) => {
        await withNewWorkflow(async (editor) => {
          editor.refuse('new chat', true);
          const typedIn = await refuseWhileTyping(editor, step);
          await waitFor(() => editor.log.includes(`${step} conflict`));
          await settled();
          await editor.reread();
          expectKept(editor, typedIn);
          const asks = (): number =>
            editor.asked.filter((asked) => asked === 'new chat').length;
          const before = asks();
          expect(before).toBe(step === 'close' ? 1 : 2);
          for (let reads = 0; reads < 3; reads += 1) {
            await editor.reread();
            await settled();
          }
          expect(asks()).toBe(before);
          expectKept(editor, typedIn);
          expect(savedCopies(editor, typedIn)).toBe(0);

          editor.refuse('new chat', false);
          await editor.open(editor.answered);
          await waitFor(() => savedCopies(editor, typedIn) > 0);
          await editor.reread();
          await settled();
          expectKept(editor, typedIn);
          expect(savedCopies(editor, typedIn)).toBe(1);
        });
      },
      120_000,
    );

    const refuseBeforeReading = async (
      editor: Editor,
      step: Step,
    ): Promise<{ typedIn: string; finishReading: () => void }> => {
      let finishReading = (): void => undefined;
      const typedIn = await refuseWhileTyping(editor, step, () => {
        finishReading = editor.holdReads();
      });
      await waitFor(() => editor.log.includes(`${step} conflict`));
      await settled();
      expect(savedCopies(editor, typedIn)).toBe(0);
      return { typedIn, finishReading };
    };

    it.each<Step>(['close', 'new chat'])(
      'saves the stricter mode picked after the refused %s before a message goes out',
      async (step) => {
        await withNewWorkflow(async (editor) => {
          const { typedIn, finishReading } = await refuseBeforeReading(
            editor,
            step,
          );
          const chat = { ...editor.target, chatId: typedIn };
          const store = editor.useChatStore.getState();
          const picked = store.setTabApprovalMode(chat, 'ask');
          const sent = store.sendMessage('Start', undefined, chat);
          await settled();
          expect(editor.log).not.toContain('message');
          finishReading();
          await Promise.all([picked, sent]);
          const modeShown = (): ApprovalMode | undefined =>
            editor.useChatStore
              .getState()
              .worktreeChats[`${chat.projectId}/${chat.worktreeId}`]?.tabs.find(
                ({ id }) => id === typedIn,
              )?.approvalMode;
          expect(modeShown()).toBe('ask');
          expect(
            editor.log.filter((entry) =>
              ['new chat applied', 'mode ask', 'message'].includes(entry),
            ),
          ).toEqual(['new chat applied', 'mode ask', 'message']);
          await editor.reread();
          expect(modeShown()).toBe('ask');
          expect(
            editor
              .chats()
              .filter(({ id }) => id === typedIn)
              .map(({ approvalMode }) => approvalMode),
          ).toEqual(['ask']);
        });
      },
      120_000,
    );

    it.each<Step>(['close', 'new chat'])(
      'keeps the new chat closed when the person closes it after the refused %s',
      async (step) => {
        await withNewWorkflow(async (editor) => {
          const { typedIn, finishReading } = await refuseBeforeReading(
            editor,
            step,
          );
          editor.useChatStore.getState().closeTab(typedIn, editor.target);
          await settled();
          finishReading();
          await settled();
          for (let reads = 0; reads < 2; reads += 1) {
            await editor.reread();
            await settled();
            expect(editor.shown().tabs).not.toContain(typedIn);
            expect(savedCopies(editor, typedIn)).toBe(0);
          }
          expect(JSON.stringify(editor.chats())).toContain(ELSEWHERE);
        });
      },
      120_000,
    );

    it('saves the new chat with its text once when the list can be read again only later', async () => {
      await withNewWorkflow(async (editor) => {
        const release = editor.hold('close');
        await editor.open(editor.answered);
        editor.openNewChat();
        const typedIn = editor.shown().active ?? '';
        editor.type(DRAFT);
        await waitFor(() => editor.asked.includes('close'));
        editor.changeElsewhere();
        editor.failReads(true);
        release();
        await waitFor(() => editor.log.includes('read failed'));
        await settled();
        expect(savedCopies(editor, typedIn)).toBe(0);
        editor.failReads(false);
        editor.retryRead();
        await waitFor(() => editor.log.at(-1) !== 'read failed');
        await settled();
        await editor.reread();
        await settled();
        expectKept(editor, typedIn);
        expect(savedCopies(editor, typedIn)).toBe(1);
      });
    }, 120_000);
  });
}
