import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, isAbsolute, join, resolve, sep } from 'node:path';
import type * as CoreClientModule from '@canopy/core-client';
import type { ScheduledActivity } from '@canopy/desktop-shared/types';
import type { SharedArtifact } from '@canopy/protocol/canopy-core';
import { readNativeRootIdentity } from '@canopy/core-runtime/node/filesystem/catalog-revision';
import { createFilesystemScopeResolver } from '@canopy/core-runtime/node/filesystem/scope-resolver';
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
import type * as FileBrowserRootsModule from '../../lib/file-browser-roots';
import type * as SharingRuntimeModule from '../../canopy-tools/sharing-runtime';
import type * as PipelineAgentActionsModule from '../../canopy-tools/pipeline-agent-actions';
import type * as SharedArtifactsPortModule from '../../agent-actions/desktop-shared-artifacts-port';
import { COWORK_WORKSPACE_FILE_ROOT_ID } from '@canopy/protocol/ui-labels';
import { createDaemonSharedArtifactSourceModule } from '../../../../../core-daemon/src/shared-artifact-source';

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
    let fileBrowserRoots: typeof FileBrowserRootsModule;
    let sharingRuntime: typeof SharingRuntimeModule;
    let pipelineAgentActions: typeof PipelineAgentActionsModule;
    let sharedArtifactsPort: typeof SharedArtifactsPortModule;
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
        fileBrowserRoots = await import('../../lib/file-browser-roots');
        sharingRuntime = await import('../../canopy-tools/sharing-runtime');
        pipelineAgentActions =
          await import('../../canopy-tools/pipeline-agent-actions');
        sharedArtifactsPort =
          await import('../../agent-actions/desktop-shared-artifacts-port');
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

    // CAN-10634: a project-folder workflow run's agent borrows its execution
    // id as its worktree. In a Cowork project its republish resolves in the
    // project's home, which the daemon's own confined reads accept, and still
    // refuses anything outside that folder or a work entry the project lacks.
    // Both affected routines' shapes run through the real republish port as a
    // directory-scoped run of a schedule bound by artifactRepublish: the usage
    // dashboard and the CI cost dashboard, each a file the step built in the
    // Cowork project folder.
    it("resolves a Cowork project-folder run's file in the project home through the daemon's confined reads", async () => {
      const coworkId = 'cowork-org-can-10634';
      const executionId = '846fd445-7991-4914-a386-d73f72a75645';
      const dataRoot = await realpath(
        await mkdtemp(join(tmpdir(), 'can-10634-')),
      );
      try {
        const base = join(dataRoot, 'workspaces', coworkId);
        const home = join(base, 'home');
        await mkdir(home, { recursive: true });
        await writeFile(
          join(dataRoot, 'workspaces', 'index.json'),
          JSON.stringify({
            version: 1,
            workspaces: [
              {
                id: coworkId,
                name: 'Team',
                type: 'cowork',
                color: '#3b82f6',
                createdAt: '2026-12-18T00:00:00.000Z',
              },
            ],
          }),
        );
        await writeFile(
          join(base, 'workspace.json'),
          JSON.stringify({ version: 1, type: 'cowork' }),
        );
        for (const routine of ['canopy-usage-dashboard', 'ci-cost-dashboard'])
          await writeFile(
            join(home, `${routine}.html`),
            `<html><head><title>${routine}</title></head><body>ok</body></html>`,
          );
        await writeFile(join(dataRoot, 'outside.html'), '<html>no</html>');
        // The daemon's real source module over this data root.
        const daemonQueries = createDaemonSharedArtifactSourceModule({
          canonicalDataRoot: dataRoot,
          resolveScope: await createFilesystemScopeResolver({
            canonicalDataRoot: dataRoot,
            authorityId: 'auth-1',
            targetId: 'in-process',
            coworkManagedDirName: '.canopy',
            paths: { join, resolve, isAbsolute, sep, basename },
            rootIdentity: readNativeRootIdentity,
          }),
        }).handlers.queries;
        const query = jest.fn(
          async (op: string, params: unknown): Promise<unknown> => {
            const handler = Object.entries(daemonQueries ?? {}).find(
              ([name]) => name === op,
            )?.[1];
            if (typeof handler !== 'function') throw new Error(op);
            // The daemon's source handlers read no handler context.
            return await handler(params, {} as never);
          },
        );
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
        const homeRoot = {
          repoId: COWORK_WORKSPACE_FILE_ROOT_ID,
          repoName: 'Team',
          absolutePath: home,
          rootKind: 'standalone' as const,
          gitAware: false,
          excludedDescendantRoots: [],
        };
        spies.push(
          jest
            .spyOn(guard, 'resolveReadRoutePlatform')
            .mockReturnValue('darwin'),
          jest.spyOn(health, 'getElectronDaemonHealth').mockReturnValue({
            isLatched: () => false,
            observe: jest.fn(),
          } as unknown as ReturnType<typeof health.getElectronDaemonHealth>),
          jest
            .spyOn(access, 'getElectronDaemonFilesContext')
            .mockResolvedValue({
              authorityId: 'auth-1',
              canonicalDataRoot: dataRoot,
            }),
          jest.spyOn(paths, 'getDataDir').mockReturnValue(dataRoot),
          jest.spyOn(paths, 'isSameDataRoot').mockResolvedValue(true),
          jest.spyOn(access, 'getElectronDaemonConnections').mockReturnValue({
            get: () => Promise.resolve(session),
          } as unknown as ReturnType<
            typeof access.getElectronDaemonConnections
          >),
          jest
            .spyOn(workspaceRegistry, 'isCoworkWorkspace')
            .mockImplementation((id) => id === coworkId),
          jest
            .spyOn(workspaceRegistry, 'getWorkspaceType')
            .mockImplementation((id) => (id === coworkId ? 'cowork' : null)),
          // Main's file roots for a Cowork project are its home, whatever
          // the worktree; the daemon's confined reads are the stricter check.
          jest
            .spyOn(fileBrowserRoots, 'getFileBrowserRoots')
            .mockResolvedValue({
              roots: [homeRoot],
              rootMap: new Map([[homeRoot.repoId, homeRoot]]),
            }),
        );
        const projectFolderRun = {
          projectId: coworkId,
          worktreeId: executionId,
          chatId: `pipeline:${executionId}`,
          cwd: home,
          pipelineExecutionId: executionId,
        };

        // The schedule that started this run keeps one artifact updated.
        const binding = {
          version: 1 as const,
          accountId: 'account-1',
          artifactId: 'artifact-1',
          grantId: 'grant-1',
          artifactTitle: 'Dashboard',
        };
        const activity = {
          version: 1,
          id: 'routine-1',
          name: 'Update the dashboard',
          enabled: true,
          schedule: {
            kind: 'cron',
            expression: '0 12 * * *',
            timezone: 'local',
          },
          action: {
            type: 'worktree_pipeline',
            workspaceId: coworkId,
            target: { kind: 'project' },
            pipelineId: 'refresh',
            pipelineSource: 'user',
          },
          artifactRepublish: binding,
          createdAt: '2026-12-18T00:00:00.000Z',
          updatedAt: '2026-12-18T00:00:00.000Z',
          failureCount: 0,
        } satisfies ScheduledActivity;
        const published: string[] = [];
        const runOutcomes: (string | null)[] = [];
        const port = sharedArtifactsPort.createDesktopSharedArtifactsPort({
          findActivity: (id) =>
            Promise.resolve(id === activity.id ? activity : undefined),
          pipelineRun: (id) =>
            Promise.resolve(
              id === executionId
                ? { pipelineId: 'refresh', automationId: activity.id }
                : undefined,
            ),
          signedInAccount: () => Promise.resolve(binding.accountId),
          drivenRemotely: () => false,
          resolveSource: (source, scope) =>
            sharingRuntime.resolveArtifactAgentSource(source, scope),
          // The publisher reads the source again through the daemon.
          publisher: () => ({
            republish: async (
              input,
            ): Promise<{
              status: 'published';
              artifact: SharedArtifact;
            }> => {
              const prepared = await workerSources.prepareSharedArtifactSource(
                input.source,
              );
              if (input.source.type !== 'workspaceFile')
                throw new Error(input.source.type);
              expect(input.source).toMatchObject({
                projectId: coworkId,
                worktreeId: COWORK_HOME_WORKTREE_ID,
                fileRootLocalId: COWORK_WORKSPACE_FILE_ROOT_ID,
              });
              expect(prepared.kind).toBe('html');
              published.push(input.source.relativePath);
              return {
                status: 'published',
                artifact: {
                  id: binding.artifactId,
                  title: binding.artifactTitle,
                  latestRevision: { revisionNumber: published.length },
                } as unknown as SharedArtifact,
              };
            },
          }),
          markRefused: () => Promise.resolve(),
          recordPublished: () => Promise.resolve(),
          recordRunRepublish: (_id, _executionId, notPublished) => {
            runOutcomes.push(notPublished);
            return Promise.resolve();
          },
          publishDeps: () => {
            throw new Error('A workflow step never publishes.');
          },
          audiences: () => Promise.resolve({ options: [], truncated: false }),
        });
        const call = {
          host: {
            requestUserAnswers: () => Promise.resolve([]),
            loadScriptOutput: () =>
              Promise.resolve({ found: false, lines: [] }),
            worktreeActionRuntime:
              pipelineAgentActions.pipelineAgentActionRuntime({
                ...projectFolderRun,
                executionId,
              }),
          },
          toolUseId: 'toolu_1',
          scope: { workspaceId: coworkId, worktreeId: executionId },
        } as unknown as Parameters<typeof port.republish>[2];
        const republish = (
          path: string,
          key: string,
        ): ReturnType<typeof port.republish> =>
          port.republish({ source: { type: 'file', path } }, key, call);

        for (const routine of ['canopy-usage-dashboard', 'ci-cost-dashboard'])
          for (const path of [`${routine}.html`, join(home, `${routine}.html`)])
            await expect(republish(path, path)).resolves.toMatchObject({
              status: 'published',
              artifactId: binding.artifactId,
            });
        expect(published).toEqual([
          'canopy-usage-dashboard.html',
          'canopy-usage-dashboard.html',
          'ci-cost-dashboard.html',
          'ci-cost-dashboard.html',
        ]);
        expect(runOutcomes).toEqual([null, null, null, null]);

        // A file outside the project folder is refused, and the run hears it.
        for (const path of [join(dataRoot, 'outside.html'), '../outside.html'])
          await expect(republish(path, `outside:${path}`)).resolves.toEqual({
            status: 'refused',
            reason: 'notFound',
          });
        expect(published).toHaveLength(4);
        expect(runOutcomes.slice(4)).toEqual([
          expect.stringContaining("wasn't found"),
          expect.stringContaining("wasn't found"),
        ]);
        // A scope that isn't the run's own execution keeps its worktree,
        // and the daemon refuses a work entry the project doesn't have.
        await expect(
          sharingRuntime.resolveArtifactAgentSource(
            { type: 'file', path: 'ci-cost-dashboard.html' },
            { ...projectFolderRun, pipelineExecutionId: 'another-execution' },
          ),
        ).resolves.toMatchObject({ ok: false });
        const [lastOperation, lastParams] = query.mock.calls.at(-1) ?? [];
        expect(lastOperation).toBe('worker.sharedArtifact.source.resolve');
        expect(lastParams).toMatchObject({
          scope: { workspaceId: coworkId, worktreeId: executionId },
        });
      } finally {
        await rm(dataRoot, { recursive: true, force: true });
      }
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

      // Step each call in real 40 ms timer slices and count slices instead of
      // reading the wall clock, so CI CPU jitter can't trip the bound. The
      // route's 40 ms deadline timer is due no later than the slice timer
      // that follows it, so the call settles within a slice or two however
      // slow the machine is. The slice budget stays far below the route's
      // 30 s default deadline, so only the configured deadline can settle the
      // call within it, and a real hang fails here rather than as a timeout.
      // Real timers on purpose: installing jest fake timers here leaked into
      // later suites in daemon-route-telemetry.test.ts.
      const DEADLINE_MS = 40;
      const SLICE_BUDGET = 25;
      const settleWithinSlices = async (
        invoke: () => Promise<unknown>,
      ): Promise<{
        readonly settled: boolean;
        readonly error: unknown;
        readonly slices: number;
      }> => {
        const outcome: { settled: boolean; error: unknown } = {
          settled: false,
          error: undefined,
        };
        void invoke().then(
          () => {
            outcome.settled = true;
          },
          (error: unknown) => {
            outcome.settled = true;
            outcome.error = error;
          },
        );
        let slices = 0;
        while (!outcome.settled && slices < SLICE_BUDGET) {
          await new Promise<void>((resolve) =>
            setTimeout(resolve, DEADLINE_MS),
          );
          slices += 1;
        }
        return { ...outcome, slices };
      };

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
            deadlineMs: DEADLINE_MS,
          }),
        (): Promise<unknown> =>
          route.prepareSharedArtifactSourceInDaemon(baseParams, {
            deadlineMs: DEADLINE_MS,
          }),
        (): Promise<unknown> =>
          route.readSharedArtifactPageTitleInDaemon(baseParams, {
            deadlineMs: DEADLINE_MS,
          }),
      ]) {
        const {
          settled,
          error: caught,
          slices,
        } = await settleWithinSlices(invoke);
        expect(settled).toBe(true);
        expect(slices).toBeLessThan(SLICE_BUDGET);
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
      const acquire = await settleWithinSlices(() =>
        route.resolveSharedArtifactSourceInDaemon(baseParams, {
          deadlineMs: DEADLINE_MS,
        }),
      );
      expect(acquire.settled).toBe(true);
      expect(acquire.slices).toBeLessThan(SLICE_BUDGET);
      const acquireError = acquire.error;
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
