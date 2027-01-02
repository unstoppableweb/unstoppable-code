import { canopyCapabilityUnavailableError } from '@canopy/core-runtime/runtime/errors';
import type {
  ChatCommandRequest,
  ChatCommandResult,
} from '@canopy/desktop-shared/types';
import type { DispatchChatCommandOptions } from './core-chat-command-adapter';
import { createChatOnDaemonUnderCheck } from './paired-create-dispatch';
import {
  PAIRED_CREATE_REVOKED_REASON,
  type PairedCreateCommand,
} from './paired-create-owner-responder';

export function isPortalCreateOnDaemon(
  request: ChatCommandRequest,
  options: Pick<DispatchChatCommandOptions, 'daemonOnly'>,
): boolean {
  return (
    options.daemonOnly === true &&
    request.origin === 'portal' &&
    request.command.type === 'chat.create_tab'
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

export function createPortalChatOnDaemon(
  request: ChatCommandRequest,
  { executionOptions, ...options }: DispatchChatCommandOptions,
): Promise<ChatCommandResult> {
  const { command } = request;
  const canCommit = executionOptions?.canCommitCreate;
  if (command.type !== 'chat.create_tab' || canCommit === undefined)
    throw canopyCapabilityUnavailableError();
  if (!canCommit())
    return Promise.resolve(refused(request, PAIRED_CREATE_REVOKED_REASON));
  const own: PairedCreateCommand = {
    type: 'chat.create_tab',
    tabId: command.tabId,
    ...(command.planMode !== undefined && { planMode: command.planMode }),
    ...(command.pluginSelections !== undefined && {
      pluginSelections: command.pluginSelections,
    }),
  };
  return createChatOnDaemonUnderCheck(
    {
      schemaVersion: request.schemaVersion,
      commandId: request.commandId,
      projectId: request.projectId,
      worktreeId: request.worktreeId,
      command: own,
    },
    {
      canCommit,
      verify: () => Promise.resolve(null),
      prepare: () => Promise.resolve({ outcome: 'ready', command }),
      legacyCodexEffort: executionOptions?.legacyCodexEffort === true,
    },
    options,
  );
}
