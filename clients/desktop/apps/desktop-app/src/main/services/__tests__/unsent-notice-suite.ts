import type * as WatcherDeliveryModule from '../watcher-chat-delivery';
import type { Chat } from './main-send-holds-suite';

const TARGET = {
  projectId: 'notice-project',
  worktreeId: '3f1c2d4e-5a6b-5c7d-8e9f-0a1b2c3d4e5f',
  chatId: 'notice-chat',
};
const NOTICE = {
  ...TARGET,
  userMessageId: 'batch',
  text: 'A delegate finished',
  hiddenContextText: 'Its result',
  watcherFired: { kind: 'Delegate' },
  delegationNoticeBatchId: 'batch',
};

type WithDelivery = (
  run: (
    chat: Chat,
    delivery: typeof WatcherDeliveryModule,
  ) => Promise<void> | void,
) => Promise<void>;

export function registerUnsentNoticeSuite(withDelivery: WithDelivery): void {
  describe("CAN-9908: a delegate's result the chat's agent did not get", () => {
    it('after a restart, counts as delivered on a claimed turn only when the agent worked on it', async () => {
      await withDelivery(async (chat, delivery) => {
        const message = (id: string, role: string): object => ({
          id,
          role,
          blocks: [{ type: 'text', text: 'Text' }],
          timestamp: 1,
        });
        const own = message('batch', 'user');
        const answer = message('answer', 'assistant');
        const deliver = (tail: () => Promise<unknown>): Promise<unknown> => {
          chat.taken = [];
          chat.tail = tail;
          return delivery.deliverGeneratedWatcherMessageToChat(NOTICE);
        };
        chat.claimedBefore = true;
        for (const rows of [[own], [own, message('later', 'user'), answer]])
          await expect(
            deliver(() => Promise.resolve(rows)),
          ).rejects.toMatchObject({ outcome: 'unconfirmed' });
        await expect(
          deliver(() => Promise.reject(new Error('offline'))),
        ).rejects.toMatchObject({ outcome: 'held' });
        await expect(
          deliver(() => Promise.resolve([own, answer])),
        ).resolves.toBe('already_delivered');
      });
    });

    it.each([
      [{ claimed: false, stopped: false }, 'not_sent'],
      [{ claimed: true, stopped: false }, 'unconfirmed'],
      [{ claimed: false, stopped: false, maybeSent: true }, 'unconfirmed'],
    ])('names a turn that ended %j as %s', async (unsent, outcome) => {
      await withDelivery(async (chat, delivery) => {
        chat.send = (): Promise<never> => {
          chat.unsent = unsent;
          return Promise.reject(new Error('The agent did not start.'));
        };
        await expect(
          delivery.deliverGeneratedWatcherMessageToChat(NOTICE),
        ).rejects.toMatchObject({ outcome });
      });
    });
  });
}
