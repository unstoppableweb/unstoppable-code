import {
  CLOUD_REVIEW_REFUSAL,
  LOCAL_INFORMATION_REFUSAL,
  SUBAGENT_REFUSAL,
} from '@canopy/core-runtime/node/agent/daemon-host-protocol';
import type { BotAppToolGate } from '@canopy/core-runtime/node/bots/approvals-module';
import { ambientClaudeToolRefusal } from '@canopy/protocol/bots/ambient-turn-tools';
import { BOT_DAEMON_TOOL_RULES } from '@canopy/protocol/bots/daemon-bot-tools';
import { buildInjectedToolNamesForBrand } from '@canopy/protocol/brand';
import { isBotProjectId } from '@canopy/protocol/chat-targets';
import {
  BotToolCheckParamsSchema,
  WORKER_AGENT_BOT_APP_TOOLS,
  WORKER_AGENT_BOT_DAEMON_TOOLS,
  type BotToolCheckParams,
  type CanopyAgentCustodyMode,
  type BotToolCheckResult,
  type BotTurnOrigins,
  type WorkerAgentBotAppTool,
  type WorkerAgentBotDaemonTool,
  type WorkerAgentBotTool,
  type WorkerAgentTurnScope,
} from '@canopy/protocol/canopy-core';
import type { DaemonClaudeHostTurn } from './agent-claude-host-ports';
import type { DaemonBotTurn, DaemonBotTurnReader } from './bots-turn-origins';
import { type DaemonTurnStarter, mayUseChatTools } from './chat-turn-starter';
import { outsideEventToolRefusal } from './outside-event-tools';
import type { ProjectTurnGate } from './project-turn-tools';

export const DAEMON_REFUSED_DELEGATE_TOOLS: readonly string[] = Object.freeze([
  'Agent',
  'Task',
  'SendMessage',
  'TeamCreate',
  'Workflow',
  'RunWorkflow',
  'RemoteTrigger',
]);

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

export const DAEMON_CLAUDE_BOT_ANSWERS_LATER =
  "This tool isn't available in a Bot chat, because it could start an answer later that has the person's shell variables. Use the Bot's own ScheduleWakeup, SetupWatchers or WatchCommand instead.";

const STARTS_AN_ANSWER_LATER: ReadonlySet<string> = new Set([
  'CronCreate',
  'Monitor',
]);

export const DAEMON_CLAUDE_TURN_STARTER_UNKNOWN =
  "The tool didn't run, because it isn't known who started this turn. Send a new message to continue.";

export type DaemonTurnStarterReader = (
  scope: WorkerAgentTurnScope,
  messageId: string,
) => Promise<DaemonTurnStarter>;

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
  turn: BotTurnOrigins,
) => Promise<BotToolCheckResult>;

export type DaemonBotOwnToolCheck = BotAppToolGate['check'];

export interface HeldBotTurn {
  readonly checkOwnTool?: DaemonBotOwnToolCheck;
  readonly read: () => Promise<DaemonBotTurn>;
  readonly toolPrefix: string;
  readonly ownToolsAskLater?: true;
}

const BOT_APP_TOOL_NAMES: Readonly<Record<WorkerAgentBotAppTool, string>> = {
  dispatch_action: 'DispatchAction',
  search_actions: 'SearchActions',
  get_current_ui_state: 'GetCurrentUiState',
  show_capabilities: 'ShowCapabilities',
  start_forked_agent: 'StartForkedAgent',
  run_approved_action: 'RunApprovedAction',
  run_check: 'RunCheck',
  search_deferred_tools: 'SearchDeferredTools',
  load_deferred_tools: 'LoadDeferredTools',
  get_github_pull_request_status: 'GetGitHubPullRequestStatus',
  set_auto_archive: 'SetChatAutoArchive',
  set_work_entry_auto_delete: 'SetWorkEntryAutoDelete',
  set_project_work_entry_auto_delete: 'SetProjectWorkEntryAutoDelete',
  save_memory: 'SaveMemory',
  search_memory: 'SearchMemory',
  read_memory: 'ReadMemory',
};

const botToolPrefix = (namespace: string): string =>
  buildInjectedToolNamesForBrand({ tools: { namespace } }).appAdvisor
    .claudeNamespacePrefix;

export function botAppToolNames(
  namespace: string,
): ReadonlyMap<string, WorkerAgentBotAppTool> {
  const prefix = botToolPrefix(namespace);
  return new Map(
    WORKER_AGENT_BOT_APP_TOOLS.map((tool) => [
      `${prefix}${BOT_APP_TOOL_NAMES[tool]}`,
      tool,
    ]),
  );
}

function botDaemonToolNames(
  prefix: string,
): ReadonlyMap<string, WorkerAgentBotDaemonTool> {
  return new Map(
    WORKER_AGENT_BOT_DAEMON_TOOLS.map((tool) => [
      `${prefix}${BOT_DAEMON_TOOL_RULES[tool].name}`,
      tool,
    ]),
  );
}

export function botTurnToolNames(
  namespace: string,
): ReadonlyMap<string, WorkerAgentBotTool> {
  return new Map<string, WorkerAgentBotTool>([
    ...botAppToolNames(namespace),
    ...botDaemonToolNames(botToolPrefix(namespace)),
  ]);
}

export function botTurnOf(
  options: {
    readonly botTurn?: DaemonBotTurnReader;
    readonly checkOwnBotTool?: DaemonBotOwnToolCheck;
    readonly toolsNamespace: string;
  },
  scope: WorkerAgentTurnScope,
  messageId: string,
): HeldBotTurn | undefined {
  const { botTurn, checkOwnBotTool, toolsNamespace } = options;
  if (!botTurn || !isBotProjectId(scope.workspaceId)) return undefined;
  return {
    read: () => botTurn(scope, messageId),
    toolPrefix: botToolPrefix(toolsNamespace),
    ...(checkOwnBotTool && { checkOwnTool: checkOwnBotTool }),
  };
}

export function bindClaudeBotTools(
  scope: WorkerAgentTurnScope,
  check: DaemonBotToolCheck | undefined,
  signal: AbortSignal,
  active: () => boolean,
  question: () => string | undefined,
  starter: (() => Promise<DaemonTurnStarter>) | undefined,
  custody: CanopyAgentCustodyMode,
  botTurn?: () => HeldBotTurn | undefined,
  project?: () => ProjectTurnGate | undefined,
): DaemonClaudeHostTurn['botModeToolRefusal'] {
  return async (chat, toolName, toolInput) => {
    const deny = DAEMON_CLAUDE_BOT_TOOLS_UNAVAILABLE;
    try {
      if (signal.aborted || !active()) return deny;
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
      const bot = isBotProjectId(scope.workspaceId);
      if (bot && STARTS_AN_ANSWER_LATER.has(toolName))
        return DAEMON_CLAUDE_BOT_ANSWERS_LATER;
      const own = bot ? botTurn?.() : undefined;
      const held = await own?.read();
      if (bot && (!held || signal.aborted || !active())) return deny;
      if (own && held?.ambient) {
        const refusal = ambientClaudeToolRefusal(
          toolName,
          toolInput,
          own.toolPrefix,
        );
        if (refusal !== null) return refusal;
      }
      if (question() === toolName) return null;
      if (
        own &&
        held &&
        (WORKER_AGENT_BOT_APP_TOOLS.some(
          (tool) => toolName === `${own.toolPrefix}${BOT_APP_TOOL_NAMES[tool]}`,
        ) ||
          (own.ownToolsAskLater &&
            botDaemonToolNames(own.toolPrefix).has(toolName)))
      )
        return held.unknown === true ? deny : null;
      if (
        chat.projectId !== scope.workspaceId ||
        chat.worktreeId !== scope.worktreeId ||
        chat.chatId !== scope.chatId
      )
        return deny;
      if (!held) {
        if (!starter) return deny;
        const gate = project?.();
        if (gate) {
          const { toolUseId, cwd } = chat;
          const refusal = await gate({ toolName, toolInput, toolUseId, cwd });
          return signal.aborted || !active() ? deny : refusal;
        }
        const started = await starter();
        if (signal.aborted || !active() || started === 'bot') return deny;
        if (started === 'outside_event_held') {
          const refusal = await outsideEventToolRefusal(toolName, toolInput);
          return signal.aborted || !active() ? deny : refusal;
        }
        return mayUseChatTools(started)
          ? null
          : DAEMON_CLAUDE_TURN_STARTER_UNKNOWN;
      }
      const daemonTool =
        own?.checkOwnTool && botDaemonToolNames(own.toolPrefix).get(toolName);
      if (own?.checkOwnTool && daemonTool) {
        if (held.unknown === true) return deny;
        const { refusal } = await own.checkOwnTool(
          {
            chat: {
              projectId: scope.workspaceId,
              worktreeId: scope.worktreeId,
              chatId: scope.chatId,
            },
            tool: daemonTool,
            input: toolInput,
            toolUseId: chat.toolUseId || null,
          },
          held.origins,
          signal,
        );
        return signal.aborted || !active() ? deny : refusal;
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
      const result = await check(params, signal, held.origins);
      if (signal.aborted || !active()) return deny;
      return result.refusal === null ? null : result.refusal || deny;
    } catch {
      return deny;
    }
  };
}
