import { lstat, realpath } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { CanopyOperationError } from '@canopy/core-runtime';
import {
  readFilesystemScope,
  type FileLookups,
  type FilesystemScopeResolver,
  type WorktreeCheckoutState,
} from '@canopy/core-runtime/node';
import { appAdvisorHomeDir } from '@canopy/core-runtime/node/app-advisor';
import {
  resolveBotTurnRoot,
  resolveUnlinkedBotFolder,
  type BotTurnRoot,
} from '@canopy/core-runtime/node/bots/bot-turn-root';
import { CoreChatFileRefSchema } from '@canopy/protocol/canopy-core';
import {
  APP_ADVISOR_PROJECT_ID,
  isBotProjectId,
} from '@canopy/protocol/chat-targets';
import { COWORK_WORKSPACE_FILE_ROOT_ID } from '@canopy/protocol/ui-labels';
import { isCoworkRoot } from './chat-turn-instructions';
import { daemonBotStorageAuthority } from './chat-repository-port';
import {
  workflowScopeKind,
  workflowTurnRoot,
} from './chat-host-workflow-scopes';

type ScopeKey = { readonly projectId: string; readonly worktreeId: string };

export interface DaemonChatFileRoots {
  voiceRoot?(scope: ScopeKey, selectedRepoId?: string): Promise<string | null>;
  resolveFileRoot(
    scope: ScopeKey,
    fileRootId: string,
  ): string | null | Promise<string | null>;
  listFileRoots?(scope: ScopeKey): Promise<
    readonly {
      readonly id: string;
      readonly absolutePath: string;
      readonly kind?: string;
    }[]
  >;
  resolveTurnRoot?(scope: ScopeKey, cwdRootId: string): Promise<string | null>;
  resolveAttachmentsRoot?(scope: ScopeKey): Promise<string | null>;
  readonly managedDirName?: string;
  hasRepository?(scope: ScopeKey, repoId: string): Promise<boolean>;
  checkoutState?(scope: ScopeKey): Promise<WorktreeCheckoutState>;
}

export function daemonChatFileRoots(
  resolveScope: FilesystemScopeResolver,
  options: { readonly canonicalDataRoot: string },
): DaemonChatFileRoots {
  const { canonicalDataRoot } = options;
  const botTurnRoot = (scope: ScopeKey): Promise<BotTurnRoot | null> =>
    resolveBotTurnRoot(
      { workspaceId: scope.projectId, worktreeId: scope.worktreeId },
      {
        dataRoot: canonicalDataRoot,
        isBotAvailable: (projectId) =>
          daemonBotStorageAuthority(canonicalDataRoot).isBotAvailable(
            projectId,
          ),
      },
    );
  const resolveFileRoot = async (
    { projectId, worktreeId }: ScopeKey,
    fileRootId: string,
  ): Promise<string | null> => {
    const scope = { workspaceId: projectId, worktreeId };
    const catalog = await readFilesystemScope(
      scope,
      await resolveScope(scope, 'roots'),
    );
    return catalog.byId.get(fileRootId)?.absolutePath ?? null;
  };
  const managedDirName = resolveScope.coworkManagedDirName;
  return {
    ...(managedDirName !== undefined && { managedDirName }),
    voiceRoot: async ({ projectId, worktreeId }, selectedRepoId) => {
      if (isBotProjectId(projectId))
        return (await botTurnRoot({ projectId, worktreeId }))?.id ?? null;
      const scope = { workspaceId: projectId, worktreeId };
      const { roots } = await readFilesystemScope(
        scope,
        await resolveScope(scope, 'roots'),
      );
      const choices = roots.filter((root) => root.kind !== 'attachments');
      if (selectedRepoId)
        return choices.find((root) => root.id === selectedRepoId)?.id ?? null;
      if (choices.length === 1) return choices[0]?.id ?? null;
      const main =
        choices.find((root) => root.kind === 'workspace-root') ??
        choices.find(
          (root) =>
            root.id === COWORK_WORKSPACE_FILE_ROOT_ID &&
            root.kind === 'standalone',
        );
      return main?.id ?? null;
    },
    resolveFileRoot,
    checkoutState: async ({ projectId, worktreeId }) => {
      if (
        isBotProjectId(projectId) ||
        workflowScopeKind({ projectId, worktreeId }) !== null
      )
        return 'ready';
      const scope = { workspaceId: projectId, worktreeId };
      return (
        await readFilesystemScope(scope, await resolveScope(scope, 'roots'))
      ).checkout;
    },
    listFileRoots: async ({ projectId, worktreeId }) => {
      const scope = { workspaceId: projectId, worktreeId };
      return (
        await readFilesystemScope(scope, await resolveScope(scope, 'roots'))
      ).roots;
    },
    resolveTurnRoot: async (scope, cwdRootId) => {
      if (workflowScopeKind(scope) !== null)
        return workflowTurnRoot(canonicalDataRoot, scope, cwdRootId);
      if (!isBotProjectId(scope.projectId))
        return resolveFileRoot(scope, cwdRootId);
      const root = await botTurnRoot(scope);
      return root !== null && root.id === cwdRootId ? root.path : null;
    },
    resolveAttachmentsRoot: async ({ projectId, worktreeId }) => {
      if (isBotProjectId(projectId)) {
        const home = await botTurnRoot({ projectId, worktreeId });
        return home !== null && managedDirName !== undefined
          ? resolveUnlinkedBotFolder(
              join(home.path, managedDirName, 'attachments'),
            )
          : null;
      }
      const scope = { workspaceId: projectId, worktreeId };
      const catalog = await readFilesystemScope(
        scope,
        await resolveScope(scope, 'roots'),
      );
      return (
        catalog.roots.find((root) => root.kind === 'attachments')
          ?.absolutePath ?? null
      );
    },
    hasRepository: async ({ projectId, worktreeId }, repoId) => {
      const scope = { workspaceId: projectId, worktreeId };
      const { roots } = await readFilesystemScope(
        scope,
        await resolveScope(scope, 'roots'),
      );
      return roots.some(({ id, kind }) => kind === 'git-repo' && id === repoId);
    },
  };
}

export function resolveChatTurnRoot(
  roots: DaemonChatFileRoots,
  scope: ScopeKey,
  cwdRootId: string,
): string | null | Promise<string | null> {
  return roots.resolveTurnRoot
    ? roots.resolveTurnRoot(scope, cwdRootId)
    : roots.resolveFileRoot(scope, cwdRootId);
}

export function daemonChatTurnCwd(
  roots: DaemonChatFileRoots,
): (
  scope: { readonly workspaceId: string; readonly worktreeId: string },
  cwdRootId: string,
) => Promise<string | null> {
  return async ({ workspaceId, worktreeId }, cwdRootId) => {
    const scope = { projectId: workspaceId, worktreeId };
    const checkout = await chatCheckoutState(roots, scope, cwdRootId);
    if (checkout === 'pending' || checkout === 'failed') return null;
    const path = await resolveChatTurnRoot(roots, scope, cwdRootId);
    if (isBotProjectId(workspaceId) || workflowScopeKind(scope) !== null)
      return path;
    if (!path || path === (await roots.resolveAttachmentsRoot?.(scope)))
      return null;
    return path;
  };
}

export interface DaemonChatFileRef {
  readonly fileRootId: string;
  readonly relativePath: string;
}

function refused(
  kind: 'invalid_argument' | 'permission_denied' | 'capability_unavailable',
  message: string,
  reason: string,
): CanopyOperationError {
  return new CanopyOperationError({
    kind,
    message,
    details: { reason },
    retry: { kind: 'never' },
  });
}

function escapes(from: string, to: string): boolean {
  const path = relative(from, to);
  return path === '..' || path.startsWith(`..${sep}`) || isAbsolute(path);
}

async function realPathOfNearestAncestor(path: string): Promise<string> {
  let candidate = path;
  for (;;) {
    try {
      return await realpath(candidate);
    } catch (error) {
      if ((error as { code?: unknown }).code !== 'ENOENT') throw error;
      const exists = await lstat(candidate).then(
        () => true,
        () => false,
      );
      const parent = dirname(candidate);
      if (exists || parent === candidate) throw error;
      candidate = parent;
    }
  }
}

export async function leadsOutOfFolder(
  folder: string,
  path: string,
): Promise<boolean> {
  return escapes(folder, await realPathOfNearestAncestor(path));
}

export async function daemonBotHome(
  dataRoot: string,
  projectId: string,
): Promise<string | null> {
  return projectId === APP_ADVISOR_PROJECT_ID
    ? appAdvisorHomeDir(dataRoot)
    : daemonBotStorageAuthority(dataRoot).gitHome(projectId);
}

export async function resolveConfinedChatFile(
  dataRoot: string,
  roots: DaemonChatFileRoots | undefined,
  scope: ScopeKey,
  ref: DaemonChatFileRef,
): Promise<string> {
  const segments = ref.relativePath.split('/');
  if (
    ref.relativePath.includes('\0') ||
    (sep === '\\' && ref.relativePath.includes(sep)) ||
    /^[A-Za-z]:/.test(ref.relativePath) ||
    segments.some((part) => part === '' || part === '.' || part === '..')
  )
    throw refused(
      'invalid_argument',
      'Invalid chat file reference.',
      'file_ref_invalid',
    );
  const bot = isBotProjectId(scope.projectId);
  if (!bot && !roots)
    throw refused(
      'capability_unavailable',
      'The file roots of this chat are not available on this daemon.',
      'file_roots_uncomposed',
    );
  let root: string | null | undefined;
  try {
    root = bot
      ? ref.fileRootId === scope.projectId
        ? await daemonBotHome(dataRoot, scope.projectId)
        : null
      : await roots?.resolveFileRoot(scope, ref.fileRootId);
  } catch {
    root = null;
  }
  if (typeof root !== 'string' || root.length === 0 || root.includes('\0'))
    throw refused(
      'invalid_argument',
      'Unknown chat file root.',
      'file_root_unknown',
    );
  const base = resolve(dataRoot, root);
  const path = resolve(base, ...segments);
  let inside = !escapes(base, path) && path !== base;
  if (inside) {
    try {
      inside = !escapes(
        await realpath(base),
        await realPathOfNearestAncestor(path),
      );
    } catch {
      inside = false;
    }
  }
  if (!inside)
    throw refused(
      'permission_denied',
      'Chat file path escapes its root.',
      'file_ref_escape',
    );
  return path;
}

export async function confinedChatFileRefs(
  dataRoot: string,
  roots: DaemonChatFileRoots | undefined,
  scope: ScopeKey,
  stored: readonly unknown[],
  lookups: FileLookups,
): Promise<ReadonlyMap<string, DaemonChatFileRef>> {
  const refs = new Map<string, DaemonChatFileRef>();
  const paths = [...new Set(stored)].filter(
    (path): path is string =>
      typeof path === 'string' && isAbsolute(path) && !path.includes('\0'),
  );
  if (paths.length === 0 || !roots?.listFileRoots) return refs;
  const list = async (): Promise<readonly { id: string; base: string }[]> => {
    try {
      return ((await roots.listFileRoots?.(scope)) ?? [])
        .map(({ id, absolutePath }) => ({
          id,
          base: resolve(dataRoot, absolutePath),
        }))
        .sort((left, right) => right.base.length - left.base.length);
    } catch {
      return [];
    }
  };
  return lookups.read(async (lookup) => {
    const bases = (await lookup(`roots:${scope.projectId}`, list))?.value ?? [];
    for (const path of paths)
      for (const { id, base } of bases) {
        if (escapes(base, path)) continue;
        const ref = CoreChatFileRefSchema.safeParse({
          fileRootId: id,
          relativePath: relative(base, path).split(sep).join('/'),
        });
        if (!ref.success) continue;
        const confined = await lookup(base, () =>
          resolveConfinedChatFile(
            dataRoot,
            { resolveFileRoot: () => base },
            scope,
            ref.data,
          ).then(
            () => true,
            () => false,
          ),
        );
        if (confined === undefined) break;
        if (!confined.value) continue;
        refs.set(path, ref.data);
        break;
      }
    return refs;
  });
}

export async function chatCheckoutState(
  roots: DaemonChatFileRoots | undefined,
  { projectId, worktreeId }: ScopeKey,
  cwdRootId: string | undefined,
): Promise<WorktreeCheckoutState | 'gone' | 'unreadable'> {
  if (!roots?.checkoutState || isCoworkRoot(projectId, cwdRootId))
    return 'ready';
  try {
    return await roots.checkoutState({ projectId, worktreeId });
  } catch (error) {
    if (cwdRootId === undefined) return 'ready';
    return error instanceof CanopyOperationError &&
      error.payload.kind === 'not_found'
      ? 'gone'
      : 'unreadable';
  }
}

export const awaitsCheckout = (
  state: Awaited<ReturnType<typeof chatCheckoutState>>,
): boolean => state === 'pending' || state === 'unreadable';

export const CHECKOUT_PENDING =
  'This worktree is still being created. Send your message again when it’s ready.';
export const CHECKOUT_FAILED =
  "The worktree setup didn't finish, so this message wasn't sent. Copy it into a chat in a new worktree.";
