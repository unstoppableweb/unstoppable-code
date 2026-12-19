import {
  normalizeRepositoryCloneUrl,
  repositoryNameFromCloneUrl,
} from '@canopy/protocol/remote-control/shell';
import {
  isSafeWorkerGitRemoteUrl,
  WorkerGitRecordedRepositoryScopeSchema,
  type WorkerGitRecordedRepositoryScope,
} from '@canopy/protocol/canopy-core';
import { classifyError } from '@canopy/protocol/app-errors';
import { CanopyOperationError } from '@canopy/core-runtime/runtime/errors';
import { isValidId } from '@canopy/core-runtime/node/identifiers';
import { mkdir, realpath, rmdir } from 'node:fs/promises';
import { basename, isAbsolute, posix, resolve, win32 } from 'node:path';
import {
  IPC_CHANNELS,
  type AddRemoteRepoRequest,
  type BrowseDirResponse,
  type GetRemoteUrlRequest,
  type GetRemoteUrlResponse,
  type InitLocalRepoRequest,
  type LinkRemoteRequest,
  type ProbeCloneDestinationRequest,
  type ProbeCloneDestinationResponse,
  type RepoBrowseRequest,
  type RepoSelection,
} from '@canopy/desktop-shared/types';
import {
  addRemoteAndSync,
  getRemoteUrl,
  getRepoName,
  isGitRepo,
} from '../lib/git';
import { getDefaultReposDir } from '../lib/paths';
import {
  listDefaultRepositoriesInDaemon,
  probeCloneDestinationInDaemon,
  readDefaultCloneDirectoryInDaemon,
  resolveRepositorySelectionInDaemon,
} from '../lib/daemon-local-repository-route';
import { showOpenDialogForEvent } from '../lib/dialog-window';
import { registerIpcHandler } from './register';
import { resolveRemoteBridgeSender } from '../remote-control/host/bridge-window';
import { reserveUniqueDestination } from '../lib/unique-destination';
import { readRepositoryRemoteUrl } from '../canopy-runtime/worker-git-dispatch';
import { remoteUrlForCaller } from '../canopy-runtime/remote-url-redaction';
import type { WorkerGitDispatcher } from '../canopy-runtime/worker-git-adapter';
import {
  cloneRepositoryThroughWorker,
  initializeRepositoryThroughWorker,
  type WorkerGitRepositoryCreationDispatcher,
} from '../canopy-runtime/worker-git-repository-creation-dispatch';
import type { DesktopIpcCallerResolver } from './file-tree';
import { routeWindowRemoteAttach } from '../canopy-runtime/daemon-checkout-write-route';
import { remoteBridgeOfCaller } from '../canopy-runtime/desktop-ipc-caller';
import { resolveWorkspaceReferenceRepoPath } from '../lib/workspace-reference-repo';
import {
  isWorkspaceNotFoundError,
  readWorkspaceConfigForIpc,
  type WorkspaceReadIpcOptions,
} from './workspace-reads';

function inferRepoNameFromRemote(remoteUrl: string): string {
  return repositoryNameFromCloneUrl(remoteUrl);
}

function isValidRepoName(name: string): boolean {
  return (
    name !== '.' &&
    name !== '..' &&
    name === basename(name) &&
    name === posix.basename(name) &&
    name === win32.basename(name)
  );
}

/**
 * The checkout repo:add-remote and repo:init-local just created (CAN-4096
 * keeps both in main). repo:browse and repo:add-local check their folder on
 * the daemon instead (core.workspace.localRepository.selection.resolve).
 */
async function validateAndReturnRepo(repoPath: string): Promise<RepoSelection> {
  const valid = await isGitRepo(repoPath);
  if (!valid) {
    throw new Error('Selected directory is not a git repository');
  }

  const name = await getRepoName(repoPath);
  return { name, path: repoPath };
}

/** The Remote Control device behind an IPC call, or null for this computer's windows. */
function remoteControllerOf(sender: unknown): string | null {
  return typeof sender === 'object' &&
    sender !== null &&
    'id' in sender &&
    typeof sender.id === 'number'
    ? resolveRemoteBridgeSender({ id: sender.id })
    : null;
}

/**
 * The recorded scope a repo:link-remote request runs on core-daemon
 * (CAN-9912), or null to link in process as before. Only a recorded,
 * non-temporary project qualifies, and only when `repoPath` is the
 * repository worker.git.remote.attach writes for it. The daemon takes the
 * project's own repository (a single-repo `repoPath`, a multi-repo
 * `sourceRepoPath`), runs Git at it as `resolve` spells it, and writes
 * its main checkout instead when that is recorded. So only a location that
 * is its own main checkout routes, compared in that same spelling, and both
 * sides name one directory; a linked checkout links in process. The daemon
 * resolves it from its own records, so the path never crosses.
 */
async function recordedLinkScope(
  workspaceId: string | undefined,
  repoPath: string,
  read: WorkspaceReadIpcOptions,
): Promise<WorkerGitRecordedRepositoryScope | null> {
  if (workspaceId === undefined || !isValidId(workspaceId)) return null;
  const scope = WorkerGitRecordedRepositoryScopeSchema.safeParse({
    workspaceId,
  });
  if (!scope.success) return null;
  let config: Awaited<ReturnType<typeof readWorkspaceConfigForIpc>>;
  try {
    config = await readWorkspaceConfigForIpc(workspaceId, 'ipc-repos', read);
  } catch (error) {
    if (isWorkspaceNotFoundError(error)) return null;
    throw error;
  }
  if (config.temporary === true) return null;
  const location =
    config.type === 'single-repo'
      ? config.repoPath
      : config.type === 'multi-repo'
        ? config.sourceRepoPath
        : undefined;
  if (!location || !isAbsolute(location)) return null;
  const daemonLocation = resolve(location);
  if (!(await samePath(repoPath, daemonLocation))) return null;
  const mainCheckout = await resolveWorkspaceReferenceRepoPath(daemonLocation);
  return (await samePath(mainCheckout, daemonLocation)) ? scope.data : null;
}

/**
 * Whether two paths name one existing directory once every symbolic link is
 * resolved. A path that does not resolve matches nothing, even itself.
 */
async function samePath(left: string, right: string): Promise<boolean> {
  const [realLeft, realRight] = await Promise.all([
    realpath(left).catch(() => null),
    realpath(right).catch(() => null),
  ]);
  return realLeft !== null && realLeft === realRight;
}

/** The daemon's refusal of a repository that already has an origin. */
function isOriginAlreadyLinked(error: unknown): boolean {
  return (
    error instanceof CanopyOperationError &&
    error.payload.code === 'worker.git.checkoutWrite.remoteAlreadyExists'
  );
}

async function getAndEnsureDefaultReposDir(): Promise<string> {
  const defaultReposDir = getDefaultReposDir();
  await mkdir(defaultReposDir, { recursive: true });
  return defaultReposDir;
}

export function registerRepoHandlers(runtime: {
  dispatcher: WorkerGitDispatcher & WorkerGitRepositoryCreationDispatcher;
  resolveCaller: DesktopIpcCallerResolver;
}): void {
  // CAN-9912: the add-repository local reads, including the folder checks of
  // repo:browse and repo:add-local, are the daemon's
  // (core.workspace.localRepository.*); nothing here reads them in process.
  registerIpcHandler(
    IPC_CHANNELS.repoDefaultCloneDir,
    (): Promise<string> => readDefaultCloneDirectoryInDaemon(),
  );

  registerIpcHandler(
    IPC_CHANNELS.repoListDefaultRepos,
    async (): Promise<RepoSelection[]> =>
      (await listDefaultRepositoriesInDaemon()).map(({ name, path }) => ({
        name,
        path,
      })),
  );

  registerIpcHandler(
    IPC_CHANNELS.repoBrowse,
    async (
      event,
      request?: RepoBrowseRequest,
    ): Promise<RepoSelection | null> => {
      // Attributed before the picker: a controller whose bridge closes
      // while its picker is open never falls through to this computer's
      // own session.
      const controller = remoteControllerOf(event.sender);
      const result = await showOpenDialogForEvent(event, {
        title: 'Select local repository',
        properties: ['openDirectory'],
      });

      if (
        result.canceled ||
        result.filePaths.length === 0 ||
        (controller !== null && remoteControllerOf(event.sender) !== controller)
      ) {
        return null;
      }

      // The dialog is Electron's; the folder check is the daemon's. A
      // non-Git folder becomes a Cowork project further down the add flow
      // (see `importWorkspaceFromRepoPath`) when the caller allows it.
      return resolveRepositorySelectionInDaemon(
        result.filePaths[0],
        request?.allowNonGit === true,
        controller,
      );
    },
  );

  registerIpcHandler(
    IPC_CHANNELS.repoAddLocal,
    (event, repoPath: unknown): Promise<RepoSelection> =>
      // A non-string path reaches the daemon empty: the same invalidPath
      // refusal as any other path that is not absolute.
      resolveRepositorySelectionInDaemon(
        typeof repoPath === 'string' ? repoPath : '',
        false,
        remoteControllerOf(event.sender),
      ),
  );

  registerIpcHandler(
    IPC_CHANNELS.repoBrowseDir,
    async (event): Promise<BrowseDirResponse> => {
      const defaultReposDir = await getAndEnsureDefaultReposDir();

      const result = await showOpenDialogForEvent(event, {
        title: 'Select clone destination',
        properties: ['openDirectory', 'createDirectory'],
        defaultPath: defaultReposDir,
      });

      if (result.canceled || result.filePaths.length === 0) {
        return { canceled: true, directoryPath: null };
      }

      return { canceled: false, directoryPath: result.filePaths[0] };
    },
  );

  registerIpcHandler(
    IPC_CHANNELS.repoProbeCloneDestination,
    async (
      _event,
      request: ProbeCloneDestinationRequest,
    ): Promise<ProbeCloneDestinationResponse> =>
      probeCloneDestinationInDaemon(request),
  );

  registerIpcHandler(
    IPC_CHANNELS.repoAddRemote,
    async (event, request: AddRemoteRepoRequest): Promise<RepoSelection> => {
      const caller = runtime.resolveCaller(event);
      const remoteUrl = normalizeRepositoryCloneUrl(request.remoteUrl);
      if (!remoteUrl) {
        throw new Error('Remote URL is required');
      }

      const destinationDir = request.destinationDir.trim();
      if (!destinationDir || !isAbsolute(destinationDir)) {
        throw new Error('Destination directory must be an absolute path');
      }

      await mkdir(destinationDir, { recursive: true });

      const preferredName = inferRepoNameFromRemote(remoteUrl);
      if (!preferredName) {
        throw new Error('Unable to determine repository name from URL');
      }

      const destinationPath = await reserveUniqueDestination(
        destinationDir,
        preferredName,
      );
      try {
        await cloneRepositoryThroughWorker(
          {
            kind: 'clone',
            url: remoteUrl,
            destination: destinationPath,
            destinationCreatedByRequest: true,
          },
          { dispatcher: runtime.dispatcher, caller },
        );
      } catch (error) {
        // A failed `git clone` empties the directory it was given but keeps it.
        await rmdir(destinationPath).catch(() => undefined);
        throw error;
      }

      return validateAndReturnRepo(destinationPath);
    },
  );

  registerIpcHandler(
    IPC_CHANNELS.repoInitLocal,
    async (event, request: InitLocalRepoRequest): Promise<RepoSelection> => {
      const caller = runtime.resolveCaller(event);
      const name = request.name.trim();
      if (!name) {
        throw new Error('Repository name is required');
      }
      if (!isValidRepoName(name)) {
        throw new Error(
          'Repository name must be a single directory name without path separators',
        );
      }

      const baseDir = await getAndEnsureDefaultReposDir();
      const destinationPath = await reserveUniqueDestination(baseDir, name);
      await initializeRepositoryThroughWorker(
        { kind: 'seeded', directory: destinationPath, name },
        { dispatcher: runtime.dispatcher, caller },
      );

      return validateAndReturnRepo(destinationPath);
    },
  );

  // ---- Remote URL (worker.git.remote.get) ----
  registerIpcHandler(
    IPC_CHANNELS.repoGetRemoteUrl,
    async (
      event,
      request: GetRemoteUrlRequest,
    ): Promise<GetRemoteUrlResponse> => {
      const repoPath = request.repoPath.trim();
      if (!repoPath || !isAbsolute(repoPath)) {
        throw new Error('Repository path must be an absolute path');
      }

      const caller = runtime.resolveCaller(event);
      const { remoteUrl } = await readRepositoryRemoteUrl(
        runtime.dispatcher,
        caller,
        repoPath,
      );
      // A paired controller gets the redacted URL (CAN-7017).
      return { remoteUrl: remoteUrlForCaller(caller, remoteUrl) };
    },
  );

  registerIpcHandler(
    IPC_CHANNELS.repoLinkRemote,
    async (event, request: LinkRemoteRequest): Promise<void> => {
      const repoPath = request.repoPath.trim();
      if (!repoPath || !isAbsolute(repoPath)) {
        throw new Error('Repository path must be an absolute path');
      }

      const remoteUrl = request.remoteUrl.trim();
      if (!remoteUrl) {
        throw new Error('Remote URL is required');
      }
      // workspace:attach-origin's check: no ext:: or option-like URL. An
      // input refusal, so it never shows as an unexpected failure.
      if (!isSafeWorkerGitRemoteUrl(remoteUrl)) {
        throw classifyError(
          new Error('Invalid remote URL.'),
          'input.not_accepted',
        );
      }

      const linkDirect = async (): Promise<void> => {
        const existingRemote = await getRemoteUrl(repoPath);
        if (existingRemote) {
          throw new Error('Repository already has an origin remote');
        }
        await addRemoteAndSync(repoPath, remoteUrl);
      };
      const caller = runtime.resolveCaller(event);
      // A paired controller links in process exactly as before; the route
      // would send it there anyway, so its request is never looked up.
      const scope =
        remoteBridgeOfCaller(caller) === null
          ? await recordedLinkScope(request.workspaceId, repoPath, {
              dispatcher: runtime.dispatcher,
              caller,
            })
          : null;
      if (scope === null) {
        await linkDirect();
        return;
      }
      // As workspace:attach-origin: a window's link for a recorded project
      // runs on the daemon. A daemon refusal or failure after the request
      // is sent surfaces; the route never retries it in process.
      try {
        await routeWindowRemoteAttach(
          caller,
          event.sender ? { sender: event.sender } : undefined,
          { scope, remoteUrl },
          linkDirect,
        );
      } catch (error) {
        // Worded as the in-process path words it, so Project Settings shows
        // one message whichever path linked.
        if (isOriginAlreadyLinked(error))
          throw new Error('Repository already has an origin remote');
        throw error;
      }
    },
  );
}
