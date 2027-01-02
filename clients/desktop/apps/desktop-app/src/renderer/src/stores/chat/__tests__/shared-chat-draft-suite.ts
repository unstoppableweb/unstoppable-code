import type { Descendant } from 'slate';
import { readChatDraft, writeChatDraft } from '@/lib/chatDraftStorage';
import type { EditorSelectionContext } from '@/lib/editorSelectionContext';
import { useChatStore } from '@/stores/chatStore';
import type { ChatScopeSyncStatus } from '../revisioned-sync';
import { createEmptyTab } from '../tab-utils';
import type { ChatTab } from '../types';
import { splitWorktreeKey, worktreeKey } from '../utils';

const PROJECT = 'project-11227';
const FIRST = 'tree-first';
const SECOND = 'tree-second';
const SHARED = 'chat-in-two-worktrees';
const ALONE = 'chat-in-one-worktree';
const LIVE: ChatScopeSyncStatus = { phase: 'live', revision: 1 };
const DRAFT: Descendant[] = [
  { type: 'paragraph', children: [{ text: 'Plant the beans' }] },
];
const OTHER_DRAFT: Descendant[] = [
  { type: 'paragraph', children: [{ text: 'Water the peas' }] },
];
const KEPT = { window: DRAFT, computer: { kind: 'draft', content: DRAFT } };
const GONE = { window: undefined, computer: { kind: 'none' } };
const PIECE: EditorSelectionContext = {
  id: 'piece',
  projectId: PROJECT,
  worktreeId: FIRST,
  absolutePath: '/garden/beans.ts',
  displayPath: 'beans.ts',
  startLine: 1,
  startColumn: 1,
  endLine: 1,
  endColumn: 6,
  text: 'beans',
  capturedDirty: false,
};

export function registerSharedChatDraftSuite(): void {
  describe('text that is not sent, in a chat that two worktrees show (CAN-11227)', () => {
    const before = useChatStore.getState();
    let api: PropertyDescriptor | undefined;
    let closedAs: string[] = [];

    const chat = (id: string, written = false): ChatTab => ({
      ...createEmptyTab(),
      id,
      title: id,
      messages: written
        ? [
            {
              id: `${id}-message`,
              role: 'user',
              timestamp: 1,
              blocks: [{ type: 'text', text: 'What can we plant?' }],
            },
          ]
        : [],
    });
    const keyOf = (tree: string): string =>
      tree.includes('/')
        ? tree
        : worktreeKey({ projectId: PROJECT, worktreeId: tree });
    const show = (
      worktrees: Readonly<Record<string, readonly ChatTab[]>>,
    ): void =>
      useChatStore.setState({
        chatStateSync: Object.fromEntries(
          Object.keys(worktrees).map((tree) => [keyOf(tree), LIVE]),
        ),
        worktreeChats: Object.fromEntries(
          Object.entries(worktrees).map(([tree, tabs]) => [
            keyOf(tree),
            { tabs: [...tabs], activeTabId: tabs[0]?.id ?? '' },
          ]),
        ),
      });
    const shownIn = (tree: string): string[] =>
      (
        useChatStore.getState().worktreeChats[`${PROJECT}/${tree}`]?.tabs ?? []
      ).map(({ id }) => id);
    const heldText = (id: string): object => ({
      window: useChatStore.getState().tabDrafts[id],
      computer: readChatDraft(id),
    });
    const closeOne = (): void =>
      useChatStore
        .getState()
        .closeTab(SHARED, { projectId: PROJECT, worktreeId: FIRST });
    const closeSeveral = (): void =>
      useChatStore
        .getState()
        .closeTabs([SHARED], { projectId: PROJECT, worktreeId: FIRST });
    const settle = async (): Promise<void> => {
      for (let turn = 0; turn < 5; turn += 1)
        await new Promise((resolve) => setTimeout(resolve, 0));
    };

    beforeEach(() => {
      const bridge = (name = ''): object =>
        new Proxy(() => undefined, {
          get: (_target, member): unknown =>
            member === 'then' ? undefined : bridge(String(member)),
          apply: (): unknown =>
            /^(on[A-Z]|subscribe)/.test(name)
              ? (): void => undefined
              : new Promise(() => undefined),
        });
      api = Object.getOwnPropertyDescriptor(window, 'api');
      Object.defineProperty(window, 'api', {
        configurable: true,
        value: bridge(),
      });
      closedAs = [];
      writeChatDraft(SHARED, DRAFT);
      useChatStore.setState({
        selectedWorktree: { projectId: PROJECT, worktreeId: FIRST },
        tabDrafts: { [SHARED]: DRAFT },
        pendingEditorSelections: { [SHARED]: [PIECE] },
        dispatchChatCommand: (_scope, command) => {
          if (command.type === 'chat.close_tab') closedAs.push(command.mode);
          if (command.type === 'chat.close_tabs')
            closedAs.push(...command.targets.map(({ mode }) => mode));
          return Promise.resolve('accepted');
        },
      });
    });

    afterEach(() => {
      for (const id of [SHARED, ALONE])
        useChatStore.getState().clearTabDraft(id);
      for (const key of Object.keys(useChatStore.getState().worktreeChats)) {
        const { projectId, worktreeId } = splitWorktreeKey(key);
        useChatStore
          .getState()
          .releaseChatScopeRevisioned(projectId, worktreeId);
      }
      if (api) Object.defineProperty(window, 'api', api);
      else Reflect.deleteProperty(window, 'api');
      useChatStore.setState(before, true);
    });

    it.each<[string, boolean, () => void]>([
      ['a chat with messages is closed', true, closeOne],
      ['a chat without messages is closed', false, closeOne],
      ['several chats are closed', true, closeSeveral],
    ])(
      'stays for the other worktree when %s in one',
      async (_way, written, close) => {
        show({
          [FIRST]: [chat(SHARED, written), chat('beside')],
          [SECOND]: [chat(SHARED, written)],
        });
        close();
        await settle();
        expect(closedAs).toEqual([written ? 'archive' : 'discard_empty']);
        expect(shownIn(FIRST)).toEqual(['beside']);
        expect(shownIn(SECOND)).toEqual([SHARED]);
        expect(heldText(SHARED)).toEqual(KEPT);
        expect(useChatStore.getState().pendingEditorSelections).toEqual({});
      },
    );

    it('stays only for the chat that the other worktree shows, when two are closed at once', async () => {
      writeChatDraft(ALONE, OTHER_DRAFT);
      useChatStore.setState({
        tabDrafts: { [SHARED]: DRAFT, [ALONE]: OTHER_DRAFT },
      });
      show({
        [FIRST]: [chat(SHARED, true), chat(ALONE, true), chat('beside')],
        [SECOND]: [chat(SHARED, true)],
      });
      useChatStore
        .getState()
        .closeTabs([SHARED, ALONE], { projectId: PROJECT, worktreeId: FIRST });
      await settle();
      expect(closedAs).toEqual(['archive', 'archive']);
      expect(shownIn(FIRST)).toEqual(['beside']);
      expect(heldText(SHARED)).toEqual(KEPT);
      expect(heldText(ALONE)).toEqual(GONE);
    });

    it.each<[string, Readonly<Record<string, readonly string[]>>]>([
      ['another worktree shows other chats', { [SECOND]: ['another-chat'] }],
      ['no other worktree is loaded', {}],
      ['another project shows it', { [`garden/${SECOND}`]: [SHARED] }],
      [
        'a project whose ID begins in the same way shows it',
        { [`${PROJECT}-2/${SECOND}`]: [SHARED] },
      ],
    ])('goes with the chat when %s', async (_where, others) => {
      show({
        [FIRST]: [chat(SHARED, true), chat('beside')],
        ...Object.fromEntries(
          Object.entries(others).map(([tree, ids]) => [
            tree,
            ids.map((id) => chat(id, true)),
          ]),
        ),
      });
      closeOne();
      await settle();
      expect(shownIn(FIRST)).toEqual(['beside']);
      expect(heldText(SHARED)).toEqual(GONE);
      expect(useChatStore.getState().pendingEditorSelections).toEqual({});
    });
  });
}
