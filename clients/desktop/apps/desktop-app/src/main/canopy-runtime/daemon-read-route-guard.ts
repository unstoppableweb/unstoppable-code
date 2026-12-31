import { hostPlatformOperatingSystem } from '@canopy/core-platform';
import type { PlatformOperatingSystem } from '@canopy/core-runtime';
import type {
  CanopyCallerDescriptor,
  CanopyWorkspaceScope,
} from '@canopy/protocol/canopy-core';
import { isBotProjectId } from '@canopy/protocol/chat-targets';
import type { WorkspaceType } from '@canopy/desktop-shared/types';
import { hasCompleteWorkspaceRegistryIndex } from '../lib/workspace-registry';
import { isDaemonRoutableWindowSender } from './daemon-routable-caller';

export type FilesReadRouteOperation =
  | 'files.roots'
  | 'files.directory'
  | 'files.file'
  | 'files.search'
  | 'files.link';

export type GitReadRouteOperation =
  | 'git.branch.list'
  | 'git.remote.get'
  | 'git.worktree.health.get'
  | 'git.executable.get'
  | 'git.status.get'
  | 'git.diff.get'
  | 'git.mergeBase.get'
  | 'git.branch.publication.get';

export type ReviewReadRouteOperation = 'core.review.get';

export type ReadRouteOperation =
  | FilesReadRouteOperation
  | GitReadRouteOperation
  | ReviewReadRouteOperation;

export type ReadRoutePlatform = PlatformOperatingSystem;

export type ReadRouteDisposition =
  | { readonly kind: 'eligible' }
  | {
      readonly kind: 'blocked';
      readonly until: `CAN-${number}`;
      readonly reason: string;
    };

const ELIGIBLE: ReadRouteDisposition = { kind: 'eligible' };
const ELIGIBLE_ALL_PLATFORMS: Readonly<
  Record<ReadRoutePlatform, ReadRouteDisposition>
> = {
  darwin: ELIGIBLE,
  win32: ELIGIBLE,
  linux: ELIGIBLE,
};
const CHANGED_FILES_PENDING: ReadRouteDisposition = {
  kind: 'blocked',
  until: 'CAN-4103',
  reason: 'Reserved for the changed-files and diff reads.',
};
const CHANGED_FILES_QUALIFICATION_PENDING: ReadRouteDisposition = {
  kind: 'blocked',
  until: 'CAN-4103',
  reason:
    'Platform qualification has not been assessed for this reserved read.',
};

export const READ_ROUTE_TABLE: Readonly<
  Record<
    ReadRouteOperation,
    Readonly<Record<ReadRoutePlatform, ReadRouteDisposition>>
  >
> = {
  'files.roots': { darwin: ELIGIBLE, win32: ELIGIBLE, linux: ELIGIBLE },
  'files.directory': { darwin: ELIGIBLE, win32: ELIGIBLE, linux: ELIGIBLE },
  'files.file': { darwin: ELIGIBLE, win32: ELIGIBLE, linux: ELIGIBLE },
  'files.search': { darwin: ELIGIBLE, win32: ELIGIBLE, linux: ELIGIBLE },
  'files.link': { darwin: ELIGIBLE, win32: ELIGIBLE, linux: ELIGIBLE },
  'git.branch.list': ELIGIBLE_ALL_PLATFORMS,
  'git.remote.get': ELIGIBLE_ALL_PLATFORMS,
  'git.worktree.health.get': ELIGIBLE_ALL_PLATFORMS,
  'git.executable.get': ELIGIBLE_ALL_PLATFORMS,
  'git.status.get': {
    darwin: CHANGED_FILES_QUALIFICATION_PENDING,
    win32: CHANGED_FILES_QUALIFICATION_PENDING,
    linux: CHANGED_FILES_QUALIFICATION_PENDING,
  },
  'git.diff.get': ELIGIBLE_ALL_PLATFORMS,
  'git.mergeBase.get': ELIGIBLE_ALL_PLATFORMS,
  'git.branch.publication.get': ELIGIBLE_ALL_PLATFORMS,
  'core.review.get': ELIGIBLE_ALL_PLATFORMS,
};

export const READ_ROUTE_PREREQUISITES: Readonly<
  Record<ReadRouteOperation, ReadRouteDisposition>
> = {
  'files.roots': ELIGIBLE,
  'files.directory': ELIGIBLE,
  'files.file': ELIGIBLE,
  'files.search': ELIGIBLE,
  'files.link': ELIGIBLE,
  'git.branch.list': ELIGIBLE,
  'git.remote.get': ELIGIBLE,
  'git.worktree.health.get': ELIGIBLE,
  'git.executable.get': ELIGIBLE,
  'git.status.get': CHANGED_FILES_PENDING,
  'git.diff.get': ELIGIBLE,
  'git.mergeBase.get': ELIGIBLE,
  'git.branch.publication.get': ELIGIBLE,
  'core.review.get': ELIGIBLE,
};

export type ReadRouteScopeShape = 'worktree' | 'repository';

export const READ_ROUTE_SCOPE_SHAPES: Readonly<
  Record<ReadRouteOperation, ReadRouteScopeShape>
> = {
  'files.roots': 'worktree',
  'files.directory': 'worktree',
  'files.file': 'worktree',
  'files.search': 'worktree',
  'files.link': 'worktree',
  'git.branch.list': 'repository',
  'git.remote.get': 'repository',
  'git.worktree.health.get': 'worktree',
  'git.executable.get': 'repository',
  'git.status.get': 'repository',
  'git.diff.get': 'repository',
  'git.mergeBase.get': 'repository',
  'git.branch.publication.get': 'repository',
  'core.review.get': 'worktree',
};

export type ReadRouteTarget =
  | {
      readonly shape: 'worktree';
      readonly workspaceId: string;
      readonly worktreeId: string;
    }
  | {
      readonly shape: 'repository';
      readonly workspaceId: string;
      readonly worktreeId?: string;
      readonly repoId?: string;
    };

export interface ReadRouteLookups {
  readonly resolveWorktreeTargetIds: (
    projectId: string,
    worktreeId: string,
  ) => { projectId: string; worktreeId: string } | null;
  readonly workspaceType: (workspaceId: string) => WorkspaceType | null;
  readonly excludedWorkspaceIds: ReadonlySet<string>;
  readonly routedWorkspaceTypes: ReadonlySet<WorkspaceType>;
}

export interface ReadRouteInput {
  readonly operation: ReadRouteOperation;
  readonly platform: ReadRoutePlatform | null;
  readonly caller: CanopyCallerDescriptor;
  readonly senderId: number;
  readonly scope: CanopyWorkspaceScope;
  readonly lookups: ReadRouteLookups;
}

const SCOPE_SELECTORS: Readonly<
  Record<ReadRouteScopeShape, ReadonlySet<string>>
> = {
  worktree: new Set(['workspaceId', 'worktreeId']),
  repository: new Set(['workspaceId', 'worktreeId', 'repoId']),
};

function hasOnlySelectors(
  scope: CanopyWorkspaceScope,
  allowed: ReadonlySet<string>,
): boolean {
  return Object.entries(scope).every(
    ([key, value]) => value === undefined || allowed.has(key),
  );
}

export function resolveReadRoutePlatform(
  read: () => ReadRoutePlatform = hostPlatformOperatingSystem,
): ReadRoutePlatform | null {
  try {
    return read();
  } catch {
    return null;
  }
}

export function isLocalWindowCaller(
  caller: CanopyCallerDescriptor,
  senderId: number,
): boolean {
  return isDaemonRoutableWindowSender(caller, senderId);
}

export function evaluateReadRoute(
  input: ReadRouteInput,
): ReadRouteTarget | null {
  const { operation, platform } = input;
  if (platform === null) return null;
  if (READ_ROUTE_PREREQUISITES[operation].kind !== 'eligible') return null;
  if (READ_ROUTE_TABLE[operation][platform].kind !== 'eligible') return null;
  return evaluateLocalRouteTarget({
    ...input,
    shape: READ_ROUTE_SCOPE_SHAPES[operation],
  });
}

export function evaluateLocalRouteTarget(
  input: Pick<ReadRouteInput, 'caller' | 'senderId' | 'scope' | 'lookups'> & {
    readonly shape: ReadRouteScopeShape;
  },
): ReadRouteTarget | null {
  if (!isLocalWindowCaller(input.caller, input.senderId)) return null;
  return resolveLocalRouteScope(input);
}

export function resolveLocalRouteScope(
  input: Pick<ReadRouteInput, 'scope' | 'lookups'> & {
    readonly shape: ReadRouteScopeShape;
  },
): ReadRouteTarget | null {
  const { scope, lookups, shape } = input;
  const { workspaceId, worktreeId, repoId } = scope;
  if (
    workspaceId === undefined ||
    (shape === 'worktree' && worktreeId === undefined) ||
    !hasOnlySelectors(scope, SCOPE_SELECTORS[shape])
  )
    return null;
  if (
    isBotProjectId(workspaceId) ||
    lookups.excludedWorkspaceIds.has(workspaceId)
  )
    return null;
  const resolved =
    worktreeId === undefined
      ? null
      : lookups.resolveWorktreeTargetIds(workspaceId, worktreeId);
  if (worktreeId !== undefined && !resolved) return null;
  const type = lookups.workspaceType(resolved?.projectId ?? workspaceId);
  const routed =
    type === null
      ? !hasCompleteWorkspaceRegistryIndex()
      : lookups.routedWorkspaceTypes.has(type);
  if (!routed) return null;
  if (shape === 'worktree')
    return resolved
      ? {
          shape,
          workspaceId: resolved.projectId,
          worktreeId: resolved.worktreeId,
        }
      : null;
  return {
    shape,
    workspaceId: resolved?.projectId ?? workspaceId,
    ...(resolved && { worktreeId: resolved.worktreeId }),
    ...(repoId !== undefined && { repoId }),
  };
}
