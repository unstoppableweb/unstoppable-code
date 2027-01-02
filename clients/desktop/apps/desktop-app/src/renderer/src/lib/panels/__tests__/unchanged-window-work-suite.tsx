import type {
  DiffStatsBatchRequest,
  DiffStatsBatchResponseItem,
  ListBranchesResponse,
  SingleRepoSidebarItem,
} from '@canopy/desktop-shared/types';
import { STANDALONE_CHAT_PROJECT_ID } from '@canopy/protocol/chat-targets';
import {
  initChatPanelSync,
  resetChatPanelSyncForTests,
} from '@/lib/panels/chat-panel-sync';
import {
  beginWorktreeEntry,
  cancelWorktreeEntry,
  getWorktreeEntry,
  settleWorktreeEntry,
} from '@/stores/chat/attention-landing-intent';
import type { ChatTab } from '@/stores/chat/types';
import { useChatStore } from '@/stores/chatStore';
import { usePanelLayoutStore } from '@/stores/panelLayoutStore';
import { useProjectsStore } from '@/stores/projectsStore';

const SCOPE = {
  projectId: STANDALONE_CHAT_PROJECT_ID,
  worktreeId: 'entry-unchanged-work',
};
const KEY = `${SCOPE.projectId}/${SCOPE.worktreeId}`;
const GROUP = 'group-chat';
const ROW = { projectId: 'project-unchanged-work', worktreeId: 'tree-1' };
const PROJECT: SingleRepoSidebarItem = {
  type: 'single-repo',
  id: ROW.projectId,
  name: 'App',
  color: '#000000',
  repoPath: '/repos/app',
  collapsed: false,
  order: 0,
  worktrees: [
    {
      uuid: ROW.worktreeId,
      displayName: 'Tree',
      branchName: 'feature',
      createdAt: '2026-01-01T00:00:00.000Z',
    },
  ],
};

function chatTab(id: string, patch: Partial<ChatTab> = {}): ChatTab {
  return {
    id,
    title: id,
    messages: [{ id: 'm1', role: 'user', blocks: [], timestamp: 1 }],
    status: 'streaming',
    error: null,
    createdAt: '2026-12-25T00:00:00.000Z',
    queuedMessages: [],
    planMode: false,
    proposalMode: 'optional',
    thinkingLevel: 'high',
    modelConfig: { thinkingLevel: 'high', speed: 'standard', fastMode: false },
    fastModeExplicit: false,
    ...patch,
  };
}

function installWindowApi(
  onPrStatusUpdate: (callback: unknown) => void = () => undefined,
  answers: Readonly<Record<string, (request: never) => unknown>> = {},
): () => void {
  const previous = Object.getOwnPropertyDescriptor(window, 'api');
  const bridge = (name = ''): object =>
    new Proxy(() => undefined, {
      get: (_target, key): unknown =>
        key === 'then' ? undefined : bridge(String(key)),
      apply: (_target, _self, args: unknown[]): unknown => {
        if (name === 'onPrStatusUpdate') onPrStatusUpdate(args[0]);
        if (Object.prototype.hasOwnProperty.call(answers, name))
          return Reflect.apply(answers[name], undefined, args);
        return /^(on[A-Z]|subscribe)/.test(name)
          ? (): void => undefined
          : new Promise(() => undefined);
      },
    });
  Object.defineProperty(window, 'api', { configurable: true, value: bridge() });
  return () => {
    if (previous) Object.defineProperty(window, 'api', previous);
    else Reflect.deleteProperty(window, 'api');
  };
}

function registerPanelCases(): void {
  describe('chat panels while a chat streams (CAN-9913)', () => {
    const before = useChatStore.getState();
    const panelsBefore = usePanelLayoutStore.getState();
    let restoreApi: () => void;
    let tick: number;

    const settle = async (): Promise<void> => {
      for (let turn = 0; turn < 10; turn += 1) await Promise.resolve();
    };
    const setTabs = (tabs: ChatTab[]): void =>
      useChatStore.setState({
        worktreeChats: { [KEY]: { tabs, activeTabId: 'a' } },
      });
    const patchFirst = (patch: Partial<ChatTab>): void =>
      setTabs(
        (useChatStore.getState().worktreeChats[KEY]?.tabs ?? []).map(
          (tab, index) => (index === 0 ? { ...tab, ...patch } : tab),
        ),
      );
    const stream = async (): Promise<void> => {
      tick += 1;
      patchFirst({
        messages: [{ id: 'm1', role: 'user', blocks: [], timestamp: 1 }],
        lastEventAt: tick,
      });
      await settle();
    };
    const panels = (): { chat: string | undefined; title?: string }[] =>
      Object.values(
        usePanelLayoutStore.getState().layouts[KEY]?.groups ?? {},
      ).flatMap((group) =>
        group.tabs.map((tab) => ({
          chat: tab.instance?.chatTabId,
          title: tab.title,
        })),
      );
    const shownChats = (): (string | undefined)[] =>
      panels().map(({ chat }) => chat);
    const countSweeps = (): jest.Mock => {
      const sweeps = jest.fn();
      useChatStore.setState({ setHiddenChatTabIds: sweeps });
      return sweeps;
    };

    beforeEach(() => {
      tick = 0;
      restoreApi = installWindowApi();
      resetChatPanelSyncForTests();
      cancelWorktreeEntry();
      useChatStore.setState({
        selectedWorktree: { ...SCOPE },
        chatStateSync: { [KEY]: { phase: 'live', revision: 1 } },
      });
      setTabs([chatTab('a')]);
      usePanelLayoutStore.getState().initializeLayout(KEY, {
        orientation: 'horizontal',
        groups: [
          {
            groupId: GROUP,
            kind: 'chat',
            panelId: 'panel-chat-a',
            title: 'a',
            instance: { chatTabId: 'a' },
          },
        ],
      });
    });

    afterEach(async () => {
      resetChatPanelSyncForTests();
      cancelWorktreeEntry();
      usePanelLayoutStore.getState().disposeLayout(KEY);
      usePanelLayoutStore.setState(panelsBefore, true);
      useChatStore.setState(before, true);
      await settle();
      restoreApi();
    });

    it('stay untouched by streamed content, and follow a new title that comes with it', async () => {
      initChatPanelSync();
      await settle();
      const sweeps = countSweeps();
      for (let event = 0; event < 5; event += 1) await stream();
      expect(sweeps).not.toHaveBeenCalled();
      patchFirst({ title: 'Renamed', lastEventAt: 100 });
      await settle();
      expect(panels()).toEqual([{ chat: 'a', title: 'Renamed' }]);
    });

    it('close for a missing chat on the first streamed content after the chat list arrived', async () => {
      useChatStore.setState({
        chatStateSync: { [KEY]: { phase: 'hydrating', revision: null } },
      });
      usePanelLayoutStore.getState().addTab(KEY, GROUP, 'chat', {
        panelId: 'panel-chat-gone',
        title: 'gone',
        instance: { chatTabId: 'gone' },
        activate: false,
      });
      initChatPanelSync();
      await settle();
      expect(shownChats()).toEqual(['a', 'gone']);
      useChatStore.setState({
        chatStateSync: { [KEY]: { phase: 'live', revision: 1 } },
      });
      await settle();
      expect(shownChats()).toEqual(['a', 'gone']);
      await stream();
      expect(shownChats()).toEqual(['a']);
    });

    it('open for a new chat on the first streamed content after an attention landing was passed over', async () => {
      initChatPanelSync();
      await settle();
      beginWorktreeEntry(KEY, true);
      setTabs([chatTab('a'), chatTab('b')]);
      await settle();
      expect(shownChats()).toEqual(['a']);
      const entry = getWorktreeEntry(KEY);
      if (!entry) throw new Error('Expected a worktree entry');
      settleWorktreeEntry(entry, 'a', { tabId: null, attended: false });
      await settle();
      expect(shownChats()).toEqual(['a']);
      await stream();
      expect(shownChats()).toEqual(['a', 'b']);
    });

    it('take a waiting attention landing on the next streamed content, once', async () => {
      initChatPanelSync();
      await settle();
      const sweeps = countSweeps();
      beginWorktreeEntry(KEY, true);
      const entry = getWorktreeEntry(KEY);
      if (!entry) throw new Error('Expected a worktree entry');
      settleWorktreeEntry(entry, 'a', { tabId: 'a', attended: true });
      await stream();
      expect(sweeps).toHaveBeenCalledTimes(1);
      await stream();
      expect(sweeps).toHaveBeenCalledTimes(1);
    });
  });
}

function registerOverlappingReadCases(): void {
  describe('worktree stats read while an agent edits another worktree (CAN-9913)', () => {
    const before = useProjectsStore.getState();
    const projectId = 'project-overlapping-reads';
    const edited = 'tree-edited';
    const quiet = 'tree-quiet';
    const reads: { ids: string[]; answer: (insertions: number) => void }[] = [];
    let restoreApi: () => void;

    const askedFor = (): string[][] => reads.map(({ ids }) => ids);
    const answer = (index: number, insertions: number): void => {
      const read = reads[index];
      if (!read) throw new Error(`Expected read ${index}`);
      read.answer(insertions);
    };
    const settle = async (): Promise<void> => {
      for (let turn = 0; turn < 10; turn += 1) await Promise.resolve();
    };
    const linesOf = (worktreeId: string): number | undefined =>
      useProjectsStore.getState().diffStats[`${projectId}/${worktreeId}`]
        ?.insertions;

    beforeEach(() => {
      reads.length = 0;
      restoreApi = installWindowApi(undefined, {
        listBranches: (): Promise<ListBranchesResponse> =>
          Promise.resolve({
            defaultBranch: 'main',
            branches: [
              {
                name: 'switched',
                isRemote: false,
                isCurrent: true,
                isUsedByWorktree: true,
                hasLocalRef: true,
                hasRemoteRef: false,
              },
            ],
          }),
        getDiffStatsBatch: ({
          worktrees,
        }: DiffStatsBatchRequest): Promise<DiffStatsBatchResponseItem[]> =>
          new Promise((resolve) => {
            reads.push({
              ids: worktrees.map(({ worktreeId }) => worktreeId),
              answer: (insertions) =>
                resolve(
                  worktrees.map(({ worktreeId }) => ({
                    projectId,
                    worktreeId,
                    insertions,
                    deletions: 0,
                    hasUncommittedChanges: true,
                  })),
                ),
            });
          }),
      });
      useProjectsStore.setState({
        projects: [
          {
            ...PROJECT,
            id: projectId,
            worktrees: [edited, quiet].map((uuid) => ({
              uuid,
              displayName: uuid,
              branchName: uuid,
              createdAt: '2026-01-01T00:00:00.000Z',
            })),
          },
        ],
      });
    });
    afterEach(() => {
      useProjectsStore.setState(before, true);
      restoreApi();
    });

    it("keeps the poll's other worktrees, the newer read of the edited one, and reads nothing twice", async () => {
      const store = useProjectsStore.getState();
      const poll = store.refreshDiffStatsScheduled();
      const edit = store.refreshWorktreeDiffStatsVerified(projectId, edited);
      await settle();
      expect(askedFor()).toEqual([[edited, quiet], [edited]]);
      answer(1, 5);
      await expect(edit).resolves.toBe(true);
      answer(0, 1);
      await poll;
      expect([linesOf(edited), linesOf(quiet)]).toEqual([5, 1]);

      const next = store.refreshWorktreeDiffStatsVerified(projectId, edited);
      await settle();
      await store.refreshDiffStatsScheduled();
      answer(2, 6);
      await expect(next).resolves.toBe(true);
      expect(linesOf(edited)).toBe(6);
      expect(askedFor()).toHaveLength(3);
    });

    it('reads an edited worktree again when a full refresh of the same worktree overtook it', async () => {
      const store = useProjectsStore.getState();
      const edit = store.refreshWorktreeDiffStatsVerified(projectId, edited);
      await settle();
      const full = store.refreshDiffStats();
      answer(0, 5);
      await settle();
      expect(askedFor()).toEqual([[edited], [edited, quiet], [edited]]);
      answer(1, 7);
      await full;
      expect([linesOf(edited), linesOf(quiet)]).toEqual([undefined, 7]);
      answer(2, 8);
      await expect(edit).resolves.toBe(true);
      expect([linesOf(edited), linesOf(quiet)]).toEqual([8, 7]);
    });
  });
}

export function registerUnchangedWindowWorkSuite(): void {
  registerOverlappingReadCases();
  registerPanelCases();
}
