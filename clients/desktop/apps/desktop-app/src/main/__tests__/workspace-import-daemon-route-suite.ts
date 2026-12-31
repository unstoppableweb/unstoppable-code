import { CanopyClientError } from '@canopy/core-client';
import {
  CanopyOutcomeUnknownError,
  markCanopyAnswer,
} from '@canopy/core-client/outcome';
import {
  CanopyOperationError,
  type CanopyHandlerContext,
} from '@canopy/core-runtime';
import { createCoreWorkspaceImportRefusalModule } from '@canopy/core-runtime/node/workspace/import-refusal-module';
import {
  createCoreWorkspaceLifecycleHandlers,
  type CoreWorkspaceLifecycleHost,
} from '@canopy/core-runtime/node/workspace/lifecycle-commands';
import { DESKTOP_DISPATCH_TAG_PRINCIPAL } from '@canopy/core-runtime/runtime/dispatch-tag-scope';
import {
  CANOPY_DAEMON_LEASED_PRINCIPAL_ID,
  type CanopyCallerDescriptor,
  type CanopyErrorPayload,
  type CoreWorkspaceImportParams,
} from '@canopy/protocol/canopy-core';
import { createCoreWorkspaceLifecycleAdapter } from '../canopy-runtime/core-workspace-lifecycle-adapter';
import { LOCAL_DESKTOP_AUTHORITY_ID } from '../canopy-runtime/desktop-runtime-identity';
import {
  projectedWorkspaceLifecycleCommands,
  type WorkspaceLifecycleProjectionTarget,
} from '../canopy-runtime/workspace-lifecycle-dispatch';
import {
  createDaemonWorkspaceImportRoute,
  DAEMON_WORKSPACE_IMPORT_PLATFORMS,
  registerDaemonWorkspaceImportRoute,
  type DaemonWorkspaceImportClient,
} from '../lib/daemon-workspace-import-route';

const KEY = '00000000-0000-4000-8000-000000000031';
const META = { idempotencyKey: KEY };

const WINDOW_CALLER: CanopyCallerDescriptor = {
  principalId: 'local-desktop-user',
  clientInstanceId: 'window:1',
  authorityId: LOCAL_DESKTOP_AUTHORITY_ID,
  interfaceKind: 'desktop',
  grants: ['core.workspace.write'],
};

const RENDERER_CALLER: CanopyCallerDescriptor = {
  ...WINDOW_CALLER,
  principalId: 'local-desktop-renderer:1',
};

const FOREIGN_CALLER: CanopyCallerDescriptor = {
  ...WINDOW_CALLER,
  authorityId: 'foreign-authority',
};

const DAEMON_LEASED_PEER_CALLER: CanopyCallerDescriptor = {
  principalId: CANOPY_DAEMON_LEASED_PRINCIPAL_ID,
  clientInstanceId: 'electron-main:workspace-import',
  authorityId: LOCAL_DESKTOP_AUTHORITY_ID,
  interfaceKind: 'desktop',
  grants: ['core.workspace.write'],
  dispatchTagPrincipal: DESKTOP_DISPATCH_TAG_PRINCIPAL,
};

function handlerContext(
  caller: CanopyCallerDescriptor,
  options?: { readonly lease?: CanopyHandlerContext['lease'] },
): CanopyHandlerContext {
  return {
    requestId: 'req-1',
    caller,
    metadata: { idempotencyKey: KEY },
    signal: new AbortController().signal,
    ...(options?.lease !== undefined && { lease: options.lease }),
  };
}

async function refusalOf(run: () => unknown): Promise<CanopyErrorPayload> {
  try {
    await run();
  } catch (error) {
    if (error instanceof CanopyOperationError) return error.payload;
    throw error;
  }
  throw new Error('Expected operation to throw CanopyOperationError');
}

function provenPeerManifest(): DaemonWorkspaceImportClient['manifest'] {
  return {
    has: (_kind, op) =>
      op === 'core.workspace.import' || op === 'core.worktree.hooks.setPaused',
  };
}

export function registerWorkspaceImportRouteSuite(): void {
  describe('CAN-9912 desktop daemon route for core.workspace.import', () => {
    const IMPORT_PARAMS: CoreWorkspaceImportParams = {
      source: {
        kind: 'git_url',
        value: 'https://example.invalid/org/repo.git',
      },
      name: 'repo',
      _meta: META,
    };

    function makeAdapter(): ReturnType<
      typeof createCoreWorkspaceLifecycleAdapter
    > {
      const untouched = (): never => {
        throw new Error('Unexpected in-process host call');
      };
      const host: CoreWorkspaceLifecycleHost = {
        createWorkspace: untouched,
        importWorkspace: (request) => Promise.reject(request.refusal),
        createWorktree: untouched,
        archiveWorktree: untouched,
        deleteWorkspace: untouched,
        deleteWorktree: untouched,
        restoreArchive: untouched,
      };
      return createCoreWorkspaceLifecycleAdapter(host);
    }

    function expectedInProcessRefusal(
      params: CoreWorkspaceImportParams = IMPORT_PARAMS,
    ): Promise<CanopyErrorPayload> {
      return refusalOf(() =>
        createCoreWorkspaceLifecycleHandlers(
          {
            createWorkspace: () => {
              throw new Error('unused');
            },
            importWorkspace: (req) => Promise.reject(req.refusal),
            createWorktree: () => {
              throw new Error('unused');
            },
            archiveWorktree: () => {
              throw new Error('unused');
            },
            deleteWorkspace: () => {
              throw new Error('unused');
            },
            deleteWorktree: () => {
              throw new Error('unused');
            },
            restoreArchive: () => {
              throw new Error('unused');
            },
          },
          { authorityId: LOCAL_DESKTOP_AUTHORITY_ID },
        )['core.workspace.import'](params, handlerContext(WINDOW_CALLER)),
      );
    }

    it('enables win32, darwin, and linux on DAEMON_WORKSPACE_IMPORT_PLATFORMS', () => {
      expect(DAEMON_WORKSPACE_IMPORT_PLATFORMS).toEqual({
        darwin: true,
        linux: true,
        win32: true,
      });
    });

    it('routes admitted core.workspace.import wire calls to daemon on win32 and returns marked daemon refusal payload', async () => {
      const daemonModule = createCoreWorkspaceImportRefusalModule({
        authorityId: LOCAL_DESKTOP_AUTHORITY_ID,
      });
      const daemonHandler =
        daemonModule.handlers.instructions['core.workspace.import'];
      const instruction = jest.fn(
        async (
          op: string,
          params: CoreWorkspaceImportParams,
          options?: { metadata?: { idempotencyKey?: string } },
        ) => {
          expect(op).toBe('core.workspace.import');
          expect(options?.metadata?.idempotencyKey).toBe(KEY);
          try {
            return await daemonHandler(
              params,
              handlerContext(DAEMON_LEASED_PEER_CALLER, {
                lease: {
                  leaseId: 'lease-1',
                },
              }),
            );
          } catch (error) {
            if (error instanceof CanopyOperationError) {
              throw markCanopyAnswer(new CanopyClientError(error.payload));
            }
            throw error;
          }
        },
      );
      const client: DaemonWorkspaceImportClient = {
        instruction:
          instruction as unknown as DaemonWorkspaceImportClient['instruction'],
        signal: new AbortController().signal,
        manifest: provenPeerManifest(),
      };
      const unregister = registerDaemonWorkspaceImportRoute(
        createDaemonWorkspaceImportRoute({
          platform: 'win32',
          session: () => Promise.resolve(client),
          unreachableReason: () => null,
        }),
      );
      try {
        const adapter = makeAdapter();
        const payload = await refusalOf(() =>
          adapter.instructions['core.workspace.import'](
            IMPORT_PARAMS,
            handlerContext(WINDOW_CALLER),
          ),
        );
        expect(instruction).toHaveBeenCalledTimes(1);
        expect(payload).toEqual(await expectedInProcessRefusal());
        expect(payload).toMatchObject({
          kind: 'capability_unavailable',
          details: { reason: 'unserved', fields: ['source.value'] },
        });

        // Refused and foreign callers never touch the daemon.
        const rendererPayload = await refusalOf(() =>
          adapter.instructions['core.workspace.import'](
            IMPORT_PARAMS,
            handlerContext(RENDERER_CALLER),
          ),
        );
        expect(rendererPayload.kind).toBe('permission_denied');
        const foreignPayload = await refusalOf(() =>
          adapter.instructions['core.workspace.import'](
            IMPORT_PARAMS,
            handlerContext(FOREIGN_CALLER),
          ),
        );
        expect(foreignPayload.kind).toBe('permission_denied');
        expect(instruction).toHaveBeenCalledTimes(1);
      } finally {
        unregister();
      }
    });

    it('keeps in-process IPC projections for importFolder and importRemote without contacting daemon', async () => {
      const session = jest.fn();
      const unregister = registerDaemonWorkspaceImportRoute(
        createDaemonWorkspaceImportRoute({
          platform: 'linux',
          session,
          unreachableReason: () => null,
        }),
      );
      try {
        const adapter = makeAdapter();
        const target: WorkspaceLifecycleProjectionTarget = {
          dispatcher: {
            instruction: ((
              operation: 'core.workspace.import',
              params: CoreWorkspaceImportParams,
              options?: {
                caller: CanopyCallerDescriptor;
                metadata?: { idempotencyKey: string };
              },
            ) =>
              adapter.instructions[operation](params, {
                requestId: 'proj-1',
                caller: options?.caller ?? WINDOW_CALLER,
                metadata: options?.metadata ?? {},
                signal: new AbortController().signal,
              })) as WorkspaceLifecycleProjectionTarget['dispatcher']['instruction'],
          },
          caller: WINDOW_CALLER,
        };
        const projected = projectedWorkspaceLifecycleCommands(target);
        const folderResult = await projected.importFolder('/repo/alpha', () =>
          Promise.resolve('imported-folder'),
        );
        const remoteResult = await projected.importRemote(
          { remoteUrl: 'https://example.invalid/org/repo.git', name: 'repo' },
          () => Promise.resolve('imported-remote'),
        );
        expect(folderResult).toBe('imported-folder');
        expect(remoteResult).toBe('imported-remote');
        expect(session).not.toHaveBeenCalled();
      } finally {
        unregister();
      }
    });

    it('skips daemon send when attached without peer proof and falls back to local refusal on typed client disconnects, latched/unoffered daemon, and refuses unexpected result as internal', async () => {
      const adapter = makeAdapter();
      const expected = await expectedInProcessRefusal();

      // Attached non-peer desktop (offers import, lacks peer-only marker):
      // never sends and refuses locally with the documented capability_unavailable.
      const nonPeerInstruction = jest.fn();
      const nonPeerClient: DaemonWorkspaceImportClient = {
        instruction: nonPeerInstruction,
        signal: new AbortController().signal,
        manifest: { has: (_kind, op) => op === 'core.workspace.import' },
      };
      let unregister = registerDaemonWorkspaceImportRoute(
        createDaemonWorkspaceImportRoute({
          platform: 'darwin',
          session: () => Promise.resolve(nonPeerClient),
          unreachableReason: () => null,
        }),
      );
      try {
        expect(
          await refusalOf(() =>
            adapter.instructions['core.workspace.import'](
              IMPORT_PARAMS,
              handlerContext(WINDOW_CALLER),
            ),
          ),
        ).toEqual(expected);
        expect(nonPeerInstruction).not.toHaveBeenCalled();
      } finally {
        unregister();
      }

      // Latched unreachable.
      unregister = registerDaemonWorkspaceImportRoute(
        createDaemonWorkspaceImportRoute({
          platform: 'darwin',
          reachable: () => false,
          session: () => Promise.reject(new Error('should not connect')),
          unreachableReason: () => 'reconnect_failed',
        }),
      );
      try {
        expect(
          await refusalOf(() =>
            adapter.instructions['core.workspace.import'](
              IMPORT_PARAMS,
              handlerContext(WINDOW_CALLER),
            ),
          ),
        ).toEqual(expected);
      } finally {
        unregister();
      }

      // Session setup failure with no unreachable reason (e.g. pre-handoff
      // refusal) still falls back cleanly without reporting an internal error.
      const onFallback = jest.fn();
      unregister = registerDaemonWorkspaceImportRoute(
        createDaemonWorkspaceImportRoute({
          platform: 'darwin',
          session: () =>
            Promise.reject(
              new CanopyClientError({
                kind: 'failed_precondition',
                message: 'Workspace records startup is not available.',
                retry: { kind: 'never' },
              }),
            ),
          unreachableReason: () => null,
          onFallback,
        }),
      );
      try {
        expect(
          await refusalOf(() =>
            adapter.instructions['core.workspace.import'](
              IMPORT_PARAMS,
              handlerContext(WINDOW_CALLER),
            ),
          ),
        ).toEqual(expected);
        expect(onFallback).not.toHaveBeenCalled();
      } finally {
        unregister();
      }

      // Unoffered operation.
      const unofferedClient: DaemonWorkspaceImportClient = {
        instruction: jest.fn(),
        signal: new AbortController().signal,
        manifest: { has: () => false },
      };
      unregister = registerDaemonWorkspaceImportRoute(
        createDaemonWorkspaceImportRoute({
          platform: 'win32',
          session: () => Promise.resolve(unofferedClient),
          unreachableReason: () => null,
        }),
      );
      try {
        expect(
          await refusalOf(() =>
            adapter.instructions['core.workspace.import'](
              IMPORT_PARAMS,
              handlerContext(WINDOW_CALLER),
            ),
          ),
        ).toEqual(expected);
      } finally {
        unregister();
      }

      // Typed client transport disconnects (unmarked CanopyClientError /
      // CanopyOutcomeUnknownError) must NOT be mistaken for daemon refusals:
      // they retain the promised local capability_unavailable refusal.
      const disconnectErrors: readonly Error[] = [
        new CanopyClientError({
          kind: 'cancelled',
          message: 'Transport connection closed.',
          retry: { kind: 'never' },
        }),
        new CanopyOutcomeUnknownError(),
        new Error('socket closed'),
      ];
      for (const disconnectError of disconnectErrors) {
        const lostClient: DaemonWorkspaceImportClient = {
          instruction: jest.fn().mockRejectedValue(disconnectError),
          signal: new AbortController().signal,
          manifest: provenPeerManifest(),
        };
        unregister = registerDaemonWorkspaceImportRoute(
          createDaemonWorkspaceImportRoute({
            platform: 'linux',
            session: () => Promise.resolve(lostClient),
            unreachableReason: () => null,
          }),
        );
        try {
          expect(
            await refusalOf(() =>
              adapter.instructions['core.workspace.import'](
                IMPORT_PARAMS,
                handlerContext(WINDOW_CALLER),
              ),
            ),
          ).toEqual(expected);
        } finally {
          unregister();
        }
      }

      // Unexpected success is refused as internal.
      const unexpectedClient: DaemonWorkspaceImportClient = {
        instruction: jest.fn().mockResolvedValue({
          workspaceId: 'bad',
        }),
        signal: new AbortController().signal,
        manifest: provenPeerManifest(),
      };
      unregister = registerDaemonWorkspaceImportRoute(
        createDaemonWorkspaceImportRoute({
          platform: 'linux',
          session: () => Promise.resolve(unexpectedClient),
          unreachableReason: () => null,
        }),
      );
      try {
        const internalPayload = await refusalOf(() =>
          adapter.instructions['core.workspace.import'](
            IMPORT_PARAMS,
            handlerContext(WINDOW_CALLER),
          ),
        );
        expect(internalPayload.kind).toBe('internal');
      } finally {
        unregister();
      }
    });
  });
}
