import { watch } from 'node:fs';
import { lstat, readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import {
  allocateAttachmentsRootId,
  createFilesystemWatchRegistry,
  createWorkerFilesystemWatchHandler,
  filesystemWatchError,
  readFilesystemScope,
  type FilesystemNativeWatch,
  type FilesystemScopeResolver,
  type FilesystemWatchDiagnostic,
  type FilesystemWatchRegistryOptions,
  type FilesystemWatchResolutionPort,
  type FilesystemWatchTarget,
  type FilesystemWatchUnavailablePolicy,
  type WorkerFilesystemWatchHandler,
  type WorkerFilesystemWatchHandlerOptions,
} from '@canopy/core-runtime/node';
import type { CanopyHandlerContext } from '@canopy/core-runtime';
import { canopyPermissionDeniedError } from '@canopy/core-runtime/runtime/errors';
import { parseGitDirectoryFile } from '@canopy/core-runtime/node/git';
import {
  WORKER_FILESYSTEM_GRANTS,
  type CanopyWorkspaceScope,
} from '@canopy/protocol/canopy-core';
import {
  APP_ADVISOR_PROJECT_ID,
  isBotProjectId,
} from '@canopy/protocol/chat-targets';
import {
  daemonBotStorageAuthority,
  DaemonRepositoryPortRefusalError,
} from './chat-repository-port';

export interface DaemonBotWatchHomes {
  readonly authorityId: string;
  readonly home: (projectId: string) => Promise<string>;
}

export function daemonBotWatchHomes(
  dataRoot: string,
  authorityId: string,
): DaemonBotWatchHomes {
  const bots = daemonBotStorageAuthority(dataRoot);
  return {
    authorityId,
    home: (projectId) =>
      projectId === APP_ADVISOR_PROJECT_ID
        ? Promise.resolve(join(dataRoot, 'app-workspaces', projectId, 'home'))
        : bots.gitHome(projectId),
  };
}

export function refuseUnadmittedBotWatch(
  operation: string,
  params: unknown,
  { caller }: Pick<CanopyHandlerContext, 'caller'>,
): void {
  if (operation !== 'worker.filesystem.watch') return;
  const scope: unknown = Reflect.get(Object(params), 'scope');
  const workspaceId: unknown = Reflect.get(Object(scope), 'workspaceId');
  if (typeof workspaceId !== 'string' || !isBotProjectId(workspaceId)) return;
  if (
    caller.interfaceKind !== 'desktop' ||
    !caller.grants.includes(WORKER_FILESYSTEM_GRANTS.bridgeOrigin)
  )
    throw canopyPermissionDeniedError();
}

export interface DaemonFilesystemWatchOptions {
  readonly watch?: FilesystemNativeWatch;
  readonly lstat?: (path: string) => Promise<unknown>;
  readonly unavailable?: FilesystemWatchUnavailablePolicy;
  readonly timing?: Pick<
    FilesystemWatchRegistryOptions,
    'retryMinMs' | 'retryMaxMs' | 'availableAfterMs'
  >;
  readonly onDiagnostic?: (diagnostic: FilesystemWatchDiagnostic) => void;
  readonly onAttached?: WorkerFilesystemWatchHandlerOptions['onAttached'];
}

const UNAVAILABLE: FilesystemWatchUnavailablePolicy = {
  matches: (error) =>
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    ['ENOSPC', 'EMFILE', 'ENFILE', 'EACCES', 'EPERM'].includes(
      String(error.code),
    ),
  reason: (error) => {
    const code: unknown = Reflect.get(Object(error), 'code');
    return code === 'EACCES' || code === 'EPERM' ? 'permission' : 'limit';
  },
  report: (error): void => {
    process.stderr.write(
      `${JSON.stringify({ level: 'warn', message: 'Filesystem watch unavailable', error: String(error) })}\n`,
    );
  },
};

async function headPath(checkout: string): Promise<string> {
  const dotGit = join(checkout, '.git');
  const metadata = await lstat(dotGit);
  const gitDir = metadata.isDirectory()
    ? dotGit
    : metadata.isFile()
      ? parseGitDirectoryFile(await readFile(dotGit, 'utf8'), checkout)
      : null;
  if (!gitDir) throw filesystemWatchError('invalidState');
  const head = join(gitDir, 'HEAD');
  await readFile(head, 'utf8');
  return head;
}

async function botWatchTarget(
  scope: CanopyWorkspaceScope,
  workspaceId: string,
  fileRootId: string,
  bots: DaemonBotWatchHomes | undefined,
): Promise<FilesystemWatchTarget> {
  if (
    !bots ||
    scope.worktreeId === undefined ||
    scope.repoId !== undefined ||
    scope.organizationId !== undefined ||
    scope.targetId !== undefined ||
    (scope.authorityId !== undefined && scope.authorityId !== bots.authorityId)
  )
    throw filesystemWatchError('invalidState');
  if (fileRootId !== workspaceId) throw filesystemWatchError('notFound');
  let home: string;
  try {
    home = await bots.home(workspaceId);
  } catch (error) {
    if (error instanceof DaemonRepositoryPortRefusalError)
      throw filesystemWatchError('invalidState', error.message, error);
    throw error;
  }
  return {
    kind: 'tree',
    rootPath: home,
    rootMayBeAbsent: false,
    scopePaths: [{ path: home, mayBeAbsent: false }],
  };
}

export function createDaemonFilesystemWatchPort(
  resolveScope: FilesystemScopeResolver,
  bots?: DaemonBotWatchHomes,
): FilesystemWatchResolutionPort {
  return {
    resolveWatchTarget: async (request): Promise<FilesystemWatchTarget> => {
      const { workspaceId } = request.scope;
      if (
        workspaceId !== undefined &&
        isBotProjectId(workspaceId) &&
        request.subject === 'tree'
      )
        return botWatchTarget(
          request.scope,
          workspaceId,
          request.fileRootId,
          bots,
        );
      const catalog = await readFilesystemScope(
        request.scope,
        await resolveScope(request.scope, 'roots'),
      );
      const visible = catalog.byId.get(request.fileRootId);
      const hiddenAttachments =
        !catalog.attachmentSource.visible &&
        request.fileRootId ===
          allocateAttachmentsRootId(new Set(catalog.byId.keys()))
          ? catalog.attachmentSource.absolutePath
          : undefined;
      const rootPath = visible?.absolutePath ?? hiddenAttachments;
      if (request.subject === 'gitHead') {
        const workspace = catalog.roots.find(
          (root) => root.kind === 'workspace-root',
        );
        let checkout =
          visible?.gitAware || visible?.kind === 'workspace-root'
            ? visible.absolutePath
            : undefined;
        if (!checkout && workspace) {
          const repos = join(workspace.absolutePath, 'repos');
          const entries = await readdir(repos, { withFileTypes: true }).catch(
            () => [],
          );
          const entry = entries.find(
            (entry) => entry.name === request.fileRootId && entry.isDirectory(),
          );
          if (entry) checkout = join(repos, entry.name);
        }
        if (checkout) {
          try {
            return { kind: 'gitHead', headPath: await headPath(checkout) };
          } catch (error) {
            throw filesystemWatchError(
              rootPath === undefined ? 'notFound' : 'invalidState',
              undefined,
              error,
            );
          }
        }
        throw filesystemWatchError(
          rootPath === undefined ? 'notFound' : 'invalidState',
        );
      }
      if (rootPath === undefined) throw filesystemWatchError('notFound');
      return {
        kind: 'tree',
        rootPath,
        rootMayBeAbsent:
          hiddenAttachments !== undefined || visible?.kind === 'attachments',
        scopePaths: [
          ...catalog.roots.map((root) => ({
            path: root.absolutePath,
            mayBeAbsent: root.kind === 'attachments',
          })),
          { path: catalog.attachmentSource.absolutePath, mayBeAbsent: true },
        ],
      };
    },
  };
}

export function createDaemonFilesystemWatch(
  resolveScope: FilesystemScopeResolver,
  options: DaemonFilesystemWatchOptions = {},
  bots?: DaemonBotWatchHomes,
): WorkerFilesystemWatchHandler {
  const registry = createFilesystemWatchRegistry({
    ...options.timing,
    watch:
      options.watch ??
      ((path, options, listener): ReturnType<FilesystemNativeWatch> =>
        watch(path, options, listener)),
    lstat: options.lstat ?? lstat,
    unavailable: options.unavailable ?? UNAVAILABLE,
    ...(options.onDiagnostic && { onDiagnostic: options.onDiagnostic }),
  });
  return createWorkerFilesystemWatchHandler({
    registry,
    port: createDaemonFilesystemWatchPort(resolveScope, bots),
    ...(options.onAttached && { onAttached: options.onAttached }),
  });
}
