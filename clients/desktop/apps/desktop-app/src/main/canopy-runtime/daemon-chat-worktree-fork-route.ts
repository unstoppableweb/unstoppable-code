import { randomUUID } from 'node:crypto';
import { runAgentHostRead, runAgentHostWrite } from '@canopy/core-client';
import { CanopyOutcomeUnknownError } from '@canopy/core-client/outcome';
import {
  CanopyOperationError,
  type CanopyHandlerContext,
  type PlatformOperatingSystem,
} from '@canopy/core-runtime';
import type { AgentHostRoute } from '@canopy/desktop-shared/node/agent-host-route/selector';
import type { ApprovalMode } from '@canopy/desktop-shared/types';
import type {
  CoreChatTabsForkWorktreeParams,
  CoreChatTabsForkWorktreeResult,
} from '@canopy/protocol/canopy-core';
import {
  boundingApprovalMode,
  isApprovalModeDowngrade,
} from '../approvals/live-approval-modes';
import {
  assertDaemonChatWriter,
  openChatCopySession,
  resolveDaemonChatRoute,
  typedChatDaemonError,
} from './daemon-chat-session';
import {
  BRANCH_UNCHECKED,
  defaultSession,
  OPERATION,
  SETTLE_DEADLINE_MS,
  settleCalls,
  SOURCE_APPROVAL_CHANGED,
  type ChatWorktreeForkRouteOptions,
} from './worktree-fork-route-support';

export {
  isUncheckedBranchRefusal,
  type ChatWorktreeForkRouteOptions,
} from './worktree-fork-route-support';

export const DAEMON_CHAT_WORKTREE_FORK_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = Object.freeze({
  darwin: true,
  linux: true,
  win32: true,
});

export function resolveChatWorktreeForkRoute(
  options: ChatWorktreeForkRouteOptions = {},
): () => AgentHostRoute {
  return resolveDaemonChatRoute(DAEMON_CHAT_WORKTREE_FORK_PLATFORMS, options);
}

type SelectedForkTab = NonNullable<
  CoreChatTabsForkWorktreeParams['selectedTab']
>;

async function currentSourceMode(
  params: CoreChatTabsForkWorktreeParams,
  selected: SelectedForkTab,
  options: ChatWorktreeForkRouteOptions,
  deadline: AbortSignal,
): Promise<ApprovalMode> {
  const read = await forkWorktreeTabsOnDaemon(
    {
      projectId: params.projectId,
      sourceWorktreeId: params.sourceWorktreeId,
      destinationWorktreeId: params.destinationWorktreeId,
      selectedTab: selected,
      admitOnly: true,
      _meta: { idempotencyKey: `worktree-fork-recheck:${randomUUID()}` },
    },
    options,
    deadline,
  );
  const source = read?.preflightTabs?.find(
    (tab) => tab.sourceTabId === selected.sourceTabId,
  );
  if (!source) return 'ask';
  const { resolvePersistedApprovalMode } =
    await import('../approvals/approval-rule-sources');
  const saved = await resolvePersistedApprovalMode(
    params.projectId,
    params.sourceWorktreeId,
    source.approvalMode,
  );
  return boundingApprovalMode(
    params.projectId,
    params.sourceWorktreeId,
    selected.sourceTabId,
    saved,
  );
}

async function lowerBranch(
  params: CoreChatTabsForkWorktreeParams,
  selected: SelectedForkTab,
  mode: ApprovalMode,
  options: ChatWorktreeForkRouteOptions,
  deadline: AbortSignal,
): Promise<ApprovalMode | null> {
  const lowered = await forkWorktreeTabsOnDaemon(
    {
      projectId: params.projectId,
      sourceWorktreeId: params.sourceWorktreeId,
      destinationWorktreeId: params.destinationWorktreeId,
      selectedTab: selected,
      tabOverrides: [
        {
          sourceTabId: selected.sourceTabId,
          destinationTabId: selected.destinationTabId,
          approvalMode: mode,
        },
      ],
      tightenOnly: true,
      _meta: { idempotencyKey: `worktree-fork-tighten:${randomUUID()}` },
    },
    options,
    deadline,
  );
  if (
    lowered &&
    !lowered.tabBindings.some(
      ({ destinationTabId }) => destinationTabId === selected.destinationTabId,
    )
  )
    return null;
  const held = lowered?.selectedTabApprovalMode;
  if (held === undefined || isApprovalModeDowngrade(held, mode))
    throw new Error('The daemon did not tighten the new branch.');
  return held;
}

async function settleBranchMode(
  params: CoreChatTabsForkWorktreeParams,
  selected: SelectedForkTab,
  requested: ApprovalMode,
  committed: ApprovalMode | undefined,
  options: ChatWorktreeForkRouteOptions,
): Promise<ApprovalMode | null> {
  const deadline = new AbortController();
  const timer = setTimeout(() => deadline.abort(), SETTLE_DEADLINE_MS);
  try {
    return await settleBefore(
      deadline.signal,
      params,
      selected,
      requested,
      committed,
      options,
    );
  } finally {
    clearTimeout(timer);
  }
}

async function settleBefore(
  deadline: AbortSignal,
  params: CoreChatTabsForkWorktreeParams,
  selected: SelectedForkTab,
  requested: ApprovalMode,
  committed: ApprovalMode | undefined,
  options: ChatWorktreeForkRouteOptions,
): Promise<ApprovalMode | null> {
  const settle = settleCalls(options, deadline);
  const lower = (mode: ApprovalMode): Promise<ApprovalMode | null> =>
    settle((connected) =>
      lowerBranch(params, selected, mode, connected, deadline),
    );
  let mode = committed;
  let latest: ApprovalMode = requested;
  let unread: { readonly cause: unknown } | undefined;
  try {
    while (mode !== 'ask') {
      try {
        latest = await settle((connected) =>
          currentSourceMode(params, selected, connected, deadline),
        );
      } catch (error) {
        unread = { cause: error };
        latest = 'ask';
      }
      if (mode !== undefined && !isApprovalModeDowngrade(mode, latest)) break;
      const held = await lower(latest);
      if (held === null) return null;
      mode = held;
    }
  } catch (error) {
    const safe = await lower('ask').then(
      () => true,
      () => false,
    );
    const stricter =
      unread === undefined && isApprovalModeDowngrade(requested, latest);
    if (!safe || stricter)
      throw new CanopyOperationError(
        {
          kind: 'failed_precondition',
          code: SOURCE_APPROVAL_CHANGED,
          message: stricter
            ? "The new chat could not follow its source's approval mode."
            : "The new chat's approval mode could not be checked against its source or set to Ask.",
          ...(!stricter && { details: { reason: BRANCH_UNCHECKED } }),
          retry: { kind: 'never' },
        },
        error,
      );
    unread ??= { cause: error };
  }
  if (unread)
    throw new CanopyOperationError(
      {
        kind: 'unavailable',
        message:
          "The source chat's approval mode could not be read, so the new chat was set to Ask.",
        retry: { kind: 'never' },
      },
      unread.cause,
    );
  return mode ?? 'ask';
}

export async function forkWorktreeTabsOnDaemon(
  params: CoreChatTabsForkWorktreeParams,
  options: ChatWorktreeForkRouteOptions = {},
  signal?: AbortSignal,
  context?: CanopyHandlerContext,
): Promise<CoreChatTabsForkWorktreeResult | null> {
  if (resolveChatWorktreeForkRoute(options)() !== 'daemon') return null;
  if (context) assertDaemonChatWriter(context.caller, OPERATION);
  const openSession = options.session ?? defaultSession;
  const branch =
    params.admitOnly === true || params.tightenOnly === true
      ? undefined
      : params.selectedTab;
  const requested =
    params.tabOverrides?.find(
      ({ sourceTabId }) => sourceTabId === branch?.sourceTabId,
    )?.approvalMode ?? 'ask';
  let committed: CoreChatTabsForkWorktreeResult;
  try {
    if (params.admitOnly === true) {
      return await runAgentHostRead({
        operation: OPERATION,
        daemon: async (attempt) => {
          const client = await openSession();
          attempt.markReached();
          return client.instruction('core.chat.tabs.forkWorktree', params, {
            signal,
          });
        },
      });
    }
    const client = await openChatCopySession(openSession);
    committed = await runAgentHostWrite({
      operation: OPERATION,
      daemon: async (attempt) => {
        attempt.markReached();
        attempt.markDispatched();
        try {
          return await client.instruction(
            'core.chat.tabs.forkWorktree',
            params,
            { signal },
          );
        } catch (error) {
          if (signal?.aborted || client.signal?.aborted) {
            throw new CanopyOutcomeUnknownError();
          }
          throw error;
        }
      },
    });
  } catch (error) {
    if (!(error instanceof CanopyOutcomeUnknownError))
      throw typedChatDaemonError(error);
    if (branch && requested !== 'ask') {
      try {
        await settleBranchMode(params, branch, requested, undefined, options);
      } catch (unsettled) {
        if (
          unsettled instanceof CanopyOperationError &&
          unsettled.payload.code === SOURCE_APPROVAL_CHANGED
        )
          throw unsettled;
      }
    }
    throw error;
  }
  const mode = committed.selectedTabApprovalMode;
  if (!branch || mode === undefined) return committed;
  const settled = await settleBranchMode(
    params,
    branch,
    requested,
    mode,
    options,
  );
  return { ...committed, selectedTabApprovalMode: settled ?? 'ask' };
}
