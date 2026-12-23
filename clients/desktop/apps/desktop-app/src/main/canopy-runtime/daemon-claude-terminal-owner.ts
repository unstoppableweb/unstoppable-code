import type {
  WorkerAgentHostActionRequest,
  WorkerAgentHostResult,
} from '@canopy/protocol/canopy-core';
import { redeemClaudeTerminalLaunch } from '../terminal/daemon-claude-terminal-hook-route';
import type { ClaudeTerminalSessionService } from '../integration/claude-terminal-session-service';

/*
 * Electron main's answers to a daemon-owned Claude terminal session's
 * requests (CAN-9905, `claudeTerminal.*` on `worker.agent.hostRequests`).
 * None of them decides a tool call by main's approval policy:
 * - credentials: the launch's route token, for a launch main started and
 *   vouched for, once;
 * - approval card: shows the card the daemon asked for and returns the click;
 * - Code Graph context and prompt facts: read-only text and facts;
 * - Bot mode check: Bot modes stay main's (CAN-10155), asked only for a turn
 *   they govern;
 * - hook observed: main's presentation of a hook the daemon answered.
 */

type ClaudeTerminalRequest = Extract<
  WorkerAgentHostActionRequest,
  { kind: `claudeTerminal.${string}` }
>;

async function sessions(): Promise<ClaudeTerminalSessionService> {
  const { getClaudeTerminalSessionService } =
    await import('../integration/claude-terminal-session-service');
  return getClaudeTerminalSessionService();
}

export async function answerDaemonClaudeTerminalRequest(
  request: ClaudeTerminalRequest,
  signal: AbortSignal,
): Promise<WorkerAgentHostResult> {
  switch (request.kind) {
    case 'claudeTerminal.launch.credentials': {
      const token = redeemClaudeTerminalLaunch(request);
      // Never logged; the refusal names no token.
      return token === null
        ? {
            status: 'failure',
            message: "This app didn't start that terminal launch.",
          }
        : { status: 'claudeTerminal.launch.credentials', token };
    }
    case 'claudeTerminal.approval.card':
      return {
        status: 'claudeTerminal.approval.answer',
        decision: await (
          await sessions()
        ).presentDaemonApprovalCard(request, signal),
      };
    case 'claudeTerminal.codeGraph.context': {
      const facts = await (await sessions()).daemonCodeGraphFacts(request);
      return { status: 'claudeTerminal.codeGraph.facts', ...facts };
    }
    case 'claudeTerminal.prompt.facts': {
      const facts = await (await sessions()).daemonPromptFacts(request);
      return { status: 'claudeTerminal.prompt.facts', ...facts };
    }
    case 'claudeTerminal.botMode.check':
      return {
        status: 'claudeTerminal.botMode.verdict',
        refusal: await (await sessions()).daemonBotModeCheck(request),
      };
    case 'claudeTerminal.hook.observed':
      await (await sessions()).projectDaemonHook(request);
      return { status: 'claudeTerminal.hook.projected' };
  }
}
