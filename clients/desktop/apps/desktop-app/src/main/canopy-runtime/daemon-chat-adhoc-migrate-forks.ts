import { randomUUID } from 'node:crypto';
import { CanopyOperationError } from '@canopy/core-runtime';
import { PrimaryChatProtectedError } from '@canopy/core-runtime/node/chat/host/messaging/primary-chat-protected-error';
import { chatScopeOutsideRepositories } from '@canopy/desktop-shared/node/agent-host-route/chat-lifecycle';
import type { ChatTabsFile } from '@canopy/desktop-shared/types';
import {
  codexSpeedFastMode,
  readCodexSpeedRecord,
  withCodexSpeed,
} from '@canopy/execution-engine/lib/codex-speed';
import type {
  CoreChatTabsAdhocMigrateParams,
  CoreChatTabsAdhocMigrateResult,
} from '@canopy/protocol/canopy-core';
import {
  OPERATION,
  migrationScopePairKey,
  type ChatAdhocMigrateRouteOptions,
} from './adhoc-migrate-route-support';

export const MAX_PENDING_CODEX_MIGRATION_FORKS = 256;

type TabOverride = NonNullable<
  CoreChatTabsAdhocMigrateParams['tabOverrides']
>[number];

interface PendingCodexForkEntry {
  readonly scopePairKey: string;
  readonly moveId: string | undefined;
  readonly promise: Promise<TabOverride>;
  forkSettled: boolean;
  commitPending: boolean;
}

export const pendingCodexMigrationForks = new Map<
  string,
  PendingCodexForkEntry
>();

export function clearPendingCodexMigrationForksForTests(): void {
  pendingCodexMigrationForks.clear();
}

export function getPendingCodexMigrationForkCountForTests(): number {
  return pendingCodexMigrationForks.size;
}

export function dropCodexForksOfMove(moveId: string): void {
  for (const [key, entry] of pendingCodexMigrationForks.entries())
    if (entry.moveId === moveId) pendingCodexMigrationForks.delete(key);
}

function clearSettledPendingForksForScopePair(
  scopePairKey: string,
  keptKeys?: ReadonlySet<string>,
): void {
  for (const [key, entry] of pendingCodexMigrationForks.entries()) {
    if (
      entry.scopePairKey === scopePairKey &&
      !keptKeys?.has(key) &&
      entry.forkSettled
    ) {
      entry.commitPending = false;
      pendingCodexMigrationForks.delete(key);
    }
  }
}

export async function prepareCodexTabOverrides(
  params: CoreChatTabsAdhocMigrateParams,
  options: ChatAdhocMigrateRouteOptions,
  signal?: AbortSignal,
  admissionExpiresAtMs?: number,
  daemonPreflight?: Pick<
    CoreChatTabsAdhocMigrateResult,
    'hasSourceTabs' | 'codexCandidates' | 'sourceRevision'
  >,
): Promise<{
  readonly tabOverrides: TabOverride[] | undefined;
  readonly retryKeys: readonly string[];
}> {
  if (params.tabOverrides !== undefined || params.admissionId !== undefined) {
    return { tabOverrides: undefined, retryKeys: [] };
  }
  if (
    (params.source.workspaceId === params.destination.workspaceId &&
      params.source.worktreeId === params.destination.worktreeId) ||
    chatScopeOutsideRepositories(
      params.source.workspaceId,
      params.source.worktreeId,
    ) ||
    chatScopeOutsideRepositories(
      params.destination.workspaceId,
      params.destination.worktreeId,
    )
  ) {
    return { tabOverrides: undefined, retryKeys: [] };
  }

  const scopePairKey = migrationScopePairKey(params);
  const isPrimary =
    options.isPrimaryChat ??
    (await import('../bots/primary-chat')).isRegistryPrimaryChat;
  const repoRewriteMap = new Map(
    params.selectedRepoIdRewrites.map(({ sourceRepoId, destinationRepoId }) => [
      sourceRepoId,
      destinationRepoId,
    ]),
  );
  const nextId = options.nextId ?? ((): string => `chat-${randomUUID()}`);

  const candidates: Array<{
    readonly sourceTab: Pick<
      ChatTabsFile['tabs'][number],
      'id' | 'modelConfig' | 'codexFastModeEnabled'
    >;
    readonly sourceThreadId: string;
    readonly remappedSelectedRepoId: string | undefined;
    readonly retryKey: string;
  }> = [];

  if (daemonPreflight?.hasSourceTabs === false) {
    clearSettledPendingForksForScopePair(scopePairKey);
    return { tabOverrides: undefined, retryKeys: [] };
  }
  const codexCandidates = daemonPreflight?.codexCandidates ?? [];
  if (
    codexCandidates.some((candidate) =>
      isPrimary(
        params.source.workspaceId,
        params.source.worktreeId,
        candidate.sourceTabId,
      ),
    )
  ) {
    clearSettledPendingForksForScopePair(scopePairKey);
    throw new PrimaryChatProtectedError('move');
  }
  for (const candidate of codexCandidates) {
    const remappedSelectedRepoId =
      candidate.selectedRepoId !== undefined
        ? (repoRewriteMap.get(candidate.selectedRepoId) ??
          candidate.selectedRepoId)
        : params.sourceRootRepoIdRewrite;
    const retryKey = JSON.stringify([
      params.source.workspaceId,
      params.source.worktreeId,
      params.destination.workspaceId,
      params.destination.worktreeId,
      candidate.sourceTabId,
      candidate.codexThreadId,
      remappedSelectedRepoId ?? null,
      params.moveId ?? null,
      daemonPreflight?.sourceRevision ?? null,
    ]);
    candidates.push({
      sourceTab: {
        id: candidate.sourceTabId,
        ...(candidate.modelConfig !== undefined
          ? { modelConfig: candidate.modelConfig }
          : {}),
        ...(candidate.codexFastModeEnabled !== undefined
          ? { codexFastModeEnabled: candidate.codexFastModeEnabled }
          : {}),
      },
      sourceThreadId: candidate.codexThreadId,
      remappedSelectedRepoId,
      retryKey,
    });
  }
  clearSettledPendingForksForScopePair(
    scopePairKey,
    new Set(candidates.map(({ retryKey }) => retryKey)),
  );
  if (candidates.length === 0) {
    return { tabOverrides: undefined, retryKeys: [] };
  }

  const uniqueCandidates: typeof candidates = [];
  const seenKeys = new Set<string>();
  for (const candidate of candidates) {
    if (seenKeys.has(candidate.retryKey)) continue;
    seenKeys.add(candidate.retryKey);
    uniqueCandidates.push(candidate);
  }

  const forkCodexThread =
    options.forkCodexThread ??
    (await import('./daemon-codex-thread-fork-route'))
      .forkCodexThreadForNewChat;

  if (signal?.aborted) {
    throw new CanopyOperationError({
      kind: 'cancelled',
      message: 'The migration was cancelled.',
      retry: { kind: 'never' },
    });
  }
  if (
    admissionExpiresAtMs !== undefined &&
    Date.now() >= admissionExpiresAtMs
  ) {
    throw new CanopyOperationError({
      kind: 'deadline_exceeded',
      message: 'The migration admission expired before forking Codex threads.',
      retry: { kind: 'same_request' },
    });
  }

  if (uniqueCandidates.length > MAX_PENDING_CODEX_MIGRATION_FORKS) {
    throw new CanopyOperationError({
      kind: 'resource_exhausted',
      message: 'Too many Codex tabs to migrate in one request.',
      details: {
        reason: 'codex_fork_batch_limit_exceeded',
        limit: MAX_PENDING_CODEX_MIGRATION_FORKS,
      },
      retry: { kind: 'never' },
    });
  }

  const newCandidates = uniqueCandidates.filter(
    (candidate) => !pendingCodexMigrationForks.has(candidate.retryKey),
  );
  if (
    pendingCodexMigrationForks.size + newCandidates.length >
    MAX_PENDING_CODEX_MIGRATION_FORKS
  ) {
    throw new CanopyOperationError({
      kind: 'resource_exhausted',
      message: 'Too many Codex migration forks are in progress.',
      retry: { kind: 'after_refresh', resource: OPERATION },
    });
  }

  const promiseByKey = new Map<string, Promise<TabOverride>>();
  const reserved: Array<{
    readonly candidate: (typeof uniqueCandidates)[number];
    readonly entry: PendingCodexForkEntry;
    readonly resolvePromise: (value: TabOverride) => void;
  }> = [];

  for (const candidate of uniqueCandidates) {
    const existing = pendingCodexMigrationForks.get(candidate.retryKey);
    if (existing) {
      promiseByKey.set(candidate.retryKey, existing.promise);
      continue;
    }
    let resolvePromise!: (value: TabOverride) => void;
    const promise = new Promise<TabOverride>((resolve) => {
      resolvePromise = resolve;
    });
    const entry: PendingCodexForkEntry = {
      scopePairKey,
      moveId: params.moveId,
      promise,
      forkSettled: false,
      commitPending: true,
    };
    pendingCodexMigrationForks.set(candidate.retryKey, entry);
    promiseByKey.set(candidate.retryKey, promise);
    reserved.push({ candidate, entry, resolvePromise });
  }

  let launches: Array<
    (typeof reserved)[number] & { readonly destinationTabId: string }
  >;
  try {
    launches = reserved.map((item) => ({
      ...item,
      destinationTabId: nextId(),
    }));
  } catch (error) {
    for (const item of reserved) {
      item.entry.forkSettled = true;
      item.entry.commitPending = false;
      if (
        pendingCodexMigrationForks.get(item.candidate.retryKey) === item.entry
      ) {
        pendingCodexMigrationForks.delete(item.candidate.retryKey);
      }
    }
    throw error;
  }
  for (const {
    candidate,
    entry,
    resolvePromise,
    destinationTabId,
  } of launches) {
    const { sourceTab, sourceThreadId, remappedSelectedRepoId, retryKey } =
      candidate;
    const failFallback = (): void => {
      entry.forkSettled = true;
      entry.commitPending = false;
      if (pendingCodexMigrationForks.get(retryKey) === entry) {
        pendingCodexMigrationForks.delete(retryKey);
      }
      resolvePromise({
        sourceTabId: sourceTab.id,
        destinationTabId,
      });
    };
    try {
      const speed = readCodexSpeedRecord(
        sourceTab.modelConfig,
        sourceTab.codexFastModeEnabled,
      );
      const modelConfig =
        speed === undefined
          ? sourceTab.modelConfig && structuredClone(sourceTab.modelConfig)
          : withCodexSpeed(structuredClone(sourceTab.modelConfig), speed);
      const codexFastModeEnabled =
        speed !== undefined ? codexSpeedFastMode(speed) : undefined;
      void Promise.resolve()
        .then(() =>
          forkCodexThread({
            projectId: params.destination.workspaceId,
            worktreeId: params.destination.worktreeId,
            chatId: destinationTabId,
            ...(remappedSelectedRepoId !== undefined
              ? { selectedRepoId: remappedSelectedRepoId }
              : {}),
            sourceThreadId,
            ...(modelConfig ? { modelConfig } : {}),
            ...(codexFastModeEnabled !== undefined
              ? { codexFastModeEnabled }
              : {}),
          }),
        )
        .then(
          (codexThreadId) => {
            entry.forkSettled = true;
            resolvePromise({
              sourceTabId: sourceTab.id,
              destinationTabId,
              codexThreadId,
            });
          },
          () => {
            failFallback();
          },
        );
    } catch {
      failFallback();
    }
  }

  const overridePromises: Promise<TabOverride>[] = [];
  for (const candidate of candidates) {
    const promise = promiseByKey.get(candidate.retryKey);
    if (promise) overridePromises.push(promise);
  }
  const overrides = await Promise.all(overridePromises);

  return {
    tabOverrides: overrides.length > 0 ? overrides : undefined,
    retryKeys: uniqueCandidates.map((candidate) => candidate.retryKey),
  };
}
