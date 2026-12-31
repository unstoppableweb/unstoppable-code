import { realpath } from 'node:fs/promises';
import { resolve } from 'node:path';
import {
  CORE_WORKSPACE_BOUND_CREATE_GRANTS,
  CORE_WORKSPACE_BOUND_CREATE_INSTRUCTION_DEFINITIONS,
  CoreWorkspaceBoundCreateResultSchema,
  type CanopyCallerDescriptor,
} from '@canopy/protocol/canopy-core';
import {
  defineRuntimeModule,
  type RuntimeInstructionGuard,
  type RuntimeModule,
} from '../../../kernel/runtime-profile-graph';
import { CanopyOperationError } from '../../../runtime/errors';
import {
  assertStorageWriteAllowed,
  STORAGE_OWNERSHIP,
  type StorageHostPlatform,
} from '../../../storage';
import type { GitRepositoryReader } from '../../git/repository-reads';
import { entryPresent } from '../../workspace/worktree-checkout-location';
import {
  createW5CommitLogFileStore,
  type W5CommitLogHostPort,
} from '../commit-log-file-store';
import { createW5CompositionLocks } from '../composition-operation';
import { readNodeW5File } from '../file-store';
import type { W5HostPathFlavor } from '../host-path-fingerprint';
import { w5RecordPathFor } from '../record-port/contract';
import { bindW5Storage, type W5StorageAdmission } from '../storage-binding';
import type { W5StorageTarget } from '../storage-target';
import { createWorkspaceIndexRepository } from '../workspace-index-repository';
import { createWorkspaceManifestRepository } from '../workspace-manifest-repository';
import {
  createWorktreeListRepository,
  type W5WorktreeListRow,
} from '../worktree-list-repository';
import {
  createW5BoundCreateCommands,
  toBoundCreateWireError,
} from './bound-create';
import {
  WORKSPACE_MANIFEST_KEYS,
  WORKSPACE_MANIFEST_REPOSITORY_KEYS,
} from './manifest-keys';

/*
 * `core.workspace.bound.create` on the daemon's W5 host (CAN-9907 L0 D1):
 * the organization project setup's bound single-repo and multi-repo creates.
 * They write organization bindings, so only the launching desktop's proven
 * peer reaches them, through the peer-only `core.workspace.boundCreate.write`
 * grant. The module composes its own W5 store over the host's commit-log
 * port with the `daemon` writer principal, as each hosted W5 module does.
 */

const CREATE = 'core.workspace.bound.create';

export const W5_HOSTED_BOUND_CREATE_OPERATIONS: readonly string[] =
  Object.freeze(
    Object.keys(CORE_WORKSPACE_BOUND_CREATE_INSTRUCTION_DEFINITIONS),
  );

/** Granted to the launching desktop's proven peer only. */
export const DAEMON_WORKSPACE_BOUND_CREATE_CALLER_GRANTS: Readonly<
  CanopyCallerDescriptor['grants']
> = [CORE_WORKSPACE_BOUND_CREATE_GRANTS.write];

/** Bounds each identity probe, as the folder inspection's Git reads are. */
const COMMON_DIR_TIMEOUT_MS = 10_000;

export interface W5HostedBoundCreateModuleOptions {
  readonly host: W5CommitLogHostPort;
  readonly pathFlavor: W5HostPathFlavor;
  /**
   * The daemon's own OS (its PlatformServices), never a caller's claim: it
   * decides platform-scoped storage rows and a first manifest's worktree
   * checkout root.
   */
  readonly platform: StorageHostPlatform;
  /** The daemon's worker-plane Git reader; absent, single-repo creates refuse. */
  readonly git: () => GitRepositoryReader | undefined;
  /** The daemon's instruction guard (its mutation fence), released once settled. */
  readonly guard?: RuntimeInstructionGuard;
}

/** `core.workspace.bound.create` on the daemon's W5 host. */
export function createW5HostedBoundCreateModule(
  options: W5HostedBoundCreateModuleOptions,
): RuntimeModule {
  const { host, platform } = options;
  const { root } = host;
  const admitDaemonStorage: W5StorageAdmission = (targets, operation) => {
    for (const target of targets)
      assertStorageWriteAllowed(
        target.namespace,
        target.writer,
        STORAGE_OWNERSHIP,
        platform,
      );
    return operation();
  };
  const admitDaemonWrite = <T>(
    target: W5StorageTarget,
    write: () => Promise<T>,
  ): Promise<T> => {
    assertStorageWriteAllowed(
      target.namespace,
      target.writer,
      STORAGE_OWNERSHIP,
      platform,
    );
    return write();
  };
  const storage = bindW5Storage('daemon', admitDaemonStorage);
  const store = createW5CommitLogFileStore({
    getHost: () => host,
    warn: (): void => undefined,
    readFile: readNodeW5File,
    admit: storage.admit,
    admitWrite: admitDaemonWrite,
  });
  const paths = {
    workspaceIndex: (): string => w5RecordPathFor(root, { kind: 'index' }),
    workspaceManifest: (workspaceId: string): string =>
      w5RecordPathFor(root, { kind: 'manifest', workspaceId }),
    worktreeList: (workspaceId: string): string =>
      w5RecordPathFor(root, { kind: 'worktrees', workspaceId }),
  };
  const commands = createW5BoundCreateCommands({
    root,
    pathFlavor: options.pathFlavor === 'win32' ? 'win32' : 'posix',
    platform,
    withCommit: (commitOptions, work) => store.withCommit(commitOptions, work),
    admit: (targets, run) => storage.admit(targets, run),
    storage,
    reservations: {
      reserve: (input) => store.reserve(input),
      releaseReservation: (id) => store.releaseReservation(id),
    },
    capture: async (request) =>
      store.capture
        ? { capture: (await store.capture(request)).capture }
        : undefined,
    index: createWorkspaceIndexRepository<string>({
      store,
      filePath: paths.workspaceIndex,
      storage: storage.workspaceIndex,
      normalizeActivitySectionOrder: (): undefined => undefined,
      // W5e publishes each applied decision once.
      onCommitted: (): void => undefined,
      onRefused: (): void => undefined,
    }),
    manifests: createWorkspaceManifestRepository({
      store,
      filePath: paths.workspaceManifest,
      storage: storage.workspaceManifest,
      knownFields: new Set(WORKSPACE_MANIFEST_KEYS),
      knownRepoFields: new Set(WORKSPACE_MANIFEST_REPOSITORY_KEYS),
    }),
    lists: createWorktreeListRepository<W5WorktreeListRow>({
      store,
      filePath: paths.worktreeList,
      storage: storage.worktreeList,
      knownRowFields: new Set(),
      readRow: (row) => row,
    }),
    locks: createW5CompositionLocks(paths),
    commonDir: async (repoPath, signal) => {
      const git = options.git();
      if (!git)
        throw new CanopyOperationError({
          kind: 'capability_unavailable',
          message: 'Adding this project is unavailable on this host.',
          retry: { kind: 'never' },
        });
      const raw = (
        await git.read({ kind: 'common-dir' }, repoPath, {
          signal: AbortSignal.any([
            signal,
            AbortSignal.timeout(COMMON_DIR_TIMEOUT_MS),
          ]),
          environment: undefined,
        })
      ).trim();
      if (!raw) throw new Error('Git returned an empty common dir');
      // One spelling across processes (macOS /var and /private/var).
      return realpath(resolve(repoPath, raw));
    },
    entryPresent,
  });
  return defineRuntimeModule({
    name: 'core.workspace.bound',
    plane: 'core',
    definitions: {
      queries: {},
      instructions: CORE_WORKSPACE_BOUND_CREATE_INSTRUCTION_DEFINITIONS,
      streams: {},
    },
    handlers: {
      queries: {},
      instructions: {
        [CREATE]: async (params, context) => {
          if (
            !context.caller.grants.includes(
              CORE_WORKSPACE_BOUND_CREATE_GRANTS.write,
            )
          )
            throw new CanopyOperationError({
              kind: 'permission_denied',
              message: 'Adding this project is unavailable on this host.',
              details: { reason: 'caller-refused' },
              retry: { kind: 'never' },
            });
          const release = await options.guard?.(CREATE, params, context);
          try {
            return CoreWorkspaceBoundCreateResultSchema.parse(
              await commands.create(params, context.signal),
            );
          } catch (error) {
            throw toBoundCreateWireError(error);
          } finally {
            if (release) release();
          }
        },
      },
      streams: {},
    },
  });
}
