import {
  isWorkerAgentEditorAppTool,
  WorkerAgentAppToolResultSchema,
  type BotTurnOrigins,
  type WorkerAgentAppToolResult,
  type WorkerAgentAppToolRunRequest,
} from '@canopy/protocol/canopy-core';
import {
  COWORK_HOME_WORKTREE_ID,
  isReservedProjectId,
  isWorkflowAssistantScopeId,
  PIPELINE_EDITOR_PROJECT_ID,
} from '@canopy/protocol/chat-targets';
import type { daemonRunningTurnMessageId } from '../agent-actions/desktop-environment-port';
import type { AgentInterfacePort } from '../agents/agent-interface-port';
import {
  DAEMON_TURN_REQUEST_UNHIDDEN,
  DaemonTurnRequestUnhiddenError,
  runForDaemonTurn,
} from '../approvals/daemon-turn-requests';
import { runsOutsideAgentAsTyped } from './outside-agent-sends';
import { holdStatedDaemonTurn } from '../approvals/stated-daemon-turns';
import type { daemonChatTurnOrigins } from '../bots/bot-mode-origins';
import type {
  executeCanopyInjectedTool,
  CanopyInjectedToolRuntime,
} from '../canopy-tools/core';
import { isAskUserDismissal } from '../lib/ask-user-outcomes';
import { logMainProcessWarn } from '../lib/main-process-logging';
import type { runEditorToolForDaemonTurn } from '../pipeline-editor/daemon-editor-tools';
import { getWorkspaceType } from '../lib/workspace-registry';
import {
  joinDaemonTurnApprovals,
  readDaemonTurnAuthority,
} from './daemon-app-tool-approvals';

export const DAEMON_APP_TOOL_TURN_OVER =
  'The turn that called this tool is over, so nothing was done.';
export const DAEMON_APP_TOOL_TURN_UNKNOWN =
  "The app couldn't check that this turn is still running, so nothing was done. Try again.";
export const DAEMON_APP_TOOL_LIMITS_UNKNOWN =
  "The app couldn't verify this turn's Bot limits, so nothing was done.";
export const DAEMON_APP_TOOL_WRONG_CHAT =
  'This tool runs for the background service only in Code worktree and Cowork chats.';
export const DAEMON_EDITOR_TOOL_WRONG_CHAT =
  "The workflow editor's tools run only in a workflow's own assistant chat.";
export const DAEMON_APP_TOOL_NEEDS_WORKTREE =
  'Starting a branched agent requires a Code worktree chat. Nothing was done.';
export const DAEMON_APP_TOOL_BASE_BRANCH_NEEDS_WORKTREE =
  'Changing the base branch requires a Code worktree chat. Nothing was done.';
export const DAEMON_APP_TOOL_CANNOT_ASK =
  "The base branch was not changed. The worktree has an open pull request, so a person has to decide whether its base changes too, and the app couldn't ask them. Tell the person to open this chat in the app, then try again.";
export const DAEMON_APP_TOOL_PROJECT_UNKNOWN =
  "The app hasn't loaded this chat's project yet, so nothing was done. Try again.";
export const DAEMON_APP_TOOL_FAILED =
  'The app hit an error while it ran this tool, so it may have taken effect. Check before you try again.';
export const DAEMON_APP_TOOL_RESULT_TOO_LARGE =
  'The tool ran, but its result is too large to return. Check what it did before you try again.';

const QUESTION_LIMIT_MS = 540_000;

export interface DaemonAppToolDeps {
  readonly runningTurn: typeof daemonRunningTurnMessageId;
  readonly chatOrigins: typeof daemonChatTurnOrigins;
  readonly execute: typeof executeCanopyInjectedTool;
  readonly runEditorTool: typeof runEditorToolForDaemonTurn;
  readonly projectType: typeof getWorkspaceType;
  readonly readAuthority: typeof readDaemonTurnAuthority;
  readonly interfacePort: () => Promise<
    Pick<AgentInterfacePort, 'worktreeActionRuntime' | 'broker'>
  >;
}

const electronDeps: DaemonAppToolDeps = {
  chatOrigins: async (chat) =>
    (await import('../bots/bot-mode-origins')).daemonChatTurnOrigins(chat),
  runningTurn: async (chat) =>
    (
      await import('../agent-actions/desktop-environment-port')
    ).daemonRunningTurnMessageId(chat),
  execute: async (...call) =>
    (await import('../canopy-tools/core')).executeCanopyInjectedTool(...call),
  runEditorTool: async (...call) =>
    (
      await import('../pipeline-editor/daemon-editor-tools')
    ).runEditorToolForDaemonTurn(...call),
  projectType: getWorkspaceType,
  readAuthority: readDaemonTurnAuthority,
  interfacePort: async () => {
    const [{ windowAgentInterfacePort }, { getMainWindow }] = await Promise.all(
      [
        import('../agent-host-adapters/window-agent-interface-port'),
        import('../lib/main-window-focus'),
      ],
    );
    return windowAgentInterfacePort(getMainWindow);
  },
};

function agentAskingAs(toolUseId: string): {
  readonly providerType?: 'claude' | 'codex';
} {
  if (toolUseId.startsWith('codex-')) return { providerType: 'codex' };
  return toolUseId.startsWith('toolu_') ? { providerType: 'claude' } : {};
}

function runtimeOf(
  request: WorkerAgentAppToolRunRequest,
  signal: AbortSignal,
  port: Pick<AgentInterfacePort, 'worktreeActionRuntime' | 'broker'>,
  cowork: boolean,
  asTyped: boolean,
  cannotAsk: () => void,
): CanopyInjectedToolRuntime {
  const { projectId, worktreeId, chatId, messageId, toolUseId } = request;
  const { cwd, repoId, tool } = request;
  const chat = { projectId, worktreeId, chatId, chatTurn: true };
  return {
    requestUserAnswers: async (questions) => {
      try {
        if (tool !== 'set_base_branch')
          throw new Error(
            "Questions can't be asked from this tool in this chat.",
          );
        return await port.broker.requestUserAnswers({
          sessionKey: `daemon-app-tools:${chatId}:${messageId}`,
          projectId,
          worktreeId,
          chatId,
          questions,
          toolUseId,
          ...agentAskingAs(toolUseId),
          askUserTimeoutMs: QUESTION_LIMIT_MS,
          signal,
          personOnly: true,
          daemonTurnMessageId: messageId,
        });
      } catch (error) {
        if (!isAskUserDismissal(error)) cannotAsk();
        throw error;
      }
    },
    loadScriptOutput: () =>
      Promise.reject(new Error('This tool is unavailable in this session.')),
    ...(tool !== 'show_capabilities' && {
      worktreeActionRuntime: port.worktreeActionRuntime({
        projectId,
        worktreeId,
        chatId,
        cwd,
        signal,
        mayOpenExternal: () => request.startedBy === 'person' || asTyped,
        ...(repoId !== undefined && { repoId }),
        ...(cowork && { executionScope: 'directory' as const }),
        ...(tool === 'dispatch_action' &&
          request.republishAutomationId !== undefined && {
            automationRun: { automationId: request.republishAutomationId },
          }),
      }),
    }),
    ...((tool === 'dispatch_action' ||
      tool === 'set_work_entry_auto_delete') && {
      worktreeWatcherRuntime: chat,
    }),
    botModeChat: chat,
  };
}

export async function runAppToolForDaemonTurn(
  request: WorkerAgentAppToolRunRequest,
  signal: AbortSignal,
  deps: DaemonAppToolDeps = electronDeps,
): Promise<WorkerAgentAppToolResult> {
  const { projectId, worktreeId, chatId, messageId, toolUseId } = request;
  const { tool, input } = request;
  let run: () => ReturnType<typeof executeCanopyInjectedTool>;
  let joinApprovals: (() => Promise<() => void>) | undefined;
  let unasked = false;
  if (isWorkerAgentEditorAppTool(tool)) {
    if (
      projectId !== PIPELINE_EDITOR_PROJECT_ID ||
      !isWorkflowAssistantScopeId(worktreeId)
    )
      throw new Error(DAEMON_EDITOR_TOOL_WRONG_CHAT);
    run = (): ReturnType<typeof run> =>
      deps.runEditorTool({ ...request, tool }, signal);
  } else {
    if (
      isReservedProjectId(projectId) ||
      projectId === PIPELINE_EDITOR_PROJECT_ID ||
      worktreeId === COWORK_HOME_WORKTREE_ID
    )
      throw new Error(DAEMON_APP_TOOL_WRONG_CHAT);
    const projectType = deps.projectType(projectId);
    if (projectType === null) throw new Error(DAEMON_APP_TOOL_PROJECT_UNKNOWN);
    const cowork = projectType === 'cowork';
    if (cowork && tool === 'start_branched_agent')
      throw new Error(DAEMON_APP_TOOL_NEEDS_WORKTREE);
    if (cowork && tool === 'set_base_branch')
      throw new Error(DAEMON_APP_TOOL_BASE_BRANCH_NEEDS_WORKTREE);
    const port = await deps.interfacePort();
    const asTyped =
      request.startedBy === 'other' &&
      request.origins === undefined &&
      request.botModeOrigins === undefined &&
      request.starterUnrecorded === undefined &&
      runsOutsideAgentAsTyped({ projectId, worktreeId, chatId }, messageId);
    if (tool === 'dispatch_action')
      joinApprovals = (): ReturnType<typeof joinDaemonTurnApprovals> =>
        joinDaemonTurnApprovals(
          request,
          signal,
          port.broker,
          deps.readAuthority,
        );
    run = (): ReturnType<typeof run> =>
      deps.execute(
        tool,
        input,
        runtimeOf(request, signal, port, cowork, asTyped, () => {
          unasked = true;
        }),
        { toolUseId, toolUseIdStable: true, signal },
      );
  }
  const chat = { projectId, worktreeId, chatId };
  if (
    request.starterUnrecorded &&
    (isWorkerAgentEditorAppTool(tool) ||
      request.origins !== undefined ||
      request.botModeOrigins !== undefined ||
      request.startedBy !== 'other')
  )
    throw new Error(DAEMON_APP_TOOL_LIMITS_UNKNOWN);
  const origins: BotTurnOrigins | undefined = request.starterUnrecorded
    ? { kind: 'set', origins: [] }
    : (request.origins ??
      (request.botModeOrigins ? undefined : await deps.chatOrigins(chat)));
  const limited = origins?.kind === 'set' && origins.origins.length > 0;
  if (
    request.origins &&
    (isWorkerAgentEditorAppTool(tool) ||
      !limited ||
      request.startedBy !== 'other')
  )
    throw new Error(DAEMON_APP_TOOL_LIMITS_UNKNOWN);
  const running = await deps.runningTurn(chat).catch(() => {
    throw new Error(DAEMON_APP_TOOL_TURN_UNKNOWN);
  });
  if (running !== messageId) throw new Error(DAEMON_APP_TOOL_TURN_OVER);
  signal.throwIfAborted();
  const release = holdStatedDaemonTurn(
    chat,
    request.approvalMode,
    origins,
    request.startedBy,
  );
  let leaveApprovals = (): void => undefined;
  try {
    if (joinApprovals)
      leaveApprovals = await joinApprovals().catch(() => {
        signal.throwIfAborted();
        throw new Error(DAEMON_APP_TOOL_TURN_UNKNOWN);
      });
    const {
      result: { text, isError, imageDataUrl },
      unhidden,
    } = await runForDaemonTurn(chat, run, request.cwd).catch(
      (error: unknown) => {
        signal.throwIfAborted();
        if (error instanceof DaemonTurnRequestUnhiddenError) throw error;
        logMainProcessWarn('[agent-owner] A tool failed for a daemon turn', {
          tool: request.tool,
          error: error instanceof Error ? error.name : 'unknown',
        });
        throw new Error(DAEMON_APP_TOOL_FAILED);
      },
    );
    if (tool === 'set_base_branch' && unasked && !unhidden && isError === true)
      return { text: DAEMON_APP_TOOL_CANNOT_ASK, isError: true };
    const result = WorkerAgentAppToolResultSchema.safeParse({
      text: unhidden ? `${text}\n${DAEMON_TURN_REQUEST_UNHIDDEN}` : text,
      ...((isError === true || unhidden) && { isError: true }),
      ...(imageDataUrl !== undefined && { imageDataUrl }),
    });
    return (
      result.data ?? { text: DAEMON_APP_TOOL_RESULT_TOO_LARGE, isError: true }
    );
  } finally {
    leaveApprovals();
    release();
  }
}
