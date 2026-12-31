import { randomUUID } from 'node:crypto';
import type { OperationServicePort } from '@canopy/core-runtime/node/operations';
import { OperationLedgerRefusedError } from '@canopy/core-runtime/node/operations/ledger/errors';
import type { OperationRecord } from '@canopy/protocol/canopy-core';
import {
  ASK_AGAIN_MAX_MS,
  ASK_AGAIN_MIN_MS,
  pause,
  type DeferredWorktreeSetupTarget,
} from './deferred-worktree-setup';
import { logMainProcessWarn } from './main-process-logging';

export const WORKTREE_SETUP_SCRIPT_CLAIM_KIND =
  'core.worktree.create.setupScript';

type ClaimLedger = Pick<OperationServicePort, 'admit' | 'finishOrRecord'>;

interface ClaimSession {
  readonly ledger: ClaimLedger;
  readonly run: string;
  readonly taken: Set<string>;
}

let session: ClaimSession | null = null;

export function registerWorktreeSetupScriptClaims(
  ledger: ClaimLedger,
): () => void {
  const next: ClaimSession = { ledger, run: randomUUID(), taken: new Set() };
  session = next;
  return () => {
    if (session === next) session = null;
  };
}

export function worktreeSetupScriptClaimKey(
  target: DeferredWorktreeSetupTarget,
): string {
  return JSON.stringify([
    target.workspaceId,
    target.worktreeId,
    target.createdAt,
  ]);
}

function claimedByRun(operation: OperationRecord, run: string): boolean {
  const { context } = operation.origin;
  return (
    typeof context === 'object' &&
    context !== null &&
    !Array.isArray(context) &&
    context.claimedBy === run
  );
}

export function isUnconfirmedSetupScriptClaim(
  operation: OperationRecord,
): boolean {
  return (
    operation.completedAt === null &&
    session !== null &&
    !claimedByRun(operation, session.run)
  );
}

export async function closeUnconfirmedSetupScriptClaim(
  operationId: string,
): Promise<void> {
  await session?.ledger.finishOrRecord(operationId, {
    status: 'failed',
    error: {
      kind: 'unavailable',
      message: 'The app closed before it could confirm the setup script.',
      retry: { kind: 'never' },
    },
  });
}

async function claim(
  held: ClaimSession,
  target: DeferredWorktreeSetupTarget,
  key: string,
  retryMs: number,
): Promise<string | null> {
  let waitMs = retryMs;
  while (session === held) {
    try {
      const { operation } = await held.ledger.admit({
        kind: WORKTREE_SETUP_SCRIPT_CLAIM_KIND,
        status: 'running',
        receipt: {
          caller: WORKTREE_SETUP_SCRIPT_CLAIM_KIND,
          idempotencyKey: key,
          fingerprint: key,
        },
        origin: {
          kind: 'system',
          sourceId: WORKTREE_SETUP_SCRIPT_CLAIM_KIND,
          context: {
            worktreeCreatedAt: target.createdAt,
            claimedBy: held.run,
          },
        },
        owner: { kind: 'principal', id: 'local-desktop-user' },
        scope: {
          workspaceId: target.workspaceId,
          worktreeId: target.worktreeId,
        },
      });
      return claimedByRun(operation, held.run) ? operation.operationId : null;
    } catch (error) {
      logMainProcessWarn('Could not claim a worktree setup script', {
        workspaceId: target.workspaceId,
        worktreeId: target.worktreeId,
        error: error instanceof Error ? error.message : String(error),
      });
      if (error instanceof OperationLedgerRefusedError) return null;
    }
    await pause(waitMs);
    waitMs = Math.min(waitMs * 2, ASK_AGAIN_MAX_MS);
  }
  return null;
}

export async function runWorktreeSetupScriptOnce(
  target: DeferredWorktreeSetupTarget,
  run: () => Promise<void>,
  retryMs = ASK_AGAIN_MIN_MS,
): Promise<boolean> {
  const held = session;
  const key = worktreeSetupScriptClaimKey(target);
  if (held === null || held.taken.has(key)) return false;
  held.taken.add(key);
  const operationId = await claim(held, target, key, retryMs);
  if (operationId === null || session !== held) return false;
  await run();
  if (session === held)
    await held.ledger.finishOrRecord(operationId, { status: 'completed' });
  return true;
}
