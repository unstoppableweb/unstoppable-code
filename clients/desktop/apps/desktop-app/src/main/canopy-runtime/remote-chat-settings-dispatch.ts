import type { CanopyCallerDescriptor } from '@canopy/protocol/canopy-core';
import type {
  ChatCommandExecutionOptions,
  ChatCommandRequest,
  ChatCommandResult,
} from '@canopy/desktop-shared/types';
import {
  remoteChatSettingsFieldsAllowed,
  type RemoteChatSettingsCaller,
} from '@canopy/desktop-shared/node/agent-host-route/remote-chat-settings';
import { remoteBridgeOfCaller } from './desktop-ipc-caller';

export interface RemoteChatSettings {
  readonly remoteCaller: {
    readonly oneWindow?: true;
    readonly legacyCodexEffort?: true;
    readonly terminalRuns?: true;
    readonly fileGuardId?: string;
  };
  readonly canCommit: () => boolean;
  readonly pairedSettingsGuardId?: string;
  revoked?: true;
}

interface RemoteDispatchOptions {
  readonly caller: CanopyCallerDescriptor;
  readonly executionOptions?: ChatCommandExecutionOptions;
  readonly publishGuardId?: string;
}

export const REMOTE_SETTINGS_REVOKED_REASON =
  'The paired session no longer authorizes this change.';
export const REMOTE_SETTINGS_GRANT_REASON =
  "This caller can't change chat settings.";
export const REMOTE_SETTINGS_FIELD_REASON =
  "Another computer can't make this chat change.";

export function remoteSettingsRefusal(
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

export function remoteSettingsCallerOf(
  request: ChatCommandRequest,
  { caller, executionOptions }: RemoteDispatchOptions,
): RemoteChatSettingsCaller | undefined {
  if (request.origin === 'portal')
    return request.command.type === 'chat.set_model' ||
      executionOptions?.remoteController === true
      ? 'hosted'
      : 'channel';
  if (executionOptions?.oneWindowController === true) return 'one_window';
  return executionOptions?.remoteController === true ||
    executionOptions?.canCommitSettings !== undefined ||
    remoteBridgeOfCaller(caller) !== null
    ? 'paired'
    : undefined;
}

export function isRemoteSettingsChange(
  request: ChatCommandRequest,
  options: RemoteDispatchOptions,
): boolean {
  const { type } = request.command;
  return (
    (type === 'chat.patch_tab_settings' ||
      type === 'chat.set_scheduled_send_draft' ||
      type === 'chat.reorder_tabs' ||
      (type === 'chat.set_model' && options.publishGuardId === undefined)) &&
    remoteSettingsCallerOf(request, options) !== undefined
  );
}

export function remoteSettingsRefusalReason(
  request: ChatCommandRequest,
  options: RemoteDispatchOptions,
): string | null {
  const from = remoteSettingsCallerOf(request, options);
  if (from === undefined || !options.caller.grants.includes('core.chat.write'))
    return REMOTE_SETTINGS_GRANT_REASON;
  if (!remoteChatSettingsFieldsAllowed(from, request.command))
    return REMOTE_SETTINGS_FIELD_REASON;
  return options.executionOptions?.canCommitSettings?.() === true
    ? null
    : REMOTE_SETTINGS_REVOKED_REASON;
}

async function terminalRuns(request: ChatCommandRequest): Promise<boolean> {
  const { command } = request;
  if (
    command.type !== 'chat.patch_tab_settings' ||
    (command.patch.modelConfig === undefined &&
      command.patch.thinkingLevel === undefined)
  )
    return false;
  const { getClaudeTerminalSessionService } =
    await import('../integration/claude-terminal-session-service');
  return getClaudeTerminalSessionService().runsLiveTerminal(
    request.projectId,
    request.worktreeId,
    command.tabId,
  );
}

export function asThisComputersRequest(
  request: ChatCommandRequest,
): ChatCommandRequest {
  const own = { ...request };
  delete own.origin;
  return own;
}

export function withoutEffortStamp(
  request: ChatCommandRequest,
): ChatCommandRequest {
  const { command } = request;
  if (command.type !== 'chat.patch_tab_settings') return request;
  const patch = { ...command.patch };
  delete patch.thinkingLevelExplicit;
  return { ...request, command: { ...command, patch } };
}

export async function remoteChatSettingsOf(
  request: ChatCommandRequest,
  executionOptions: ChatCommandExecutionOptions,
): Promise<RemoteChatSettings> {
  const runs = await terminalRuns(request);
  return {
    remoteCaller: {
      ...(executionOptions.oneWindowController === true && {
        oneWindow: true as const,
      }),
      ...(executionOptions.legacyCodexEffort === true && {
        legacyCodexEffort: true as const,
      }),
      ...(runs && { terminalRuns: true as const }),
    },
    canCommit: () => executionOptions.canCommitSettings?.() === true,
  };
}
