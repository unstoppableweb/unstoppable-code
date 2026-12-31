import { hostPlatformOperatingSystem } from '@canopy/core-platform';
import { type PlatformOperatingSystem } from '@canopy/core-runtime';
import { isValidId } from '@canopy/core-runtime/node/identifiers';
import { CanopyOperationError } from '@canopy/core-runtime/runtime/errors';
import {
  isReservedProjectId,
  STANDALONE_CHAT_PROJECT_ID,
} from '@canopy/protocol/chat-targets';
import {
  CORE_SUMMARY_GRANTS,
  CORE_WORKTREE_SUMMARY_BATCH_MAX,
  type CanopyCallerDescriptor,
  type CanopyQueryHandlerMap,
  type CanopyQueryParams,
  type CanopyQueryResult,
  type CoreWorktreeBaseBranchGetResult,
} from '@canopy/protocol/canopy-core';
import {
  CODE_REVIEW_CHAT_PROJECT_ID,
  PIPELINE_EDITOR_PROJECT_ID,
  PLAN_EXPLORE_CHAT_PROJECT_ID,
  SHARED_CONTAINER_VIEWER_PROJECT_ID,
  type WorktreeSummaryData,
  type WorktreeSummaryLoadBatchResponse,
  type WorktreeSummaryLoadRequest,
} from '@canopy/desktop-shared/types';
import { isAppManagedChatWorkspace } from '../lib/paths';
import { isW5DaemonFlipCompiled } from '../lib/w5-flip-gate';
import { getElectronDaemonHealth } from './electron-daemon-health';
import { isDaemonRoutableCaller } from './daemon-routable-caller';
import type { DesktopDomainAdapter } from './desktop-runtime';
import { LOCAL_DESKTOP_AUTHORITY_ID } from './desktop-runtime-identity';
import {
  expiredCursor,
  isDaemonCursorKnown,
  onDaemonCallerFailClosed,
  onDaemonShared,
  onDaemonSharedFailClosed,
  rememberCursor,
  resetDaemonWorktreeSession,
} from './electron-daemon-worktree-access';

/**
 * Electron main's worktree reads on the core daemon (CAN-9912):
 * - `core.worktree.list` & `core.worktree.get` (over the daemon's W5 read model)
 * - `core.summary.get`, `core.worktree.summary.get`, `core.worktree.summary.batchGet`
 * - `core.worktree.baseBranch.get`
 *
 * On macOS, Linux and Windows, Electron main routes eligible reads to the
 * daemon over leased sessions. Reads from this computer's own windows fail
 * closed: a latched or unreachable daemon (host setup included), a dropped
 * session or a lapsed lease (`not_found` with the lease-required message)
 * refuses as `unavailable` with nothing read in process (CAN-9913 PR 7.9n,
 * 7.11g, 7.11o). Worktree list and get from those windows have no in-process
 * path at all on a selected host (CAN-9912 D3-1, Ruling 9767): a daemon that
 * does not advertise or serve them refuses as typed `capability_unavailable`
 * (see {@link daemonWorktreeListUnserved}). The summary reads still read in
 * process for such a daemon and for anything the daemon does not hold. Any
 * other refusal is the answer. Remote Control's `core.worktree.summary.*`
 * reads keep the in-process outage fallback.
 */

/** Hosts reading worktree data from the daemon; peer-only reads reach Windows main
 * too (CAN-5771 D19), and an attached desktop keeps them in process pre-send. */
export const DAEMON_WORKTREE_READ_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = {
  darwin: true,
  linux: true,
  win32: true,
};

/** Reads only local state: a host the platform table selects. */
function selectDaemonWorktreeReadHost(): boolean {
  try {
    const platform = hostPlatformOperatingSystem();
    return DAEMON_WORKTREE_READ_PLATFORMS[platform] === true;
  } catch {
    return false;
  }
}

/** Reads only local state: a selected host and the daemon not latched unreachable. */
export function selectDaemonWorktreeRead(): boolean {
  return (
    selectDaemonWorktreeReadHost() && !getElectronDaemonHealth().isLatched()
  );
}

/** Reads only local state: a selected host and the compiled W5 daemon flip. */
function selectDaemonW5WorktreeReadHost(): boolean {
  return selectDaemonWorktreeReadHost() && isW5DaemonFlipCompiled();
}

/**
 * A workspace whose summary and worktree records live under `workspaces/<id>/`
 * of the canonical data root. Sentinels, bots, shared-container viewers, and
 * app-managed chat projects stay in process.
 */
export function isDaemonWorktreeFolderId(
  workspaceId: unknown,
): workspaceId is string {
  return (
    isValidId(workspaceId) &&
    !isReservedProjectId(workspaceId) &&
    workspaceId !== SHARED_CONTAINER_VIEWER_PROJECT_ID &&
    workspaceId !== STANDALONE_CHAT_PROJECT_ID &&
    workspaceId !== PLAN_EXPLORE_CHAT_PROJECT_ID &&
    workspaceId !== CODE_REVIEW_CHAT_PROJECT_ID &&
    workspaceId !== PIPELINE_EDITOR_PROJECT_ID &&
    !isAppManagedChatWorkspace(workspaceId)
  );
}

type WorktreeListGetOperation = 'core.worktree.list' | 'core.worktree.get';

/**
 * A routed worktree list or get the daemon does not serve (not advertised,
 * or `capability_unavailable`): refused typed, never read in process
 * (CAN-9912 D3-1). A newer daemon serves it, so the retry is after a
 * manifest refresh.
 */
export function daemonWorktreeListUnserved(
  operation: WorktreeListGetOperation,
): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'capability_unavailable',
    message: `The app's background service does not serve ${operation}. Restart the app to update it.`,
    retry: { kind: 'after_refresh', resource: 'core.runtime.manifest.get' },
  });
}

function withDaemonAuthority<
  Params extends
    | CanopyQueryParams<'core.worktree.list'>
    | CanopyQueryParams<'core.worktree.get'>
    | CanopyQueryParams<'core.summary.get'>,
>(params: Params, daemonAuthorityId: string): Params {
  if (params.scope?.authorityId !== LOCAL_DESKTOP_AUTHORITY_ID) return params;
  return {
    ...params,
    scope: { ...params.scope, authorityId: daemonAuthorityId },
  };
}

function namesOtherAuthority(
  scope: { readonly authorityId?: string } | undefined,
): boolean {
  const authorityId = scope?.authorityId;
  return (
    authorityId !== undefined && authorityId !== LOCAL_DESKTOP_AUTHORITY_ID
  );
}

/**
 * A worktree list: the daemon's answer where selected, else `inProcess`. A
 * window's read fails closed on a daemon outage (CAN-9913 PR 7.11o) and on a
 * daemon that does not serve it (CAN-9912 D3-1). On a selected host every
 * window listing is the daemon's, so a cursor it did not mint is expired.
 */
export async function readWorktreeListInDaemon(
  params: CanopyQueryParams<'core.worktree.list'>,
  caller: CanopyCallerDescriptor | undefined,
  inLegacyProjection: boolean,
  inProcess: () => Promise<CanopyQueryResult<'core.worktree.list'>>,
): Promise<CanopyQueryResult<'core.worktree.list'>> {
  if (
    inLegacyProjection ||
    namesOtherAuthority(params.scope) ||
    !isDaemonRoutableCaller(caller)
  ) {
    return inProcess();
  }
  if (!selectDaemonW5WorktreeReadHost()) return inProcess();
  if (params.cursor !== undefined) {
    if (!isDaemonCursorKnown(caller, params.cursor)) throw expiredCursor();
    rememberCursor(caller, params.cursor);
    const page = await onDaemonCallerFailClosed(
      caller,
      ['core.worktree.read'],
      'core.worktree.list',
      (session, authorityId) =>
        session.query(
          'core.worktree.list',
          withDaemonAuthority(params, authorityId),
        ),
    );
    if (page === null) throw expiredCursor();
    rememberCursor(caller, page.nextCursor);
    return page;
  }
  const page = await onDaemonCallerFailClosed(
    caller,
    ['core.worktree.read'],
    'core.worktree.list',
    (session, authorityId) =>
      session.query(
        'core.worktree.list',
        withDaemonAuthority(params, authorityId),
      ),
  );
  if (page === null) throw daemonWorktreeListUnserved('core.worktree.list');
  rememberCursor(caller, page.nextCursor);
  return page;
}

/**
 * A worktree get: the daemon's answer where selected, else `inProcess`. A
 * window's read fails closed on a daemon outage (CAN-9913 PR 7.11o) and on a
 * daemon that does not serve it (CAN-9912 D3-1).
 */
export async function readWorktreeGetInDaemon(
  params: CanopyQueryParams<'core.worktree.get'>,
  caller: CanopyCallerDescriptor | undefined,
  inLegacyProjection: boolean,
  inProcess: () => Promise<CanopyQueryResult<'core.worktree.get'>>,
): Promise<CanopyQueryResult<'core.worktree.get'>> {
  if (
    inLegacyProjection ||
    namesOtherAuthority(params.scope) ||
    !isDaemonRoutableCaller(caller) ||
    !selectDaemonW5WorktreeReadHost()
  ) {
    return inProcess();
  }
  const worktree = await onDaemonCallerFailClosed(
    caller,
    ['core.worktree.read'],
    'core.worktree.get',
    (session, authorityId) =>
      session.query(
        'core.worktree.get',
        withDaemonAuthority(params, authorityId),
      ),
  );
  if (worktree === null) throw daemonWorktreeListUnserved('core.worktree.get');
  return worktree;
}

type WorktreeListGetHandlers<Context> = Pick<
  CanopyQueryHandlerMap<Context>,
  WorktreeListGetOperation
>;

/**
 * The workspace adapter's worktree list and get routed to the daemon where
 * selected. Calls inside a legacy projection always read in process: the
 * sidebar and workspace config IPC channels rebuild their answers from
 * captures only main's adapter makes.
 */
export function daemonWorktreeReads<
  Context extends { readonly caller?: CanopyCallerDescriptor } | undefined,
>(
  handlers: WorktreeListGetHandlers<Context>,
  inLegacyProjection: () => boolean,
): WorktreeListGetHandlers<Context> {
  const list = handlers['core.worktree.list'];
  const get = handlers['core.worktree.get'];
  return {
    'core.worktree.list': async (params, context) =>
      readWorktreeListInDaemon(
        params,
        context?.caller,
        inLegacyProjection(),
        async () => list(params, context),
      ),
    'core.worktree.get': async (params, context) =>
      readWorktreeGetInDaemon(
        params,
        context?.caller,
        inLegacyProjection(),
        async () => get(params, context),
      ),
  };
}

/**
 * Canonical `core.summary.get` on the daemon where selected, when the summary
 * is not currently regenerating in main and the call is outside a legacy
 * capture projection. A window's read fails closed on a daemon outage
 * (CAN-9913 PR 7.11o).
 */
export function withDaemonWorktreeSummaryRead(
  adapter: DesktopDomainAdapter,
  options: {
    readonly isPending: (scope: {
      readonly workspaceId: string;
      readonly worktreeId: string;
    }) => boolean;
    readonly inLegacyProjection: () => boolean;
  },
): DesktopDomainAdapter {
  const inProcess = adapter.queries?.['core.summary.get'];
  if (!inProcess) return adapter;
  return {
    ...adapter,
    queries: {
      ...adapter.queries,
      'core.summary.get': async (params, context) => {
        const { workspaceId, worktreeId, targetId } = params.scope;
        if (
          options.inLegacyProjection() ||
          !isDaemonRoutableCaller(context?.caller) ||
          namesOtherAuthority(params.scope) ||
          targetId !== undefined ||
          !isDaemonWorktreeFolderId(workspaceId) ||
          !isValidId(worktreeId) ||
          options.isPending({ workspaceId, worktreeId }) ||
          !selectDaemonWorktreeReadHost()
        ) {
          return inProcess(params, context);
        }
        const answer = await onDaemonCallerFailClosed(
          context?.caller,
          [CORE_SUMMARY_GRANTS.read],
          'core.summary.get',
          (session, authorityId) =>
            session.query(
              'core.summary.get',
              withDaemonAuthority(params, authorityId),
            ),
        );
        if (answer === null || options.isPending({ workspaceId, worktreeId })) {
          return inProcess(params, context);
        }
        return answer;
      },
    },
  };
}

/**
 * One worktree's persisted summary: daemon on a selected host, else `inProcess`.
 * Reads the persisted summary file directly (the pending-regeneration `stale`
 * state applies only to canonical `core.summary.get`). When `onUnexpectedError`
 * is supplied, unexpected daemon refusals invoke it and fall back to
 * `inProcess` without catching errors thrown by `inProcess` itself.
 */
export async function readWorktreeSummaryInDaemon(
  workspaceId: string,
  worktreeId: string,
  inProcess: () => Promise<WorktreeSummaryData | null>,
  onUnexpectedError?: (error: unknown) => void,
): Promise<WorktreeSummaryData | null> {
  if (
    !isDaemonWorktreeFolderId(workspaceId) ||
    !isValidId(worktreeId) ||
    !selectDaemonWorktreeRead()
  ) {
    return inProcess();
  }
  let answer: { readonly summary: WorktreeSummaryData | null } | null;
  try {
    answer = await onDaemonShared('core.worktree.summary.get', (session) =>
      session.query('core.worktree.summary.get', { workspaceId, worktreeId }),
    );
  } catch (error) {
    if (!onUnexpectedError) throw error;
    onUnexpectedError(error);
    return inProcess();
  }
  if (answer === null) return inProcess();
  return answer.summary;
}

/** A batch of worktree summaries: daemon on a selected host, else `inProcess`. */
export async function readWorktreeSummaryBatchInDaemon(
  requests: readonly WorktreeSummaryLoadRequest[],
  inProcess: () => Promise<WorktreeSummaryLoadBatchResponse>,
  onUnexpectedError?: (error: unknown) => void,
): Promise<WorktreeSummaryLoadBatchResponse> {
  if (
    requests.length === 0 ||
    requests.length > CORE_WORKTREE_SUMMARY_BATCH_MAX ||
    !selectDaemonWorktreeRead() ||
    !requests.every(
      (request) =>
        isDaemonWorktreeFolderId(request.projectId) &&
        isValidId(request.worktreeId),
    )
  ) {
    return inProcess();
  }
  let answer: { readonly summaries: WorktreeSummaryLoadBatchResponse } | null;
  try {
    answer = await onDaemonShared('core.worktree.summary.batchGet', (session) =>
      session.query('core.worktree.summary.batchGet', {
        worktrees: requests.map((request) => ({
          workspaceId: request.projectId,
          worktreeId: request.worktreeId,
        })),
      }),
    );
  } catch (error) {
    if (!onUnexpectedError) throw error;
    onUnexpectedError(error);
    return inProcess();
  }
  if (answer === null) return inProcess();
  return answer.summaries;
}

/**
 * `worktree-summary:load` for this computer's own windows (CAN-9913 PR 7.11g):
 * fails closed. A latched or unreachable daemon, a host setup failure, a
 * session that closes under the read or a lapsed lease refuses as
 * `unavailable` with nothing read in process, and any other daemon refusal is
 * the answer. `inProcess` answers only a workspace the daemon does not hold,
 * an unselected host, and a daemon that does not serve the read to this peer
 * (unadvertised, `capability_unavailable`, `permission_denied`). Remote
 * Control keeps {@link readWorktreeSummaryInDaemon}.
 */
export async function readWorktreeSummaryInDaemonFailClosed(
  workspaceId: string,
  worktreeId: string,
  inProcess: () => Promise<WorktreeSummaryData | null>,
): Promise<WorktreeSummaryData | null> {
  if (
    !isDaemonWorktreeFolderId(workspaceId) ||
    !isValidId(worktreeId) ||
    !selectDaemonWorktreeReadHost()
  ) {
    return inProcess();
  }
  const answer = await onDaemonSharedFailClosed(
    'core.worktree.summary.get',
    (session) =>
      session.query('core.worktree.summary.get', { workspaceId, worktreeId }),
  );
  return answer === null ? inProcess() : answer.summary;
}

/**
 * `worktree-summary:load-batch` for this computer's own windows: fails closed
 * as {@link readWorktreeSummaryInDaemonFailClosed}. A batch the daemon cannot
 * hold (empty, over its limit, or naming a workspace it does not hold) never
 * reaches it. Remote Control keeps {@link readWorktreeSummaryBatchInDaemon}.
 */
export async function readWorktreeSummaryBatchInDaemonFailClosed(
  requests: readonly WorktreeSummaryLoadRequest[],
  inProcess: () => Promise<WorktreeSummaryLoadBatchResponse>,
): Promise<WorktreeSummaryLoadBatchResponse> {
  if (
    requests.length === 0 ||
    requests.length > CORE_WORKTREE_SUMMARY_BATCH_MAX ||
    !selectDaemonWorktreeReadHost() ||
    !requests.every(
      (request) =>
        isDaemonWorktreeFolderId(request.projectId) &&
        isValidId(request.worktreeId),
    )
  ) {
    return inProcess();
  }
  const answer = await onDaemonSharedFailClosed(
    'core.worktree.summary.batchGet',
    (session) =>
      session.query('core.worktree.summary.batchGet', {
        worktrees: requests.map((request) => ({
          workspaceId: request.projectId,
          worktreeId: request.worktreeId,
        })),
      }),
  );
  return answer === null ? inProcess() : answer.summaries;
}

/** A worktree's tracked base branch from the daemon, or `null` where it does not
 * serve this peer; an outage refuses as unavailable (CAN-9913 PR 7.9n). */
export async function readWorktreeBaseBranchInDaemon(params: {
  readonly workspaceId: string;
  readonly worktreeId: string;
  readonly repoId?: string;
}): Promise<CoreWorktreeBaseBranchGetResult | null> {
  if (
    !isDaemonWorktreeFolderId(params.workspaceId) ||
    !isValidId(params.worktreeId) ||
    !selectDaemonWorktreeReadHost()
  ) {
    return null;
  }
  return onDaemonSharedFailClosed('core.worktree.baseBranch.get', (session) =>
    session.query('core.worktree.baseBranch.get', {
      workspaceId: params.workspaceId,
      worktreeId: params.worktreeId,
      ...(params.repoId !== undefined ? { repoId: params.repoId } : {}),
    }),
  );
}

/** Tests only: forget every daemon-issued cursor and per-caller session. */
export function resetDaemonWorktreeReadsForTests(): void {
  resetDaemonWorktreeSession();
}
