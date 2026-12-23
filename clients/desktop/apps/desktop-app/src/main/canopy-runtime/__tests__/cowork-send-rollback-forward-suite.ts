import { CanopyClientError } from '@canopy/core-client';
import type { CoworkUnstartedSend } from '@canopy/protocol/canopy-core';
import * as migrationMap from '../../lib/cowork-migration-map';
import * as workEntries from '../../lib/cowork-work-entries';
import * as sidebarGroups from '../../lib/sidebar-item-groups';
import * as daemonAccess from '../electron-daemon-access';
import { markUnreachable } from '../electron-daemon-connection';
import * as daemonHealth from '../electron-daemon-health';
import {
  DAEMON_COWORK_SEND_ROLLBACK_PLATFORMS,
  rollbackCoworkSendInDaemon,
} from '../daemon-cowork-rollback-route';
import { createCoworkFolderAdapter } from '../cowork-folder-adapter';

/*
 * CAN-9912 L6 (stacked on CAN-6995 #12932): Electron main forwards
 * `core.workspace.cowork.send.rollback` to core-daemon on macOS, Linux and
 * Windows (`win32: true`), signals local Work Entry & sidebar refreshes when
 * `entryCreatedAt` is present, and fails closed with no in-process writes.
 */

const OPERATION = 'core.workspace.cowork.send.rollback';
const UNAVAILABLE = {
  payload: { kind: 'unavailable', retry: { kind: 'same_request' } },
};

const PARAMS_WITH_ENTRY: CoworkUnstartedSend = {
  workspaceId: 'legacy-ws-1',
  worktreeId: 'entry-1',
  chatId: 'chat-1',
  userMessageId: 'msg-1',
  entryCreatedAt: '2026-12-19T12:00:00.000Z',
};

const PARAMS_NO_ENTRY: CoworkUnstartedSend = {
  workspaceId: 'ws-1',
  worktreeId: 'entry-1',
  chatId: 'chat-1',
  userMessageId: 'msg-1',
};

export function registerCoworkSendRollbackForwardSuite(): void {
  describe('core.workspace.cowork.send.rollback forwards to core-daemon only (CAN-9912 L6)', () => {
    let latched = false;
    let advertised = true;
    let sessionSignal = new AbortController();
    const noteFallback = jest.fn();
    const setConsumerEnabled = jest.fn();
    const instruction = jest.fn<Promise<unknown>, [string, unknown]>();
    const connect = jest.fn<Promise<{ client: unknown }>, [unknown, unknown]>();
    const notifyList = jest.fn();
    const publishGroups = jest.fn();
    const spies: jest.SpyInstance[] = [];

    beforeEach(() => {
      latched = false;
      advertised = true;
      sessionSignal = new AbortController();
      noteFallback.mockReset();
      setConsumerEnabled.mockReset();
      instruction.mockReset().mockResolvedValue(undefined);
      notifyList.mockReset();
      publishGroups.mockReset();
      connect.mockReset().mockImplementation(() =>
        Promise.resolve({
          client: {
            instruction: (operation: string, params: unknown) =>
              instruction(operation, params),
            manifest: {
              has: (kind: string, operation: string): boolean =>
                advertised && kind === 'operations' && operation === OPERATION,
            },
            signal: sessionSignal.signal,
          },
        }),
      );

      spies.push(
        jest.spyOn(daemonHealth, 'getElectronDaemonHealth').mockReturnValue({
          isLatched: () => latched,
          noteFallback,
          setConsumerEnabled,
        } as unknown as ReturnType<
          typeof daemonHealth.getElectronDaemonHealth
        >),
        jest
          .spyOn(daemonAccess, 'getElectronDaemonFilesContext')
          .mockResolvedValue({
            authorityId: 'daemon-auth',
          } as unknown as Awaited<
            ReturnType<typeof daemonAccess.getElectronDaemonFilesContext>
          >),
        jest
          .spyOn(daemonAccess, 'getElectronDaemonConnections')
          .mockReturnValue({
            get: (caller: unknown, signal: unknown) => connect(caller, signal),
          } as unknown as ReturnType<
            typeof daemonAccess.getElectronDaemonConnections
          >),
        jest
          .spyOn(migrationMap, 'resolveCoworkWorkspaceId')
          .mockImplementation((id) =>
            id === 'legacy-ws-1' ? 'ws-resolved' : id,
          ),
        jest
          .spyOn(workEntries, 'notifyWorkEntryListChanged')
          .mockImplementation(notifyList),
        jest
          .spyOn(sidebarGroups, 'publishSidebarItemGroupsChangedElsewhere')
          .mockImplementation(publishGroups),
      );
    });

    afterEach(() => {
      while (spies.length > 0) spies.pop()?.mockRestore();
    });

    it('selects macOS, Linux and Windows (win32: true)', () => {
      expect(DAEMON_COWORK_SEND_ROLLBACK_PLATFORMS).toEqual({
        darwin: true,
        linux: true,
        win32: true,
      });
    });

    it('forwards with entryCreatedAt and refreshes resolved Work Entry and sidebar listeners', async () => {
      await expect(
        rollbackCoworkSendInDaemon(PARAMS_WITH_ENTRY),
      ).resolves.toBeUndefined();
      expect(instruction).toHaveBeenCalledWith(OPERATION, PARAMS_WITH_ENTRY);
      expect(publishGroups).toHaveBeenCalledWith('ws-resolved');
      expect(notifyList).toHaveBeenCalledWith('ws-resolved');
    });

    it('skips Work Entry refresh when entryCreatedAt is omitted', async () => {
      await expect(
        rollbackCoworkSendInDaemon(PARAMS_NO_ENTRY),
      ).resolves.toBeUndefined();
      expect(instruction).toHaveBeenCalledWith(OPERATION, PARAMS_NO_ENTRY);
      expect(publishGroups).not.toHaveBeenCalled();
      expect(notifyList).not.toHaveBeenCalled();
    });

    it('passes definite daemon refusals through unchanged without refreshing Work Entries', async () => {
      instruction.mockRejectedValue(
        new CanopyClientError({
          kind: 'not_found',
          message: 'Chat project not found',
          retry: { kind: 'never' },
        }),
      );
      await expect(
        rollbackCoworkSendInDaemon(PARAMS_WITH_ENTRY),
      ).rejects.toMatchObject({
        payload: {
          kind: 'not_found',
          message: 'Chat project not found',
          retry: { kind: 'never' },
        },
      });
      expect(publishGroups).not.toHaveBeenCalled();
      expect(notifyList).not.toHaveBeenCalled();
    });

    it('refreshes Work Entry listeners when the session disconnects mid-instruction after send', async () => {
      instruction.mockImplementation(() => {
        sessionSignal.abort();
        return Promise.reject(new Error('socket closed'));
      });
      await expect(
        rollbackCoworkSendInDaemon(PARAMS_WITH_ENTRY),
      ).rejects.toMatchObject(UNAVAILABLE);
      expect(noteFallback).toHaveBeenCalledWith(
        'worktree_settings',
        'connection_lost',
      );
      expect(publishGroups).toHaveBeenCalledWith('ws-resolved');
      expect(notifyList).toHaveBeenCalledWith('ws-resolved');
    });

    it('fails closed as unavailable when latched, unreachable, unadvertised, or lease-lapsed', async () => {
      latched = true;
      await expect(
        rollbackCoworkSendInDaemon(PARAMS_WITH_ENTRY),
      ).rejects.toMatchObject(UNAVAILABLE);
      expect(connect).not.toHaveBeenCalled();

      latched = false;
      advertised = false;
      await expect(
        rollbackCoworkSendInDaemon(PARAMS_WITH_ENTRY),
      ).rejects.toMatchObject(UNAVAILABLE);
      expect(instruction).not.toHaveBeenCalled();

      advertised = true;
      connect.mockRejectedValueOnce(
        markUnreachable(new Error('socket gone'), 'connect_timeout'),
      );
      await expect(
        rollbackCoworkSendInDaemon(PARAMS_WITH_ENTRY),
      ).rejects.toMatchObject(UNAVAILABLE);

      instruction.mockRejectedValueOnce(
        new CanopyClientError({
          kind: 'not_found',
          message:
            'This operation requires a live client lease on this connection.',
          retry: { kind: 'never' },
        }),
      );
      await expect(
        rollbackCoworkSendInDaemon(PARAMS_WITH_ENTRY),
      ).rejects.toMatchObject(UNAVAILABLE);
    });

    it("main's cowork-folder-adapter delegates rollback to core-daemon with no in-process write", async () => {
      const adapter = createCoworkFolderAdapter();
      await expect(
        adapter[OPERATION](PARAMS_WITH_ENTRY),
      ).resolves.toBeUndefined();
      expect(instruction).toHaveBeenCalledWith(OPERATION, PARAMS_WITH_ENTRY);
    });
  });
}
