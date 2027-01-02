import type {
  ChatCommand,
  ChatCommandRequest,
  ChatCommandResult,
} from '@canopy/desktop-shared/types';
import { isDaemonServedWorkflowChatScope } from '@canopy/desktop-shared/node/agent-host-route/chat-lifecycle';
import {
  CHAT_COMMAND_ROUTES,
  withChatCommandAdmission,
  type DispatchChatCommandOptions,
} from './core-chat-command-adapter';
import type { PairedMarkCommand } from './paired-create-owner-responder';
import {
  PAIRED_OUTAGE_REASON,
  throughPairedOutage,
} from './paired-outage-guard';
import {
  sendHeldPairedSettings,
  waitForPairedSettingsOwnerStream,
} from './paired-settings-guard';
import { pairedFileTabsBefore } from './paired-task-order';
import {
  asThisComputersRequest,
  remoteSettingsRefusal,
  REMOTE_SETTINGS_FIELD_REASON,
  REMOTE_SETTINGS_REVOKED_REASON,
} from './remote-chat-settings-dispatch';

export const PAIRED_MARK_COMMANDS: ReadonlySet<string> = new Set([
  'chat.mark_read',
  'chat.mark_unread',
  'chat.dismiss_attention',
  'chat.activate_tab',
  'chat.mark_archive_read',
  'chat.mark_all_archives_read',
]);

export function pairedMarkCommand(
  command: ChatCommand,
  oneWindow: boolean,
): PairedMarkCommand | null {
  switch (command.type) {
    case 'chat.mark_read':
    case 'chat.mark_unread':
    case 'chat.dismiss_attention':
      return command;
    case 'chat.activate_tab':
    case 'chat.mark_archive_read':
    case 'chat.mark_all_archives_read':
      return oneWindow ? null : command;
    default:
      return null;
  }
}

export async function dispatchPairedMark(
  request: ChatCommandRequest,
  command: PairedMarkCommand,
  canCommit: () => boolean,
  options: Pick<DispatchChatCommandOptions, 'caller' | 'instruction'>,
): Promise<ChatCommandResult> {
  const fileTabsOpened = pairedFileTabsBefore({
    projectId: request.projectId,
    worktreeId: request.worktreeId,
    device: options.caller.principalId,
  });
  if (!canCommit())
    return remoteSettingsRefusal(request, REMOTE_SETTINGS_REVOKED_REASON);
  const { projectId, worktreeId, commandId } = request;
  if (isDaemonServedWorkflowChatScope(projectId, worktreeId))
    return remoteSettingsRefusal(request, REMOTE_SETTINGS_FIELD_REASON);
  const route = CHAT_COMMAND_ROUTES[command.type];
  if (!route) throw new Error('The chat change route is not installed.');
  const stillMeant = await throughPairedOutage(
    { projectId, worktreeId, command },
    waitForPairedSettingsOwnerStream,
  );
  await fileTabsOpened();
  return withChatCommandAdmission(projectId, worktreeId, async () => {
    if (!(await stillMeant()))
      return remoteSettingsRefusal(request, PAIRED_OUTAGE_REASON);
    return sendHeldPairedSettings(
      { projectId, worktreeId, commandId, command },
      canCommit,
      async (pairedSettingsGuardId) => {
        const params = route.toParams(
          command,
          asThisComputersRequest(request),
        ) as { readonly action: Record<string, unknown> };
        const result = await options.instruction(
          route.instruction,
          { ...params, action: { ...params.action, pairedSettingsGuardId } },
          { caller: options.caller, metadata: { idempotencyKey: commandId } },
        );
        return route.toLegacyResult(result, undefined);
      },
      { waited: true },
    );
  });
}
