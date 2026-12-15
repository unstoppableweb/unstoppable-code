import { randomUUID } from 'node:crypto';
import {
  agentSessionRuntime,
  buildSessionKey as buildPoolSessionKey,
  requestChatTurnCancel as requestPoolChatTurnCancel,
} from '@canopy/core-runtime/node/agent/session';
import { getActiveDesktopRuntimeIfAccepting } from '../canopy-runtime/desktop-runtime';
import { logMainProcessWarn } from '../lib/main-process-logging';
import { servedTurnRunIdForChat } from './turn-worker-host';

interface StopTarget {
  readonly projectId: string;
  readonly worktreeId: string;
  readonly chatId: string;
}

/** The exact-turn Stop's key for one chat (CAN-9115). */
export function buildSessionKey(
  projectId: string,
  worktreeId: string,
  chatId: string,
): string {
  return JSON.stringify([projectId, worktreeId, chatId]);
}

function targetOf(key: string): StopTarget {
  const parsed: unknown = JSON.parse(key);
  if (!Array.isArray(parsed) || parsed.length !== 3)
    throw new Error('Not an exact-turn Stop key.');
  const parts: unknown[] = parsed;
  const [projectId, worktreeId, chatId] = parts;
  if (
    typeof projectId !== 'string' ||
    typeof worktreeId !== 'string' ||
    typeof chatId !== 'string'
  )
    throw new Error('Not an exact-turn Stop key.');
  return { projectId, worktreeId, chatId };
}

function poolKey(target: StopTarget): string {
  return buildPoolSessionKey(
    target.projectId,
    target.worktreeId,
    target.chatId,
  );
}

/** Records the Stop on the chat's live turn run, when it has one. */
function recordStop(target: StopTarget, userMessageId: string): void {
  const turnRunId = servedTurnRunIdForChat({
    workspaceId: target.projectId,
    worktreeId: target.worktreeId,
    chatId: target.chatId,
  });
  if (turnRunId === undefined) return;
  void getActiveDesktopRuntimeIfAccepting()
    ?.chatTurnRuns.control(
      turnRunId,
      { kind: 'stop', userMessageId },
      randomUUID(),
    )
    ?.catch((error: unknown) => {
      logMainProcessWarn('[turn-stop] The Stop record failed', {
        turnRunId,
        error,
      });
    });
}

/**
 * Stops the named turn now when it owns the provider turn, as the provider's
 * own owner check decides, and records the Stop on the chat's live run.
 * Synchronous: no turn starts between the check and the caller's next step.
 */
export function cancelActiveChatTurn(
  key: string,
  userMessageId: string,
): boolean {
  const target = targetOf(key);
  if (
    !agentSessionRuntime().cancelActiveChatTurn(poolKey(target), userMessageId)
  )
    return false;
  recordStop(target, userMessageId);
  return true;
}

/**
 * Stops the named turn now, or as soon as the provider marks it active; it
 * never stops another turn.
 */
export function requestChatTurnCancel(
  key: string,
  userMessageId: string,
): void {
  const target = targetOf(key);
  requestPoolChatTurnCancel(poolKey(target), userMessageId);
  recordStop(target, userMessageId);
}
