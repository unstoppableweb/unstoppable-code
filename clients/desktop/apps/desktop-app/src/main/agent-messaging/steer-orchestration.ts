import { randomUUID } from 'node:crypto';
import {
  parseProjectMessageControlAction,
  type ProjectsSteerQueuedMessageAction,
  type SteeredInputReceipt,
} from '@canopy/desktop-shared/lib/chat-send-actions';
import {
  type ChatCommandEnvelope,
  type ChatCommandResult,
} from '@canopy/desktop-shared/types';
import { isBotProjectId } from '@canopy/protocol/chat-targets';
import { STEER_REQUEUED_REASON } from '@canopy/core-runtime/node/chat/host/queue/receipt-reasons';
import {
  canonicalSource,
  AgentChatSendError,
  pipelineDiscoveryCaller,
  type AgentSendFixedIds,
  type TrustedSendCaller,
} from './send-orchestration';
import {
  isAgentSenderContextError,
  pipelineSenderIdentity,
  resolveAgentSenderIdentity,
  revalidatePipelineAgentOrigin,
  revalidatePipelineAuthorTarget,
} from './sender-context';
import {
  AuthorizedChatNotFoundError,
  resolveAuthorizedChatTarget,
} from '../project-discovery/chat-target';
import type { ProjectDiscoveryCaller } from '../project-discovery';
import { DiscoveryError } from '../project-discovery/errors';
import { isMessageQueued } from '../project-discovery/runtime-state';
import { getActiveDesktopRuntime } from '../canopy-runtime/desktop-runtime';
import { LOCAL_DESKTOP_AUTHORITY_ID } from '../canopy-runtime/desktop-runtime-identity';
import {
  createChatCommandDispatchOptions,
  dispatchTrustedChatCommand,
} from '../canopy-runtime/core-chat-command-adapter';
import { getChatStateCommandPort } from '../ipc/chat-state';

type SteeringActor = Awaited<ReturnType<typeof resolveAgentSenderIdentity>>;

const STEERING_UNAVAILABLE =
  "The queued message can't be steered now. It stays queued.";
const STEERING_UNCONFIRMED =
  "The queued message wasn't confirmed as steered or still queued. Check the chat before you send it again.";

async function steerRefusal(
  scope: { workspaceId: string; worktreeId: string; chatId: string },
  queuedMessageId: string,
  reason?: string,
): Promise<AgentChatSendError> {
  if (reason === STEER_REQUEUED_REASON)
    return new AgentChatSendError('missing_capability', reason);
  const queued = await isMessageQueued(
    scope.workspaceId,
    scope.worktreeId,
    scope.chatId,
    queuedMessageId,
  ).catch(() => false);
  return queued
    ? new AgentChatSendError('missing_capability', STEERING_UNAVAILABLE)
    : new AgentChatSendError('target_not_ready', STEERING_UNCONFIRMED);
}

export async function dispatchAgentChatSteer(
  action: ProjectsSteerQueuedMessageAction,
  context: {
    caller: TrustedSendCaller;
    fixedIds?: Pick<AgentSendFixedIds, 'steerCommandId'>;
  },
): Promise<SteeredInputReceipt> {
  try {
    return await steer(
      action,
      context.caller,
      context.fixedIds?.steerCommandId,
    );
  } catch (error) {
    if (isAgentSenderContextError(error)) {
      const hidden =
        error.code === 'owner_boundary' ||
        error.code === 'authorization_conflict';
      throw new AgentChatSendError(
        hidden ? 'not_found' : error.code,
        hidden ? 'The target chat is not available.' : error.message,
      );
    }
    if (error instanceof DiscoveryError)
      throw new AgentChatSendError(
        error.code === 'advisor_access_disabled'
          ? 'advisor_access_disabled'
          : 'not_found',
        'The target chat is not available.',
      );
    throw error;
  }
}

async function steer(
  input: ProjectsSteerQueuedMessageAction,
  trustedCaller: TrustedSendCaller,
  fixedCommandId: string | undefined,
): Promise<SteeredInputReceipt> {
  const parsed = parseProjectMessageControlAction(input);
  if (!parsed.ok)
    throw new AgentChatSendError('validation_failed', parsed.message);
  const action = parsed.action;
  if (action.type !== 'projects.steer_queued_message')
    throw new AgentChatSendError(
      'validation_failed',
      'Expected a steer action.',
    );
  let caller: ProjectDiscoveryCaller;
  let steeringActor: () => Promise<SteeringActor>;
  if (trustedCaller.kind === 'pipeline') {
    caller = pipelineDiscoveryCaller(trustedCaller.source);
    const actor = pipelineSenderIdentity(trustedCaller.source);
    steeringActor = (): Promise<SteeringActor> => Promise.resolve(actor);
  } else {
    const source = await canonicalSource(trustedCaller.source);
    steeringActor = (): Promise<SteeringActor> =>
      resolveAgentSenderIdentity(source);
    if (
      (trustedCaller.kind === 'app_advisor') !==
      isBotProjectId(source.projectId)
    )
      throw new AgentChatSendError(
        'validation_failed',
        'The trusted sender runtime is inconsistent.',
      );
    caller =
      trustedCaller.kind === 'app_advisor'
        ? { kind: 'app_advisor', chatId: source.chatId }
        : { kind: 'project_agent', ...source };
  }
  const target = await resolveAuthorizedChatTarget(
    {
      projectId: action.projectId,
      taskId: action.taskId,
      chatId: action.chatId,
    },
    caller,
  ).catch(async (error: unknown) => {
    if (
      trustedCaller.kind === 'pipeline' &&
      error instanceof AuthorizedChatNotFoundError
    )
      await revalidatePipelineAuthorTarget(trustedCaller.source, action);
    throw error;
  });
  if (!target.acceptsInput)
    throw new AgentChatSendError(
      'not_found',
      'The target chat is not available.',
    );
  const agentSteeringActor = await steeringActor();
  const envelope: ChatCommandEnvelope = {
    schemaVersion: 1,
    commandId: fixedCommandId ?? randomUUID(),
    projectId: target.scope.workspaceId,
    worktreeId: target.scope.worktreeId,
    command: {
      type: 'chat.steer_queued_message',
      chatId: target.scope.chatId,
      queuedMessageId: action.queuedMessageId,
      agentSteeringActor,
    },
  };
  const port = getChatStateCommandPort();
  if (!port)
    throw new AgentChatSendError(
      'target_not_ready',
      'Chat command dispatch is unavailable.',
    );
  const replayed = fixedCommandId
    ? await port.getCommandReceipt?.(envelope)
    : undefined;
  if (trustedCaller.kind === 'pipeline' && trustedCaller.source.agentOrigin) {
    if (replayed?.workflowSteerRefusal && replayed.reason)
      throw new AgentChatSendError(
        replayed.workflowSteerRefusal,
        replayed.reason,
      );
    if (!replayed?.workflowSteerPending)
      await revalidatePipelineAgentOrigin(
        trustedCaller.source.agentOrigin,
        trustedCaller.source.owner,
        target.scope.workspaceId,
      );
  }
  if (
    replayed?.outcome === 'applied' ||
    replayed?.outcome === 'already_applied'
  )
    return {
      address: target.address,
      queuedMessageId: action.queuedMessageId,
      disposition: 'steered',
      steeredAt: new Date().toISOString(),
    };
  let result: ChatCommandResult;
  try {
    result = await dispatchTrustedChatCommand(
      envelope,
      createChatCommandDispatchOptions(port, getActiveDesktopRuntime(), {
        principalId: 'local-desktop-user',
        clientInstanceId: 'agent-chat-steer',
        authorityId: LOCAL_DESKTOP_AUTHORITY_ID,
        interfaceKind: 'mcp',
        grants: ['core.chat.write'],
      }),
    );
  } catch (error) {
    if (isAgentSenderContextError(error)) throw error;
    throw await steerRefusal(target.scope, action.queuedMessageId);
  }
  if (result.outcome === 'applied' || result.outcome === 'already_applied')
    return {
      address: target.address,
      queuedMessageId: action.queuedMessageId,
      disposition: 'steered',
      steeredAt: new Date().toISOString(),
    };
  if (result.outcome === 'rejected')
    throw await steerRefusal(
      target.scope,
      action.queuedMessageId,
      result.reason,
    );
  throw new AgentChatSendError(
    result.outcome === 'not_found' ? 'not_found' : 'target_not_ready',
    result.reason ?? 'The target refused this input.',
  );
}
