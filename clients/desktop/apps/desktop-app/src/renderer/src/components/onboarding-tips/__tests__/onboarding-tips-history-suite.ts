import { createOnboardingTipsStore } from '@canopy/app-state';
import { CLIENT_STORE_DISPOSE } from '@canopy/app-state/client-store-lifecycle';
import { IPC_CHANNELS } from '@canopy/desktop-shared/types';
import { ipcCanopyClient } from '@/client/ipc-canopy-client';

// CAN-9912: opening an empty worktree chat asks for every chat to tell whether
// the person has used worktree chats. A full row carries about 115 KB of model
// catalog. Registered from a jsdom golden that hosts suites: the jest golden
// layer is at its cap.
export function registerOnboardingTipsHistorySuite(): void {
  describe('the worktree tip checks chat history without model catalogs (CAN-9912)', () => {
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

    it.each<[string, Record<string, unknown>, 'used' | 'fresh']>([
      ['a counted chat', { messageCount: 2 }, 'used'],
      ['an uncounted reply', { lastMessageRole: 'assistant' }, 'used'],
      ['only the open, empty chat', { messageCount: 0 }, 'fresh'],
    ])('with %s', async (_name, facts, history) => {
      let snapshotArgs: unknown;
      invoke.mockImplementation((channel, args) => {
        if (channel === IPC_CHANNELS.desktopSessionSnapshot) {
          snapshotArgs = args;
          return Promise.resolve({
            chatSummaries: [
              {
                scope: 'worktree',
                chatId: 'open',
                workspaceLocalId: 'code',
                worktreeLocalId: 'tree',
                ...facts,
              },
            ],
          });
        }
        return Promise.resolve({ dismissed: {}, onboardingTipsDismissed: {} });
      });
      const store = createOnboardingTipsStore(ipcCanopyClient);
      try {
        const chat = {
          workspaceLocalId: 'code',
          worktreeLocalId: 'tree',
          chatId: 'open',
        };
        store.getState().load();
        store.getState().arrive('composer', ['worktree-chat'], {
          key: 'open',
          worktreeChat: { ...chat, transcript: 'empty', newlyCreated: true },
        });
        await new Promise((resolve) => setTimeout(resolve, 0));
        store.getState().arrive('composer', ['worktree-chat'], {
          key: 'open',
          worktreeChat: { ...chat, transcript: 'empty', newlyCreated: true },
        });
        await new Promise((resolve) => setTimeout(resolve, 0));
        expect(snapshotArgs).toEqual({
          includeChatSummaries: true,
          compactChats: true,
        });
        expect(store.getState().worktreeHistory).toBe(history);
      } finally {
        store[CLIENT_STORE_DISPOSE]?.();
      }
    });
  });
}
