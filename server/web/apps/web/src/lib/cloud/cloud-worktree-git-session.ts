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

const GIT_CONTROL_SESSION_TITLE = 'Worktree git control';
const RECOVERY_SESSION_TITLE = 'Worktree recovery';

const sessionIdSchema = z.string().min(1).max(128);

export interface WorktreeGitSession {
  readonly sessionId: string;
  readonly sandboxId: string;
}

export type WorktreeGitSessionFailure =
  | WorktreeGitSessionRefusal
  | 'foreign-guard'
  | 'start-rejected'
  | 'start-unresolved'
  | 'lost-race';

export class WorktreeGitSessionError extends Error {
  readonly reason: WorktreeGitSessionFailure;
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

export class WorktreeGitSessionStartWithheldError extends Error {
  constructor() {
    super('The worktree git session start was withheld.');
    this.name = 'WorktreeGitSessionStartWithheldError';
  }
}

export interface WorktreeGitSessionStartOptions {
  readonly startOnlyIf?: () => Promise<boolean>;
}

type RecordedIntent = Extract<WorktreeGitSessionIntent, { kind: 'recorded' }>;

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

export async function readWorktreeGitSession(
  worktreeId: number,
): Promise<WorktreeGitSession | null> {
  return readWorktreeGitSessionIds(worktreeId);
}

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
    };
    await assertWorktreeJobGuardHeld(guard);
    if (startOnlyIf !== undefined) {
      if (!(await startOnlyIf())) {
        throw new WorktreeGitSessionStartWithheldError();
      }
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
