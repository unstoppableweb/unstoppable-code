import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { legacyPatCiphertextGeneration } from '@canopy/core-runtime/node/vault';
import { IPC_CHANNELS } from '@canopy/desktop-shared/types';
import { CanopyClientError } from '@canopy/core-client';
import type * as PlatformModule from '@canopy/core-platform';
import type * as ForegroundRouteModule from '../../lib/daemon-pr-foreground';
import type * as CommitRouteModule from '../../lib/daemon-commit-messages-route';
import type * as BranchRouteModule from '../../lib/daemon-branch-naming-route';
import type * as ProxyTicketModule from '../../lib/helper-proxy-ticket';
import {
  CORE_PULL_REQUEST_POLLER_GRANTS,
  CORE_PULL_REQUEST_COMMIT_MESSAGES_GRANTS,
  CORE_WORKTREE_BRANCH_NAMING_GRANTS,
} from '@canopy/protocol/canopy-core';

type Platform = 'darwin' | 'linux' | 'win32';

const PLATFORMS: readonly Platform[] = ['darwin', 'linux', 'win32'];

export function registerDaemonCommitMessagesAndBranchNamingRouteSuite(): void {
  describe('desktop daemon routes: commit messages & branch naming (CAN-9912 L6, win32: true)', () => {
    const instruction = jest.fn<
      Promise<unknown>,
      [string, Record<string, unknown>, unknown?]
    >();
    const manifestHas = jest.fn<boolean, [string, string]>();
    const getConnection = jest.fn();
    const ensureSettlement = jest.fn<Promise<void>, unknown[]>(() =>
      Promise.resolve(),
    );
    const recordBranchChange = jest.fn(() => Promise.resolve());
    const resolveInvocation = jest.fn<
      Promise<Record<string, unknown>>,
      [string, unknown, Record<string, unknown>?]
    >();
    let latched = false;
    let sameRoot = true;
    let currentPlatform: Platform = 'darwin';

    function mockDesktopSession(): void {
      jest.doMock('@canopy/core-platform', () => ({
        ...jest.requireActual<typeof PlatformModule>('@canopy/core-platform'),
        hostPlatformOperatingSystem: (): Platform => currentPlatform,
      }));
      jest.doMock('../electron-daemon-health', () => ({
        getElectronDaemonHealth: (): { isLatched: () => boolean } => ({
          isLatched: (): boolean => latched,
        }),
      }));
      jest.doMock('../electron-daemon-access', () => ({
        getElectronDaemonFilesContext: (): Promise<{
          canonicalDataRoot: string;
          authorityId: string;
        }> =>
          Promise.resolve({
            canonicalDataRoot: '/data',
            authorityId: 'auth-test',
          }),
        getElectronDaemonConnections: (): { get: typeof getConnection } => ({
          get: getConnection,
        }),
      }));
      jest.doMock('../electron-daemon-owner', () => ({
        ensureDaemonAgentOwnerSettlement: ensureSettlement,
      }));
    }

    async function loadRoutes(): Promise<{
      foregroundRoute: typeof ForegroundRouteModule;
      commitRoute: typeof CommitRouteModule;
      branchRoute: typeof BranchRouteModule;
      proxyTickets: typeof ProxyTicketModule;
    }> {
      let foregroundRoute!: typeof ForegroundRouteModule;
      let commitRoute!: typeof CommitRouteModule;
      let branchRoute!: typeof BranchRouteModule;
      let proxyTickets!: typeof ProxyTicketModule;
      await jest.isolateModulesAsync(async () => {
        mockDesktopSession();
        jest.doMock('../../lib/paths', () => ({
          getDataDir: (): string => '/data',
          isSameDataRoot: (): Promise<boolean> => Promise.resolve(sameRoot),
        }));
        jest.doMock('../../lib/worktree-branch-watcher', () => ({
          recordWorktreeBranchChange: recordBranchChange,
        }));
        jest.doMock('../../ollama/helper-invocation', () => ({
          resolveHelperInvocation: resolveInvocation,
        }));

        proxyTickets = await import('../../lib/helper-proxy-ticket');
        foregroundRoute = await import('../../lib/daemon-pr-foreground');
        commitRoute = await import('../../lib/daemon-commit-messages-route');
        branchRoute = await import('../../lib/daemon-branch-naming-route');
      });
      return { foregroundRoute, commitRoute, branchRoute, proxyTickets };
    }

    beforeEach(() => {
      latched = false;
      sameRoot = true;
      currentPlatform = 'darwin';
      instruction.mockReset();
      manifestHas.mockReset();
      manifestHas.mockReturnValue(true);
      ensureSettlement.mockClear();
      recordBranchChange.mockClear();
      resolveInvocation.mockReset();
      getConnection.mockReset();
      getConnection.mockResolvedValue({
        client: {
          manifest: { has: manifestHas },
          instruction,
        },
      });
    });

    it('says why commit messages and branch names are unavailable on a daemon in daemon custody, and sends neither (CAN-10760)', async () => {
      const { commitRoute, branchRoute } = await loadRoutes();
      const { DaemonSelfCustodyHelperError } =
        await import('../daemon-agent-custody');
      ensureSettlement
        .mockRejectedValueOnce(new DaemonSelfCustodyHelperError())
        .mockRejectedValueOnce(new DaemonSelfCustodyHelperError());
      const reason = 'while the background service runs on its own';
      const request = { projectId: 'ws-1', worktreeId: 'wt-1' };
      await expect(
        commitRoute.routeCommitMessagesToDaemon({
          request: { ...request, operationId: 'op-1' },
          model: 'claude-haiku',
        }),
      ).rejects.toThrow(reason);
      await expect(
        branchRoute.routeBranchNamingToDaemon({
          request: { ...request, text: 'Fix the login page' },
        }),
      ).rejects.toThrow(reason);
      expect(ensureSettlement.mock.calls).toEqual([
        [expect.any(Function), { forHelper: true }],
        [expect.any(Function), { forHelper: true }],
      ]);
      expect(instruction).not.toHaveBeenCalled();
    });

    it.each(PLATFORMS)(
      'github:set-foreground-worktree projects only the matching foreground reply on %s',
      async (platform) => {
        currentPlatform = platform;
        const {
          foregroundRoute: { selectPrForegroundInDaemon: select },
        } = await loadRoutes();
        expect(IPC_CHANNELS.githubSetForegroundWorktree).toBe(
          'github:set-foreground-worktree',
        );
        const target = { projectId: 'project', worktreeId: 'worktree' };
        const foreground = {
          ...target,
          createdAt: '2026-12-01',
          focusedIntervalMs: 60_000,
        };
        instruction.mockResolvedValue({ tracked: true, foreground });
        await expect(select('project', 'worktree')).resolves.toEqual(
          foreground,
        );
        expect(getConnection).toHaveBeenCalledWith(
          expect.objectContaining({
            clientInstanceId: 'electron-main:pr-foreground',
            grants: [CORE_PULL_REQUEST_POLLER_GRANTS.host],
          }),
          expect.anything(),
        );
        expect(instruction).toHaveBeenCalledWith(
          'core.pullRequest.poller.foreground.set',
          target,
          expect.anything(),
        );
        await expect(select('project', 'other')).rejects.toMatchObject({
          payload: { kind: 'unavailable' },
        });
        instruction.mockResolvedValue({ tracked: false });
        await expect(select(null, null)).resolves.toBeUndefined();
        manifestHas.mockReturnValue(false);
        await expect(select(null, null)).rejects.toThrow();
        sameRoot = false;
        await expect(select(null, null)).rejects.toThrow();
        latched = true;
        await expect(select(null, null)).rejects.toThrow();
        expect(instruction).toHaveBeenCalledTimes(3);
      },
    );

    it.each(PLATFORMS)(
      'hands owner-only commit candidates to the daemon as reusable proxy tickets on %s',
      async (platform) => {
        currentPlatform = platform;
        const { commitRoute, proxyTickets } = await loadRoutes();
        const disposed: string[] = [];
        // An AI Credits route on main's loopback broker: only a ticket may carry it.
        const creditsRoute = {
          harness: 'claude',
          providerType: 'claude',
          source: 'ai-credits',
          aiCreditsRouted: true,
          envOverride: {
            ANTHROPIC_BASE_URL: `http://127.0.0.1:4100/codex-gateway/${'a'.repeat(48)}`,
            ANTHROPIC_AUTH_TOKEN: 'canopy-loopback-broker',
            ANTHROPIC_API_KEY: '',
          },
        };
        resolveInvocation.mockImplementation((model, _state, options) => {
          expect(options).toEqual(
            expect.objectContaining({
              workspaceId: 'ws-1',
              retainRoutesUntilDisposed: true,
            }),
          );
          if (model === 'unresolvable')
            return Promise.reject(new Error('No billing source.'));
          const dispose = (): void => {
            disposed.push(model);
          };
          return Promise.resolve(
            model === 'credits-model'
              ? { ...creditsRoute, dispose }
              : {
                  harness: 'claude',
                  providerType: 'claude',
                  source: 'native',
                  aiCreditsRouted: false,
                  dispose,
                },
          );
        });
        instruction.mockResolvedValue({
          repos: [{ repoName: 'app', message: 'feat: on credits' }],
          skippedRepos: [],
          failedRepos: [],
        });
        const routeRequest = (
          proxyTicket: string,
        ): {
          model: string;
          workspaceId: string;
          routing: { onDeviceOnly: boolean; proxyTicket: string };
        } => ({
          model: 'credits-model',
          workspaceId: 'ws-1',
          routing: { onDeviceOnly: false, proxyTicket },
        });
        let minted = '';
        const response = await commitRoute.withCommitMessageProxyTickets(
          ['native-model', 'credits-model', 'unresolvable', 'credits-model'],
          { workspaceId: 'ws-1' },
          new AbortController().signal,
          async (tickets) => {
            expect(tickets.map(({ model }) => model)).toEqual([
              'credits-model',
            ]);
            minted = tickets[0]?.ticket ?? '';
            expect(minted).toMatch(/^[0-9a-f-]{36}$/);
            // A native route is released at once; the credits route is held.
            expect(disposed).toEqual(['native-model']);
            // The daemon redeems the same ticket per attempt and repository.
            for (let take = 0; take < 3; take += 1) {
              const lease = proxyTickets.takeHelperProxyTicket(
                routeRequest(minted),
              );
              expect(lease.route).toMatchObject({
                leaseId: minted,
                aiCreditsRouted: true,
              });
              lease.release();
            }
            expect(disposed).toEqual(['native-model']);
            // Only the exact request the ticket was minted for redeems it.
            expect(() =>
              proxyTickets.takeHelperProxyTicket({
                ...routeRequest(minted),
                model: 'native-model',
              }),
            ).toThrow(/ticket is unavailable/);
            expect(() =>
              proxyTickets.takeHelperProxyTicket({
                ...routeRequest(minted),
                workspaceId: 'ws-other',
              }),
            ).toThrow(/ticket is unavailable/);
            return commitRoute.routeCommitMessagesToDaemon({
              request: {
                projectId: 'ws-1',
                worktreeId: 'wt-1',
                operationId: 'op-credits',
              },
              model: 'native-model',
              fallbackModels: ['credits-model'],
              proxyTickets: tickets,
            });
          },
        );
        expect(response.repos).toEqual([
          { repoName: 'app', message: 'feat: on credits' },
        ]);
        expect(instruction).toHaveBeenCalledWith(
          'core.pullRequest.commitMessages.generate',
          expect.objectContaining({
            model: 'native-model',
            fallbackModels: ['credits-model'],
            proxyTickets: [{ model: 'credits-model', ticket: minted }],
          }),
          expect.anything(),
        );
        // Settling the daemon call revokes the ticket and releases its route once.
        expect(disposed).toEqual(['native-model', 'credits-model']);
        expect(() =>
          proxyTickets.takeHelperProxyTicket(routeRequest(minted)),
        ).toThrow(/ticket is unavailable/);
        // A failed daemon call still revokes every ticket.
        disposed.length = 0;
        let failedTicket = '';
        await expect(
          commitRoute.withCommitMessageProxyTickets(
            ['credits-model'],
            { workspaceId: 'ws-1' },
            new AbortController().signal,
            (tickets) => {
              failedTicket = tickets[0]?.ticket ?? '';
              return Promise.reject(new Error('daemon refused'));
            },
          ),
        ).rejects.toThrow('daemon refused');
        expect(disposed).toEqual(['credits-model']);
        expect(() =>
          proxyTickets.takeHelperProxyTicket(routeRequest(failedTicket)),
        ).toThrow(/ticket is unavailable/);
      },
    );

    it.each(PLATFORMS)(
      'requires a matching daemon acknowledgement for PAT saves and clears on %s',
      async (platform) => {
        currentPlatform = platform;
        const root = await mkdtemp(join(tmpdir(), 'pat-route-'));
        const path = join(root, 'current.enc');
        const encrypted = Buffer.from('native ciphertext');
        const secret = randomUUID();
        const calls: string[] = [];
        let validSet = false;
        let refuse = false;
        let mismatch = false;
        const gate = Promise.withResolvers<void>();
        const started = Promise.withResolvers<void>();
        // Record only operation names and booleans. A mock call dump would
        // include the credential even when the assertion concerns only order.
        getConnection.mockResolvedValue({
          client: {
            signal: new AbortController().signal,
            manifest: { has: manifestHas },
            instruction: async (
              name: string,
              params: Record<string, unknown>,
            ) => {
              calls.push(name);
              if (refuse) throw new Error('Request refused');
              const configured = name === 'core.integration.credential.set';
              if (configured) {
                validSet =
                  params.secret === secret &&
                  params.expectedLegacyGeneration ===
                    legacyPatCiphertextGeneration(encrypted);
                started.resolve();
                await gate.promise;
              }
              return {
                credentialKind: params.credentialKind,
                configured: mismatch ? !configured : configured,
              };
            },
          },
        });
        try {
          await jest.isolateModulesAsync(async () => {
            mockDesktopSession();
            jest.doMock('../../lib/paths', () => ({
              getDataDir: (): string => root,
              isSameDataRoot: (): Promise<boolean> => Promise.resolve(sameRoot),
              getGitHubPatFilePath: (): string => path,
              getLegacyGitHubPatFilePath: (): string =>
                join(root, 'legacy.enc'),
            }));
            jest.doMock('../../lib/secure-storage-policy', () => ({
              getSecretStoragePolicy: (): {
                encrypt(): Buffer;
                assertCanWrite(): void;
              } => ({
                encrypt: (): Buffer => encrypted,
                assertCanWrite: (): void => undefined,
              }),
              getSecureStorageFailure: (): null => null,
            }));
            const { saveGitHubPat } = await import('../../lib/github-pat-save');
            manifestHas.mockReturnValueOnce(false);
            await expect(saveGitHubPat(secret)).rejects.toThrow(
              'GitHub credential save failed.',
            );
            await expect(stat(path)).rejects.toMatchObject({ code: 'ENOENT' });
            const saving = saveGitHubPat(secret);
            await Promise.race([started.promise, saving]);
            const clearing = saveGitHubPat('');
            expect((await readFile(path)).equals(encrypted)).toBe(true);
            expect(calls).toEqual(['core.integration.credential.set']);
            gate.resolve();
            await Promise.all([saving, clearing]);
            expect(validSet).toBe(true);
            expect(calls).toEqual([
              'core.integration.credential.set',
              'core.integration.credential.clear',
            ]);
            await expect(stat(path)).rejects.toMatchObject({ code: 'ENOENT' });

            mismatch = true;
            await expect(saveGitHubPat(secret)).rejects.toThrow(
              'GitHub credential save failed.',
            );
            mismatch = false;
            refuse = true;
            await expect(saveGitHubPat(secret)).rejects.toThrow(
              'GitHub credential save failed.',
            );
            await expect(saveGitHubPat('')).rejects.toThrow(
              'GitHub credential save failed.',
            );
          });
        } finally {
          gate.resolve();
          jest.dontMock('../../lib/secure-storage-policy');
          await rm(root, { recursive: true, force: true });
        }
      },
    );

    it.each(PLATFORMS)(
      'routes core.pullRequest.commitMessages.generate on %s with win32: true, fails closed when latched or omitted, and maps cancellation',
      async (platform) => {
        currentPlatform = platform;
        instruction.mockResolvedValue({
          repos: [
            { repoId: 'r1', repoName: 'app', message: 'feat: wire route' },
          ],
          skippedRepos: [],
          failedRepos: [],
        });

        const { commitRoute } = await loadRoutes();
        expect(commitRoute.DAEMON_COMMIT_MESSAGES_PLATFORMS).toEqual({
          darwin: true,
          linux: true,
          win32: true,
        });
        expect(commitRoute.selectDaemonCommitMessages()).toBe(true);

        const response = await commitRoute.routeCommitMessagesToDaemon({
          request: {
            projectId: 'ws-1',
            worktreeId: 'wt-1',
            operationId: 'op-1',
            repoIds: ['r1'],
            commitOnly: true,
          },
          model: 'claude-haiku',
          fallbackModels: ['gpt-5-mini'],
          instructions: 'Conventional commits',
          instructionMode: 'append',
          localMemoryEnabled: false,
        });

        expect(ensureSettlement).toHaveBeenCalledTimes(1);
        expect(manifestHas).toHaveBeenCalledWith(
          'operations',
          'core.pullRequest.commitMessages.generate',
        );
        expect(getConnection).toHaveBeenCalledWith(
          expect.objectContaining({
            clientInstanceId: 'electron-main:commit-messages',
            grants: [CORE_PULL_REQUEST_COMMIT_MESSAGES_GRANTS.generate],
          }),
          expect.anything(),
        );
        expect(instruction).toHaveBeenCalledWith(
          'core.pullRequest.commitMessages.generate',
          expect.objectContaining({
            workspaceId: 'ws-1',
            worktreeId: 'wt-1',
            repoIds: ['r1'],
            commitOnly: true,
            model: 'claude-haiku',
            fallbackModels: ['gpt-5-mini'],
            instructions: 'Conventional commits',
            instructionMode: 'append',
            localMemoryEnabled: false,
          }),
          expect.anything(),
        );
        expect(response).toEqual({
          repos: [
            { repoId: 'r1', repoName: 'app', message: 'feat: wire route' },
          ],
          skippedRepos: [],
          failedRepos: [],
        });

        // Omitted operation fails closed without invoking instruction or local fallback.
        instruction.mockClear();
        manifestHas.mockReturnValueOnce(false);
        await expect(
          commitRoute.routeCommitMessagesToDaemon({
            request: {
              projectId: 'ws-1',
              worktreeId: 'wt-1',
              operationId: 'op-omitted',
            },
            model: 'claude-haiku',
          }),
        ).rejects.toThrow(/does not advertise/i);
        expect(instruction).not.toHaveBeenCalled();

        // Cancellation from daemon client maps to the promised cancelled response.
        const controller = new AbortController();
        instruction.mockRejectedValueOnce(
          new CanopyClientError({
            kind: 'cancelled',
            message: 'Cancelled',
            retry: { kind: 'never' },
          }),
        );
        const cancelled = await commitRoute.routeCommitMessagesToDaemon({
          request: {
            projectId: 'ws-1',
            worktreeId: 'wt-1',
            operationId: 'op-cancel',
          },
          model: 'claude-haiku',
          signal: controller.signal,
        });
        expect(cancelled).toEqual({
          repos: [],
          skippedRepos: [],
          failedRepos: [],
          cancelled: true,
        });

        // Pre-aborted signal returns cancelled without calling daemon.
        instruction.mockClear();
        controller.abort();
        const preCancelled = await commitRoute.routeCommitMessagesToDaemon({
          request: {
            projectId: 'ws-1',
            worktreeId: 'wt-1',
            operationId: 'op-pre-cancel',
          },
          model: 'claude-haiku',
          signal: controller.signal,
        });
        expect(preCancelled).toEqual({
          repos: [],
          skippedRepos: [],
          failedRepos: [],
          cancelled: true,
        });
        expect(instruction).not.toHaveBeenCalled();

        // Fail closed when latched.
        latched = true;
        expect(commitRoute.selectDaemonCommitMessages()).toBe(false);
        await expect(
          commitRoute.routeCommitMessagesToDaemon({
            request: {
              projectId: 'ws-1',
              worktreeId: 'wt-1',
              operationId: 'op-2',
            },
            model: 'claude-haiku',
          }),
        ).rejects.toThrow(/not routed to core-daemon/i);
      },
    );

    it.each(PLATFORMS)(
      'routes core.worktree.branchNaming.run on %s, announces rename, fails closed when omitted or data-root mismatches, and forwards cancellation',
      async (platform) => {
        currentPlatform = platform;
        instruction.mockResolvedValue({
          status: 'renamed',
          branchName: 'alice/add-retry',
          renamedRepoIds: ['repo-a', 'repo-b'],
        });

        const { branchRoute } = await loadRoutes();
        expect(branchRoute.DAEMON_BRANCH_NAMING_PLATFORMS).toEqual({
          darwin: true,
          linux: true,
          win32: true,
        });
        expect(branchRoute.selectDaemonBranchNaming()).toBe(true);

        const result = await branchRoute.routeBranchNamingToDaemon({
          request: {
            projectId: 'ws-1',
            worktreeId: 'wt-1',
            chatId: 'chat-1',
            text: 'Add retry loop',
          },
          model: 'claude-haiku',
          branchNamePrefixMode: 'github',
        });

        expect(ensureSettlement).toHaveBeenCalledTimes(1);
        expect(manifestHas).toHaveBeenCalledWith(
          'operations',
          'core.worktree.branchNaming.run',
        );
        expect(getConnection).toHaveBeenCalledWith(
          expect.objectContaining({
            clientInstanceId: 'electron-main:branch-naming',
            grants: [CORE_WORKTREE_BRANCH_NAMING_GRANTS.run],
          }),
          expect.anything(),
        );
        expect(instruction).toHaveBeenCalledWith(
          'core.worktree.branchNaming.run',
          expect.objectContaining({
            workspaceId: 'ws-1',
            worktreeId: 'wt-1',
            chatId: 'chat-1',
            text: 'Add retry loop',
            model: 'claude-haiku',
            branchNamePrefixMode: 'github',
          }),
          expect.anything(),
        );
        expect(result.status).toBe('renamed');
        expect(recordBranchChange).toHaveBeenCalledTimes(2);
        expect(recordBranchChange).toHaveBeenCalledWith(
          {
            projectId: 'ws-1',
            worktreeId: 'wt-1',
            branchName: 'alice/add-retry',
            repoId: 'repo-a',
          },
          expect.any(Function),
        );

        // Skipped does not announce a branch change.
        recordBranchChange.mockClear();
        instruction.mockResolvedValue({ status: 'skipped' });
        await branchRoute.routeBranchNamingToDaemon({
          request: { projectId: 'ws-1', worktreeId: 'wt-1', text: 'Add retry' },
        });
        expect(recordBranchChange).not.toHaveBeenCalled();

        // Omitted operation fails closed with no local fallback.
        instruction.mockClear();
        manifestHas.mockReturnValueOnce(false);
        await expect(
          branchRoute.routeBranchNamingToDaemon({
            request: {
              projectId: 'ws-1',
              worktreeId: 'wt-1',
              text: 'Add retry',
            },
          }),
        ).rejects.toThrow(/does not advertise/i);
        expect(instruction).not.toHaveBeenCalled();

        // Cancellation propagates without announcing a branch change.
        recordBranchChange.mockClear();
        const cancelController = new AbortController();
        instruction.mockRejectedValueOnce(
          new CanopyClientError({
            kind: 'cancelled',
            message: 'Cancelled',
            retry: { kind: 'never' },
          }),
        );
        await expect(
          branchRoute.routeBranchNamingToDaemon({
            request: {
              projectId: 'ws-1',
              worktreeId: 'wt-1',
              text: 'Cancel branch naming',
            },
            signal: cancelController.signal,
          }),
        ).rejects.toMatchObject({ payload: { kind: 'cancelled' } });
        expect(recordBranchChange).not.toHaveBeenCalled();

        // Data-root mismatch fails closed.
        sameRoot = false;
        await expect(
          branchRoute.routeBranchNamingToDaemon({
            request: {
              projectId: 'ws-1',
              worktreeId: 'wt-1',
              text: 'Add retry',
            },
          }),
        ).rejects.toThrow(/another data root/i);
      },
    );
  });
}
