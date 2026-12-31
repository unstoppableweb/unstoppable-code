import {
  CORE_SOURCE_COMPOSITION_INSTRUCTION_DEFINITIONS,
  CoreWorkspaceSourceRepoInitializeResultSchema,
  CoreWorkspaceCompositionPromoteResultSchema,
  MUTATION_FENCE_RESERVED_WORKSPACE_IDS,
  type CoreWorkspaceSourceRepoInitializeParams,
  type CoreWorkspaceCompositionPromoteParams,
  type CoreWorkspaceSourceRepoInitializeResult,
  type CanopyCallerDescriptor,
} from '@canopy/protocol/canopy-core';
import {
  defineRuntimeModule,
  type RuntimeInstructionGuard,
  type RuntimeModule,
} from '../../../kernel/runtime-profile-graph';
import { CanopyOperationError } from '../../../runtime/errors';
import type { CanopyHandlerContext } from '../../../runtime/types';
import {
  assertStorageWriteAllowed,
  STORAGE_OWNERSHIP,
  type StorageHostPlatform,
} from '../../../storage';
import { deriveCoreLifecycleOperationId } from '../../workspace/lifecycle-commands';
import { validateId } from '../../identifiers';
import { toCoreLifecycleWireError } from '../../workspace/source-composition-wire-errors';
import type { WorkspaceConfigFile } from '../../workspace/workspace-config-types';
import { createW5ExpectedRevisionCheck } from '../boundary-operation';
import { createW5CommitLogFileStore } from '../commit-log-file-store';
import type { W5CompositionPaths } from '../composition-operation';
import { readNodeW5File } from '../file-store';
import { createW5KeyedOperationRunner } from '../keyed-operation';
import { w5RecordPathFor } from '../record-port/contract';
import { bindW5Storage, type W5StorageAdmission } from '../storage-binding';
import type { W5StorageTarget } from '../storage-target';
import { createWorkspaceIndexRepository } from '../workspace-index-repository';
import {
  createWorkspaceManifestRepository,
  type WorkspaceManifestRead,
} from '../workspace-manifest-repository';
import {
  normalizeActivitySectionOrder,
  type W5DaemonMetadataBindingOptions,
} from './daemon-binding';
import {
  WORKSPACE_MANIFEST_KEYS,
  WORKSPACE_MANIFEST_REPOSITORY_KEYS,
} from './manifest-keys';
import {
  applySourceChangesOnDaemon,
  type SourceChangeReach,
} from './source-changes';
import { w5DaemonReceiptCaller } from './receipt-caller';
import {
  createWorkspaceSourceRepoInitCommand,
  type PreparedWorkspaceSourceRepo,
} from './source-repo-init';

/*
 * `core.workspace.sourceRepo.initialize` on the daemon's W5 host (CAN-9912,
 * CAN-3819): creates and commits a multi-repo project's source repository
 * under `<data>/repos`, commits the W5 manifest binding, repairs existing
 * root worktrees, and saves the keyed receipt without leaking `sourceRepoPath`
 * on the wire (A5). Proven desktop peer only via its dedicated marker grant
 * (matching `core.workspace.type.convert`).
 */

const PROMOTE = 'core.workspace.composition.promote';
const APPLY = 'core.workspace.sourceChanges.apply';
const SOURCE_REPO_INIT = 'core.workspace.sourceRepo.initialize';

export const W5_HOSTED_SOURCE_REPO_INIT_OPERATIONS: readonly string[] = [
  SOURCE_REPO_INIT,
  PROMOTE,
  APPLY,
];

export const DAEMON_SOURCE_REPO_INIT_PEER_GRANT =
  'core.workspace.sourceRepo.write';
export const DAEMON_SOURCE_REPO_INIT_CALLER_GRANTS: Readonly<
  CanopyCallerDescriptor['grants']
> = [DAEMON_SOURCE_REPO_INIT_PEER_GRANT];

const DEFINITION =
  CORE_SOURCE_COMPOSITION_INSTRUCTION_DEFINITIONS[SOURCE_REPO_INIT];

export interface W5HostedSourceRepoInitReach {
  readonly sourceChanges: SourceChangeReach;
  normalizeWorkspaceConfig(read: WorkspaceManifestRead): {
    readonly config: WorkspaceConfigFile;
  };
  prepareSourceRepo(
    request: {
      readonly workspaceId: string;
      readonly workspaceName: string;
      readonly localConfig: WorkspaceConfigFile;
      readonly repoName?: string;
    },
    context: CanopyHandlerContext,
  ): Promise<PreparedWorkspaceSourceRepo>;
  repairExistingRootWorktrees(
    workspaceId: string,
    sourceRepoPath: string,
    context: CanopyHandlerContext,
  ): Promise<void>;
}

export interface W5HostedSourceRepoInitModuleOptions extends W5DaemonMetadataBindingOptions {
  /** The daemon's own OS (its PlatformServices), never a caller's claim. */
  readonly platform: StorageHostPlatform;
  readonly guard?: RuntimeInstructionGuard;
  readonly reach: W5HostedSourceRepoInitReach;
}

export function createW5HostedSourceRepoInitModule(
  options: W5HostedSourceRepoInitModuleOptions,
): RuntimeModule {
  const { host, platform, reach } = options;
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
    warn: options.warn ?? ((): void => undefined),
    readFile: options.readFile ?? readNodeW5File,
    admit: storage.admit,
    admitWrite: admitDaemonWrite,
  });
  const paths: W5CompositionPaths = {
    workspaceIndex: () => w5RecordPathFor(root, { kind: 'index' }),
    workspaceManifest: (workspaceId) =>
      w5RecordPathFor(root, { kind: 'manifest', workspaceId }),
    worktreeList: (workspaceId) =>
      w5RecordPathFor(root, { kind: 'worktrees', workspaceId }),
  };
  const index = createWorkspaceIndexRepository<string>({
    store,
    filePath: paths.workspaceIndex,
    storage: storage.workspaceIndex,
    normalizeActivitySectionOrder,
    onCommitted: (): void => undefined,
    onRefused: (): void => undefined,
  });
  const manifest = createWorkspaceManifestRepository({
    store,
    filePath: paths.workspaceManifest,
    storage: storage.workspaceManifest,
    knownFields: new Set(WORKSPACE_MANIFEST_KEYS),
    knownRepoFields: new Set(WORKSPACE_MANIFEST_REPOSITORY_KEYS),
  });
  const runKeyed = createW5KeyedOperationRunner({
    getReceiptStore: () => options.getReceiptStore?.(store) ?? store,
  });
  const checkExpectedRevision = createW5ExpectedRevisionCheck((...args) =>
    store.readRevisions(...args),
  );

  async function initialize(
    operation: typeof SOURCE_REPO_INIT | typeof PROMOTE,
    params:
      | CoreWorkspaceSourceRepoInitializeParams
      | CoreWorkspaceCompositionPromoteParams,
    context: CanopyHandlerContext,
  ): Promise<CoreWorkspaceSourceRepoInitializeResult> {
    if (!context.caller.grants.includes(DAEMON_SOURCE_REPO_INIT_PEER_GRANT))
      throw new CanopyOperationError({
        kind: 'permission_denied',
        message:
          'Initializing source control for this project is unavailable on this host.',
        details: { reason: 'caller-refused' },
        retry: { kind: 'never' },
      });
    if (MUTATION_FENCE_RESERVED_WORKSPACE_IDS.has(params.workspaceId))
      throw new CanopyOperationError({
        kind: 'permission_denied',
        message: 'This scope is read-only.',
        retry: { kind: 'never' },
      });
    const idempotencyKey = context.metadata.idempotencyKey;
    if (!idempotencyKey || params._meta.idempotencyKey !== idempotencyKey)
      throw new CanopyOperationError({
        kind: 'invalid_argument',
        message: 'A matching retry key is required.',
        retry: { kind: 'never' },
      });
    const releases: (() => void)[] = [];
    try {
      const command = createWorkspaceSourceRepoInitCommand({
        paths,
        validateId,
        withCommit: (commitOptions, run) =>
          store.withCommit(commitOptions, run),
        checkExpectedRevision,
        decision: {
          runKeyed: (input, decode, work) =>
            runKeyed(
              {
                ...input,
                admit: async () => {
                  const release = await options.guard?.(
                    operation,
                    params,
                    context,
                  );
                  if (release) releases.push(release);
                  await input.admit?.();
                },
              },
              decode,
              work,
            ),
          admitStorage: storage.admit,
          caller: (source) =>
            w5DaemonReceiptCaller(context.caller.principalId, source),
          isHostRefusal: (error) =>
            error instanceof CanopyOperationError &&
            error.payload.kind === 'unavailable',
        },
        index,
        manifest,
        storage: {
          index: storage.workspaceIndex,
          manifest: storage.workspaceManifest,
        },
        normalizeWorkspaceConfig: (document) =>
          reach.normalizeWorkspaceConfig({
            authority: 'ok',
            document,
            raw: JSON.stringify(document),
          }),
        prepareSourceRepo: (request) =>
          reach.prepareSourceRepo(request, context),
        repairExistingRootWorktrees: (workspaceId, sourceRepoPath) =>
          reach.repairExistingRootWorktrees(
            workspaceId,
            sourceRepoPath,
            context,
          ),
      });
      const initialized = await command({
        workspaceId: params.workspaceId,
        ...(params.expectedRevision !== undefined
          ? { expectedRevision: params.expectedRevision }
          : {}),
        ...('name' in params && { promotionName: params.name.trim() }),
        ...('repoName' in params && params.repoName !== undefined
          ? { repoName: params.repoName }
          : {}),
        idempotencyKey,
        source: 'desktop',
      });
      return CoreWorkspaceSourceRepoInitializeResultSchema.parse(initialized);
    } catch (error) {
      throw toCoreLifecycleWireError(
        CORE_SOURCE_COMPOSITION_INSTRUCTION_DEFINITIONS[operation],
        operation,
        error,
      );
    } finally {
      for (const release of releases) release();
    }
  }
  return defineRuntimeModule({
    name: 'core.workspace.sourceRepoInit',
    plane: 'core',
    definitions: {
      queries: {},
      instructions: {
        [SOURCE_REPO_INIT]: DEFINITION,
        [PROMOTE]: CORE_SOURCE_COMPOSITION_INSTRUCTION_DEFINITIONS[PROMOTE],
        [APPLY]: CORE_SOURCE_COMPOSITION_INSTRUCTION_DEFINITIONS[APPLY],
      },
      streams: {},
    },
    handlers: {
      queries: {},
      instructions: {
        [SOURCE_REPO_INIT]: (params, context) =>
          initialize(SOURCE_REPO_INIT, params, context),
        [PROMOTE]: async (params, context) => {
          const result = await initialize(PROMOTE, params, context);
          return CoreWorkspaceCompositionPromoteResultSchema.parse({
            workspaceId: result.workspaceId,
            operation: {
              operationId: deriveCoreLifecycleOperationId(
                context.caller.principalId,
                PROMOTE,
                params._meta.idempotencyKey,
              ),
              state: 'succeeded',
            },
          });
        },
        [APPLY]: async (params, context) => {
          if (
            !context.caller.grants.includes(
              DAEMON_SOURCE_REPO_INIT_PEER_GRANT,
            ) ||
            MUTATION_FENCE_RESERVED_WORKSPACE_IDS.has(params.workspaceId)
          )
            throw new CanopyOperationError({
              kind: 'permission_denied',
              message: 'This source change is unavailable to this caller.',
              retry: { kind: 'never' },
            });
          try {
            return await storage.admit(storage.project, () =>
              applySourceChangesOnDaemon(params, context, {
                options,
                store,
                runKeyed,
                paths,
                index,
                manifest,
              }),
            );
          } catch (error) {
            throw toCoreLifecycleWireError(
              CORE_SOURCE_COMPOSITION_INSTRUCTION_DEFINITIONS[APPLY],
              APPLY,
              error,
            );
          }
        },
      },
      streams: {},
    },
  });
}
