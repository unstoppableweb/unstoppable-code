import { randomUUID } from 'node:crypto';
import {
  canopyJsonValueSchemaWithin,
  INTERFACE_TOOL_INPUT_MAX_BYTES,
  type InterfaceToolName,
} from '@canopy/protocol/canopy-core';
import type { InterfaceToolOutcome } from '@canopy/core-runtime/node/client';
import {
  APP_ADVISOR_SURFACE_REQUEST_ACTION_TYPES,
  appAdvisorActionDisposition,
} from '@canopy/desktop-shared/lib/app-advisor-action-dispositions';
import type {
  AppAdvisorAction,
  AppAdvisorActionResponse,
  AppAdvisorRendererToolRequest,
  AppAdvisorWatcherDestination,
} from '@canopy/desktop-shared/types';
import {
  getSessionInterfaceToolRegistry,
  interfaceToolAudience,
  interfaceToolAudienceOf,
} from '@canopy/desktop-shared/node/agent/interface-tool-binding';
import { noteAgentRequestedEditorSave } from '../pipelines/agent-editor-save';
import {
  interfaceToolOutcomeToRendererResponse,
  setLatestAppAdvisorUiState,
  surfaceUnavailableResponse,
} from '../ipc/app-advisor';
import { getActiveSessionCapabilityProfile } from '@canopy/desktop-shared/node/agent/session/session-manager';
import {
  botTurnMayMovePerson,
  presentationDeferredResponse,
} from './presentation-held-back';

const PRESENTATION_ONLY_MESSAGE =
  'Only navigation, panel and window actions run through this tool.';

/**
 * CAN-8148: the window that took an agent's `pipeline.save` closed, reloaded
 * or did not answer before the tool's deadline, so the editor may have saved
 * or not. Said as unknown, never retryable: a retry could save twice.
 */
const PIPELINE_SAVE_UNKNOWN: AppAdvisorActionResponse = {
  requestId: '',
  ok: false,
  result: { status: 'unknown' },
  error: {
    code: 'timeout',
    message:
      'The window did not report how the save ended (it may have closed, reloaded or stopped answering), so whether the workflow was saved is not known. Ask the person to check the open workflow for unsaved changes or a message above the editor, or read the UI state again before saying it saved.',
    retryable: false,
  },
};

function pipelineSaveOutcomeUnknown(outcome: InterfaceToolOutcome): boolean {
  return (
    !outcome.ok &&
    (outcome.error.kind === 'deadline_exceeded' ||
      outcome.error.kind === 'capability_unavailable')
  );
}

const actionInputSchema = canopyJsonValueSchemaWithin(
  INTERFACE_TOOL_INPUT_MAX_BYTES,
);

/** The interface tools the live session of this App Advisor chat was created with. */
export function boundAppAdvisorInterfaceTools(
  destination: AppAdvisorWatcherDestination,
): Promise<readonly InterfaceToolName[]> {
  return Promise.resolve().then(
    () =>
      getActiveSessionCapabilityProfile(
        destination.projectId,
        destination.worktreeId,
        destination.chatId,
      )?.interfaceTools ?? [],
  );
}

/**
 * CAN-10533: the actions that leave the window as it is (no Bot, entry,
 * chat, tab or page change, no dialog, no focus), so a turn the person
 * didn't start may run them. A closed list: anything else is held back for
 * such a turn, including actions added later.
 */
const BACKGROUND_SAFE_ACTION_TYPES: ReadonlySet<string> = new Set<
  AppAdvisorAction['type']
>(['cloud_chats.list']);

/**
 * CAN-10533: whether an action that would change the window is held back
 * because the Bot or Orchestrator chat's current turn may not move the
 * person, from the presentation turn main recorded at its send (CAN-10531's
 * one rule). Every presentation action and the host's own window actions
 * (`host_presentation`) ask this. Other chats keep today's behaviour.
 */
export function heldBackForBackgroundTurn(
  actionType: string,
  destination: AppAdvisorWatcherDestination,
): boolean {
  return (
    !BACKGROUND_SAFE_ACTION_TYPES.has(actionType) &&
    !botTurnMayMovePerson(destination)
  );
}

function isPresentation(action: AppAdvisorAction, guarded: boolean): boolean {
  if (action.type === 'worktree-chat.open_tab') return Boolean(action.chatId);
  const disposition = appAdvisorActionDisposition(action.type);
  if (disposition?.kind === 'presentation') return true;
  return (
    guarded &&
    disposition?.kind === 'core' &&
    disposition.access === 'write' &&
    disposition.presentationWhenGuarded === true
  );
}

/**
 * CAN-4133 D8: one presentation action, served by the main window's lease.
 * A chat driven from another computer is served by that computer's window
 * lease (CAN-5823). Unbound or without a registry: today's
 * surface_unavailable response, no delivery.
 */
export async function presentAppAdvisorAction(input: {
  action: AppAdvisorAction;
  requestId?: string;
  expectedUiRevision?: number;
  destination: AppAdvisorWatcherDestination;
  /** The calling session's or route's bound interface tools; looked up from SDK sessions when absent. */
  boundTools?: readonly InterfaceToolName[];
  /** A core write whose guard failed (CAN-5999 D3), applied in the window instead. */
  guarded?: true;
  /**
   * A CAN-6008 surface request: a core write the main window hands to its
   * mounted Settings surface. Only the local lease serves it, never a route.
   */
  surfaceRequest?: true;
  signal?: AbortSignal;
}): Promise<AppAdvisorActionResponse> {
  const { action, destination, expectedUiRevision, signal } = input;
  const requestId = input.requestId ?? randomUUID();
  const surfaceRequest =
    input.surfaceRequest === true &&
    APP_ADVISOR_SURFACE_REQUEST_ACTION_TYPES.has(action.type);
  if (!surfaceRequest && !isPresentation(action, input.guarded === true))
    return {
      requestId,
      ok: false,
      error: { code: 'unsupported_action', message: PRESENTATION_ONLY_MESSAGE },
    };
  // CAN-10533: before any window, lease or editor-save note is touched.
  if (heldBackForBackgroundTurn(action.type, destination))
    return presentationDeferredResponse(requestId);
  const request: AppAdvisorRendererToolRequest = {
    kind: 'dispatch_action',
    requestId,
    action,
    originWorktreeId: destination.worktreeId,
    originProjectId: destination.projectId,
    originChatTabId: destination.chatId,
    ...(expectedUiRevision !== undefined ? { expectedUiRevision } : {}),
  };
  // CAN-6008: a surface request is served only by this computer's main
  // window, never by a window lease of a computer driving this chat.
  if (surfaceRequest && interfaceToolAudience(destination.chatId) !== undefined)
    return { ...surfaceUnavailableResponse(request), requestId };
  const registry = getSessionInterfaceToolRegistry();
  const bound = (
    input.boundTools ?? (await boundAppAdvisorInterfaceTools(destination))
  ).includes('ui.app_advisor.present');
  if (!registry || !bound)
    return { ...surfaceUnavailableResponse(request), requestId };
  const serialized: unknown = JSON.parse(JSON.stringify(action));
  const actionInput = actionInputSchema.safeParse(serialized);
  if (!actionInput.success)
    return {
      requestId,
      ok: false,
      error: {
        code: 'invalid_payload',
        message: 'The action is too large to send to the window.',
      },
    };
  const audience = interfaceToolAudienceOf(destination.chatId);
  // CAN-7228: the editor save this presses is the agent's, not the person's.
  if (action.type === 'pipeline.save') noteAgentRequestedEditorSave();
  const outcome = await registry.invoke({
    toolName: 'ui.app_advisor.present',
    input: {
      action: actionInput.data,
      originWorktreeId: destination.worktreeId,
      originProjectId: destination.projectId,
      originChatTabId: destination.chatId,
      ...(expectedUiRevision !== undefined ? { expectedUiRevision } : {}),
    },
    scope: {
      workspaceId: destination.projectId,
      worktreeId: destination.worktreeId,
      chatId: destination.chatId,
    },
    ...audience,
    ...(signal ? { signal } : {}),
  });
  const response =
    action.type === 'pipeline.save' && pipelineSaveOutcomeUnknown(outcome)
      ? { ...PIPELINE_SAVE_UNKNOWN, requestId }
      : interfaceToolOutcomeToRendererResponse(outcome, request);
  // A controlling computer's window describes that window, not this
  // computer's screen, so its state never becomes this computer's.
  if (response.ok && response.uiState && audience.audience === undefined)
    setLatestAppAdvisorUiState(response.uiState);
  return { ...response, requestId };
}
