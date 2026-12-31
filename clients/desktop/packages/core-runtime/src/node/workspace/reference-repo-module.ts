import { realpath } from 'node:fs/promises';
import { join, resolve as resolvePath, win32 } from 'node:path';
import {
  CORE_WORKSPACE_REFERENCE_REPO_INSTRUCTION_DEFINITIONS,
  CORE_WORKSPACE_REFERENCE_REPO_STREAM_DEFINITIONS,
  CORE_WORKSPACE_SETTINGS_QUERY_DEFINITIONS,
  WORKER_GIT_GRANTS,
  type CoreWorkspaceProjectFactsEntry,
  type CoreWorkspaceReferenceRepoStatusEventsItem,
  type CoreWorkspaceSettingsGetResult,
} from '@canopy/protocol/canopy-core';
import { normalizeRepoRemote } from '@canopy/protocol/memory-sync';
import type { PlatformOperatingSystem } from '../../platform/platform-services';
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
import {
  createHomeEnvironmentDiscoveryHandlers,
  type HomeEnvironmentDiscoveryPorts,
} from './home-environment-discover';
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

export type CoreWorkspaceHomeEnvironmentRuntimePorts = Omit<
  HomeEnvironmentDiscoveryPorts,
  | 'resolveCoworkRoot'
  | 'resolveBaselineConfig'
  | 'referenceRoot'
  | 'probeOrigin'
  | 'ensureShadow'
  | 'now'
>;

export interface CoreWorkspaceReferenceRepoModuleOptions extends CoreWorkspaceDriftReadOptions {
  readonly probe: ReferenceRepoProbePorts;
  /**
   * The Files module's walk inputs (for Home's baseline and Cowork file
   * indexes) plus its shared daemon Git host `toplevel` read for project facts.
   */
  readonly fileIndexInputs: Pick<
    ReadOnlyDirectoryInputs,
    'searchOptions' | 'readRepositoryToplevel' | 'operatingSystem'
  >;
  /**
   * Daemon provider discovery ports for `core.workspace.homeEnvironment.discover`
   * and `core.workspace.worktreeEnvironment.discover` (CAN-9912).
   */
  readonly homeEnvironment?: CoreWorkspaceHomeEnvironmentRuntimePorts;
  /** Explicit host operating system override (defaults to `fileIndexInputs.operatingSystem ?? null`). */
  readonly platform?: PlatformOperatingSystem;
  /** Clock for the project-facts remote cache TTL (`Date.now` by default). */
  readonly now?: () => number;
}

/** How long a repository's normalized origin is reused before Git is asked again. */
const PROJECT_FACTS_REMOTE_TTL_MS = 60_000;
const PROJECT_FACTS_REMOTE_CACHE_LIMIT = 2_048;
/** Shared cap on concurrent project-facts Git probes across all callers. */
const PROJECT_FACTS_MAX_CONCURRENCY = 8;

interface CachedProjectFactsRemote {
  readonly address: string | null | undefined;
  readonly readAt: number;
}

type ProjectFactsProbeOutcome =
  | { readonly kind: 'ok'; readonly address: string | null | undefined }
  | { readonly kind: 'failed' }
  | { readonly kind: 'aborted' };

interface InFlightProjectFactsProbe {
  readonly repoPath: string;
  readonly controller: AbortController;
  readonly settled: Promise<ProjectFactsProbeOutcome>;
  waiterCount: number;
  finished: boolean;
  cancelQueued: (() => void) | null;
}

/**
 * Normalizes a filesystem path for exact checkout-root equality across
 * symlinks, trailing separators, and Windows slash/casing/extended-prefix forms.
 */
async function normalizeRootForComparison(
  target: string,
  platform: PlatformOperatingSystem | null,
): Promise<string> {
  let resolved: string;
  try {
    resolved = await realpath(target);
  } catch {
    resolved =
      platform === 'win32' ? win32.resolve(target) : resolvePath(target);
  }
  if (platform === 'win32') {
    let normalized = resolved.replace(/\//g, '\\');
    if (normalized.startsWith('\\\\?\\UNC\\')) {
      normalized = `\\\\${normalized.slice('\\\\?\\UNC\\'.length)}`;
    } else if (normalized.startsWith('\\\\?\\')) {
      normalized = normalized.slice('\\\\?\\'.length);
    }
    normalized = win32.normalize(normalized);
    if (normalized.length > 3 && normalized.endsWith('\\')) {
      normalized = normalized.slice(0, -1);
    }
    return normalized.toLowerCase();
  }
  const normalized = resolvePath(resolved);
  return normalized.length > 1 && normalized.endsWith('/')
    ? normalized.slice(0, -1)
    : normalized;
}

async function mapWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  signal: AbortSignal,
  worker: (item: T) => Promise<R>,
): Promise<R[]> {
  if (items.length === 0) return [];
  const results = new Array<R>(items.length);
  let nextIndex = 0;
  const runWorker = async (): Promise<void> => {
    while (nextIndex < items.length) {
      signal.throwIfAborted();
      const index = nextIndex;
      nextIndex += 1;
      results[index] = await worker(items[index]);
    }
  };
  const workerCount = Math.min(limit, items.length);
  await Promise.all(Array.from({ length: workerCount }, () => runWorker()));
  return results;
}

/**
 * Credential-free `host/path` key matching desktop `repositoryKeyOf`, or null
 * for a local path, `file:` URL, bundle or malformed remote.
 */
function normalizedRepositoryKey(remote: string): string | null {
  const key = normalizeRepoRemote(remote)?.remoteKey;
  return key !== undefined &&
    normalizeRepoRemote(`https://${key}.git`)?.remoteKey === key
    ? key
    : null;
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
  const now = options.now ?? Date.now;
  const platform: PlatformOperatingSystem | null =
    options.platform ?? options.fileIndexInputs.operatingSystem ?? null;
  const projectFactsRemotes = new Map<string, CachedProjectFactsRemote>();
  const inFlightProjectFactsProbes = new Map<
    string,
    InFlightProjectFactsProbe
  >();
  let activeProjectFactsProbes = 0;
  const queuedProjectFactsProbes: Array<() => void> = [];

  const pumpProjectFactsQueue = (): void => {
    while (
      activeProjectFactsProbes < PROJECT_FACTS_MAX_CONCURRENCY &&
      queuedProjectFactsProbes.length > 0
    ) {
      const next = queuedProjectFactsProbes.shift();
      next?.();
    }
  };

  const cacheProjectFactsRemote = (
    repoPath: string,
    address: string | null | undefined,
  ): void => {
    const at = now();
    if (projectFactsRemotes.size >= PROJECT_FACTS_REMOTE_CACHE_LIMIT) {
      for (const [key, entry] of projectFactsRemotes) {
        if (at - entry.readAt >= PROJECT_FACTS_REMOTE_TTL_MS) {
          projectFactsRemotes.delete(key);
        }
      }
      if (projectFactsRemotes.size >= PROJECT_FACTS_REMOTE_CACHE_LIMIT) {
        const oldest = projectFactsRemotes.keys().next().value;
        if (oldest !== undefined) projectFactsRemotes.delete(oldest);
      }
    }
    projectFactsRemotes.set(repoPath, { address, readAt: at });
  };

  const readToplevel = (
    repoPath: string,
    signal: AbortSignal,
  ): Promise<string | null> => {
    if (options.probe.readToplevel) {
      return options.probe.readToplevel(repoPath, signal);
    }
    if (options.fileIndexInputs.readRepositoryToplevel) {
      return options.fileIndexInputs.readRepositoryToplevel(repoPath, signal);
    }
    return Promise.reject(new Error('Git toplevel read host is unavailable.'));
  };

  const startProjectFactsProbe = (
    cacheKey: string,
    repoPath: string,
    requireExactRoot: boolean,
  ): InFlightProjectFactsProbe => {
    const controller = new AbortController();
    let resolveSettled: (outcome: ProjectFactsProbeOutcome) => void = () =>
      undefined;
    const settled = new Promise<ProjectFactsProbeOutcome>((resolve) => {
      resolveSettled = resolve;
    });
    const probe: InFlightProjectFactsProbe = {
      repoPath,
      controller,
      settled,
      waiterCount: 0,
      finished: false,
      cancelQueued: null,
    };
    const finishProbe = (outcome: ProjectFactsProbeOutcome): void => {
      if (probe.finished) return;
      probe.finished = true;
      probe.cancelQueued = null;
      if (inFlightProjectFactsProbes.get(cacheKey) === probe) {
        inFlightProjectFactsProbes.delete(cacheKey);
      }
      if (outcome.kind === 'ok') {
        cacheProjectFactsRemote(cacheKey, outcome.address);
      }
      resolveSettled(outcome);
    };
    const runProbe = async (): Promise<void> => {
      activeProjectFactsProbes += 1;
      try {
        if (controller.signal.aborted) {
          finishProbe({ kind: 'aborted' });
          return;
        }
        if (requireExactRoot) {
          // For multi-repo source folders, confirm the discovered Git checkout
          // root equals the recorded folder so a plain directory nested inside
          // a parent Git checkout never inherits the parent's origin; linked
          // worktrees report their own root here. Single-repo checkouts and
          // explicitly selected member repos preserve normal Git discovery for
          // imported subfolders.
          const toplevel = await readToplevel(repoPath, controller.signal);
          if (controller.signal.aborted) {
            finishProbe({ kind: 'aborted' });
            return;
          }
          if (toplevel === null) {
            finishProbe({ kind: 'ok', address: undefined });
            return;
          }
          const [resolvedRecorded, resolvedToplevel] = await Promise.all([
            normalizeRootForComparison(repoPath, platform),
            normalizeRootForComparison(toplevel, platform),
          ]);
          if (controller.signal.aborted) {
            finishProbe({ kind: 'aborted' });
            return;
          }
          if (resolvedRecorded !== resolvedToplevel) {
            finishProbe({ kind: 'ok', address: undefined });
            return;
          }
        }
        const remote = await options.probe.readOriginUrl(
          repoPath,
          controller.signal,
        );
        if (controller.signal.aborted) {
          finishProbe({ kind: 'aborted' });
          return;
        }
        const key = remote === null ? null : normalizedRepositoryKey(remote);
        finishProbe({
          kind: 'ok',
          address: key === null ? null : `https://${key}.git`,
        });
      } catch {
        finishProbe(
          controller.signal.aborted ? { kind: 'aborted' } : { kind: 'failed' },
        );
      } finally {
        activeProjectFactsProbes -= 1;
        pumpProjectFactsQueue();
      }
    };

    inFlightProjectFactsProbes.set(cacheKey, probe);
    if (activeProjectFactsProbes < PROJECT_FACTS_MAX_CONCURRENCY) {
      void runProbe();
    } else {
      const startFromQueue = (): void => {
        probe.cancelQueued = null;
        if (controller.signal.aborted) {
          finishProbe({ kind: 'aborted' });
          return;
        }
        void runProbe();
      };
      probe.cancelQueued = (): void => {
        const index = queuedProjectFactsProbes.indexOf(startFromQueue);
        if (index !== -1) queuedProjectFactsProbes.splice(index, 1);
        finishProbe({ kind: 'aborted' });
      };
      queuedProjectFactsProbes.push(startFromQueue);
    }
    return probe;
  };

  const projectFactsAddressOf = async (
    repoPath: string,
    signal: AbortSignal,
    requireExactRoot: boolean,
  ): Promise<string | null | undefined> => {
    signal.throwIfAborted();
    const cacheKey = requireExactRoot ? `root:${repoPath}` : `repo:${repoPath}`;
    const at = now();
    const cached = projectFactsRemotes.get(cacheKey);
    if (cached && at - cached.readAt < PROJECT_FACTS_REMOTE_TTL_MS) {
      return cached.address;
    }
    const existing = inFlightProjectFactsProbes.get(cacheKey);
    const probe =
      existing && !existing.finished && !existing.controller.signal.aborted
        ? existing
        : startProjectFactsProbe(cacheKey, repoPath, requireExactRoot);
    probe.waiterCount += 1;
    let released = false;
    const releaseWaiter = (): void => {
      if (released) return;
      released = true;
      probe.waiterCount -= 1;
      if (probe.waiterCount === 0 && !probe.finished) {
        if (inFlightProjectFactsProbes.get(cacheKey) === probe) {
          inFlightProjectFactsProbes.delete(cacheKey);
        }
        probe.controller.abort(signal.reason);
        probe.cancelQueued?.();
      }
    };
    const outcome = await new Promise<ProjectFactsProbeOutcome>(
      (resolve, reject) => {
        const onAbort = (): void => {
          releaseWaiter();
          reject(
            signal.reason instanceof Error
              ? signal.reason
              : new Error('Aborted'),
          );
        };
        if (signal.aborted) {
          onAbort();
          return;
        }
        signal.addEventListener('abort', onAbort, { once: true });
        void probe.settled.then((result) => {
          signal.removeEventListener('abort', onAbort);
          releaseWaiter();
          if (signal.aborted) {
            reject(
              signal.reason instanceof Error
                ? signal.reason
                : new Error('Aborted'),
            );
            return;
          }
          resolve(result);
        });
      },
    );
    return outcome.kind === 'ok' ? outcome.address : undefined;
  };

  const readWorkspaceProjectFacts = async (
    workspaceId: string,
    signal: AbortSignal,
  ): Promise<CoreWorkspaceProjectFactsEntry | null> => {
    signal.throwIfAborted();
    const detail = options.normalizer.normalizeWorkspaceConfig(
      await manifests.read(workspaceId),
    );
    signal.throwIfAborted();
    if (detail.authority !== 'ok' || detail.ownerMalformed) return null;
    const { config } = detail;
    const repositoryRemotes: (string | null)[] = [];
    if (config.type === 'single-repo' && config.repoPath) {
      repositoryRemotes.push(
        (await projectFactsAddressOf(config.repoPath, signal, false)) ?? null,
      );
    } else if (config.type === 'multi-repo') {
      // A multi-repo source folder that is not a Git checkout root is left out.
      const root = config.sourceRepoPath
        ? await projectFactsAddressOf(config.sourceRepoPath, signal, true)
        : undefined;
      if (root !== undefined) repositoryRemotes.push(root);
      const listed = await Promise.all(
        config.repos.map((repo) =>
          projectFactsAddressOf(repo.repoPath, signal, false),
        ),
      );
      for (const address of listed) repositoryRemotes.push(address ?? null);
    }
    return {
      cloudBinding: config.cloudBinding ?? null,
      repositoryRemotes,
    };
  };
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
  const coworkFolder = createCoworkFolderReader(options);
  const coworkFileIndex = createCoworkFileIndexHandler({
    folder: coworkFolder,
    inputs: (signal) => fileIndexInputs.searchOptions(signal, 'mentions'),
  });
  const homeEnvironmentHandlers = options.homeEnvironment
    ? createHomeEnvironmentDiscoveryHandlers({
        ...options.homeEnvironment,
        resolveCoworkRoot: coworkFolder,
        resolveBaselineConfig: async (workspaceId) => {
          const detail = options.normalizer.normalizeWorkspaceConfig(
            await manifests.read(workspaceId),
          );
          if (detail.authority === 'absent') return null;
          if (detail.authority === 'unreadable') {
            throw new CanopyOperationError({
              kind: 'failed_precondition',
              message: "This project's configuration can't be read.",
              retry: { kind: 'never' },
            });
          }
          return detail.config;
        },
        referenceRoot,
        probeOrigin: probe.baseline.origin,
        ensureShadow:
          probe.baseline.ensureDiscoveryShadow ?? probe.baseline.ensureShadow,
        now,
      })
    : undefined;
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
            for (const probe of inFlightProjectFactsProbes.values()) {
              probe.controller.abort(new Error('Module stopped'));
              probe.cancelQueued?.();
            }
            inFlightProjectFactsProbes.clear();
            queuedProjectFactsProbes.length = 0;
            projectFactsRemotes.clear();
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
        // CAN-9912: credential-free project matching facts for this computer's
        // own windows (`remote-control:computer-project-facts`).
        'core.workspace.projectFacts.read': async (params, context) => {
          const ids = new Set<string>();
          for (const workspaceId of params.workspaceIds) {
            if (!isValidId(workspaceId)) throw invalid('Invalid workspaceId');
            ids.add(workspaceId);
          }
          const entries = await mapWithConcurrency(
            Array.from(ids),
            PROJECT_FACTS_MAX_CONCURRENCY,
            context.signal,
            async (workspaceId) => {
              context.signal.throwIfAborted();
              try {
                return [
                  workspaceId,
                  await readWorkspaceProjectFacts(workspaceId, context.signal),
                ] as const;
              } catch (error) {
                if (context.signal.aborted) throw error;
                // An unreadable or missing project matches by nothing: omitted.
                return [workspaceId, null] as const;
              }
            },
          );
          const facts: Record<string, CoreWorkspaceProjectFactsEntry> = {};
          for (const [workspaceId, entry] of entries) {
            if (entry !== null) facts[workspaceId] = entry;
          }
          return { facts };
        },
        'core.workspace.homeEnvironment.discover': (params, context) => {
          if (!homeEnvironmentHandlers) {
            throw new CanopyOperationError({
              kind: 'capability_unavailable',
              message: 'Home environment discovery is unavailable.',
              retry: { kind: 'never' },
            });
          }
          return homeEnvironmentHandlers.discoverHomeEnvironment(
            params,
            context,
          );
        },
        'core.workspace.worktreeEnvironment.discover': (params, context) => {
          if (!homeEnvironmentHandlers) {
            throw new CanopyOperationError({
              kind: 'capability_unavailable',
              message: 'Worktree environment discovery is unavailable.',
              retry: { kind: 'never' },
            });
          }
          return homeEnvironmentHandlers.discoverWorktreeEnvironment(
            params,
            context,
          );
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
