import { randomUUID } from 'node:crypto';
import { stat } from 'node:fs/promises';
import { dirname } from 'node:path';
import { CanopyOutcomeUnknownError } from '@canopy/core-client/outcome';
import { MAIN_PROCESS_ID } from '../lib/main-process-id';
import { logMainProcessWarn } from '../lib/main-process-logging';
import type { PlanInputLedger } from './claude-terminal-plan-delivery';
import {
  isDaemonOutage,
  usesDaemonClaudeTerminalChat,
} from './daemon-claude-terminal-chat-record';

export const TERMINAL_PLAN_REVISION = 2;

const SWEEP_ID = 'main-process-start';
const SWEEP_WAIT_MS = 2_000;
const FIRST_RETRY_MS = 1_000;
const LAST_RETRY_MS = 60_000;

export interface PlanWorktree {
  readonly projectId: string;
  readonly worktreeId: string;
}

export const gaveNoAnswer = (error: unknown): boolean =>
  error instanceof CanopyOutcomeUnknownError || isDaemonOutage(error);

const sweeps = new Map<
  string,
  { readonly leaseId: string; readonly waited: Promise<void> }
>();

let connected: PlanInputLedger | undefined;

function sweepLease(ledger: PlanInputLedger): string | undefined {
  return usesDaemonClaudeTerminalChat() &&
    ledger.schemaRevision() >= TERMINAL_PLAN_REVISION
    ? ledger.leaseId()
    : undefined;
}

const pause = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(resolve, ms).unref?.();
  });

async function ask(
  { projectId, worktreeId }: PlanWorktree,
  ledger: PlanInputLedger,
  leaseId: string,
  onFirstAnswer: () => void,
): Promise<void> {
  for (
    let delay = FIRST_RETRY_MS;
    ledger.leaseId() === leaseId;
    delay = Math.min(delay * 2, LAST_RETRY_MS)
  ) {
    try {
      await ledger.send({
        scope: { projectId, worktreeId },
        chatId: SWEEP_ID,
        inputId: SWEEP_ID,
        mutationId: `plan-terminal-sweep:${randomUUID()}`,
        mainProcessId: MAIN_PROCESS_ID,
        input: { action: 'cancel', attemptId: SWEEP_ID },
      });
      return;
    } catch (error) {
      if (!gaveNoAnswer(error)) {
        logMainProcessWarn(
          '[claude-terminal] core-daemon refused to end the plans an earlier app run left:',
          error,
        );
        return;
      }
    } finally {
      onFirstAnswer();
    }
    await pause(delay);
  }
}

export async function sweepPlanRows(
  { projectId, worktreeId }: PlanWorktree,
  ledger: PlanInputLedger | undefined = connected,
): Promise<void> {
  const leaseId = ledger && sweepLease(ledger);
  if (!ledger || leaseId === undefined) return;
  const key = JSON.stringify([projectId, worktreeId]);
  let sweep = sweeps.get(key);
  if (sweep?.leaseId !== leaseId) {
    const waited = new Promise<void>((resolve) => {
      void pause(SWEEP_WAIT_MS).then(resolve);
      void ask({ projectId, worktreeId }, ledger, leaseId, resolve);
    });
    sweep = { leaseId, waited };
    sweeps.set(key, sweep);
  }
  await sweep.waited;
}

async function hadClaudeTerminal({
  projectId,
  worktreeId,
}: PlanWorktree): Promise<boolean> {
  const { getClaudeTerminalRuntimeDir } = await import('../lib/paths');
  try {
    await stat(
      dirname(getClaudeTerminalRuntimeDir(projectId, worktreeId, SWEEP_ID)),
    );
    return true;
  } catch {
    return false;
  }
}

export async function planLeaseStarted(ledger: PlanInputLedger): Promise<void> {
  connected = ledger;
  const leaseId = sweepLease(ledger);
  if (leaseId === undefined) return;
  try {
    const { listDaemonChatScopes } =
      await import('../canopy-runtime/daemon-chat-commits');
    for (const { workspaceId, worktreeId } of await listDaemonChatScopes()) {
      if (ledger.leaseId() !== leaseId) return;
      const worktree = { projectId: workspaceId, worktreeId };
      if (await hadClaudeTerminal(worktree))
        await sweepPlanRows(worktree, ledger);
    }
  } catch (error) {
    logMainProcessWarn(
      '[claude-terminal] Could not list the chats an earlier app run may have left plans in:',
      error,
    );
  }
}
