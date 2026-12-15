import type { AgentExecutionHarness } from '@canopy/protocol/models';
/**
 * Client-side service helpers for portal UI state that is persisted
 * server-side via the protocol. These wrap the `portal.session.set_view_mode`
 * and `portal.workspace.set_section_order` commands so route handlers and
 * components do not assemble portal command envelopes inline.
 *
 * Both helpers post via the existing
 * `/api/portal/sessions/[sessionId]/commands` route; the local app's session
 * adapter persists the change and the next state snapshot reflects it.
 */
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

/**
 * Build the wire payload for `portal.session.set_view_mode`. Pure helper so
 * tests and component code can assert the exact shape without spinning up a
 * fetch mock.
 */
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

/**
 * Build the wire payload for `portal.workspace.set_section_order`. Pure
 * helper for the same reason as the view-mode helper above.
 */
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

/**
 * Dispatch a `portal.session.set_view_mode` command. Errors from the
 * transport bubble up; callers are expected to swallow them when the user is
 * offline because the visible mode stays optimistic locally.
 */
export async function dispatchRemoteControlSetViewMode(input: {
  send: RemoteControlCommandSender;
  viewMode: RemoteControlViewMode;
}): Promise<void> {
  await input.send(buildRemoteControlSetViewModeCommand(input.viewMode));
}

/**
 * Dispatch a `portal.workspace.set_section_order` command. Mirrors the
 * view-mode helper above.
 */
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

/**
 * Routing target shared by the persistent composer setter commands
 * (`portal.chat.set_*`, CAN-1217). `workspaceLocalId`/`worktreeLocalId` also
 * ride the wire `target` so the server correlates the command with the same
 * worktree scope as `portal.chat.send`.
 */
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

/** Build the `portal.chat.set_model` command envelope. */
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

/** Build the `portal.chat.set_thinking_level` command envelope. */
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

/** Build the `portal.chat.set_plan_mode` command envelope. */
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

/** Build the `portal.chat.set_fast_mode` command envelope. */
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

/** Build a New Task or workspace-header worktree create command. */
export function buildRemoteControlWorktreeCreateCommand(input: {
  workspaceLocalId: string;
  existingWorktreeIds: string[];
  chatId: string;
  /** A claim; only sent when the workspace publishes `worktreeIdClaimPrefix`. */
  worktreeId?: string;
  sidebarItemGroupId?: string;
  baseWorktreeId?: string;
  forkOpenTabs?: boolean;
  holdFirstMessage: boolean;
  /**
   * `baseBranch` is an exact (`local:`/`remote:`) New Task base picked from
   * the computer's catalogue (CAN-7437). It is forwarded with the encoding
   * marker only when no `baseWorktreeId` is set; a base worktree wins.
   */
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

/** Stop/Dismiss the server-held first message; plain Stop omits this marker. */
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

/**
 * Build the `portal.chat.create_tab` command envelope (CAN-1233). Creates a new
 * empty worktree chat tab on the desktop with the browser-minted `chatId`, so
 * the portal `+` tab button matches the desktop (which appends an empty tab
 * immediately). The desktop re-projects the new tab as a `chat_summary` delta.
 */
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

/**
 * Build the `portal.chat.close_tab` command envelope. Closes an existing
 * worktree chat tab on the desktop (archives one with messages, discards an
 * empty one, replaces the last tab with a fresh empty one). The desktop persist
 * emits a `chat_summary` removal delta so the portal evicts the closed tab.
 */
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

/** Build the `portal.chat.set_plugin_selections` command envelope (CAN-1219). */
export function buildRemoteControlChatSetPluginSelectionsCommand(
  input: RemoteControlChatSetterTargetInput & {
    selections: RemoteControlChatTabPluginSelections;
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
      ...(input.deferredToolsAllowed !== undefined
        ? { deferredToolsAllowed: input.deferredToolsAllowed }
        : {}),
      ...(input.basedOnDefaultsRevision !== undefined
        ? { basedOnDefaultsRevision: input.basedOnDefaultsRevision }
        : {}),
    },
  };
}

/** Build the standalone selection command without changing an omitted policy. */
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
      ...(input.deferredToolsAllowed !== undefined
        ? { deferredToolsAllowed: input.deferredToolsAllowed }
        : {}),
    },
  };
}

/** Save standalone selections through the Portal command owner. */
export async function saveRemoteControlStandalonePluginSelections(
  sendCommand: (
    request: Parameters<RemoteControlCommandSender>[0],
  ) => Promise<{ error?: string }>,
  input: RemoteControlStandaloneChatSetPluginSelectionsPayload,
): Promise<void> {
  const response = await sendCommand(
    buildRemoteControlStandaloneChatSetPluginSelectionsCommand(input),
  );
  if (response.error) throw new Error(response.error);
}

/** Persist the atomic selection/policy update through the current Portal owner. */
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
    deferredToolsAllowed: boolean;
  },
): Promise<void> {
  const command =
    input.kind === 'worktree'
      ? buildRemoteControlChatSetPluginSelectionsCommand(input)
      : buildRemoteControlStandaloneChatSetPluginSelectionsCommand(input);
  const response = await sendCommand(command);
  if (response.ok !== true || response.error)
    throw new Error('Plugin settings save is not confirmed. Try again.');
}

/**
 * Routing target shared by the interactive AskUserQuestion answer/dismiss
 * commands. `requestId` correlates to the awaiting projected question state;
 * the wire `target` carries the `chatLocalId` (unlike the composer setters)
 * so the desktop adapter can address the exact chat holding the prompt.
 */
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

/**
 * Build the `portal.chat.answer_question` command envelope. Pure helper so the
 * exact command/target/payload can be pinned in tests. `answers` carry the raw
 * freeform text (the desktop redacts secret answers for display AFTER the
 * provider receives them).
 */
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

/**
 * Build the `portal.chat.dismiss_question` command envelope. Same routing
 * contract as {@link buildRemoteControlChatAnswerQuestionCommand}, without answers.
 */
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

/**
 * Dispatch a persistent composer setter (`portal.chat.set_*`, CAN-1217/1219).
 * The command mutates the desktop chat tab's composer state WITHOUT sending a
 * message; the desktop re-projects the change so the portal chip reconciles.
 * Transport errors bubble up — callers keep the optimistic chip state and let
 * the next projection reconcile.
 */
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

/**
 * Per-chat history fetch input — identifies a single chat thread that the
 * web portal wants the desktop to project. Either the worktree-scoped
 * `(workspaceLocalId, worktreeLocalId, chatLocalId)` triple OR the
 * standalone `standaloneChatLocalId` must be set; the desktop snapshot
 * builder picks the right loader based on which target keys are present.
 */
export interface RemoteControlChatHistoryRequestInput {
  workspaceLocalId?: string;
  worktreeLocalId?: string;
  /** Local id of the chat thread (worktree-scoped tab id). */
  chatLocalId?: string;
  /** Local id of a standalone chat thread. */
  standaloneChatLocalId?: string;
  /** Local id of the owning standalone chat project, when known. */
  projectLocalId?: string;
}

/**
 * Build the canonical `portal.state.request` envelope for fetching a
 * single chat thread's transcript lazily. Frontend lazy-load plan: the
 * worktree-scoped snapshot returns chat *summaries* only; the per-tab
 * transcript is fetched on-demand via the existing `chat` snapshot scope.
 *
 * Returns `null` when the input lacks enough keys to uniquely identify a
 * chat (e.g. no worktree pair and no standalone chat id) — callers should
 * skip the dispatch in that case rather than send an unresolvable request.
 */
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

/**
 * Dispatch a per-chat `portal.state.request` so local Canopy projects the
 * matching transcript into the session cache. Returns `true` when a command
 * was queued, `false` when the input did not resolve to a valid target.
 */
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
