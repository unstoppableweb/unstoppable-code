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
import type { PipelineAgentAuthor } from '@canopy/execution-engine/types/pipeline';
import { startedWorkRecord } from '../bots/bot-mode-origins';
import { noteAgentRequestedEditorSave } from '../pipelines/agent-editor-save';
import { readTurnOrigin } from '../remote-control/host/remote-turn';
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

const BACKGROUND_SAFE_ACTION_TYPES: ReadonlySet<string> = new Set<
  AppAdvisorAction['type']
>(['cloud_chats.list']);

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

async function editorSaveAuthor({
  projectId,
  worktreeId,
  chatId,
}: AppAdvisorWatcherDestination): Promise<PipelineAgentAuthor> {
  const chat = { projectId, worktreeId, chatId };
  const turnOrigin = await readTurnOrigin(chat);
  return {
    chat,
    recordedAt: new Date().toISOString(),
    ...(turnOrigin === 'local' ? {} : await startedWorkRecord(chat)),
    turnOrigin,
  };
}

export async function presentAppAdvisorAction(input: {
  action: AppAdvisorAction;
  requestId?: string;
  expectedUiRevision?: number;
  destination: AppAdvisorWatcherDestination;
  boundTools?: readonly InterfaceToolName[];
  guarded?: true;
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
  const callId = randomUUID();
  if (action.type === 'pipeline.save')
    noteAgentRequestedEditorSave(callId, await editorSaveAuthor(destination));
  const outcome = await registry.invoke({
    toolName: 'ui.app_advisor.present',
    callId,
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
  if (response.ok && response.uiState && audience.audience === undefined)
    setLatestAppAdvisorUiState(response.uiState);
  return { ...response, requestId };
}
