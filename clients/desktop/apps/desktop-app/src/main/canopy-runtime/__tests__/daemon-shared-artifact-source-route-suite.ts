import type * as CoreClientModule from '@canopy/core-client';
import type * as CoreRuntimeErrorsModule from '@canopy/core-runtime/runtime/errors';
import {
  CODE_REVIEW_CHAT_PROJECT_ID,
  COWORK_HOME_WORKTREE_ID,
  PLAN_EXPLORE_CHAT_PROJECT_ID,
  STANDALONE_CHAT_PROJECT_ID,
} from '@canopy/protocol/chat-targets';
import {
  SHARED_ARTIFACT_ERROR_CODES,
  WORKER_SHARED_ARTIFACT_GRANTS,
  WORKER_SHARED_ARTIFACT_SOURCE_ERROR_CODES,
  type CanopyCallerDescriptor,
} from '@canopy/protocol/canopy-core';
import type * as RouteModule from '../daemon-shared-artifact-source-route';
import type * as AccessModule from '../electron-daemon-access';
import type * as HealthModule from '../electron-daemon-health';
import type * as GuardModule from '../daemon-read-route-guard';
import type * as AdapterModule from '../worker-shared-artifact-adapter';
import type * as FilesystemAdapterModule from '../worker-filesystem-adapter';
import type * as DesktopRuntimeIdentityModule from '../desktop-runtime-identity';
import type * as WorkerSourcesModule from '../../shared-artifacts/worker-sources';
import type * as HostedClientModule from '../../shared-artifacts/hosted-client';
import type * as PublishModule from '../../shared-artifacts/publish';
import type * as SurfaceAllowlistModule from '../renderer-relay/surface-allowlist';
import type * as PathsModule from '../../lib/paths';
import type * as ResolveWorktreeModule from '../../lib/resolve-worktree';
import type * as WorkspaceRegistryModule from '../../lib/workspace-registry';

export function registerSharedArtifactSourceRouteSuite(): void {
  describe('worker.sharedArtifact.source.* desktop daemon route (CAN-9907)', () => {
    let route: typeof RouteModule;
    let access: typeof AccessModule;
    let health: typeof HealthModule;
    let guard: typeof GuardModule;
    let adapter: typeof AdapterModule;
    let filesystemAdapter: typeof FilesystemAdapterModule;
    let desktopRuntimeIdentity: typeof DesktopRuntimeIdentityModule;
    let workerSources: typeof WorkerSourcesModule;
    let hostedClient: typeof HostedClientModule;
    let publish: typeof PublishModule;
    let surfaceAllowlist: typeof SurfaceAllowlistModule;
    let paths: typeof PathsModule;
    let resolveWorktree: typeof ResolveWorktreeModule;
    let workspaceRegistry: typeof WorkspaceRegistryModule;
    let CanopyClientError: typeof CoreClientModule.CanopyClientError;
    let CanopyOperationError: typeof CoreRuntimeErrorsModule.CanopyOperationError;
    const spies: jest.SpyInstance[] = [];

    beforeAll(async () => {
      await jest.isolateModulesAsync(async () => {
        access = await import('../electron-daemon-access');
        health = await import('../electron-daemon-health');
        guard = await import('../daemon-read-route-guard');
        paths = await import('../../lib/paths');
        resolveWorktree = await import('../../lib/resolve-worktree');
        workspaceRegistry = await import('../../lib/workspace-registry');
        route = await import('../daemon-shared-artifact-source-route');
        adapter = await import('../worker-shared-artifact-adapter');
        filesystemAdapter = await import('../worker-filesystem-adapter');
        desktopRuntimeIdentity = await import('../desktop-runtime-identity');
        workerSources = await import('../../shared-artifacts/worker-sources');
        hostedClient = await import('../../shared-artifacts/hosted-client');
        publish = await import('../../shared-artifacts/publish');
        surfaceAllowlist = await import('../renderer-relay/surface-allowlist');
        ({ CanopyClientError } = await import('@canopy/core-client'));
        ({ CanopyOperationError } =
          await import('@canopy/core-runtime/runtime/errors'));
      });
    });

    afterEach(() => {
      for (const spy of spies.splice(0)) spy.mockRestore();
    });

    it('enables darwin, linux, and win32 and blocks worker.sharedArtifact.* on renderer relay surfaces', () => {
      expect(route.DAEMON_SHARED_ARTIFACT_SOURCE_PLATFORMS).toEqual({
        darwin: true,
        linux: true,
        win32: true,
      });
      for (const op of [
        'worker.sharedArtifact.source.resolve',
        'worker.sharedArtifact.source.prepare',
        'worker.sharedArtifact.source.pageTitle',
      ]) {
        expect(surfaceAllowlist.isAdminMethod(op)).toBe(true);
        expect(surfaceAllowlist.relayAllows('main', 'query', op)).toBe(false);
        expect(surfaceAllowlist.relayAllows('app-advisor', 'query', op)).toBe(
          false,
        );
      }
    });

    it('routes resolve, prepare, and pageTitle to core-daemon and maps typed refusals identically', async () => {
      const query = jest.fn<Promise<unknown>, [string, unknown]>();
      const session = {
        client: {
          manifest: {
            has: (_section: string, op: string): boolean =>
              op.startsWith('worker.sharedArtifact.source.'),
          },
          query,
          signal: new AbortController().signal,
        },
      };
      spies.push(
        jest.spyOn(guard, 'resolveReadRoutePlatform').mockReturnValue('win32'),
        jest.spyOn(health, 'getElectronDaemonHealth').mockReturnValue({
          isLatched: () => false,
          observe: jest.fn(),
        } as unknown as ReturnType<typeof health.getElectronDaemonHealth>),
        jest.spyOn(access, 'getElectronDaemonFilesContext').mockResolvedValue({
          authorityId: 'auth-1',
          canonicalDataRoot: '/data',
        }),
        jest.spyOn(paths, 'getDataDir').mockReturnValue('/data'),
        jest.spyOn(paths, 'isSameDataRoot').mockResolvedValue(true),
        jest.spyOn(access, 'getElectronDaemonConnections').mockReturnValue({
          get: jest.fn((caller: CanopyCallerDescriptor) => {
            expect(caller.clientInstanceId).toBe('electron-main:share-resolve');
            expect(caller.grants).toEqual([WORKER_SHARED_ARTIFACT_GRANTS.read]);
            return Promise.resolve(session);
          }),
        } as unknown as ReturnType<typeof access.getElectronDaemonConnections>),
      );

      query.mockResolvedValueOnce({
        sourceKey: '["workspaceFile","proj-1","doc.html"]',
        kind: 'html',
      });
      await expect(
        workerSources.resolveSharedArtifactSource({
          type: 'workspaceFile',
          projectId: 'proj-1',
          worktreeId: 'wt-1',
          relativePath: 'doc.html',
        }),
      ).resolves.toEqual({
        scope: { projectId: 'proj-1', worktreeId: 'wt-1' },
        sourceKey: '["workspaceFile","proj-1","doc.html"]',
        kind: 'html',
      });

      query.mockResolvedValueOnce({ title: 'Demo Page' });
      await expect(
        workerSources.readSharedArtifactPageTitle({
          type: 'workspaceFile',
          projectId: 'proj-1',
          worktreeId: 'wt-1',
          relativePath: 'doc.html',
        }),
      ).resolves.toBe('Demo Page');

      // Site refusal from daemon maps to SharedArtifactHostedError with detail+page.
      query.mockRejectedValueOnce(
        new CanopyClientError({
          kind: 'invalid_argument',
          code: WORKER_SHARED_ARTIFACT_SOURCE_ERROR_CODES.unsupportedContent,
          message: 'The shared artifact source cannot be read.',
          details: { reason: 'moduleImport', page: 'index.html' },
          retry: { kind: 'never' },
        }),
      );
      let prepareError: unknown;
      try {
        await workerSources.prepareSharedArtifactSource({
          type: 'workspaceFolder',
          projectId: 'proj-1',
          worktreeId: 'wt-1',
          relativePath: 'site',
        });
      } catch (error) {
        prepareError = error;
      }
      expect(prepareError).toBeInstanceOf(
        hostedClient.SharedArtifactHostedError,
      );
      expect(
        (
          prepareError as InstanceType<
            typeof hostedClient.SharedArtifactHostedError
          >
        ).toFailure(),
      ).toMatchObject({
        kind: 'invalid_argument',
        code: SHARED_ARTIFACT_ERROR_CODES.unsupportedContent,
        detail: 'moduleImport',
        page: 'index.html',
      });

      // Production worker-shared-artifact-adapter routes through daemon too.
      const prodAdapter = adapter.createWorkerSharedArtifactAdapter();
      const pageTitleHandler =
        prodAdapter.queries?.['worker.sharedArtifact.source.pageTitle'];
      expect(pageTitleHandler).toBeDefined();
      query.mockResolvedValueOnce({ title: 'Adapter Title' });
      await expect(
        pageTitleHandler?.(
          {
            scope: { workspaceId: 'proj-1', worktreeId: 'wt-1' },
            source: { type: 'workspaceFile', relativePath: 'doc.html' },
          },
          {} as never,
        ),
      ).resolves.toEqual({ title: 'Adapter Title' });
    });

    it('fails closed with unavailable when daemon is latched or data root mismatches (no in-process fallback)', async () => {
      spies.push(
        jest.spyOn(guard, 'resolveReadRoutePlatform').mockReturnValue('darwin'),
        jest.spyOn(health, 'getElectronDaemonHealth').mockReturnValue({
          isLatched: () => true,
          observe: jest.fn(),
        } as unknown as ReturnType<typeof health.getElectronDaemonHealth>),
      );

      let routeError: unknown;
      try {
        await route.readSharedArtifactPageTitleInDaemon({
          scope: { workspaceId: 'proj-1', worktreeId: 'wt-1' },
          source: { type: 'workspaceFile', relativePath: 'doc.html' },
        });
      } catch (error) {
        routeError = error;
      }
      expect(routeError).toBeInstanceOf(CanopyOperationError);
      expect((routeError as { payload: { kind: string } }).payload.kind).toBe(
        'unavailable',
      );

      let sourceError: unknown;
      try {
        await workerSources.readSharedArtifactPageTitle({
          type: 'workspaceFile',
          projectId: 'proj-1',
          worktreeId: 'wt-1',
          relativePath: 'doc.html',
        });
      } catch (error) {
        sourceError = error;
      }
      expect(sourceError).toBeInstanceOf(
        hostedClient.SharedArtifactHostedError,
      );
      expect(
        (
          sourceError as InstanceType<
            typeof hostedClient.SharedArtifactHostedError
          >
        ).toFailure().kind,
      ).toBe('unavailable');
    });

    type DaemonQueryCallOptions = {
      readonly signal?: AbortSignal;
      readonly metadata?: { readonly deadlineAt?: string };
    };

    function expectBoundedQueryCall(
      query: jest.Mock<
        Promise<unknown>,
        [string, unknown, DaemonQueryCallOptions?]
      >,
      callIndex: number,
      expectedOp: string,
      expectedParams: unknown,
    ): void {
      const call = query.mock.calls[callIndex];
      expect(call).toBeDefined();
      expect(call?.[0]).toBe(expectedOp);
      expect(call?.[1]).toEqual(expectedParams);
      const callOptions = call?.[2];
      expect(callOptions?.signal).toBeInstanceOf(AbortSignal);
      expect(typeof callOptions?.metadata?.deadlineAt).toBe('string');
      expect(
        Number.isFinite(Date.parse(callOptions?.metadata?.deadlineAt ?? '')),
      ).toBe(true);
    }

    it('translates legacy standalone Cowork and borrowed chat scopes for daemon requests while preserving original scope for the source index', async () => {
      const query = jest.fn<
        Promise<unknown>,
        [string, unknown, DaemonQueryCallOptions?]
      >();
      const session = {
        client: {
          manifest: {
            has: (_section: string, op: string): boolean =>
              op.startsWith('worker.sharedArtifact.source.'),
          },
          query,
          signal: new AbortController().signal,
        },
      };
      spies.push(
        jest.spyOn(guard, 'resolveReadRoutePlatform').mockReturnValue('darwin'),
        jest.spyOn(health, 'getElectronDaemonHealth').mockReturnValue({
          isLatched: () => false,
          observe: jest.fn(),
        } as unknown as ReturnType<typeof health.getElectronDaemonHealth>),
        jest.spyOn(access, 'getElectronDaemonFilesContext').mockResolvedValue({
          authorityId: 'auth-1',
          canonicalDataRoot: '/data',
        }),
        jest.spyOn(paths, 'getDataDir').mockReturnValue('/data'),
        jest.spyOn(paths, 'isSameDataRoot').mockResolvedValue(true),
        jest.spyOn(access, 'getElectronDaemonConnections').mockReturnValue({
          get: jest.fn(() => Promise.resolve(session)),
        } as unknown as ReturnType<typeof access.getElectronDaemonConnections>),
        jest
          .spyOn(workspaceRegistry, 'getWorkspaceType')
          .mockImplementation((id) =>
            id === 'cowork-1' ? 'cowork' : 'single-repo',
          ),
        jest
          .spyOn(resolveWorktree, 'resolveWorktreeTargetIds')
          .mockImplementation((projectId, worktreeId) => {
            if (
              projectId === STANDALONE_CHAT_PROJECT_ID &&
              worktreeId === 'legacy-1'
            ) {
              return {
                projectId: 'cowork-1',
                worktreeId: COWORK_HOME_WORKTREE_ID,
              };
            }
            if (
              projectId === PLAN_EXPLORE_CHAT_PROJECT_ID &&
              worktreeId === 'plan-1'
            ) {
              return { projectId: 'proj-1', worktreeId: 'wt-1' };
            }
            if (
              projectId === CODE_REVIEW_CHAT_PROJECT_ID &&
              worktreeId === 'cr-1'
            ) {
              return {
                projectId: STANDALONE_CHAT_PROJECT_ID,
                worktreeId: 'legacy-1',
              };
            }
            return null;
          }),
      );

      // Legacy standalone Cowork translates for daemon, keeps original scope in index.
      query.mockResolvedValueOnce({
        sourceKey: '["workspaceFile","workspace","report.html"]',
        kind: 'html',
      });
      await expect(
        workerSources.resolveSharedArtifactSource({
          type: 'workspaceFile',
          projectId: STANDALONE_CHAT_PROJECT_ID,
          worktreeId: 'legacy-1',
          relativePath: 'report.html',
        }),
      ).resolves.toEqual({
        scope: {
          projectId: STANDALONE_CHAT_PROJECT_ID,
          worktreeId: 'legacy-1',
        },
        sourceKey: '["workspaceFile","workspace","report.html"]',
        kind: 'html',
      });
      expectBoundedQueryCall(query, 0, 'worker.sharedArtifact.source.resolve', {
        scope: {
          workspaceId: 'cowork-1',
          worktreeId: COWORK_HOME_WORKTREE_ID,
        },
        source: { type: 'workspaceFile', relativePath: 'report.html' },
      });

      // Borrowed plan-explore chat translates scope + sentinel repoId, preserves original scope.
      query.mockResolvedValueOnce({
        sourceKey: '["workspaceFile","proj-1","plan.html"]',
        kind: 'html',
      });
      await expect(
        workerSources.resolveSharedArtifactSource({
          type: 'workspaceFile',
          projectId: PLAN_EXPLORE_CHAT_PROJECT_ID,
          worktreeId: 'plan-1',
          repoId: PLAN_EXPLORE_CHAT_PROJECT_ID,
          relativePath: 'plan.html',
        }),
      ).resolves.toEqual({
        scope: {
          projectId: PLAN_EXPLORE_CHAT_PROJECT_ID,
          worktreeId: 'plan-1',
        },
        sourceKey: '["workspaceFile","proj-1","plan.html"]',
        kind: 'html',
      });
      expectBoundedQueryCall(query, 1, 'worker.sharedArtifact.source.resolve', {
        scope: { workspaceId: 'proj-1', worktreeId: 'wt-1' },
        source: {
          type: 'workspaceFile',
          repoId: 'proj-1',
          relativePath: 'plan.html',
        },
      });

      // Borrowed code-review chat targeting legacy standalone double-hops to Cowork home.
      query.mockResolvedValueOnce({ title: 'Cowork Review' });
      await expect(
        workerSources.readSharedArtifactPageTitle({
          type: 'workspaceFile',
          projectId: CODE_REVIEW_CHAT_PROJECT_ID,
          worktreeId: 'cr-1',
          relativePath: 'review.html',
        }),
      ).resolves.toBe('Cowork Review');
      expectBoundedQueryCall(
        query,
        2,
        'worker.sharedArtifact.source.pageTitle',
        {
          scope: {
            workspaceId: 'cowork-1',
            worktreeId: COWORK_HOME_WORKTREE_ID,
          },
          source: { type: 'workspaceFile', relativePath: 'review.html' },
        },
      );

      // Unregistered borrowed chat fails closed with not_found without querying daemon.
      const callsBefore = query.mock.calls.length;
      let missingError: unknown;
      try {
        await route.resolveSharedArtifactSourceInDaemon({
          scope: {
            workspaceId: PLAN_EXPLORE_CHAT_PROJECT_ID,
            worktreeId: 'unregistered-plan',
          },
          source: { type: 'workspaceFile', relativePath: 'plan.html' },
        });
      } catch (error) {
        missingError = error;
      }
      expect(missingError).toBeInstanceOf(CanopyOperationError);
      expect((missingError as { payload: { kind: string } }).payload.kind).toBe(
        'not_found',
      );
      expect(query.mock.calls.length).toBe(callsBefore);
    });

    it('validates desktop authority and target scope before dispatching to core-daemon (fail closed)', async () => {
      const query = jest.fn<
        Promise<unknown>,
        [string, unknown, DaemonQueryCallOptions?]
      >();
      const session = {
        client: {
          manifest: {
            has: (_section: string, op: string): boolean =>
              op.startsWith('worker.sharedArtifact.source.'),
          },
          query,
          signal: new AbortController().signal,
        },
      };
      spies.push(
        jest.spyOn(guard, 'resolveReadRoutePlatform').mockReturnValue('darwin'),
        jest.spyOn(health, 'getElectronDaemonHealth').mockReturnValue({
          isLatched: () => false,
          observe: jest.fn(),
        } as unknown as ReturnType<typeof health.getElectronDaemonHealth>),
        jest.spyOn(access, 'getElectronDaemonFilesContext').mockResolvedValue({
          authorityId: 'auth-1',
          canonicalDataRoot: '/data',
        }),
        jest.spyOn(paths, 'getDataDir').mockReturnValue('/data'),
        jest.spyOn(paths, 'isSameDataRoot').mockResolvedValue(true),
        jest.spyOn(access, 'getElectronDaemonConnections').mockReturnValue({
          get: jest.fn(() => Promise.resolve(session)),
        } as unknown as ReturnType<typeof access.getElectronDaemonConnections>),
      );

      const prodAdapter = adapter.createWorkerSharedArtifactAdapter();
      const resolveHandler =
        prodAdapter.queries?.['worker.sharedArtifact.source.resolve'];
      const prepareHandler =
        prodAdapter.queries?.['worker.sharedArtifact.source.prepare'];
      const pageTitleHandler =
        prodAdapter.queries?.['worker.sharedArtifact.source.pageTitle'];
      expect(resolveHandler).toBeDefined();
      expect(prepareHandler).toBeDefined();
      expect(pageTitleHandler).toBeDefined();

      // Foreign authorityId is refused before dispatch.
      let foreignErr: unknown;
      try {
        await resolveHandler?.(
          {
            scope: {
              workspaceId: 'proj-1',
              worktreeId: 'wt-1',
              authorityId: 'remote-authority',
            },
            source: { type: 'workspaceFile', relativePath: 'doc.html' },
          },
          {} as never,
        );
      } catch (error) {
        foreignErr = error;
      }
      expect(foreignErr).toBeInstanceOf(
        filesystemAdapter.WorkerFilesystemAdapterError,
      );
      expect((foreignErr as { payload: { kind: string } }).payload.kind).toBe(
        'capability_unavailable',
      );
      expect(query).not.toHaveBeenCalled();

      // Any targetId is refused before dispatch.
      let targetErr: unknown;
      try {
        await prepareHandler?.(
          {
            scope: {
              workspaceId: 'proj-1',
              worktreeId: 'wt-1',
              targetId: 'remote-target',
            },
            source: { type: 'workspaceFile', relativePath: 'doc.html' },
          },
          {} as never,
        );
      } catch (error) {
        targetErr = error;
      }
      expect(targetErr).toBeInstanceOf(
        filesystemAdapter.WorkerFilesystemAdapterError,
      );
      expect((targetErr as { payload: { kind: string } }).payload.kind).toBe(
        'capability_unavailable',
      );
      expect(query).not.toHaveBeenCalled();

      // Missing worktreeId is refused before dispatch.
      await expect(
        pageTitleHandler?.(
          {
            scope: { workspaceId: 'proj-1' },
            source: { type: 'workspaceFile', relativePath: 'doc.html' },
          },
          {} as never,
        ),
      ).rejects.toThrow(/worktreeId/i);
      expect(query).not.toHaveBeenCalled();

      // Local desktop authorityId passes validation and is stripped before daemon call.
      query.mockResolvedValueOnce({ title: 'Local Authority Title' });
      await expect(
        pageTitleHandler?.(
          {
            scope: {
              workspaceId: 'proj-1',
              worktreeId: 'wt-1',
              authorityId: desktopRuntimeIdentity.LOCAL_DESKTOP_AUTHORITY_ID,
            },
            source: { type: 'workspaceFile', relativePath: 'doc.html' },
          },
          {} as never,
        ),
      ).resolves.toEqual({ title: 'Local Authority Title' });
      expectBoundedQueryCall(
        query,
        0,
        'worker.sharedArtifact.source.pageTitle',
        {
          scope: { workspaceId: 'proj-1', worktreeId: 'wt-1' },
          source: { type: 'workspaceFile', relativePath: 'doc.html' },
        },
      );
    });

    it('propagates daemon unavailable and transport errors from findSource instead of misreporting notFound', async () => {
      spies.push(
        jest.spyOn(guard, 'resolveReadRoutePlatform').mockReturnValue('darwin'),
        jest.spyOn(health, 'getElectronDaemonHealth').mockReturnValue({
          isLatched: () => true,
          observe: jest.fn(),
        } as unknown as ReturnType<typeof health.getElectronDaemonHealth>),
      );

      const indexedEntry = {
        scope: { projectId: 'proj-1', worktreeId: 'wt-1' },
        sourceKey: JSON.stringify(['workspaceFile', 'proj-1', 'doc.html']),
        kind: 'html' as const,
        artifactId: '11111111-1111-4111-8111-111111111111',
        updatedAt: '2026-12-18T00:00:00.000Z',
      };
      const baseDeps: PublishModule.SharedArtifactPublishDeps = {
        requireAccount: jest.fn().mockResolvedValue({
          accountId: 'acct-1',
          credentials: { baseUrl: 'https://example.test', token: 'tok' },
        }),
        isCurrentAccount: jest.fn(() => Promise.resolve(true)),
        client: jest.fn(),
        resolve: workerSources.resolveSharedArtifactSource,
        prepare: workerSources.prepareSharedArtifactSource,
        capturePoster: jest.fn().mockResolvedValue(null),
        readEntry: jest.fn().mockResolvedValue(null),
        writeEntry: jest.fn().mockResolvedValue(undefined),
        dropEntries: jest.fn().mockResolvedValue(undefined),
        findEntries: jest.fn().mockResolvedValue([indexedEntry]),
      };

      // Daemon latched -> workerSources throws unavailable -> findSource propagates it.
      const unavailablePublisher =
        publish.createSharedArtifactPublisher(baseDeps);
      let outageErr: unknown;
      try {
        await unavailablePublisher.findSource(indexedEntry.artifactId);
      } catch (error) {
        outageErr = error;
      }
      expect(outageErr).toBeInstanceOf(hostedClient.SharedArtifactHostedError);
      expect(
        (
          outageErr as InstanceType<
            typeof hostedClient.SharedArtifactHostedError
          >
        ).toFailure().kind,
      ).toBe('unavailable');

      // Raw transport error propagates rather than reporting notFound.
      const transportPublisher = publish.createSharedArtifactPublisher({
        ...baseDeps,
        resolve: jest.fn().mockRejectedValue(new Error('socket reset')),
      });
      await expect(
        transportPublisher.findSource(indexedEntry.artifactId),
      ).rejects.toThrow('socket reset');

      // Genuine not_found still skips the stale index entry and reports notFound.
      const missingPublisher = publish.createSharedArtifactPublisher({
        ...baseDeps,
        resolve: jest
          .fn()
          .mockRejectedValue(hostedClient.sharedArtifactFailure('not_found')),
      });
      await expect(
        missingPublisher.findSource(indexedEntry.artifactId),
      ).resolves.toEqual({ source: null, reason: 'notFound' });
    });

    it('bounds an unresponsive daemon source and hung acquire with a typed deadline_exceeded error (no fallback)', async () => {
      expect(route.DAEMON_SHARED_ARTIFACT_SOURCE_QUERY_DEADLINE_MS).toBe(
        30_000,
      );

      type QueryOptions = {
        readonly signal?: AbortSignal;
        readonly metadata?: { readonly deadlineAt?: string };
      };
      const receivedOptions: (QueryOptions | undefined)[] = [];
      const query = jest.fn<Promise<unknown>, [string, unknown, QueryOptions?]>(
        (_op, _params, options) => {
          receivedOptions.push(options);
          // Connected fake source that never resolves and ignores abort signals.
          return new Promise(() => undefined);
        },
      );
      const sessionSignal = new AbortController().signal;
      const observe = jest.fn();
      const session = {
        client: {
          manifest: {
            has: (_section: string, op: string): boolean =>
              op.startsWith('worker.sharedArtifact.source.'),
          },
          query,
          signal: sessionSignal,
        },
      };
      const getConnection = jest.fn(() => Promise.resolve(session));
      spies.push(
        jest.spyOn(guard, 'resolveReadRoutePlatform').mockReturnValue('win32'),
        jest.spyOn(health, 'getElectronDaemonHealth').mockReturnValue({
          isLatched: () => false,
          observe,
        } as unknown as ReturnType<typeof health.getElectronDaemonHealth>),
        jest.spyOn(access, 'getElectronDaemonFilesContext').mockResolvedValue({
          authorityId: 'auth-1',
          canonicalDataRoot: '/data',
        }),
        jest.spyOn(paths, 'getDataDir').mockReturnValue('/data'),
        jest.spyOn(paths, 'isSameDataRoot').mockResolvedValue(true),
        jest.spyOn(access, 'getElectronDaemonConnections').mockReturnValue({
          get: getConnection,
        } as unknown as ReturnType<typeof access.getElectronDaemonConnections>),
      );

      const baseParams = {
        scope: { workspaceId: 'proj-1', worktreeId: 'wt-1' },
        source: {
          type: 'workspaceFile' as const,
          relativePath: 'doc.html',
        },
      };

      for (const invoke of [
        (): Promise<unknown> =>
          route.resolveSharedArtifactSourceInDaemon(baseParams, {
            deadlineMs: 40,
          }),
        (): Promise<unknown> =>
          route.prepareSharedArtifactSourceInDaemon(baseParams, {
            deadlineMs: 40,
          }),
        (): Promise<unknown> =>
          route.readSharedArtifactPageTitleInDaemon(baseParams, {
            deadlineMs: 40,
          }),
      ]) {
        const startedAt = Date.now();
        let caught: unknown;
        try {
          await invoke();
        } catch (error) {
          caught = error;
        }
        expect(Date.now() - startedAt).toBeLessThan(1_000);
        expect(caught).toBeInstanceOf(CanopyOperationError);
        expect(
          (caught as { payload: { kind: string; retry?: unknown } }).payload,
        ).toMatchObject({
          kind: 'deadline_exceeded',
          retry: { kind: 'same_request', delayMs: 1_000 },
        });
      }

      expect(receivedOptions).toHaveLength(3);
      for (const callOptions of receivedOptions) {
        expect(callOptions?.signal).toBeInstanceOf(AbortSignal);
        expect(callOptions?.signal?.aborted).toBe(true);
        expect(typeof callOptions?.metadata?.deadlineAt).toBe('string');
        expect(
          Number.isFinite(Date.parse(callOptions?.metadata?.deadlineAt ?? '')),
        ).toBe(true);
      }
      expect(sessionSignal.aborted).toBe(false);
      expect(observe).not.toHaveBeenCalled();

      // Hung session acquisition is bounded too and never dispatches a query.
      const queriesBeforeAcquireHang = query.mock.calls.length;
      getConnection.mockImplementationOnce(() => new Promise(() => undefined));
      const acquireStart = Date.now();
      let acquireError: unknown;
      try {
        await route.resolveSharedArtifactSourceInDaemon(baseParams, {
          deadlineMs: 40,
        });
      } catch (error) {
        acquireError = error;
      }
      expect(Date.now() - acquireStart).toBeLessThan(1_000);
      expect(acquireError).toBeInstanceOf(CanopyOperationError);
      expect((acquireError as { payload: { kind: string } }).payload.kind).toBe(
        'deadline_exceeded',
      );
      expect(query.mock.calls.length).toBe(queriesBeforeAcquireHang);
      expect(observe).not.toHaveBeenCalled();

      // Daemon-reported deadline_exceeded propagates as deadline_exceeded through workerSources.
      query.mockRejectedValueOnce(
        new CanopyClientError({
          kind: 'deadline_exceeded',
          message: 'The request deadline passed.',
          retry: { kind: 'same_request' },
        }),
      );
      let workerSourceError: unknown;
      try {
        await workerSources.prepareSharedArtifactSource({
          type: 'workspaceFile',
          projectId: 'proj-1',
          worktreeId: 'wt-1',
          relativePath: 'doc.html',
        });
      } catch (error) {
        workerSourceError = error;
      }
      expect(workerSourceError).toBeInstanceOf(
        hostedClient.SharedArtifactHostedError,
      );
      expect(
        (
          workerSourceError as InstanceType<
            typeof hostedClient.SharedArtifactHostedError
          >
        ).toFailure().kind,
      ).toBe('deadline_exceeded');
    });
  });
}
