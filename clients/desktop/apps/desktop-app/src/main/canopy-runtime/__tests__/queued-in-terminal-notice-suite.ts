import type { ChatQueueUpdatedEvent } from '@canopy/desktop-shared/types';
import { createQueuedInTerminalNotice } from '../queued-in-terminal-notice';

const CHAT = {
  projectId: 'project-1',
  worktreeId: 'worktree-1',
  chatId: 'chat-1',
} as const;
type Row = ChatQueueUpdatedEvent['queue'][number];

const queueOf = (
  rows: Readonly<Record<string, Row['waitingReason']>>,
  chatId: string = CHAT.chatId,
): ChatQueueUpdatedEvent => ({
  ...CHAT,
  chatId,
  queue: Object.entries(rows).map(
    ([id, waitingReason]) =>
      ({ id, ...(waitingReason && { waitingReason }) }) as Row,
  ),
});

export function registerQueuedInTerminalNoticeSuite(): void {
  describe("CAN-9909: telling the person that a queued message waits for Claude's terminal", () => {
    beforeEach(() => {
      jest.useFakeTimers();
    });
    afterEach(() => {
      jest.useRealTimers();
    });
    const opened = (): {
      readonly note: (event: ChatQueueUpdatedEvent) => void;
      readonly tell: jest.Mock<Promise<void>, [object]>;
    } => {
      const tell = jest
        .fn<Promise<void>, [object]>()
        .mockResolvedValue(undefined);
      return { note: createQueuedInTerminalNotice({ tell }), tell };
    };

    it('tells once for a message that keeps waiting, also while it is tried again', async () => {
      const { note, tell } = opened();
      note(queueOf({ first: 'terminal_view', second: undefined }));
      await jest.advanceTimersByTimeAsync(1_000);
      note(queueOf({ second: undefined }));
      note(queueOf({ first: 'terminal_view', second: undefined }));
      await jest.advanceTimersByTimeAsync(2_000);
      expect(tell).not.toHaveBeenCalled();
      await jest.advanceTimersByTimeAsync(1_000);
      expect(tell.mock.calls).toEqual([[CHAT]]);
      note(queueOf({ first: 'terminal_view' }));
      await jest.advanceTimersByTimeAsync(60_000);
      expect(tell).toHaveBeenCalledTimes(1);
      note(queueOf({ second: 'terminal_view' }));
      await jest.advanceTimersByTimeAsync(4_000);
      expect(tell).toHaveBeenCalledTimes(2);
    });

    it('says nothing for a message that ran in time, or that waits for something else', async () => {
      const { note, tell } = opened();
      note(queueOf({ first: 'terminal_view' }));
      note(queueOf({}));
      note(queueOf({ other: 'terminal_turn' }, 'chat-2'));
      note(queueOf({ other: 'desktop_app' }, 'chat-3'));
      await jest.advanceTimersByTimeAsync(60_000);
      expect(tell).not.toHaveBeenCalled();
    });

    it('tries again when the notice could not be shown', async () => {
      const { note, tell } = opened();
      tell.mockRejectedValueOnce(new Error('No window.'));
      note(queueOf({ first: 'terminal_view' }));
      await jest.advanceTimersByTimeAsync(4_000);
      note(queueOf({ first: 'terminal_view' }));
      await jest.advanceTimersByTimeAsync(4_000);
      expect(tell).toHaveBeenCalledTimes(2);
    });
  });
}
