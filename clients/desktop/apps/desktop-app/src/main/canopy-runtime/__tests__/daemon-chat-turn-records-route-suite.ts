import { canopyUnavailableError } from '@canopy/core-runtime';
import type { CanopyCallerDescriptor } from '@canopy/protocol/canopy-core';
import { deliverLocalTurnRecord } from '../daemon-chat-events-route';
import { withPageTurnRecords } from '../daemon-chat-turn-records-route';

const CHAT = { projectId: 'proj-1', worktreeId: 'wt-1', chatId: 'chat-1' };
const WINDOW: CanopyCallerDescriptor = {
  principalId: 'local-desktop-user',
  clientInstanceId: 'electron-web-contents:7',
  authorityId: 'local-desktop',
  interfaceKind: 'desktop',
  grants: ['core.chat.read', 'core.chat.write'],
};

export function registerDaemonChatTurnRecordsRouteSuite(): void {
  describe('changed files in the window for a daemon-owned chat (CAN-9908)', () => {
    it("shows changed files in this computer's window only, and never takes a failed read for no changes", async () => {
      const page = {
        view: 'turns',
        messages: [{ id: 'm-1', role: 'user', timestamp: 1, blocks: [] }],
        totalMessages: 1,
        transcriptRevision: 1,
      } as unknown as Parameters<typeof withPageTurnRecords>[0];
      const read = jest.fn(() => Promise.reject(canopyUnavailableError()));
      const warn = jest.fn();
      const options = {
        route: (): 'daemon' => 'daemon',
        platform: (): 'linux' => 'linux',
        warn,
        read,
      };
      const paired = {
        ...WINDOW,
        principalId: 'remote-device:device-1',
        clientInstanceId: 'remote-bridge:9',
      };
      expect(await withPageTurnRecords(page, CHAT, paired, options)).toBe(page);
      expect(read).not.toHaveBeenCalled();
      const failed = await withPageTurnRecords(page, CHAT, WINDOW, options);
      expect(failed).not.toHaveProperty('turnDiffs');
      expect(warn).toHaveBeenCalledTimes(1);
      const sent: number[] = [];
      const windowOf = (id: number): object => ({
        isDestroyed: () => false,
        webContents: {
          id,
          isDestroyed: () => false,
          send: () => sent.push(id),
        },
      });
      deliverLocalTurnRecord(
        [windowOf(1), windowOf(2)] as never,
        { ...CHAT, data: { type: 'turn_diff' } } as never,
        ({ id }) => id === 2,
      );
      expect(sent).toEqual([1]);
    });
  });
}
