import { getDataDir } from '../../lib/paths';
import { randomUUID } from 'node:crypto';
import { CanopyClientError } from '@canopy/core-client';
import {
  CanopyOperationError,
  DAEMON_LEASE_REQUIRED_MESSAGE,
} from '@canopy/core-runtime';
import {
  STORAGE_OWNERSHIP,
  type StorageOwnershipRow,
} from '@canopy/core-runtime/storage';
import * as daemonAccess from '../electron-daemon-access';
import { markUnreachable } from '../electron-daemon-connection';
import { getElectronDaemonHealth } from '../electron-daemon-health';
import {
  DAEMON_WORKTREE_RECOVERY_PLATFORMS,
  finishWorktreeRecoveryInDaemon,
  listWorktreeRecoveryInDaemon,
  resolveWorktreeRecoveryInDaemon,
  selectDaemonWorktreeRecovery,
  setAsideWorktreeRecoveryInDaemon,
} from '../../lib/daemon-worktree-recovery-route';

const daemonRecoveryOwnershipWithoutDestructiveLifecycles: readonly StorageOwnershipRow[] =
  [
    ...STORAGE_OWNERSHIP.filter(
      (row: StorageOwnershipRow) =>
        row.id !== 'archive_recovery_receipts' &&
        row.id !== 'w5_quarantined_lifecycles',
    ),
    {
      id: 'archive_recovery_receipts',
      transitionOwner: 'daemon',
      currentWriters: ['daemon'],
      schemaVersion: 1,
      backupPolicy: 'none',
    },
    {
      id: 'w5_quarantined_lifecycles',
      transitionOwner: 'daemon',
      currentWriters: ['daemon'],
      schemaVersion: 1,
      backupPolicy: 'none',
    },
  ];

const daemonRecoveryOwnership: readonly StorageOwnershipRow[] = [
  ...daemonRecoveryOwnershipWithoutDestructiveLifecycles.filter(
    (row: StorageOwnershipRow) => row.id !== 'w5_destructive_lifecycles',
  ),
  {
    id: 'w5_destructive_lifecycles',
    transitionOwner: 'daemon',
    currentWriters: ['daemon'],
    schemaVersion: 1,
    backupPolicy: 'none',
  },
];

export function registerDaemonWorktreeRecoveryRouteSuite(): void {
  describe('daemon-worktree-recovery-route (CAN-9912 Path C)', () => {
    afterEach(() => {
      jest.restoreAllMocks();
    });

    test('enables darwin/linux/win32 and withholds all writes under compiled legacy ownership', async () => {
      expect(DAEMON_WORKTREE_RECOVERY_PLATFORMS).toEqual({
        darwin: true,
        linux: true,
        win32: true,
      });
      expect(selectDaemonWorktreeRecovery()).toBe(false);
      expect(
        selectDaemonWorktreeRecovery(
          daemonRecoveryOwnershipWithoutDestructiveLifecycles,
        ),
      ).toBe(false);
      expect(selectDaemonWorktreeRecovery(daemonRecoveryOwnership)).toBe(true);

      const getConnectionsSpy = jest.spyOn(
        daemonAccess,
        'getElectronDaemonConnections',
      );
      const opId = randomUUID();
      const rev = 'a'.repeat(64);
      expect(
        await resolveWorktreeRecoveryInDaemon({
          workspaceId: 'ws-1',
          operationId: opId,
          revision: rev,
          action: 'release',
        }),
      ).toBeNull();
      expect(
        await finishWorktreeRecoveryInDaemon({
          workspaceId: 'ws-1',
          operationId: opId,
          revision: rev,
        }),
      ).toBeNull();
      expect(
        await setAsideWorktreeRecoveryInDaemon({
          workspaceId: 'ws-1',
          operationId: opId,
          revision: rev,
        }),
      ).toBeNull();
      expect(getConnectionsSpy).not.toHaveBeenCalled();
    });

    test('dispatches list, resolve, finish, and setAside on electron-main:worktree-recovery when ownership flips', async () => {
      jest.spyOn(getElectronDaemonHealth(), 'isLatched').mockReturnValue(false);
      jest
        .spyOn(daemonAccess, 'getElectronDaemonFilesContext')
        .mockResolvedValue({
          authorityId: 'local-authority',
          canonicalDataRoot: getDataDir(),
        });

      const opId = randomUUID();
      const rev = 'b'.repeat(64);
      const query = jest.fn().mockResolvedValue({
        entries: [],
        resolutions: [],
        check: 'ok',
      });
      const instruction = jest.fn((op: string): Promise<unknown> => {
        if (op === 'core.worktree.recovery.resolve') {
          return Promise.resolve({
            status: 'hold-deleted',
            operationId: opId,
          });
        }
        if (op === 'core.worktree.recovery.finish') {
          return Promise.resolve({
            status: 'finished',
            operationId: opId,
            cleanupRequired: false,
            gitCleanupPending: false,
          });
        }
        return Promise.resolve({
          status: 'set-aside',
          operationId: opId,
          quarantinedNames: ['set-aside-demo.json'],
          putBackCopies: [
            {
              originalName: `${opId}.json`,
              quarantinedName: 'set-aside-demo.json',
            },
          ],
          journalLocationLabel: '<data>/w5/destructive-lifecycles',
          quarantineLocationLabel: '<data>/w5/quarantined-lifecycles',
        });
      });

      const getConnection = jest.fn().mockResolvedValue({
        client: {
          query,
          instruction,
          signal: new AbortController().signal,
          manifest: {
            has: (kind: string, name: string): boolean =>
              kind === 'operations' &&
              name.startsWith('core.worktree.recovery.'),
          },
        },
      });
      jest
        .spyOn(daemonAccess, 'getElectronDaemonConnections')
        .mockReturnValue({ get: getConnection } as unknown as ReturnType<
          typeof daemonAccess.getElectronDaemonConnections
        >);

      // The list needs no ownership injection.
      const listRes = await listWorktreeRecoveryInDaemon({
        workspaceId: 'ws-1',
      });
      expect(query).toHaveBeenCalledWith(
        'core.worktree.recovery.list',
        { workspaceId: 'ws-1' },
        expect.anything(),
      );
      expect(listRes).toEqual({ entries: [], resolutions: [], check: 'ok' });

      const resolveRes = await resolveWorktreeRecoveryInDaemon(
        {
          workspaceId: 'ws-1',
          operationId: opId,
          revision: rev,
          action: 'delete-hold',
        },
        { ownership: daemonRecoveryOwnership },
      );
      expect(resolveRes).toEqual({ status: 'hold-deleted', operationId: opId });

      const finishRes = await finishWorktreeRecoveryInDaemon(
        { workspaceId: 'ws-1', operationId: opId, revision: rev },
        { ownership: daemonRecoveryOwnership },
      );
      expect(finishRes).toEqual({
        status: 'finished',
        operationId: opId,
        cleanupRequired: false,
        gitCleanupPending: false,
      });

      const setAsideRes = await setAsideWorktreeRecoveryInDaemon(
        { workspaceId: 'ws-1', operationId: opId, revision: rev },
        { ownership: daemonRecoveryOwnership },
      );
      expect(setAsideRes?.status).toBe('set-aside');

      expect(getConnection).toHaveBeenCalledWith(
        expect.objectContaining({
          clientInstanceId: 'electron-main:worktree-recovery',
          grants: ['core.worktree.read', 'core.worktree.write'],
        }),
        expect.any(AbortSignal),
      );
    });

    test('returns null when daemon does not advertise the operation and fails closed when latched, unreachable, or lease-lapsed', async () => {
      const opId = randomUUID();
      const rev = 'c'.repeat(64);
      const isLatchedSpy = jest
        .spyOn(getElectronDaemonHealth(), 'isLatched')
        .mockReturnValue(true);

      await expect(
        listWorktreeRecoveryInDaemon(
          { workspaceId: 'ws-1' },
          { ownership: daemonRecoveryOwnership },
        ),
      ).rejects.toThrow(CanopyOperationError);

      isLatchedSpy.mockReturnValue(false);
      jest
        .spyOn(daemonAccess, 'getElectronDaemonFilesContext')
        .mockResolvedValue({
          authorityId: 'local-authority',
          canonicalDataRoot: getDataDir(),
        });

      const unadvertisedGet = jest.fn().mockResolvedValue({
        client: {
          query: jest.fn(),
          instruction: jest.fn(),
          signal: new AbortController().signal,
          manifest: { has: () => false },
        },
      });
      jest
        .spyOn(daemonAccess, 'getElectronDaemonConnections')
        .mockReturnValue({ get: unadvertisedGet } as unknown as ReturnType<
          typeof daemonAccess.getElectronDaemonConnections
        >);
      expect(
        await listWorktreeRecoveryInDaemon(
          { workspaceId: 'ws-1' },
          { ownership: daemonRecoveryOwnership },
        ),
      ).toBeNull();

      const noteFallbackSpy = jest
        .spyOn(getElectronDaemonHealth(), 'noteFallback')
        .mockImplementation(() => undefined);
      const unreachableGet = jest
        .fn()
        .mockRejectedValue(
          markUnreachable(new Error('offline'), 'host_unavailable'),
        );
      jest
        .spyOn(daemonAccess, 'getElectronDaemonConnections')
        .mockReturnValue({ get: unreachableGet } as unknown as ReturnType<
          typeof daemonAccess.getElectronDaemonConnections
        >);
      await expect(
        setAsideWorktreeRecoveryInDaemon(
          { workspaceId: 'ws-1', operationId: opId, revision: rev },
          { ownership: daemonRecoveryOwnership },
        ),
      ).rejects.toMatchObject({ payload: { kind: 'unavailable' } });
      expect(noteFallbackSpy).toHaveBeenCalledWith(
        'worktree_reads',
        'host_unavailable',
      );

      const lapsedGet = jest.fn().mockResolvedValue({
        client: {
          query: jest.fn(),
          instruction: jest.fn().mockRejectedValue(
            new CanopyClientError({
              kind: 'not_found',
              message: DAEMON_LEASE_REQUIRED_MESSAGE,
              retry: { kind: 'never' },
            }),
          ),
          signal: new AbortController().signal,
          manifest: { has: () => true },
        },
      });
      jest
        .spyOn(daemonAccess, 'getElectronDaemonConnections')
        .mockReturnValue({ get: lapsedGet } as unknown as ReturnType<
          typeof daemonAccess.getElectronDaemonConnections
        >);
      await expect(
        finishWorktreeRecoveryInDaemon(
          { workspaceId: 'ws-1', operationId: opId, revision: rev },
          { ownership: daemonRecoveryOwnership },
        ),
      ).rejects.toMatchObject({ payload: { kind: 'unavailable' } });
    });
  });
}
