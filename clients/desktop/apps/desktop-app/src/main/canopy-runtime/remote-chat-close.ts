import { createHash } from 'node:crypto';
import {
  chatLifecycleScopeReserved,
  chatScopeOutsideRepositories,
} from '@canopy/desktop-shared/node/agent-host-route/chat-lifecycle';
import { stableStringify } from '@canopy/desktop-shared/lib/stable-hash';
import type {
  ChatCommand,
  ChatCommandRequest,
  ChatCommandResult,
} from '@canopy/desktop-shared/types';
import { classifyChatScopeProject } from '@canopy/protocol/chat-targets';
import { retiredChatScopeReason } from '../lib/retired-chat-scope-guard';
import { isCoworkWorkspace } from '../lib/workspace-registry';
import {
  CHAT_COMMAND_ROUTES,
  withChatCommandAdmission,
  type DispatchChatCommandOptions,
} from './core-chat-command-adapter';
import {
  holdPairedCreateCheck,
  PAIRED_CLOSE_GUARD_PREFIX,
  type PairedCloseCommand,
} from './paired-create-owner-responder';
import { awaitDaemonOwnerStream } from './paired-restore-dispatch';
import { pairedFileTabsBefore } from './paired-task-order';
import { watchReopenedChats } from './reopened-chats';

export const REMOTE_CLOSE_REVOKED_REASON =
  'The paired session no longer authorizes closing this chat.';
export const REMOTE_CLOSE_REOPENED_REASON =
  "This chat was reopened on the host computer meanwhile, so it wasn't closed. Close it again if you still want to.";
export const REMOTE_CLOSE_SCOPE_REASON =
  "This kind of chat can't be closed from another device after this update yet.";

export const REMOTE_CLOSE_COMMANDS: ReadonlySet<string> = new Set([
  'chat.close_tab',
  'chat.close_tabs',
  'chat.archive_tab',
]);

export function remoteCloseCommand(
  command: ChatCommand,
): PairedCloseCommand | null {
  switch (command.type) {
    case 'chat.close_tab':
    case 'chat.close_tabs':
      return command;
    case 'chat.archive_tab':
      return {
        type: 'chat.archive_tab',
        tabId: command.tabId,
        ...(command.unread === true && { unread: true }),
        ...(command.keepSession === true && { keepSession: true }),
      };
    default:
      return null;
  }
}

export interface RemoteChatClose {
  readonly request: ChatCommandRequest & {
    readonly command: PairedCloseCommand;
  };
  readonly mayClose: () => boolean;
  readonly repositoriesOnly?: boolean;
  readonly options: Pick<DispatchChatCommandOptions, 'caller' | 'instruction'>;
}

function closeGuardId({
  projectId,
  worktreeId,
  commandId,
  command,
}: RemoteChatClose['request']): string {
  return `${PAIRED_CLOSE_GUARD_PREFIX}${createHash('sha256')
    .update(stableStringify([projectId, worktreeId, commandId, command]))
    .digest('hex')}`;
}

function closesFromAnotherDevice(
  projectId: string,
  worktreeId: string,
  repositoriesOnly: boolean,
): boolean {
  if (!repositoriesOnly && classifyChatScopeProject(projectId) === 'bot')
    return !chatLifecycleScopeReserved(projectId, worktreeId);
  return (
    !chatScopeOutsideRepositories(projectId, worktreeId) &&
    !(repositoriesOnly && isCoworkWorkspace(projectId))
  );
}

function refused(
  request: ChatCommandRequest,
  reason: string,
): ChatCommandResult {
  return {
    commandId: request.commandId,
    revision: 0,
    outcome: 'rejected',
    reason,
  };
}

export async function closeChatForRemoteDevice({
  request,
  mayClose,
  repositoriesOnly = false,
  options,
}: RemoteChatClose): Promise<ChatCommandResult> {
  const { projectId, worktreeId, commandId } = request;
  const fileTabsOpened = pairedFileTabsBefore({
    projectId,
    worktreeId,
    device: options.caller.principalId,
  });
  if (!mayClose()) return refused(request, REMOTE_CLOSE_REVOKED_REASON);
  if (!closesFromAnotherDevice(projectId, worktreeId, repositoriesOnly))
    return refused(request, REMOTE_CLOSE_SCOPE_REASON);
  const retired = retiredChatScopeReason(projectId, worktreeId);
  if (retired !== null) return refused(request, retired);
  const route = CHAT_COMMAND_ROUTES[request.command.type];
  if (!route) throw new Error('The chat close route is not installed.');
  const { command } = request;
  const watch = watchReopenedChats(
    { projectId, worktreeId },
    command.type === 'chat.close_tabs'
      ? command.targets.map(({ tabId }) => tabId)
      : [command.tabId],
  );
  const guardId = closeGuardId(request);
  const hold = holdPairedCreateCheck(guardId, {
    projectId,
    worktreeId,
    command: request.command,
    canCommit: mayClose,
    verify: () => Promise.resolve(null),
  });
  try {
    await awaitDaemonOwnerStream();
    await fileTabsOpened();
    return await withChatCommandAdmission(projectId, worktreeId, async () => {
      if (watch.reopened())
        return refused(request, REMOTE_CLOSE_REOPENED_REASON);
      if (!mayClose()) return refused(request, REMOTE_CLOSE_REVOKED_REASON);
      const { origin: _origin, ...local } = request;
      void _origin;
      const params = route.toParams(request.command, local) as {
        readonly action: Record<string, unknown>;
      };
      const result = await options.instruction(
        route.instruction,
        {
          ...params,
          action: { ...params.action, pairedCloseGuardId: guardId },
        },
        { caller: options.caller, metadata: { idempotencyKey: commandId } },
      );
      return route.toLegacyResult(result, undefined);
    });
  } catch (error) {
    if (hold.refusal() !== undefined)
      return refused(request, REMOTE_CLOSE_REVOKED_REASON);
    throw error;
  } finally {
    watch.stop();
    hold.dispose();
  }
}
