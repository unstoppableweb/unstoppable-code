import { worktreeIdForSavedReference } from '@canopy/core-runtime/node/w5/worktree-storage-keys';
import { mkdir, readFile } from 'node:fs/promises';
import * as path from 'node:path';
import type { BotChatAddress } from '@canopy/desktop-shared/lib/bot-discovery';
import type { ProjectChatAddress } from '@canopy/desktop-shared/lib/project-discovery';
import {
  answerReplyWait,
  replyDeadlineFailure,
} from '@canopy/core-runtime/node/chat/reply-wait';
import type {
  PipelineHostActionCaller,
  PipelineHostActionControls,
  PipelineHostActionResult,
} from '@canopy/execution-engine/node/pipelines/executor/types';
import {
  PipelineHostRefusal,
  type PipelineHostFailureReason,
} from '@canopy/execution-engine/pipelines/host-actions';
import {
  emptyWaitForAgentReplyOutputs,
  type HostChatAddress,
  type WaitForAgentReplyInputs,
} from '@canopy/execution-engine/pipelines/host-wait-for-agent-reply';
import {
  isBotId,
  isBotProjectId,
  projectIdForBotId,
} from '@canopy/protocol/chat-targets';
import {
  parseWorkspaceContext,
  PERSONAL_WORKSPACE_CONTEXT,
  serializeWorkspaceContext,
  type WorkspaceContext,
} from '@canopy/protocol/workspace-context';
import { writeFileAtomically } from '../lib/atomic-file';
import { ADVISOR_ACCESS_DISABLED } from '../lib/app-advisor-project-agent-access';
import type { ProjectDiscoveryCaller } from '../project-discovery';
import { resolveBotReadBinding } from '../project-discovery/bots/target';
import {
  resolveAuthorizedChatRead,
  type ChatReadContext,
} from '../project-discovery/chat-target';
import { DiscoveryError } from '../project-discovery/errors';
import { readTurnReply } from '../project-discovery/reads/turn-reply';
import type { AgentReplyWaitDeps } from './agent-reply-wait';
import {
  createChatReplyWaitDeps,
  desktopChatReplyWaitServices,
} from './agent-reply-wait-chat';
import {
  botUnavailable,
  chatNotInTask,
  projectUnavailable,
  resolveTask,
  taskNotInBot,
  taskNotInProject,
  type PipelineHostOwnerCheck,
} from './host-task-resolution';

export interface WaitForAgentReplyHostDeps {
  assertTargetOwner: PipelineHostOwnerCheck;
}

const BINDING_FILE = 'binding.json';
const REPLY_FILE = 'reply.md';

type Failure = Extract<PipelineHostActionResult, { status: 'failure' }>;

function chatAddress(
  chat: HostChatAddress,
): ProjectChatAddress | BotChatAddress {
  return chat.kind === 'project'
    ? { projectId: chat.projectId, taskId: chat.taskId, chatId: chat.chatId }
    : { botId: chat.botId, taskId: chat.taskId, chatId: chat.chatId };
}

function ownerName(chat: HostChatAddress): string {
  return chat.kind === 'project'
    ? `Project \`${chat.projectId}\``
    : `Bot \`${chat.botId}\``;
}

function failure(
  failureReason: PipelineHostFailureReason,
  error: string,
  outputs: Record<string, string>,
): Failure {
  return { status: 'failure', failureReason, error, outputs: { ...outputs } };
}

export async function chatBillingOwner(
  chat: HostChatAddress,
  runOwner: WorkspaceContext,
): Promise<string> {
  const { peekSessionWorkOwner, resolveAiCreditsScopeOwner } =
    await import('../agents/work-owner');
  if (chat.kind === 'bot' || isBotProjectId(chat.projectId)) {
    const projectId =
      chat.kind === 'project'
        ? chat.projectId
        : isBotId(chat.botId)
          ? projectIdForBotId(chat.botId)
          : undefined;
    const recorded =
      projectId === undefined
        ? undefined
        : await resolveAiCreditsScopeOwner(
            {
              kind: 'work',
              projectId,
              worktreeId: chat.taskId,
              chatId: chat.chatId,
            },
            { askOnce: true },
          );
    return recorded ? serializeWorkspaceContext(recorded) : '';
  }
  const captured = await peekSessionWorkOwner({
    projectId: chat.projectId,
    worktreeId: chat.taskId,
    chatId: chat.chatId,
  });
  if (captured) return serializeWorkspaceContext(captured);
  const { resolveWorkOwnerOrganization } = await import('../lib/work-owner');
  const owner = await resolveWorkOwnerOrganization(
    { projectId: chat.projectId, worktreeId: chat.taskId },
    () => Promise.resolve(runOwner),
  );
  if (owner.kind === 'organization')
    return serializeWorkspaceContext({
      kind: 'organization',
      organizationId: owner.organizationId,
    });
  return owner.kind === 'none'
    ? serializeWorkspaceContext(PERSONAL_WORKSPACE_CONTEXT)
    : '';
}

function hostRefusalFrom(
  error: unknown,
  chat: HostChatAddress,
): { failureReason: PipelineHostFailureReason; message: string } | null {
  if (!(error instanceof DiscoveryError)) return null;
  switch (error.code) {
    case 'not_found': {
      if (error.message === 'Project was not found.')
        return {
          failureReason: 'not_found',
          message:
            chat.kind === 'project'
              ? projectUnavailable(chat.projectId)
              : botUnavailable(chat.botId),
        };
      if (error.message === 'Task was not found.')
        return {
          failureReason: 'not_found',
          message:
            chat.kind === 'project'
              ? taskNotInProject(chat.taskId, chat.projectId)
              : taskNotInBot(chat.taskId, chat.botId),
        };
      return {
        failureReason: 'not_found',
        message: chatNotInTask(chat.chatId, chat.taskId),
      };
    }
    case 'owner_context_unavailable':
      return {
        failureReason: 'owner_context_unavailable',
        message: `${ownerName(chat)} can't be checked right now. Try again.`,
      };
    case ADVISOR_ACCESS_DISABLED:
      return {
        failureReason: 'advisor_access_disabled',
        message: `${ownerName(chat)} isn't available to the agent that started this pipeline`,
      };
    default:
      return null;
  }
}

async function projectReadOwner(
  runOwner: WorkspaceContext,
  chat: HostChatAddress,
): Promise<WorkspaceContext> {
  if (chat.kind !== 'project' || runOwner.kind !== 'organization')
    return runOwner;
  const { resolveBackgroundTargetContext } =
    await import('../services/background-execution-context');
  let resolved: Awaited<ReturnType<typeof resolveBackgroundTargetContext>>;
  try {
    resolved = await resolveBackgroundTargetContext(
      { projectId: chat.projectId, worktreeId: chat.taskId },
      runOwner,
    );
  } catch {
    throw new PipelineHostRefusal(
      'owner_context_unavailable',
      `${ownerName(chat)} can't be checked right now. Try again.`,
    );
  }
  return resolved.matches && resolved.targetOwner.kind === 'personal'
    ? PERSONAL_WORKSPACE_CONTEXT
    : runOwner;
}

function runOwnerOf(caller: PipelineHostActionCaller): WorkspaceContext {
  return (
    parseWorkspaceContext(caller.executionContext ?? 'personal') ??
    PERSONAL_WORKSPACE_CONTEXT
  );
}

async function pipelineDiscoveryCaller(
  caller: PipelineHostActionCaller,
  chat: HostChatAddress,
): Promise<ProjectDiscoveryCaller> {
  const runOwner = parseWorkspaceContext(caller.executionContext ?? 'personal');
  if (runOwner === null)
    throw new PipelineHostRefusal(
      'owner_context_unavailable',
      `${ownerName(chat)} can't be checked right now. Try again.`,
    );
  const owner = await projectReadOwner(runOwner, chat);
  return {
    kind: 'pipeline',
    owner,
    ...(caller.agentOrigin !== undefined
      ? { agentOrigin: caller.agentOrigin }
      : {}),
  };
}

async function resolveChatContext(
  address: ProjectChatAddress | BotChatAddress,
  caller: ProjectDiscoveryCaller,
): Promise<ChatReadContext> {
  if ('botId' in address)
    return (
      await resolveBotReadBinding(
        { type: 'bots.get_last_agent_response', ...address },
        caller,
      )
    ).context;
  return resolveAuthorizedChatRead(address, caller);
}

async function waitDepsFor(
  context: ChatReadContext,
): Promise<AgentReplyWaitDeps> {
  return createChatReplyWaitDeps(
    context,
    await desktopChatReplyWaitServices(context),
  );
}

async function readPin(
  artifactsDir: string,
  inputs: WaitForAgentReplyInputs,
): Promise<string | undefined> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(
      await readFile(path.join(artifactsDir, BINDING_FILE), 'utf8'),
    );
  } catch {
    return undefined;
  }
  if (typeof parsed !== 'object' || parsed === null) return undefined;
  const turnId: unknown = Reflect.get(parsed, 'turnId');
  const chatId: unknown = Reflect.get(parsed, 'chatId');
  const messageId: unknown = Reflect.get(parsed, 'messageId');
  if (typeof turnId !== 'string' || !turnId) return undefined;
  if (chatId !== inputs.chat.chatId || messageId !== inputs.messageId)
    return undefined;
  return turnId;
}

export async function runWaitForAgentReplyHostAction(
  inputs: WaitForAgentReplyInputs,
  caller: PipelineHostActionCaller,
  deps: WaitForAgentReplyHostDeps,
  signal: AbortSignal,
  controls: PipelineHostActionControls | undefined,
): Promise<PipelineHostActionResult> {
  if (!controls)
    throw new Error('wait-for-agent-reply needs execution controls');
  const chat: HostChatAddress =
    inputs.chat.kind === 'project'
      ? {
          ...inputs.chat,
          taskId: worktreeIdForSavedReference(
            inputs.chat.projectId,
            inputs.chat.taskId,
          ),
        }
      : inputs.chat;
  const outputs = emptyWaitForAgentReplyOutputs();
  controls.registerTimeoutFinalizer(() =>
    Promise.resolve(replyDeadlineFailure(outputs, chat.chatId)),
  );

  try {
    const { target } = await resolveTask(
      chat.kind === 'project'
        ? { kind: 'project', projectId: chat.projectId, taskId: chat.taskId }
        : { kind: 'bot', botId: chat.botId, taskId: chat.taskId },
      caller,
      undefined,
      true,
    );
    await deps.assertTargetOwner(caller, target);
    signal.throwIfAborted();

    const discoveryCaller = await pipelineDiscoveryCaller(caller, chat);
    const address = chatAddress(chat);
    let context: ChatReadContext;
    try {
      context = await resolveChatContext(address, discoveryCaller);
    } catch (error) {
      const refusal = hostRefusalFrom(error, chat);
      if (!refusal) throw error;
      return failure(refusal.failureReason, refusal.message, outputs);
    }
    signal.throwIfAborted();

    const waitDeps = await waitDepsFor(context);
    const pinnedTurnId = await readPin(controls.artifactsDir, inputs);
    const runOwner = runOwnerOf(caller);
    return await answerReplyWait(
      {
        ...inputs,
        chatId: chat.chatId,
        signal,
        deadlineAt: controls.deadlineAt,
        runOwner,
        ...(pinnedTurnId !== undefined && { pinnedTurnId }),
        billingOwner: () => chatBillingOwner(chat, runOwner),
        pin: async (turnId) => {
          await mkdir(controls.artifactsDir, { recursive: true });
          await writeFileAtomically(
            path.join(controls.artifactsDir, BINDING_FILE),
            JSON.stringify({
              chatId: chat.chatId,
              ...(inputs.messageId !== undefined
                ? { messageId: inputs.messageId }
                : {}),
              turnId,
            }),
            { encoding: 'utf8' },
          );
        },
        read: async (turnId) => {
          try {
            return await readTurnReply(
              address,
              turnId,
              await pipelineDiscoveryCaller(caller, chat),
            );
          } catch (error) {
            if (
              error instanceof DiscoveryError &&
              error.code === 'cursor_context_changed'
            )
              return { kind: 'not_settled' };
            const refusal = hostRefusalFrom(error, chat);
            if (!refusal) throw error;
            throw new PipelineHostRefusal(
              refusal.failureReason,
              refusal.message,
            );
          }
        },
        writeReply: async (text) => {
          const file = path.join(controls.artifactsDir, REPLY_FILE);
          await mkdir(controls.artifactsDir, { recursive: true });
          await writeFileAtomically(file, text, { encoding: 'utf8' });
          return file;
        },
      },
      waitDeps,
      outputs,
    );
  } catch (error) {
    if (error instanceof PipelineHostRefusal)
      return failure(error.failureReason, error.message, outputs);
    throw error;
  }
}
