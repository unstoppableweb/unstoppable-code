import {
  normalizeRepositoryCloneUrl,
  repositoryNameFromCloneUrl,
} from '@canopy/protocol/remote-control/shell';
import { mkdir, rmdir } from 'node:fs/promises';
import { basename, isAbsolute, posix, win32 } from 'node:path';
import {
  IPC_CHANNELS,
  type AddRemoteRepoRequest,
  type BrowseDirResponse,
  type CanopyJsonReadRequest,
  type CanopyJsonReadResponse,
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
import { validateCanopyJson } from '../lib/canopy-json';
import {
  listDefaultRepositoriesInDaemon,
  probeCloneDestinationInDaemon,
  readDefaultCloneDirectoryInDaemon,
  readRepositoryConfigInDaemon,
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
    async (_event, request: LinkRemoteRequest): Promise<void> => {
      const repoPath = request.repoPath.trim();
      if (!repoPath || !isAbsolute(repoPath)) {
        throw new Error('Repository path must be an absolute path');
      }

      const remoteUrl = request.remoteUrl.trim();
      if (!remoteUrl) {
        throw new Error('Remote URL is required');
      }

      const existingRemote = await getRemoteUrl(repoPath);
      if (existingRemote) {
        throw new Error('Repository already has an origin remote');
      }

      await addRemoteAndSync(repoPath, remoteUrl);
    },
  );

  registerIpcHandler(
    IPC_CHANNELS.canopyJsonRead,
    async (
      _event,
      request: CanopyJsonReadRequest,
    ): Promise<CanopyJsonReadResponse> => {
      const manifest = await readRepositoryConfigInDaemon(request.repoPath);
      // The daemon validated it already; narrowing it again types the answer
      // without trusting the wire.
      return {
        manifest:
          manifest === null
            ? null
            : validateCanopyJson(manifest, request.repoPath),
      };
    },
  );
}
