import { join } from 'node:path';
import {
  CORE_WORKSPACE_REFERENCE_REPO_INSTRUCTION_DEFINITIONS,
  CORE_WORKSPACE_REFERENCE_REPO_STREAM_DEFINITIONS,
  CORE_WORKSPACE_SETTINGS_QUERY_DEFINITIONS,
  WORKER_GIT_GRANTS,
  type CoreWorkspaceReferenceRepoStatusEventsItem,
  type CoreWorkspaceSettingsGetResult,
} from '@canopy/protocol/canopy-core';
import {
  defineRuntimeModule,
  type RuntimeModule,
} from '../../kernel/runtime-profile-graph';
import { CanopyOperationError } from '../../runtime/errors';
import type {
  CanopyHandlerContext,
  CanopyStreamSink,
} from '../../runtime/types';
import { isValidId } from '../identifiers';
import type { CanopyJsonSourcePort } from '../script/canopy-json-port';
import { readNodeW5File } from '../w5/file-store';
import { createW5RecordImageReaders } from '../w5/record-image-repositories';
import { worktreeCheckoutName } from '../w5/worktree-storage-keys';
import type { ReadOnlyDirectoryInputs } from '../filesystem/read-only-directory-inputs';
import { createBaselineFileIndexHandler } from './baseline-file-index';
import {
  createCoworkFileIndexHandler,
  createCoworkFolderReader,
} from './cowork-file-index';
import type { CoreWorkspaceDriftReadOptions } from './core-workspace-read-module';
import {
  inspectReferenceRepo,
  type ReferenceRepoProbePorts,
} from './reference-repo-probe';
import * as owner from './reference-repo-status-owner';
import { overlaySourceRepos } from './source-overlay';
import { computeWorkspaceDriftIssues } from './workspace-drift';
import { LEGACY_WORKTREE_CHECKOUTS_DIR } from './worktree-checkout-location';

type ConfigFile = Extract<
  Awaited<ReturnType<CanopyJsonSourcePort['read']>>,
  { kind: 'valid' }
>['file'];

export interface CoreWorkspaceReferenceRepoModuleOptions extends CoreWorkspaceDriftReadOptions {
  readonly probe: ReferenceRepoProbePorts;
  /** The Files module's walk inputs, for Home's baseline and Cowork file indexes. */
  readonly fileIndexInputs: Pick<ReadOnlyDirectoryInputs, 'searchOptions'>;
}

function invalid(message: string): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'invalid_argument',
    message,
    retry: { kind: 'never' },
  });
}

const isGitWriter = (context: CanopyHandlerContext): boolean =>
  context.caller.grants.includes(WORKER_GIT_GRANTS.write);

/** Refreshes start shadow writes: the caller must hold the Git write too. */
function assertGitWriter(context: CanopyHandlerContext): void {
  if (!isGitWriter(context))
    throw new CanopyOperationError({
      kind: 'permission_denied',
      message: 'Effective grants do not authorize the operation.',
      retry: { kind: 'never' },
    });
}

export {
  createReferenceRepoProbePorts,
  inspectReferenceRepo,
} from './reference-repo-probe';

/**
 * `workspace:read-settings-data` and the reference repository status owner
 * on core-daemon (CAN-9912). The settings read is main's composition over the
 * W5 manifest image, the reference checkouts' config files and the owner's
 * cached status. It writes nothing; only the owner's `health` probes write a
 * repository shadow, through the daemon's own fenced dispatch.
 */
export function createCoreWorkspaceReferenceRepoModule(
  options: CoreWorkspaceReferenceRepoModuleOptions,
): RuntimeModule {
  const workspacesRoot = join(options.dataRoot, 'workspaces');
  const manifests = createW5RecordImageReaders({
    root: () => workspacesRoot,
    store: { read: readNodeW5File },
  }).manifest();
  const sinks = new Set<
    CanopyStreamSink<CoreWorkspaceReferenceRepoStatusEventsItem>
  >();
  const referenceRoot = async (configured: string): Promise<string> => {
    try {
      const resolved = await options.repoRoot(configured);
      return resolved.trim() ? resolved : configured;
    } catch {
      return configured;
    }
  };
  // An invalid file fails the read, as main's `readCanopyJson` did.
  const configAt = async (dir: string): Promise<ConfigFile | null> => {
    const verdict = await options.canopyJson.read(dir);
    if (verdict.kind === 'invalid')
      throw new CanopyOperationError({
        kind: 'failed_precondition',
        message: verdict.message,
        retry: { kind: 'never' },
      });
    return verdict.kind === 'valid' ? verdict.file : null;
  };
  const { fileIndexInputs, probe } = options;
  const baselineFileIndex = createBaselineFileIndexHandler({
    config: async (workspaceId) => {
      const detail = options.normalizer.normalizeWorkspaceConfig(
        await manifests.read(workspaceId),
      );
      if (detail.authority === 'unreadable')
        throw new CanopyOperationError({
          kind: 'failed_precondition',
          message: "This project's configuration can't be read.",
          retry: { kind: 'never' },
        });
      return detail.config;
    },
    referenceRoot,
    ...probe.baseline,
    inputs: (signal) => fileIndexInputs.searchOptions(signal, 'mentions'),
  });
  const coworkFileIndex = createCoworkFileIndexHandler({
    folder: createCoworkFolderReader(options),
    inputs: (signal) => fileIndexInputs.searchOptions(signal, 'mentions'),
  });
  return defineRuntimeModule({
    name: 'core.workspace.referenceRepo',
    plane: 'core',
    services: [
      {
        name: 'core.workspace.referenceRepo',
        plane: 'core',
        start: () =>
          owner.startPolling({
            probe: (workspaceId) =>
              inspectReferenceRepo(options.probe, workspaceId),
            emit: (event) => {
              for (const sink of sinks)
                if (sink.emit(event) === null) sinks.delete(sink);
            },
          }),
        stop: {
          4: () => {
            owner.stopPolling();
            sinks.clear();
          },
        },
      },
    ],
    definitions: {
      queries: CORE_WORKSPACE_SETTINGS_QUERY_DEFINITIONS,
      instructions: CORE_WORKSPACE_REFERENCE_REPO_INSTRUCTION_DEFINITIONS,
      streams: CORE_WORKSPACE_REFERENCE_REPO_STREAM_DEFINITIONS,
    },
    handlers: {
      queries: {
        'core.workspace.settings.get': async (
          { workspaceId, worktreeId },
          context,
        ) => {
          if (!isValidId(workspaceId)) throw invalid('Invalid workspaceId');
          if (worktreeId !== undefined && !isValidId(worktreeId))
            throw invalid('Invalid worktreeId');
          const { config } = options.normalizer.normalizeWorkspaceConfig(
            await manifests.read(workspaceId),
          );
          const checkoutRoot =
            config.worktreeCheckoutRoot ?? LEGACY_WORKTREE_CHECKOUTS_DIR;
          const worktreeRoot = (id: string, worktree: string): string =>
            join(
              workspacesRoot,
              id,
              checkoutRoot,
              worktreeCheckoutName(id, worktree),
            );
          const single = config.type === 'single-repo';
          let referenceRepoPath: string | undefined;
          let manifest: Awaited<ReturnType<typeof configAt>> = null;
          let referenceRepoStatus:
            | ReturnType<typeof owner.getCachedStatus>
            | undefined;
          if (single && config.repoPath) {
            referenceRepoPath = await referenceRoot(config.repoPath);
            manifest = await configAt(referenceRepoPath);
          } else if (config.sourceRepoPath) {
            referenceRepoPath = await referenceRoot(config.sourceRepoPath);
            // The read's refresh may end in a shadow write: only a caller
            // that may start one queues it (main's peer holds both grants).
            if (isGitWriter(context)) owner.requestRefresh(workspaceId);
            referenceRepoStatus = owner.getCachedStatus(workspaceId);
          }
          const source = single ? undefined : config.sourceRepoPath;
          const sourceManifest = source
            ? await configAt(await referenceRoot(source))
            : null;
          const overlay =
            sourceManifest &&
            Object.prototype.hasOwnProperty.call(sourceManifest, 'repos')
              ? overlaySourceRepos(config, sourceManifest)
              : undefined;
          const drift = await computeWorkspaceDriftIssues(
            config,
            workspaceId,
            worktreeId,
            {
              productName: options.productName,
              workspaceDir: (id) => join(workspacesRoot, id),
              worktreeRootDir: worktreeRoot,
              projectReferenceRepoPath: referenceRoot,
              workspaceReferenceRepoPath: referenceRoot,
              configFileCandidates: (dir) => options.canopyJson.candidates(dir),
              readConfigFile: (dir) => options.canopyJson.read(dir),
            },
          );
          // A worktree's own checkout shows its branch's manifest.
          const worktreeManifest = worktreeId
            ? await configAt(worktreeRoot(workspaceId, worktreeId))
            : null;
          const result = {
            manifest: worktreeManifest ?? (single ? manifest : sourceManifest),
            localConfig: config,
            effectiveRepos: overlay?.repos ?? config.repos,
            sourceRepoPath: source,
            referenceRepoPath,
            referenceRepoStatus,
            suppressedManifestRepos: overlay?.suppressedManifestRepos ?? [],
            unresolvedManifestRepoIds: overlay?.unresolvedManifestRepoIds ?? [],
            driftIssues: drift.issues,
            driftTargetPath: drift.targetCanopyJsonPath,
            driftWorktreeId: worktreeId,
          };
          // JSON text drops undefined members, as the IPC reply did.
          return JSON.parse(
            JSON.stringify(result),
          ) as CoreWorkspaceSettingsGetResult;
        },
        // CAN-9912 G3: may fetch a shadow, so the Git write is needed too.
        'core.workspace.baselineFileIndex.get': (params, context) => {
          assertGitWriter(context);
          if (!isValidId(params.workspaceId))
            throw invalid('Invalid workspaceId');
          return baselineFileIndex(params, context);
        },
        // CAN-9912: the Cowork folder; the handler checks the Files read.
        'core.workspace.coworkFileIndex.get': (params, context) => {
          if (!isValidId(params.workspaceId))
            throw invalid('Invalid workspaceId');
          return coworkFileIndex(params, context);
        },
      },
      instructions: {
        'core.workspace.referenceRepo.refresh': (
          { workspaceId, force },
          context,
        ) => {
          assertGitWriter(context);
          if (!isValidId(workspaceId)) throw invalid('Invalid workspaceId');
          owner.requestRefresh(workspaceId, force);
          return {};
        },
        'core.workspace.referenceRepo.tracked.sync': (params, context) => {
          assertGitWriter(context);
          // Ids only: each probe resolves the id from the daemon's records.
          const ids = params.workspaceIds.filter(isValidId);
          owner.syncTrackedWorkspaces(
            ids,
            new Set(params.preserveWorkspaceIds.filter(isValidId)),
          );
          return {};
        },
      },
      streams: {
        'core.workspace.referenceRepo.status.events': (
          _params,
          _context,
          sink,
        ) => {
          sinks.add(sink);
          // A reopened stream missed what the owner emitted meanwhile.
          for (const event of owner.cachedStatusEvents()) sink.emit(event);
          return Promise.resolve(() => {
            sinks.delete(sink);
          });
        },
      },
    },
  });
}
