import type { CanopyDispatcher } from '@canopy/core-runtime';
import { DESKTOP_DISPATCH_TAG_PRINCIPAL } from '@canopy/core-runtime/runtime/dispatch-tag-scope';
import {
  CORE_WORKTREE_BRANCH_NAMING_GRANTS,
  WORKER_GIT_GRANTS,
  type CanopyCallerDescriptor,
  type CoreWorktreeBranchNamingRunParams,
} from '@canopy/protocol/canopy-core';
import type { WorkOwner } from '@canopy/protocol/llm-gateway';
import { serializeWorkspaceContext } from '@canopy/protocol/workspace-context';
import type { ChatTurnLaunchAttemptRecord } from './chat-host-ports';
import type { ChatTab } from './chat-turn-dispatch-match';
import { chatTurnSource } from './chat-turn-source';
import { BRANCH_NAMING_HOLD } from './lifetime-health';

const TASK_TEXT_MAX = 262_144;

export interface DaemonTurnBranchToName {
  readonly scope: { readonly projectId: string; readonly worktreeId: string };
  readonly chatId: string;
  readonly text: string;
  readonly executionContext?: string | null;
  readonly sentOwner?: ChatTurnLaunchAttemptRecord['sentOwner'];
}

export interface DaemonChatTurnBranchNamingOptions {
  readonly authorityId: string;
  readonly dispatcher: () => Pick<CanopyDispatcher, 'instruction'>;
  readonly payer: (chat: {
    readonly scope: DaemonTurnBranchToName['scope'];
    readonly executionContext?: string | null;
  }) => Promise<WorkOwner | undefined>;
  readonly keepAlive?: (reason: string) => () => void;
  readonly onError: (error: unknown, context: string) => void;
}

export function branchNamingTextOf(
  message: ChatTab['messages'][number],
  messages: ChatTab['messages'],
): string | undefined {
  if (
    chatTurnSource(message).initiationSource === 'hook' ||
    messages.some(({ blocks }) => blocks[0]?.type === 'rebase_resolution_info')
  )
    return undefined;
  const text = message.blocks
    .flatMap((block) => (block.type === 'text' ? [block.text] : []))
    .join('\n\n')
    .slice(0, TASK_TEXT_MAX);
  return text.trim() ? text : undefined;
}

export function createDaemonChatTurnBranchNaming(
  options: DaemonChatTurnBranchNamingOptions,
): (turn: DaemonTurnBranchToName) => void {
  const caller: CanopyCallerDescriptor = {
    principalId: 'core',
    clientInstanceId: 'core-daemon:chat-turn-branch-naming',
    authorityId: options.authorityId,
    interfaceKind: 'daemon',
    dispatchTagPrincipal: DESKTOP_DISPATCH_TAG_PRINCIPAL,
    grants: [CORE_WORKTREE_BRANCH_NAMING_GRANTS.run, WORKER_GIT_GRANTS.write],
  };
  const nameBranch = async ({
    scope,
    chatId,
    text,
    executionContext,
    sentOwner,
  }: DaemonTurnBranchToName): Promise<void> => {
    const payer = await options
      .payer({
        scope,
        executionContext:
          executionContext ??
          (sentOwner && serializeWorkspaceContext(sentOwner)),
      })
      .catch(() => undefined);
    const params: CoreWorktreeBranchNamingRunParams = {
      workspaceId: scope.projectId,
      worktreeId: scope.worktreeId,
      chatId,
      text,
      workOwner: payer ?? null,
    };
    await options
      .dispatcher()
      .instruction('core.worktree.branchNaming.run', params, { caller });
  };
  return (turn) => {
    const letIdle = options.keepAlive?.(BRANCH_NAMING_HOLD);
    void nameBranch(turn)
      .catch((error: unknown) =>
        options.onError(error, 'chat-turn-branch-naming'),
      )
      .finally(() => letIdle?.());
  };
}
