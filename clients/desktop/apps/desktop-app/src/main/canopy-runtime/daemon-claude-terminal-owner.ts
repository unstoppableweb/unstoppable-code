import type {
  WorkerAgentHostActionRequest,
  WorkerAgentHostResult,
} from '@canopy/protocol/canopy-core';
import { redeemClaudeTerminalLaunch } from '../terminal/daemon-claude-terminal-hook-route';
import type { ClaudeTerminalSessionService } from '../integration/claude-terminal-session-service';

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
