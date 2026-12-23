import {
  CLOUD_REVIEW_REFUSAL,
  LOCAL_INFORMATION_REFUSAL,
  SUBAGENT_REFUSAL,
} from '@canopy/core-runtime/node/agent/daemon-host-protocol';
import { isBotProjectId } from '@canopy/protocol/chat-targets';
import {
  BotToolCheckParamsSchema,
  type BotToolCheckParams,
  type CanopyAgentCustodyMode,
  type BotToolCheckResult,
  type WorkerAgentTurnScope,
} from '@canopy/protocol/canopy-core';
import type { DaemonClaudeHostTurn } from './agent-claude-host-ports';
import type { DaemonTurnStarter } from './chat-turn-starter';

export const DAEMON_REFUSED_DELEGATE_TOOLS: readonly string[] = Object.freeze([
  'Agent',
  'Task',
  'SendMessage',
  'TeamCreate',
  'Workflow',
  'RunWorkflow',
  'RemoteTrigger',
]);

// The CLI can handle a slash command directly, without invoking a tool.
export function serviceCommandRefusal(
  text: string,
  custody: CanopyAgentCustodyMode,
): string | null {
  if (custody !== 'daemon') return null;
  if (
    /^\s*\/(?:insights|team-onboarding|auto-mode-setup|send-to-project)(?:\s|$)/i.test(
      text,
    )
  )
    return LOCAL_INFORMATION_REFUSAL;
  if (
    /^\s*\/(?:ultrareview|(?:code-review|review)\s+ultra)(?:\s|$)/i.test(text)
  )
    return CLOUD_REVIEW_REFUSAL;
  // Neither session loads user or project skills. Plugin names stay qualified.
  if (/^\s*\/(?:code-review|review)(?:\s|$)/i.test(text))
    return SUBAGENT_REFUSAL;
  return null;
}

function isReviewSkill(input: unknown): boolean {
  return (
    typeof input === 'object' &&
    input !== null &&
    'skill' in input &&
    typeof input.skill === 'string' &&
    /^\/?(?:code-review|review)$/i.test(input.skill.trim())
  );
}

export const DAEMON_CLAUDE_BOT_TOOLS_UNAVAILABLE =
  'This Bot chat cannot use tools on the daemon agent host.';

export const DAEMON_CLAUDE_TURN_STARTER_UNKNOWN =
  "This turn cannot use tools on the daemon agent host, because it isn't known who started it.";

/** Reads who started a turn of a chat outside a Bot's project. */
export type DaemonTurnStarterReader = (
  scope: WorkerAgentTurnScope,
  messageId: string,
) => Promise<DaemonTurnStarter>;

/**
 * The starter read of one turn (CAN-10760 R7a). None without an approval
 * port: nothing behind the gate would check the tool, so it stays shut.
 */
export function ordinaryTurnStarter(
  options: {
    readonly approvals?: unknown;
    readonly turnStarter?: DaemonTurnStarterReader;
  },
  scope: WorkerAgentTurnScope,
  messageId: string,
): (() => Promise<DaemonTurnStarter>) | undefined {
  const { approvals, turnStarter } = options;
  return approvals && turnStarter
    ? (): Promise<DaemonTurnStarter> => turnStarter(scope, messageId)
    : undefined;
}

export type DaemonBotToolCheck = (
  params: BotToolCheckParams,
  signal: AbortSignal,
) => Promise<BotToolCheckResult>;

// A bound question is still the only tool served by the daemon's Canopy
// route. A Bot mode allow does not replace the ordinary approval broker.
//
// Outside a Bot's project, `starter` says whose turn it is (CAN-10760 R7a). An
// ordinary one passes here with no answer of its own: the approval check that
// follows decides the tool. A turn a Bot started keeps the refusal, and one
// whose starter is not known is refused.
export function bindClaudeBotTools(
  scope: WorkerAgentTurnScope,
  check: DaemonBotToolCheck | undefined,
  signal: AbortSignal,
  active: () => boolean,
  question: () => string | undefined,
  starter: (() => Promise<DaemonTurnStarter>) | undefined,
  custody: CanopyAgentCustodyMode,
): DaemonClaudeHostTurn['botModeToolRefusal'] {
  return async (chat, toolName, toolInput) => {
    const deny = DAEMON_CLAUDE_BOT_TOOLS_UNAVAILABLE;
    try {
      if (signal.aborted || !active()) return deny;
      // Native tools bypass managed delegation. Neither a Bot grant nor an
      // ordinary approval can authorize a child on the service's own login.
      if (
        custody === 'daemon' &&
        (DAEMON_REFUSED_DELEGATE_TOOLS.includes(toolName) ||
          (toolName === 'Skill' && isReviewSkill(toolInput)))
      )
        return SUBAGENT_REFUSAL;
      if (
        (toolName === 'CronCreate' || toolName === 'ScheduleWakeup') &&
        typeof toolInput === 'object' &&
        toolInput !== null &&
        'prompt' in toolInput &&
        typeof toolInput.prompt === 'string'
      ) {
        const refusal = serviceCommandRefusal(toolInput.prompt, custody);
        if (refusal) return refusal;
      }
      if (question() === toolName) return null;
      if (
        chat.projectId !== scope.workspaceId ||
        chat.worktreeId !== scope.worktreeId ||
        chat.chatId !== scope.chatId
      )
        return deny;
      if (!isBotProjectId(scope.workspaceId)) {
        if (!starter) return deny;
        const started = await starter();
        if (signal.aborted || !active() || started === 'bot') return deny;
        return started === 'ordinary'
          ? null
          : DAEMON_CLAUDE_TURN_STARTER_UNKNOWN;
      }
      if (!check) return deny;
      const params = BotToolCheckParamsSchema.parse({
        chat: {
          projectId: scope.workspaceId,
          worktreeId: scope.worktreeId,
          chatId: scope.chatId,
        },
        toolName,
        toolInput,
        toolUseId: chat.toolUseId || null,
      });
      const result = await check(params, signal);
      if (signal.aborted || !active()) return deny;
      return result.refusal === null ? null : result.refusal || deny;
    } catch {
      return deny;
    }
  };
}
