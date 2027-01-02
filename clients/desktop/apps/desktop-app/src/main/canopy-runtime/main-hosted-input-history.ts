import { performance } from 'node:perf_hooks';
import { readCodexDeliveryHistory } from '@canopy/core-runtime/node/agent/providers/codex';
import { claudeRuntime } from '@canopy/core-runtime/node/agent/providers/claude';
import type {
  MainHostedHistoryVerdict,
  WorkerAgentHostActionRequest,
} from '@canopy/protocol/canopy-core';
import { chatClaudeConfigDir } from '../lib/chat-claude-config-dir';
import { resolveWorktreeCwd } from '../lib/resolve-worktree';

type HistoryRequest = Extract<
  WorkerAgentHostActionRequest,
  { kind: 'chatTurn.mainHosted.history' }
>;
type Attempt = HistoryRequest['attempts'][number];

async function readAttempt(
  request: HistoryRequest,
  attempt: Attempt,
): Promise<MainHostedHistoryVerdict> {
  const { attemptId, target } = attempt;
  const previousRun = attempt.createdAtMs < performance.timeOrigin;
  if (attempt.provider === 'codex')
    return readCodexDeliveryHistory({
      threadId: target.sessionId,
      ...(target.turnId !== undefined && { turnId: target.turnId }),
      attemptId,
      previousRun,
    });
  const { workspaceId: projectId, worktreeId } = request.scope;
  const cwd = resolveWorktreeCwd(projectId, worktreeId, request.selectedRepoId);
  return claudeRuntime().readClaudeDeliveryHistory({
    configDir: await chatClaudeConfigDir({
      projectId,
      worktreeId,
      cwd,
      tab: { interfaceMode: request.interfaceMode },
    }),
    sessionId: target.sessionId,
    cwd,
    attemptId,
    rowId: request.messageId,
    rowAttemptCount: request.attemptCount,
    previousRun,
  });
}

export async function readMainHostedInputHistory(
  request: HistoryRequest,
  signal: AbortSignal,
): Promise<{
  status: 'chatTurn.mainHosted.history';
  messageId: string;
  attempts: { attemptId: string; verdict: MainHostedHistoryVerdict }[];
}> {
  const attempts: { attemptId: string; verdict: MainHostedHistoryVerdict }[] =
    [];
  for (const attempt of request.attempts) {
    signal.throwIfAborted();
    attempts.push({
      attemptId: attempt.attemptId,
      verdict: await readAttempt(request, attempt).catch(
        (): MainHostedHistoryVerdict => 'unreadable',
      ),
    });
  }
  return { status: request.kind, messageId: request.messageId, attempts };
}
