import type { AgentExecutionHarness } from '@canopy/protocol/models';
import type {
  RemoteControlAskUserQuestionAnswer,
  RemoteControlChatAnswerQuestionPayload,
  RemoteControlChatCreateTabPayload,
  RemoteControlChatCloseTabPayload,
  RemoteControlChatDismissQuestionPayload,
  RemoteControlChatSetFastModePayload,
  RemoteControlChatSetModelPayload,
  RemoteControlChatSetPlanModePayload,
  RemoteControlChatSetPluginSelectionsPayload,
  RemoteControlChatSetThinkingLevelPayload,
  RemoteControlChatThinkingLevel,
  RemoteControlChatThinkingSetting,
  RemoteControlWorktreeCreatePayload,
  RemoteControlChatTabPluginSelections,
  RemoteControlPluginSaveBase,
  RemoteControlSetSectionOrderPayload,
  RemoteControlSetViewModePayload,
  RemoteControlStandaloneChatSetPluginSelectionsPayload,
  RemoteControlStateRequestPayload,
  RemoteControlTarget,
  RemoteControlViewMode,
} from '@canopy/protocol/remote-control/shell';
import { REMOTE_CONTROL_WORKTREE_BASE_BRANCH_ENCODING } from '@canopy/protocol/remote-control/shell';

export interface RemoteControlCommandSender {
  (request: {
    type: string;
    target?: Record<string, string | undefined>;
    payload: unknown;
  }): Promise<{ commandId: string; queuedWhileReconnecting: boolean }>;
}

export function buildRemoteControlSetViewModeCommand(
  viewMode: RemoteControlViewMode,
): {
  type: 'portal.session.set_view_mode';
  payload: RemoteControlSetViewModePayload;
} {
  return {
    type: 'portal.session.set_view_mode',
    payload: { viewMode },
  };
}

export function buildRemoteControlSetSectionOrderCommand(input: {
  workspaceLocalId: string;
  order: string[];
}): {
  type: 'portal.workspace.set_section_order';
  target: { workspaceLocalId: string };
  payload: RemoteControlSetSectionOrderPayload;
} {
  return {
    type: 'portal.workspace.set_section_order',
    target: { workspaceLocalId: input.workspaceLocalId },
    payload: {
      workspaceLocalId: input.workspaceLocalId,
      order: input.order,
    },
  };
}

export async function dispatchRemoteControlSetViewMode(input: {
  send: RemoteControlCommandSender;
  viewMode: RemoteControlViewMode;
}): Promise<void> {
  await input.send(buildRemoteControlSetViewModeCommand(input.viewMode));
}

export async function dispatchRemoteControlSetSectionOrder(input: {
  send: RemoteControlCommandSender;
  workspaceLocalId: string;
  order: string[];
}): Promise<void> {
  await input.send(
    buildRemoteControlSetSectionOrderCommand({
      workspaceLocalId: input.workspaceLocalId,
      order: input.order,
    }),
  );
}

export interface RemoteControlChatSetterTargetInput {
  workspaceLocalId: string;
  worktreeLocalId: string;
  chatId: string;
}

function composerSetterTarget(input: RemoteControlChatSetterTargetInput): {
  workspaceLocalId: string;
  worktreeLocalId: string;
} {
  return {
    workspaceLocalId: input.workspaceLocalId,
    worktreeLocalId: input.worktreeLocalId,
  };
}

export function buildRemoteControlChatSetModelCommand(
  input: RemoteControlChatSetterTargetInput &
    (
      | {
          selectionMode?: 'manual';
          model: string;
          executionHarness?: AgentExecutionHarness;
        }
      | { selectionMode: 'auto'; model?: never }
    ),
): {
  type: 'portal.chat.set_model';
  target: { workspaceLocalId: string; worktreeLocalId: string };
  payload: RemoteControlChatSetModelPayload;
} {
  return {
    type: 'portal.chat.set_model',
    target: composerSetterTarget(input),
    payload: {
      projectId: input.workspaceLocalId,
      worktreeId: input.worktreeLocalId,
      chatId: input.chatId,
      ...(input.selectionMode === 'auto'
        ? { selectionMode: 'auto' as const }
        : {
            model: input.model,
            ...(input.executionHarness
              ? { executionHarness: input.executionHarness }
              : {}),
          }),
    },
  };
}

export function buildRemoteControlChatSetThinkingLevelCommand(
  input: RemoteControlChatSetterTargetInput & {
    thinkingLevel: RemoteControlChatThinkingSetting;
  },
): {
  type: 'portal.chat.set_thinking_level';
  target: { workspaceLocalId: string; worktreeLocalId: string };
  payload: RemoteControlChatSetThinkingLevelPayload;
} {
  return {
    type: 'portal.chat.set_thinking_level',
    target: composerSetterTarget(input),
    payload: {
      projectId: input.workspaceLocalId,
      worktreeId: input.worktreeLocalId,
      chatId: input.chatId,
      thinkingLevel: input.thinkingLevel,
    },
  };
}

export function buildRemoteControlChatSetPlanModeCommand(
  input: RemoteControlChatSetterTargetInput & { planMode: boolean },
): {
  type: 'portal.chat.set_plan_mode';
  target: { workspaceLocalId: string; worktreeLocalId: string };
  payload: RemoteControlChatSetPlanModePayload;
} {
  return {
    type: 'portal.chat.set_plan_mode',
    target: composerSetterTarget(input),
    payload: {
      projectId: input.workspaceLocalId,
      worktreeId: input.worktreeLocalId,
      chatId: input.chatId,
      planMode: input.planMode,
    },
  };
}

export function buildRemoteControlChatSetFastModeCommand(
  input: RemoteControlChatSetterTargetInput & { fastMode: boolean },
): {
  type: 'portal.chat.set_fast_mode';
  target: { workspaceLocalId: string; worktreeLocalId: string };
  payload: RemoteControlChatSetFastModePayload;
} {
  return {
    type: 'portal.chat.set_fast_mode',
    target: composerSetterTarget(input),
    payload: {
      projectId: input.workspaceLocalId,
      worktreeId: input.worktreeLocalId,
      chatId: input.chatId,
      fastMode: input.fastMode,
    },
  };
}

export function buildRemoteControlWorktreeCreateCommand(input: {
  workspaceLocalId: string;
  existingWorktreeIds: string[];
  chatId: string;
  worktreeId?: string;
  sidebarItemGroupId?: string;
  baseWorktreeId?: string;
  forkOpenTabs?: boolean;
  holdFirstMessage: boolean;
  submission?: {
    text: string;
    baseBranch?: string;
    model?: string;
    modelSelectionMode?: 'auto';
    thinkingLevel?: RemoteControlChatThinkingLevel;
    fastMode?: boolean;
    pluginSelections?: RemoteControlChatTabPluginSelections;
  };
}): {
  type: 'portal.worktree.create';
  target: { workspaceLocalId: string };
  payload: RemoteControlWorktreeCreatePayload & {
    pluginSelections?: RemoteControlChatTabPluginSelections;
    firstMessage?: { text: string };
  };
} {
  const { submission } = input;
  return {
    type: 'portal.worktree.create',
    target: { workspaceLocalId: input.workspaceLocalId },
    payload: {
      workspaceId: input.workspaceLocalId,
      existingWorktreeIds: input.existingWorktreeIds,
      chatId: input.chatId,
      ...(input.worktreeId === undefined
        ? {}
        : { worktreeId: input.worktreeId }),
      ...(input.sidebarItemGroupId
        ? { sidebarItemGroupId: input.sidebarItemGroupId }
        : {}),
      ...(input.baseWorktreeId ? { baseWorktreeId: input.baseWorktreeId } : {}),
      ...(!input.baseWorktreeId && submission?.baseBranch
        ? {
            baseBranch: submission.baseBranch,
            baseBranchEncoding: REMOTE_CONTROL_WORKTREE_BASE_BRANCH_ENCODING,
          }
        : {}),
      ...(input.forkOpenTabs ? { forkOpenTabs: true } : {}),
      ...(submission?.pluginSelections
        ? { pluginSelections: submission.pluginSelections }
        : {}),
      ...(submission?.model ? { model: submission.model } : {}),
      ...(submission?.modelSelectionMode === 'auto'
        ? { modelSelectionMode: 'auto' as const }
        : {}),
      ...(submission?.thinkingLevel !== undefined ||
      submission?.fastMode !== undefined
        ? {
            modelConfig: {
              ...(submission.thinkingLevel !== undefined
                ? { thinkingLevel: submission.thinkingLevel }
                : {}),
              ...(submission.fastMode !== undefined
                ? { fastMode: submission.fastMode }
                : {}),
            },
          }
        : {}),
      ...(submission ? { creditRecoveryIntent: 'new-task' as const } : {}),
      ...(submission && input.holdFirstMessage
        ? { firstMessage: { text: submission.text } }
        : {}),
    },
  };
}

export function buildRemoteControlFirstMessageWithdrawCommand(
  input: RemoteControlChatSetterTargetInput & { mode?: 'stop' | 'dismiss' },
): {
  type: 'portal.chat.cancel';
  target: { workspaceLocalId: string; worktreeLocalId: string };
  payload: {
    chatId: string;
    withdrawFirstMessage: true;
    firstMessageWithdrawalMode?: 'dismiss';
  };
} {
  return {
    type: 'portal.chat.cancel',
    target: composerSetterTarget(input),
    payload: {
      chatId: input.chatId,
      withdrawFirstMessage: true,
      ...(input.mode === 'dismiss'
        ? { firstMessageWithdrawalMode: 'dismiss' as const }
        : {}),
    },
  };
}

export function buildRemoteControlChatCreateTabCommand(
  input: RemoteControlChatSetterTargetInput &
    Pick<
      RemoteControlChatCreateTabPayload,
      'creditRecoveryChatId' | 'model' | 'providerType' | 'pluginSelections'
    >,
): {
  type: 'portal.chat.create_tab';
  target: { workspaceLocalId: string; worktreeLocalId: string };
  payload: RemoteControlChatCreateTabPayload;
} {
  return {
    type: 'portal.chat.create_tab',
    target: composerSetterTarget(input),
    payload: {
      projectId: input.workspaceLocalId,
      worktreeId: input.worktreeLocalId,
      chatId: input.chatId,
      ...(input.model === undefined ? {} : { model: input.model }),
      ...(input.providerType === undefined
        ? {}
        : { providerType: input.providerType }),
      ...(input.pluginSelections === undefined
        ? {}
        : { pluginSelections: input.pluginSelections }),
      ...(input.creditRecoveryChatId === undefined
        ? {}
        : { creditRecoveryChatId: input.creditRecoveryChatId }),
    },
  };
}

export function buildRemoteControlChatCloseTabCommand(
  input: RemoteControlChatSetterTargetInput,
): {
  type: 'portal.chat.close_tab';
  target: { workspaceLocalId: string; worktreeLocalId: string };
  payload: RemoteControlChatCloseTabPayload;
} {
  return {
    type: 'portal.chat.close_tab',
    target: composerSetterTarget(input),
    payload: {
      projectId: input.workspaceLocalId,
      worktreeId: input.worktreeLocalId,
      chatId: input.chatId,
    },
  };
}

export function buildRemoteControlChatSetPluginSelectionsCommand(
  input: RemoteControlChatSetterTargetInput & {
    selections: RemoteControlChatTabPluginSelections;
    basedOnChatPlugins?: RemoteControlPluginSaveBase;
    deferredToolsAllowed?: boolean;
    basedOnDefaultsRevision?: string;
  },
): {
  type: 'portal.chat.set_plugin_selections';
  target: { workspaceLocalId: string; worktreeLocalId: string };
  payload: RemoteControlChatSetPluginSelectionsPayload;
} {
  return {
    type: 'portal.chat.set_plugin_selections',
    target: composerSetterTarget(input),
    payload: {
      projectId: input.workspaceLocalId,
      worktreeId: input.worktreeLocalId,
      chatId: input.chatId,
      selections: input.selections,
      ...(input.basedOnChatPlugins !== undefined
        ? { basedOnChatPlugins: input.basedOnChatPlugins }
        : {}),
      ...(input.deferredToolsAllowed !== undefined
        ? { deferredToolsAllowed: input.deferredToolsAllowed }
        : {}),
      ...(input.basedOnDefaultsRevision !== undefined
        ? { basedOnDefaultsRevision: input.basedOnDefaultsRevision }
        : {}),
    },
  };
}

function buildRemoteControlStandaloneChatSetPluginSelectionsCommand(
  input: RemoteControlStandaloneChatSetPluginSelectionsPayload,
): {
  type: 'portal.standalone_chat.set_plugin_selections';
  target: { standaloneChatLocalId: string };
  payload: RemoteControlStandaloneChatSetPluginSelectionsPayload;
} {
  return {
    type: 'portal.standalone_chat.set_plugin_selections',
    target: { standaloneChatLocalId: input.chatId },
    payload: {
      projectLocalId: input.projectLocalId,
      chatId: input.chatId,
      selections: input.selections,
      ...(input.basedOnChatPlugins !== undefined
        ? { basedOnChatPlugins: input.basedOnChatPlugins }
        : {}),
      ...(input.deferredToolsAllowed !== undefined
        ? { deferredToolsAllowed: input.deferredToolsAllowed }
        : {}),
    },
  };
}

export class RemoteControlPluginSaveRefusedError extends Error {
  public constructor(reason: string) {
    super(reason);
    this.name = 'RemoteControlPluginSaveRefusedError';
  }
}

export async function saveRemoteControlChatPluginSelections(
  sendCommand: (
    request: Parameters<RemoteControlCommandSender>[0],
  ) => Promise<{ error?: string }>,
  input: Parameters<typeof buildRemoteControlChatSetPluginSelectionsCommand>[0],
): Promise<void> {
  const response = await sendCommand(
    buildRemoteControlChatSetPluginSelectionsCommand(input),
  );
  if (response.error)
    throw new RemoteControlPluginSaveRefusedError(response.error);
}

export async function saveRemoteControlStandalonePluginSelections(
  sendCommand: (
    request: Parameters<RemoteControlCommandSender>[0],
  ) => Promise<{ error?: string }>,
  input: RemoteControlStandaloneChatSetPluginSelectionsPayload,
): Promise<void> {
  const response = await sendCommand(
    buildRemoteControlStandaloneChatSetPluginSelectionsCommand(input),
  );
  if (response.error)
    throw new RemoteControlPluginSaveRefusedError(response.error);
}

export async function saveRemoteControlDeferredPluginPolicy(
  sendCommand: (
    request: Parameters<RemoteControlCommandSender>[0],
  ) => Promise<{ ok?: boolean; error?: string }>,
  input: (
    | { kind: 'worktree'; workspaceLocalId: string; worktreeLocalId: string }
    | { kind: 'standalone'; projectLocalId: string }
  ) & {
    chatId: string;
    selections: RemoteControlChatTabPluginSelections;
    basedOnChatPlugins?: RemoteControlPluginSaveBase;
    deferredToolsAllowed: boolean;
  },
): Promise<void> {
  const command =
    input.kind === 'worktree'
      ? buildRemoteControlChatSetPluginSelectionsCommand(input)
      : buildRemoteControlStandaloneChatSetPluginSelectionsCommand(input);
  const response = await sendCommand(command);
  if (response.error)
    throw new RemoteControlPluginSaveRefusedError(response.error);
  if (response.ok !== true)
    throw new Error('Plugin settings save is not confirmed. Try again.');
}

export interface RemoteControlChatQuestionMutationInput {
  workspaceLocalId: string;
  worktreeLocalId: string;
  chatId: string;
  requestId: string;
}

function questionMutationTarget(
  input: RemoteControlChatQuestionMutationInput,
): {
  workspaceLocalId: string;
  worktreeLocalId: string;
  chatLocalId: string;
} {
  return {
    workspaceLocalId: input.workspaceLocalId,
    worktreeLocalId: input.worktreeLocalId,
    chatLocalId: input.chatId,
  };
}

export function buildRemoteControlChatAnswerQuestionCommand(
  input: RemoteControlChatQuestionMutationInput & {
    answers: RemoteControlAskUserQuestionAnswer[];
  },
): {
  type: 'portal.chat.answer_question';
  target: {
    workspaceLocalId: string;
    worktreeLocalId: string;
    chatLocalId: string;
  };
  payload: RemoteControlChatAnswerQuestionPayload;
} {
  return {
    type: 'portal.chat.answer_question',
    target: questionMutationTarget(input),
    payload: {
      projectId: input.workspaceLocalId,
      worktreeId: input.worktreeLocalId,
      chatId: input.chatId,
      requestId: input.requestId,
      answers: input.answers,
    },
  };
}

export function buildRemoteControlChatDismissQuestionCommand(
  input: RemoteControlChatQuestionMutationInput,
): {
  type: 'portal.chat.dismiss_question';
  target: {
    workspaceLocalId: string;
    worktreeLocalId: string;
    chatLocalId: string;
  };
  payload: RemoteControlChatDismissQuestionPayload;
} {
  return {
    type: 'portal.chat.dismiss_question',
    target: questionMutationTarget(input),
    payload: {
      projectId: input.workspaceLocalId,
      worktreeId: input.worktreeLocalId,
      chatId: input.chatId,
      requestId: input.requestId,
    },
  };
}

export async function dispatchRemoteControlChatComposerSetter(input: {
  send: RemoteControlCommandSender;
  command:
    | ReturnType<typeof buildRemoteControlChatSetModelCommand>
    | ReturnType<typeof buildRemoteControlChatSetThinkingLevelCommand>
    | ReturnType<typeof buildRemoteControlChatSetPlanModeCommand>
    | ReturnType<typeof buildRemoteControlChatSetFastModeCommand>
    | ReturnType<typeof buildRemoteControlChatSetPluginSelectionsCommand>;
}): Promise<void> {
  await input.send({
    type: input.command.type,
    target: input.command.target,
    payload: input.command.payload,
  });
}

export interface RemoteControlChatHistoryRequestInput {
  workspaceLocalId?: string;
  worktreeLocalId?: string;
  chatLocalId?: string;
  standaloneChatLocalId?: string;
  projectLocalId?: string;
}

export function buildRemoteControlChatHistoryRequestCommand(
  input: RemoteControlChatHistoryRequestInput,
): {
  type: 'portal.state.request';
  target?: RemoteControlTarget;
  payload: RemoteControlStateRequestPayload;
} | null {
  const target: RemoteControlTarget = {};
  if (input.workspaceLocalId) target.workspaceLocalId = input.workspaceLocalId;
  if (input.worktreeLocalId) target.worktreeLocalId = input.worktreeLocalId;
  if (input.chatLocalId) target.chatLocalId = input.chatLocalId;
  if (input.standaloneChatLocalId) {
    target.standaloneChatLocalId = input.standaloneChatLocalId;
  }
  if (input.projectLocalId) target.projectLocalId = input.projectLocalId;

  const hasWorktreeTriple =
    typeof target.workspaceLocalId === 'string' &&
    typeof target.worktreeLocalId === 'string' &&
    typeof target.chatLocalId === 'string';
  const hasStandaloneId = typeof target.standaloneChatLocalId === 'string';
  if (!hasWorktreeTriple && !hasStandaloneId) {
    return null;
  }

  return {
    type: 'portal.state.request',
    target,
    payload: { scope: 'chat', target },
  };
}

export async function dispatchRemoteControlChatHistoryRequest(input: {
  send: RemoteControlCommandSender;
  request: RemoteControlChatHistoryRequestInput;
}): Promise<boolean> {
  const command = buildRemoteControlChatHistoryRequestCommand(input.request);
  if (!command) return false;
  const target: Record<string, string | undefined> | undefined = command.target
    ? { ...command.target }
    : undefined;
  await input.send({
    type: command.type,
    ...(target ? { target } : {}),
    payload: command.payload,
  });
  return true;
}
