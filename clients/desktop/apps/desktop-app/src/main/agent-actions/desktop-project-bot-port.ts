import {
  AgentPortError,
  BOT_ACTION_TYPES,
  type AgentActionCall,
  type AgentActionResponse,
  type AgentJson,
  type AgentProjectBotPort,
  type BotAction,
  type ProjectAction,
} from '@canopy/agent-actions';
import type {
  AcceptedInputReceipt,
  AgentSendRefusalCode,
  CreatedTaskChatReceipt,
  SteeredInputReceipt,
} from '@canopy/desktop-shared/lib/chat-send-actions';
import type { CanopyInjectedToolRuntime } from '../canopy-tools/core';
import type { ProjectDiscoveryCaller } from '../project-discovery';
import type {
  AgentChatSendContext,
  AgentSendAdmission,
  TrustedSendCaller,
} from '../agent-messaging/send-orchestration';
import type { PipelineSenderSource } from '../agent-messaging/sender-context';
import type { PipelineTrustedCaller } from '../agent-messaging/pipeline-caller';
import type { DesktopEnvironmentPort } from './desktop-environment-port';
import type { ChatSendAdmissionTab } from '../services/chat-send-admission';
import { worktreeWatcherChatTurn } from './desktop-watcher-port';

type DesktopAgentActionCall = AgentActionCall<CanopyInjectedToolRuntime>;

const BOT_TYPES: ReadonlySet<string> = new Set(BOT_ACTION_TYPES);

type ProjectTaskReferenceAction = Extract<
  ProjectAction,
  {
    type:
      | 'projects.list_task_chats'
      | 'projects.get_last_user_message'
      | 'projects.get_last_agent_response'
      | 'projects.read_history'
      | 'projects.send_message'
      | 'projects.steer_queued_message'
      | 'projects.schedule_message'
      | 'projects.create_task_chat';
  }
>;

function isProjectTaskReferenceAction(
  action: ProjectAction | BotAction,
): action is ProjectTaskReferenceAction {
  switch (action.type) {
    case 'projects.list_task_chats':
    case 'projects.get_last_user_message':
    case 'projects.get_last_agent_response':
    case 'projects.read_history':
    case 'projects.send_message':
    case 'projects.steer_queued_message':
    case 'projects.schedule_message':
    case 'projects.create_task_chat':
      return true;
    default:
      return false;
  }
}

async function canonicalizeProjectTaskReference(
  action: ProjectAction | BotAction,
  caller: Extract<ProjectDiscoveryCaller, { kind: 'project_agent' }>,
): Promise<ProjectAction | BotAction> {
  if (!isProjectTaskReferenceAction(action) || action.taskId === undefined)
    return action;

  const { canonicalProjectTaskId } =
    await import('../project-discovery/task-reference');
  return {
    ...action,
    taskId: await canonicalProjectTaskId(
      action.projectId,
      action.taskId,
      caller,
    ),
  };
}

export function offersBotActions(actionTypes: readonly string[]): boolean {
  return actionTypes.some((type) => BOT_TYPES.has(type));
}

export function desktopProjectAgentCaller(
  call: Pick<AgentActionCall<unknown>, 'scope'>,
): Extract<ProjectDiscoveryCaller, { kind: 'project_agent' }> | null {
  const scope = call.scope;
  return scope
    ? {
        kind: 'project_agent',
        projectId: scope.workspaceId,
        worktreeId: scope.worktreeId,
        chatId: scope.chatId,
      }
    : null;
}

export async function desktopBotAccessAllowed(
  call: Pick<AgentActionCall<unknown>, 'scope'>,
): Promise<boolean> {
  const caller = desktopProjectAgentCaller(call);
  if (!caller) return false;
  const { isBotAccessAllowed } = await import('../project-discovery/bots');
  return isBotAccessAllowed(caller);
}

export type DesktopAgentAdmissions = Pick<
  DesktopEnvironmentPort,
  | 'agentMessageAdmission'
  | 'agentChatStartAdmission'
  | 'agentChatStartPrecheck'
  | 'agentStartedChatMessageAdmission'
>;

let admissionPort: DesktopEnvironmentPort | undefined;

async function desktopAgentAdmissions(): Promise<DesktopAgentAdmissions> {
  const { createDesktopEnvironmentPort, desktopEnvironmentPortDeps } =
    await import('./desktop-environment-port');
  admissionPort ??= createDesktopEnvironmentPort(desktopEnvironmentPortDeps());
  return admissionPort;
}

let queuedAdmissionPort: DesktopEnvironmentPort | undefined;

async function queuedAgentAdmissions(): Promise<DesktopAgentAdmissions> {
  const { createDesktopEnvironmentPort, desktopEnvironmentPortDeps } =
    await import('./desktop-environment-port');
  queuedAdmissionPort ??= createDesktopEnvironmentPort(
    desktopEnvironmentPortDeps({
      callerChatApprovalPolicy: async ({ workspaceId, worktreeId, chatId }) => {
        const { resolveWorktreeChatApprovalPolicy } =
          await import('../services/chat-service');
        return resolveWorktreeChatApprovalPolicy(
          { projectId: workspaceId, worktreeId, chatId },
          { includeArchived: true },
        );
      },
    }),
  );
  return queuedAdmissionPort;
}

export const unattendedDeliveryHost: CanopyInjectedToolRuntime = {
  requestUserAnswers: () =>
    Promise.reject(new Error('No user attends this delivery.')),
  loadScriptOutput: () => Promise.resolve({ found: false, lines: [] }),
};

export async function admitScheduledProjectMessage(
  sender: { workspaceId: string; worktreeId: string; chatId: string },
  target: { workspaceId: string; worktreeId: string; chatId: string },
  sent: ChatSendAdmissionTab,
): Promise<void> {
  await (
    await desktopAgentAdmissions()
  ).agentMessageAdmission(
    target,
    { scope: sender, host: unattendedDeliveryHost },
    sent,
  );
}

export async function readmitQueuedProjectMessage(
  sender: { workspaceId: string; worktreeId: string; chatId: string },
  target: { workspaceId: string; worktreeId: string; chatId: string },
  {
    startedChat,
    includeArchivedSender,
  }: { startedChat?: boolean; includeArchivedSender?: boolean } = {},
): Promise<void> {
  const call = { scope: sender, host: unattendedDeliveryHost };
  try {
    const admissions = await (includeArchivedSender
      ? queuedAgentAdmissions()
      : desktopAgentAdmissions());
    await (startedChat
      ? admissions.agentStartedChatMessageAdmission(target, call)
      : admissions.agentMessageAdmission(target, call));
  } catch (error) {
    const { AgentSenderContextError, LastingAgentSenderRefusal } =
      await import('../agent-messaging/sender-context');
    const { LostSenderApprovalsError } =
      await import('../services/agent-chat-admission-reads');
    if (error instanceof LostSenderApprovalsError)
      throw new LastingAgentSenderRefusal(
        'owner_context_unavailable',
        error.message,
      );
    if (!(error instanceof AgentPortError)) throw error;
    throw new AgentSenderContextError(
      error.code === 'invalid_target'
        ? 'target_not_ready'
        : error.code === 'not_found'
          ? 'not_found'
          : 'authorization_conflict',
      error.message,
      error,
    );
  }
}

function sendRefusalCode(error: AgentPortError): AgentSendRefusalCode {
  return error.code === 'authorization_conflict' ||
    error.code === 'stale_ui_state'
    ? error.code
    : 'target_not_ready';
}

async function readAdmission<T>(read: () => Promise<T>): Promise<T> {
  const { AgentChatSendError } =
    await import('../agent-messaging/send-orchestration');
  try {
    return await read();
  } catch (error) {
    throw error instanceof AgentPortError
      ? new AgentChatSendError(sendRefusalCode(error), error.message)
      : error;
  }
}

function sendAdmissions(
  admissions: () => Promise<DesktopAgentAdmissions>,
  call: DesktopAgentActionCall,
): Pick<
  AgentChatSendContext,
  'admission' | 'startAdmission' | 'startPrecheck'
> {
  return {
    startPrecheck: (targetWorkspaceId) =>
      readAdmission(async () =>
        (await admissions()).agentChatStartPrecheck(targetWorkspaceId, call),
      ),
    admission: async (target): Promise<AgentSendAdmission> => {
      const { AgentChatSendError } =
        await import('../agent-messaging/send-orchestration');
      const admission = await readAdmission(async () =>
        (await admissions()).agentMessageAdmission(target, call),
      );
      return {
        check: admission.check,
        refusal: (): InstanceType<typeof AgentChatSendError> | undefined => {
          const error = admission.refusal();
          return (
            error &&
            new AgentChatSendError(sendRefusalCode(error), error.message)
          );
        },
      };
    },
    startAdmission: (task, firstMessage, newWorktree) =>
      readAdmission(async () =>
        (await admissions()).agentChatStartAdmission(
          task,
          firstMessage,
          call,
          newWorktree,
        ),
      ),
  };
}

export type PipelineProjectBotOptions = Pick<
  AgentChatSendContext,
  | 'turnOverride'
  | 'composition'
  | 'fixedIds'
  | 'newChatSeed'
  | 'nativeGrant'
  | 'onChatResolved'
  | 'automationDispatch'
  | 'surfaces'
  | 'plannedTaskId'
  | 'reuseStarterChat'
  | 'newChat'
  | 'primaryScopeTab'
  | 'beforeCommit'
>;

export async function dispatchPipelineProjectBotAction(
  action: ProjectAction | BotAction,
  caller: Extract<TrustedSendCaller, { kind: 'pipeline' }>,
  options: PipelineProjectBotOptions = {},
): Promise<Omit<AgentActionResponse<string>, 'requestId'>> {
  return writeResponse(async () => ({
    ...(await runPipelineProjectBotAction(action, caller, options)),
  }));
}

export async function runPipelineProjectBotAction(
  action: ProjectAction | BotAction,
  caller: Extract<TrustedSendCaller, { kind: 'pipeline' }>,
  options: PipelineProjectBotOptions = {},
): Promise<
  AcceptedInputReceipt | SteeredInputReceipt | CreatedTaskChatReceipt
> {
  const sendContext: AgentChatSendContext & { acceptsHeld?: undefined } = {
    caller,
    ...options,
  };
  switch (action.type) {
    case 'projects.send_message':
    case 'bots.send_message': {
      const { dispatchAgentChatSend } =
        await import('../agent-messaging/send-orchestration');
      return dispatchAgentChatSend(action, sendContext);
    }
    case 'projects.steer_queued_message': {
      const { dispatchAgentChatSteer } =
        await import('../agent-messaging/steer-orchestration');
      return dispatchAgentChatSteer(action, sendContext);
    }
    case 'projects.create_task_chat':
    case 'bots.create_task_chat': {
      const { dispatchAgentChatCreation } =
        await import('../agent-messaging/creation-orchestration');
      return dispatchAgentChatCreation(action, sendContext);
    }
    case 'projects.create_task':
    case 'bots.create_task': {
      const { AgentChatSendError } =
        await import('../agent-messaging/send-orchestration');
      if (options.plannedTaskId === undefined)
        throw new AgentChatSendError(
          'validation_failed',
          'A pipeline task creation needs its planned task ID.',
        );
      const { dispatchAgentChatCreation } =
        await import('../agent-messaging/creation-orchestration');
      return dispatchAgentChatCreation(action, sendContext);
    }
    default: {
      const { AgentChatSendError } =
        await import('../agent-messaging/send-orchestration');
      throw new AgentChatSendError(
        'unsupported_action',
        `A pipeline step cannot run ${action.type}.`,
      );
    }
  }
}

async function writeResponse(
  run: () => Promise<AgentJson>,
): Promise<Omit<AgentActionResponse<string>, 'requestId'>> {
  const { isAgentChatSendError } =
    await import('../agent-messaging/send-orchestration');
  try {
    return { ok: true, result: await run() };
  } catch (cause) {
    if (!isAgentChatSendError(cause)) throw cause;
    return {
      ok: false,
      error: {
        code:
          cause.code === 'owner_boundary'
            ? 'not_found'
            : cause.code === 'target_not_ready'
              ? 'invalid_target'
              : cause.code,
        message:
          cause.code === 'owner_boundary'
            ? 'Chat was not found.'
            : cause.message,
        ...(cause.code === 'stale_ui_state' ? { retryable: true } : {}),
      },
    };
  }
}

export function createDesktopProjectBotPort(
  admissions: () => Promise<DesktopAgentAdmissions>,
): AgentProjectBotPort<CanopyInjectedToolRuntime> {
  return {
    async dispatch(
      action,
      call,
    ): Promise<Omit<AgentActionResponse<string>, 'requestId'>> {
      const caller = desktopProjectAgentCaller(call);
      if (!caller)
        throw new AgentPortError(
          'surface_unavailable',
          `${action.type} needs the calling chat's scope.`,
        );
      const dispatchedAction = await canonicalizeProjectTaskReference(
        action,
        caller,
      );
      const source = {
        projectId: caller.projectId,
        worktreeId: caller.worktreeId,
        chatId: caller.chatId,
      };
      const sendContext = {
        caller: { kind: 'project_root', source } as const,
        watcherDestination: source,
        watcherChatTurn: worktreeWatcherChatTurn(call.host),
        ...sendAdmissions(admissions, call),
        ...(call.toolUseId ? { toolUseId: call.toolUseId } : {}),
      };
      switch (dispatchedAction.type) {
        case 'projects.list':
        case 'projects.list_tasks':
        case 'projects.list_task_chats': {
          const { dispatchProjectDiscoveryAction } =
            await import('../project-discovery');
          return dispatchProjectDiscoveryAction(dispatchedAction, caller);
        }
        case 'projects.get_last_user_message':
        case 'projects.get_last_agent_response':
        case 'projects.read_history': {
          const { dispatchProjectReadAction } =
            await import('../project-discovery/reads');
          return dispatchProjectReadAction(dispatchedAction, caller);
        }
        case 'projects.send_message':
        case 'bots.send_message': {
          const { dispatchAgentChatSend } =
            await import('../agent-messaging/send-orchestration');
          return writeResponse(async () => ({
            ...(await dispatchAgentChatSend(dispatchedAction, sendContext)),
          }));
        }
        case 'projects.steer_queued_message': {
          const { dispatchAgentChatSteer } =
            await import('../agent-messaging/steer-orchestration');
          return writeResponse(async () => ({
            ...(await dispatchAgentChatSteer(dispatchedAction, sendContext)),
          }));
        }
        case 'projects.schedule_message': {
          const { dispatchAgentChatSchedule } =
            await import('../agent-messaging/schedule-orchestration');
          return writeResponse(async () => ({
            ...(
              await dispatchAgentChatSchedule(dispatchedAction, {
                ...sendContext,
                ...(call.signal ? { signal: call.signal } : {}),
              })
            ).receipt,
          }));
        }
        case 'projects.create_task':
        case 'projects.create_task_chat':
        case 'bots.create_task':
        case 'bots.create_task_chat': {
          const { dispatchAgentChatCreation } =
            await import('../agent-messaging/creation-orchestration');
          return writeResponse(async () => ({
            ...(await dispatchAgentChatCreation(dispatchedAction, sendContext)),
          }));
        }
        case 'bots.propose': {
          const { dispatchBotProposeAction } =
            await import('../project-discovery/bots/propose');
          return dispatchBotProposeAction(action, caller, {
            chat: source,
            ...(call.toolUseId ? { requestKey: call.toolUseId } : {}),
            ...(call.signal ? { signal: call.signal } : {}),
          });
        }
        case 'bots.monitor.list':
        case 'bots.monitor.start':
        case 'bots.monitor.stop': {
          const { dispatchBotMonitorAction } =
            await import('../project-discovery/bots/monitor');
          return dispatchBotMonitorAction(action, caller, { chat: source });
        }
        case 'bots.decision.list':
        case 'bots.decision.open':
        case 'bots.decision.update':
        case 'bots.decision.withdraw':
        case 'bots.decision.replace': {
          const { dispatchBotDecisionAction } =
            await import('../project-discovery/bots/decisions');
          return dispatchBotDecisionAction(action, caller, {
            chat: source,
            ...(call.toolUseId ? { requestKey: call.toolUseId } : {}),
            ...(call.signal ? { signal: call.signal } : {}),
          });
        }
        default: {
          const { dispatchBotAction } =
            await import('../project-discovery/bots');
          return dispatchBotAction(dispatchedAction, caller);
        }
      }
    },
  };
}

export const desktopProjectBotPort = createDesktopProjectBotPort(
  desktopAgentAdmissions,
);

function pipelineCreationSource(
  caller: PipelineTrustedCaller,
): PipelineSenderSource {
  return {
    executionId: caller.executionId,
    pipelineId: caller.pipelineId ?? caller.executionId,
    stepId: caller.stepId,
    pipelineName: '',
    owner: caller.owner,
    ...(caller.agentOrigin ? { agentOrigin: caller.agentOrigin } : {}),
    botModeOrigins: caller.botModeOrigins,
  };
}

export function createDesktopPipelineProjectBotPort(
  caller: PipelineTrustedCaller,
  plannedTaskId?: string,
): AgentProjectBotPort<CanopyInjectedToolRuntime> {
  return {
    async dispatch(
      action,
    ): Promise<Omit<AgentActionResponse<string>, 'requestId'>> {
      if (
        action.type !== 'projects.create_task' &&
        action.type !== 'bots.create_task'
      )
        throw new AgentPortError(
          'unsupported_action',
          `${action.type} isn't available to pipelines yet.`,
        );
      if (action.initialMessage !== undefined)
        throw new AgentPortError(
          'unsupported_action',
          "A pipeline's created task can't take a first message yet.",
        );
      const { dispatchAgentChatCreation } =
        await import('../agent-messaging/creation-orchestration');
      return writeResponse(async () => ({
        ...(await dispatchAgentChatCreation(action, {
          caller: { kind: 'pipeline', source: pipelineCreationSource(caller) },
          ...(plannedTaskId !== undefined ? { plannedTaskId } : {}),
        })),
      }));
    },
  };
}
