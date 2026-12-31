import { CanopyOperationError } from '@canopy/core-runtime';
import type { CanopyCallerDescriptor } from '@canopy/protocol/canopy-core';
import { addRepoToWorktreeOnDaemon } from '../electron-daemon-worktree-repo-membership-access';
import { LOCAL_DESKTOP_AUTHORITY_ID } from '../desktop-runtime-identity';
import {
  createDaemonSourceRepoInitRoute,
  DAEMON_WORKSPACE_SOURCE_REPO_INIT_PLATFORMS,
  mayHaveBeenInitialized,
  registerDaemonSourceRepoInitRoute,
  routeWorkspaceSourceRepoInit,
  type DaemonSourceRepoInitClient,
} from '../../lib/daemon-source-repo-init-route';
import {
  createDaemonWorktreeRepoMembershipRoute,
  DAEMON_WORKTREE_REPO_MEMBERSHIP_PLATFORMS,
  isWorktreeRepoMembershipUnavailable,
  registerDaemonWorktreeRepoMembershipRoute,
  routeWorktreeRepoAdd,
  routeWorktreeRepoRemove,
  type DaemonWorktreeRepoMembershipClient,
} from '../../lib/daemon-worktree-repo-membership-route';

const windowCaller: CanopyCallerDescriptor = {
  principalId: 'local-desktop-user',
  clientInstanceId: 'electron-web-contents:1',
  authorityId: LOCAL_DESKTOP_AUTHORITY_ID,
  interfaceKind: 'desktop',
  grants: [],
};

const remoteCaller: CanopyCallerDescriptor = {
  principalId: 'remote-device:peer-1',
  clientInstanceId: 'remote-bridge:1',
  authorityId: 'local-desktop',
  interfaceKind: 'portal',
  grants: [],
};

export function registerWorktreeRepoMembershipAndSourceInitRouteSuite(): void {
  describe('CAN-9912 desktop daemon routes for worktree repo membership and sourceRepo.initialize', () => {
    it('enables darwin, linux, and win32 by default', () => {
      expect(DAEMON_WORKTREE_REPO_MEMBERSHIP_PLATFORMS).toEqual({
        darwin: true,
        linux: true,
        win32: true,
      });
      expect(DAEMON_WORKSPACE_SOURCE_REPO_INIT_PLATFORMS).toEqual({
        darwin: true,
        linux: true,
        win32: true,
      });
    });

    it('routes core.worktree.repo.{add,remove} on darwin, linux, and win32, fails closed on outages, and respects caller gating', async () => {
      for (const platform of ['darwin', 'linux', 'win32'] as const) {
        const calls: Array<{ op: string; params: unknown }> = [];
        const client: DaemonWorktreeRepoMembershipClient = {
          signal: new AbortController().signal,
          manifest: {
            has: (_section, name) =>
              name === 'core.worktree.repo.add' ||
              name === 'core.worktree.repo.remove',
          },
          instruction: ((op: string, params: unknown): Promise<unknown> => {
            calls.push({ op, params });
            if (op === 'core.worktree.repo.add') {
              return Promise.resolve({ branchName: 'feat-1' });
            }
            return Promise.resolve({
              folderRemoved: true,
              branchDeleted: 'feat-1',
            });
          }) as DaemonWorktreeRepoMembershipClient['instruction'],
        };

        const route = createDaemonWorktreeRepoMembershipRoute({
          platform,
          reachable: () => true,
          session: () => Promise.resolve(client),
          unreachableReason: () => null,
        });
        const unregister = registerDaemonWorktreeRepoMembershipRoute(route);
        try {
          const added = await addRepoToWorktreeOnDaemon(
            { workspaceId: 'ws-1', worktreeId: 'wt-1', repoId: 'api' },
            windowCaller,
          );
          expect(added).toEqual({ branchName: 'feat-1' });

          const removed = await routeWorktreeRepoRemove(
            { workspaceId: 'ws-1', worktreeId: 'wt-1', repoId: 'api' },
            windowCaller,
          );
          expect(removed).toEqual({
            folderRemoved: true,
            branchDeleted: 'feat-1',
          });

          // Non-window callers stay unrouted
          await expect(
            routeWorktreeRepoAdd(
              { workspaceId: 'ws-1', worktreeId: 'wt-1', repoId: 'api' },
              remoteCaller,
            ),
          ).resolves.toBeNull();
          await expect(
            routeWorktreeRepoRemove(
              { workspaceId: 'ws-1', worktreeId: 'wt-1', repoId: 'api' },
              undefined,
            ),
          ).resolves.toBeNull();
        } finally {
          unregister();
        }
        expect(calls).toHaveLength(2);
      }

      // Unadvertised daemon returns null
      const unadvertisedRoute = createDaemonWorktreeRepoMembershipRoute({
        platform: 'win32',
        reachable: () => true,
        session: () =>
          Promise.resolve({
            signal: new AbortController().signal,
            manifest: { has: (): boolean => false },
            instruction: jest.fn() as never,
          }),
        unreachableReason: () => null,
      });
      await expect(
        unadvertisedRoute.addRepo({
          workspaceId: 'ws-1',
          worktreeId: 'wt-1',
          repoId: 'api',
        }),
      ).resolves.toBeNull();

      const unregister =
        registerDaemonWorktreeRepoMembershipRoute(unadvertisedRoute);
      try {
        await expect(
          addRepoToWorktreeOnDaemon(
            { workspaceId: 'ws-1', worktreeId: 'wt-1', repoId: 'api' },
            windowCaller,
          ),
        ).rejects.toMatchObject({ payload: { kind: 'unavailable' } });
      } finally {
        unregister();
      }

      // Latched unreachable fails closed without opening session
      const sessionSpy = jest.fn();
      const latchedRoute = createDaemonWorktreeRepoMembershipRoute({
        platform: 'linux',
        reachable: () => false,
        session: sessionSpy,
        unreachableReason: () => 'host_unavailable',
      });
      let caught: unknown;
      try {
        await latchedRoute.addRepo({
          workspaceId: 'ws-1',
          worktreeId: 'wt-1',
          repoId: 'api',
        });
      } catch (error) {
        caught = error;
      }
      expect(isWorktreeRepoMembershipUnavailable(caught)).toBe(true);
      expect(sessionSpy).not.toHaveBeenCalled();
    });

    it.each(['darwin', 'linux', 'win32'] as const)(
      'routes project:apply-source-changes, workspace:apply-source-changes and workspace:promote-temporary through the proven %s peer',
      async (platform) => {
        const calls: {
          operation: string;
          params: unknown;
          selection?: string;
        }[] = [];
        const client: DaemonSourceRepoInitClient = {
          signal: new AbortController().signal,
          manifest: { has: (): boolean => true },
          instruction: ((
            operation: string,
            params: unknown,
            options?: { metadata?: { sourceChangeSelection?: string } },
          ): Promise<unknown> => {
            calls.push({
              operation,
              params,
              selection: options?.metadata?.sourceChangeSelection,
            });
            return Promise.resolve(
              operation === 'core.workspace.composition.promote'
                ? {
                    workspaceId: 'ws',
                    operation: { operationId: 'promoted', state: 'succeeded' },
                  }
                : {
                    workspaceId: 'ws',
                    worktreeId: 'task',
                    branchName: 'branch',
                    createdWorktree: true,
                    localRepoBindingsUpdated: true,
                  },
            );
          }) as DaemonSourceRepoInitClient['instruction'],
        };
        const route = createDaemonSourceRepoInitRoute({
          platform,
          session: () => Promise.resolve(client),
          unreachableReason: () => null,
        });
        const selection = {
          workspaceId: 'ws',
          target: { mode: 'new' as const, existingWorktreeIds: [] },
          repoAdds: [
            {
              repoId: 'repo',
              repoName: 'Repo',
              repoPath: '/local/selection',
              remoteUrl: 'https://example.com/repo',
            },
          ],
        };
        await expect(
          route.apply({
            workspaceId: 'ws',
            request: selection,
            worktreeId: 'task',
          }),
        ).resolves.toMatchObject({ createdWorktree: true });
        expect(calls[0].operation).toBe('core.workspace.sourceChanges.apply');
        expect(calls[0].params).toMatchObject({
          repoAdds: [
            {
              repoId: 'repo',
              repoName: 'Repo',
              remoteUrl: 'https://example.com/repo',
            },
          ],
        });
        expect(JSON.stringify(calls[0].params)).not.toContain(
          '/local/selection',
        );
        expect(calls[0].selection).toContain('/local/selection');
        await expect(
          route.promote({
            workspaceId: 'ws',
            name: 'Project',
            expectedRevision: 13,
          }),
        ).resolves.toMatchObject({ workspaceId: 'ws' });
        expect(calls[1]).toMatchObject({
          operation: 'core.workspace.composition.promote',
          params: { expectedRevision: 13 },
        });
        await route.apply({
          workspaceId: 'ws',
          worktreeId: 'task',
          request: {
            projectId: 'ws',
            target: selection.target,
            scripts: { test: 'pnpm test' },
          },
        });
        expect(calls[2]).toMatchObject({
          operation: 'core.workspace.sourceChanges.apply',
          params: { workspaceId: 'ws', scripts: { test: 'pnpm test' } },
        });
        expect(calls[2].selection).toContain('"variant":"project"');
      },
    );

    it('routes workspace:init-git through core.workspace.sourceRepo.initialize on darwin, linux, and win32, checks peer op, fails closed, and tags post-send unknown errors', async () => {
      for (const platform of ['darwin', 'linux', 'win32'] as const) {
        const sent: Array<{ op: string; key?: string }> = [];
        const client: DaemonSourceRepoInitClient = {
          signal: new AbortController().signal,
          manifest: {
            has: (_section, name) =>
              name === 'core.workspace.sourceRepo.initialize' ||
              name === 'core.worktree.hooks.setPaused',
          },
          instruction: ((
            op: string,
            _params: unknown,
            opts?: { metadata?: { idempotencyKey?: string } },
          ): Promise<unknown> => {
            sent.push({ op, key: opts?.metadata?.idempotencyKey });
            return Promise.resolve({
              workspaceId: 'ws-1',
              manifest: { version: 1, repos: [] },
              warnings: [],
            });
          }) as DaemonSourceRepoInitClient['instruction'],
        };

        const route = createDaemonSourceRepoInitRoute({
          platform,
          reachable: () => true,
          session: () => Promise.resolve(client),
          unreachableReason: () => null,
        });
        const unregister = registerDaemonSourceRepoInitRoute(route);
        try {
          const result = await routeWorkspaceSourceRepoInit(
            { workspaceId: 'ws-1', repoName: 'my-src' },
            windowCaller,
          );
          expect(result).toEqual({
            workspaceId: 'ws-1',
            manifest: { version: 1, repos: [] },
            warnings: [],
          });
          expect(sent).toHaveLength(1);
          expect(sent[0].op).toBe('core.workspace.sourceRepo.initialize');
          expect(sent[0].key).toBeTruthy();

          // Non-window caller returns null
          await expect(
            routeWorkspaceSourceRepoInit({ workspaceId: 'ws-1' }, remoteCaller),
          ).resolves.toBeNull();
        } finally {
          unregister();
        }
      }

      // Non-peer session (missing core.worktree.hooks.setPaused) returns null
      const nonPeerRoute = createDaemonSourceRepoInitRoute({
        platform: 'darwin',
        reachable: () => true,
        session: () =>
          Promise.resolve({
            signal: new AbortController().signal,
            manifest: {
              has: (_section: unknown, name: string): boolean =>
                name === 'core.workspace.sourceRepo.initialize',
            },
            instruction: jest.fn() as never,
          }),
        unreachableReason: () => null,
      });
      await expect(
        nonPeerRoute.initializeSourceRepo({ workspaceId: 'ws-1' }),
      ).resolves.toBeNull();

      // Definite typed refusal propagates unchanged without mayHaveBeenInitialized
      const refusal = new CanopyOperationError({
        kind: 'failed_precondition',
        code: 'core.workspace.invalidState',
        message: 'Project already has a source repository',
        retry: { kind: 'never' },
      });
      const refusingRoute = createDaemonSourceRepoInitRoute({
        platform: 'linux',
        reachable: () => true,
        session: () =>
          Promise.resolve({
            signal: new AbortController().signal,
            manifest: {
              has: (_section: unknown, name: string): boolean =>
                name === 'core.workspace.sourceRepo.initialize' ||
                name === 'core.worktree.hooks.setPaused',
            },
            instruction: (): Promise<never> => Promise.reject(refusal),
          }),
        unreachableReason: () => null,
      });
      await expect(
        refusingRoute.initializeSourceRepo({ workspaceId: 'ws-1' }),
      ).rejects.toBe(refusal);
      expect(mayHaveBeenInitialized(refusal)).toBe(false);

      // Post-send dropped transport error produces mayHaveBeenInitialized with idempotencyKey
      const droppedRoute = createDaemonSourceRepoInitRoute({
        platform: 'win32',
        reachable: () => true,
        session: () =>
          Promise.resolve({
            signal: new AbortController().signal,
            manifest: {
              has: (_section: unknown, name: string): boolean =>
                name === 'core.workspace.sourceRepo.initialize' ||
                name === 'core.worktree.hooks.setPaused',
            },
            instruction: (): Promise<never> =>
              Promise.reject(new Error('socket closed mid-flight')),
          }),
        unreachableReason: () => null,
      });
      let droppedError: unknown;
      try {
        await droppedRoute.initializeSourceRepo({ workspaceId: 'ws-1' });
      } catch (error) {
        droppedError = error;
      }
      expect(mayHaveBeenInitialized(droppedError)).toBe(true);
      expect(droppedError).toMatchObject({
        payload: {
          kind: 'unavailable',
          retry: { kind: 'after_refresh', resource: 'workspaces' },
        },
      });
    });
  });
}
