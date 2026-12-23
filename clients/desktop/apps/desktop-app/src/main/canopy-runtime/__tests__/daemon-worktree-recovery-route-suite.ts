import { getDataDir } from '../../lib/paths';
import { randomUUID } from 'node:crypto';
import { CanopyClientError } from '@canopy/core-client';
import {
  CanopyOperationError,
  DAEMON_LEASE_REQUIRED_MESSAGE,
} from '@canopy/core-runtime';
import * as owner from '../../pipelines/daemon-pipeline-owner';
import { withPendingRecoveryReview } from '../../lib/worktree-recovery-owner';
import { getDesktopW5RecoveryController } from '../desktop-w5-recovery';
import { createDesktopRuntime } from '../desktop-runtime';
import * as daemonAccess from '../electron-daemon-access';
import { markUnreachable } from '../electron-daemon-connection';
import { getElectronDaemonHealth } from '../electron-daemon-health';
import {
  DAEMON_WORKTREE_RECOVERY_PLATFORMS,
  finishWorktreeRecoveryInDaemon,
  listWorktreeRecoveryInDaemon,
  selectDaemonWorktreeRecovery,
  setAsideWorktreeRecoveryInDaemon,
} from '../../lib/daemon-worktree-recovery-route';

export function registerDaemonWorktreeRecoveryRouteSuite(): void {
  describe('daemon-worktree-recovery-route (CAN-9912 Path C)', () => {
    beforeEach(() => {
      jest
        .spyOn(owner, 'ensureDaemonPipelineOwnerSettlement')
        .mockResolvedValue(undefined);
    });

    afterEach(() => {
      jest.restoreAllMocks();
    });

    test('enables darwin/linux/win32 and refuses unreviewed mutations before connecting', async () => {
      expect(DAEMON_WORKTREE_RECOVERY_PLATFORMS).toEqual({
        darwin: true,
        linux: true,
        win32: true,
      });
      expect(selectDaemonWorktreeRecovery()).toBe(true);
      const runtime = createDesktopRuntime();
      const get = jest.spyOn(daemonAccess, 'getElectronDaemonConnections');
      const caller = {
        principalId: 'agent',
        interfaceKind: 'desktop' as const,
        authorityId: 'local-desktop',
        clientInstanceId: 'test',
        grants: ['core.worktree.write' as const],
      };
      const params = {
        workspaceId: 'ws-1',
        operationId: randomUUID(),
        revision: 'a'.repeat(64),
      };
      await expect(
        runtime.instruction(
          'core.worktree.recovery.resolve',
          { ...params, action: 'release' },
          { caller },
        ),
      ).rejects.toMatchObject({ payload: { kind: 'permission_denied' } });
      await expect(
        runtime.instruction('core.worktree.recovery.finish', params, {
          caller,
        }),
      ).rejects.toMatchObject({ payload: { kind: 'permission_denied' } });
      await expect(
        runtime.instruction('core.worktree.recovery.setAside', params, {
          caller,
        }),
      ).rejects.toMatchObject({ payload: { kind: 'permission_denied' } });
      expect(get).not.toHaveBeenCalled();
    });

    test('the owner consumes only the exact pending review and refuses replay', async () => {
      const params = {
        workspaceId: 'ws-1',
        operationId: randomUUID(),
        revision: 'a'.repeat(64),
      };
      const request = {
        action: 'owner.worktree.recovery.finish' as const,
        params,
      };
      const generation = jest
        .spyOn(owner, 'daemonPipelineOwnerGeneration')
        .mockReturnValue(1);
      const finish = jest
        .spyOn(
          await import('../../lib/worktree-recovery-finish'),
          'finishWorktreeRecovery',
        )
        .mockResolvedValue({ status: 'refused', check: 'review-changed' });
      await withPendingRecoveryReview(request, 30000, async (deadlineAt) => {
        const send = (
          revision: string,
        ): Promise<owner.DaemonPipelineOwnerAnswer> =>
          owner.routeDaemonPipelineHostRequest(
            {
              executionId: 'core:worktree-recovery',
              requestId: randomUUID(),
              jobId: '_run',
              stepId: '_run',
              attempt: 0,
              iteration: 0,
              owner: null,
              childExecutionId: null,
              deadlineAt,
              request: { ...request, params: { ...params, revision } },
            },
            new AbortController().signal,
          );
        expect((await send('b'.repeat(64))).result.status).toBe('failure');
        generation.mockReturnValueOnce(2);
        expect((await send(params.revision)).result.status).toBe('failure');
        expect((await send(params.revision)).result).toEqual({
          status: 'owner',
          value: {
            kind: 'worktree.recovery.finish',
            result: { status: 'refused', check: 'review-changed' },
          },
        });
        expect((await send(params.revision)).result.status).toBe('failure');
        expect(finish).toHaveBeenCalledTimes(1);
      });
    });

    test('dispatches list, resolve, finish, and setAside on electron-main:worktree-recovery under compiled ownership', async () => {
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

      const runtime = createDesktopRuntime();
      const caller = {
        principalId: 'local-desktop-user',
        clientInstanceId: 'test-reviewer',
        authorityId: 'local-desktop',
        interfaceKind: 'desktop' as const,
        grants: ['core.worktree.write' as const],
      };
      // A cold-status failure must not revoke a confirmed action.
      const refresh = jest
        .spyOn(getDesktopW5RecoveryController(), 'refreshJournals')
        .mockRejectedValue(new Error('Status unavailable'));
      const resolveRes = await runtime.instruction(
        'core.worktree.recovery.resolve',
        {
          workspaceId: 'ws-1',
          operationId: opId,
          revision: rev,
          action: 'delete-hold',
        },
        { caller },
      );
      expect(resolveRes).toEqual({ status: 'hold-deleted', operationId: opId });

      const finishRes = await runtime.instruction(
        'core.worktree.recovery.finish',
        {
          workspaceId: 'ws-1',
          operationId: opId,
          revision: rev,
        },
        { caller },
      );
      expect(finishRes).toEqual({
        status: 'finished',
        operationId: opId,
        cleanupRequired: false,
        gitCleanupPending: false,
      });

      const setAsideRes = await runtime.instruction(
        'core.worktree.recovery.setAside',
        {
          workspaceId: 'ws-1',
          operationId: opId,
          revision: rev,
        },
        { caller },
      );
      expect(setAsideRes.status).toBe('set-aside');
      expect(refresh).toHaveBeenCalledTimes(3);
      expect(instruction.mock.calls.map(([name]) => name)).toEqual([
        'core.worktree.recovery.resolve',
        'core.worktree.recovery.finish',
        'core.worktree.recovery.setAside',
      ]);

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
        listWorktreeRecoveryInDaemon({ workspaceId: 'ws-1' }),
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
        await listWorktreeRecoveryInDaemon({ workspaceId: 'ws-1' }),
      ).toBeNull();

      await expect(
        finishWorktreeRecoveryInDaemon({
          workspaceId: 'ws-1',
          operationId: opId,
          revision: rev,
        }),
      ).rejects.toMatchObject({ payload: { kind: 'unavailable' } });
      expect(owner.ensureDaemonPipelineOwnerSettlement).not.toHaveBeenCalled();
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
        setAsideWorktreeRecoveryInDaemon({
          workspaceId: 'ws-1',
          operationId: opId,
          revision: rev,
        }),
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
        finishWorktreeRecoveryInDaemon({
          workspaceId: 'ws-1',
          operationId: opId,
          revision: rev,
        }),
      ).rejects.toMatchObject({ payload: { kind: 'unavailable' } });
    });
  });
}
