import type { PersistedChatTab } from '@canopy/desktop-shared/types';
import {
  CHAT_TAB,
  KEY,
  TARGET,
  waitFor,
  withOpenTabs,
} from './scheduled-send-time-window-suite';

const AT = '2026-12-22T00:00:00.000Z';
const OLD = '/repo/src/old.ts';
const NEW = { absolutePath: '/repo/src/new.ts', filename: 'new.ts' };
const FILE_TAB: PersistedChatTab = {
  id: 'file-tab',
  kind: 'file',
  title: 'old.ts',
  filePath: OLD,
  createdAt: AT,
  messages: [],
};

export function registerFileTabWindowSuite(): void {
  describe('the file a tab shows in a window while core-daemon owns chats (CAN-9910)', () => {
    const refuse = (): Promise<object> =>
      Promise.resolve({ outcome: 'rejected', reason: 'Not here.' });
    const lose = (): Promise<object> =>
      Promise.reject(new Error('The connection was lost.'));

    it.each(['refused', 'lost'])(
      'shows the file that is saved after a pick is %s, and the pick once core-daemon says it is saved',
      async (outcome) => {
        await withOpenTabs(
          [FILE_TAB, CHAT_TAB],
          outcome === 'refused' ? refuse : lose,
          async ({ useChatStore, tab: tabNamed, reread }) => {
            useChatStore.getState().assignFileTab(FILE_TAB.id, NEW, TARGET);
            expect(tabNamed(FILE_TAB.id)?.filePath).toBe(NEW.absolutePath);
            await waitFor(() => tabNamed(FILE_TAB.id)?.filePath === OLD);
            expect(tabNamed(CHAT_TAB.id)?.title).toBe('Chat');
            await reread(
              8,
              { ...FILE_TAB, title: 'new.ts', filePath: NEW.absolutePath },
              CHAT_TAB,
            );
            expect(tabNamed(FILE_TAB.id)?.filePath).toBe(NEW.absolutePath);
          },
        );
      },
    );

    it.each(['refused', 'lost'])(
      'keeps text typed into a new file tab that is %s, until it is saved',
      async (outcome) => {
        const { createFileViewerStore } = await import('@canopy/app-state');
        const { desktopFileSessionController: files } =
          await import('../../../renderer/src/lib/file-viewer/desktop-file-session-controller');
        const saved: string[] = [];
        const onDisk = (content: string): object => ({
          workspaceLocalId: TARGET.projectId,
          worktreeLocalId: TARGET.worktreeId,
          path: 'src/new.ts',
          content,
          size: content.length,
          version: String(saved.length),
          truncated: false,
          modifiedAt: AT,
        });
        const store = createFileViewerStore({
          capabilities: { fileSystemAccess: 'read-write' },
          query: () => Promise.resolve(onDisk(saved.at(-1) ?? 'On disk.')),
          command: (_name: string, { content }: { content: string }) => {
            saved.push(content);
            return Promise.resolve(onDisk(content));
          },
          subscribe: () => (): void => undefined,
        } as unknown as Parameters<typeof createFileViewerStore>[0]);
        const detach = files.attachStore(store, {
          onSaveCommitted: () => undefined,
        });
        const reply = Promise.withResolvers<object>();
        try {
          await withOpenTabs(
            [FILE_TAB, CHAT_TAB],
            () => reply.promise,
            async ({ useChatStore, tab: tabNamed, reread }) => {
              const id = useChatStore.getState().openFileTab(NEW, TARGET) ?? '';
              try {
                const request = {
                  ...TARGET,
                  fileRootLocalId: 'root',
                  relativePath: 'src/new.ts',
                };
                const key = files.registerTab(id, request);
                await store.getState().openFile(request);
                store.getState().updateContent(key, 'My words.');
                if (outcome === 'refused') reply.resolve(await refuse());
                else reply.reject(new Error('The connection was lost.'));
                await waitFor(
                  () =>
                    useChatStore.getState().chatStateNotices[KEY] !== undefined,
                );
                await reread(8, FILE_TAB, CHAT_TAB);
                expect(tabNamed(id)?.filePath).toBe(NEW.absolutePath);
                expect(files.getSession(id)?.content).toBe('My words.');
                await expect(files.saveTab(id)).resolves.toBe(true);
                expect(saved).toEqual(['My words.']);
              } finally {
                files.releaseTab(id);
              }
            },
          );
        } finally {
          detach();
        }
      },
    );
  });
}
