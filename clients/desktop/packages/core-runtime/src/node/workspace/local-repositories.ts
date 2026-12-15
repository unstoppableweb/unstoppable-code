import { lstat, mkdir, readdir, realpath, stat } from 'node:fs/promises';
import { basename, isAbsolute, join, resolve, win32 } from 'node:path';
import {
  CORE_WORKSPACE_LOCAL_REPOSITORY_CONFIG_MAX_BYTES,
  CORE_WORKSPACE_LOCAL_REPOSITORY_GRANTS,
  CORE_WORKSPACE_LOCAL_REPOSITORY_LIST_MAX,
  CORE_WORKSPACE_LOCAL_REPOSITORY_QUERY_DEFINITIONS,
  CoreWorkspaceLocalRepositoryManifestSchema,
  type CanopyJsonValue,
  type CoreWorkspaceLocalRepository,
  type CoreWorkspaceImportCheckResult,
  type CoreWorkspaceLocalRepositorySelectionResolveResult,
  type CoreWorkspaceStartPageResolveResult,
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

/*
 * CAN-9912: the daemon's local repository reads for the add-repository flow,
 * as Electron main answered them in ipc/repos.ts: the default clone folder
 * (`<dataRoot>/repos`, created when missing), the Git checkouts directly in
 * it, a clone destination probe, and a checkout's canopy.json. With them, the
 * add-from-folder pre-flight (lib/workspace-service.ts
 * checkAddWorkspaceFromFolder) and the start page resolve
 * (lib/project-start-page.ts), over the W5 index and manifests read-only,
 * and the repository name of a folder picked (`repo:browse`) or typed
 * (`repo:add-local`).
 * Apart from creating that one folder they write nothing and start no
 * background work.
 * The clone and init writes stay out of scope (CAN-4096).
 */

export const CORE_WORKSPACE_LOCAL_REPOSITORY_OPERATIONS: readonly string[] =
  Object.keys(CORE_WORKSPACE_LOCAL_REPOSITORY_QUERY_DEFINITIONS);

/** The launching desktop's proven peer only: these read any local path. */
export const CORE_WORKSPACE_LOCAL_REPOSITORY_CALLER_GRANTS = [
  CORE_WORKSPACE_LOCAL_REPOSITORY_GRANTS.read,
] as const;

export interface DaemonLocalRepositoryModuleOptions {
  /** The data root main's `getDataDir()` names; the default folder is under it. */
  readonly dataRoot: string;
  readonly git: Pick<GitRepositoryReader, 'read'>;
  readonly canopyJson: Pick<CanopyJsonSourcePort, 'read'>;
  /** Dedicated window session supplied by the host, after peer and lease checks. */
  readonly windowPreflightClientInstanceId?: string;
  /** UV_THREADPOOL_SIZE at launch. Node defaults to four workers. */
  readonly threadPoolSize?: string | undefined;
  /** Keep selection work charged when the Git host answers early on abort. */
  readonly withGitSelectionSettlement?: <T>(
    run: () => Promise<T>,
  ) => Promise<T>;
  /** Bounds each Git probe. */
  readonly gitTimeoutMs: number;
  /**
   * The Git host's own absolute-path rule. On win32 it refuses paths Node
   * calls absolute (rooted on the current drive, device namespaces), so a
   * selected path is checked by it before either probe. Node's otherwise.
   */
  readonly hostAbsolute?: (path: string) => boolean;
  /**
   * Host operating system (`PlatformServices.os`, passed by the daemon
   * composition); core-runtime reads no `process.platform` for it.
   */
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

/** Git probes one default-folder listing runs at a time. */
const LIST_PROBE_CONCURRENCY = 8;

/**
 * The validated manifest as it crosses the wire (JSON round trip drops
 * undefined fields), or a typed refusal past the wire budget.
 */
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

/** A project's manifest, as the sidebar and start page reads need it. */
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

/** A manifest's type as the config normalizer infers it. */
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

/** The folder a project tracks: a single-repo's checkout, a multi-repo's source. */
function trackedFolder(workspace: TrackedWorkspace): string | undefined {
  if (workspace.type === 'single-repo') {
    // The sidebar leaves out a single-repo without an absolute repoPath.
    const repoPath = stringField(workspace.document, 'repoPath');
    return repoPath && isAbsolute(repoPath) ? repoPath : undefined;
  }
  if (workspace.type === 'multi-repo')
    return stringField(workspace.document, 'sourceRepoPath');
  return undefined;
}

/** Manifest and realpath reads one tracking check runs at a time. */
const TRACKING_READ_CONCURRENCY = 16;

/** `map` over `items`, a bounded batch at a time, stopping when aborted. */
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

/**
 * The mounted Windows drive (`C:\`) or UNC share (`\\server\share\`) under
 * which `target` lives, or null when `target` is itself that root or does not
 * name one. Used on win32 before accepting `ENOENT`/`ENOTDIR` as an absent
 * folder: Windows libuv maps a dropped SMB share (`ERROR_BAD_NET_NAME`) or
 * disconnected drive to `ENOENT`, so the root must be reachable before a
 * failed `-C` probe can fall through to a non-Git answer.
 */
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
  /** Start a fresh budget for the next listing step. Window reads have none. */
  readonly withinDeadline?: <T>(step: () => Promise<T>) => Promise<T>;
  /** A checkout can expire without ending the listing or its siblings. */
  readonly withinCheckout?: <T>(
    probe: (signal: AbortSignal) => Promise<T>,
  ) => Promise<T | null>;
  /** Keep the read slot until this OS read settles, even past the reply. */
  readonly holdUntilSettled?: (work: Promise<unknown>) => void;
}

/** Both Git commands share one deadline, independent of other checkouts. */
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
      // Even a reader that ignores abort must settle before slot reuse.
      unfinished.add(work);
      const release = (): void => {
        unfinished.delete(work);
      };
      void work.then(release, release);
    }
  }
}

/**
 * Run shared checkout filesystem reads in sequence per call. Leave one
 * libuv worker for window pre-flight reads, even across session replacement.
 * The lease identifies a scheduling class only and grants no access.
 */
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
          // The Git host can time out first to reserve cleanup time.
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
      // Cancellation and timeout end the reply, not an outstanding OS read.
      // Return the slot only when the underlying handler actually finishes.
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
            // Return healthy rows even while a skipped checkout's raw PATH
            // lookup is still charged by withGitSelectionSettlement.
            if (listing) publish(result);
            return result;
          };
          return await (options.withGitSelectionSettlement
            ? options.withGitSelectionSettlement(invoke)
            : invoke());
        } finally {
          // The reply keeps its own deadline; the slot stays charged until
          // every outstanding OS read settles.
          if (unfinished.size)
            void Promise.allSettled(unfinished).then(() => {
              active--;
            });
          else active--;
        }
      };
      // A list budgets its directory reads and each checkout separately.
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

  /**
   * Every indexed project with a readable manifest, as main's sidebar read
   * (includeEmptyTemporary) lists them. An unreadable index refuses rather
   * than answering "not tracked".
   */
  const listTrackedWorkspaces = async (
    concurrency: number,
    signal: AbortSignal,
  ): Promise<TrackedWorkspace[]> => {
    const index = await indexReader.read();
    if (index.authority === 'unreadable') throw workspaceUnreadable('index');
    // Every row, as the sidebar projects them: a duplicated id is two
    // projects, so a folder they share reads as a conflict.
    const entries = [...index.entries].sort(
      (left, right) => left.order - right.order,
    );
    const workspaces = await mapBounded(
      concurrency,
      entries,
      signal,
      async (entry): Promise<TrackedWorkspace | null> => {
        // One unreadable or invalid row is left out, as the sidebar does.
        const read = await manifestReader.read(entry.id).catch(() => null);
        if (read?.authority !== 'ok') return null;
        // The index picks the sidebar's projection: a single-repo row reads
        // the manifest's absolute repoPath whatever its type, and a
        // multi-repo row keeps its source only for a multi-repo manifest.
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

  /** A checkout's start page in its canopy.json; an invalid file has none. */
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

  /** A worktree's checkout folder name: its row's display name, else its id. */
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

  /** `rev-parse --git-dir` succeeds, as main's isGitRepo. */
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

  /** The work tree's folder name, as main's getRepoName. */
  const repoName = async (dir: string, signal: AbortSignal): Promise<string> =>
    basename((await gitRead({ kind: 'toplevel' }, dir, signal)).trim());

  const ensureDefaultDirectory = async (): Promise<string> => {
    await mkdir(defaultDirectory, { recursive: true });
    return defaultDirectory;
  };

  const module = defineRuntimeModule({
    name: 'core.workspace.localRepository',
    plane: 'core',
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
            // withFileTypes can dispatch a batch of lstat calls for unknown
            // entry types. Keep one filesystem operation in flight at a time.
            for (const name of await step(() => readdir(directory))) {
              context.signal.throwIfAborted();
              if (name.startsWith('.')) continue;
              const path = join(directory, name);
              // As with a failed Git probe, skip a checkout that disappeared.
              if (
                (await step(() => lstat(path)).catch(() => null))?.isDirectory()
              )
                candidates.push(path);
            }
          } catch {
            context.signal.throwIfAborted();
            return { repositories: [] };
          }
          // Bounded: a few probes at a time, in folder order, stopping at the
          // result cap or when the caller goes away.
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
              // Missing, unreadable and timed-out checkouts are all skipped.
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
          } catch {
            // A probe failure is "not reusable"; the caller dedupes.
          }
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
                // The sidebar leaves out a multi-repo whose source checkout's
                // canopy.json is invalid, so main never matched it.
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
          // A missing or unreadable manifest reads as main's default
          // config: no stored page or source, so only a worktree checkout
          // under the default root can answer.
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
          // The path as picked or typed, untrimmed, as main checked it. The
          // Git host's own rule decides: a path it cannot run Git in is
          // invalid, never a retryable refusal or a probe of another drive.
          const repoPath = params.repoPath;
          if (!repoPath || !(options.hostAbsolute ?? isAbsolute)(repoPath))
            throw invalid(
              'core.workspace.localRepository.invalidPath',
              'Repository path must be an absolute path',
            );
          // Only Git's own answer or a missing folder makes a folder "not a
          // checkout". Any other Git failure is a retryable refusal, so a real
          // checkout is never taken for a Cowork folder. Both probes share
          // one budget, and either running out of time is a retryable
          // deadline_exceeded: never a Cowork folder, a notGitRepository or
          // an internal error.
          const budget = AbortSignal.timeout(options.gitTimeoutMs);
          const signal = AbortSignal.any([context.signal, budget]);
          // Git starts in the daemon's own data root and enters the folder
          // with -C. A Windows process launch resolves its working directory
          // synchronously, so a stalled network folder as the cwd would stall
          // the daemon; under -C it stalls only the Git child, which the
          // deadline ends.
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
                  // Out of time, then its cleanup could not be confirmed.
                  error.expired !== undefined))
            );
          };
          const tooLong = selectionCheckTimedOut;
          const gitFailed = selectionCheckFailed;
          // `rev-parse` dies with 128 outside a checkout: Git's own answer,
          // as main's isGitRepo took it. A signal, any host failure, or Git
          // failing to enter the folder with -C (EACCES, a dropped share:
          // also 128, which the host reports apart) is not.
          const gitAnswered = (error: unknown): boolean =>
            error instanceof GitRepositoryReadError &&
            error.code === 'exit_status' &&
            error.exitCode === 128 &&
            !error.directoryUnentered;
          const boundedStat = (
            target: string,
          ): Promise<Awaited<ReturnType<typeof stat>>> =>
            new Promise((resolveStat, rejectStat) => {
              // The caller's cancel or the budget decides the refusal below.
              const onAbort = (): void =>
                rejectStat(new Error('Folder check aborted'));
              if (signal.aborted) {
                onAbort();
                return;
              }
              signal.addEventListener('abort', onAbort, { once: true });
              // The reply keeps its deadline; a stat stalled on a dead mount
              // still holds its worker, so it keeps the read slot too.
              const pending = stat(target);
              context.holdUntilSettled?.(pending);
              pending
                .then(resolveStat, rejectStat)
                .finally(() => signal.removeEventListener('abort', onAbort));
            });
          // A folder that is gone is no checkout either; one still there, or
          // one the stat cannot read, is refused. On win32, an unavailable SMB
          // share or disconnected drive can also surface as ENOENT, so confirm
          // the share or drive root is reachable within the same budget before
          // accepting absence.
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
            try {
              toplevel = await read('toplevel');
            } catch (error) {
              if (outOfTime(error)) throw tooLong();
              throw gitFailed();
            }
            // A drive or file system root answers an empty name, as main did.
            return { name: basename(toplevel.trim()), path: repoPath };
          }
          // A non-Git folder becomes a Cowork project further down the add
          // flow, under the folder's own name.
          if (params.allowNonGit)
            return { name: basename(repoPath), path: repoPath };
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
