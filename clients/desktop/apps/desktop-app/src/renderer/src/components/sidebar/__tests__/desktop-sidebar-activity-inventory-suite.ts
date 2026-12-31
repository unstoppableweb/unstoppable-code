import { buildSidebarActivitySnapshot } from '@canopy/app-state';
import { ipcCanopyClient } from '@/client/ipc-canopy-client';
import { loadDesktopSidebarActivityInventory } from '../desktopSidebarActivityMode';

// CAN-9912: Activity loads every chat at once, and a full row carries about
// 115 KB of model catalog, with no cap on the chats. Registered from a jsdom
// golden that hosts suites: the jest golden layer is at its cap.
export function registerDesktopSidebarActivityInventorySuite(): void {
  describe('Activity mode loads chats without their model catalogs (CAN-9912)', () => {
    let previous: PropertyDescriptor | undefined;
    const invoke = jest.fn<Promise<unknown>, [string, ...unknown[]]>();

    beforeEach(() => {
      previous = Object.getOwnPropertyDescriptor(
        window,
        'canopyClientTransport',
      );
      Object.defineProperty(window, 'canopyClientTransport', {
        configurable: true,
        value: {
          invoke,
          send: jest.fn(),
          on: (): (() => void) => () => undefined,
        },
      });
    });
    afterEach(() => {
      invoke.mockReset();
      if (previous)
        Object.defineProperty(window, 'canopyClientTransport', previous);
      else Reflect.deleteProperty(window, 'canopyClientTransport');
    });

    it('asks for compact rows and still lists every chat', async () => {
      const catalog = [{ id: 'model-a', label: 'Model A' }];
      // Main's answer: only a compact request leaves the capability details out.
      invoke.mockImplementation((_channel, args) => {
        const compact =
          typeof args === 'object' &&
          args !== null &&
          Reflect.get(args, 'compactChats') === true;
        const details = compact
          ? {}
          : {
              availableModels: catalog,
              providerAvailability: { claude: true },
              pluginSelectionsDetail: [],
              claudeConnectorAvailability: {},
              inputDelivery: {},
            };
        return Promise.resolve({
          workspaces: [
            { localId: 'code', name: 'Code', type: 'single-repo', repos: [] },
          ],
          worktrees: [
            { localId: 'tree', workspaceLocalId: 'code', branch: 'main' },
          ],
          standaloneChats: [],
          chatSummaries: [
            {
              localId: 'read-reply',
              chatId: 'read-reply',
              scope: 'worktree',
              workspaceLocalId: 'code',
              worktreeLocalId: 'tree',
              title: 'Waiting for me',
              lastMessageRole: 'assistant',
              lastMessageAt: '2026-12-22T10:00:00.000Z',
              ...details,
            },
            {
              localId: 'new-reply',
              chatId: 'new-reply',
              scope: 'worktree',
              workspaceLocalId: 'code',
              worktreeLocalId: 'tree',
              title: 'New reply',
              hasUnread: true,
              ...details,
            },
          ],
        });
      });

      const { inventory, unreadKeys, draftKeys } =
        await loadDesktopSidebarActivityInventory(ipcCanopyClient);

      expect(invoke).toHaveBeenCalledTimes(1);
      expect(JSON.stringify(inventory)).not.toContain('Model A');
      const activity = buildSidebarActivitySnapshot({
        inventory,
        unreadKeys,
        draftKeys,
      });
      expect(activity.unread.map(({ title }) => title)).toEqual(['New reply']);
      expect(activity.unreplied).toEqual([
        expect.objectContaining({
          chatId: 'read-reply',
          title: 'Waiting for me',
          branchLabel: 'main',
          recencyAt: Date.parse('2026-12-22T10:00:00.000Z'),
        }),
      ]);
    });
  });
}
