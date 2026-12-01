// ---------------------------------------------------------------------------
// The worktree-owned git control session (REG-3022 A4b). Server-only.
//
// One Core agent session per worktree and sandbox revision, attached to the
// worktree's exact sandbox, owned by the worktree row (`gitCoreSessionId`)
// rather than by any chat. Provisioning (A5), archive (C2) and recovery (C3)
// use it for git status, checkpoint and restore even when no chat tab is open.
// A rebuild (C3) starts its candidate's session here too
// (`startWorktreeRecoverySession`, its own key): it lives in the recovery
// progress until the cutover makes it the worktree's control session.
//
// What it never does: post a turn, fork, mint or wake a sandbox, or create a
// chat row. The session is session-only; Core attaches the sandbox with an
// immediate launch, so `ensureWorktreeGitSession` is the one call that can
// wake a sleeping sandbox. Only a job holding the worktree lease may call it,
// and only where waking is authorized: provisioning, recovery, or an archive
// the user allowed to wake. An archive without that consent may call it only
// for a sandbox it read running, with `startOnlyIf` re-reading that state
// right before the start goes out. `readWorktreeGitSession` is the non-waking
// accessor and never creates.
//
// The create is an internal job path, not a request path. It has no caller to
// authorize, so the lease guard is the authorization: it is verified against
// the row when the intent is recorded and again immediately before dispatch
// (`assertWorktreeJobGuardHeld`, pinned in the execution census).
//
// Reconciliation, in order:
// 1. Intent: the Core idempotency key `worktree-git:<externalId>:r<revision>`
//    is recorded on the row before the Core call.
// 2. A lost response or crash leaves the intent in place. The next call
//    looks up the same key before replaying: an accepted session is adopted
//    even if the deployment or billing owner facts changed meanwhile. Only
//    a confirmed missing session permits a new start under that key.
// 3. The id is published (`gitCoreSessionId`) only for the current guard. A
//    guard lost meanwhile hands the id to cleanup ownership
//    (`retiredCoreSessionIds`) instead of publishing it; with no row left to
//    own it, the session is deleted directly.
// 4. A definite Core refusal settles the intent: nothing exists under the key.
// ---------------------------------------------------------------------------

import { z } from 'zod';
import { getAgenticCoreConfig } from '@/lib/agentic-core/config';
import {
  CORE_CONTRACT_VIOLATION,
  CoreApiError,
  getCoreFacade,
} from '@/lib/agentic-core/core-facade';
import type {
  StartSessionInput,
  StartSessionResult,
} from '@/lib/agentic-core/types';
import { loggerFor } from '@/lib/logger';
import {
  coreSessionBillingFields,
  definitivelyRejectedProvisioning,
} from './cloud-core-session-start';
import {
  WorktreeJobGuardError,
  type WorktreeJobGuard,
} from './cloud-worktree-jobs';
import {
  assertWorktreeJobGuardHeld,
  assertWorktreeRecoveryGuardHeld,
  publishWorktreeGitSession,
  readWorktreeGitSessionIds,
  recordWorktreeGitSessionIntent,
  releaseWorktreeGitSessionIntent,
  retireWorktreeGitSession,
  type WorktreeGitSessionIntent,
  type WorktreeGitSessionRefusal,
  type WorktreeGitSessionStartFacts,
} from './cloud-worktree-store';
import { recordLateWorktreeResourceForPurge } from './cloud-worktree-purge-store';

const log = loggerFor('cloud-worktree-git-session');

/** Core's own session title; the session has no chat row and is never listed. */
const GIT_CONTROL_SESSION_TITLE = 'Worktree git control';
/** The recovery candidate's maintenance session (C3); also never listed. */
const RECOVERY_SESSION_TITLE = 'Worktree recovery';

const sessionIdSchema = z.string().min(1).max(128);

export interface WorktreeGitSession {
  readonly sessionId: string;
  /** The sandbox the session is attached to: the guard's, exactly. */
  readonly sandboxId: string;
}

export type WorktreeGitSessionFailure =
  | WorktreeGitSessionRefusal
  /** The guard was minted for another worktree. */
  | 'foreign-guard'
  /** Core definitively refused the start; nothing was created. */
  | 'start-rejected'
  /** The outcome is unknown; the intent stays and a retry replays the key. */
  | 'start-unresolved'
  /** The guard was lost while Core answered; the session is not published. */
  | 'lost-race';

/** An internal job failure: not user copy, never serialized to a client. */
export class WorktreeGitSessionError extends Error {
  readonly reason: WorktreeGitSessionFailure;
  /** Only an unresolved start is worth retrying: it replays the same key. */
  readonly retryable: boolean;

  constructor(
    reason: WorktreeGitSessionFailure,
    options?: { readonly cause?: unknown },
  ) {
    super(`The worktree git session is unavailable (${reason}).`, options);
    this.name = 'WorktreeGitSessionError';
    this.reason = reason;
    this.retryable = reason === 'start-unresolved';
  }
}

/**
 * `startOnlyIf` answered false: no start was sent and the intent is settled.
 * Adopting a session already recorded or accepted under the key sends no
 * start, so it never asks.
 */
export class WorktreeGitSessionStartWithheldError extends Error {
  constructor() {
    super('The worktree git session start was withheld.');
    this.name = 'WorktreeGitSessionStartWithheldError';
  }
}

export interface WorktreeGitSessionStartOptions {
  /**
   * Asked right before a new start is dispatched. Core attaches with an
   * immediate launch, so a caller that may not wake the sandbox checks here
   * that it is still running.
   */
  readonly startOnlyIf?: () => Promise<boolean>;
}

type RecordedIntent = Extract<WorktreeGitSessionIntent, { kind: 'recorded' }>;

/**
 * Creates or adopts the worktree's git control session for the guard's
 * sandbox. Waking: see the module comment for who may call it. Throws
 * `WorktreeGitSessionError` for a guard that no longer holds (or belongs to
 * another worktree), a worktree or project that no longer wants a session,
 * an unsettled account, a refused or unresolved start, or a lost race, and
 * `WorktreeGitSessionStartWithheldError` when `startOnlyIf` refused.
 */
export async function ensureWorktreeGitSession(
  worktreeId: number,
  guard: WorktreeJobGuard,
  options: WorktreeGitSessionStartOptions = {},
): Promise<WorktreeGitSession> {
  if (guard.worktreeId !== worktreeId) {
    throw new WorktreeGitSessionError('foreign-guard');
  }
  const intent = await recordWorktreeGitSessionIntent(guard);
  if (intent.kind === 'refused') {
    throw new WorktreeGitSessionError(intent.reason);
  }
  if (intent.kind === 'existing') {
    return { sessionId: intent.sessionId, sandboxId: intent.sandboxId };
  }
  const recovered = intent.replayed
    ? await findGitControlSession(guard, intent)
    : null;
  const sessionId =
    recovered ??
    (await startGitControlSession(guard, intent, options.startOnlyIf));
  return publishStartedSession(guard, intent, sessionId);
}

/**
 * Resolves an earlier start before sending a body whose deployment and owner
 * fields may have changed. A failed lookup never proves absence: its intent
 * stays as the cleanup barrier. Publication re-checks the guard, so a session
 * found after a cancellation goes to retirement rather than the live binding.
 */
async function findGitControlSession(
  guard: WorktreeJobGuard,
  intent: RecordedIntent,
): Promise<string | null> {
  return findAcceptedGitSession(
    intent.facts.coreContextAccountId,
    intent.key,
    () => assertWorktreeJobGuardHeld(guard),
  );
}

async function findAcceptedGitSession(
  accountId: string,
  key: string,
  assertGuard: () => Promise<void>,
): Promise<string | null> {
  try {
    await assertGuard();
    const recovered =
      await getCoreFacade().findAgentSessionByClientIdempotencyKey(
        accountId,
        key,
      );
    if (recovered.deleted) {
      // Core retains spent keys: keeping the intent prevents replaying this
      // tombstoned session through start on the next retry.
      throw new WorktreeGitSessionError('start-rejected');
    }
    const sessionId = sessionIdSchema.safeParse(recovered.id);
    if (!sessionId.success) {
      throw new WorktreeGitSessionError('start-unresolved');
    }
    return sessionId.data;
  } catch (error) {
    if (error instanceof WorktreeGitSessionError) throw error;
    if (error instanceof WorktreeJobGuardError) {
      throw new WorktreeGitSessionError('stale-guard', { cause: error });
    }
    if (
      error instanceof CoreApiError &&
      error.status === 404 &&
      error.code !== CORE_CONTRACT_VIOLATION
    ) {
      return null;
    }
    throw new WorktreeGitSessionError('start-unresolved', { cause: error });
  }
}

/**
 * The worktree's recorded git control session, or null. Reads the row only:
 * it never calls Core, never wakes the sandbox and never creates a session.
 */
export async function readWorktreeGitSession(
  worktreeId: number,
): Promise<WorktreeGitSession | null> {
  return readWorktreeGitSessionIds(worktreeId);
}

/**
 * The one Core dispatch. The guard, then `startOnlyIf`, then the guard again
 * are checked immediately before it; a failure before dispatch (a withheld start
 * included), or a definite Core refusal, settles the intent, and anything
 * else leaves it for the next replay.
 */
async function startGitControlSession(
  guard: WorktreeJobGuard,
  intent: RecordedIntent,
  startOnlyIf: (() => Promise<boolean>) | undefined,
): Promise<string> {
  let dispatched = false;
  let started: StartSessionResult;
  try {
    await assertWorktreeJobGuardHeld(guard);
    const config = getAgenticCoreConfig();
    const input: StartSessionInput = {
      agentDefinitionId: config.cloudAgentId,
      ...coreSessionBillingFields(intent.facts.account, intent.facts.owner),
      title: GIT_CONTROL_SESSION_TITLE,
      attachSandboxId: intent.sandboxId,
      // No egress allow-list: Core fingerprints this session-only request,
      // so mutable project settings cannot be part of an idempotent replay.
    };
    await assertWorktreeJobGuardHeld(guard);
    if (startOnlyIf !== undefined) {
      if (!(await startOnlyIf())) {
        throw new WorktreeGitSessionStartWithheldError();
      }
      // The predicate awaits Core: the lease may have moved meanwhile.
      await assertWorktreeJobGuardHeld(guard);
    }
    dispatched = true;
    started = await getCoreFacade().startAgentSession(
      intent.facts.coreContextAccountId,
      input,
      intent.key,
    );
  } catch (error) {
    if (isSessionKeyConflict(error)) {
      const recovered = await findGitControlSession(guard, intent);
      if (recovered !== null) return recovered;
      // A conflict without a readable receipt still cannot prove absence.
      // Keep the intent for reconciliation rather than settling a spent key.
      throw new WorktreeGitSessionError('start-unresolved', { cause: error });
    }
    if (!dispatched || definitivelyRejectedProvisioning(error)) {
      await releaseIntent(guard, intent.token);
    }
    if (error instanceof WorktreeJobGuardError) {
      throw new WorktreeGitSessionError('stale-guard', { cause: error });
    }
    if (!dispatched) throw error;
    throw new WorktreeGitSessionError(
      definitivelyRejectedProvisioning(error)
        ? 'start-rejected'
        : 'start-unresolved',
      { cause: error },
    );
  }
  const sessionId = sessionIdSchema.safeParse(started.agentSessionId);
  // Core answered, but not with an id we can record: the session may exist.
  if (!sessionId.success) throw new WorktreeGitSessionError('start-unresolved');
  return sessionId.data;
}

function isSessionKeyConflict(error: unknown): boolean {
  return (
    error instanceof CoreApiError &&
    error.status === 409 &&
    error.code === 'IDEMPOTENCY_KEY_CONFLICT'
  );
}

async function releaseIntent(
  guard: WorktreeJobGuard,
  token: string,
): Promise<void> {
  try {
    await releaseWorktreeGitSessionIntent(guard, token);
  } catch (error) {
    // The intent stays as a purge barrier; the next holder reuses it.
    log.warn('worktree git session intent release deferred', {
      worktreeId: guard.worktreeId,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

async function publishStartedSession(
  guard: WorktreeJobGuard,
  intent: RecordedIntent,
  sessionId: string,
): Promise<WorktreeGitSession> {
  const publication = await publishWorktreeGitSession(
    guard,
    intent.token,
    sessionId,
  );
  if (publication.kind === 'published') {
    log.info('worktree git session published', {
      worktreeId: guard.worktreeId,
      sessionId,
      sandboxId: intent.sandboxId,
    });
    return { sessionId, sandboxId: intent.sandboxId };
  }
  if (publication.kind === 'superseded') {
    return { sessionId: publication.sessionId, sandboxId: intent.sandboxId };
  }
  // The guard was lost while Core answered. The session exists and must not
  // leak: the row takes cleanup ownership, or the session is deleted here.
  const owned = await retireWorktreeGitSession(
    guard.worktreeId,
    sessionId,
    intent.token,
  );
  if (!owned) {
    await deleteUnownedSession(
      guard.worktreeId,
      intent.facts.coreContextAccountId,
      sessionId,
    );
  }
  throw new WorktreeGitSessionError('lost-race');
}

/**
 * Deletes a session no row could take for cleanup (the worktree is gone or
 * its Core purge already completed). A failed delete is recorded on the
 * purged row, reopening its purge, so it cannot hide behind `corePurgedAt`
 * (C4); only with no row left at all is it merely logged.
 */
async function deleteUnownedSession(
  worktreeId: number,
  coreContextAccountId: string,
  sessionId: string,
): Promise<void> {
  try {
    await getCoreFacade().deleteAgentSession(coreContextAccountId, sessionId);
  } catch (error) {
    const recorded = await recordLateWorktreeResourceForPurge(worktreeId, {
      sessionId,
    }).catch((): boolean => false);
    log.error('unowned worktree git session could not be deleted', {
      worktreeId,
      sessionId,
      recordedForPurge: recorded,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

// ---------------------------------------------------------------------------
// Recovery maintenance session (C3)
// ---------------------------------------------------------------------------

/**
 * Starts (or, under the same key, adopts) the maintenance session of a
 * recovery candidate: a worktree-owned Core session attached to the candidate
 * sandbox, never to a chat, that runs no turn. The recovery job restores and
 * verifies through it and the cutover makes it the worktree's git control
 * session. The caller has recorded the intent (the claim carrying `key`)
 * before this call; the recovery guard and the candidate are verified against
 * the row immediately before the dispatch. The start attaches the candidate
 * with an immediate launch (it may wake it): only the recovery job, which the
 * user explicitly asked for, calls it.
 *
 * Throws `WorktreeGitSessionError`: `stale-guard` when the guard or the
 * candidate moved (nothing was sent), `start-rejected` when Core refused
 * (nothing exists under the key), `start-unresolved` when the outcome is
 * unknown (replay the same key).
 */
export async function startWorktreeRecoverySession(
  guard: WorktreeJobGuard,
  input: {
    readonly key: string;
    readonly candidateSandboxId: string;
    readonly facts: WorktreeGitSessionStartFacts;
  },
): Promise<string> {
  const assertGuard = (): Promise<void> =>
    assertWorktreeRecoveryGuardHeld(guard, input.candidateSandboxId);
  // The durable key may already name a session even when configuration or
  // billing facts changed since the response was lost. Only an authoritative
  // missing receipt allows constructing a new request with today's facts.
  const accepted = await findAcceptedGitSession(
    input.facts.coreContextAccountId,
    input.key,
    assertGuard,
  );
  if (accepted !== null) return accepted;
  let started: StartSessionResult;
  try {
    const config = getAgenticCoreConfig();
    const request: StartSessionInput = {
      agentDefinitionId: config.cloudAgentId,
      ...coreSessionBillingFields(input.facts.account, input.facts.owner),
      title: RECOVERY_SESSION_TITLE,
      attachSandboxId: input.candidateSandboxId,
    };
    await assertGuard();
    started = await getCoreFacade().startAgentSession(
      input.facts.coreContextAccountId,
      request,
      input.key,
    );
  } catch (error) {
    if (isSessionKeyConflict(error)) {
      // Another worker can accept the key after the missing-receipt read.
      const recovered = await findAcceptedGitSession(
        input.facts.coreContextAccountId,
        input.key,
        assertGuard,
      );
      if (recovered !== null) return recovered;
    }
    if (error instanceof WorktreeJobGuardError) {
      throw new WorktreeGitSessionError('stale-guard', { cause: error });
    }
    throw new WorktreeGitSessionError(
      definitivelyRejectedProvisioning(error)
        ? 'start-rejected'
        : 'start-unresolved',
      { cause: error },
    );
  }
  const sessionId = sessionIdSchema.safeParse(started.agentSessionId);
  if (!sessionId.success) throw new WorktreeGitSessionError('start-unresolved');
  return sessionId.data;
}
