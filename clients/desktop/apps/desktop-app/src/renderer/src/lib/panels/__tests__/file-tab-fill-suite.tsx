import { act, type JSX } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { CanopyClientProvider } from '@canopy/app-state/CanopyClientProvider';
import type { ChatCommand } from '@canopy/desktop-shared/types';
import { ipcCanopyClient } from '@/client/ipc-canopy-client';
import { FileSearchPalette } from '@/components/file-search-palette/FileSearchPalette';
import { dispatchAppAction } from '@/lib/app-actions/dispatcher';
import { renderPanelContent } from '@/lib/panels/registry';
import type { ChatTab } from '@/stores/chat/types';
import { useChatStore } from '@/stores/chatStore';
import { getWorktreeCacheKey, useFileListStore } from '@/stores/fileListStore';
import { useFileTabUiStore } from '@/stores/fileTabUiStore';
import { registerNewestPageJoinSuite } from '@/stores/chat/__tests__/newest-page-join-suite';
import { registerUnchangedWindowWorkSuite } from './unchanged-window-work-suite';

const SCOPE = {
  projectId: 'project-9913',
  worktreeId: '00000000-0000-4000-8000-000000009913',
};
const KEY = `${SCOPE.projectId}/${SCOPE.worktreeId}`;
const TAB = 'file-tab';
const FILE = { absolutePath: '/repo/src/new.ts', filename: 'new.ts' };

type OpenFile = (file: typeof FILE) => void;

function treeOpenHandler(tree: Element): OpenFile {
  const key = Object.keys(tree).find((name) =>
    name.startsWith('__reactFiber$'),
  );
  const waiting: unknown[] = [key && Reflect.get(tree, key)];
  while (waiting.length > 0) {
    const fiber = waiting.pop();
    if (typeof fiber !== 'object' || fiber === null) continue;
    const props: unknown = Reflect.get(fiber, 'memoizedProps');
    const open: unknown =
      typeof props === 'object' && props !== null
        ? Reflect.get(props, 'onOpenFile')
        : undefined;
    if (typeof open === 'function')
      return (file): void => {
        Reflect.apply(open, undefined, [file]);
      };
    waiting.push(Reflect.get(fiber, 'sibling'), Reflect.get(fiber, 'child'));
  }
  throw new Error('Expected the file tree');
}

export function registerFileTabFillSuite(): void {
  describe('opening a file beside a file tab without a path (CAN-9913)', () => {
    const before = useChatStore.getState();
    let root: Root;
    let container: HTMLDivElement;
    let api: PropertyDescriptor | undefined;
    let commands: ChatCommand[];

    const show = async (element: JSX.Element): Promise<void> => {
      await act(async () => {
        root.render(element);
        await Promise.resolve();
      });
    };
    const showTab = (): Promise<void> =>
      show(
        <CanopyClientProvider client={ipcCanopyClient}>
          {renderPanelContent({
            kind: 'file-diff',
            panelId: 'panel-1',
            instance: { fileTabId: TAB },
            isActive: true,
            isVisible: true,
          })}
        </CanopyClientProvider>,
      );
    const tabs = (): ChatTab[] =>
      useChatStore.getState().worktreeChats[KEY]?.tabs ?? [];
    const open = (filePath: string | undefined): void => {
      const tab: ChatTab = {
        id: TAB,
        kind: 'file',
        title: 'plan.md',
        ...(filePath === undefined ? {} : { filePath }),
        messages: [],
        status: 'idle',
        error: null,
        createdAt: '2026-12-23T00:00:00.000Z',
        queuedMessages: [],
        planMode: false,
        proposalMode: 'optional',
        thinkingLevel: 'high',
        modelConfig: {
          thinkingLevel: 'high',
          speed: 'standard',
          fastMode: false,
        },
        fastModeExplicit: false,
      };
      useChatStore.setState({
        worktreeChats: { [KEY]: { tabs: [tab], activeTabId: TAB } },
      });
    };

    beforeEach(() => {
      api = Object.getOwnPropertyDescriptor(window, 'api');
      const bridge = (name = ''): object =>
        new Proxy(() => undefined, {
          get: (_target, key): unknown =>
            key === 'then' ? undefined : bridge(String(key)),
          apply: (): unknown =>
            /^(on[A-Z]|subscribe)/.test(name)
              ? (): void => undefined
              : new Promise(() => undefined),
        });
      Object.defineProperty(window, 'api', {
        configurable: true,
        value: bridge(),
      });
      commands = [];
      useChatStore.setState({
        selectedWorktree: { ...SCOPE },
        selectWorktree: () => undefined,
        chatStateSync: { [KEY]: { phase: 'live', revision: 1 } },
        dispatchChatCommand: (_target, command) => {
          commands.push(command);
          return Promise.resolve('accepted');
        },
      });
      container = document.createElement('div');
      document.body.appendChild(container);
      root = createRoot(container);
    });

    afterEach(() => {
      act(() => root.unmount());
      container.remove();
      if (api) Object.defineProperty(window, 'api', api);
      else Reflect.deleteProperty(window, 'api');
      useChatStore.setState(before, true);
    });

    const ACTIONS: Record<string, () => Promise<void>> = {
      'file search': async () => {
        useFileListStore.setState({
          indexCache: {
            [getWorktreeCacheKey(SCOPE.projectId, SCOPE.worktreeId)]: {
              data: {
                repos: [
                  {
                    repoId: SCOPE.projectId,
                    repoName: 'Repo',
                    absolutePath: '/repo',
                    rootKind: 'git-repo',
                    files: [
                      {
                        ...FILE,
                        relativePath: 'src/new.ts',
                        isIgnored: false,
                      },
                    ],
                  },
                ],
              },
              fetchedAt: Date.now(),
            },
          },
        });
        await show(
          <FileSearchPalette initialQuery="new" onClose={() => undefined} />,
        );
        const result = document.querySelector<HTMLElement>(
          '[data-testid="file-search-palette-result"]',
        );
        if (!result) throw new Error('Expected a search result');
        act(() => result.click());
      },
      "the tab's file tree": async () => {
        useFileTabUiStore.getState().setFileTreeVisible(TAB, true);
        await showTab();
        const tree = container.querySelector('[data-testid="file-tab-tree"]');
        if (!tree) throw new Error('Expected the file tree');
        const openFile = treeOpenHandler(tree);
        act(() => openFile(FILE));
      },
      'the file.open action': async () => {
        let answer: unknown;
        await act(async () => {
          answer = await dispatchAppAction({
            requestId: `open-${Math.random()}`,
            source: 'assistant',
            action: {
              type: 'file.open',
              ...SCOPE,
              path: FILE.absolutePath,
            },
          });
        });
        expect(answer).toMatchObject({ ok: true });
      },
    };

    it.each(Object.keys(ACTIONS))(
      '%s opens a new tab beside one whose file is unavailable',
      async (name) => {
        open(undefined);
        await ACTIONS[name]?.();
        expect(tabs().map(({ filePath }) => filePath)).toEqual([
          undefined,
          FILE.absolutePath,
        ]);
        expect(tabs()[0]?.id).toBe(TAB);
        expect(commands.map(({ type }) => type)).toEqual([
          'chat.create_file_tab',
        ]);
      },
    );

    it.each(Object.keys(ACTIONS))('%s fills an empty tab', async (name) => {
      open('');
      await ACTIONS[name]?.();
      expect(tabs().map(({ id, filePath }) => [id, filePath])).toEqual([
        [TAB, FILE.absolutePath],
      ]);
      expect(commands.map(({ type }) => type)).toEqual([
        'chat.patch_tab_settings',
      ]);
    });

    it("says that a file isn't available, and offers a file only in an empty tab", async () => {
      const shown = (id: string): boolean =>
        container.querySelector(`[data-testid="${id}"]`) !== null;
      open(undefined);
      await showTab();
      expect(container.textContent).toContain(
        "This file isn't available right now",
      );
      expect(shown('file-tab-empty-state')).toBe(false);
      act(() => open(''));
      expect(shown('file-tab-unavailable-state')).toBe(false);
      expect(shown('file-tab-empty-state')).toBe(true);
    });
  });

  registerUnchangedWindowWorkSuite();
  registerNewestPageJoinSuite();
}
