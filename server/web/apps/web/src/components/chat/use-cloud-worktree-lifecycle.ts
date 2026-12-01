'use client';

// ---------------------------------------------------------------------------
// A repository worktree's archive, recovery and setup on the page
// (REG-3022 C7). Used by `useCloudWorkspaces`, which owns the projection,
// the optimistic archive and the create follow this builds on.
//
// - Archive and delete go through the C6 routes. A READY worktree's archive
//   (`DELETE ?mode=archive&expectedRevision=`) runs as a server job: its rows
//   leave optimistically, a `202` is followed with guarded continuation POSTs
//   on the title collector's cadence until the worktree is ARCHIVED or its archive blocks,
//   and a block rolls the rows back through the optimistic archive's refusal
//   path and leaves the block on the worktree for its chats' notice. Delete
//   archives first (the server refuses to delete a live worktree), then
//   deletes at the archived revision. An unfinished setup (CREATING or FAILED)
//   is cancelled into retention instead: nothing is checkpointed.
// - A blocked archive's choices are `{ choice, expectedArchiveAttempt }`;
//   keeping the worktree is the `cancel` choice, never a restore. A choice is
//   sent before any row leaves: a refusal (402, 403, 409) or a new block is
//   said in place and the worktree stays selected (R90); only an answer that
//   set the archive going takes the rows out optimistically. A rebuild is
//   started from an explicitly chosen source at the `lifecycleRevision` the
//   page read; a running one is read, never re-posted. Every wake (the wake
//   choice and the restored worktree's check) sends the same-origin wake
//   proof, and the notice says it is billable.
// - Every worktree DTO the page meets (listing, answers, reads) is kept by
//   revision, so a reload rebuilds running jobs and blocks from the listing
//   alone: setup, an archive that is not waiting on a choice and a rebuild are
//   followed again; a block is shown again.
// - A project archive refused while worktrees are still live lists the ones
//   the sidebar shows, counts the rest, and leads to each one's archive.
// ---------------------------------------------------------------------------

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

/** Continuations never follow a replacement, a block or a cancelled archive. */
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

/** Which block a paused banner said: a new block is said again, the same one never. */
function archiveBlockKey(worktree: CloudWorktreeSummaryDto): string | null {
  const block = worktree.archive?.block;
  return block == null
    ? null
    : `${worktree.archive?.attempt ?? ''}:${block.code}:${block.repositoryId ?? ''}`;
}

/** A worktree whose chats show a notice, and how that notice stands. */
export interface CloudWorktreeAttention {
  readonly worktreeLocalId: string;
  readonly workspaceLocalId: string;
  readonly kind: CloudWorktreeAttentionKind;
  readonly worktree: CloudWorktreeSummaryDto;
  /**
   * What the user asked for: a delete continues to delete once the archive
   * goes through, also after a reload (R82).
   */
  readonly archiveMode: RemovalMode;
  /** A choice or a rebuild the notice started is still on the wire. */
  readonly busy: boolean;
  /** Why the last action the notice started failed, in product copy. */
  readonly error: string | null;
}

/** What the page's worktree notices can do. */
export interface CloudWorktreeLifecycleActions extends CloudWorktreeNoticeActions {
  readonly cancelWorktreeSetup: (
    worktreeLocalId: string,
    repositoryId?: string,
  ) => Promise<void>;
  readonly archiveProjectWorktree: (worktreeLocalId: string) => Promise<void>;
  readonly retryProjectArchive: () => Promise<void>;
  readonly dismissProjectArchiveBlock: () => void;
}

/** A 2xx answer to an archive request, as `settle` reads it. */
export interface CloudWorktreeArchiveAnswer {
  readonly body: unknown;
  readonly retryAfterSeconds: number | null;
}

/** The archive request `useCloudWorkspaces` sends optimistically. */
export interface CloudWorktreeArchiveRequest {
  readonly url: string;
  readonly method: 'DELETE' | 'POST';
  readonly body?: string;
  readonly headers?: Record<string, string>;
  /**
   * The request's answer, when it was sent before any row left: a blocked
   * archive's choice, so a refusal is said in place (R90). The optimistic
   * archive then settles this answer instead of sending the request.
   */
  readonly answered?: CloudWorktreeArchiveAnswer;
  /** Sends it another way than `url` (the web core, CAN-6093). */
  readonly send?: () => Promise<CloudWorktreeArchiveAnswer>;
}

/** The create follow `useCloudWorkspaces` owns (REG-3022 B9). */
export interface CloudWorktreeCreationControl {
  readonly follow: (input: {
    readonly workspaceExternalId: string;
    readonly worktreeExternalId: string;
    readonly retryAfterSeconds: number | null;
    /** The reserved first chat, when known (REG-3094). */
    readonly chatExternalId?: string;
    /** The create's answer the caller already has (a retry's body). */
    readonly answer?: unknown;
    /** That retry's key, which a web core retry asks again with (CAN-6110). */
    readonly retryKey?: string;
  }) => void;
  readonly abandon: (worktreeLocalId: string) => void;
  /** Whether the create follow holds a worktree, by its external id. */
  readonly holds: (worktreeExternalId: string) => boolean;
}

export interface CloudWorktreeLifecycleDeps {
  readonly enabled: boolean;
  readonly accountKey: string | undefined;
  readonly shellState: RemoteControlSessionShellState | null;
  readonly shellStateRef: MutableRefObject<RemoteControlSessionShellState | null>;
  /** The latest listing's projects; their worktree rows seed the DTOs. */
  readonly listedWorkspaces: readonly CloudWorkspaceSummary[] | null;
  /** Puts an answer's row on screen, ordered by its revision. */
  readonly patchWorktreeRow: (worktree: CloudWorktreeSummaryDto) => boolean;
  /**
   * Patches the rows out, sends the request (unless it is already
   * `answered`), runs `settle` on its answer; any throw (from either) rolls
   * the rows back and rethrows.
   */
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
  /**
   * Says, in the page's banner, why something the user asked for failed. An
   * `owner` lets `clearFailure` take that message back later.
   */
  readonly reportFailure: (message: string, owner?: string) => void;
  /** Takes the owner's message off the banner, if it is still the one shown. */
  readonly clearFailure: (owner: string) => void;
  /** The project archive the project notice tries again. */
  readonly archiveProject: (
    workspaceLocalId: string,
    mode: RemovalMode,
  ) => Promise<void>;
  readonly creation: MutableRefObject<CloudWorktreeCreationControl>;
  /** The web core connection while its flag is on (CAN-6093), else null. */
  readonly webCore: MutableRefObject<WebCoreConnection | null>;
}

export interface CloudWorktreeLifecycleState {
  readonly attention: Readonly<Record<string, CloudWorktreeAttention>>;
  readonly projectArchiveBlock: CloudProjectArchiveBlock | null;
  readonly lifecycle: CloudWorktreeLifecycleActions;
  /** Archive or delete a repository worktree (the sidebar and typed client). */
  readonly archiveRepositoryWorktree: (
    worktreeLocalId: string,
    mode: RemovalMode,
  ) => Promise<void>;
  /** Every worktree answer `patchWorktreeRow` applies is kept here too. */
  readonly observeWorktree: (worktree: CloudWorktreeSummaryDto) => void;
  /** The newest DTO kept for a worktree row, if any. */
  readonly readWorktree: (
    worktreeLocalId: string,
  ) => CloudWorktreeSummaryDto | undefined;
  /** See `useCloudProjectArchiveBlock`. */
  readonly noteProjectArchiveRefusal: CloudProjectArchiveBlockState['noteProjectArchiveRefusal'];
}

interface ActionStatus {
  readonly busy: boolean;
  readonly error: string | null;
}

/**
 * The setup script a Run or Stop names, as the web core keys it; undefined
 * (the route serves it) when the scripts list has no such one.
 */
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
  // The DTO of every repository worktree the page has met, by external id,
  // ordered by revision. State drives the notices; the ref answers callbacks.
  const [dtos, setDtos] = useState<
    ReadonlyMap<string, CloudWorktreeSummaryDto>
  >(() => new Map());
  const dtosRef = useRef<ReadonlyMap<string, CloudWorktreeSummaryDto>>(
    new Map(),
  );
  // The requested deletes live in session storage (R82); this only re-reads
  // them for the notices when one changes.
  const [deleteIntentsVersion, setDeleteIntentsVersion] = useState(0);
  const [statuses, setStatuses] = useState<
    Readonly<Record<string, ActionStatus>>
  >({});
  // Background reads by worktree external id, and the archives this page is
  // waiting out itself (no background read runs beside one).
  const followsRef = useRef(new Map<string, AbortController>());
  const archivingRef = useRef(new Set<string>());
  // Everything above belongs to one account on one page. Work that answers
  // later checks the lifetime it started under, never the current one: an
  // unmount or an account switch ends it.
  const lifetimeRef = useRef(new AbortController());
  // The paused archives the banner names, by worktree external id. The banner
  // is page-wide, so each one is said once per block and taken back once its
  // worktree's block is gone, wherever the page is.
  const pausedReportsRef = useRef(
    new Map<string, { readonly key: string; readonly owner: string }>(),
  );
  // Read by the lifetime's cleanup, which must not restart when it changes.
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

  /** Whether work started under `lifetime` may still act. */
  const isLive = useCallback(
    (lifetime: AbortSignal): boolean =>
      !lifetime.aborted && lifetime === lifetimeRef.current.signal,
    [],
  );

  /** Keeps a DTO unless a newer one is already known. */
  const recordDto = useCallback((worktree: CloudWorktreeSummaryDto): void => {
    const known = dtosRef.current.get(worktree.externalId);
    if (known !== undefined && known.revision >= worktree.revision) return;
    const next = new Map(dtosRef.current);
    next.set(worktree.externalId, worktree);
    dtosRef.current = next;
    setDtos(next);
  }, []);

  /**
   * Says in the banner that a worktree's archive is paused, naming it. A
   * block the banner already said for it is not said again: a follow that
   * reads it, or a choice that leaves it in place, adds nothing.
   */
  const reportArchivePaused = useCallback(
    (worktree: CloudWorktreeSummaryDto): void => {
      const key = archiveBlockKey(worktree);
      if (key === null) return;
      // Kept first; an answer older than what the page knows says nothing
      // unless the kept row still has the same block.
      recordDto(worktree);
      const kept = dtosRef.current.get(worktree.externalId) ?? worktree;
      if (archiveBlockKey(kept) !== key) return;
      const said = pausedReportsRef.current.get(worktree.externalId);
      if (said?.key === key) return;
      if (said !== undefined) clearFailure(said.owner);
      // The banner's owner is this worktree's block, never its text: two
      // worktrees can share a name.
      const owner = `archive-paused:${worktree.externalId}:${key}`;
      pausedReportsRef.current.set(worktree.externalId, { key, owner });
      reportFailure(cloudWorktreeArchivePausedMessage(kept), owner);
    },
    [clearFailure, recordDto, reportFailure],
  );

  /** Takes a worktree's paused banner back, if the page said one. */
  const takeBackArchivePaused = useCallback(
    (externalId: string): void => {
      const said = pausedReportsRef.current.get(externalId);
      if (said === undefined) return;
      pausedReportsRef.current.delete(externalId);
      clearFailure(said.owner);
    },
    [clearFailure],
  );

  // A paused archive's banner goes once its worktree has no block left:
  // archived, kept, or continuing after a choice, from this tab or another.
  // One the listing stopped showing is read again by the listing's effect.
  useEffect(() => {
    for (const [externalId, report] of pausedReportsRef.current) {
      const worktree = dtos.get(externalId);
      if (worktree === undefined || worktree.archive?.block != null) continue;
      pausedReportsRef.current.delete(externalId);
      clearFailure(report.owner);
    }
  }, [clearFailure, dtos]);

  /** The archive attempt a requested delete waits on, if any. */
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

  /** Puts a DTO on screen (and so, through the observer, keeps it). */
  const applyDto = useCallback(
    (worktree: CloudWorktreeSummaryDto): void => {
      patchWorktreeRow(worktree);
    },
    [patchWorktreeRow],
  );

  /** The deletion step of a delete, once its archive went through. */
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
          // Only the page and account that asked apply the answer.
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
      } catch {
        // The server delete went through; local history cleanup must not
        // turn it into a failure.
      }
    },
    [applyDto, isLive, purgeTerminalHistory, webCore],
  );

  /**
   * A requested delete meets its worktree as it now stands (R82): the
   * archive it waited on finished, so delete at the archived revision; the
   * worktree was kept, deleted already, or another attempt took over, so
   * forget it. A delete that cannot be done is said in the banner.
   */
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
      // An account switch mid-request ends its lifetime: the old account's
      // failure is never said to the new one.
      void deleteArchived(worktree, lifetime).catch(() => {
        if (isLive(lifetime))
          reportFailure(CLOUD_WORKTREE_DELETE_AFTER_ARCHIVE_FAILED_MESSAGE);
      });
    },
    [deleteArchived, deleteIntentOf, isLive, reportFailure, setDeleteIntent],
  );

  /**
   * A READY row the create follow holds is still making its first chat: the
   * create follow advances it and adopts that chat (B9), so nothing here
   * reads it beside that follow.
   */
  const yieldsToCreation = useCallback(
    (externalId: string): boolean =>
      dtosRef.current.get(externalId)?.state === 'READY' &&
      creation.current.holds(externalId),
    [creation],
  );

  /**
   * Follows setup/rebuild by reading, and an unblocked archive by continuing
   * its observed attempt. Uses the title collector's cadence for a bounded
   * time, and only while the page and account it started under last.
   */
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
      /** Applies one read; whether the follow goes on. */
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
        // An archive that blocked again while the page only read it.
        if (
          read.worktree.archive?.block != null &&
          before?.archive?.block == null
        ) {
          reportArchivePaused(read.worktree);
        }
        if (needsCloudWorktreeLifecycleFollow(read.worktree)) return true;
        reconcileDeleteIntent(read.worktree, lifetime);
        // A setup that finished brings its first chat with the listing.
        if (before?.state === 'CREATING' && read.worktree.state !== 'CREATING')
          requestReload();
        return false;
      };
      const run = async (): Promise<void> => {
        const startedAt = Date.now();
        const signal = controller.signal;
        // The answer and subsequent responses can defer the next follow request.
        let floorMs = (retryAfterSeconds ?? 0) * 1000;
        for (let attempt = 0; ; attempt += 1) {
          const delay = Math.max(cloudWorktreeFollowDelayMs(attempt), floorMs);
          if (!(await waitFor(delay, signal))) return;
          // The create follow took the row up since (B9 discovery).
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
              ? // The latest read: each web core step advances the
                // aggregate revision a continue is fenced by (CAN-6110).
                await continueArchive(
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
      // A new row can arrive optimistically without another account listing.
      // Creation owns CREATING rows; after it adopts the first chat, this
      // read-only follow keeps the independent setup command up to date,
      // including a blocked child whose termination is not confirmed yet.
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

  // A reload rebuilds pending jobs, blocks and requested deletes from the
  // listing: every row is kept by revision, a job still running is followed
  // again, and a requested delete whose worktree the listing no longer shows
  // is read once to finish it. A chat-less row still being created is the
  // create follow's (B9), as is a READY one it holds while its first chat is
  // still to come.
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
    // A paused archive the listing no longer shows was archived (or removed)
    // elsewhere: its kept row still says blocked, so it is read once, which
    // takes its banner back.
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

  /** The DTO a lifecycle change is fenced by: kept, else read. */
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

  /**
   * Waits an archive out from its first answer: ARCHIVED (or retained) ends
   * it, a block or a stopped archive throws (the rows roll back), and a job
   * still running is continued on the title collector's cadence. A delete records
   * the attempt it waits on before anything else (R82).
   */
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
      // The answer and subsequent responses can defer the next follow request.
      let floorMs = (retryAfterSeconds ?? 0) * 1000;
      for (let round = 0; ; round += 1) {
        // An answer whose row cannot be read rolls the archive back.
        if (worktree === null) {
          throw new CloudWorktreeActionError(
            CLOUD_WORKTREE_ACTION_FAILED_MESSAGE,
          );
        }
        // Kept only for the page and account that asked.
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
        // A dropped read: the job is as it last stood; read again.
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

  /**
   * Sends one archive request optimistically and waits the job out. A block
   * puts the row back with its block and throws the paused error; a job still
   * running when the page stops waiting puts the row back as archiving and is
   * followed in the background, which finishes a requested delete; anything
   * else throws product copy. Nothing acts once the page or account it
   * started under is gone: a requested delete is then finished by the next
   * page that reads it.
   */
  const runArchive = useCallback(
    async (
      worktreeLocalId: string,
      mode: RemovalMode,
      request: CloudWorktreeArchiveRequest,
    ): Promise<void> => {
      const lifetime = lifetimeRef.current.signal;
      const externalId = cloudExternalIdOf(worktreeLocalId);
      if (request.answered !== undefined) {
        // A choice answered before any row left (R90): one that did not set
        // the archive going again is said in place, its rows untouched.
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
      // An archive replaces a delete asked for earlier; a delete records its
      // attempt once the archive answers.
      if (mode === 'archive') setDeleteIntent(externalId, null);
      const connection = webCore.current;
      if (known.state === 'CREATING' || known.state === 'FAILED') {
        // An unfinished setup has nothing to save: the explicit cancel into
        // retention, never a checkpoint. Nothing advances it afterwards.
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
            // The web core archives it; a delete then deletes the archived
            // worktree, as core.worktree.archive cannot delete (CAN-6110).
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
          // Refused: the setup goes on, so the create follow takes it back.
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
      // A live worktree is archived first, also for a delete: the server
      // deletes only an archived one.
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

  /**
   * Runs one notice action, holding its buttons and keeping its failure.
   * The action gets the lifetime it started under.
   */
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
        // A new block is the notice itself, and the banner says so.
        if (error instanceof CloudWorktreeArchivePausedError) {
          setStatus(worktreeLocalId, null);
          reportArchivePaused(error.worktree);
          return;
        }
        // Anything else is said under it; a refusal that names a
        // Retry-After holds the buttons that long.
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

  /**
   * Applies a lifecycle or recover answer and follows a job it started, while
   * the page and account the action started under last.
   */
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

  /** The kept DTO of a worktree, or the conflict the notice reports. */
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
          // Keep the worktree: the archive's own cancel, never a restore.
          const answer = await requestWorktreeLifecycle(
            webCore.current,
            worktree,
            { choice, expectedArchiveAttempt: attempt },
          );
          setDeleteIntent(worktree.externalId, null);
          applyAnswer(answer.body, lifetime, answer.retryAfterSeconds);
          return;
        }
        // Sent before any row leaves: a refused choice (a wake without
        // credits, say) is said in place and the worktree stays selected
        // (R90). A requested delete goes on to delete once this archive does.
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
                  // Over the web core with no Retry-After, as its Run answers.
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
                } catch {
                  // Keep the original Run refusal when its read also fails.
                }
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
          // A first message the server held through the failure (REG-3094):
          // its chat is adopted from this very answer, as a create's is, so
          // no listing re-read rebuilds the transcript its reply streams to.
          const heldMessage =
            worktree.firstMessage?.status === 'held' ||
            worktree.firstMessage?.status === 'sending'
              ? worktree.firstMessage
              : null;
          if (read?.pending === true || heldMessage !== null) {
            // The create follow advances it and adopts its first chat (B9).
            creation.current.follow({
              workspaceExternalId: worktree.workspaceId,
              worktreeExternalId: worktree.externalId,
              retryAfterSeconds: answer.retryAfterSeconds,
              retryKey,
              // Sends to the first chat wait for a held first message too.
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

  // The requested deletes, re-read when one changes.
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
        // The banner is said here, once per block: the host only stops.
        // Never to another account or page than the one that asked.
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
