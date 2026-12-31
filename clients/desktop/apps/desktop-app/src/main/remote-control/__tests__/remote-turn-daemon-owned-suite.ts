import { dispatchScopedBrowserAction } from '../../canopy-tools/worktree-actions';
import * as remoteTurn from '../host/remote-turn';

const CHAT = { projectId: 'proj-1', worktreeId: 'wt-1', chatId: 'chat-1' };

export function registerRemoteTurnDaemonOwnedSuite(): void {
  describe("another computer's turn once the daemon owns chats (CAN-9910)", () => {
    afterEach(() => {
      jest.restoreAllMocks();
    });

    it.each([
      ['remote', /other computer/],
      ['unknown', /Try again/],
    ] as const)(
      "never opens this computer's browser for a turn that is %s",
      async (origin, told) => {
        const read = jest
          .spyOn(remoteTurn, 'readTurnOrigin')
          .mockResolvedValue(origin);
        const act = (): ReturnType<typeof dispatchScopedBrowserAction> =>
          dispatchScopedBrowserAction(
            { action: { type: 'browser.tab.list' } } as never,
            CHAT as never,
          );
        const { error } = await act();
        expect(error).toMatchObject({ code: 'surface_unavailable' });
        expect(error?.message).toMatch(told);
        read.mockResolvedValue('local');
        await expect(act()).rejects.toThrow('Browser service');
      },
    );
  });
}
