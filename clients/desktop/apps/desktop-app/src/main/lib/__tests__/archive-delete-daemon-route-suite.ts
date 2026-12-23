import { CanopyClientError } from '@canopy/core-client';
import * as corePlatform from '@canopy/core-platform';
import {
  CanopyOperationError,
  DAEMON_LEASE_FENCED_MESSAGES,
  DAEMON_LEASE_REQUIRED_MESSAGE,
} from '@canopy/core-runtime';
import { createCoreArchiveDeleteHandlers } from '@canopy/core-runtime/node/archive/daemon-archive-delete';
import {
  STORAGE_OWNERSHIP,
  type StorageOwnershipRow,
} from '@canopy/core-runtime/storage';
import { CODE_REVIEW_CHAT_PROJECT_ID } from '@canopy/desktop-shared/types';
import * as daemonAccess from '../../canopy-runtime/electron-daemon-access';
import { markUnreachable } from '../../canopy-runtime/electron-daemon-connection';
import { getElectronDaemonHealth } from '../../canopy-runtime/electron-daemon-health';
import {
  DAEMON_ARCHIVE_DELETE_PLATFORMS,
  deleteArchivedContainerInDaemon,
  selectDaemonArchiveDelete,
} from '../daemon-archive-delete-route';

const daemonArchivedContainersOwnership: readonly StorageOwnershipRow[] = [
  ...STORAGE_OWNERSHIP.filter((row) => row.id !== 'archived_containers'),
  {
    id: 'archived_containers',
    transitionOwner: 'daemon',
    currentWriters: ['daemon'],
    schemaVersion: 1,
    backupPolicy: 'none',
  },
];

export function registerArchiveDeleteDaemonRouteSuite(): void {
  describe('daemon-archive-delete-route (CAN-9912 Path C)', () => {
    afterEach(() => {
      jest.restoreAllMocks();
    });

    test('enables darwin/linux/win32 platforms and stays unselected under compiled legacy ownership', async () => {
      expect(DAEMON_ARCHIVE_DELETE_PLATFORMS).toEqual({
        darwin: true,
        linux: true,
        win32: true,
      });
      expect(selectDaemonArchiveDelete()).toBe(false);
      expect(selectDaemonArchiveDelete(daemonArchivedContainersOwnership)).toBe(
        true,
      );

      // Explicitly verify win32 host platform selection.
      jest
        .spyOn(corePlatform, 'hostPlatformOperatingSystem')
        .mockReturnValue('win32');
      expect(selectDaemonArchiveDelete()).toBe(false);
      expect(selectDaemonArchiveDelete(daemonArchivedContainersOwnership)).toBe(
        true,
      );
      jest.restoreAllMocks();

      const getConnectionsSpy = jest.spyOn(
        daemonAccess,
        'getElectronDaemonConnections',
      );
      expect(
        await deleteArchivedContainerInDaemon({
          workspaceId: 'ws-project-1',
          archiveId: 'cnt-1',
          expectedRevision: 0,
          idempotencyKey: 'k-unselected-legacy',
        }),
      ).toBeNull();
      // Reserved/app-managed workspace stays unselected even under daemon ownership.
      expect(
        await deleteArchivedContainerInDaemon({
          workspaceId: CODE_REVIEW_CHAT_PROJECT_ID,
          archiveId: 'cnt-1',
          expectedRevision: 0,
          idempotencyKey: 'k-unselected-reserved',
          ownership: daemonArchivedContainersOwnership,
        }),
      ).toBeNull();
      expect(getConnectionsSpy).not.toHaveBeenCalled();

      // Blank idempotency key is rejected before contacting the daemon.
      await expect(
        deleteArchivedContainerInDaemon({
          workspaceId: 'ws-project-1',
          archiveId: 'cnt-1',
          expectedRevision: 0,
          idempotencyKey: '   ',
          ownership: daemonArchivedContainersOwnership,
        }),
      ).rejects.toMatchObject({
        payload: { kind: 'invalid_argument', retry: { kind: 'never' } },
      });
      expect(getConnectionsSpy).not.toHaveBeenCalled();
    });

    test('dispatches core.archive.container.delete on electron-main:archive-delete with core.archive.write', async () => {
      jest.spyOn(getElectronDaemonHealth(), 'isLatched').mockReturnValue(false);
      const instruction = jest.fn(() =>
        Promise.resolve({
          archiveId: 'cnt-1',
          deleted: true as const,
          revision: 4,
        }),
      );
      const getConn = jest.fn(() =>
        Promise.resolve({
          client: {
            manifest: {
              has: (_kind: string, op: string): boolean =>
                op === 'core.archive.container.delete',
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

      const result = await deleteArchivedContainerInDaemon({
        workspaceId: 'ws-project-1',
        archiveId: 'cnt-1',
        expectedRevision: 4,
        idempotencyKey: 'k-delete-1',
        ownership: daemonArchivedContainersOwnership,
      });
      expect(result).toEqual({
        archiveId: 'cnt-1',
        deleted: true,
        revision: 4,
      });
      expect(getConn).toHaveBeenCalledWith(
        expect.objectContaining({
          clientInstanceId: 'electron-main:archive-delete',
          grants: ['core.archive.write'],
        }),
        expect.any(AbortSignal),
      );
      expect(instruction).toHaveBeenCalledTimes(1);
      const firstCall = instruction.mock.calls[0] as unknown as readonly [
        string,
        Record<string, unknown>,
        {
          readonly metadata: {
            readonly idempotencyKey: string;
            readonly deadlineAt: string;
          };
        },
      ];
      expect(firstCall[0]).toBe('core.archive.container.delete');
      expect(firstCall[1]).toEqual({
        workspaceId: 'ws-project-1',
        archiveId: 'cnt-1',
        expectedRevision: 4,
        _meta: {
          idempotencyKey: 'k-delete-1',
          deadlineAt: firstCall[2].metadata.deadlineAt,
        },
      });
      expect(firstCall[2].metadata.idempotencyKey).toBe('k-delete-1');
      expect(typeof firstCall[2].metadata.deadlineAt).toBe('string');
    });

    test('fails closed on latched/unreachable daemon and lapsed/fenced lease, while passing through archive domain errors', async () => {
      // 1. Latched daemon -> unavailable (pre-dispatch: same_request).
      jest.spyOn(getElectronDaemonHealth(), 'isLatched').mockReturnValue(true);
      await expect(
        deleteArchivedContainerInDaemon({
          workspaceId: 'ws-project-1',
          archiveId: 'cnt-1',
          expectedRevision: 0,
          idempotencyKey: 'k-latched',
          ownership: daemonArchivedContainersOwnership,
        }),
      ).rejects.toMatchObject({
        payload: { kind: 'unavailable', retry: { kind: 'same_request' } },
      });

      jest.spyOn(getElectronDaemonHealth(), 'isLatched').mockReturnValue(false);
      jest
        .spyOn(daemonAccess, 'getElectronDaemonFilesContext')
        .mockResolvedValue({
          authorityId: 'auth-test',
          rootId: 'root-test',
        } as unknown as Awaited<
          ReturnType<typeof daemonAccess.getElectronDaemonFilesContext>
        >);

      const mockInstructionError = (err: Error): void => {
        jest
          .spyOn(daemonAccess, 'getElectronDaemonConnections')
          .mockReturnValue({
            get: () =>
              Promise.resolve({
                client: {
                  manifest: {
                    has: (_kind: string, op: string): boolean =>
                      op === 'core.archive.container.delete',
                  },
                  signal: new AbortController().signal,
                  instruction: () => Promise.reject(err),
                },
              }),
          } as unknown as ReturnType<
            typeof daemonAccess.getElectronDaemonConnections
          >);
      };

      // 2. Pre-dispatch unreachable while acquiring session -> unavailable (same_request).
      jest.spyOn(daemonAccess, 'getElectronDaemonConnections').mockReturnValue({
        get: () =>
          Promise.reject(markUnreachable(new Error('boom'), 'connect_timeout')),
      } as unknown as ReturnType<
        typeof daemonAccess.getElectronDaemonConnections
      >);
      await expect(
        deleteArchivedContainerInDaemon({
          workspaceId: 'ws-project-1',
          archiveId: 'cnt-1',
          expectedRevision: 0,
          idempotencyKey: 'k-connect-timeout',
          ownership: daemonArchivedContainersOwnership,
        }),
      ).rejects.toMatchObject({
        payload: { kind: 'unavailable', retry: { kind: 'same_request' } },
      });

      // 3. Lapsed lease -> unavailable (pre-dispatch admission refusal: same_request).
      mockInstructionError(
        new CanopyClientError({
          kind: 'not_found',
          message: DAEMON_LEASE_REQUIRED_MESSAGE,
          retry: { kind: 'never' },
        }),
      );
      await expect(
        deleteArchivedContainerInDaemon({
          workspaceId: 'ws-project-1',
          archiveId: 'cnt-1',
          expectedRevision: 0,
          idempotencyKey: 'k-lapsed-lease',
          ownership: daemonArchivedContainersOwnership,
        }),
      ).rejects.toMatchObject({
        payload: { kind: 'unavailable', retry: { kind: 'same_request' } },
      });

      // 4. All three real control-plane lease fence payloads (control-plane.ts LEASE_FENCED)
      //    -> unavailable (same_idempotency_key) carrying the caller's key.
      const realControlPlaneFences = [
        {
          label: 'released',
          kind: 'cancelled' as const,
          message: DAEMON_LEASE_FENCED_MESSAGES.released,
        },
        {
          label: 'evicted',
          kind: 'not_found' as const,
          message: DAEMON_LEASE_FENCED_MESSAGES.evicted,
        },
        {
          label: 'moved',
          kind: 'failed_precondition' as const,
          message: DAEMON_LEASE_FENCED_MESSAGES.moved,
        },
      ] as const;

      for (const fence of realControlPlaneFences) {
        const key = `k-fenced-${fence.label}`;
        mockInstructionError(
          new CanopyClientError({
            kind: fence.kind,
            message: fence.message,
            retry: { kind: 'same_idempotency_key' },
          }),
        );
        await expect(
          deleteArchivedContainerInDaemon({
            workspaceId: 'ws-project-1',
            archiveId: 'cnt-1',
            expectedRevision: 0,
            idempotencyKey: key,
            ownership: daemonArchivedContainersOwnership,
          }),
        ).rejects.toMatchObject({
          payload: {
            kind: 'unavailable',
            details: { idempotencyKey: key },
            retry: { kind: 'same_idempotency_key' },
          },
        });
      }

      // Mismatched kind/message pair (e.g. not_found with released text) is NOT
      // misclassified as a real control-plane lease fence.
      mockInstructionError(
        new CanopyClientError({
          kind: 'not_found',
          message: DAEMON_LEASE_FENCED_MESSAGES.released,
          retry: { kind: 'never' },
        }),
      );
      await expect(
        deleteArchivedContainerInDaemon({
          workspaceId: 'ws-project-1',
          archiveId: 'cnt-1',
          expectedRevision: 0,
          idempotencyKey: 'k-mismatched-fence',
          ownership: daemonArchivedContainersOwnership,
        }),
      ).rejects.toMatchObject({
        payload: {
          kind: 'not_found',
          message: DAEMON_LEASE_FENCED_MESSAGES.released,
          retry: { kind: 'never' },
        },
      });

      // 4b. Selected under daemon ownership but unadvertised by daemon -> fails closed with unavailable (never falls back to Electron main).
      jest.spyOn(daemonAccess, 'getElectronDaemonConnections').mockReturnValue({
        get: () =>
          Promise.resolve({
            client: {
              manifest: {
                has: (): boolean => false,
              },
              signal: new AbortController().signal,
              instruction: jest.fn(),
            },
          }),
      } as unknown as ReturnType<
        typeof daemonAccess.getElectronDaemonConnections
      >);
      await expect(
        deleteArchivedContainerInDaemon({
          workspaceId: 'ws-project-1',
          archiveId: 'cnt-1',
          expectedRevision: 0,
          idempotencyKey: 'k-unadvertised',
          ownership: daemonArchivedContainersOwnership,
        }),
      ).rejects.toMatchObject({
        payload: {
          kind: 'unavailable',
          retry: { kind: 'same_request' },
        },
      });

      // 5. Domain not_found (core.archive.container.notFound) passes through untouched.
      mockInstructionError(
        new CanopyClientError({
          kind: 'not_found',
          code: 'core.archive.container.notFound',
          message: 'Archived container cnt-1 was not found.',
          retry: { kind: 'never' },
        }),
      );
      await expect(
        deleteArchivedContainerInDaemon({
          workspaceId: 'ws-project-1',
          archiveId: 'cnt-1',
          expectedRevision: 0,
          idempotencyKey: 'k-domain-not-found-1',
          ownership: daemonArchivedContainersOwnership,
        }),
      ).rejects.toBeInstanceOf(CanopyOperationError);
      await expect(
        deleteArchivedContainerInDaemon({
          workspaceId: 'ws-project-1',
          archiveId: 'cnt-1',
          expectedRevision: 0,
          idempotencyKey: 'k-domain-not-found-2',
          ownership: daemonArchivedContainersOwnership,
        }),
      ).rejects.toMatchObject({
        payload: {
          kind: 'not_found',
          code: 'core.archive.container.notFound',
        },
      });

      // 6. Domain locked (core.archive.locked) passes through untouched.
      mockInstructionError(
        new CanopyClientError({
          kind: 'failed_precondition',
          code: 'core.archive.locked',
          message: 'Archived container is locked.',
          retry: {
            kind: 'after_refresh',
            resource: 'core.archive.container.list',
          },
        }),
      );
      await expect(
        deleteArchivedContainerInDaemon({
          workspaceId: 'ws-project-1',
          archiveId: 'cnt-1',
          expectedRevision: 0,
          idempotencyKey: 'k-domain-locked',
          ownership: daemonArchivedContainersOwnership,
        }),
      ).rejects.toMatchObject({
        payload: {
          kind: 'failed_precondition',
          code: 'core.archive.locked',
        },
      });
    });

    test('preserves same_idempotency_key on post-dispatch socket loss after commit and replays the committed result when retried with the same key', async () => {
      jest.spyOn(getElectronDaemonHealth(), 'isLatched').mockReturnValue(false);
      const noteFallbackSpy = jest.spyOn(
        getElectronDaemonHealth(),
        'noteFallback',
      );
      jest
        .spyOn(daemonAccess, 'getElectronDaemonFilesContext')
        .mockResolvedValue({
          authorityId: 'auth-test',
          rootId: 'root-test',
        } as unknown as Awaited<
          ReturnType<typeof daemonAccess.getElectronDaemonFilesContext>
        >);

      const remaining = new Set(['ws-project-1:cnt-lost-reply']);
      const daemonHandlers = createCoreArchiveDeleteHandlers({
        deleteContainer: ({ workspaceId, archiveId, expectedRevision }) => {
          const entry = `${workspaceId}:${archiveId}`;
          if (!remaining.has(entry)) {
            return Promise.reject(
              new CanopyOperationError({
                kind: 'not_found',
                code: 'core.archive.container.notFound',
                message: `Archived container ${archiveId} was not found.`,
                retry: { kind: 'never' },
              }),
            );
          }
          remaining.delete(entry);
          return Promise.resolve({
            archiveId,
            deleted: true as const,
            revision: expectedRevision,
          });
        },
      });

      let attempt = 0;
      const seenKeys: string[] = [];
      jest.spyOn(daemonAccess, 'getElectronDaemonConnections').mockReturnValue({
        get: () => {
          const sessionController = new AbortController();
          return Promise.resolve({
            client: {
              manifest: {
                has: (_kind: string, op: string): boolean =>
                  op === 'core.archive.container.delete',
              },
              signal: sessionController.signal,
              instruction: async (
                _op: string,
                params: {
                  readonly workspaceId: string;
                  readonly archiveId: string;
                  readonly expectedRevision: number;
                  readonly _meta: {
                    readonly idempotencyKey: string;
                    readonly deadlineAt?: string;
                  };
                },
                options: {
                  readonly metadata: {
                    readonly idempotencyKey: string;
                    readonly deadlineAt?: string;
                  };
                },
              ) => {
                attempt += 1;
                seenKeys.push(options.metadata.idempotencyKey);
                const committed = await daemonHandlers[
                  'core.archive.container.delete'
                ](params, {
                  requestId: `req-lost-${attempt}`,
                  caller: {
                    principalId: 'local-desktop-user',
                    clientInstanceId: 'electron-main:archive-delete',
                    authorityId: 'auth-test',
                    interfaceKind: 'desktop',
                    grants: ['core.archive.write'],
                  },
                  metadata: options.metadata,
                  signal: sessionController.signal,
                });
                if (attempt === 1) {
                  // Daemon committed the deletion, then the socket dropped
                  // before the reply reached Electron main.
                  sessionController.abort();
                  throw new CanopyClientError({
                    kind: 'unavailable',
                    message: 'Daemon socket closed before reply arrived.',
                    retry: { kind: 'same_idempotency_key' },
                  });
                }
                return committed;
              },
            },
          });
        },
      } as unknown as ReturnType<
        typeof daemonAccess.getElectronDaemonConnections
      >);

      const originalKey = 'k-lost-reply-after-commit';

      // Attempt 1: daemon commits, socket drops before reply arrives ->
      // route surfaces unavailable with same_idempotency_key + original key.
      await expect(
        deleteArchivedContainerInDaemon({
          workspaceId: 'ws-project-1',
          archiveId: 'cnt-lost-reply',
          expectedRevision: 0,
          idempotencyKey: originalKey,
          ownership: daemonArchivedContainersOwnership,
        }),
      ).rejects.toMatchObject({
        payload: {
          kind: 'unavailable',
          details: { idempotencyKey: originalKey },
          retry: { kind: 'same_idempotency_key' },
        },
      });
      expect(remaining.has('ws-project-1:cnt-lost-reply')).toBe(false);
      expect(noteFallbackSpy).toHaveBeenCalledWith(
        'archive_list_reads',
        'connection_lost',
      );

      // Attempt 2: caller retries with the SAME key -> receives the committed
      // result rather than core.archive.container.notFound.
      const replayed = await deleteArchivedContainerInDaemon({
        workspaceId: 'ws-project-1',
        archiveId: 'cnt-lost-reply',
        expectedRevision: 0,
        idempotencyKey: originalKey,
        ownership: daemonArchivedContainersOwnership,
      });
      expect(replayed).toEqual({
        archiveId: 'cnt-lost-reply',
        deleted: true,
        revision: 0,
      });
      expect(seenKeys).toEqual([originalKey, originalKey]);

      // Contrast: a different key after commit would miss replay and return notFound.
      await expect(
        deleteArchivedContainerInDaemon({
          workspaceId: 'ws-project-1',
          archiveId: 'cnt-lost-reply',
          expectedRevision: 0,
          idempotencyKey: 'k-different-key-after-commit',
          ownership: daemonArchivedContainersOwnership,
        }),
      ).rejects.toMatchObject({
        payload: {
          kind: 'not_found',
          code: 'core.archive.container.notFound',
        },
      });
    });
  });
}
