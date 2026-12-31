import { isDeepStrictEqual } from 'node:util';
import { BOT_APPROVED_TOOL_TEXT } from '@canopy/core-runtime/node/bots/app-tool-check';
import type { BotAppToolGate } from '@canopy/core-runtime/node/bots/approvals-module';
import type { ChatSecretPresenceScope } from '@canopy/core-runtime/node/agent/secrets';
import type { ApprovalMode } from '@canopy/protocol/approval-policy';
import { ambientToolRefusal } from '@canopy/protocol/bots/ambient-turn-tools';
import {
  WORKER_AGENT_BOT_APP_TOOLS,
  type BotTurnAgent,
  type BotTurnToolDefinition,
  type WorkerAgentAppToolResult,
  type WorkerAgentBotAppTool,
  type WorkerAgentBotTool,
  type WorkerAgentTurnScope,
} from '@canopy/protocol/canopy-core';
import { isBotProjectId } from '@canopy/protocol/chat-targets';
import type { DaemonBotToolRunRequest } from './agent-app-tool-requests';
import type { DaemonSecretHiding } from './agent-secret-turn-guard';
import { interfaceRequestRefused } from './agent-interface-requests';
import type { DaemonAppChat, DaemonAppChatToolSet } from './app-chat-tools';
import type { DaemonBotTurnReader } from './bots-turn-origins';
import {
  botDaemonToolOf,
  type DaemonBotOwnToolCall,
  type DaemonBotOwnToolSource,
  type DaemonBotQuestionCall,
} from './canopy-turn-bot-own-tools';
import { DAEMON_APP_TOOL_NOT_APPROVED } from './canopy-turn-interface-tools';
import {
  DAEMON_TURN_TOOL_BETWEEN_TURNS,
  type DaemonToolTurn,
  type DaemonTurnToolSession,
} from './canopy-turn-tools';

export const DAEMON_BOT_TOOL_UNKNOWN =
  'This Bot chat does not have that tool. Nothing was done.';
export const DAEMON_BOT_TOOL_ORIGIN_UNKNOWN =
  "It isn't known who started this work, so nothing was done. Send a new message to continue.";

export const DAEMON_BOT_TOOL_UNHIDDEN =
  "Saved secrets couldn't be hidden in this call, so nothing was done. Try again.";
export const DAEMON_BOT_COMMAND_SECRET =
  "This command has a saved secret in it, so it isn't watched. Use a command without the secret.";

export const DAEMON_BOT_TOOL_UNCHECKED =
  "This Bot's permissions can't be checked now, so nothing was done. Try again.";

function approvalIdOf(input: unknown): string | null {
  const id: unknown =
    typeof input === 'object' && input !== null
      ? Reflect.get(input, 'approvalId')
      : undefined;
  return typeof id === 'string' ? id : null;
}

export interface DaemonTurnBotToolPorts {
  readonly own?: {
    readonly gate: () => BotAppToolGate | undefined;
    readonly tools: DaemonBotOwnToolSource;
  };
  readonly offered: (
    scope: WorkerAgentTurnScope,
    messageId: string,
  ) => readonly BotTurnToolDefinition[];
  readonly hide?: (
    chat: ChatSecretPresenceScope,
    cwd: string,
  ) => DaemonSecretHiding;
  readonly botTurn: DaemonBotTurnReader;
  readonly startedByPerson: (
    scope: WorkerAgentTurnScope,
    messageId: string,
  ) => Promise<boolean>;
  readonly runBotTool: (
    request: DaemonBotToolRunRequest,
    signal: AbortSignal,
  ) => Promise<WorkerAgentAppToolResult>;
}

export interface DaemonBotToolSession extends Pick<
  DaemonTurnToolSession,
  'projectId' | 'worktreeId' | 'chatId' | 'active' | 'turn'
> {
  readonly harness?: BotTurnAgent;
  readonly smallImages?: () => boolean;
  readonly botToolGrants?: {
    readonly take: (
      tool: WorkerAgentBotTool,
      input: unknown,
      toolUseId: string | undefined,
      call?: { readonly toolName: string; readonly signal?: AbortSignal },
    ) => ApprovalMode | undefined | Promise<ApprovalMode | undefined>;
  };
}

export interface DaemonTurnBotTools {
  readonly list: () => readonly BotTurnToolDefinition[];
  readonly ask: (
    input: unknown,
    context: DaemonBotQuestionCall['context'],
    ask: DaemonBotQuestionCall['ask'],
  ) => Promise<WorkerAgentAppToolResult>;
  readonly execute: (
    name: string,
    input: unknown,
    context: {
      readonly toolUseId?: string;
      readonly invocationId?: string;
      readonly signal?: AbortSignal;
    },
  ) => Promise<WorkerAgentAppToolResult>;
}

export function botAppToolOf(key: string): WorkerAgentBotAppTool | undefined {
  return WORKER_AGENT_BOT_APP_TOOLS.find((tool) => tool === key);
}

export function createDaemonTurnBotTools(
  ports: DaemonTurnBotToolPorts,
  session: DaemonBotToolSession,
): DaemonTurnBotTools | undefined {
  const { projectId, worktreeId, chatId } = session;
  if (!isBotProjectId(projectId)) return undefined;
  const scope = { workspaceId: projectId, worktreeId, chatId };
  const chat = { projectId, worktreeId, chatId };
  const own = ports.own?.tools.of(session);
  const toolOf = (key: string): WorkerAgentBotTool | undefined => {
    const daemonTool = own && botDaemonToolOf(key);
    return daemonTool === undefined
      ? botAppToolOf(key)
      : own?.offers(daemonTool)
        ? daemonTool
        : undefined;
  };
  const gate = (): BotAppToolGate => {
    const bound = ports.own?.gate();
    if (!bound) throw interfaceRequestRefused(DAEMON_BOT_TOOL_UNCHECKED);
    return bound;
  };
  const current = (): DaemonToolTurn | undefined => {
    const turn = session.active() ? session.turn?.() : undefined;
    return turn?.signal.aborted ? undefined : turn;
  };
  const running = (): DaemonToolTurn => {
    const turn = current();
    if (!turn) throw interfaceRequestRefused(DAEMON_TURN_TOOL_BETWEEN_TURNS);
    return turn;
  };
  const list = (): readonly BotTurnToolDefinition[] => {
    const turn = current();
    return turn
      ? ports
          .offered(scope, turn.messageId)
          .filter(({ key }) => toolOf(key) !== undefined)
      : [];
  };
  const hidden = (input: unknown, { cwd }: DaemonToolTurn): unknown => {
    if (!ports.hide) return input;
    const kept = ports.hide(chat, cwd)(input);
    if (!kept) throw interfaceRequestRefused(DAEMON_BOT_TOOL_UNHIDDEN);
    return kept.value;
  };
  const sameTurn = (turn: DaemonToolTurn): void => {
    if (running().messageId !== turn.messageId)
      throw interfaceRequestRefused(DAEMON_TURN_TOOL_BETWEEN_TURNS);
  };
  return {
    list,
    ask: async (input, context, ask) => {
      const mayLink = async (): Promise<boolean> => {
        const held = await ports.botTurn(scope, running().messageId);
        return (
          held.unknown !== true &&
          !held.ambient &&
          list().some(({ key }) => key === 'track_work')
        );
      };
      if (!ports.own) throw interfaceRequestRefused(DAEMON_BOT_TOOL_UNKNOWN);
      return ports.own.tools.ask(chat, hidden(input, running()), {
        ask,
        context,
        mayLink,
      });
    },
    execute: async (name, given, context) => {
      const turn = running();
      const key = list().find((tool) => tool.name === name)?.key;
      const tool = key === undefined ? undefined : toolOf(key);
      if (!tool) throw interfaceRequestRefused(DAEMON_BOT_TOOL_UNKNOWN);
      const daemonTool = own && botDaemonToolOf(tool);
      const input = hidden(given, turn);
      if (tool === 'watch_command' && !isDeepStrictEqual(input, given))
        return { text: DAEMON_BOT_COMMAND_SECRET, isError: true };
      const [held, person] = await Promise.all([
        ports.botTurn(scope, turn.messageId),
        ports.startedByPerson(scope, turn.messageId),
      ]);
      if (held.unknown === true)
        throw interfaceRequestRefused(DAEMON_BOT_TOOL_ORIGIN_UNKNOWN);
      if (held.ambient) {
        const refusal = ambientToolRefusal(tool, input);
        if (refusal !== null) return { text: refusal, isError: true };
      }
      const { toolUseId } = context;
      const signal = context.signal
        ? AbortSignal.any([turn.signal, context.signal])
        : turn.signal;
      const harness = session.harness ?? 'claude';
      const ownRefusal = async (): Promise<string | null> => {
        if (!daemonTool || toolUseId === undefined) return null;
        const checked = await gate().check(
          { chat, tool: daemonTool, input, toolUseId },
          held.origins,
          signal,
        );
        return checked.refusal;
      };
      const refusal = await ownRefusal();
      if (refusal !== null) return { text: refusal, isError: true };
      const approvalMode = await session.botToolGrants?.take(
        tool,
        harness === 'claude' ? given : input,
        toolUseId,
        { toolName: name, ...(context.signal && { signal: context.signal }) },
      );
      if (approvalMode === undefined || toolUseId === undefined)
        throw interfaceRequestRefused(DAEMON_APP_TOOL_NOT_APPROVED);
      sameTurn(turn);
      const startedBy = person ? 'person' : 'other';
      const invocationId = context.invocationId ?? `claude:${toolUseId}`;
      const askApp = (
        appTool: WorkerAgentBotAppTool,
        appInput: unknown,
      ): Promise<WorkerAgentAppToolResult> =>
        ports.runBotTool(
          {
            ...chat,
            messageId: turn.messageId,
            toolUseId,
            harness,
            ...(session.smallImages?.() && { smallImages: true as const }),
            invocationId,
            approvalMode,
            startedBy,
            ambient: held.ambient,
            personInputs: person ? (held.personInputs?.slice() ?? null) : null,
            origins: held.origins,
            tool: appTool,
            input: appInput,
          },
          signal,
        );
      const ownCall: DaemonBotOwnToolCall = {
        turn,
        startedBy,
        harness,
        approvalMode,
        origins: held.origins,
        refusal: ownRefusal,
        readAppState: () => askApp('get_current_ui_state', {}),
        context: { toolUseId, signal, invocationId },
      };
      if (own && daemonTool) {
        const later = harness === 'codex' ? await ownRefusal() : null;
        if (later !== null) return { text: later, isError: true };
        sameTurn(turn);
        return own.run(daemonTool, input, ownCall);
      }
      const appTool = botAppToolOf(tool);
      if (!appTool) throw interfaceRequestRefused(DAEMON_BOT_TOOL_UNKNOWN);
      const approvalId =
        own && appTool === 'run_approved_action' ? approvalIdOf(input) : null;
      const appHidesItLater = appTool !== 'save_memory';
      const appInput = appHidesItLater ? given : input;
      if (!own || approvalId === null) return askApp(appTool, appInput);
      const claim = await gate().claim(
        { chat, approvalId, toolUseId },
        held.origins,
        signal,
      );
      if (claim.kind === 'elsewhere') return askApp(appTool, appInput);
      if (claim.kind === 'refused') return { text: claim.text, isError: true };
      const approved = botDaemonToolOf(claim.tool);
      const result =
        approved && own.offers(approved)
          ? await own.run(approved, claim.input, ownCall)
          : { text: BOT_APPROVED_TOOL_TEXT.cannotRun, isError: true };
      return result.isError === true
        ? { ...result, text: `${result.text}\n${BOT_APPROVED_TOOL_TEXT.spent}` }
        : result;
    },
  };
}

const LONGEST_TIMER_MS = 2_147_000_000;

export function createBotAppChatToolSet(options: {
  readonly toolsNamespace: string;
  readonly ports: DaemonTurnBotToolPorts;
}): DaemonAppChatToolSet {
  const { ports } = options;
  const own = ports.own?.tools;
  const toolsOf = ({
    scope,
    harness,
    turn,
    approvedBotMode,
    smallImages,
  }: DaemonAppChat): DaemonTurnBotTools | undefined =>
    createDaemonTurnBotTools(ports, {
      projectId: scope.workspaceId,
      worktreeId: scope.worktreeId,
      chatId: scope.chatId,
      harness,
      active: () => turn() !== undefined,
      turn,
      ...(approvedBotMode && { botToolGrants: { take: approvedBotMode } }),
      ...(smallImages && { smallImages }),
    });
  return {
    ...(own && {
      question: (chat, ask) => ({
        ...own.question,
        run: (input, context) => {
          const tools = toolsOf(chat);
          if (!tools) throw interfaceRequestRefused(DAEMON_BOT_TOOL_UNKNOWN);
          return tools.ask(input, context, ask);
        },
      }),
    }),
    claudeServerName: `${options.toolsNamespace}_app_advisor`,
    changesPerTurn: true,
    ledger: (scope, harness) => options.ports.own?.tools.ledger(scope, harness),
    codexLimits: {
      timeoutMs: LONGEST_TIMER_MS,
      limits: { calls: 4_096, argumentBytes: 1_048_576 },
    },
    tools: (chat) => {
      const tools = toolsOf(chat);
      if (!tools) return [];
      return tools.list().map(({ name, description, inputSchema }) => ({
        claudeName: name,
        codexName: name,
        description,
        inputSchema,
        run: (args, context) => tools.execute(name, args, context),
      }));
    },
  };
}
