import { lstat, mkdir, readdir, realpath, stat } from 'node:fs/promises';
import { basename, isAbsolute, join, resolve, win32 } from 'node:path';
import {
  CORE_WORKSPACE_LOCAL_REPOSITORY_CONFIG_MAX_BYTES,
  CORE_WORKSPACE_LOCAL_REPOSITORY_GRANTS,
  CORE_WORKSPACE_LOCAL_REPOSITORY_LIST_MAX,
  CORE_WORKSPACE_LOCAL_REPOSITORY_QUERY_DEFINITIONS,
  CORE_WORKSPACE_LOCAL_REPOSITORY_SELECTION_REVISION,
  CoreWorkspaceLocalRepositoryManifestSchema,
  projectOriginEndpoint,
  type CanopyJsonValue,
  type CoreWorkspaceLocalRepository,
  type CoreWorkspaceImportCheckResult,
  type CoreWorkspaceLocalRepositorySelectionResolveResult,
  type CoreWorkspaceStartPageResolveResult,
  type WorkerGitRemoteEndpoint,
} from '@canopy/protocol/canopy-core';
import {
  normalizeRepositoryCloneUrl,
  repositoryNameFromCloneUrl,
} from '@canopy/protocol/remote-control/shell';
import { remoteUrlsMatch } from '@canopy/protocol/repository-remote-url';
import {
  isProjectStartPage,
  type ProjectStartPage,
} from '@canopy/protocol/start-page';
import { classifyPersistedWorkspaceOwner } from '@canopy/protocol/workspace-owner';
import {
  defineRuntimeModule,
  type RuntimeModule,
} from '../../kernel/runtime-profile-graph';
import type { PlatformOperatingSystem } from '../../platform/platform-services';
import {
  CanopyOperationError,
  canopyDeadlineExceededError,
} from '../../runtime/errors';
import type { CanopyHandlerContext } from '../../runtime/types';
import {
  GitRepositoryReadError,
  type GitRepositoryReader,
} from '../git/repository-reads';
import { validateId } from '../identifiers';
import type { CanopyJsonSourcePort } from '../script/canopy-json-port';
import { readNodeW5File } from '../w5/file-store';
import { createW5RecordImageReaders } from '../w5/record-image-repositories';
import { worktreeCheckoutNameOfRow } from '../w5/worktree-storage-keys';
import { gitReferenceRepoRoot } from './daemon-workspace-instructions';
import { normalizeCoworkSettings } from './workspace-config-normalizer';
import { worktreeCheckoutRootOfManifest } from './worktree-checkout-location';

export const CORE_WORKSPACE_LOCAL_REPOSITORY_OPERATIONS: readonly string[] =
  Object.keys(CORE_WORKSPACE_LOCAL_REPOSITORY_QUERY_DEFINITIONS);

export const CORE_WORKSPACE_LOCAL_REPOSITORY_CALLER_GRANTS = [
  CORE_WORKSPACE_LOCAL_REPOSITORY_GRANTS.read,
] as const;

export interface DaemonLocalRepositoryModuleOptions {
  readonly dataRoot: string;
  readonly git: Pick<GitRepositoryReader, 'read'>;
  readonly canopyJson: Pick<CanopyJsonSourcePort, 'read'>;
  readonly windowPreflightClientInstanceId?: string;
  readonly threadPoolSize?: string | undefined;
  readonly withGitSelectionSettlement?: <T>(
    run: () => Promise<T>,
  ) => Promise<T>;
  readonly gitTimeoutMs: number;
  readonly hostAbsolute?: (path: string) => boolean;
  readonly platform: PlatformOperatingSystem;
}

function invalid(
  code:
    | 'core.workspace.localRepository.invalidPath'
    | 'core.workspace.localRepository.invalidRemoteUrl',
  message: string,
): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'invalid_argument',
    code,
    message,
    retry: { kind: 'never' },
  });
}

function absolutePath(value: string, message: string): string {
  const path = value.trim();
  if (!path || !isAbsolute(path))
    throw invalid('core.workspace.localRepository.invalidPath', message);
  return path;
}

async function pathExists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
}

const LIST_PROBE_CONCURRENCY = 8;

function wireManifest(file: unknown): CanopyJsonValue {
  const value: unknown = JSON.parse(JSON.stringify(file));
  const checked = CoreWorkspaceLocalRepositoryManifestSchema.safeParse(value);
  if (!checked.success)
    throw new CanopyOperationError({
      kind: 'resource_exhausted',
      code: 'core.workspace.localRepository.configTooLarge',
      message: `canopy.json is larger than ${CORE_WORKSPACE_LOCAL_REPOSITORY_CONFIG_MAX_BYTES} bytes.`,
      retry: { kind: 'never' },
    });
  return checked.data;
}

interface TrackedWorkspace {
  readonly id: string;
  readonly type: 'single-repo' | 'multi-repo' | 'cowork';
  readonly document: Readonly<Record<string, unknown>>;
}

function stringField(
  document: Readonly<Record<string, unknown>>,
  key: string,
): string | undefined {
  const value = document[key];
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function manifestType(
  document: Readonly<Record<string, unknown>>,
): TrackedWorkspace['type'] {
  return document.type === 'single-repo' ||
    document.type === 'multi-repo' ||
    document.type === 'cowork'
    ? document.type
    : typeof document.repoPath === 'string'
      ? 'single-repo'
      : 'multi-repo';
}

function trackedFolder(workspace: TrackedWorkspace): string | undefined {
  if (workspace.type === 'single-repo') {
    const repoPath = stringField(workspace.document, 'repoPath');
    return repoPath && isAbsolute(repoPath) ? repoPath : undefined;
  }
  if (workspace.type === 'multi-repo')
    return stringField(workspace.document, 'sourceRepoPath');
  return undefined;
}

const TRACKING_READ_CONCURRENCY = 16;

async function mapBounded<T, R>(
  concurrency: number,
  items: readonly T[],
  signal: AbortSignal,
  map: (item: T) => Promise<R>,
): Promise<R[]> {
  const results: R[] = [];
  for (let start = 0; start < items.length; start += concurrency) {
    signal.throwIfAborted();
    results.push(
      ...(await Promise.all(items.slice(start, start + concurrency).map(map))),
    );
  }
  return results;
}

async function resolveRealPath(path: string): Promise<string> {
  return realpath(path).catch(() => resolve(path));
}

function selectionCheckTimedOut(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'deadline_exceeded',
    code: 'core.workspace.localRepository.checkTimedOut',
    message: 'Checking the folder took too long. Try again in a moment.',
    details: { effects: 'none' },
    retry: { kind: 'same_request' },
  });
}

function selectionCheckFailed(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'unavailable',
    code: 'core.workspace.localRepository.checkFailed',
    message: 'Could not check the folder with Git. Try again in a moment.',
    details: { effects: 'none' },
    retry: { kind: 'same_request' },
  });
}

function windowsVolumeRoot(target: string): string | null {
  const normalized = win32.normalize(target);
  const { root } = win32.parse(normalized);
  if (!/^(?:[A-Za-z]:\\|\\\\(?![?.]\\)[^\\]+\\[^\\]+\\)$/.test(root))
    return null;
  if (normalized === root) return null;
  return root;
}

function workspaceUnreadable(workspaceId: string): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'unavailable',
    code: 'core.workspace.localRepository.workspaceUnreadable',
    message: `Project ${workspaceId} could not be read. Try again in a moment.`,
    retry: { kind: 'same_request' },
  });
}

interface RepositoryReadContext extends CanopyHandlerContext {
  readonly withinDeadline?: <T>(step: () => Promise<T>) => Promise<T>;
  readonly withinCheckout?: <T>(
    probe: (signal: AbortSignal) => Promise<T>,
  ) => Promise<T | null>;
  readonly holdUntilSettled?: (work: Promise<unknown>) => void;
}

async function probeCheckout<T>(
  probe: (signal: AbortSignal) => Promise<T>,
  parent: AbortSignal,
  unfinished: Set<Promise<unknown>>,
): Promise<T | null> {
  parent.throwIfAborted();
  const checkout = new AbortController();
  let timer: NodeJS.Timeout | undefined;
  const expired = new Promise<null>((resolve) => {
    timer = setTimeout(() => {
      checkout.abort();
      resolve(null);
    }, 30_000);
    timer.unref();
  });
  const work = probe(AbortSignal.any([parent, checkout.signal]));
  try {
    return await Promise.race([work, expired]);
  } finally {
    clearTimeout(timer);
    if (checkout.signal.aborted) {
      unfinished.add(work);
      const release = (): void => {
        unfinished.delete(work);
      };
      void work.then(release, release);
    }
  }
}

function reserveWindowReads(
  module: RuntimeModule,
  isWindow: (context: CanopyHandlerContext) => boolean,
  options: DaemonLocalRepositoryModuleOptions,
): RuntimeModule {
  const size = Number.parseInt(options.threadPoolSize ?? '4', 10);
  const limit = size > 1 ? Math.min(3, size - 1) : 0;
  let active = 0;
  const queries: Record<string, RuntimeModule['handlers']['queries'][string]> =
    {};
  for (const [name, read] of Object.entries(module.handlers.queries)) {
    queries[name] = async (params, context): Promise<unknown> => {
      if (isWindow(context)) return read(params, context);
      if (active >= limit)
        throw new CanopyOperationError({
          kind: 'resource_exhausted',
          message:
            'Too many project checks are running. Try again in a moment.',
          retry: { kind: 'same_request' },
        });

      const timeout = new AbortController();
      const signal = AbortSignal.any([context.signal, timeout.signal]);
      let expire: () => void;
      let publish: (result: unknown) => void;
      const reply = new Promise<unknown>((resolve, reject) => {
        publish = resolve;
        expire = (): void => {
          reject(
            name === 'core.workspace.localRepository.selection.resolve'
              ? selectionCheckTimedOut()
              : canopyDeadlineExceededError(),
          );
          timeout.abort();
        };
      });
      const unfinished = new Set<Promise<unknown>>();
      const withinDeadline = async <T>(step: () => Promise<T>): Promise<T> => {
        signal.throwIfAborted();
        const timer = setTimeout(expire, 30_000);
        timer.unref();
        try {
          return await step();
        } catch (error) {
          if (
            error instanceof GitRepositoryReadError &&
            (error.code === 'deadline_exceeded' || error.code === 'timeout')
          )
            expire();
          throw error;
        } finally {
          clearTimeout(timer);
        }
      };
      const listing = name === 'core.workspace.localRepository.list';
      const run = async (): Promise<unknown> => {
        active++;
        try {
          const scheduled: RepositoryReadContext = {
            ...context,
            signal,
            withinDeadline,
            withinCheckout: (probe) => probeCheckout(probe, signal, unfinished),
            holdUntilSettled: (pending) => {
              unfinished.add(pending);
              const release = (): void => {
                unfinished.delete(pending);
              };
              void pending.then(release, release);
            },
          };
          const invoke = async (): Promise<unknown> => {
            const result = await read(params, scheduled);
            if (listing) publish(result);
            return result;
          };
          return await (options.withGitSelectionSettlement
            ? options.withGitSelectionSettlement(invoke)
            : invoke());
        } finally {
          if (unfinished.size)
            void Promise.allSettled(unfinished).then(() => {
              active--;
            });
          else active--;
        }
      };
      const work = listing ? run() : withinDeadline(run);
      return Promise.race([work, reply]);
    };
  }
  return { ...module, handlers: { ...module.handlers, queries } };
}

export function createDaemonLocalRepositoryModule(
  options: DaemonLocalRepositoryModuleOptions,
): RuntimeModule {
  const isWindow = (context: CanopyHandlerContext): boolean =>
    options.windowPreflightClientInstanceId !== undefined &&
    context.caller.clientInstanceId === options.windowPreflightClientInstanceId;
  const windowsHost = options.platform === 'win32';
  const defaultDirectory = join(options.dataRoot, 'repos');
  const workspacesRoot = join(options.dataRoot, 'workspaces');
  const readers = createW5RecordImageReaders({
    root: () => workspacesRoot,
    store: { read: readNodeW5File },
  });
  const indexReader = readers.index(() => undefined);
  const manifestReader = readers.manifest();
  const worktreesReader = readers.worktrees((row) => row);
  const referenceRepoRoot = gitReferenceRepoRoot(
    options.git,
    options.gitTimeoutMs,
  );

  const listTrackedWorkspaces = async (
    concurrency: number,
    signal: AbortSignal,
  ): Promise<TrackedWorkspace[]> => {
    const index = await indexReader.read();
    if (index.authority === 'unreadable') throw workspaceUnreadable('index');
    const entries = [...index.entries].sort(
      (left, right) => left.order - right.order,
    );
    const workspaces = await mapBounded(
      concurrency,
      entries,
      signal,
      async (entry): Promise<TrackedWorkspace | null> => {
        const read = await manifestReader.read(entry.id).catch(() => null);
        if (read?.authority !== 'ok') return null;
        if (
          entry.type === 'multi-repo' &&
          manifestType(read.document) !== 'multi-repo'
        )
          return null;
        return { id: entry.id, type: entry.type, document: read.document };
      },
    );
    return workspaces.filter(
      (workspace): workspace is TrackedWorkspace => workspace !== null,
    );
  };

  const manifestStartPage = async (
    dir: string,
  ): Promise<ProjectStartPage | undefined> => {
    try {
      const verdict = await options.canopyJson.read(dir);
      if (verdict.kind !== 'valid') return undefined;
      const startPage: unknown = Reflect.get(verdict.file, 'startPage');
      return isProjectStartPage(startPage) ? startPage : undefined;
    } catch {
      return undefined;
    }
  };

  const checkoutName = async (
    workspaceId: string,
    worktreeId: string,
  ): Promise<string> => {
    const read = await worktreesReader.read(workspaceId).catch(() => null);
    const row =
      read?.authority === 'ok'
        ? read.worktrees.find((candidate) => candidate.uuid === worktreeId)
        : undefined;
    return row ? worktreeCheckoutNameOfRow(row) : worktreeId;
  };

  const referenceRoot = async (
    configured: string,
    signal: AbortSignal,
  ): Promise<string> => {
    try {
      const root = await referenceRepoRoot(configured, signal);
      return root.trim() ? root : configured;
    } catch {
      signal.throwIfAborted();
      return configured;
    }
  };

  const gitRead = (
    read: Parameters<GitRepositoryReader['read']>[0],
    cwd: string,
    signal: AbortSignal,
  ): Promise<string> =>
    options.git.read(read, cwd, {
      signal: AbortSignal.any([
        signal,
        AbortSignal.timeout(options.gitTimeoutMs),
      ]),
      environment: undefined,
    });

  const projectOrigin = async (
    repoPath: string,
    signal: AbortSignal,
  ): Promise<WorkerGitRemoteEndpoint | null> => {
    const names = await gitRead({ kind: 'remote-names' }, repoPath, signal);
    if (!names.split(/\r?\n/).includes('origin')) return null;
    let output: string;
    try {
      output = await gitRead({ kind: 'origin-url' }, repoPath, signal);
    } catch (error) {
      if (
        error instanceof GitRepositoryReadError &&
        error.code === 'exit_status' &&
        error.exitCode === 2 &&
        !error.directoryUnentered
      )
        return null;
      throw error;
    }
    const url = output.replace(windowsHost ? /\r?\n$/ : /\n$/, '');
    if (!url || /[\r\n]/.test(url)) throw selectionCheckFailed();
    return projectOriginEndpoint(url);
  };

  const isGitRepo = async (
    dir: string,
    signal: AbortSignal,
  ): Promise<boolean> => {
    try {
      await gitRead({ kind: 'git-dir' }, dir, signal);
      return true;
    } catch {
      return false;
    }
  };

  const repoName = async (dir: string, signal: AbortSignal): Promise<string> =>
    basename((await gitRead({ kind: 'toplevel' }, dir, signal)).trim());

  const ensureDefaultDirectory = async (): Promise<string> => {
    await mkdir(defaultDirectory, { recursive: true });
    return defaultDirectory;
  };

  const module = defineRuntimeModule({
    name: 'core.workspace.localRepository',
    plane: 'core',
    schemaRevisions: {
      'core.workspace.localRepository.selection.resolve':
        CORE_WORKSPACE_LOCAL_REPOSITORY_SELECTION_REVISION,
    },
    definitions: {
      queries: CORE_WORKSPACE_LOCAL_REPOSITORY_QUERY_DEFINITIONS,
      instructions: {},
      streams: {},
    },
    handlers: {
      queries: {
        'core.workspace.localRepository.defaultDirectory.get': async () => ({
          path: await ensureDefaultDirectory(),
        }),
        'core.workspace.localRepository.list': async (
          _params,
          context: RepositoryReadContext,
        ) => {
          const step =
            context.withinDeadline ??
            (<T>(run: () => Promise<T>): Promise<T> => run());
          const directory = await step(ensureDefaultDirectory);
          const candidates: string[] = [];
          try {
            for (const name of await step(() => readdir(directory))) {
              context.signal.throwIfAborted();
              if (name.startsWith('.')) continue;
              const path = join(directory, name);
              if (
                (await step(() => lstat(path)).catch(() => null))?.isDirectory()
              )
                candidates.push(path);
            }
          } catch {
            context.signal.throwIfAborted();
            return { repositories: [] };
          }
          const repositories: CoreWorkspaceLocalRepository[] = [];
          const probe = async (
            path: string,
          ): Promise<CoreWorkspaceLocalRepository | null> => {
            const inspect = async (
              signal: AbortSignal,
            ): Promise<CoreWorkspaceLocalRepository | null> => {
              await gitRead({ kind: 'git-dir' }, path, signal);
              signal.throwIfAborted();
              const name = await repoName(path, signal);
              return name ? { name, path } : null;
            };
            try {
              return await (context.withinCheckout
                ? context.withinCheckout(inspect)
                : inspect(context.signal));
            } catch {
              return null;
            }
          };
          for (
            let start = 0;
            start < candidates.length &&
            repositories.length < CORE_WORKSPACE_LOCAL_REPOSITORY_LIST_MAX;
            start += LIST_PROBE_CONCURRENCY
          ) {
            context.signal.throwIfAborted();
            const batch = await Promise.all(
              candidates
                .slice(start, start + LIST_PROBE_CONCURRENCY)
                .map(probe),
            );
            context.signal.throwIfAborted();
            for (const entry of batch) if (entry) repositories.push(entry);
          }
          return {
            repositories: repositories.slice(
              0,
              CORE_WORKSPACE_LOCAL_REPOSITORY_LIST_MAX,
            ),
          };
        },
        'core.workspace.localRepository.cloneDestination.probe': async (
          params,
          context,
        ) => {
          const remoteUrl = normalizeRepositoryCloneUrl(params.remoteUrl);
          if (!remoteUrl)
            throw invalid(
              'core.workspace.localRepository.invalidRemoteUrl',
              'Remote URL is required',
            );
          const destinationDir = absolutePath(
            params.destinationDir,
            'Destination directory must be an absolute path',
          );
          const name = repositoryNameFromCloneUrl(remoteUrl);
          if (!name || name.length > 1024)
            throw invalid(
              'core.workspace.localRepository.invalidRemoteUrl',
              'Unable to determine repository name from URL',
            );
          const candidatePath = join(destinationDir, name);
          if (!(await pathExists(candidatePath)))
            return {
              repoName: name,
              candidateExists: false,
              reusablePath: null,
            };
          let reusablePath: string | null = null;
          try {
            if (await isGitRepo(candidatePath, context.signal)) {
              const existing = (
                await gitRead(
                  { kind: 'origin-url' },
                  candidatePath,
                  context.signal,
                ).catch(() => '')
              ).trim();
              if (existing && remoteUrlsMatch(existing, remoteUrl))
                reusablePath = candidatePath;
            }
          } catch {}
          return { repoName: name, candidateExists: true, reusablePath };
        },
        'core.workspace.import.check': async (
          params,
          context,
        ): Promise<CoreWorkspaceImportCheckResult> => {
          const repoPath = params.repoPath;
          if (!repoPath || !isAbsolute(repoPath))
            throw invalid(
              'core.workspace.localRepository.invalidPath',
              'repoPath must be an absolute path',
            );
          if (!(await isGitRepo(repoPath, context.signal)))
            return { status: 'not-tracked' };
          const concurrency = isWindow(context) ? TRACKING_READ_CONCURRENCY : 1;
          const workspaces = await listTrackedWorkspaces(
            concurrency,
            context.signal,
          );
          const folder = await resolveRealPath(repoPath);
          const matches = (
            await mapBounded(
              concurrency,
              workspaces,
              context.signal,
              async (workspace) => {
                const tracked = trackedFolder(workspace);
                if (tracked === undefined) return null;
                if (
                  tracked !== repoPath &&
                  (await resolveRealPath(tracked)) !== folder
                )
                  return null;
                if (workspace.type === 'multi-repo') {
                  const verdict = await options.canopyJson
                    .read(await referenceRoot(tracked, context.signal))
                    .catch(() => null);
                  if (verdict === null || verdict.kind === 'invalid')
                    return null;
                }
                return workspace;
              },
            )
          ).filter((workspace) => workspace !== null);
          const [duplicate, conflict] = matches;
          if (!duplicate) return { status: 'not-tracked' };
          if (conflict)
            throw new CanopyOperationError({
              kind: 'failed_precondition',
              code: 'core.workspace.localRepository.conflictingBindings',
              message: 'Repository has conflicting tracked workspace bindings',
              retry: { kind: 'never' },
            });
          const owner = classifyPersistedWorkspaceOwner(
            duplicate.document.owner,
          );
          return {
            status: 'already-tracked',
            workspaceId: duplicate.id,
            owner: owner.kind === 'organization' ? { ...owner.owner } : null,
          };
        },
        'core.workspace.startPage.resolve': async (
          { workspaceId, worktreeId },
          context,
        ): Promise<CoreWorkspaceStartPageResolveResult> => {
          try {
            validateId(workspaceId, 'workspaceId');
            if (worktreeId !== undefined) validateId(worktreeId, 'worktreeId');
          } catch {
            throw invalid(
              'core.workspace.localRepository.invalidPath',
              'A start page read needs valid project and worktree ids.',
            );
          }
          const read = await manifestReader.read(workspaceId).catch(() => null);
          const document: Readonly<Record<string, unknown>> =
            read?.authority === 'ok' ? read.document : {};
          const type = manifestType(document);
          if (type === 'cowork') {
            const startPage = normalizeCoworkSettings(
              document.cowork,
            )?.startPage;
            return {
              resolved: startPage ? { startPage, source: 'cowork' } : null,
            };
          }
          if (document.startPage === null) return { resolved: null };
          if (isProjectStartPage(document.startPage))
            return {
              resolved: { startPage: document.startPage, source: 'local' },
            };
          if (worktreeId) {
            const worktreeRoot = join(
              workspacesRoot,
              workspaceId,
              worktreeCheckoutRootOfManifest(document),
              await checkoutName(workspaceId, worktreeId),
            );
            const startPage = await manifestStartPage(worktreeRoot);
            if (startPage) return { resolved: { startPage, source: 'source' } };
          }
          const configured =
            type === 'single-repo'
              ? stringField(document, 'repoPath')
              : stringField(document, 'sourceRepoPath');
          if (!configured) return { resolved: null };
          const startPage = await manifestStartPage(
            await referenceRoot(configured, context.signal),
          );
          return {
            resolved: startPage ? { startPage, source: 'source' } : null,
          };
        },
        'core.workspace.localRepository.config.read': async (params) => {
          const repoPath = absolutePath(
            params.repoPath,
            'Repository path must be an absolute path',
          );
          const verdict = await options.canopyJson.read(repoPath);
          if (verdict.kind === 'missing') return { manifest: null };
          if (verdict.kind === 'invalid')
            throw new CanopyOperationError({
              kind: 'failed_precondition',
              code: 'core.workspace.localRepository.invalidConfig',
              message: verdict.message.slice(0, 4096),
              retry: { kind: 'never' },
            });
          return { manifest: wireManifest(verdict.file) };
        },
        'core.workspace.localRepository.selection.resolve': async (
          params,
          context: RepositoryReadContext,
        ): Promise<CoreWorkspaceLocalRepositorySelectionResolveResult> => {
          const repoPath = params.repoPath;
          if (!repoPath || !(options.hostAbsolute ?? isAbsolute)(repoPath))
            throw invalid(
              'core.workspace.localRepository.invalidPath',
              'Repository path must be an absolute path',
            );
          const budget = AbortSignal.timeout(options.gitTimeoutMs);
          const signal = AbortSignal.any([context.signal, budget]);
          const read = (kind: 'git-dir' | 'toplevel'): Promise<string> =>
            options.git.read({ kind, directory: repoPath }, options.dataRoot, {
              signal,
              environment: undefined,
            });
          const outOfTime = (error: unknown): boolean => {
            context.signal.throwIfAborted();
            return (
              budget.aborted ||
              (error instanceof GitRepositoryReadError &&
                (error.code === 'deadline_exceeded' ||
                  error.code === 'timeout' ||
                  error.expired !== undefined))
            );
          };
          const tooLong = selectionCheckTimedOut;
          const gitFailed = selectionCheckFailed;
          const gitAnswered = (error: unknown): boolean =>
            error instanceof GitRepositoryReadError &&
            error.code === 'exit_status' &&
            error.exitCode === 128 &&
            !error.directoryUnentered;
          const boundedStat = (
            target: string,
          ): Promise<Awaited<ReturnType<typeof stat>>> =>
            new Promise((resolveStat, rejectStat) => {
              const onAbort = (): void =>
                rejectStat(new Error('Folder check aborted'));
              if (signal.aborted) {
                onAbort();
                return;
              }
              signal.addEventListener('abort', onAbort, { once: true });
              const pending = stat(target);
              context.holdUntilSettled?.(pending);
              pending
                .then(resolveStat, rejectStat)
                .finally(() => signal.removeEventListener('abort', onAbort));
            });
          const folderMissing = async (): Promise<boolean> => {
            try {
              const found = await boundedStat(repoPath);
              return !found.isDirectory();
            } catch (error) {
              if (signal.aborted) throw error;
              const code: unknown = Reflect.get(Object(error), 'code');
              if (code !== 'ENOENT' && code !== 'ENOTDIR') return false;
              if (!windowsHost) return true;
              const root = windowsVolumeRoot(repoPath);
              if (root === null) return false;
              try {
                const rootFound = await boundedStat(root);
                return rootFound.isDirectory();
              } catch (rootError) {
                if (signal.aborted) throw rootError;
                return false;
              }
            }
          };
          let checkout = true;
          try {
            await read('git-dir');
          } catch (error) {
            if (outOfTime(error)) throw tooLong();
            if (!gitAnswered(error)) {
              let missing: boolean;
              try {
                missing = await folderMissing();
              } catch (failure) {
                if (outOfTime(failure)) throw tooLong();
                throw gitFailed();
              }
              if (!missing) throw gitFailed();
            }
            checkout = false;
          }
          if (checkout) {
            let toplevel: string;
            let origin: WorkerGitRemoteEndpoint | null | undefined;
            try {
              toplevel = await read('toplevel');
              if (
                params.revision ===
                  CORE_WORKSPACE_LOCAL_REPOSITORY_SELECTION_REVISION &&
                params.includeOrigin
              )
                origin = await projectOrigin(repoPath, signal);
            } catch (error) {
              if (outOfTime(error)) throw tooLong();
              throw gitFailed();
            }
            const checkoutRoot = toplevel.replace(
              windowsHost ? /\r?\n$/ : /\n$/,
              '',
            );
            return {
              name: basename(toplevel.trim()),
              path: repoPath,
              ...(origin !== undefined ? { origin } : {}),
              ...(params.revision ===
              CORE_WORKSPACE_LOCAL_REPOSITORY_SELECTION_REVISION
                ? { checkoutRoot }
                : {}),
            };
          }
          if (params.allowNonGit)
            return {
              name: basename(repoPath),
              path: repoPath,
              ...(params.revision ===
              CORE_WORKSPACE_LOCAL_REPOSITORY_SELECTION_REVISION
                ? { checkoutRoot: null }
                : {}),
            };
          throw new CanopyOperationError({
            kind: 'failed_precondition',
            code: 'core.workspace.localRepository.notGitRepository',
            message: 'Selected directory is not a git repository',
            retry: { kind: 'never' },
          });
        },
      },
      instructions: {},
      streams: {},
    },
  });
  return reserveWindowReads(module, isWindow, options);
}
