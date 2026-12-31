import { CanopyClientError } from '@canopy/core-client';
import { CanopyOutcomeUnknownError } from '@canopy/core-client/outcome';
import {
  W5AuthorityUnreachableError,
  W5RecordOverloadedError,
} from '@canopy/core-runtime/node/w5/file-store';
import { CanopyOperationError } from '@canopy/core-runtime/runtime/errors';
import type {
  CoreClaudeTerminalState,
  CoreTerminalClaudeLaunchSettleOutcome,
  CoreTerminalClaudeLaunchSettleResult,
  CoreTerminalClaudeLostReason,
  CoreTerminalClaudeLostStatus,
} from '@canopy/protocol/canopy-core';
import { daemonUnreachableReason } from '../canopy-runtime/electron-daemon-connection';
import { logMainProcessWarn } from '../lib/main-process-logging';
import {
  resolveClaudeTerminalLaunchRoute,
  settleClaudeTerminalLaunchOnDaemon,
} from './daemon-claude-terminal-launch-route';

export interface ClaudeTerminalChatTarget {
  readonly projectId: string;
  readonly worktreeId: string;
  readonly chatId: string;
}

export function usesDaemonClaudeTerminalChat(): boolean {
  return resolveClaudeTerminalLaunchRoute()() === 'daemon';
}

function isRetryable(error: unknown): boolean {
  return (
    error instanceof CanopyOutcomeUnknownError ||
    (error instanceof CanopyOperationError &&
      error.payload.kind === 'unavailable')
  );
}

const OUTAGE_KINDS: ReadonlySet<string> = new Set([
  'unavailable',
  'deadline_exceeded',
  'cancelled',
]);

const CAUSE_DEPTH = 6;

export function isDaemonOutage(error: unknown): boolean {
  let current: unknown = error;
  for (let depth = 0; depth < CAUSE_DEPTH; depth += 1) {
    if (typeof current !== 'object' || current === null) return false;
    if (daemonUnreachableReason(current) !== null) return true;
    if (
      current instanceof W5AuthorityUnreachableError ||
      current instanceof W5RecordOverloadedError
    )
      return true;
    if (
      (current instanceof CanopyClientError ||
        current instanceof CanopyOperationError) &&
      OUTAGE_KINDS.has(current.payload.kind)
    )
      return true;
    current =
      current instanceof CanopyOperationError
        ? current.runtimeCause
        : 'cause' in current
          ? current.cause
          : undefined;
  }
  return false;
}

export async function recordClaudeTerminalOutcome(
  target: ClaudeTerminalChatTarget,
  sessionKey: string,
  outcome: CoreTerminalClaudeLaunchSettleOutcome,
  signal?: AbortSignal,
): Promise<CoreTerminalClaudeLaunchSettleResult> {
  const send = async (): Promise<CoreTerminalClaudeLaunchSettleResult> => {
    const { projectId, worktreeId, chatId } = target;
    const result = await settleClaudeTerminalLaunchOnDaemon(
      {
        scope: { workspaceId: projectId, worktreeId },
        chatId,
        sessionKey,
        outcome,
      },
      {},
      signal,
    );
    if (!result) throw new Error('The terminal chat has no daemon route.');
    return result;
  };
  try {
    return await send();
  } catch (error) {
    if (signal?.aborted || !isRetryable(error)) throw error;
    return send();
  }
}

export async function endLostTerminalTurnOnDaemon(
  target: ClaudeTerminalChatTarget,
  sessionKey: string,
  turn: {
    readonly turnStartedBefore: number;
    readonly reason: CoreTerminalClaudeLostReason;
    readonly userMessageId?: string;
  },
): Promise<CoreTerminalClaudeLostStatus> {
  const { lost } = await recordClaudeTerminalOutcome(target, sessionKey, {
    kind: 'lost',
    ...turn,
  });
  if (!lost) throw new Error('core-daemon gave no answer for this terminal.');
  return lost;
}

let lastSequence = 0;

export function saveClaudeTerminalState(
  target: ClaudeTerminalChatTarget,
  state: CoreClaudeTerminalState,
): void {
  if (!usesDaemonClaudeTerminalChat()) return;
  lastSequence = Math.max(lastSequence + 1, Date.now());
  void recordClaudeTerminalOutcome(target, state.sessionKey, {
    kind: 'progress',
    sequence: lastSequence,
    state,
  }).catch((error: unknown) => {
    logMainProcessWarn(
      '[claude-terminal] Could not save the terminal state:',
      error,
    );
  });
}
