import { realpath } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, sep } from 'node:path';
import {
  readFilesystemScope,
  type FilesystemScopeResolver,
  type WorktreeRootLookup,
} from '@canopy/core-runtime/node';
import {
  GitCheckoutWriteRefusal,
  WorkerGitScopeError,
  type RecordedGitCheckoutTarget,
  type RecordedWorkerGitHosts,
} from '@canopy/core-runtime/node/git';
import type { WorkerGitCheckoutScope } from '@canopy/protocol/canopy-core';
import {
  BOT_PRIMARY_SCOPE_ID,
  isBotProjectId,
} from '@canopy/protocol/chat-targets';
import { COWORK_WORKSPACE_FILE_ROOT_ID } from '@canopy/protocol/ui-labels';
import {
  daemonBotStorageAuthority,
  DaemonRepositoryPortRefusalError,
} from './chat-repository-port';

/** Where `path` lands on disk: its deepest existing ancestor's real path, plus the rest. */
async function realLocation(path: string): Promise<string> {
  const rest: string[] = [];
  for (let existing = path; ; ) {
    try {
      return join(await realpath(existing), ...rest);
    } catch {
      const parent = dirname(existing);
      if (parent === existing) return path;
      rest.unshift(basename(existing));
      existing = parent;
    }
  }
}

/** `candidate` is `root` or below it, compared without case. */
function isWithin(root: string, candidate: string): boolean {
  const rel = relative(root.toLowerCase(), candidate.toLowerCase());
  return rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

const unserved = (message: string, cause?: unknown): WorkerGitScopeError =>
  new WorkerGitScopeError('unsupported', message, cause);

/** A Bot authority refusal as the checkout writes' scope refusal. */
async function asScopeRefusal<Result>(run: Promise<Result>): Promise<Result> {
  try {
    return await run;
  } catch (error) {
    if (error instanceof DaemonRepositoryPortRefusalError)
      throw unserved(error.message, error);
    throw error;
  }
}

/**
 * CAN-9912 L6 revert-file Q2 (Ruling 13:58): the file revert's homes the
 * recorded checkout resolver does not serve, as a wrapper around it (the
 * resolver stays unedited, Q3). A Cowork home resolves through the scope
 * reader the mutation fence keys; a custom Bot's home only past its entry
 * guard (a live Bot, `bots` on), and each path past its storage guard. Only
 * the revert runs there, never inside the Cowork managed folder (notes and
 * prompts, Q4). The default Bot has no home here (CAN-4735).
 */
export function withGitHomeCheckouts(
  hosts: RecordedWorkerGitHosts,
  options: {
    readonly dataRoot: string;
    readonly resolveScope: FilesystemScopeResolver;
    readonly coworkManagedDirName: string;
  },
): RecordedWorkerGitHosts {
  const base = hosts.checkoutWrite;
  const bots = daemonBotStorageAuthority(options.dataRoot);
  const homes = new WeakMap<RecordedGitCheckoutTarget, 'cowork' | 'bot'>();
  const managed = options.coworkManagedDirName.toLowerCase();
  /**
   * A path in the Cowork managed folder by name, or whose parent resolves
   * into it on disk by another route (a link): the revert rewrites or removes
   * the path's own entry, so its parent decides where that lands.
   */
  const inManagedFolder = async (
    root: string,
    paths: readonly string[],
  ): Promise<boolean> => {
    if (paths.some((path) => path.split(/[\\/]/)[0]?.toLowerCase() === managed))
      return true;
    const folder = await realLocation(join(root, options.coworkManagedDirName));
    for (const path of paths) {
      const target = join(root, path);
      const parent = await realLocation(dirname(target));
      if (isWithin(folder, join(parent, basename(target)))) return true;
    }
    return false;
  };
  const home = (
    path: string,
    scope: WorkerGitCheckoutScope,
    kind: 'cowork' | 'bot',
  ): RecordedGitCheckoutTarget => {
    const target = {
      path,
      recorded: [path],
      workspaceId: scope.workspaceId,
      storageKey: `${kind}:${scope.workspaceId}`,
    };
    homes.set(target, kind);
    return target;
  };
  const coworkHome = async ({
    workspaceId,
    worktreeId,
  }: WorkerGitCheckoutScope): Promise<string | undefined> => {
    try {
      const catalog = await readFilesystemScope(
        { workspaceId, worktreeId },
        await options.resolveScope({ workspaceId, worktreeId }, 'roots'),
      );
      return catalog.byId.get(COWORK_WORKSPACE_FILE_ROOT_ID)?.absolutePath;
    } catch {
      return undefined;
    }
  };
  return {
    ...hosts,
    checkoutWrite: {
      ...base,
      resolveCheckout: async (scope, context) => {
        if (isBotProjectId(scope.workspaceId)) {
          if (
            scope.worktreeId !== BOT_PRIMARY_SCOPE_ID ||
            scope.repoId !== undefined
          )
            throw unserved('This Bot scope has no Git home.');
          const path = await asScopeRefusal(bots.gitHome(scope.workspaceId));
          return home(path, scope, 'bot');
        }
        try {
          return await base.resolveCheckout(scope, context);
        } catch (error) {
          const path =
            error instanceof WorkerGitScopeError &&
            error.reason === 'unsupported' &&
            scope.repoId === undefined
              ? await coworkHome(scope)
              : undefined;
          if (path === undefined) throw error;
          return home(path, scope, 'cowork');
        }
      },
      checkoutPort: (checkout, context) => {
        const port = base.checkoutPort(checkout, context);
        const kind = homes.get(checkout);
        if (kind === undefined) return port;
        const refuse = (): Promise<never> =>
          Promise.reject(unserved('Only a file revert is served here.'));
        return {
          revertFile: async (params) => {
            const paths = [params.filePath, params.previousPath ?? []].flat();
            if (
              kind === 'cowork' &&
              (await inManagedFolder(checkout.path, paths))
            )
              throw new GitCheckoutWriteRefusal(
                'failed_precondition',
                'worker.git.checkoutWrite.scopeUnsupported',
                "This file is in the app's managed folder and can't be reverted.",
              );
            if (kind === 'bot')
              await asScopeRefusal(
                bots.guardStorage(
                  checkout.workspaceId,
                  paths.map((path) => join(checkout.path, path)),
                ),
              );
            await port.revertFile(params);
          },
          restoreSnapshot: refuse,
          persistTurnRef: refuse,
          reset: refuse,
          clean: refuse,
          restorePaths: refuse,
          removePaths: refuse,
          applyPatch: refuse,
        };
      },
    },
  };
}

/**
 * The mutation fence's root lookup with a custom Bot's home (CAN-9912 L6,
 * Ruling 13:58): its Primary scope keys by the Bot's home, so a fence on the
 * Bot's folder also stops its revert. Other scopes keep the recorded lookup.
 */
export function withBotHomeRootLookup(
  lookup: WorktreeRootLookup<string | undefined>,
  dataRoot: string,
): WorktreeRootLookup<string | undefined> {
  const bots = daemonBotStorageAuthority(dataRoot);
  return (workspaceId, worktreeRef) =>
    !isBotProjectId(workspaceId)
      ? lookup(workspaceId, worktreeRef)
      : worktreeRef === BOT_PRIMARY_SCOPE_ID
        ? bots.homePath(workspaceId)
        : undefined;
}
