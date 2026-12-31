import { CanopyClientError } from '@canopy/core-client';
import {
  CanopyOperationError,
  DAEMON_LEASE_REQUIRED_MESSAGE,
} from '@canopy/core-runtime';
import {
  STORAGE_OWNERSHIP,
  type StorageOwnershipRow,
} from '@canopy/core-runtime/storage';
import * as daemonAccess from '../../canopy-runtime/electron-daemon-access';
import { markUnreachable } from '../../canopy-runtime/electron-daemon-connection';
import { getElectronDaemonHealth } from '../../canopy-runtime/electron-daemon-health';
import { INTERFACE_RELAY_ALLOWLIST } from '../../canopy-runtime/renderer-relay/interface-allowlist.generated';
import {
  isAdminMethod,
  relayAllows,
} from '../../canopy-runtime/renderer-relay/surface-allowlist';
import {
  createWorkEntryOnDaemon,
  DAEMON_WORK_ENTRY_LIFECYCLE_PLATFORMS,
  deleteWorkEntryOnDaemon,
  selectDaemonWorkEntryLifecycle,
  updateWorkEntryLifecycleOnDaemon,
} from '../daemon-work-entry-lifecycle-route';

const daemonWorkEntriesOwnership: readonly StorageOwnershipRow[] = [
  ...STORAGE_OWNERSHIP.filter((row) => row.id !== 'work_entries'),
  {
    id: 'work_entries',
    transitionOwner: 'daemon',
    currentWriters: ['daemon'],
    schemaVersion: 1,
    backupPolicy: 'required_before_flip',
  },
];

export function registerWorkEntryLifecycleDaemonRouteSuite(): void {
  describe('daemon-work-entry-lifecycle-route (CAN-9912 Path C)', () => {
    afterEach(() => {
      jest.restoreAllMocks();
    });

    test('enables win32/darwin/linux platforms and stays unselected under compiled legacy ownership', async () => {
      expect(DAEMON_WORK_ENTRY_LIFECYCLE_PLATFORMS).toEqual({
        darwin: true,
        linux: true,
        win32: true,
      });
      for (const mode of Object.values(INTERFACE_RELAY_ALLOWLIST)) {
        for (const kind of Object.values(mode)) {
          expect(kind).not.toContain('core.workEntry.create');
          expect(kind).not.toContain('core.workEntry.delete');
        }
      }
      for (const op of ['core.workEntry.create', 'core.workEntry.delete']) {
        expect(isAdminMethod(op)).toBe(true);
        expect(relayAllows('main', 'instruction', op, 'authority')).toBe(false);
        expect(relayAllows('app-advisor', 'instruction', op, 'authority')).toBe(
          false,
        );
      }
      expect(selectDaemonWorkEntryLifecycle()).toBe(false);
      expect(selectDaemonWorkEntryLifecycle(daemonWorkEntriesOwnership)).toBe(
        true,
      );

      const getConnectionsSpy = jest.spyOn(
        daemonAccess,
        'getElectronDaemonConnections',
      );
      expect(
        await createWorkEntryOnDaemon({ workspaceId: 'ws-cowork' }),
      ).toBeNull();
      expect(
        await updateWorkEntryLifecycleOnDaemon({
          workspaceId: 'ws-cowork',
          entryId: 'entry-1',
          title: 'Renamed',
        }),
      ).toBeNull();
      expect(
        await deleteWorkEntryOnDaemon({
          workspaceId: 'ws-cowork',
          entryId: 'entry-1',
        }),
      ).toBeNull();
      expect(getConnectionsSpy).not.toHaveBeenCalled();
    });

    test('dispatches create, full update, and delete on electron-main:work-entry-lifecycle with core.workEntry.write', async () => {
      jest.spyOn(getElectronDaemonHealth(), 'isLatched').mockReturnValue(false);
      const instruction = jest.fn((op: string): Promise<unknown> => {
        if (op === 'core.workEntry.create') {
          return Promise.resolve({
            entryId: 'entry-new',
            createdAt: '2026-12-19T16:00:00.000Z',
            reusedExistingEmpty: false,
            revision: 'wer1-abc123',
          });
        }
        if (op === 'core.workEntry.update') {
          return Promise.resolve({ updated: true });
        }
        return Promise.resolve({ browserCleanupPending: false });
      });
      const advertised = new Set<string>([
        'core.workEntry.create',
        'core.workEntry.update',
        'core.workEntry.delete',
      ]);
      const getConn = jest.fn(() =>
        Promise.resolve({
          client: {
            manifest: {
              has: (_kind: string, op: string): boolean => advertised.has(op),
            },
            signal: new AbortController().signal,
            instruction,
          },
        }),
      );
      jest
        .spyOn(daemonAccess, 'getElectronDaemonFilesContext')
        .mockResolvedValue({
          authorityId: 'auth-test',
          rootId: 'root-test',
        } as unknown as Awaited<
          ReturnType<typeof daemonAccess.getElectronDaemonFilesContext>
        >);
      jest
        .spyOn(daemonAccess, 'getElectronDaemonConnections')
        .mockReturnValue({ get: getConn } as unknown as ReturnType<
          typeof daemonAccess.getElectronDaemonConnections
        >);

      const created = await createWorkEntryOnDaemon({
        workspaceId: 'ws-cowork',
        title: 'Draft',
        idempotencyKey: 'k-create',
        ownership: daemonWorkEntriesOwnership,
      });
      expect(created).toEqual({
        entryId: 'entry-new',
        createdAt: '2026-12-19T16:00:00.000Z',
        reusedExistingEmpty: false,
        revision: 'wer1-abc123',
      });
      expect(getConn).toHaveBeenCalledWith(
        expect.objectContaining({
          clientInstanceId: 'electron-main:work-entry-lifecycle',
          grants: ['core.workEntry.write'],
        }),
        expect.any(AbortSignal),
      );

      const updated = await updateWorkEntryLifecycleOnDaemon({
        workspaceId: 'ws-cowork',
        entryId: 'entry-new',
        title: 'Renamed',
        status: 'done',
        idempotencyKey: 'k-update',
        ownership: daemonWorkEntriesOwnership,
      });
      expect(updated).toEqual({ updated: true });

      const deleted = await deleteWorkEntryOnDaemon({
        workspaceId: 'ws-cowork',
        entryId: 'entry-new',
        lockAfterArchive: true,
        idempotencyKey: 'k-delete',
        ownership: daemonWorkEntriesOwnership,
      });
      expect(deleted).toEqual({ browserCleanupPending: false });

      // Unadvertised operation returns null cleanly.
      advertised.delete('core.workEntry.delete');
      expect(
        await deleteWorkEntryOnDaemon({
          workspaceId: 'ws-cowork',
          entryId: 'entry-new',
          ownership: daemonWorkEntriesOwnership,
        }),
      ).toBeNull();
    });

    test('fails closed on unreachable daemon, lapsed lease, and latched health', async () => {
      const isLatchedSpy = jest
        .spyOn(getElectronDaemonHealth(), 'isLatched')
        .mockReturnValue(false);
      jest
        .spyOn(daemonAccess, 'getElectronDaemonFilesContext')
        .mockResolvedValue({
          authorityId: 'auth-test',
          rootId: 'root-test',
        } as unknown as Awaited<
          ReturnType<typeof daemonAccess.getElectronDaemonFilesContext>
        >);
      const getConn = jest.fn(
        (): Promise<never> =>
          Promise.reject(
            markUnreachable(new Error('socket gone'), 'connection_lost'),
          ),
      );
      jest
        .spyOn(daemonAccess, 'getElectronDaemonConnections')
        .mockReturnValue({ get: getConn } as unknown as ReturnType<
          typeof daemonAccess.getElectronDaemonConnections
        >);

      await expect(
        createWorkEntryOnDaemon({
          workspaceId: 'ws-cowork',
          ownership: daemonWorkEntriesOwnership,
        }),
      ).rejects.toMatchObject({
        payload: { kind: 'unavailable', retry: { kind: 'same_request' } },
      });

      // Lapsed lease fails closed as unavailable.
      getConn.mockResolvedValueOnce({
        client: {
          manifest: { has: () => true },
          signal: new AbortController().signal,
          instruction: jest.fn(
            (): Promise<never> =>
              Promise.reject(
                new CanopyClientError({
                  kind: 'not_found',
                  message: DAEMON_LEASE_REQUIRED_MESSAGE,
                  retry: { kind: 'never' },
                }),
              ),
          ),
        },
      } as never);
      await expect(
        deleteWorkEntryOnDaemon({
          workspaceId: 'ws-cowork',
          entryId: 'entry-1',
          ownership: daemonWorkEntriesOwnership,
        }),
      ).rejects.toBeInstanceOf(CanopyOperationError);

      // Latched health refuses without touching connections.
      isLatchedSpy.mockReturnValue(true);
      await expect(
        updateWorkEntryLifecycleOnDaemon({
          workspaceId: 'ws-cowork',
          entryId: 'entry-1',
          title: 'Latched',
          ownership: daemonWorkEntriesOwnership,
        }),
      ).rejects.toMatchObject({
        payload: { kind: 'unavailable', retry: { kind: 'same_request' } },
      });
    });
  });
}
