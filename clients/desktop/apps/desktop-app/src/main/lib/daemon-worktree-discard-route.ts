import { randomUUID } from 'node:crypto';
import { CanopyClientError } from '@canopy/core-client';
import { hostPlatformOperatingSystem } from '@canopy/core-platform';
import {
  CanopyOperationError,
  type PlatformOperatingSystem,
} from '@canopy/core-runtime';
import {
  assertNoLiveDelegationsInWorkspace,
  assertNoLiveDelegationsInWorktree,
  assertWorkspaceCanBeRemoved,
  assertWorktreeCanBeRemoved,
} from '@canopy/core-runtime/node/agent/session';
import {
  STANDALONE_CHAT_PROJECT_ID,
  type ProjectDeletionDiscardDescription,
  type WorktreeDiscardDescription,
  type WorktreeDiscardResult,
} from '@canopy/desktop-shared/types';
import {
  CORE_WORKTREE_DISCARD_GRANTS,
  type CanopyCallerDescriptor,
  type CoreWorktreeDiscardDescribeParams,
  type WorkspaceRemovalTarget,
  type WorkspaceRemovalReply,
} from '@canopy/protocol/canopy-core';
import {
  getElectronDaemonConnections,
  getElectronDaemonFilesContext,
} from '../canopy-runtime/electron-daemon-access';
import {
  daemonUnreachableReason,
  markUnreachable,
} from '../canopy-runtime/electron-daemon-connection';
import { getElectronDaemonHealth } from '../canopy-runtime/electron-daemon-health';
import { acquireWorkspaceDeletionLease } from '../services/split-lock-service';
import {
  discardInspectionOperationIds,
  inFlightDestructiveOperationIds,
} from './w5-destructive-recovery';

/*
 * CAN-9912 L6: Electron main's daemon route for:
 * - `workspace:delete-discard-describe` -> `core.workspace.delete.discard.describe` (Path B wired)
 * - `worktree:discard-describe` -> `core.worktree.discard.describe` (wired)
 * - `worktree:discard` -> `core.worktree.discard`
 *
 * The descriptions and removal commands run on `core-daemon` as the launching desktop's proven
 * peer across macOS, Linux, and Windows (`win32: true`) with zero in-process
 * fallback. The originating lease supplies only the W5 effects
 * for its own request and keeps the original host refusal on failure.
 */

export const DAEMON_WORKTREE_DISCARD_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = {
  darwin: true,
  linux: true,
  win32: true,
};

export const DAEMON_WORKTREE_DISCARD_CLIENT_ID =
  'electron-main:worktree-discard';
export const DAEMON_WORKTREE_DISCARD_CALL_TIMEOUT_MS = 20_000;

const owner = new AbortController();

function hostPlatform(): PlatformOperatingSystem | null {
  try {
    return hostPlatformOperatingSystem();
  } catch {
    return null;
  }
}

export function selectDaemonWorktreeDiscard(): boolean {
  const platform = hostPlatform();
  return (
    platform !== null && DAEMON_WORKTREE_DISCARD_PLATFORMS[platform] === true
  );
}

function unavailableError(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'unavailable',
    message:
      "The app's background service is unavailable. Try again in a moment.",
    retry: { kind: 'same_request' },
  });
}

function refusedProjectDeletionDescription(
  workspaceId: string,
): ProjectDeletionDiscardDescription {
  return { version: 1, workspaceId, status: 'refused', items: [] };
}

/**
 * Checks Electron main's live-process admission gates (active delegations,
 * live agent sessions, split/deletion lease) that remain host-local until
 * L2/L3/L6 finish migrating. Returns false if any gate refuses.
 */
function checkMainProcessWorkspaceDeletionLiveAdmission(
  workspaceId: string,
): boolean {
  try {
    assertNoLiveDelegationsInWorkspace(workspaceId);
    assertNoLiveDelegationsInWorktree(STANDALONE_CHAT_PROJECT_ID, workspaceId);
    assertWorkspaceCanBeRemoved(workspaceId);
    assertWorktreeCanBeRemoved(STANDALONE_CHAT_PROJECT_ID, workspaceId);
    acquireWorkspaceDeletionLease(workspaceId)();
    return true;
  } catch {
    return false;
  }
}

function handleRpcError(error: unknown): never {
  if (error instanceof CanopyClientError) {
    if (error.payload.kind === 'unavailable') {
      throw markUnreachable(error, 'connection_lost');
    }
    throw error;
  }
  const reason = daemonUnreachableReason(error);
  if (reason) throw markUnreachable(error, reason);
  throw error;
}

type WorktreeDiscardConnection = Awaited<
  ReturnType<ReturnType<typeof getElectronDaemonConnections>['get']>
>;

async function acquireWorktreeDiscardClient(
  grants: readonly CanopyCallerDescriptor['grants'][number][],
): Promise<WorktreeDiscardConnection> {
  if (!selectDaemonWorktreeDiscard()) {
    throw unavailableError();
  }
  const health = getElectronDaemonHealth();
  if (health.isLatched()) {
    throw unavailableError();
  }
  let authorityId: string;
  try {
    ({ authorityId } = await getElectronDaemonFilesContext());
  } catch (error) {
    throw markUnreachable(error, 'host_unavailable');
  }
  const caller: CanopyCallerDescriptor = {
    principalId: 'local-desktop-user',
    clientInstanceId: DAEMON_WORKTREE_DISCARD_CLIENT_ID,
    authorityId,
    interfaceKind: 'desktop',
    grants: [...grants],
  };
  try {
    return await getElectronDaemonConnections().get(caller, owner.signal);
  } catch (error) {
    handleRpcError(error);
  }
}

export async function describeProjectDeletionDiscardThroughDaemon(
  workspaceId: string,
  options: { readonly retainedArchives?: boolean } = {},
): Promise<ProjectDeletionDiscardDescription> {
  if (!checkMainProcessWorkspaceDeletionLiveAdmission(workspaceId)) {
    return refusedProjectDeletionDescription(workspaceId);
  }
  const inFlightOperationIds = Array.from(inFlightDestructiveOperationIds());
  const connection = await acquireWorktreeDiscardClient([
    CORE_WORKTREE_DISCARD_GRANTS.describe,
  ]);
  const signal = AbortSignal.timeout(DAEMON_WORKTREE_DISCARD_CALL_TIMEOUT_MS);
  try {
    return await connection.client.instruction(
      'core.workspace.delete.discard.describe',
      {
        workspaceId,
        ...(options.retainedArchives === true
          ? { retainedArchives: true }
          : {}),
        ...(inFlightOperationIds.length > 0 ? { inFlightOperationIds } : {}),
      },
      { signal },
    );
  } catch (error) {
    handleRpcError(error);
  }
}

export async function describeWorktreeDiscardThroughDaemon(
  workspaceId: string,
  worktreeId: string,
  options: {
    readonly retainedArchives?: boolean;
    readonly ignoreInterruptedDeletion?: boolean;
    readonly review?: CoreWorktreeDiscardDescribeParams['review'];
  } = {},
): Promise<WorktreeDiscardDescription> {
  const inFlightOperationIds = Array.from(
    discardInspectionOperationIds(workspaceId),
  );
  const connection = await acquireWorktreeDiscardClient([
    CORE_WORKTREE_DISCARD_GRANTS.describe,
  ]);
  const signal = AbortSignal.timeout(DAEMON_WORKTREE_DISCARD_CALL_TIMEOUT_MS);
  try {
    return await connection.client.instruction(
      'core.worktree.discard.describe',
      {
        workspaceId,
        worktreeId,
        ...(options.retainedArchives === true
          ? { retainedArchives: true }
          : {}),
        ...(options.review ? { review: options.review } : {}),
        ...(options.ignoreInterruptedDeletion === true
          ? { ignoreInterruptedDeletion: true }
          : {}),
        ...(inFlightOperationIds.length > 0 ? { inFlightOperationIds } : {}),
      },
      { signal },
    );
  } catch (error) {
    handleRpcError(error);
  }
}

type RemovalStep = WorkspaceRemovalReply['step'];

// Keep the originating async context (W5 attempt, deletion lease and journal)
// until any dispatched host work settles, even if the command socket drops.
// No automatic retries. A host error must keep its identity for W5 refusal
// classification, and a known commit must not become a second attempt.
async function runRemoval<T>(
  target: WorkspaceRemovalTarget,
  command: (
    client: WorktreeDiscardConnection['client'],
    signal: AbortSignal,
  ) => Promise<T>,
  runStep: (step: RemovalStep) => Promise<WorkspaceRemovalReply>,
): Promise<T> {
  const { client } = await acquireWorktreeDiscardClient(
    target.kind === 'delete'
      ? [CORE_WORKTREE_DISCARD_GRANTS.execute, 'core.workspace.write']
      : [CORE_WORKTREE_DISCARD_GRANTS.execute],
  );
  const controller = new AbortController();
  const signal = AbortSignal.any([
    controller.signal,
    AbortSignal.timeout(30 * 60_000),
  ]);
  const opened = await client
    .instruction(
      'core.workspace.removal.hostStep',
      { request: { kind: 'open', target } },
      { signal: AbortSignal.timeout(DAEMON_WORKTREE_DISCARD_CALL_TIMEOUT_MS) },
    )
    .catch(handleRpcError);
  if (opened.kind !== 'opened') throw unavailableError();
  const { sessionId } = opened;
  let failure: { error: unknown } | undefined;
  async function serve(): Promise<void> {
    let reply: WorkspaceRemovalReply | undefined;
    while (!signal.aborted) {
      const action = await client.instruction(
        'core.workspace.removal.hostStep',
        { request: { kind: 'next', sessionId, ...(reply && { reply }) } },
        { signal },
      );
      if (signal.aborted || action.kind === 'done') return;
      if (action.kind === 'opened') throw unavailableError();
      try {
        reply = await runStep(action.kind);
      } catch (error) {
        failure = { error };
        throw error;
      }
    }
  }
  const host = serve().catch((error: unknown) => {
    if (!signal.aborted) {
      failure ??= { error };
      controller.abort();
    }
  });
  const result = await Promise.resolve()
    .then(() => command(client, signal))
    .then(
      (value) => ({ ok: true as const, value }),
      (error: unknown) => ({ ok: false as const, error }),
    );
  controller.abort();
  await host;
  if (!result.ok || failure) {
    await client
      .instruction(
        'core.workspace.removal.hostStep',
        { request: { kind: 'close', sessionId } },
        { signal: AbortSignal.timeout(2000) },
      )
      .catch(() => undefined);
  }
  if (failure) throw failure.error;
  if (!result.ok) handleRpcError(result.error);
  return result.value;
}

export async function discardWorktreeThroughDaemon(
  request: {
    readonly workspaceId: string;
    readonly worktreeId: string;
    readonly confirmation: string;
    readonly retainedArchives?: boolean;
  },
  execute: () => Promise<WorktreeDiscardResult>,
): Promise<WorktreeDiscardResult> {
  const { workspaceId, worktreeId, confirmation } = request;
  const retainedArchives = request.retainedArchives === true;
  let completed: WorktreeDiscardResult | undefined;
  let started = false;
  try {
    return await runRemoval(
      {
        kind: 'discard',
        workspaceId,
        worktreeId,
        confirmation,
        retainedArchives,
      },
      (client, signal) => {
        const inFlightOperationIds = Array.from(
          discardInspectionOperationIds(workspaceId),
        );
        return client.instruction(
          'core.worktree.discard',
          {
            workspaceId,
            worktreeId,
            confirmation,
            ...(retainedArchives && { retainedArchives }),
            ...(inFlightOperationIds.length > 0 && { inFlightOperationIds }),
          },
          { signal },
        );
      },
      async (step) => {
        if (step !== 'discard' || started) throw unavailableError();
        started = true;
        completed = await execute();
        return { step, result: completed };
      },
    );
  } catch (error) {
    if (completed) return completed;
    throw error;
  }
}

export async function deleteWorkspaceThroughDaemon<T>(
  request: {
    workspaceId: string;
    expectedRevision?: number;
    idempotencyKey?: string;
  },
  facts: {
    projectKind: 'single-repo' | 'multi-repo' | 'other';
    userDeletion: boolean;
  },
  effects: {
    fence(): Promise<void>;
    archive(): Promise<void>;
    remove(): Promise<T>;
  },
): Promise<T> {
  const {
    workspaceId,
    expectedRevision = 0,
    idempotencyKey = randomUUID(),
  } = request;
  let completed: { value: T } | undefined;
  let fenced = false;
  let archived = false;
  const needsArchive = facts.userDeletion && facts.projectKind !== 'other';
  try {
    await runRemoval(
      {
        kind: 'delete',
        workspaceId,
        key: idempotencyKey,
        expectedRevision,
        ...facts,
      },
      (client, signal) =>
        client.instruction(
          'core.workspace.delete',
          {
            workspaceId,
            expectedRevision,
            _meta: { idempotencyKey },
          },
          { signal },
        ),
      async (step) => {
        if (step === 'discard') throw unavailableError();
        if (step === 'fence' && !fenced) {
          await effects.fence();
          fenced = true;
        } else if (step === 'archive' && fenced && needsArchive && !archived) {
          await effects.archive();
          archived = true;
        } else if (
          step === 'remove' &&
          fenced &&
          archived === needsArchive &&
          !completed
        ) {
          completed = { value: await effects.remove() };
        } else throw unavailableError();
        return { step };
      },
    );
  } catch (error) {
    if (!completed) throw error;
  }
  if (!completed) throw unavailableError();
  return completed.value;
}
