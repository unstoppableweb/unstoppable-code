import { randomUUID } from 'node:crypto';
import type { CanopyCallerDescriptor } from '@canopy/protocol/canopy-core';
import type {
  AppAdvisorActionResponse,
  McpQuestion,
  McpQuestionAnswer,
} from '@canopy/desktop-shared/types';
import type { WorktreeBaseBranchPorts } from '../lib/worktree-base-branch';
import { LOCAL_DESKTOP_AUTHORITY_ID } from '../canopy-runtime/desktop-runtime-identity';
import type { WorktreeActionRuntime } from './worktree-actions';
import { worktreeChatActionKey } from './worktree-chat-core-writes';

export interface SetCurrentWorktreeBaseBranchInput {
  baseBranch: string;
  repoId?: string;
}

export type BaseBranchQuestionAsker = (
  questions: McpQuestion[],
) => Promise<McpQuestionAnswer[]>;

export function agentBaseBranchCaller(chatId: string): CanopyCallerDescriptor {
  return {
    principalId: 'local-desktop-user',
    clientInstanceId: `agent-action:${chatId}`,
    authorityId: LOCAL_DESKTOP_AUTHORITY_ID,
    interfaceKind: 'mcp',
    grants: [],
  };
}

export async function agentBaseBranchPorts(
  chatId: string,
): Promise<WorktreeBaseBranchPorts> {
  const [{ mainWorktreeBaseBranchPorts }, { activeAgentCoreOperations }] =
    await Promise.all([
      import('../lib/worktree-base-branch'),
      import('./active-agent-core-operations'),
    ]);
  return mainWorktreeBaseBranchPorts(
    activeAgentCoreOperations('baseBranch'),
    agentBaseBranchCaller(chatId),
  );
}

export interface BaseBranchApprovalChat {
  projectId: string;
  worktreeId: string;
  chatId: string;
}

export async function chatHasFullAccessReader(
  chat: BaseBranchApprovalChat,
): Promise<() => boolean> {
  const [
    { callerBoundingApprovalMode, getLiveApprovalMode },
    { statedTurnApprovalModes },
  ] = await Promise.all([
    import('../approvals/live-approval-modes'),
    import('../approvals/stated-daemon-turns'),
  ]);
  return () => {
    const { projectId, worktreeId, chatId } = chat;
    const known =
      getLiveApprovalMode(projectId, worktreeId, chatId) ??
      statedTurnApprovalModes(chat)[0];
    return (
      known === 'full-access' &&
      callerBoundingApprovalMode(
        projectId,
        worktreeId,
        chatId,
        'full-access',
      ) === 'full-access'
    );
  };
}

export async function setWorktreeBaseBranchForAgent(input: {
  target: { projectId: string; worktreeId: string };
  chatId: string;
  approvalChat?: BaseBranchApprovalChat;
  baseBranch: string;
  repoId?: string;
  requestUserAnswers: BaseBranchQuestionAsker;
  toolUseId?: string;
  signal?: AbortSignal;
}): Promise<AppAdvisorActionResponse> {
  const requestId = input.toolUseId ?? randomUUID();
  const { askUserBaseBranchConfirmation, setWorktreeBaseBranchAction } =
    await import('../lib/worktree-base-branch');
  return setWorktreeBaseBranchAction(
    {
      projectId: input.target.projectId,
      worktreeId: input.target.worktreeId,
      ...(input.repoId ? { repoId: input.repoId } : {}),
      baseBranch: input.baseBranch,
    },
    {
      ports: await agentBaseBranchPorts(input.chatId),
      idempotencyKey: worktreeChatActionKey(
        input.chatId,
        input.toolUseId,
        'base-branch',
      ),
      confirm: askUserBaseBranchConfirmation(input.requestUserAnswers),
      hasFullAccess: await chatHasFullAccessReader(
        input.approvalChat ?? {
          projectId: input.target.projectId,
          worktreeId: input.target.worktreeId,
          chatId: input.chatId,
        },
      ),
      ...(input.signal ? { signal: input.signal } : {}),
    },
    requestId,
  );
}

export async function setCurrentWorktreeBaseBranch(
  input: SetCurrentWorktreeBaseBranchInput,
  runtime: WorktreeActionRuntime,
  requestUserAnswers: BaseBranchQuestionAsker,
  context?: { toolUseId?: string; signal?: AbortSignal },
): Promise<AppAdvisorActionResponse> {
  return setWorktreeBaseBranchForAgent({
    target: { projectId: runtime.projectId, worktreeId: runtime.worktreeId },
    chatId: runtime.chatId,
    approvalChat: runtime.approvalChat ?? {
      projectId: runtime.projectId,
      worktreeId: runtime.worktreeId,
      chatId: runtime.chatId,
    },
    baseBranch: input.baseBranch,
    ...(input.repoId ? { repoId: input.repoId } : {}),
    requestUserAnswers,
    ...(context?.toolUseId ? { toolUseId: context.toolUseId } : {}),
    ...(context?.signal ? { signal: context.signal } : {}),
  });
}
