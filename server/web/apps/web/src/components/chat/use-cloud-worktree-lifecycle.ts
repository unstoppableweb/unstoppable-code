'use client';

import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type MutableRefObject,
} from 'react';
import type { CloudWorktreeSummaryDto } from '@/lib/cloud/cloud-worktree-contracts';
import type {
  CloudWorktreeArchiveChoiceName,
  CloudWorktreeRecoverBody,
  CloudWorktreeRecoverSourceName,
  CloudWorktreeRecoveryChoiceName,
} from '@/lib/cloud/cloud-worktree-lifecycle-contracts';
import type { CloudWorkspaceSummary } from '@/lib/cloud/cloud-service';
import {
  CLOUD_WORKTREE_FOLLOW_LIMIT_MS,
  archivedCloudWorktreeAttempt,
  cloudWorktreeAttentionKind,
  cloudWorktreeFollowDelayMs,
  cloudWorktreeLifecycleBody,
  cloudWorktreePath,
  cloudWorktreeRemovalUrl,
  needsCloudWorktreeLifecycleFollow,
  readCloudWorktreeActionAnswer,
  type CloudWorktreeAttentionKind,
} from '@/lib/cloud-client/cloud-worktree-lifecycle';
import {
  cloudExternalIdOf,
  cloudWorkspaceLocalId,
  cloudWorktreeLocalId,
} from '@/lib/cloud-client/cloud-snapshot';
import type { RemoteControlSessionShellState } from '@/components/remote-control/remote-control-types';
import {
  CLOUD_WORKTREE_ACTION_FAILED_MESSAGE,
  CLOUD_WORKTREE_CHANGED_MESSAGE,
  CLOUD_WORKTREE_DELETE_AFTER_ARCHIVE_FAILED_MESSAGE,
  cloudWorktreeArchivePausedMessage,
} from './cloud-worktree-presentation';
import type { CloudWorktreeNoticeActions } from './cloud-worktree-notices';
import { cloudWorktreeSetupScripts } from '@/lib/cloud/cloud-worktree-setup-scripts';
import {
  archiveWorktreeOverWebCore,
  currentWorktreeRevision,
  requestArchivedWorktreeDelete,
  requestWorktreeLifecycle,
  requestWorktreeRead,
  requestWorktreeRecover,
  requestWorktreeRetry,
  runSetupOverWebCore,
  stopSetupOverWebCore,
} from './web-core-requests';
import type { WebCoreConnection } from '@/lib/web-core-client/web-core-connection';
import {
  CloudWorktreeActionError,
  CloudWorktreeArchivePausedError,
  CloudWorktreeArchiveUnsettledError,
  JSON_HEADERS,
  WAKE_HEADERS,
  failureMessage,
  continueArchive,
  readWorktree,
  requestJson,
  retryAfterOf,
  settledArchive,
  waitFor,
  type WorktreeRead,
} from './cloud-worktree-lifecycle-requests';
import {
  readWorktreeDeleteIntents,
  recordWorktreeDeleteIntent,
  releaseWorktreeDeleteIntent,
} from './cloud-worktree-delete-intents';
import {
  useCloudProjectArchiveBlock,
  type CloudProjectArchiveBlock,
  type CloudProjectArchiveBlockState,
} from './use-cloud-project-archive-block';

type RemovalMode = 'archive' | 'delete';

function sameRunningArchive(
  current: CloudWorktreeSummaryDto | undefined,
  expected: CloudWorktreeSummaryDto,
): boolean {
  return (
    current?.state === 'ARCHIVING' &&
    current.archive !== null &&
    current.archive.block === null &&
    current.archive.attempt === expected.archive?.attempt &&
    current.lifecycleRevision === expected.lifecycleRevision
  );
}

function archiveBlockKey(worktree: CloudWorktreeSummaryDto): string | null {
  const block = worktree.archive?.block;
  return block == null
    ? null
    : `${worktree.archive?.attempt ?? ''}:${block.code}:${block.repositoryId ?? ''}`;
}

export interface CloudWorktreeAttention {
  readonly worktreeLocalId: string;
  readonly workspaceLocalId: string;
  readonly kind: CloudWorktreeAttentionKind;
  readonly worktree: CloudWorktreeSummaryDto;
  readonly archiveMode: RemovalMode;
  readonly busy: boolean;
  readonly error: string | null;
}

export interface CloudWorktreeLifecycleActions extends CloudWorktreeNoticeActions {
  readonly cancelWorktreeSetup: (
    worktreeLocalId: string,
    repositoryId?: string,
  ) => Promise<void>;
  readonly archiveProjectWorktree: (worktreeLocalId: string) => Promise<void>;
  readonly retryProjectArchive: () => Promise<void>;
  readonly dismissProjectArchiveBlock: () => void;
}

export interface CloudWorktreeArchiveAnswer {
  readonly body: unknown;
  readonly retryAfterSeconds: number | null;
}

export interface CloudWorktreeArchiveRequest {
  readonly url: string;
  readonly method: 'DELETE' | 'POST';
  readonly body?: string;
  readonly headers?: Record<string, string>;
  readonly answered?: CloudWorktreeArchiveAnswer;
  readonly send?: () => Promise<CloudWorktreeArchiveAnswer>;
}

export interface CloudWorktreeCreationControl {
  readonly follow: (input: {
    readonly workspaceExternalId: string;
    readonly worktreeExternalId: string;
    readonly retryAfterSeconds: number | null;
    readonly chatExternalId?: string;
    readonly answer?: unknown;
    readonly retryKey?: string;
  }) => void;
  readonly abandon: (worktreeLocalId: string) => void;
  readonly holds: (worktreeExternalId: string) => boolean;
}

export interface CloudWorktreeLifecycleDeps {
  readonly enabled: boolean;
  readonly accountKey: string | undefined;
  readonly shellState: RemoteControlSessionShellState | null;
  readonly shellStateRef: MutableRefObject<RemoteControlSessionShellState | null>;
  readonly listedWorkspaces: readonly CloudWorkspaceSummary[] | null;
  readonly patchWorktreeRow: (worktree: CloudWorktreeSummaryDto) => boolean;
  readonly archiveOptimistically: (
    request: CloudWorktreeArchiveRequest,
    chatIds: readonly string[],
    target: {
      readonly kind: 'archived-worktree';
      readonly worktreeLocalId: string;
      readonly mode: RemovalMode;
    },
    settle: (
      answer: unknown,
      retryAfterSeconds: number | null,
    ) => Promise<void>,
  ) => Promise<void>;
  readonly awaitChatForks: (chatIds: readonly string[]) => Promise<void>;
  readonly purgeTerminalHistory: (
    items: readonly { kind: 'worktree'; externalId: string }[],
  ) => Promise<void>;
  readonly requestReload: () => number;
  readonly reportFailure: (message: string, owner?: string) => void;
  readonly clearFailure: (owner: string) => void;
  readonly archiveProject: (
    workspaceLocalId: string,
    mode: RemovalMode,
  ) => Promise<void>;
  readonly creation: MutableRefObject<CloudWorktreeCreationControl>;
  readonly webCore: MutableRefObject<WebCoreConnection | null>;
}

export interface CloudWorktreeLifecycleState {
  readonly attention: Readonly<Record<string, CloudWorktreeAttention>>;
  readonly projectArchiveBlock: CloudProjectArchiveBlock | null;
  readonly lifecycle: CloudWorktreeLifecycleActions;
  readonly archiveRepositoryWorktree: (
    worktreeLocalId: string,
    mode: RemovalMode,
  ) => Promise<void>;
  readonly observeWorktree: (worktree: CloudWorktreeSummaryDto) => void;
  readonly readWorktree: (
    worktreeLocalId: string,
  ) => CloudWorktreeSummaryDto | undefined;
  readonly noteProjectArchiveRefusal: CloudProjectArchiveBlockState['noteProjectArchiveRefusal'];
}

interface ActionStatus {
  readonly busy: boolean;
  readonly error: string | null;
}

const setupScriptOf = (
  worktree: CloudWorktreeSummaryDto,
  repositoryId: string | undefined,
) =>
  cloudWorktreeSetupScripts(worktree).find(
    (script) => script.repository?.externalId === repositoryId,
  );

export function useCloudWorktreeLifecycle(
  deps: CloudWorktreeLifecycleDeps,
): CloudWorktreeLifecycleState {
  const {
    enabled,
    accountKey,
    shellState,
    shellStateRef,
    listedWorkspaces,
    patchWorktreeRow,
    archiveOptimistically,
    awaitChatForks,
    purgeTerminalHistory,
    requestReload,
    reportFailure,
    clearFailure,
    archiveProject,
    creation,
    webCore,
  } = deps;
  const [dtos, setDtos] = useState<
    ReadonlyMap<string, CloudWorktreeSummaryDto>
  >(() => new Map());
  const dtosRef = useRef<ReadonlyMap<string, CloudWorktreeSummaryDto>>(
    new Map(),
  );
  const [deleteIntentsVersion, setDeleteIntentsVersion] = useState(0);
  const [statuses, setStatuses] = useState<
    Readonly<Record<string, ActionStatus>>
  >({});
  const followsRef = useRef(new Map<string, AbortController>());
  const archivingRef = useRef(new Set<string>());
  const lifetimeRef = useRef(new AbortController());
  const pausedReportsRef = useRef(
    new Map<string, { readonly key: string; readonly owner: string }>(),
  );
  const clearFailureRef = useRef(clearFailure);
  useEffect(() => {
    clearFailureRef.current = clearFailure;
  }, [clearFailure]);

  useEffect(() => {
    const lifetime = new AbortController();
    lifetimeRef.current = lifetime;
    const follows = followsRef.current;
    const archiving = archivingRef.current;
    const pausedReports = pausedReportsRef.current;
    return (): void => {
      lifetime.abort();
      for (const controller of follows.values()) controller.abort();
      follows.clear();
      archiving.clear();
      for (const report of pausedReports.values())
        clearFailureRef.current(report.owner);
      pausedReports.clear();
      dtosRef.current = new Map();
      setDtos(new Map());
      setStatuses({});
    };
  }, [enabled, accountKey]);

  const isLive = useCallback(
    (lifetime: AbortSignal): boolean =>
      !lifetime.aborted && lifetime === lifetimeRef.current.signal,
    [],
  );

  const recordDto = useCallback((worktree: CloudWorktreeSummaryDto): void => {
    const known = dtosRef.current.get(worktree.externalId);
    if (known !== undefined && known.revision >= worktree.revision) return;
    const next = new Map(dtosRef.current);
    next.set(worktree.externalId, worktree);
    dtosRef.current = next;
    setDtos(next);
  }, []);

  const reportArchivePaused = useCallback(
    (worktree: CloudWorktreeSummaryDto): void => {
      const key = archiveBlockKey(worktree);
      if (key === null) return;
      recordDto(worktree);
      const kept = dtosRef.current.get(worktree.externalId) ?? worktree;
      if (archiveBlockKey(kept) !== key) return;
      const said = pausedReportsRef.current.get(worktree.externalId);
      if (said?.key === key) return;
      if (said !== undefined) clearFailure(said.owner);
      const owner = `archive-paused:${worktree.externalId}:${key}`;
      pausedReportsRef.current.set(worktree.externalId, { key, owner });
      reportFailure(cloudWorktreeArchivePausedMessage(kept), owner);
    },
    [clearFailure, recordDto, reportFailure],
  );

  const takeBackArchivePaused = useCallback(
    (externalId: string): void => {
      const said = pausedReportsRef.current.get(externalId);
      if (said === undefined) return;
      pausedReportsRef.current.delete(externalId);
      clearFailure(said.owner);
    },
    [clearFailure],
  );

  useEffect(() => {
    for (const [externalId, report] of pausedReportsRef.current) {
      const worktree = dtos.get(externalId);
      if (worktree === undefined || worktree.archive?.block != null) continue;
      pausedReportsRef.current.delete(externalId);
      clearFailure(report.owner);
    }
  }, [clearFailure, dtos]);

  const deleteIntentOf = useCallback(
    (externalId: string): number | undefined =>
      accountKey === undefined
        ? undefined
        : readWorktreeDeleteIntents(accountKey).find(
            (intent) => intent.worktreeId === externalId,
          )?.attempt,
    [accountKey],
  );

  const setDeleteIntent = useCallback(
    (externalId: string, attempt: number | null): void => {
      if (accountKey === undefined) return;
      if (attempt === null) {
        if (deleteIntentOf(externalId) === undefined) return;
        releaseWorktreeDeleteIntent(accountKey, externalId);
      } else {
        recordWorktreeDeleteIntent(accountKey, {
          worktreeId: externalId,
          attempt,
        });
      }
      setDeleteIntentsVersion((version) => version + 1);
    },
    [accountKey, deleteIntentOf],
  );

  const setStatus = useCallback(
    (worktreeLocalId: string, status: ActionStatus | null): void => {
      setStatuses((current) => {
        const { [worktreeLocalId]: _previous, ...rest } = current;
        void _previous;
        return status === null ? rest : { ...rest, [worktreeLocalId]: status };
      });
    },
    [],
  );

  const applyDto = useCallback(
    (worktree: CloudWorktreeSummaryDto): void => {
      patchWorktreeRow(worktree);
    },
    [patchWorktreeRow],
  );

  const deleteArchived = useCallback(
    async (
      archived: CloudWorktreeSummaryDto,
      lifetime: AbortSignal,
    ): Promise<void> => {
      if (archived.lifecycle === 'archived') {
        try {
          const answer = await requestArchivedWorktreeDelete(
            webCore.current,
            archived,
          );
          const deleted = readCloudWorktreeActionAnswer(answer.body)?.worktree;
          if (deleted != null && isLive(lifetime)) applyDto(deleted);
        } catch {
          throw new CloudWorktreeActionError(
            CLOUD_WORKTREE_DELETE_AFTER_ARCHIVE_FAILED_MESSAGE,
          );
        }
      }
      try {
        await purgeTerminalHistory([
          { kind: 'worktree', externalId: archived.externalId },
        ]);
      } catch {}
    },
    [applyDto, isLive, purgeTerminalHistory, webCore],
  );

  const reconcileDeleteIntent = useCallback(
    (worktree: CloudWorktreeSummaryDto, lifetime: AbortSignal): void => {
      const attempt = deleteIntentOf(worktree.externalId);
      if (attempt === undefined) return;
      if (
        worktree.lifecycle === 'active' &&
        worktree.state === 'ARCHIVING' &&
        worktree.archive?.attempt === attempt
      ) {
        return;
      }
      setDeleteIntent(worktree.externalId, null);
      if (worktree.lifecycle !== 'archived') return;
      if (archivedCloudWorktreeAttempt(worktree) !== attempt) {
        reportFailure(CLOUD_WORKTREE_DELETE_AFTER_ARCHIVE_FAILED_MESSAGE);
        return;
      }
      void deleteArchived(worktree, lifetime).catch(() => {
        if (isLive(lifetime))
          reportFailure(CLOUD_WORKTREE_DELETE_AFTER_ARCHIVE_FAILED_MESSAGE);
      });
    },
    [deleteArchived, deleteIntentOf, isLive, reportFailure, setDeleteIntent],
  );

  const yieldsToCreation = useCallback(
    (externalId: string): boolean =>
      dtosRef.current.get(externalId)?.state === 'READY' &&
      creation.current.holds(externalId),
    [creation],
  );

  const follow = useCallback(
    (
      externalId: string,
      lifetime: AbortSignal,
      retryAfterSeconds: number | null = null,
    ): void => {
      if (
        !isLive(lifetime) ||
        followsRef.current.has(externalId) ||
        archivingRef.current.has(externalId) ||
        yieldsToCreation(externalId)
      ) {
        return;
      }
      const observed = dtosRef.current.get(externalId);
      const archive =
        observed?.state === 'ARCHIVING' && observed.archive?.block == null
          ? observed
          : null;
      const controller = new AbortController();
      const stop = (): void => controller.abort();
      lifetime.addEventListener('abort', stop, { once: true });
      followsRef.current.set(externalId, controller);
      const step = (read: WorktreeRead): boolean => {
        if (read.kind === 'dropped') return true;
        if (read.kind === 'gone' || read.worktree === null) {
          setDeleteIntent(externalId, null);
          takeBackArchivePaused(externalId);
          requestReload();
          return false;
        }
        const before = dtosRef.current.get(externalId);
        applyDto(read.worktree);
        if (
          read.worktree.archive?.block != null &&
          before?.archive?.block == null
        ) {
          reportArchivePaused(read.worktree);
        }
        if (needsCloudWorktreeLifecycleFollow(read.worktree)) return true;
        reconcileDeleteIntent(read.worktree, lifetime);
        if (before?.state === 'CREATING' && read.worktree.state !== 'CREATING')
          requestReload();
        return false;
      };
      const run = async (): Promise<void> => {
        const startedAt = Date.now();
        const signal = controller.signal;
        let floorMs = (retryAfterSeconds ?? 0) * 1000;
        for (let attempt = 0; ; attempt += 1) {
          const delay = Math.max(cloudWorktreeFollowDelayMs(attempt), floorMs);
          if (!(await waitFor(delay, signal))) return;
          if (yieldsToCreation(externalId)) return;
          if (
            !isLive(lifetime) ||
            signal.aborted ||
            Date.now() - startedAt >= CLOUD_WORKTREE_FOLLOW_LIMIT_MS
          )
            return;
          const current = dtosRef.current.get(externalId);
          if (archive !== null && !sameRunningArchive(current, archive)) return;
          const read =
            archive !== null
              ? await continueArchive(
                  current ?? archive,
                  signal,
                  (...args) =>
                    requestWorktreeLifecycle(webCore.current, ...args),
                  (...args) => requestWorktreeRead(webCore.current, ...args),
                )
              : await readWorktree(externalId, signal);
          if (signal.aborted || !isLive(lifetime) || !step(read)) return;
          if (
            archive !== null &&
            read.kind === 'read' &&
            !sameRunningArchive(read.worktree ?? undefined, archive)
          )
            return;
          floorMs = read.kind === 'gone' ? 0 : (read.retryAfterMs ?? 0);
          if (Date.now() - startedAt >= CLOUD_WORKTREE_FOLLOW_LIMIT_MS) return;
        }
      };
      void run()
        .catch(() => undefined)
        .finally(() => {
          lifetime.removeEventListener('abort', stop);
          if (followsRef.current.get(externalId) === controller)
            followsRef.current.delete(externalId);
        });
    },
    [
      applyDto,
      isLive,
      reconcileDeleteIntent,
      reportArchivePaused,
      requestReload,
      setDeleteIntent,
      takeBackArchivePaused,
      webCore,
      yieldsToCreation,
    ],
  );

  const observeWorktree = useCallback(
    (worktree: CloudWorktreeSummaryDto): void => {
      recordDto(worktree);
      const current = dtosRef.current.get(worktree.externalId) ?? worktree;
      if (
        enabled &&
        current.state !== 'CREATING' &&
        (current.setup?.status === 'pending' ||
          current.setup?.status === 'running' ||
          current.setup?.status === 'stopping' ||
          current.setup?.status === 'blocked')
      ) {
        follow(current.externalId, lifetimeRef.current.signal);
      }
    },
    [enabled, follow, recordDto],
  );

  useEffect(() => {
    if (!enabled || listedWorkspaces === null) return;
    const lifetime = lifetimeRef.current.signal;
    for (const workspace of listedWorkspaces) {
      if (
        workspace.executionKind !== 'REPOSITORY' ||
        workspace.worktrees === undefined
      ) {
        continue;
      }
      const withChats = new Set(
        workspace.chats.flatMap((chat) =>
          typeof chat.worktreeId === 'string' ? [chat.worktreeId] : [],
        ),
      );
      for (const worktree of workspace.worktrees) recordDto(worktree);
      for (const worktree of workspace.worktrees) {
        const current = dtosRef.current.get(worktree.externalId) ?? worktree;
        if (
          needsCloudWorktreeLifecycleFollow(current) &&
          !(current.state === 'CREATING' && !withChats.has(current.externalId))
        ) {
          follow(current.externalId, lifetime);
        } else if (!archivingRef.current.has(current.externalId)) {
          reconcileDeleteIntent(current, lifetime);
        }
      }
    }
    const listed = new Set(
      listedWorkspaces.flatMap((workspace) =>
        (workspace.worktrees ?? []).map((worktree) => worktree.externalId),
      ),
    );
    for (const externalId of pausedReportsRef.current.keys()) {
      if (!listed.has(externalId)) follow(externalId, lifetime);
    }
    if (accountKey === undefined) return;
    for (const intent of readWorktreeDeleteIntents(accountKey)) {
      if (!listed.has(intent.worktreeId)) follow(intent.worktreeId, lifetime);
    }
  }, [
    accountKey,
    enabled,
    follow,
    listedWorkspaces,
    reconcileDeleteIntent,
    recordDto,
  ]);

  const currentDto = useCallback(
    async (externalId: string): Promise<CloudWorktreeSummaryDto> => {
      const known = dtosRef.current.get(externalId);
      if (known !== undefined) return known;
      try {
        const worktree =
          readCloudWorktreeActionAnswer(
            await requestWorktreeRead(webCore.current, externalId),
          )?.worktree ?? null;
        if (worktree === null) {
          throw new CloudWorktreeActionError(
            CLOUD_WORKTREE_ACTION_FAILED_MESSAGE,
          );
        }
        recordDto(worktree);
        return worktree;
      } catch (error) {
        throw new CloudWorktreeActionError(failureMessage(error));
      }
    },
    [recordDto, webCore],
  );

  const settleArchive = useCallback(
    async (
      externalId: string,
      answer: unknown,
      retryAfterSeconds: number | null,
      mode: RemovalMode,
      lifetime: AbortSignal,
    ): Promise<CloudWorktreeSummaryDto> => {
      let worktree = readCloudWorktreeActionAnswer(answer)?.worktree ?? null;
      const expected = worktree;
      const attempt = worktree?.archive?.attempt;
      if (mode === 'delete' && attempt !== undefined) {
        setDeleteIntent(externalId, attempt);
      }
      const startedAt = Date.now();
      let floorMs = (retryAfterSeconds ?? 0) * 1000;
      for (let round = 0; ; round += 1) {
        if (worktree === null) {
          throw new CloudWorktreeActionError(
            CLOUD_WORKTREE_ACTION_FAILED_MESSAGE,
          );
        }
        if (isLive(lifetime)) recordDto(worktree);
        const archived = settledArchive(worktree);
        if (archived !== null) return archived;
        const running = worktree;
        if (
          Date.now() - startedAt >= CLOUD_WORKTREE_FOLLOW_LIMIT_MS ||
          !(await waitFor(
            Math.max(cloudWorktreeFollowDelayMs(round), floorMs),
            lifetime,
          ))
        ) {
          throw new CloudWorktreeArchiveUnsettledError(running);
        }
        if (Date.now() - startedAt >= CLOUD_WORKTREE_FOLLOW_LIMIT_MS)
          throw new CloudWorktreeArchiveUnsettledError(running);
        if (
          !isLive(lifetime) ||
          expected === null ||
          !sameRunningArchive(dtosRef.current.get(externalId), expected)
        ) {
          throw new CloudWorktreeActionError(CLOUD_WORKTREE_CHANGED_MESSAGE);
        }
        const read = await continueArchive(
          running,
          lifetime,
          (...args) => requestWorktreeLifecycle(webCore.current, ...args),
          (...args) => requestWorktreeRead(webCore.current, ...args),
        );
        if (lifetime.aborted)
          throw new CloudWorktreeArchiveUnsettledError(running);
        if (read.kind === 'gone') throw read.error;
        floorMs = read.retryAfterMs ?? 0;
        if (read.kind === 'read') {
          worktree = read.worktree;
          if (
            worktree !== null &&
            worktree.state === 'ARCHIVING' &&
            (worktree.archive?.attempt !== expected.archive?.attempt ||
              worktree.lifecycleRevision !== expected.lifecycleRevision)
          ) {
            throw new CloudWorktreeActionError(CLOUD_WORKTREE_CHANGED_MESSAGE);
          }
        }
      }
    },
    [isLive, recordDto, setDeleteIntent, webCore],
  );

  const runArchive = useCallback(
    async (
      worktreeLocalId: string,
      mode: RemovalMode,
      request: CloudWorktreeArchiveRequest,
    ): Promise<void> => {
      const lifetime = lifetimeRef.current.signal;
      const externalId = cloudExternalIdOf(worktreeLocalId);
      if (request.answered !== undefined) {
        const worktree =
          readCloudWorktreeActionAnswer(request.answered.body)?.worktree ??
          null;
        if (worktree === null) {
          throw new CloudWorktreeActionError(
            CLOUD_WORKTREE_ACTION_FAILED_MESSAGE,
          );
        }
        try {
          settledArchive(worktree);
        } catch (error) {
          const attempt = worktree.archive?.attempt;
          if (mode === 'delete' && attempt !== undefined) {
            setDeleteIntent(externalId, attempt);
          }
          if (isLive(lifetime)) applyDto(worktree);
          throw error;
        }
      }
      const chatIds = (shellStateRef.current?.chatSummaries ?? [])
        .filter((chat) => chat.worktreeLocalId === worktreeLocalId)
        .map((chat) => chat.chatId);
      await awaitChatForks(chatIds);
      followsRef.current.get(externalId)?.abort();
      archivingRef.current.add(externalId);
      const settled: { worktree: CloudWorktreeSummaryDto | null } = {
        worktree: null,
      };
      try {
        await archiveOptimistically(
          request,
          chatIds,
          { kind: 'archived-worktree', worktreeLocalId, mode },
          async (answer, retryAfterSeconds) => {
            settled.worktree = await settleArchive(
              externalId,
              answer,
              retryAfterSeconds,
              mode,
              lifetime,
            );
          },
        );
      } catch (error) {
        archivingRef.current.delete(externalId);
        const live = isLive(lifetime);
        if (error instanceof CloudWorktreeArchivePausedError) {
          if (live) applyDto(error.worktree);
          throw error;
        }
        if (error instanceof CloudWorktreeArchiveUnsettledError) {
          if (live) {
            applyDto(error.worktree);
            follow(externalId, lifetime);
          }
          return;
        }
        throw new CloudWorktreeActionError(
          failureMessage(error),
          retryAfterOf(error),
        );
      }
      archivingRef.current.delete(externalId);
      const archived = settled.worktree;
      if (archived === null || !isLive(lifetime)) return;
      applyDto(archived);
      if (mode !== 'delete') return;
      setDeleteIntent(externalId, null);
      await deleteArchived(archived, lifetime);
    },
    [
      applyDto,
      archiveOptimistically,
      awaitChatForks,
      deleteArchived,
      follow,
      isLive,
      setDeleteIntent,
      settleArchive,
      shellStateRef,
    ],
  );

  const archiveRepositoryWorktree = useCallback(
    async (worktreeLocalId: string, mode: RemovalMode): Promise<void> => {
      const externalId = cloudExternalIdOf(worktreeLocalId);
      const known = await currentDto(externalId);
      const path = cloudWorktreePath(externalId);
      if (mode === 'archive') setDeleteIntent(externalId, null);
      const connection = webCore.current;
      if (known.state === 'CREATING' || known.state === 'FAILED') {
        creation.current.abandon(worktreeLocalId);
        try {
          await runArchive(worktreeLocalId, mode, {
            url: `${path}/lifecycle`,
            method: 'POST',
            headers: JSON_HEADERS,
            body: cloudWorktreeLifecycleBody({
              state: mode === 'delete' ? 'deleted' : 'archived',
              expectedRevision: known.lifecycleRevision,
              cancelProvisioning: true,
            }),
            ...(connection === null
              ? {}
              : {
                  send: () =>
                    requestWorktreeLifecycle(connection, known, {
                      state: 'archived',
                      expectedRevision: known.lifecycleRevision,
                      cancelProvisioning: true,
                    }),
                }),
          });
        } catch (error) {
          if (known.state === 'CREATING') {
            creation.current.follow({
              workspaceExternalId: known.workspaceId,
              worktreeExternalId: externalId,
              retryAfterSeconds: null,
            });
          }
          throw error;
        }
        return;
      }
      await runArchive(worktreeLocalId, mode, {
        url: cloudWorktreeRemovalUrl(
          externalId,
          'archive',
          known.lifecycleRevision,
        ),
        method: 'DELETE',
        ...(connection === null
          ? {}
          : {
              send: async () =>
                archiveWorktreeOverWebCore(
                  connection,
                  externalId,
                  await currentWorktreeRevision(connection, known),
                ),
            }),
      });
    },
    [creation, currentDto, runArchive, setDeleteIntent, webCore],
  );

  const runNoticeAction = useCallback(
    async (
      worktreeLocalId: string,
      action: (lifetime: AbortSignal) => Promise<void>,
      propagateFailure = false,
    ): Promise<void> => {
      const lifetime = lifetimeRef.current.signal;
      setStatus(worktreeLocalId, { busy: true, error: null });
      try {
        await action(lifetime);
        if (isLive(lifetime)) setStatus(worktreeLocalId, null);
      } catch (error) {
        if (!isLive(lifetime)) return;
        if (error instanceof CloudWorktreeArchivePausedError) {
          setStatus(worktreeLocalId, null);
          reportArchivePaused(error.worktree);
          return;
        }
        const message = failureMessage(error);
        const holdSeconds = retryAfterOf(error) ?? 0;
        setStatus(worktreeLocalId, {
          busy: holdSeconds > 0,
          error: message,
        });
        if (holdSeconds === 0) {
          if (propagateFailure) throw error;
          return;
        }
        void waitFor(holdSeconds * 1000, lifetime).then((waited) => {
          if (waited && isLive(lifetime))
            setStatus(worktreeLocalId, { busy: false, error: message });
        });
        if (propagateFailure) throw error;
      }
    },
    [isLive, reportArchivePaused, setStatus],
  );

  const applyAnswer = useCallback(
    (
      body: unknown,
      lifetime: AbortSignal,
      retryAfterSeconds: number | null = null,
    ): void => {
      if (!isLive(lifetime)) return;
      const worktree = readCloudWorktreeActionAnswer(body)?.worktree;
      if (worktree == null) {
        requestReload();
        return;
      }
      if (needsCloudWorktreeLifecycleFollow(worktree)) {
        follow(worktree.externalId, lifetime, retryAfterSeconds);
      }
      applyDto(worktree);
    },
    [applyDto, follow, isLive, requestReload],
  );

  const readKeptWorktree = useCallback(
    (worktreeLocalId: string): CloudWorktreeSummaryDto | undefined =>
      dtosRef.current.get(cloudExternalIdOf(worktreeLocalId)),
    [],
  );

  const keptDto = useCallback(
    (worktreeLocalId: string): CloudWorktreeSummaryDto => {
      const worktree = dtosRef.current.get(cloudExternalIdOf(worktreeLocalId));
      if (worktree === undefined) {
        throw new CloudWorktreeActionError(CLOUD_WORKTREE_CHANGED_MESSAGE);
      }
      return worktree;
    },
    [],
  );

  const chooseWorktreeArchive = useCallback(
    (
      worktreeLocalId: string,
      choice: CloudWorktreeArchiveChoiceName,
    ): Promise<void> =>
      runNoticeAction(worktreeLocalId, async (lifetime) => {
        const worktree = keptDto(worktreeLocalId);
        const attempt = worktree.archive?.attempt;
        if (attempt === undefined) {
          throw new CloudWorktreeActionError(CLOUD_WORKTREE_CHANGED_MESSAGE);
        }
        const request: CloudWorktreeArchiveRequest = {
          url: `${cloudWorktreePath(worktree.externalId)}/lifecycle`,
          method: 'POST',
          headers: choice === 'wake' ? WAKE_HEADERS : JSON_HEADERS,
          body: cloudWorktreeLifecycleBody({
            choice,
            expectedArchiveAttempt: attempt,
          }),
        };
        if (choice === 'cancel') {
          const answer = await requestWorktreeLifecycle(
            webCore.current,
            worktree,
            { choice, expectedArchiveAttempt: attempt },
          );
          setDeleteIntent(worktree.externalId, null);
          applyAnswer(answer.body, lifetime, answer.retryAfterSeconds);
          return;
        }
        const answered = await requestWorktreeLifecycle(
          webCore.current,
          worktree,
          { choice, expectedArchiveAttempt: attempt },
        );
        await runArchive(
          worktreeLocalId,
          deleteIntentOf(worktree.externalId) === undefined
            ? 'archive'
            : 'delete',
          { ...request, answered },
        );
      }),
    [
      applyAnswer,
      deleteIntentOf,
      keptDto,
      runArchive,
      runNoticeAction,
      setDeleteIntent,
      webCore,
    ],
  );

  const postRecover = useCallback(
    async (
      worktreeLocalId: string,
      action: CloudWorktreeRecoverBody,
      lifetime: AbortSignal,
    ): Promise<void> => {
      const worktree = keptDto(worktreeLocalId);
      const answer = await requestWorktreeRecover(
        webCore.current,
        worktree.externalId,
        action,
      );
      applyAnswer(answer.body, lifetime, answer.retryAfterSeconds);
    },
    [applyAnswer, keptDto, webCore],
  );

  const recoverWorktree = useCallback(
    (
      worktreeLocalId: string,
      source: CloudWorktreeRecoverSourceName,
    ): Promise<void> =>
      runNoticeAction(worktreeLocalId, (lifetime) =>
        postRecover(
          worktreeLocalId,
          {
            source,
            expectedRevision: keptDto(worktreeLocalId).lifecycleRevision,
          },
          lifetime,
        ),
      ),
    [keptDto, postRecover, runNoticeAction],
  );

  const chooseWorktreeRecovery = useCallback(
    (
      worktreeLocalId: string,
      choice: CloudWorktreeRecoveryChoiceName,
    ): Promise<void> =>
      runNoticeAction(worktreeLocalId, (lifetime) =>
        postRecover(
          worktreeLocalId,
          {
            choice,
            expectedRevision: keptDto(worktreeLocalId).lifecycleRevision,
          },
          lifetime,
        ),
      ),
    [keptDto, postRecover, runNoticeAction],
  );

  const verifyWorktree = useCallback(
    (worktreeLocalId: string): Promise<void> =>
      runNoticeAction(worktreeLocalId, (lifetime) =>
        postRecover(worktreeLocalId, { verify: true, wake: true }, lifetime),
      ),
    [postRecover, runNoticeAction],
  );

  const retryWorktreeSetup = useCallback(
    (worktreeLocalId: string, repositoryId?: string): Promise<void> =>
      runNoticeAction(
        worktreeLocalId,
        async (lifetime) => {
          const worktree = keptDto(worktreeLocalId);
          const setup =
            repositoryId === undefined
              ? worktree.setup
              : worktree.repositories.find(
                  (repository) => repository.externalId === repositoryId,
                )?.setup;
          if (repositoryId !== undefined && setup == null)
            throw new CloudWorktreeActionError(
              'Setup is not available for this repository',
            );
          if (
            setup != null &&
            !(
              repositoryId === undefined &&
              worktree.state === 'READY' &&
              setup.status === 'succeeded' &&
              worktree.firstMessage?.status === 'held'
            )
          ) {
            let startError: string | undefined;
            const connection = webCore.current;
            const script = setupScriptOf(worktree, repositoryId);
            const command = script?.setup.command;
            try {
              const answer =
                connection === null || script === undefined || !command
                  ? await requestJson(
                      `${cloudWorktreePath(worktree.externalId)}/setup`,
                      {
                        method: 'POST',
                        ...(repositoryId === undefined
                          ? {}
                          : { body: JSON.stringify({ repositoryId }) }),
                      },
                    )
                  : {
                      body: await runSetupOverWebCore(
                        connection,
                        worktree,
                        { ...script, setup: { ...script.setup, command } },
                        lifetime,
                        (body) => applyAnswer(body, lifetime, null),
                      ),
                      retryAfterSeconds: null,
                    };
              applyAnswer(answer.body, lifetime, answer.retryAfterSeconds);
              const updated = readCloudWorktreeActionAnswer(
                answer.body,
              )?.worktree;
              startError = (
                repositoryId === undefined
                  ? updated?.setup
                  : updated?.repositories.find(
                      (repository) => repository.externalId === repositoryId,
                    )?.setup
              )?.startError;
            } catch (error) {
              if (isLive(lifetime)) {
                try {
                  const answer =
                    connection === null
                      ? await requestJson(
                          cloudWorktreePath(worktree.externalId),
                          { method: 'GET' },
                        )
                      : {
                          body: await requestWorktreeRead(
                            connection,
                            worktree.externalId,
                          ),
                          retryAfterSeconds: null,
                        };
                  applyAnswer(answer.body, lifetime, answer.retryAfterSeconds);
                } catch {}
              }
              throw error;
            }
            if (startError !== undefined) {
              throw new CloudWorktreeActionError(startError);
            }
            return;
          }
          const retryKey = crypto.randomUUID();
          const answer = await requestWorktreeRetry(
            webCore.current,
            worktree.externalId,
            retryKey,
          );
          if (!isLive(lifetime)) return;
          const read = readCloudWorktreeActionAnswer(answer.body);
          if (read?.worktree != null) applyDto(read.worktree);
          const heldMessage =
            worktree.firstMessage?.status === 'held' ||
            worktree.firstMessage?.status === 'sending'
              ? worktree.firstMessage
              : null;
          if (read?.pending === true || heldMessage !== null) {
            creation.current.follow({
              workspaceExternalId: worktree.workspaceId,
              worktreeExternalId: worktree.externalId,
              retryAfterSeconds: answer.retryAfterSeconds,
              retryKey,
              ...(heldMessage === null
                ? {}
                : { chatExternalId: heldMessage.chatId, answer: answer.body }),
            });
          } else {
            requestReload();
          }
        },
        repositoryId !== undefined ||
          keptDto(worktreeLocalId).setup != null ||
          keptDto(worktreeLocalId).firstMessage?.status === 'held',
      ),
    [
      applyAnswer,
      applyDto,
      creation,
      isLive,
      keptDto,
      requestReload,
      runNoticeAction,
      webCore,
    ],
  );

  const cancelWorktreeSetup = useCallback(
    (worktreeLocalId: string, repositoryId?: string): Promise<void> =>
      runNoticeAction(
        worktreeLocalId,
        async (lifetime) => {
          const worktree = keptDto(worktreeLocalId);
          const connection = webCore.current;
          const script = setupScriptOf(worktree, repositoryId);
          if (connection !== null && script !== undefined) {
            applyAnswer(
              await stopSetupOverWebCore(
                connection,
                worktree,
                script,
                lifetime,
                (body) => applyAnswer(body, lifetime, null),
              ),
              lifetime,
              null,
            );
            return;
          }
          const answer = await requestJson(
            `${cloudWorktreePath(worktree.externalId)}/setup/cancel`,
            {
              method: 'POST',
              ...(repositoryId === undefined
                ? {}
                : { body: JSON.stringify({ repositoryId }) }),
            },
          );
          applyAnswer(answer.body, lifetime, answer.retryAfterSeconds);
        },
        true,
      ),
    [applyAnswer, keptDto, runNoticeAction, webCore],
  );

  const {
    projectArchiveBlock,
    noteProjectArchiveRefusal,
    archiveProjectWorktree,
    retryProjectArchive,
    dismissProjectArchiveBlock,
  } = useCloudProjectArchiveBlock({
    enabled,
    accountKey,
    shellState,
    archiveRepositoryWorktree,
    archiveProject,
  });

  const deleteIntents = useMemo((): ReadonlySet<string> => {
    void deleteIntentsVersion;
    return new Set(
      accountKey === undefined
        ? []
        : readWorktreeDeleteIntents(accountKey).map(
            (intent) => intent.worktreeId,
          ),
    );
  }, [accountKey, deleteIntentsVersion]);

  const attention = useMemo((): Readonly<
    Record<string, CloudWorktreeAttention>
  > => {
    const result: Record<string, CloudWorktreeAttention> = {};
    for (const worktree of dtos.values()) {
      const kind = cloudWorktreeAttentionKind(worktree);
      if (kind === null) continue;
      const worktreeLocalId = cloudWorktreeLocalId(worktree.externalId);
      const status = statuses[worktreeLocalId];
      result[worktreeLocalId] = {
        worktreeLocalId,
        workspaceLocalId: cloudWorkspaceLocalId(worktree.workspaceId),
        kind,
        worktree,
        archiveMode: deleteIntents.has(worktree.externalId)
          ? 'delete'
          : 'archive',
        busy: status?.busy ?? false,
        error: status?.error ?? null,
      };
    }
    return result;
  }, [deleteIntents, dtos, statuses]);

  const lifecycle = useMemo(
    (): CloudWorktreeLifecycleActions => ({
      chooseWorktreeArchive,
      recoverWorktree,
      chooseWorktreeRecovery,
      verifyWorktree,
      retryWorktreeSetup,
      cancelWorktreeSetup,
      archiveProjectWorktree,
      retryProjectArchive,
      dismissProjectArchiveBlock,
    }),
    [
      archiveProjectWorktree,
      chooseWorktreeArchive,
      chooseWorktreeRecovery,
      dismissProjectArchiveBlock,
      recoverWorktree,
      retryProjectArchive,
      retryWorktreeSetup,
      cancelWorktreeSetup,
      verifyWorktree,
    ],
  );

  const archiveFromHost = useCallback(
    async (worktreeLocalId: string, mode: RemovalMode): Promise<void> => {
      const lifetime = lifetimeRef.current.signal;
      try {
        await archiveRepositoryWorktree(worktreeLocalId, mode);
      } catch (error) {
        if (error instanceof CloudWorktreeArchivePausedError) {
          if (isLive(lifetime)) reportArchivePaused(error.worktree);
          throw error;
        }
        throw new CloudWorktreeActionError(failureMessage(error));
      }
    },
    [archiveRepositoryWorktree, isLive, reportArchivePaused],
  );

  return {
    attention,
    projectArchiveBlock,
    lifecycle,
    archiveRepositoryWorktree: archiveFromHost,
    observeWorktree,
    readWorktree: readKeptWorktree,
    noteProjectArchiveRefusal,
  };
}
