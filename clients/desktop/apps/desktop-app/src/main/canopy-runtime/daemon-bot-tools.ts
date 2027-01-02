import {
  presentationChatKey,
  recordPresentationTurn,
} from '@canopy/desktop-shared/node/lib/presentation-state';
import {
  WorkerAgentAppToolResultSchema,
  type WorkerAgentAppToolResult,
  type WorkerAgentBotToolRunRequest,
} from '@canopy/protocol/canopy-core';
import {
  APP_ADVISOR_WORKTREE_ID,
  botIdForProjectId,
  isBotProjectId,
} from '@canopy/protocol/chat-targets';
import { ambientToolRefusal } from '@canopy/protocol/bots/ambient-turn-tools';
import type { daemonRunningTurnMessageId } from '../agent-actions/desktop-environment-port';
import {
  holdAmbientTurn,
  recordOrchestratorTurn,
} from '../app-advisor/ambient-turn-policy';
import type {
  AppAdvisorToolRuntime,
  AppAdvisorToolRuntimeSurfaces,
} from '../app-advisor/runtime';
import type { executeAppAdvisorTool } from '../app-advisor/tool-executor';
import {
  DAEMON_TURN_REQUEST_UNHIDDEN,
  DaemonTurnRequestUnhiddenError,
  runForDaemonTurn,
} from '../approvals/daemon-turn-requests';
import { holdStatedDaemonTurn } from '../approvals/stated-daemon-turns';
import {
  botChatSessionHasMemoryTools,
  endBotChatTurn,
  isLocalPersonBotMessage,
  recordBotChatTurnOrigin,
} from '../bots/memory-session';
import { readBotTurnPluginSelections } from '../bots/bot-settings';
import { VISUAL_PREVIEW_BUDGETS } from '../browser/visual-preview-types';
import { readPreferencesFile } from '../lib/preferences-store';
import { logMainProcessWarn } from '../lib/main-process-logging';
import {
  DAEMON_APP_TOOL_FAILED,
  DAEMON_APP_TOOL_RESULT_TOO_LARGE,
  DAEMON_APP_TOOL_TURN_OVER,
  DAEMON_APP_TOOL_TURN_UNKNOWN,
} from './daemon-app-tools';

export const DAEMON_BOT_TOOL_WRONG_CHAT =
  'This tool runs for the background service only in Bot chats.';
export const DAEMON_BOT_TOOL_NO_WINDOWS =
  "The app hasn't finished starting, so nothing was done. Try again.";

type ToolContext = NonNullable<Parameters<typeof executeAppAdvisorTool>[3]>;

export interface DaemonBotToolDeps {
  readonly runningTurn: typeof daemonRunningTurnMessageId;
  readonly surfaces: () => AppAdvisorToolRuntimeSurfaces | undefined;
  readonly runtime: (
    request: WorkerAgentBotToolRunRequest,
    surfaces: AppAdvisorToolRuntimeSurfaces,
  ) => Promise<AppAdvisorToolRuntime>;
  readonly execute: typeof executeAppAdvisorTool;
}

let windowSurfaces: AppAdvisorToolRuntimeSurfaces | undefined;

export function provideDaemonBotToolSurfaces(
  surfaces: AppAdvisorToolRuntimeSurfaces,
): void {
  windowSurfaces = surfaces;
}

const electronDeps: DaemonBotToolDeps = {
  runningTurn: async (chat) =>
    (
      await import('../agent-actions/desktop-environment-port')
    ).daemonRunningTurnMessageId(chat),
  surfaces: () => windowSurfaces,
  runtime: async (request, surfaces) => {
    const { projectId, worktreeId, chatId } = request;
    const [{ createAppAdvisorToolRuntime }, { readStoredFields }] =
      await Promise.all([
        import('../app-advisor/runtime'),
        import('../services/main-hosted-host-chat'),
      ]);
    const { stored } = await readStoredFields(
      { projectId, worktreeId, chatId },
      [
        'providerType',
        'pluginSelections',
        'deferredToolsAllowed',
        'sessionApprovalRules',
      ],
    );
    const botId = botIdForProjectId(projectId);
    const defaults =
      stored.pluginSelections || botId === null
        ? undefined
        : await readBotTurnPluginSelections(botId, await readPreferencesFile());
    return createAppAdvisorToolRuntime(
      surfaces,
      { projectId, worktreeId, chatId },
      {
        providerType: stored.providerType,
        approvalMode: request.approvalMode,
        sessionApprovalRules: [...(stored.sessionApprovalRules ?? [])],
        pluginSelections: stored.pluginSelections ?? defaults,
        deferredToolsAllowed: stored.deferredToolsAllowed !== false,
      },
    );
  },
  execute: async (...call) =>
    (await import('../app-advisor/tool-executor')).executeAppAdvisorTool(
      ...call,
    ),
};

function changesBaseBranch({
  tool,
  input,
}: Pick<WorkerAgentBotToolRunRequest, 'tool' | 'input'>): boolean {
  const action: unknown =
    typeof input === 'object' && input !== null
      ? Reflect.get(input, 'action')
      : undefined;
  return (
    tool === 'dispatch_action' &&
    typeof action === 'object' &&
    action !== null &&
    Reflect.get(action, 'type') === 'worktree.set_base_branch'
  );
}

export async function runBotToolForDaemonTurn(
  request: WorkerAgentBotToolRunRequest,
  signal: AbortSignal,
  deps: DaemonBotToolDeps = electronDeps,
): Promise<WorkerAgentAppToolResult> {
  const { projectId, worktreeId, chatId, messageId, toolUseId } = request;
  if (!isBotProjectId(projectId) || worktreeId === APP_ADVISOR_WORKTREE_ID)
    throw new Error(DAEMON_BOT_TOOL_WRONG_CHAT);
  const chat = { projectId, worktreeId, chatId };
  if (request.ambient) {
    const refusal = ambientToolRefusal(request.tool, request.input);
    if (refusal !== null) return { text: refusal, isError: true };
  }
  const surfaces = deps.surfaces();
  if (!surfaces) throw new Error(DAEMON_BOT_TOOL_NO_WINDOWS);
  const runtime = await deps.runtime(request, surfaces);
  const running = await deps.runningTurn(chat).catch(() => {
    throw new Error(DAEMON_APP_TOOL_TURN_UNKNOWN);
  });
  if (running !== messageId) throw new Error(DAEMON_APP_TOOL_TURN_OVER);
  signal.throwIfAborted();
  if (!request.ambient) recordOrchestratorTurn(chat, messageId);
  recordPresentationTurn(
    presentationChatKey({ projectId, worktreeId, chatTabId: chatId }),
    messageId,
    request.startedBy === 'person' ? 'user' : 'automation',
  );
  const local =
    request.personInputs?.every((userMessageId) =>
      isLocalPersonBotMessage({ chatId, userMessageId }),
    ) === true;
  const imageBudgetBytes = (await import('../app-advisor/codex-dynamic-tools'))
    .CODEX_DISPATCH_IMAGE_BUDGET_BYTES;
  const { advisorInterfaceTools } =
    await import('../canopy-tools/agent-chat-interface');
  signal.throwIfAborted();
  const turnOwner = Symbol();
  recordBotChatTurnOrigin(
    { projectId, chatId, localPersonTurn: local },
    turnOwner,
  );
  const releases = [
    (): void => endBotChatTurn({ projectId, chatId }, turnOwner),
    holdStatedDaemonTurn(chat, request.approvalMode, request.origins),
    ...(request.ambient ? [holdAmbientTurn(chat)] : []),
  ];
  const context: ToolContext = {
    signal,
    ...(!changesBaseBranch(request) && { toolUseId }),
    ...(botChatSessionHasMemoryTools({ projectId, chatId }) && {
      memoryTools: {
        provider:
          runtime.deferredToolsRuntime?.providerType === 'ollama'
            ? 'ollama'
            : request.harness,
      },
    }),
    invocationId: request.invocationId,
    ...(request.harness === 'codex' &&
      (request.tool === 'dispatch_action' ||
        request.tool === 'run_approved_action') && {
        imageBudgetBytes,
      }),
    ...(request.smallImages &&
      request.tool === 'dispatch_action' && {
        imageBudgetBytes: VISUAL_PREVIEW_BUDGETS.acpImageBytes,
      }),
    interfaceTools: advisorInterfaceTools(chatId),
  };
  try {
    const {
      result: { text, isError, imageDataUrl },
      unhidden,
    } = await runForDaemonTurn(chat, () =>
      deps.execute(request.tool, request.input, runtime, context),
    ).catch((error: unknown) => {
      signal.throwIfAborted();
      if (error instanceof DaemonTurnRequestUnhiddenError) throw error;
      logMainProcessWarn('[agent-owner] A Bot tool failed for a daemon turn', {
        tool: request.tool,
        error: error instanceof Error ? error.name : 'unknown',
      });
      throw new Error(DAEMON_APP_TOOL_FAILED);
    });
    const result = WorkerAgentAppToolResultSchema.safeParse({
      text: unhidden ? `${text}\n${DAEMON_TURN_REQUEST_UNHIDDEN}` : text,
      ...((isError === true || unhidden) && { isError: true }),
      ...(imageDataUrl !== undefined && { imageDataUrl }),
    });
    return (
      result.data ?? { text: DAEMON_APP_TOOL_RESULT_TOO_LARGE, isError: true }
    );
  } finally {
    for (const release of releases) release();
  }
}
