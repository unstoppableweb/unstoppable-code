// CAN-9912: desktop daemon-access client coverage for archived container writes
// (`core.archive.container.update` and `core.archive.container.restore`).
// Unwired from ipc/archived-containers.ts while #14621 and the
// archived_containers single-writer flip remain pending.
import type * as CoreRuntime from '@canopy/core-runtime';
import type * as CoreRuntimeStorage from '@canopy/core-runtime/storage';
import type * as DaemonArchiveWriteRoute from '../lib/daemon-archive-write-route';
import type * as ElectronDaemonConnection from '../canopy-runtime/electron-daemon-connection';

const WORKSPACE = 'ws-archive-route';
const ARCHIVE_ID = 'arch-route-1';

const mockGet = jest.fn<Promise<{ client: unknown }>, [unknown, unknown]>();
const mockNoteFallback = jest.fn();
let mockLatched = false;
let mockPlatform = 'darwin';

function emptyModule(): Record<string, never> {
  return {};
}

function forgetDoMock(modulePath: string): void {
  jest.doMock(modulePath, emptyModule);
  jest.dontMock(modulePath);
}

const MOCKED = [
  '../canopy-runtime/electron-daemon-access',
  '../canopy-runtime/electron-daemon-health',
  '@canopy/core-platform',
] as const;

export function registerArchiveWritesDaemonRouteSuite(): void {
  describe('daemon-archive-write-route client (CAN-9912)', () => {
    let CanopyOperationError: typeof CoreRuntime.CanopyOperationError;
    let DAEMON_LEASE_REQUIRED_MESSAGE: string;
    let STORAGE_OWNERSHIP: typeof CoreRuntimeStorage.STORAGE_OWNERSHIP;
    let route: typeof DaemonArchiveWriteRoute;
    let markUnreachable: typeof ElectronDaemonConnection.markUnreachable;
    let daemonArchiveRows: readonly CoreRuntimeStorage.StorageOwnershipRow[];

    beforeEach(async () => {
      mockGet.mockReset();
      mockNoteFallback.mockReset();
      mockLatched = false;
      mockPlatform = 'darwin';
      await jest.isolateModulesAsync(async () => {
        jest.doMock('../canopy-runtime/electron-daemon-access', () => ({
          getElectronDaemonConnections: (): unknown => ({
            get: (caller: unknown, signal: unknown) => mockGet(caller, signal),
          }),
          getElectronDaemonFilesContext: (): Promise<unknown> =>
            Promise.resolve({
              authorityId: 'local',
              canonicalDataRoot: '/tmp',
            }),
        }));
        jest.doMock('../canopy-runtime/electron-daemon-health', () => ({
          getElectronDaemonHealth: (): unknown => ({
            setConsumerEnabled: (): void => undefined,
            isLatched: (): boolean => mockLatched,
            noteFallback: (...args: unknown[]): void => {
              mockNoteFallback(...args);
            },
          }),
        }));
        jest.doMock('@canopy/core-platform', () => ({
          ...jest.requireActual<Record<string, unknown>>(
            '@canopy/core-platform',
          ),
          hostPlatformOperatingSystem: (): string => mockPlatform,
        }));
        ({ CanopyOperationError, DAEMON_LEASE_REQUIRED_MESSAGE } =
          await import('@canopy/core-runtime'));
        ({ STORAGE_OWNERSHIP } = await import('@canopy/core-runtime/storage'));
        ({ markUnreachable } =
          await import('../canopy-runtime/electron-daemon-connection'));
        route = await import('../lib/daemon-archive-write-route');
      });
      daemonArchiveRows = [
        ...STORAGE_OWNERSHIP.filter((row) => row.id !== 'archived_containers'),
        {
          id: 'archived_containers',
          transitionOwner: 'daemon',
          currentWriters: ['daemon'],
          schemaVersion: 1,
          backupPolicy: 'required_before_flip',
        },
      ];
    });

    afterEach(() => {
      for (const modulePath of MOCKED) forgetDoMock(modulePath);
    });

    it('enables darwin, linux and win32 platforms but stays unselected under legacy STORAGE_OWNERSHIP', () => {
      expect(route.DAEMON_ARCHIVE_WRITE_PLATFORMS).toEqual({
        darwin: true,
        linux: true,
        win32: true,
      });
      for (const platform of ['darwin', 'linux', 'win32']) {
        mockPlatform = platform;
        expect(route.selectDaemonArchiveWrite()).toBe(false);
        expect(route.selectDaemonArchiveWrite(daemonArchiveRows)).toBe(true);
      }
    });

    it('returns null without acquiring a session while archived_containers is legacy or for non-project folders', async () => {
      await expect(
        route.updateArchivedContainerLockInDaemon({
          workspaceId: WORKSPACE,
          archiveId: ARCHIVE_ID,
          locked: true,
        }),
      ).resolves.toBeNull();
      await expect(
        route.restoreArchivedContainerInDaemon({
          workspaceId: WORKSPACE,
          archiveId: ARCHIVE_ID,
          expectedRevision: 2,
        }),
      ).resolves.toBeNull();
      await expect(
        route.updateArchivedContainerLockInDaemon({
          workspaceId: '../escape',
          archiveId: ARCHIVE_ID,
          locked: true,
          ownership: daemonArchiveRows,
        }),
      ).resolves.toBeNull();
      expect(mockGet).not.toHaveBeenCalled();
    });

    it('routes update and restore over electron-main:archive-writes with core.archive.write grant once ownership flips', async () => {
      const instruction = jest.fn((op: string, params: unknown) => {
        if (op === 'core.archive.container.update') {
          return Promise.resolve({
            container: {
              archiveId: ARCHIVE_ID,
              kind: 'worktree',
              workspaceId: WORKSPACE,
              workspaceName: WORKSPACE,
              revision: null,
              name: 'task',
              branchName: null,
              archivedAt: '2026-12-02T00:00:00.000Z',
              expiresAt: '2099-01-01T00:00:00.000Z',
              locked: true,
              lockedAt: '2026-12-19T12:00:00.000Z',
              chatCount: 0,
              archivedChatCount: 0,
              executionCount: 0,
              partiallyRestored: false,
            },
          });
        }
        return Promise.resolve({
          operation: {
            operationId: 'op-1',
            kind: 'core.archive.container.restore',
            status: 'completed',
          },
          restoredScope: {
            workspaceId: WORKSPACE,
            worktreeId: 'wt-restored-1',
          },
          _echo: params,
        });
      });
      mockGet.mockResolvedValue({
        client: {
          signal: new AbortController().signal,
          manifest: { has: (): boolean => true },
          instruction,
        },
      });

      mockPlatform = 'win32';
      const updated = await route.updateArchivedContainerLockInDaemon({
        workspaceId: WORKSPACE,
        archiveId: ARCHIVE_ID,
        locked: true,
        idempotencyKey: 'k-upd-1',
        ownership: daemonArchiveRows,
      });
      expect(updated?.container.locked).toBe(true);
      expect(mockGet).toHaveBeenCalledWith(
        expect.objectContaining({
          clientInstanceId: 'electron-main:archive-writes',
          grants: ['core.archive.write'],
        }),
        expect.anything(),
      );
      expect(instruction).toHaveBeenCalledWith(
        'core.archive.container.update',
        {
          workspaceId: WORKSPACE,
          archiveId: ARCHIVE_ID,
          locked: true,
          _meta: { idempotencyKey: 'k-upd-1' },
        },
      );

      const restored = await route.restoreArchivedContainerInDaemon({
        workspaceId: WORKSPACE,
        archiveId: ARCHIVE_ID,
        expectedRevision: 3,
        idempotencyKey: 'k-res-1',
        ownership: daemonArchiveRows,
      });
      expect(restored?.restoredScope).toEqual({
        workspaceId: WORKSPACE,
        worktreeId: 'wt-restored-1',
      });
      expect(instruction).toHaveBeenCalledWith(
        'core.archive.container.restore',
        {
          archiveId: ARCHIVE_ID,
          expectedRevision: 3,
          destinationScope: { workspaceId: WORKSPACE },
          conflictPolicy: 'fail',
          _meta: { idempotencyKey: 'k-res-1' },
        },
      );
    });

    it('returns null when daemon does not advertise the operation, and fails closed as unavailable on latched or unreachable daemon', async () => {
      mockGet.mockResolvedValue({
        client: {
          signal: new AbortController().signal,
          manifest: { has: (): boolean => false },
          instruction: jest.fn(),
        },
      });
      await expect(
        route.updateArchivedContainerLockInDaemon({
          workspaceId: WORKSPACE,
          archiveId: ARCHIVE_ID,
          locked: true,
          ownership: daemonArchiveRows,
        }),
      ).resolves.toBeNull();

      mockLatched = true;
      await expect(
        route.updateArchivedContainerLockInDaemon({
          workspaceId: WORKSPACE,
          archiveId: ARCHIVE_ID,
          locked: true,
          ownership: daemonArchiveRows,
        }),
      ).rejects.toMatchObject({
        payload: { kind: 'unavailable', retry: { kind: 'same_request' } },
      });

      mockLatched = false;
      mockGet.mockRejectedValue(
        markUnreachable(new Error('socket down'), 'connection_lost'),
      );
      await expect(
        route.restoreArchivedContainerInDaemon({
          workspaceId: WORKSPACE,
          archiveId: ARCHIVE_ID,
          expectedRevision: 2,
          ownership: daemonArchiveRows,
        }),
      ).rejects.toBeInstanceOf(CanopyOperationError);
      expect(mockNoteFallback).toHaveBeenCalledWith(
        'archive_list_reads',
        'connection_lost',
      );

      // Missing archive not_found (without code) passes through as not_found,
      // while a lapsed lease not_found (DAEMON_LEASE_REQUIRED_MESSAGE) maps to unavailable.
      mockGet.mockResolvedValue({
        client: {
          signal: new AbortController().signal,
          manifest: { has: (): boolean => true },
          instruction: () =>
            Promise.reject(
              new CanopyOperationError({
                kind: 'not_found',
                message: 'Archived container was not found.',
                retry: { kind: 'never' },
              }),
            ),
        },
      });
      await expect(
        route.restoreArchivedContainerInDaemon({
          workspaceId: WORKSPACE,
          archiveId: ARCHIVE_ID,
          expectedRevision: 2,
          ownership: daemonArchiveRows,
        }),
      ).rejects.toMatchObject({
        payload: { kind: 'not_found', retry: { kind: 'never' } },
      });

      mockGet.mockResolvedValue({
        client: {
          signal: new AbortController().signal,
          manifest: { has: (): boolean => true },
          instruction: () =>
            Promise.reject(
              new CanopyOperationError({
                kind: 'not_found',
                message: DAEMON_LEASE_REQUIRED_MESSAGE,
                retry: { kind: 'never' },
              }),
            ),
        },
      });
      await expect(
        route.restoreArchivedContainerInDaemon({
          workspaceId: WORKSPACE,
          archiveId: ARCHIVE_ID,
          expectedRevision: 2,
          ownership: daemonArchiveRows,
        }),
      ).rejects.toMatchObject({
        payload: { kind: 'unavailable', retry: { kind: 'same_request' } },
      });
    });
  });
}
