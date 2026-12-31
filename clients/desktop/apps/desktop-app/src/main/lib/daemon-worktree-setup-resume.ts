import type { WorktreeData } from '@canopy/desktop-shared/types';
import {
  OPERATION_LIMITS,
  type CoreOperationListParams,
  type CoreOperationListResult,
  type OperationRecord,
} from '@canopy/protocol/canopy-core';
import { WORKTREE_CREATE_SETUP_OPERATION_KIND } from '@canopy/core-runtime/node/worktree/daemon-deferred-setups';
import { detachedWorkCallback } from '@canopy/desktop-shared/node/lib/detached-work';
import { askOperationList } from './daemon-operation-list-route';
import { DESKTOP_WORKTREE_CREATE_CLIENT_ID } from './daemon-worktree-create-route';
import {
  ASK_AGAIN_MAX_MS,
  ASK_AGAIN_MIN_MS,
  deferredWorktreeSetupSettlement,
  followDeferredWorktreeSetup,
  pause,
  type DeferredWorktreeSetupTarget,
} from './deferred-worktree-setup';
import { logMainProcessWarn } from './main-process-logging';
import { readWorkspaceWorktreesUnlocked } from './workspace-persistence';
import {
  beginWorktreeGitSetup,
  isWorktreeGitSetupPending,
} from './worktree-git-setup';
import {
  closeUnconfirmedSetupScriptClaim,
  isUnconfirmedSetupScriptClaim,
  WORKTREE_SETUP_SCRIPT_CLAIM_KIND,
  worktreeSetupScriptClaimKey,
} from './worktree-setup-script-claim';

const SETUP_SCRIPT_OWED_FOR_MS = 7 * 24 * 60 * 60 * 1_000;

export interface ResumeDaemonWorktreeSetupOptions {
  readonly target: DeferredWorktreeSetupTarget;
  readonly signal?: AbortSignal;
  readonly recheckMs?: number;
  readonly onReady: (row: WorktreeData, desktopCreated: boolean) => void;
  readonly onChanged: () => void;
  readonly expose: () => Promise<void>;
}

async function listOperations(
  params: CoreOperationListParams,
): Promise<CoreOperationListResult | null> {
  const answer = await askOperationList(params);
  if (answer.state === 'unreachable')
    throw new Error('The background service could not be reached.');
  return answer.state === 'listed' ? answer.page : null;
}

function createdByDesktop(operation: OperationRecord): boolean {
  const { context } = operation.origin;
  return (
    typeof context === 'object' &&
    context !== null &&
    !Array.isArray(context) &&
    context.clientInstanceId === DESKTOP_WORKTREE_CREATE_CLIENT_ID
  );
}

async function findRunningSetup(
  target: DeferredWorktreeSetupTarget,
): Promise<OperationRecord | null> {
  const page = await listOperations({
    kinds: [WORKTREE_CREATE_SETUP_OPERATION_KIND],
    statuses: ['queued', 'running', 'paused'],
    scope: { workspaceId: target.workspaceId, worktreeId: target.worktreeId },
  });
  return page?.items[0] ?? null;
}

function follow(
  options: ResumeDaemonWorktreeSetupOptions,
  running: OperationRecord,
): Promise<void> {
  const { target } = options;
  const settle = beginWorktreeGitSetup(target.workspaceId, target.worktreeId);
  return followDeferredWorktreeSetup({
    target,
    read: () => readWorkspaceWorktreesUnlocked(target.workspaceId),
    signal: options.signal ?? new AbortController().signal,
    ...(options.recheckMs !== undefined && { recheckMs: options.recheckMs }),
    onSettled: (settlement) => {
      if (settlement.state === 'stopped') return;
      if (settlement.state === 'ready')
        options.onReady(settlement.row, createdByDesktop(running));
      settle(settlement.state);
      options.onChanged();
    },
  });
}

async function askUntilKnown(
  options: ResumeDaemonWorktreeSetupOptions,
): Promise<void> {
  let waitMs = options.recheckMs ?? ASK_AGAIN_MIN_MS;
  while (options.signal?.aborted !== true) {
    await pause(waitMs);
    waitMs = Math.min(waitMs * 2, ASK_AGAIN_MAX_MS);
    let running: OperationRecord | null;
    try {
      running = await findRunningSetup(options.target);
    } catch {
      continue;
    }
    if (running) return follow(options, running);
    try {
      await options.expose();
    } catch {
      continue;
    }
    options.onChanged();
    return;
  }
}

export async function resumeDaemonWorktreeSetup(
  options: ResumeDaemonWorktreeSetupOptions,
): Promise<void> {
  let running: OperationRecord | null;
  try {
    running = await findRunningSetup(options.target);
  } catch (error) {
    logMainProcessWarn('Could not ask whether a worktree is still setting up', {
      workspaceId: options.target.workspaceId,
      worktreeId: options.target.worktreeId,
      error: error instanceof Error ? error.message : String(error),
    });
    detachedWorkCallback(() => askUntilKnown(options))();
    return;
  }
  const found = running;
  if (found) detachedWorkCallback(() => follow(options, found))();
  else await options.expose();
}

function setupTarget(
  operation: OperationRecord,
): DeferredWorktreeSetupTarget | null {
  const { workspaceId, worktreeId } = operation.scope;
  const { context } = operation.origin;
  if (
    workspaceId === undefined ||
    worktreeId === undefined ||
    typeof context !== 'object' ||
    context === null ||
    Array.isArray(context) ||
    typeof context.worktreeCreatedAt !== 'string'
  )
    return null;
  return { workspaceId, worktreeId, createdAt: context.worktreeCreatedAt };
}

interface UnfinishedSetupScripts {
  readonly owed: DeferredWorktreeSetupTarget[];
  readonly unconfirmed: Array<{
    readonly operationId: string;
    readonly target: DeferredWorktreeSetupTarget;
  }>;
}

async function listUnfinishedSetupScripts(): Promise<UnfinishedSetupScripts> {
  const oldest = Date.now() - SETUP_SCRIPT_OWED_FOR_MS;
  const claimed = new Set<string>();
  const setups: DeferredWorktreeSetupTarget[] = [];
  const unconfirmed: UnfinishedSetupScripts['unconfirmed'] = [];
  const found = (): UnfinishedSetupScripts => ({
    owed: setups.filter(
      (target) => !claimed.has(worktreeSetupScriptClaimKey(target)),
    ),
    unconfirmed,
  });
  let cursor: string | undefined;
  for (;;) {
    const page = await listOperations({
      kinds: [
        WORKTREE_CREATE_SETUP_OPERATION_KIND,
        WORKTREE_SETUP_SCRIPT_CLAIM_KIND,
      ],
      pageSize: OPERATION_LIMITS.listPageMax,
      ...(cursor !== undefined && { cursor }),
    });
    for (const operation of page?.items ?? []) {
      if (Date.parse(operation.createdAt) < oldest) return found();
      const target = setupTarget(operation);
      if (!target) continue;
      if (operation.kind === WORKTREE_SETUP_SCRIPT_CLAIM_KIND) {
        claimed.add(worktreeSetupScriptClaimKey(target));
        if (isUnconfirmedSetupScriptClaim(operation))
          unconfirmed.push({ operationId: operation.operationId, target });
      } else if (
        createdByDesktop(operation) &&
        operation.status !== 'failed' &&
        operation.status !== 'cancelled'
      )
        setups.push(target);
    }
    if (!page?.nextCursor) return found();
    cursor = page.nextCursor;
  }
}

export interface ResumeWorktreeSetupScriptsOptions {
  readonly start: (target: DeferredWorktreeSetupTarget) => void;
  readonly tell: (target: DeferredWorktreeSetupTarget) => Promise<boolean>;
  readonly signal?: AbortSignal;
  readonly recheckMs?: number;
}

async function resumeListedSetupScripts(
  { start, tell }: ResumeWorktreeSetupScriptsOptions,
  { owed, unconfirmed }: UnfinishedSetupScripts,
): Promise<void> {
  const settlementOf = (
    target: DeferredWorktreeSetupTarget,
  ): Promise<ReturnType<typeof deferredWorktreeSetupSettlement>> =>
    readWorkspaceWorktreesUnlocked(target.workspaceId).then(
      (read) => deferredWorktreeSetupSettlement(target, read),
      () => null,
    );
  for (const target of owed) {
    if (isWorktreeGitSetupPending(target.workspaceId, target.worktreeId))
      continue;
    if ((await settlementOf(target))?.state === 'ready') start(target);
  }
  for (const { operationId, target } of unconfirmed) {
    const settlement = await settlementOf(target);
    if (settlement === null) continue;
    if (settlement.state !== 'ready' || (await tell(target).catch(() => false)))
      await closeUnconfirmedSetupScriptClaim(operationId);
  }
}

export async function resumeWorktreeSetupScripts(
  options: ResumeWorktreeSetupScriptsOptions,
): Promise<void> {
  let unfinished: UnfinishedSetupScripts;
  try {
    unfinished = await listUnfinishedSetupScripts();
  } catch (error) {
    logMainProcessWarn('Could not look for unfinished setup scripts', {
      error: error instanceof Error ? error.message : String(error),
    });
    detachedWorkCallback(async () => {
      let waitMs = options.recheckMs ?? ASK_AGAIN_MIN_MS;
      while (options.signal?.aborted !== true) {
        await pause(waitMs);
        waitMs = Math.min(waitMs * 2, ASK_AGAIN_MAX_MS);
        const found = await listUnfinishedSetupScripts().catch(() => null);
        if (found) return resumeListedSetupScripts(options, found);
      }
    })();
    return;
  }
  await resumeListedSetupScripts(options, unfinished);
}
