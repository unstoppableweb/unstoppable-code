import { hostPlatformOperatingSystem } from '@canopy/core-platform';
import type { PlatformOperatingSystem } from '@canopy/core-runtime';
import type {
  CanopyCallerDescriptor,
  CanopyWorkspaceScope,
} from '@canopy/protocol/canopy-core';
import { isBotProjectId } from '@canopy/protocol/chat-targets';
import type { WorkspaceType } from '@canopy/desktop-shared/types';
import { isDaemonRoutableWindowSender } from './daemon-routable-caller';

/**
 * Which local reads may be sent to the core daemon, as code (CAN-5501).
 * The eligibility half of each daemon read route: the operation × platform
 * qualification table, operation prerequisites, caller and scope rules, and
 * local lookups only, never daemon contact. A route still applies its own
 * disposal and selection set.
 * Nothing here reads a user setting; under the always-on daemon model there
 * is no switch.
 */

export type FilesReadRouteOperation =
  | 'files.roots'
  | 'files.directory'
  | 'files.file'
  | 'files.search'
  | 'files.link';

/** `status` is reserved for CAN-4103's changed-files reads. */
export type GitReadRouteOperation =
  | 'git.branch.list'
  | 'git.remote.get'
  | 'git.worktree.health.get'
  | 'git.executable.get'
  | 'git.status.get'
  | 'git.diff.get'
  // CAN-6803: the Git facts window callers read.
  | 'git.mergeBase.get'
  | 'git.branch.publication.get';

/** CAN-8939: a window's code review read. */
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
      /** The ticket that satisfies this prerequisite or qualification. */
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
const WINDOWS_PENDING: ReadRouteDisposition = {
  kind: 'blocked',
  until: 'CAN-4732',
  reason: 'Windows daemon Git reads are not verified.',
};
const ELIGIBLE_EXCEPT_WINDOWS: Readonly<
  Record<ReadRoutePlatform, ReadRouteDisposition>
> = {
  darwin: ELIGIBLE,
  win32: WINDOWS_PENDING,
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

/**
 * Platform qualification only, not route selection or proof of serving.
 * Roots and directory keep their shipped reach on all three hosts. File,
 * search, link and branch list qualified on Linux in CAN-5547 after their
 * equivalence suites passed; Linux owns the daemon since CAN-4966. File,
 * search and link qualified on Windows in CAN-9905: the daemon runs the
 * direct reader's own core-runtime engines, whose real-path containment
 * refuses junction and symbolic-link escapes without `O_NOFOLLOW`, and the
 * packaged Windows smoke serves each over the secured pipe. Worktree
 * health qualified on macOS and Linux in CAN-4729: its checks run no network
 * Git, and the daemon answers with codes only. The diff read qualified there
 * in CAN-4729 too: revision 3 answers the reads the legacy changed-files
 * lists are rebuilt from, and a missing object fails as `objectMissing`
 * instead of fetching. The remote read qualified there in CAN-4729 for the
 * GitHub slug, which needs only the endpoint's host and path: it reads
 * configuration and runs no network Git. Its other callers (`repo:get-remote-url`
 * and the workspace reference repository health) answer with the origin URL
 * as Git printed it, which the contract withholds or strips, so they never
 * call the route. CAN-9905 qualified all six routed Git reads (branch list,
 * remote, worktree health, diff, merge base and branch publication) on Windows
 * after the five fact commands joined the native-job Windows repository
 * manifest (CAN-5943).
 * Git executable status qualified on all three in CAN-9905, superseding
 * CAN-4729's decision to keep it in process: the daemon now runs most of the
 * app's Git, so its selection is the one the status should show, and the
 * daemon selects with the same shared policy and saved preference. Revision 2
 * carries the selected Git's path and message only. Main keeps its own
 * detection for Browse, the installers and its spawns; a routed status runs
 * it once in the background only while main has published no Git.
 * Reserved cells stay blocked pending assessment even when prerequisites
 * are met.
 * A missing row or platform fails to compile.
 */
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
    win32: WINDOWS_PENDING,
    linux: CHANGED_FILES_QUALIFICATION_PENDING,
  },
  'git.diff.get': ELIGIBLE_ALL_PLATFORMS,
  'git.mergeBase.get': ELIGIBLE_ALL_PLATFORMS,
  'git.branch.publication.get': ELIGIBLE_ALL_PLATFORMS,
  // CAN-8939: the review read's lazy fetch and Git reads are qualified on
  // macOS and Linux only.
  'core.review.get': ELIGIBLE_EXCEPT_WINDOWS,
};

/** Non-platform blockers survive any platform qualification change. */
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

/**
 * The scope selectors an operation's IPC requests carry; any other selector
 * keeps the in-process reader, so no route reinterprets a foreign selection.
 * `worktree`: exactly `{workspaceId, worktreeId}`. `repository`: a
 * `workspaceId` with an optional `worktreeId` and `repoId`.
 */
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

/** The trusted ids a plan carries, after alias resolution. */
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
  /** Trusted alias normalization (standalone Cowork); `null` stays in-process. */
  readonly resolveWorktreeTargetIds: (
    projectId: string,
    worktreeId: string,
  ) => { projectId: string; worktreeId: string } | null;
  readonly workspaceType: (workspaceId: string) => WorkspaceType | null;
  /** Checked on the requested id, before alias resolution. */
  readonly excludedWorkspaceIds: ReadonlySet<string>;
  readonly routedWorkspaceTypes: ReadonlySet<WorkspaceType>;
}

export interface ReadRouteInput {
  readonly operation: ReadRouteOperation;
  /** `null`: an unknown host, which no cell names, so every read stays in-process. */
  readonly platform: ReadRoutePlatform | null;
  readonly caller: CanopyCallerDescriptor;
  /** The trusted IPC event's sender. */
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

/**
 * The host platform the table is read for; an unsupported host is `null`,
 * which keeps every read in-process.
 */
export function resolveReadRoutePlatform(
  read: () => ReadRoutePlatform = hostPlatformOperatingSystem,
): ReadRoutePlatform | null {
  try {
    return read();
  } catch {
    return null;
  }
}

/**
 * The local window caller trusted main derived for this exact sender.
 * Remote-control bridge callers (`remote-bridge:<id>`) never match: they
 * always keep the in-process reader, by decision.
 */
export function isLocalWindowCaller(
  caller: CanopyCallerDescriptor,
  senderId: number,
): boolean {
  return isDaemonRoutableWindowSender(caller, senderId);
}

/**
 * Whether a read is eligible, independent of production selection: satisfied
 * operation prerequisites and platform qualification for this host,
 * the trusted local window caller for this exact sender, a scope of the
 * operation's shape, and a registered, routed workspace. `null` keeps the
 * in-process reader.
 */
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

/** Shared local caller/scope guard, also used by the entry mutation and watch routes. */
export function evaluateLocalRouteTarget(
  input: Pick<ReadRouteInput, 'caller' | 'senderId' | 'scope' | 'lookups'> & {
    readonly shape: ReadRouteScopeShape;
  },
): ReadRouteTarget | null {
  if (!isLocalWindowCaller(input.caller, input.senderId)) return null;
  return resolveLocalRouteScope(input);
}

/**
 * The scope half of {@link evaluateLocalRouteTarget}, with no caller check:
 * only for a route that admits its caller itself, such as the paired-device
 * file revert (CAN-9912), which the daemon admits or nothing does.
 */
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
  // Only registered workspaces: an unknown id keeps the in-process read.
  const type = lookups.workspaceType(resolved?.projectId ?? workspaceId);
  if (type === null || !lookups.routedWorkspaceTypes.has(type)) return null;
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
