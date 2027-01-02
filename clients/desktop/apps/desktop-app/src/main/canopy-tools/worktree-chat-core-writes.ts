import { createHash, randomUUID } from 'node:crypto';
import {
  agentActionIdempotencyKey,
  type AgentActionCall,
} from '@canopy/agent-actions';
import type { CoreHookConfigPauseResult } from '@canopy/protocol/canopy-core';
import { getDaemonHooksConfigRoute } from '../canopy-runtime/daemon-hooks-config-route';

export interface WorktreeChatCoreWrites {
  setHooksPaused(request: {
    workspaceId: string;
    worktreeId: string;
    kind: 'pause' | 'resume';
    selection: { kind: 'hook'; hookKey: string } | { kind: 'all' };
  }): Promise<CoreHookConfigPauseResult>;
  scriptRunId(target: {
    projectId: string;
    worktreeId: string;
  }): string | undefined;
}

export function worktreeChatActionKey(
  chatId: string,
  toolUseId: string | undefined,
  actionType: string,
): string {
  return toolUseId
    ? `agent-chat-action:${chatId}:${toolUseId}:${actionType}`
    : `agent-chat-action:${chatId}:untracked:${randomUUID()}:${actionType}`;
}

export function worktreeChatCallKey(
  chatId: string,
  call: AgentActionCall<unknown> | undefined,
  actionType: string,
): string {
  return call?.toolUseId && call.turnKey
    ? agentActionIdempotencyKey(actionType, call, null)
    : `agent-chat-action:${chatId}:untracked:${randomUUID()}:${actionType}`;
}

export function worktreeChatCoreWrites(input: {
  chatId: string;
  call?: AgentActionCall<unknown>;
}): WorktreeChatCoreWrites {
  return {
    scriptRunId(target) {
      const { call } = input;
      if (!call?.toolUseId || !call.turnKey) return undefined;
      const digest = createHash('sha256')
        .update(
          JSON.stringify([
            target.projectId,
            target.worktreeId,
            input.chatId,
            agentActionIdempotencyKey('worktree.run_script', call, null),
          ]),
        )
        .digest('hex');
      return `agent-run-${digest}`;
    },
    async setHooksPaused(request) {
      const idempotencyKey = worktreeChatCallKey(
        input.chatId,
        input.call,
        request.kind === 'pause' ? 'hook.pause' : 'hook.resume',
      );
      return getDaemonHooksConfigRoute().changePause({
        workspaceId: request.workspaceId,
        worktreeId: request.worktreeId,
        kind: request.kind,
        selection: request.selection,
        _meta: { idempotencyKey },
      });
    },
  };
}
