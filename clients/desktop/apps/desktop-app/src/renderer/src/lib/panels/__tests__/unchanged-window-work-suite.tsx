import { act, type JSX } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type {
  DiffStatsBatchRequest,
  DiffStatsBatchResponseItem,
  ListBranchesResponse,
  SidebarItem,
  SidebarItemsFile,
  SingleRepoSidebarItem,
  WorkspaceDriftSummary,
  WorktreeData,
  WorktreeGitReadyEvent,
} from '@canopy/desktop-shared/types';
import type {
  PrState,
  PrStatusEvent,
} from '@canopy/desktop-shared/types/github';
import { STANDALONE_CHAT_PROJECT_ID } from '@canopy/protocol/chat-targets';
import type { LedgerViewActorHost } from '@canopy/protocol/ledger-view';
import {
  useRemovalDialogGitState,
  useSidebarRowGitFacts,
} from '@/components/sidebar/sidebar-row-git-facts';
import { useSidebarProjects } from '@/components/sidebar/sidebar-projects';
import { createDesktopLedgerLiveStateSource } from '@/lib/ledger/ledger-live-state';
import { refreshCheckoutBranches } from '@/lib/refresh-checkout-branches';
import {
  initChatPanelSync,
  resetChatPanelSyncForTests,
  settleFilePanelOpen,
} from '@/lib/panels/chat-panel-sync';
import {
  beginWorktreeEntry,
  cancelWorktreeEntry,
  getWorktreeEntry,
  settleWorktreeEntry,
} from '@/stores/chat/attention-landing-intent';
import { onlyStreamedChatContentChanged } from '@/stores/chat/streamed-content-change';
import type { ChatTab, WorktreeChatState } from '@/stores/chat/types';
import { useChatStore } from '@/stores/chatStore';
import { useGitHubStore } from '@/stores/githubStore';
import { usePanelLayoutStore } from '@/stores/panelLayoutStore';
import {
  finalizeCreatedWorktree,
  useProjectsStore,
} from '@/stores/projectsStore';

const SCOPE = {
  projectId: STANDALONE_CHAT_PROJECT_ID,
  worktreeId: 'entry-unchanged-work',
};
const KEY = `${SCOPE.projectId}/${SCOPE.worktreeId}`;
const GROUP = 'group-chat';
const ROW = { projectId: 'project-unchanged-work', worktreeId: 'tree-1' };
const ROW_KEY = `${ROW.projectId}/${ROW.worktreeId}`;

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

function registerStreamedContentCases(): void {
  describe('telling streamed chat content from other chat changes (CAN-9913)', () => {
    const first = chatTab('a');
    const second = chatTab('b');
    const previous = { [KEY]: { tabs: [first, second], activeTabId: 'a' } };
    const commit = (
      patch: Partial<ChatTab>,
    ): Record<string, WorktreeChatState> => ({
      [KEY]: { tabs: [{ ...first, ...patch }, second], activeTabId: 'a' },
    });
    const streamed: Partial<ChatTab> = {
      messages: [
        ...first.messages,
        { id: 'm2', role: 'assistant', blocks: [], timestamp: 2 },
      ],
      lastEventAt: 2,
    };

    it('accepts a commit that only adds streamed content', () => {
      expect(onlyStreamedChatContentChanged(previous, commit(streamed))).toBe(
        true,
      );
    });

    it("refuses a chat's first content, and the loss of all of it", () => {
      const empty = commit({ messages: [] });
      expect(onlyStreamedChatContentChanged(empty, commit(streamed))).toBe(
        false,
      );
      expect(onlyStreamedChatContentChanged(commit(streamed), empty)).toBe(
        false,
      );
    });

    it.each<[string, Partial<ChatTab>]>([
      ['title', { title: 'New title' }],
      ['status', { status: 'idle' }],
      ['unread mark', { unread: true }],
      ['plan', { pendingPlanExit: {} }],
      ['file', { filePath: '/repo/new.ts' }],
    ])(
      'refuses a new %s that arrives with streamed content',
      (_name, patch) => {
        expect(
          onlyStreamedChatContentChanged(
            previous,
            commit({ ...streamed, ...patch }),
          ),
        ).toBe(false);
      },
    );

    it('refuses another active chat, a closed chat, a new worktree and an equal copy', () => {
      const tabs = [first, second];
      for (const next of [
        { [KEY]: { tabs, activeTabId: 'b' } },
        { [KEY]: { tabs: [first], activeTabId: 'a' } },
        { ...previous, other: { tabs: [], activeTabId: '' } },
        { ...previous },
      ])
        expect(onlyStreamedChatContentChanged(previous, next)).toBe(false);
    });
  });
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

    it('open for a new chat on the next streamed content when the first try threw', async () => {
      initChatPanelSync();
      await settle();
      let refuse = true;
      usePanelLayoutStore.setState({
        addTab: (...args) => {
          if (refuse) throw new Error('No panel');
          return panelsBefore.addTab(...args);
        },
      });
      setTabs([chatTab('a'), chatTab('b')]);
      expect(() => settleFilePanelOpen(KEY, 'no-such-file')).toThrow(
        'No panel',
      );
      refuse = false;
      await settle();
      expect(shownChats()).toEqual(['a']);
      await stream();
      expect(shownChats()).toEqual(['a', 'b']);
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

function registerFeedCases(): void {
  describe('the open Feed while a chat streams (CAN-9913)', () => {
    const before = useChatStore.getState();
    const hosts: Record<string, LedgerViewActorHost> = {
      actor: { kind: 'chat', ...SCOPE, chatId: 'a' },
    };
    let restoreApi: () => void;

    beforeEach(() => {
      restoreApi = installWindowApi();
    });
    afterEach(() => {
      useChatStore.setState(before, true);
      restoreApi();
    });

    it('is not rebuilt for streamed content, and follows the end of the turn', () => {
      const tab = chatTab('a');
      const put = (patch: Partial<ChatTab>): void =>
        useChatStore.setState({
          worktreeChats: {
            [KEY]: { tabs: [{ ...tab, ...patch }], activeTabId: 'a' },
          },
        });
      put({});
      const now = jest.fn(() => 1_000);
      const source = createDesktopLedgerLiveStateSource({
        clock: {
          now,
          setTimeout: (callback, delayMs) => setTimeout(callback, delayMs),
          clearTimeout: (timer) => clearTimeout(timer),
        },
      });
      const running = source.getSnapshot(hosts);
      const changed = jest.fn();
      const stop = source.subscribe(changed);
      try {
        now.mockClear();
        for (let event = 1; event <= 5; event += 1) put({ lastEventAt: event });
        expect(now).not.toHaveBeenCalled();
        expect(changed).not.toHaveBeenCalled();
        put({ lastEventAt: 5, status: 'idle' });
        expect(changed).toHaveBeenCalledTimes(1);
        expect(source.getSnapshot(hosts).agents).not.toEqual(running.agents);
      } finally {
        stop();
      }
    });
  });
}

function registerGitCases(): void {
  describe('the project list and the sidebar when nothing new is known (CAN-9913)', () => {
    const before = {
      projects: useProjectsStore.getState(),
      github: useGitHubStore.getState(),
    };
    let restoreApi: () => void;
    let deliver: ((event: PrStatusEvent) => void) | undefined;

    beforeEach(() => {
      deliver = undefined;
      restoreApi = installWindowApi((callback) => {
        if (typeof callback !== 'function') return;
        deliver = (event): void => {
          Reflect.apply(callback, undefined, [event]);
        };
      });
      useProjectsStore.setState({
        projects: [PROJECT],
        diffStats: { [ROW_KEY]: { insertions: 0, deletions: 0 } },
        uncommittedChanges: { [ROW_KEY]: false },
        commitsAhead: { [ROW_KEY]: false },
        hasUnpushedCommits: { [ROW_KEY]: false },
      });
    });
    afterEach(() => {
      useProjectsStore.setState(before.projects, true);
      useGitHubStore.setState(before.github, true);
      restoreApi();
    });

    it('a repeated pull request check changes nothing, a merge and a reopening still show', () => {
      const status = (): string | undefined => {
        const [project] = useProjectsStore.getState().projects;
        return project === undefined || project.type === 'cowork'
          ? undefined
          : project.worktrees[0]?.status;
      };
      let checks = 0;
      const check = (state: PrState): void => {
        if (!deliver) throw new Error('Expected a pull request subscription');
        checks += 1;
        const time = new Date(checks * 60_000).toISOString();
        deliver({
          ...ROW,
          status: {
            lastCheckedAt: time,
            repos: [
              {
                repoId: ROW.projectId,
                repoName: 'App',
                status: {
                  prNumber: 7,
                  prUrl: 'https://github.com/acme/app/pull/7',
                  state,
                  title: 'Change',
                  checkStatus: 'passing',
                  checkDetails: [],
                  reviewStatus: 'none',
                  reviewers: [],
                  hasConflicts: false,
                  commentCount: 0,
                  updatedAt: '2026-01-02T00:00:00.000Z',
                },
              },
            ],
          },
        });
      };
      const stop = useGitHubStore.getState().subscribeToEvents();
      const published = jest.fn();
      const stops = [
        useProjectsStore.subscribe(published),
        useGitHubStore.subscribe(published),
      ];
      const repeats = (state: PrState): void => {
        published.mockClear();
        check(state);
        expect(published).not.toHaveBeenCalled();
      };
      try {
        check('open');
        repeats('open');
        check('merged');
        expect(status()).toBe('done');
        repeats('merged');
        check('open');
        expect(status()).toBeUndefined();
      } finally {
        for (const unsubscribe of stops) unsubscribe();
        stop();
      }
    });

    describe('sidebar', () => {
      let root: Root;
      let draws: number;

      function Sidebar({ dialogOpen }: { dialogOpen: boolean }): JSX.Element {
        draws += 1;
        useSidebarRowGitFacts({
          splitPrEnabled: false,
          splitPrThresholdLines: 500,
        });
        useRemovalDialogGitState(dialogOpen);
        return <div />;
      }
      const show = (dialogOpen: boolean): void => {
        act(() => root.render(<Sidebar dialogOpen={dialogOpen} />));
        draws = 0;
      };
      const lines = (insertions: number): void => {
        act(() =>
          useProjectsStore.setState({
            diffStats: { [ROW_KEY]: { insertions, deletions: 0 } },
          }),
        );
      };

      beforeEach(() => {
        draws = 0;
        root = createRoot(document.createElement('div'));
      });
      afterEach(() => {
        act(() => root.unmount());
      });

      it('draws when work appears or goes away, not for each line count between', () => {
        show(false);
        for (let count = 1; count <= 5; count += 1) lines(count);
        expect(draws).toBe(1);
        lines(0);
        expect(draws).toBe(2);
        act(() =>
          useProjectsStore.setState({
            uncommittedChanges: { [ROW_KEY]: true },
          }),
        );
        expect(draws).toBe(3);
      });

      it('keeps its project list for a new pull request check, and takes every other change', () => {
        const lists: SidebarItem[][] = [];
        function Projects(): JSX.Element {
          lists.push(useSidebarProjects());
          return <div />;
        }
        const change = (patch: object): void => {
          act(() =>
            useProjectsStore.setState((state) => ({
              projects: state.projects.map((project) =>
                project.type === 'cowork'
                  ? project
                  : {
                      ...project,
                      worktrees: project.worktrees.map((worktree) => ({
                        ...worktree,
                        ...patch,
                      })),
                    },
              ),
            })),
          );
        };
        act(() => root.render(<Projects />));
        expect(lists).toHaveLength(1);
        change({ lastKnownPrStatus: { repos: [], lastCheckedAt: 'one' } });
        change({ lastKnownPrStatus: null });
        expect(lists).toHaveLength(1);
        change({ status: 'done', lastKnownPrStatus: null });
        expect(lists).toHaveLength(2);
        change({ branchName: 'other' });
        expect(lists).toHaveLength(3);
        expect(lists[2]).toBe(useProjectsStore.getState().projects);
        act(() => useProjectsStore.setState({ projects: [] }));
        expect(lists[3]).toEqual([]);
      });

      it('follows every line count while a removal dialog shows them', () => {
        show(true);
        for (let count = 1; count <= 5; count += 1) lines(count);
        expect(draws).toBe(5);
      });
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

    it('reads only the worktree whose branch was switched', async () => {
      await refreshCheckoutBranches({ projectId, worktreeId: edited });
      await settle();
      expect(askedFor()).toEqual([[edited]]);
      answer(0, 3);
      await settle();
      expect([linesOf(edited), linesOf(quiet)]).toEqual([3, undefined]);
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

function registerUnreadDriftCases(): void {
  describe('the project drift that no screen shows (CAN-9913)', () => {
    const before = {
      projects: useProjectsStore.getState(),
      github: useGitHubStore.getState(),
    };
    const added = 'tree-added';
    let driftReads: number;
    let gitReady: ((event: WorktreeGitReadyEvent) => void) | undefined;
    let restoreApi: () => void;

    const listed = (): Map<string, string | undefined> => {
      const phases = new Map<string, string | undefined>();
      for (const project of useProjectsStore.getState().projects) {
        if (project.type === 'cowork') continue;
        for (const { uuid, setupPhase } of project.worktrees)
          phases.set(uuid, setupPhase);
      }
      return phases;
    };

    beforeEach(() => {
      driftReads = 0;
      gitReady = undefined;
      restoreApi = installWindowApi(undefined, {
        readWorkspaceDriftSummary: (): Promise<WorkspaceDriftSummary> => {
          driftReads += 1;
          return Promise.resolve({
            hasDrift: false,
            blockingIssueCount: 0,
            warningIssueCount: 0,
          });
        },
        loadProjects: (): Promise<SidebarItemsFile> =>
          Promise.resolve({ version: 1, items: [PROJECT] }),
        saveProjects: () => Promise.resolve(),
        getDiffStatsBatch: () => Promise.resolve([]),
        onWorktreeGitReady: (listener: typeof gitReady) => {
          gitReady = listener;
          return (): void => undefined;
        },
      });
      useProjectsStore.setState({ projects: [PROJECT] });
    });
    afterEach(() => {
      useProjectsStore.setState(before.projects, true);
      useGitHubStore.setState(before.github, true);
      restoreApi();
    });

    it('is not read when projects load', async () => {
      useProjectsStore.setState({ projects: [] });
      await useProjectsStore.getState().loadProjects();
      expect([...listed().keys()]).toEqual([ROW.worktreeId]);
      expect(driftReads).toBe(0);
    });

    it('is not read when a worktree is created', async () => {
      await finalizeCreatedWorktree(
        ROW.projectId,
        { id: added, displayName: 'Added', branchName: 'added' },
        () => useProjectsStore.getState(),
        (state) => useProjectsStore.setState(state),
        { select: false },
      );
      expect([...listed().keys()]).toEqual([added, ROW.worktreeId]);
      expect(driftReads).toBe(0);
    });

    it('is not read when a worktree finishes its Git setup', async () => {
      const pending: SingleRepoSidebarItem = {
        ...PROJECT,
        worktrees: PROJECT.worktrees.map((worktree): WorktreeData => ({
          ...worktree,
          setupPhase: 'git-pending',
        })),
      };
      useProjectsStore.setState({ projects: [pending] });
      const stop = useProjectsStore
        .getState()
        .subscribeToWorktreeGitLifecycleEvents();
      try {
        if (!gitReady) throw new Error('Expected a Git setup subscription');
        gitReady({ ...ROW, branchName: 'feature' });
        await useProjectsStore
          .getState()
          .refreshWorktreeDiffStats(ROW.projectId, ROW.worktreeId);
        expect([...listed()]).toEqual([[ROW.worktreeId, 'git-ready']]);
        expect(driftReads).toBe(0);
      } finally {
        stop();
      }
    });
  });
}

export function registerUnchangedWindowWorkSuite(): void {
  registerUnreadDriftCases();
  registerOverlappingReadCases();
  registerStreamedContentCases();
  registerPanelCases();
  registerFeedCases();
  registerGitCases();
}
