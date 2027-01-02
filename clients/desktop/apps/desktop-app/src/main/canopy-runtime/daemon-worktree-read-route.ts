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

export const DAEMON_WORKTREE_READ_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = {
  darwin: true,
  linux: true,
  win32: true,
};

function selectDaemonWorktreeReadHost(): boolean {
  try {
    const platform = hostPlatformOperatingSystem();
    return DAEMON_WORKTREE_READ_PLATFORMS[platform] === true;
  } catch {
    return false;
  }
}

export function selectDaemonWorktreeRead(): boolean {
  return (
    selectDaemonWorktreeReadHost() && !getElectronDaemonHealth().isLatched()
  );
}

function selectDaemonW5WorktreeReadHost(): boolean {
  return selectDaemonWorktreeReadHost() && isW5DaemonFlipCompiled();
}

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

export function resetDaemonWorktreeReadsForTests(): void {
  resetDaemonWorktreeSession();
}
