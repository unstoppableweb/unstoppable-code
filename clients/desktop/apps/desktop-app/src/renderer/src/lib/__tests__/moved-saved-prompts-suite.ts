import { createPersistedChatTab } from '@canopy/desktop-shared/persisted-chat-state';
import type {
  AdhocExistingWorktreeCombineResponse,
  AdhocMultiRepoCombineResponse,
  ChatAdhocMigrateTabsRequest,
  ChatStateSnapshot,
  SidebarItem,
  SplitTemporaryWorkspaceCompleteEvent,
  WorktreeData,
} from '@canopy/desktop-shared/types';
import { act, createElement, type JSX } from 'react';
import { createRoot } from 'react-dom/client';
import type { Descendant } from 'slate';
import {
  deletePromptStashEntry,
  promptStashPreview,
  promptStashScope,
  readPromptStash,
  removePromptStash,
  removePromptStashesForProject,
  stashPrompt,
  usePromptStash,
} from '@/lib/promptStashStorage';
import { useArchivedContainersStore } from '@/stores/archivedContainersStore';
import { useChatStore } from '@/stores/chatStore';
import { useGitHubStore } from '@/stores/githubStore';
import { usePipelineRunsStore } from '@/stores/pipelineRunsStore';
import { useProjectsStore } from '@/stores/projectsStore';
import { useStandaloneChatStore } from '@/stores/standaloneChatStore';

type Place = readonly [projectId: string, worktreeId: string];

const OLD_CHAT = 'chat-before';
const NEW_CHAT = 'chat-after';
const OLD_PLACE: Place = ['project-before', 'worktree-before'];
const NEW_PLACE: Place = ['project-after', 'worktree-after'];
const BESIDE_CHAT = 'chat-beside';
const NEW_BESIDE_CHAT = 'chat-beside-after';
const BESIDE_PLACE: Place = ['project-beside', 'worktree-beside'];
const SPLIT_PLACE: Place = ['project-split', 'worktree-split'];
const OLD_ROOT = '/work/before/repos/garden';
const NEW_ROOT = '/work/after/repos/garden';
const BESIDE_ROOT = '/work/beside/repos/garden';
const NEW_BESIDE_ROOT = '/work/after/repos/garden-2';
const LISTS = 'canopy:prompt-stash:v1:';
const CHATS = [OLD_CHAT, NEW_CHAT, BESIDE_CHAT, NEW_BESIDE_CHAT];
const WORKTREE: WorktreeData = {
  uuid: NEW_PLACE[1],
  displayName: 'garden',
  branchName: 'garden',
  createdAt: '2026-12-30T09:00:00.000Z',
};
const COMBINED: AdhocMultiRepoCombineResponse = {
  sourceWorkspaceId: OLD_PLACE[0],
  sourceWorktreeId: OLD_PLACE[1],
  destinationWorkspaceId: NEW_PLACE[0],
  destinationWorktreeId: NEW_PLACE[1],
  destinationWorkspace: {
    id: NEW_PLACE[0],
    type: 'multi-repo',
    name: 'Garden and kitchen',
    color: 'blue',
    repos: [],
    worktrees: [WORKTREE],
    collapsed: false,
    order: 0,
  },
  destinationWorktree: WORKTREE,
  repoMappings: [],
  selectedRepoIdRewrites: {},
  filePathRewrites: [{ fromRoot: OLD_ROOT, toRoot: NEW_ROOT }],
  compatibilitySymlinks: [],
  createdTemporaryWorkspace: true,
  reusedWorkspace: false,
  removedSourceWorktree: true,
};
const JOINED: AdhocExistingWorktreeCombineResponse = {
  ...COMBINED,
  joinedWorktree: {
    workspaceId: BESIDE_PLACE[0],
    worktreeId: BESIDE_PLACE[1],
    repoMappings: [],
    selectedRepoIdRewrites: {},
    filePathRewrites: [{ fromRoot: BESIDE_ROOT, toRoot: NEW_BESIDE_ROOT }],
    compatibilitySymlinks: [],
  },
};

const copiedNow = (): ChatStateSnapshot => ({
  schemaVersion: 1,
  projectId: NEW_PLACE[0],
  worktreeId: NEW_PLACE[1],
  revision: 1,
  tabsFile: {
    version: 1,
    activeTabId: NEW_CHAT,
    tabs: [
      { id: NEW_CHAT, from: OLD_CHAT, place: OLD_PLACE },
      { id: NEW_BESIDE_CHAT, from: BESIDE_CHAT, place: BESIDE_PLACE },
    ].map(({ id, from, place: [projectId, worktreeId] }) => ({
      ...createPersistedChatTab({ id, createdAt: new Date().toISOString() }),
      adhocMigrationSource: { projectId, worktreeId, tabId: from },
    })),
  },
  archives: [],
  runtimeByChatId: {},
  queue: [],
});

const withoutWorktrees = (id: string): SidebarItem => ({
  id,
  type: 'single-repo',
  name: id,
  repoPath: `/work/${id}`,
  color: 'blue',
  worktrees: [],
  collapsed: false,
  order: 0,
});

const written = (text: string): Descendant[] => [
  { type: 'paragraph', children: [{ text }] },
];

const namingFile = (root: string): Descendant[] => [
  {
    type: 'paragraph',
    children: [
      { text: 'Read ' },
      {
        type: 'file-reference',
        displayPath: `${root}/beans.ts`,
        absolutePath: `${root}/beans.ts`,
        children: [{ text: '' }],
      },
      { text: '' },
    ],
  },
];

function save(
  chatId: string,
  content: Descendant[],
  [projectId, worktreeId]: Place,
): void {
  expect(
    stashPrompt(chatId, content, promptStashScope(projectId, worktreeId)),
  ).toBe('stashed');
}

const stored = (chatId: string): string | null =>
  localStorage.getItem(LISTS + chatId);

function saveInAnotherWindow(chatId: string, text: string, place: Place): void {
  save(chatId, written(text), place);
  const list = stored(chatId);
  const [newest] = readPromptStash(chatId);
  if (list === null || !newest) throw new Error('The prompt was not saved');
  deletePromptStashEntry(chatId, newest.id);
  readPromptStash(chatId);
  localStorage.setItem(LISTS + chatId, list);
}

function refuseLongerLists(answer: () => void): () => void {
  const write = localStorage.setItem.bind(localStorage);
  const refusal = jest
    .spyOn(Storage.prototype, 'setItem')
    .mockImplementation((name, value) => {
      const before = localStorage.getItem(name) ?? '';
      if (name.startsWith(LISTS) && value.length > before.length) answer();
      else write(name, value);
    });
  return () => refusal.mockRestore();
}

function StashedPrompts({ chatId }: { readonly chatId: string }): JSX.Element {
  return createElement(
    'ul',
    null,
    usePromptStash(chatId).map((entry) =>
      createElement('li', { key: entry.id }, promptStashPreview(entry)),
    ),
  );
}

function shownInTheMenu(chatId: string): string[] {
  const container = document.createElement('div');
  const root = createRoot(container);
  act(() => root.render(createElement(StashedPrompts, { chatId })));
  const shown = Array.from(container.querySelectorAll('li'), (item) =>
    String(item.textContent),
  );
  act(() => root.unmount());
  return shown;
}

function bridge(
  name: string,
  answers: Readonly<Record<string, unknown>> = {},
): object {
  return new Proxy(() => undefined, {
    get: (_target, member): unknown =>
      member === 'then'
        ? undefined
        : (answers[String(member)] ?? bridge(String(member))),
    apply: (): unknown =>
      /^(on[A-Z]|subscribe)/.test(name)
        ? (): void => undefined
        : new Promise(() => undefined),
  });
}

export function registerMovedSavedPromptsSuite(): void {
  describe('saved prompts of a chat that moves to another project', () => {
    let putBack: () => void;
    let archives: object[] = [];
    let refused = false;
    let endSplit: (event: SplitTemporaryWorkspaceCompleteEvent) => void;

    beforeEach(() => {
      const before = {
        api: Object.getOwnPropertyDescriptor(window, 'api'),
        archives: useArchivedContainersStore.getState(),
        chats: useChatStore.getState(),
        notices: useGitHubStore.getState(),
        runs: usePipelineRunsStore.getState(),
        projects: useProjectsStore.getState(),
        standalone: useStandaloneChatStore.getState(),
        lists: CHATS.map((id) => ({ id, list: stored(id) })),
      };
      putBack = (): void => {
        for (const { id, list } of before.lists) {
          removePromptStash(id);
          if (list !== null) localStorage.setItem(LISTS + id, list);
        }
        if (before.api) Object.defineProperty(window, 'api', before.api);
        else Reflect.deleteProperty(window, 'api');
        useArchivedContainersStore.setState(before.archives, true);
        useChatStore.setState(before.chats, true);
        useGitHubStore.setState(before.notices, true);
        usePipelineRunsStore.setState(before.runs, true);
        useProjectsStore.setState(before.projects, true);
        useStandaloneChatStore.setState(before.standalone, true);
      };
      archives = [{ id: NEW_PLACE[1], version: 2, kind: 'worktree' }];
      Object.defineProperty(window, 'api', {
        configurable: true,
        value: bridge('api', {
          chat: bridge('chat', {
            getState: () => Promise.resolve(copiedNow()),
            adhocMigrateTabs: ({
              sourceWorktreeId,
            }: ChatAdhocMigrateTabsRequest): Promise<object> => {
              const [sourceTabId, destinationTabId] =
                sourceWorktreeId === BESIDE_PLACE[1]
                  ? [BESIDE_CHAT, NEW_BESIDE_CHAT]
                  : [OLD_CHAT, NEW_CHAT];
              return Promise.resolve({
                migratedTabIds: [destinationTabId],
                copies: [{ sourceTabId, destinationTabId }],
              });
            },
          }),
          combineWorktreeWithWorkspace: (): Promise<object> =>
            Promise.resolve(COMBINED),
          combineWorktreeWithExistingWorktree: (): Promise<object> =>
            Promise.resolve(JOINED),
          archivedContainers: bridge('archivedContainers', {
            list: (): Promise<object[]> => Promise.resolve(archives),
            delete: (): Promise<object> => {
              archives = [];
              return Promise.resolve({ deleted: true });
            },
          }),
          onWorkspaceSplitTemporaryComplete: (
            listener: typeof endSplit,
          ): (() => void) => {
            endSplit = listener;
            return () => undefined;
          },
        }),
      });
      const done = (): Promise<void> => Promise.resolve();
      useGitHubStore.setState({ addToast: (): void => undefined });
      usePipelineRunsStore.setState({
        refreshGlobalPipelineStatusesKeepingSeen: done,
      });
      useProjectsStore.setState({
        projects: [],
        failedWorkspaceIds: new Set(),
        loadProjects: done,
      });
      useStandaloneChatStore.setState({
        workEntries: [],
        loadChatProjects: done,
      });
      useChatStore.setState({ selectedWorktree: null, worktreeChats: {} });
    });

    afterEach(() => {
      useChatStore.getState().releaseChatScopeRevisioned(...NEW_PLACE);
      putBack();
    });

    const from = {
      sourceWorkspaceId: OLD_PLACE[0],
      sourceWorktreeId: OLD_PLACE[1],
    };
    const passTimers = (): Promise<void> =>
      new Promise((resolve) => setTimeout(resolve, 0));

    async function combineWithProjects(): Promise<void> {
      const combined = await useProjectsStore
        .getState()
        .combineWorktreeWithWorkspace({
          ...from,
          joinWorkspaceIds: ['project-to-add'],
          mode: 'temporary',
        });
      if (!combined) throw new Error('The projects were not combined');
      await useChatStore
        .getState()
        .migrateWorktreeTabsToAdhocWorkspace(combined);
      await passTimers();
    }

    async function joinWorktree(): Promise<void> {
      const joined = await useProjectsStore
        .getState()
        .combineWorktreeWithExistingWorktree({
          ...from,
          joinWorkspaceId: BESIDE_PLACE[0],
          joinWorktreeId: BESIDE_PLACE[1],
          mode: 'temporary',
        });
      if (!joined) throw new Error('The worktrees were not joined');
      const {
        hydrateChatScopeRevisioned,
        migrateWorktreeTabsToAdhocWorkspace,
      } = useChatStore.getState();
      useProjectsStore.setState({
        projectInventorySnapshot: {
          projects: [OLD_PLACE, BESIDE_PLACE].map(([id]) =>
            withoutWorktrees(id),
          ),
          startedAt: 0,
        },
        workspaceRevisions: { workspaces: {} },
      });
      const loads: string[] = [];
      useChatStore.setState({
        selectedWorktree: {
          projectId: NEW_PLACE[0],
          worktreeId: NEW_PLACE[1],
        },
        ensureModelDefaultsLoaded: () => Promise.resolve(null),
        loadTabs: async () => {
          loads.push(await hydrateChatScopeRevisioned(...NEW_PLACE));
        },
      });
      await migrateWorktreeTabsToAdhocWorkspace(joined);
      expect(loads).toContain('installed');
      const { workspaceId, worktreeId, ...beside } = joined.joinedWorktree;
      await migrateWorktreeTabsToAdhocWorkspace({
        ...joined,
        ...beside,
        sourceWorkspaceId: workspaceId,
        sourceWorktreeId: worktreeId,
      });
      await passTimers();
    }

    it.each([
      ['after "Combine"', 'once'],
      [
        'once each, when "Combine" stopped in the middle and runs again',
        'twice',
      ],
      [
        'after "Join worktree", also when the new project is shown between the two moves and both have a repository in a folder of the same name',
        'joined',
      ],
    ])(
      'are in the menu of the new chat and belong to the new project %s',
      async (_when, way) => {
        const text = written('Pick the plums');
        save(OLD_CHAT, namingFile(OLD_ROOT), OLD_PLACE);
        save(BESIDE_CHAT, namingFile(BESIDE_ROOT), BESIDE_PLACE);
        useChatStore.setState({ tabDrafts: { [NEW_CHAT]: text } });
        const old = String(stored(OLD_CHAT));
        if (way === 'joined') await joinWorktree();
        else await combineWithProjects();
        if (way === 'twice') {
          localStorage.setItem(LISTS + OLD_CHAT, old);
          await combineWithProjects();
        }
        const shown = (): string[][] =>
          [OLD_CHAT, NEW_CHAT, NEW_BESIDE_CHAT].map(shownInTheMenu);
        removePromptStashesForProject(OLD_PLACE[0]);
        expect(shown()).toEqual([
          [],
          [`Read @${NEW_ROOT}/beans.ts`],
          way === 'joined' ? [`Read @${NEW_BESIDE_ROOT}/beans.ts`] : [],
        ]);
        expect(
          [NEW_CHAT, NEW_BESIDE_CHAT].map((id) =>
            readPromptStash(id).map(({ content }) => content),
          ),
        ).toEqual([
          [namingFile(NEW_ROOT)],
          way === 'joined' ? [namingFile(NEW_BESIDE_ROOT)] : [],
        ]);
        expect(useChatStore.getState().tabDrafts[NEW_CHAT]).toEqual(text);
        removePromptStashesForProject(NEW_PLACE[0]);
        expect(shown()).toEqual([[], [], []]);
      },
    );

    it.each([
      ['the storage is full', 'full'],
      ['the storage keeps nothing of what is written', 'silent'],
      ['the storage is full, and the same "Combine" runs again', 'again'],
      ['the storage is full, and the old project is deleted', 'deleted'],
      [
        'the storage is full, and the new project is split and deleted',
        'split',
      ],
      [
        "the storage is full and can't be read for a moment, and the archive that the new worktree was restored from is deleted",
        'unread',
      ],
      ['another window saved a prompt in the new chat just before', 'window'],
    ])('all stay when %s', async (_when, what) => {
      save(OLD_CHAT, written('Plant the beans'), OLD_PLACE);
      save(NEW_CHAT, written('Water the peas'), NEW_PLACE);
      const prompts = ['Water the peas', 'Plant the beans'];
      if (what === 'window') {
        saveInAnotherWindow(NEW_CHAT, 'Pick the plums', NEW_PLACE);
        prompts.unshift('Pick the plums');
      }
      const lists = (): string => [OLD_CHAT, NEW_CHAT].map(stored).join(' ');
      const accept = refuseLongerLists(() => {
        refused = true;
        if (what !== 'silent') throw new Error('The quota has been exceeded.');
      });
      if (what === 'window') accept();
      try {
        await combineWithProjects();
        if (what === 'again') await combineWithProjects();
        if (what === 'split') await splitAndDelete(true);
        if (what === 'unread') await deleteArchiveUnread();
      } finally {
        accept();
      }
      if (what === 'deleted') removePromptStashesForProject(OLD_PLACE[0]);
      expect(shownInTheMenu(NEW_CHAT)).toEqual(prompts);
      for (const prompt of prompts) expect(lists()).toContain(prompt);
      await combineWithProjects();
      expect(stored(OLD_CHAT)).toBeNull();
      expect(shownInTheMenu(NEW_CHAT)).toEqual(prompts);
      for (const prompt of prompts) expect(lists()).toContain(prompt);
    });

    async function deleteArchiveUnread(): Promise<void> {
      archives = [
        {
          id: NEW_PLACE[1],
          version: 2,
          kind: 'worktree',
          restoredTo: { id: 'worktree-restored' },
        },
      ];
      const read = localStorage.getItem.bind(localStorage);
      refused = false;
      const unread = jest
        .spyOn(Storage.prototype, 'getItem')
        .mockImplementation((name) => {
          if (!refused || name !== LISTS + NEW_CHAT) return read(name);
          refused = false;
          throw new Error('The list could not be read.');
        });
      try {
        expect(
          await useArchivedContainersStore
            .getState()
            .deletePermanently(...NEW_PLACE),
        ).toBe(true);
      } finally {
        unread.mockRestore();
      }
    }

    async function splitAndDelete(success: boolean): Promise<void> {
      const stop = useProjectsStore
        .getState()
        .subscribeToWorktreeGitLifecycleEvents();
      try {
        endSplit({
          workspaceId: NEW_PLACE[0],
          worktreeId: NEW_PLACE[1],
          success,
          results: success
            ? [
                {
                  repoId: 'garden',
                  repoName: 'garden',
                  disposition: 'split',
                  destinationWorkspaceId: SPLIT_PLACE[0],
                  destinationWorktreeId: SPLIT_PLACE[1],
                },
              ]
            : [],
          warnings: [],
        });
      } finally {
        stop();
      }
      expect(
        await useArchivedContainersStore
          .getState()
          .deletePermanently(...NEW_PLACE),
      ).toBe(true);
      removePromptStashesForProject(NEW_PLACE[0]);
    }

    it.each([
      ['a Split that worked', true, false],
      ['a Split that was taken back', false, false],
      ['a Split, when another window saved one just before', true, true],
    ])(
      'stay after %s, when the project and its archive are deleted',
      async (_end, success, inAnotherWindow) => {
        const elsewhere = inAnotherWindow ? ['Pick the plums'] : [];
        save(OLD_CHAT, written('Plant the beans'), OLD_PLACE);
        await combineWithProjects();
        for (const text of elsewhere)
          saveInAnotherWindow(NEW_CHAT, text, NEW_PLACE);
        await splitAndDelete(success);
        expect(shownInTheMenu(NEW_CHAT)).toEqual([
          ...elsewhere,
          'Plant the beans',
        ]);
      },
    );
  });
}
