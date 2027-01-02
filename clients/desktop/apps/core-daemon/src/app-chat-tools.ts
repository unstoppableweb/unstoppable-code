import { CanopyOperationError } from '@canopy/core-runtime';
import {
  appChatSurfaceOf,
  type WorkerTurnSurface,
} from '@canopy/core-runtime/node/agent/worker-turn-surface';
import type { InProcessDaemonAgentHostOptions } from './agent-host-in-process';
import type {
  CanopyToolServerRouteTool,
  RequestUserAnswers,
} from './canopy-tool-server';
import { interfaceRequestRefused } from './agent-interface-requests';
import type { ApprovalMode } from '@canopy/protocol/approval-policy';
import type {
  BotTurnAgent,
  WorkerAgentAppTool,
  WorkerAgentBotTool,
  WorkerAgentTurnScope,
} from '@canopy/protocol/canopy-core';
import { isApprovalModeDowngrade } from './agent-turn-approval-mode';
import { DAEMON_APP_TOOL_NOT_APPROVED } from './canopy-turn-interface-tools';
import type { DaemonTurnLedgerTools } from './canopy-turn-tools';

export interface DaemonAppChatTurn {
  readonly messageId: string;
  readonly signal: AbortSignal;
  readonly cwd: string;
  readonly turnRunId?: string;
}

export interface DaemonAppChat {
  readonly scope: WorkerAgentTurnScope;
  readonly harness: BotTurnAgent;
  readonly turn: () => DaemonAppChatTurn | undefined;
  readonly smallImages?: () => boolean;
  readonly approvedMode: (
    tool: WorkerAgentAppTool,
    input: unknown,
    toolUseId: string | undefined,
  ) => Promise<ApprovalMode | undefined>;
  readonly approvedBotMode?: (
    tool: WorkerAgentBotTool,
    input: unknown,
    toolUseId: string | undefined,
    call?: { readonly toolName: string; readonly signal?: AbortSignal },
  ) => Promise<ApprovalMode | undefined>;
}

export interface DaemonAppChatTool {
  readonly claudeName: string;
  readonly codexName: string;
  readonly description: string;
  readonly inputSchema: unknown;
  readonly run: CanopyToolServerRouteTool['run'];
}

type CodexHostTools = NonNullable<
  Awaited<
    ReturnType<NonNullable<InProcessDaemonAgentHostOptions['codexHostTools']>>
  >
>;

export interface DaemonAppChatToolSet {
  readonly claudeServerName: string;
  readonly changesPerTurn?: true;
  readonly codexLimits?: Pick<CodexHostTools, 'timeoutMs' | 'limits'>;
  tools(chat: DaemonAppChat): readonly DaemonAppChatTool[];
  question?(chat: DaemonAppChat, ask: RequestUserAnswers): DaemonAppChatTool;
  ledger?(
    scope: WorkerAgentTurnScope,
    harness: 'claude' | 'codex',
  ): DaemonTurnLedgerTools | undefined;
}

export type DaemonAppChatToolSets = Readonly<
  Partial<Record<WorkerTurnSurface, DaemonAppChatToolSet>>
>;

export function appChatToolSetOf(
  sets: DaemonAppChatToolSets | undefined,
  scope: Pick<WorkerAgentTurnScope, 'workspaceId' | 'worktreeId'>,
): DaemonAppChatToolSet | undefined {
  const surface = appChatSurfaceOf(scope);
  return surface === null ? undefined : sets?.[surface];
}

export function claudeRouteTools(
  tools: readonly DaemonAppChatTool[],
): readonly CanopyToolServerRouteTool[] {
  return tools.map((tool) => ({
    name: tool.claudeName,
    description: tool.description,
    inputSchema: tool.inputSchema,
    run: (args, context) => tool.run(args, context),
  }));
}

type ToolResult = Awaited<ReturnType<DaemonAppChatTool['run']>>;

const failedCall = (error: unknown): ToolResult => ({
  isError: true,
  text:
    error instanceof CanopyOperationError
      ? error.payload.message
      : 'This tool failed. Continue without it, or try again.',
});

const CODEX_APP_CHAT_TOOL_TIMEOUT_MS = 630_000;

export function createCodexAppChatTools(
  sets: DaemonAppChatToolSets,
  storedMode: (
    scope: WorkerAgentTurnScope,
  ) => Promise<ApprovalMode | undefined>,
): NonNullable<InProcessDaemonAgentHostOptions['codexHostTools']> {
  return async (
    { turnRunId, scope, launch, cwd, requestUserAnswers, approveTool },
    signal,
  ) => {
    const set = appChatToolSetOf(sets, scope);
    if (!set || !launch) return null;
    const { messageId } = launch.prompt;
    const ledger = set.ledger?.(scope, 'codex');
    const feed = ledger?.mayExpose()
      ? await ledger.open({
          readSettings: () => ({
            model: launch.model.selectedModelId,
            thinkingEffort: launch.model.thinkingLevel,
            planMode: launch.mode.planMode === true,
          }),
        })
      : null;
    const inputPrefix = await feed?.assignmentHint();
    const approve = async (
      toolName: string | undefined,
      input: unknown,
      toolUseId: string | undefined,
      callSignal = signal,
    ): Promise<ApprovalMode | undefined> => {
      if (!approveTool || !toolName || toolUseId === undefined)
        return undefined;
      const answer = await approveTool(
        { toolName, input, toolUseId },
        callSignal,
      );
      if (answer.mode === undefined && answer.message !== undefined)
        throw interfaceRequestRefused(answer.message);
      return answer.mode;
    };
    const ownMode = async (): Promise<ApprovalMode> => {
      const stored = (await storedMode(scope)) ?? 'ask';
      const { mode } = launch.approval;
      return isApprovalModeDowngrade(mode, stored) ? stored : mode;
    };
    const chat: DaemonAppChat = {
      scope,
      harness: 'codex',
      turn: () =>
        signal.aborted ? undefined : { messageId, signal, cwd, turnRunId },
      approvedMode: ownMode,
      approvedBotMode: (tool, input, toolUseId, call) =>
        tool === 'watch_command'
          ? ownMode()
          : approve(call?.toolName, input, toolUseId, call?.signal),
    };
    const question =
      requestUserAnswers && set.question?.(chat, requestUserAnswers);
    const tools = [
      ...set.tools(chat),
      ...(question
        ? [
            {
              ...question,
              run: async (
                input,
                context,
              ): ReturnType<DaemonAppChatTool['run']> => {
                const { toolUseId, signal: callSignal } = context;
                const mode = await approve(
                  question.codexName,
                  input,
                  toolUseId,
                  callSignal,
                );
                if (mode === undefined)
                  throw interfaceRequestRefused(DAEMON_APP_TOOL_NOT_APPROVED);
                return question.run(input, context);
              },
            } satisfies DaemonAppChatTool,
          ]
        : []),
    ];
    const byName = new Map(tools.map((tool) => [tool.codexName, tool]));
    return {
      ...(feed && {
        instructions: feed.systemPrompt(),
        ...(ledger?.planModeInstructions !== undefined && {
          planModeInstructions: ledger.planModeInstructions,
        }),
        ...(inputPrefix !== undefined && { inputPrefix }),
      }),
      tools: tools.map(({ codexName, description, inputSchema }) => ({
        type: 'function' as const,
        name: codexName,
        description,
        inputSchema,
        deferLoading: false as const,
      })),
      timeoutMs: CODEX_APP_CHAT_TOOL_TIMEOUT_MS,
      ...set.codexLimits,
      call: async (call, callSignal) => {
        const tool = byName.get(call.tool);
        const result = tool
          ? await tool
              .run(call.arguments, {
                toolUseId: `codex-${call.callId}`,
                codexCallId: call.callId,
                invocationId: `codex:${call.threadId}:${call.turnId}:${call.callId}`,
                signal: AbortSignal.any([signal, callSignal]),
              })
              .catch((error: unknown) => failedCall(error))
          : { text: `Unsupported tool: ${call.tool}`, isError: true };
        return {
          contentItems: [
            { type: 'inputText', text: result.text },
            ...(result.imageDataUrl
              ? [{ type: 'inputImage' as const, imageUrl: result.imageDataUrl }]
              : []),
          ],
          success: result.isError !== true,
        };
      },
    };
  };
}
